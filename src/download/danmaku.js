const zlib = require('node:zlib');
const { createHttpClient } = require('../infra/http-client');
const { identifyVideo, requestedVideoPage, fetchVideoInfo, videoPages, selectVideoPage } = require('../resource/video-info');
const { createWbiSigner, signWbiParams } = require('../resource/wbi');
const { decodeDmWebView, decodeDmSeg, serializeDanmakuXml } = require('./danmaku-proto');

const DEFAULT_MAX_TEXT_BYTES = 20 * 1024 * 1024;
const SIZE_LIMIT = '弹幕响应解压后过大';
const isSizeError = error => error?.message === SIZE_LIMIT || error?.message === '响应体过大';

function normalizeSpecialDmUrl(raw) {
  if (typeof raw !== 'string' || /[\\\x00-\x1f\x7f]/.test(raw)) return null;
  const location = /^(?:https?:)?\/\/([^/?#]+)(\/[^?#]*)/i.exec(raw);
  if (!location) return null;
  let url;
  try { url = new URL('https:' + raw.slice(raw.indexOf('//'))); }
  catch { return null; }
  // URL parsing can erase an explicit default port or collapse dot segments.
  if (location[1].toLowerCase() !== url.hostname || location[2] !== url.pathname) return null;
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^[is]\d+\.hdslb\.com$/i.test(url.hostname) ||
      !/^\/bfs\/dm\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.[Bb][Ii][Nn]$/.test(url.pathname) || url.pathname.includes('..')) return null;
  url.hash = '';
  return url.href;
}

function protobufBody(body, headers, maxBytes, route, countBytes) {
  if (body.length > maxBytes) throw new Error('响应体过大');
  const encoding = body.length ? (String(headers['content-encoding'] || '').trim() || 'identity').toLowerCase() : 'identity';
  const limits = { maxOutputLength: maxBytes };
  try {
    if (encoding === 'gzip') body = zlib.gunzipSync(body, limits);
    else if (encoding === 'deflate') {
      try { body = zlib.inflateSync(body, limits); }
      catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE') throw error;
        body = zlib.inflateRawSync(body, limits);
      }
    } else if (encoding !== 'identity') throw new Error(`不支持的弹幕响应压缩格式：${encoding}`);
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new Error(SIZE_LIMIT);
    throw error;
  }

  countBytes?.(body.length);
  const errors = [headers['bili-status-code'], headers['grpc-status']]
    .map(value => String(value ?? '').trim()).filter(value => value && value !== '0').map(Number);
  const status = errors.includes(-352) ? -352 : errors[0];
  const textType = /^(?:application\/json|text\/html)(?:\s*;|$)/i.test(headers['content-type'] || '');
  const first = body.find(byte => byte !== 32 && (byte < 9 || byte > 13));
  if (status != null || textType || first === 0x7b || first === 0x3c) {
    if (status == null && !textType) {
      try {
        (route === 'view' ? decodeDmWebView : decodeDmSeg)(body);
        return body;
      } catch {
        // Whitespace, '<' and '{' can also be valid protobuf bytes.
      }
    }
    let apiCode = status;
    try {
      const source = new TextDecoder('utf-8', { fatal: true }).decode(body).trimStart();
      if (!/^<(?:!doctype\s+html|[a-z][\w:-]*\b)/i.test(source)) {
        const { code } = JSON.parse(source);
        if (code == null && status == null && !textType) return body;
        if (code != null && (status == null || Number(code) === -352)) apiCode = Number(code);
      }
    } catch {
      if (status == null && !textType) return body;
    }
    throw Object.assign(new Error('弹幕接口响应异常'), { apiCode });
  }
  return body;
}

function createDanmakuDownloader({
  httpsClient, httpClient = createHttpClient({ httpsGet: httpsClient?.get.bind(httpsClient) }),
  requestJson = httpClient.requestJson, cookieHeader, fs, path, safeName, maxTextBytes = DEFAULT_MAX_TEXT_BYTES
}) {
  const lifetime = new AbortController();
  const active = new Set();
  const signer = createWbiSigner({ requestJson, cookieHeader });
  let workerPool;
  let closing;

  async function getKey(signal) {
    try { return await signer.getMixinKey(signal); }
    catch (error) {
      signal.throwIfAborted();
      if (isSizeError(error)) throw error;
      return null;
    }
  }

  async function requestProtobuf(route, params, key, signal) {
    signal.throwIfAborted();
    const query = key ? signWbiParams(params, key) : new URLSearchParams(params).toString();
    const endpoint = `https://api.bilibili.com/x/v2/dm/${key && route !== 'view' ? 'wbi/' : ''}web/${route}?${query}`;
    const headers = { Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com', 'Accept-Encoding': 'gzip, deflate' };
    const cookie = cookieHeader(endpoint);
    if (cookie) headers.Cookie = cookie;
    const response = await httpClient.requestBufferWithHeaders(endpoint, headers, {
      signal, maxBytes: maxTextBytes, acceptStatus: status => status === 200
    });
    signal.throwIfAborted();
    return protobufBody(response.body, response.headers, maxTextBytes, route);
  }

  async function downloadProtobuf(cid, aid, durationSec, signal) {
    const params = { type: 1, oid: cid };
    if (aid) params.pid = aid;
    const key = await getKey(signal);
    let refresh;
    async function fetchRoute(route, query, requestSignal) {
      // Concurrent requests signed with the old key can all retry with one refresh.
      const priorRefresh = refresh;
      try {
        return await requestProtobuf(route, query, priorRefresh ? await priorRefresh : key, requestSignal);
      } catch (error) {
        if (isSizeError(error)) throw error;
        requestSignal.throwIfAborted();
        if (error.apiCode !== -352 || priorRefresh) throw error;
        if (!refresh) {
          signer.invalidate();
          refresh = getKey(requestSignal);
        }
        return requestProtobuf(route, query, await refresh, requestSignal);
      }
    }

    const view = decodeDmWebView(await fetchRoute('view', params, signal));
    const pageSize = view.pageSize > 0 ? view.pageSize : 360000;
    const estimated = durationSec > 0 ? Math.ceil(durationSec * 1000 / pageSize) : 1;
    const total = Math.min(500, Math.max(1, view.total > 0 ? view.total : estimated));
    const stop = new AbortController();
    const segmentSignal = AbortSignal.any([signal, stop.signal]);
    const segments = [];
    let next = 1, collected = 0;
    function countBytes(size) {
      collected += size;
      if (collected > maxTextBytes) throw new Error(SIZE_LIMIT);
    }
    const readSegment = bytes => decodeDmSeg(bytes).elems.filter(elem => elem.mode !== 8);
    async function fetchSegments() {
      while (next <= total) {
        segmentSignal.throwIfAborted();
        const index = next++;
        const bytes = await fetchRoute('seg.so', { ...params, segment_index: index }, segmentSignal);
        segmentSignal.throwIfAborted();
        countBytes(bytes.length);
        segments[index - 1] = readSegment(bytes);
      }
    }
    const requests = Array.from({ length: Math.min(total, 3) }, fetchSegments);
    try { await Promise.all(requests); }
    catch (error) {
      stop.abort(error);
      const results = await Promise.allSettled(requests);
      const oversized = results.find(result => result.status === 'rejected' && isSizeError(result.reason));
      throw oversized?.reason ?? error;
    }

    const seen = new Set();
    for (const raw of view.specialDms) {
      const endpoint = normalizeSpecialDmUrl(raw);
      if (!endpoint || seen.has(endpoint)) continue;
      seen.add(endpoint);
      signal.throwIfAborted();
      try {
        const headers = { Referer: 'https://www.bilibili.com/', 'Accept-Encoding': 'gzip, deflate' };
        const response = await httpClient.requestBufferWithHeaders(endpoint, headers, {
          allowRedirect: false, acceptStatus: status => status === 200, maxBytes: maxTextBytes, signal
        });
        signal.throwIfAborted();
        // CDN packages use the same DmSegMobileReply wire format as seg.so.
        const bytes = protobufBody(response.body, response.headers, maxTextBytes, 'seg.so', countBytes);
        segments.push(readSegment(bytes));
      } catch (error) {
        signal.throwIfAborted();
        if (isSizeError(error)) throw error;
        // An expired or malformed CDN package leaves successfully fetched segments usable.
      }
      if (seen.size === 16) break;
    }
    signal.throwIfAborted();
    return serializeDanmakuXml({ cid, state: view.state, elems: segments.flat(), maxBytes: maxTextBytes });
  }

  async function downloadLegacy(cid, signal) {
    const endpoint = `https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`;
    const headers = { Referer: 'https://www.bilibili.com/', 'Accept-Encoding': 'gzip, deflate' };
    const cookie = cookieHeader(endpoint);
    if (cookie) headers.Cookie = cookie;
    const { body, headers: responseHeaders } = await httpClient.requestBufferWithHeaders(endpoint, headers, {
      signal, maxBytes: maxTextBytes, acceptStatus: status => status === 200
    });
    signal.throwIfAborted();
    const encoding = String(responseHeaders['content-encoding'] || 'identity').trim().toLowerCase();
    workerPool ??= require('./danmaku-pool').createDanmakuWorkerPool();
    // Network buffers can share an allocation with other responses.
    return workerPool.decode(new Uint8Array(body).buffer, encoding, maxTextBytes, signal);
  }

  async function download(url, title, destination, signal) {
    signal.throwIfAborted();
    const video = identifyVideo(url);
    if (!video) throw new Error('无法从链接中识别视频编号');
    const pageNumber = requestedVideoPage(url) ?? 1;
    const data = await fetchVideoInfo(video, { requestJson, cookieHeader, signal });
    signal.throwIfAborted();
    const pages = videoPages(data);
    const page = selectVideoPage(pages, pageNumber);
    if (!page.cid) throw new Error(`无法获取视频第 ${pageNumber} P 弹幕`);

    let bytes;
    try {
      bytes = await downloadProtobuf(page.cid, data.aid || video.aid, Number(page.duration ?? data.duration), signal);
    } catch (error) {
      signal.throwIfAborted();
      if (isSizeError(error)) throw error;
      bytes = await downloadLegacy(page.cid, signal);
    }
    signal.throwIfAborted();
    const suffix = video.bvid || `av${video.aid}`;
    const part = pages.length > 1 ? `_P${pageNumber}` : '';
    const file = path.join(destination, `${safeName(title)} [${suffix}]${part}.xml`);
    await fs.promises.writeFile(file, bytes, { signal });
    return file;
  }

  function downloadDanmaku(url, title, destination, signal) {
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const work = download(url, title, destination, combined);
    active.add(work);
    return work.finally(() => active.delete(work));
  }

  function shutdown() {
    lifetime.abort();
    closing ??= Promise.allSettled([...active, workerPool?.shutdown()]);
    return closing;
  }

  return { downloadDanmaku, shutdown };
}

module.exports = { createDanmakuDownloader };
