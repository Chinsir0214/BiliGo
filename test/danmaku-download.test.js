const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const { createDanmakuDownloader } = require('../src/download/danmaku');
const { createDanmakuWorkerPool } = require('../src/download/danmaku-pool');
const { xmlToAss } = require('../src/danmaku/xml-to-ass');

function createHarness({ body, chunks, encoding, status = 200, maxBytes = 1024 * 1024, responseError, data = { pages: [{ cid: 60521536 }] } }) {
  const requests = [];
  const protoRequests = [];
  const viewRequests = [];
  const writes = [];
  const https = {
    get(url, options, onResponse) {
      const protobuf = new URL(url).pathname.startsWith('/x/v2/dm/');
      (protobuf ? protoRequests : requests).push({ url, options });
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = error => { if (error) queueMicrotask(() => req.emit('error', error)); };
      queueMicrotask(() => {
        const response = new EventEmitter();
        response.statusCode = protobuf ? 404 : status;
        response.headers = encoding ? { 'content-encoding': encoding } : {};
        response.destroy = () => {};
        onResponse(response);
        if (protobuf) return response.emit('end');
        // Split the body to exercise chunk boundaries, including UTF-8 characters.
        if (chunks) for (const chunk of chunks) response.emit('data', chunk);
        else for (let i = 0; i < body.length; i += 3) response.emit('data', body.subarray(i, i + 3));
        if (responseError) response.emit('error', responseError);
        response.emit('end');
      });
      return req;
    }
  };
  const dependencies = {
    httpsClient: https, maxTextBytes: maxBytes,
    requestJson: async (url, headers, options) => {
      viewRequests.push({ url, headers, options });
      if (new URL(url).pathname === '/x/web-interface/nav') return { code: -101 };
      return { code: 0, data };
    },
    cookieHeader: () => 'test-cookie',
    fs: { promises: { writeFile: async (file, bytes) => writes.push([file, Buffer.from(bytes).toString('utf8')]) } },
    path, safeName: value => value
  };
  return { ...createDanmakuDownloader(dependencies), requests, protoRequests, viewRequests, writes };
}

const xml = '<?xml version="1.0" encoding="UTF-8"?><i><chatid>60521536</chatid><d p="1,1,25">你好 &amp; 世界</d></i>';
const videoUrl = 'https://www.bilibili.com/video/av34547179';

test('downloads the requested part by page number and defaults to P1', async () => {
  const harness = createHarness({ body: Buffer.from(xml), data: {
    cid: 90,
    pages: [{ page: 2, cid: 102 }, { page: 1, cid: 101 }, { page: 3, cid: 103 }]
  } });
  const url = 'https://www.bilibili.com/video/BV123';
  await harness.downloadDanmaku(`${url}?p=3`, '第三 P', 'stage');
  await harness.downloadDanmaku(url, '第一 P', 'stage');
  assert.deepEqual(harness.requests.map(({ url }) => new URL(url).searchParams.get('oid')), ['103', '101']);
  assert.deepEqual(harness.viewRequests[0], {
    url: 'https://api.bilibili.com/x/web-interface/view?bvid=BV123',
    headers: { Referer: 'https://www.bilibili.com/', Cookie: 'test-cookie' },
    options: { signal: harness.requests[0].options.signal }
  });
});

test('uses the top-level cid for single videos and a listed P1 without a cid', async () => {
  for (const data of [{ cid: 60521536 }, { cid: 60521536, pages: [{ page: 1 }] }]) {
    const harness = createHarness({ body: Buffer.from(xml), data });
    await harness.downloadDanmaku(`${videoUrl}?p=1`, '测试弹幕', 'stage');
    assert.equal(harness.requests[0].options.headers.Referer, 'https://www.bilibili.com/');
    assert.equal(harness.requests[0].url, 'https://api.bilibili.com/x/v1/dm/list.so?oid=60521536');
    assert.equal(harness.viewRequests[0].url, 'https://api.bilibili.com/x/web-interface/view?aid=34547179');
  }
});

test('rejects malformed and ambiguous part numbers before requesting metadata', async () => {
  const harness = createHarness({ body: Buffer.from(xml) });
  for (const query of ['p=', 'p=0', 'p=-1', 'p=2x', 'p=1.5', 'p=9007199254740992', 'p=1&P=2']) {
    await assert.rejects(harness.downloadDanmaku(`${videoUrl}?${query}`, '测试弹幕', 'stage'), /分 P 编号无效/);
  }
  assert.equal(harness.viewRequests.length, 0);
  assert.equal(harness.protoRequests.length, 0);
  assert.equal(harness.requests.length, 0);
  assert.equal(harness.writes.length, 0);
});

test('rejects missing parts and missing cids without downloading P1', async () => {
  for (const [data, page, error] of [
    [{ cid: 101 }, 2, /没有第 2 P/],
    [{ pages: [{ page: 1, cid: 101 }, { page: 3, cid: 103 }] }, 2, /没有第 2 P/],
    [{ cid: 101, pages: [{ page: 1, cid: 101 }, { page: 2 }] }, 2, /无法获取视频第 2 P 弹幕/]
  ]) {
    const harness = createHarness({ body: Buffer.from(xml), data });
    await assert.rejects(harness.downloadDanmaku(`${videoUrl}?p=${page}`, '测试弹幕', 'stage'), error);
    assert.equal(harness.protoRequests.length, 0);
    assert.equal(harness.requests.length, 0);
    assert.equal(harness.writes.length, 0);
  }
});

for (const [label, encoding, encode] of [
  ['uncompressed', undefined, value => value],
  ['gzip', 'gzip', zlib.gzipSync],
  ['zlib deflate', 'deflate', zlib.deflateSync],
  ['raw deflate', 'deflate', zlib.deflateRawSync]
]) {
  test(`downloads valid ${label} danmaku XML`, async () => {
    const harness = createHarness({ body: encode(Buffer.from(xml)), encoding });
    const file = await harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage');
    assert.equal(file, path.join('stage', '测试弹幕 [av34547179].xml'));
    assert.deepEqual(harness.writes[0], [file, xml]);
    assert.deepEqual(harness.protoRequests.map(({ url }) => new URL(url).pathname), ['/x/v2/dm/web/view']);
    assert.deepEqual(harness.requests.map(({ url }) => url), ['https://api.bilibili.com/x/v1/dm/list.so?oid=60521536']);
    assert.equal(harness.requests[0].options.headers['Accept-Encoding'], 'gzip, deflate');
  });
}

test('rejects non-XML and malformed XML before writing a file', async () => {
  for (const content of [
    '{"code":-1}', '<i><d>broken</i>', '<i><d>bad &amp</d></i>',
    '<i x="bad &bogus;"></i>', '<i>foo]]>bar</i>',
    '<i x="one" x="two"/>', '<i><!-- bad -- comment --></i>',
    '<i>&#0;</i>'
  ]) {
    const harness = createHarness({ body: zlib.deflateRawSync(Buffer.from(content)), encoding: 'deflate' });
    await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage'), /弹幕响应不是有效 XML/);
    assert.equal(harness.writes.length, 0);
  }
});

test('accepts valid escaped text, CDATA and comments', async () => {
  const content = '<i x="a &amp; b"><!-- okay --><d><![CDATA[<raw> &]]></d></i>';
  const harness = createHarness({ body: Buffer.from(content) });
  await harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage');
  assert.equal(harness.writes[0][1], content);
});

test('preserves UTF-8 bytes and the original handling of leading byte order marks', async () => {
  for (let count = 0; count <= 3; count += 1) {
    const body = Buffer.from('\uFEFF'.repeat(count) + '<i>🌙</i>');
    const harness = createHarness({ body });
    await harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage');
    assert.equal(harness.writes[0][1], '\uFEFF'.repeat(Math.max(0, count - 2)) + '<i>🌙</i>');
  }
});

test('rejects malformed compression, unsupported encoding and invalid UTF-8', async () => {
  for (const [body, encoding, message] of [
    [Buffer.from('garbage'), 'deflate', /弹幕响应解码失败/],
    [Buffer.from(xml), 'br', /不支持的弹幕响应压缩格式/],
    [Buffer.from([0xff]), undefined, /弹幕响应解码失败/]
  ]) {
    const harness = createHarness({ body, encoding });
    await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage'), message);
    assert.equal(harness.writes.length, 0);
  }
});

test('limits inflated response size before writing a file', async () => {
  const harness = createHarness({ body: zlib.deflateRawSync(Buffer.from(xml.repeat(20))), encoding: 'deflate', maxBytes: 200 });
  await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage'), /弹幕响应解压后过大/);
  assert.equal(harness.writes.length, 0);
});

test('rejects oversized compressed body before a following end can resolve a valid prefix', async () => {
  const validPrefix = Buffer.from(xml);
  const harness = createHarness({
    body: validPrefix,
    chunks: [validPrefix, Buffer.from('x')],
    maxBytes: validPrefix.length
  });
  await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage'), /响应体过大/);
  assert.equal(harness.writes.length, 0);
});

test('rejects a response stream error even if end follows', async () => {
  const harness = createHarness({ body: Buffer.from(xml), responseError: new Error('socket broken') });
  await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage'), /socket broken/);
  assert.equal(harness.writes.length, 0);
});

test('rejects an HTTP error even when its body resembles valid XML', async () => {
  const harness = createHarness({ body: Buffer.from(xml), status: 412 });
  await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage'), /HTTP 412/);
  assert.equal(harness.writes.length, 0);
});

test('cancelling validation stops the worker before the download settles', async t => {
  const controller = new AbortController();
  const harness = createHarness({ body: Buffer.from(xml) });
  let exited = false;
  const onWorker = worker => {
    worker.once('exit', () => { exited = true; });
    controller.abort(new Error('下载已取消'));
  };
  process.once('worker', onWorker);
  t.after(() => process.removeListener('worker', onWorker));
  await assert.rejects(harness.downloadDanmaku(videoUrl, '测试弹幕', 'stage', controller.signal), /下载已取消/);
  assert.equal(exited, true);
  for (const request of [harness.requests[0], harness.viewRequests[0]]) {
    assert.equal(request.options.signal.aborted, true);
    assert.equal(request.options.signal.reason, controller.signal.reason);
  }
  assert.equal(harness.writes.length, 0);
});

test('bounded workers handle queued cancellation, reuse, failure recovery and idle release', async t => {
  const workers = [];
  const track = worker => workers.push(worker);
  process.on('worker', track);
  t.after(() => process.removeListener('worker', track));
  const pool = createDanmakuWorkerPool({ limit: 1, idleMs: 50 });
  const decode = (source, signal) => pool.decode(new TextEncoder().encode(source).buffer, 'identity', 1024, signal);
  const first = decode('<i>one</i>');
  const controller = new AbortController();
  const cancelled = decode('<i>two</i>', controller.signal);
  const third = decode('<i>three</i>');
  controller.abort(new Error('下载已取消'));
  await assert.rejects(cancelled, /下载已取消/);
  assert.equal(new TextDecoder().decode(await first), '<i>one</i>');
  assert.equal(new TextDecoder().decode(await third), '<i>three</i>');
  assert.equal(workers.length, 1);

  const failed = decode('<i>');
  const recovered = decode('<i/>');
  await assert.rejects(failed, /弹幕响应不是有效 XML/);
  assert.equal(new TextDecoder().decode(await recovered), '<i/>');
  assert.equal(workers.length, 1);
  workers[0].ref();
  await once(workers[0], 'exit');
});

// A 1000 ms page size makes the duration fallback observable with short video fixtures.
function protoView(total, specialDms = []) {
  const fields = [Buffer.from([0x08, 1, 0x22, 5, 0x08, 0xe8, 0x07, 0x10, total])];
  for (const url of specialDms) {
    const bytes = Buffer.from(url);
    assert.ok(bytes.length < 128);
    fields.push(Buffer.from([0x32, bytes.length]), bytes);
  }
  return Buffer.concat(fields);
}

function protoElement(id, progress, mode, text) {
  const content = Buffer.from(text);
  const elem = Buffer.concat([Buffer.from([0x08, id, 0x10, progress, 0x18, mode, 0x20, 25, 0x3a, content.length]), content]);
  // All varints in these element fixtures fit in one byte.
  assert.ok(Math.max(id, progress, mode, elem.length) < 128);
  return Buffer.concat([Buffer.from([0x0a, elem.length]), elem]);
}

function navKeys(index) {
  const stem = (index % 2 ? 'a' : 'b').repeat(32);
  const url = 'https://i0.hdslb.com/bfs/wbi/' + stem + '.png';
  return { code: -101, data: { wbi_img: { img_url: url, sub_url: url } } };
}

function createProtoHarness({ respond, data = { cid: 101 }, nav = navKeys, maxBytes = 1024 * 1024 }) {
  const requests = [];
  const navRequests = [];
  const writes = [];
  const cookieHeader = url => 'fixture=' + new URL(url).pathname;
  const downloader = createDanmakuDownloader({
    requestJson: async (url, headers, options) => {
      const endpoint = new URL(url);
      if (endpoint.pathname === '/x/web-interface/nav') {
        navRequests.push({ endpoint, headers, options });
        return nav(navRequests.length);
      }
      assert.equal(endpoint.pathname, '/x/web-interface/view');
      return { code: 0, data };
    },
    httpClient: {
      async requestBufferWithHeaders(url, headers, options) {
        const endpoint = new URL(url);
        requests.push({ endpoint, headers, options });
        if (endpoint.pathname === '/x/v1/dm/list.so') return { body: Buffer.from(xml), headers: {} };
        const response = await respond(endpoint, options);
        return Buffer.isBuffer(response) ? { body: response, headers: {} } : response;
      }
    },
    cookieHeader, maxTextBytes: maxBytes, path, safeName: value => value,
    fs: { promises: { writeFile: async (file, bytes) => writes.push([file, Buffer.from(bytes).toString('utf8')]) } }
  });
  return { ...downloader, requests, navRequests, writes };
}

test('downloads signed protobuf segments concurrently and writes sorted, deduplicated mode 6 and 7 XML', async () => {
  const advanced = protoElement(7, 90, 7, '[0,0,1,2,"高级"]');
  const reverse = protoElement(6, 10, 6, '逆向');
  const segments = [
    { body: zlib.gzipSync(advanced), headers: { 'content-encoding': 'gzip' } },
    Buffer.alloc(0),
    { body: zlib.deflateRawSync(reverse), headers: { 'content-encoding': 'deflate' } },
    advanced
  ];
  let active = 0, peak = 0;
  const harness = createProtoHarness({ respond: async endpoint => {
    if (endpoint.pathname.endsWith('/view')) return protoView(4);
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return segments[Number(endpoint.searchParams.get('segment_index')) - 1];
  } });
  const file = await harness.downloadDanmaku(videoUrl, '测试', 'stage');
  assert.equal(file, path.join('stage', '测试 [av34547179].xml'));
  assert.equal(harness.writes.length, 1);
  const [[written, output]] = harness.writes;
  assert.equal(written, file);
  assert.match(output, /<chatid>101<\/chatid>/);
  assert.match(output, /<state>1<\/state>/);
  assert.deepEqual(output.match(/<d p="[^"]+">[^<]*<\/d>/g), [
    '<d p="0.01,6,25,0,0,0,,6,0">逆向</d>',
    '<d p="0.09,7,25,0,0,0,,7,0">[0,0,1,2,"高级"]</d>'
  ]);
  assert.equal(peak, 3);
  assert.equal(harness.navRequests.length, 1);
  const [view, ...parts] = harness.requests;
  assert.equal(view.endpoint.pathname, '/x/v2/dm/web/view');
  assert.equal(view.endpoint.searchParams.get('pid'), '34547179');
  assert.deepEqual(parts.map(part => part.endpoint.searchParams.get('segment_index')).sort(), ['1', '2', '3', '4']);
  assert.ok(parts.every(part => part.endpoint.pathname === '/x/v2/dm/wbi/web/seg.so'));
  for (const { endpoint, headers, options } of harness.requests) {
    assert.equal(endpoint.origin, 'https://api.bilibili.com');
    assert.equal(endpoint.searchParams.get('type'), '1');
    assert.equal(endpoint.searchParams.get('oid'), '101');
    assert.match(endpoint.searchParams.get('wts'), /^\d+$/);
    assert.match(endpoint.searchParams.get('w_rid'), /^[\da-f]{32}$/);
    assert.equal(headers.Cookie, 'fixture=' + endpoint.pathname);
    assert.equal(headers.Origin, 'https://www.bilibili.com');
    assert.equal(headers.Referer, 'https://www.bilibili.com/');
    assert.equal(headers['Accept-Encoding'], 'gzip, deflate');
    assert.equal(options.maxBytes, 1024 * 1024);
    assert.equal(options.acceptStatus(200), true);
    assert.equal(options.acceptStatus(206), false);
    assert.equal(options.signal.aborted, false);
  }
});

test('accepts valid segment length bytes that resemble the start of an XML or JSON error', async () => {
  const texts = ['x'.repeat(50), 'y'.repeat(113)];
  const segments = texts.map((text, i) => protoElement(i + 1, 0, 1, text));
  assert.deepEqual(segments.map(bytes => [...bytes.subarray(0, 2)]), [[0x0a, 0x3c], [0x0a, 0x7b]]);
  const harness = createProtoHarness({ respond: endpoint => endpoint.pathname.endsWith('/view')
    ? protoView(2) : segments[Number(endpoint.searchParams.get('segment_index')) - 1] });
  await harness.downloadDanmaku(videoUrl, 'wire', 'stage');
  assert.ok(harness.requests.every(({ endpoint }) => endpoint.pathname !== '/x/v1/dm/list.so'));
  for (const text of texts) assert.ok(harness.writes[0][1].includes('>' + text + '</d>'));
});

test('derives unsigned segment counts from single-video and selected part duration when total is zero', async () => {
  for (const [data, query, cid, count] of [
    [{ cid: 101, duration: 2.1 }, '', '101', 3],
    [{ duration: 120, pages: [{ page: 1, cid: 101 }, { page: 2, cid: 202, duration: 1.1 }] }, '?p=2', '202', 2]
  ]) {
    const harness = createProtoHarness({
      data, nav: () => ({ code: -101 }),
      respond: endpoint => endpoint.pathname.endsWith('/view') ? protoView(0) : Buffer.alloc(0)
    });
    await harness.downloadDanmaku(videoUrl + query, 'duration', 'stage');
    const [view, ...parts] = harness.requests;
    assert.equal(view.endpoint.pathname, '/x/v2/dm/web/view');
    assert.equal(view.endpoint.searchParams.get('oid'), cid);
    assert.equal(view.endpoint.searchParams.has('w_rid'), false);
    assert.ok(parts.every(({ endpoint }) => endpoint.pathname === '/x/v2/dm/web/seg.so' && endpoint.searchParams.get('oid') === cid));
    assert.deepEqual(parts.map(({ endpoint }) => Number(endpoint.searchParams.get('segment_index'))).sort(),
      Array.from({ length: count }, (_, i) => i + 1));
    assert.equal(harness.writes.length, 1);
  }
});

test('refreshes a rejected WBI key once and retries the affected view or segment', async () => {
  for (const target of ['view', 'seg.so']) {
    const attempts = [];
    const harness = createProtoHarness({ respond: endpoint => {
      if (endpoint.pathname.endsWith('/' + target)) {
        attempts.push(endpoint);
        if (attempts.length === 1) {
          return { body: Buffer.from(' \n{"code":-352}'), headers: target === 'view' ? {} : { 'content-type': 'application/json' } };
        }
      }
      return endpoint.pathname.endsWith('/view') ? protoView(1) : protoElement(3, 0, 1, 'retry');
    } });
    await harness.downloadDanmaku(videoUrl, 'retry', 'stage');
    assert.equal(harness.navRequests.length, 2);
    assert.equal(attempts.length, 2);
    for (const endpoint of attempts) assert.equal(endpoint.pathname, target === 'view' ? '/x/v2/dm/web/view' : '/x/v2/dm/wbi/web/' + target);
    assert.notEqual(attempts[0].searchParams.get('w_rid'), attempts[1].searchParams.get('w_rid'));
    assert.equal(harness.requests.length, 3);
    assert.match(harness.writes[0][1], />retry<\/d>/);
  }
});

test('shares one WBI refresh when three in-flight segments all receive -352', async () => {
  const signatures = [[], [], []];
  const firstWave = Promise.withResolvers();
  const harness = createProtoHarness({ respond: async endpoint => {
    if (endpoint.pathname.endsWith('/view')) return protoView(3);
    const index = Number(endpoint.searchParams.get('segment_index'));
    const attempts = signatures[index - 1];
    attempts.push(endpoint.searchParams.get('w_rid'));
    if (attempts.length === 1) {
      if (signatures.every(values => values.length === 1)) firstWave.resolve();
      await firstWave.promise;
      return { body: Buffer.from('{"code":-352}'), headers: { 'content-type': 'application/json' } };
    }
    return protoElement(index, index, 1, 'segment' + index);
  } });
  await harness.downloadDanmaku(videoUrl, 'retry', 'stage');
  assert.equal(harness.navRequests.length, 2);
  assert.equal(harness.writes.length, 1);
  assert.ok(harness.requests.every(({ endpoint }) => endpoint.pathname !== '/x/v1/dm/list.so'));
  for (const [i, attempts] of signatures.entries()) {
    assert.equal(attempts.length, 2);
    assert.ok(attempts.every(signature => /^[a-f\d]{32}$/.test(signature)));
    assert.notEqual(attempts[0], attempts[1]);
    assert.ok(harness.writes[0][1].includes('>segment' + (i + 1) + '</d>'));
  }
});

test('aborts both in-flight siblings on a segment failure and writes the fallback once', async () => {
  const siblingsReady = Promise.withResolvers();
  const started = [];
  const stopped = [];
  const harness = createProtoHarness({ respond: async (endpoint, { signal }) => {
    if (endpoint.pathname.endsWith('/view')) return protoView(5);
    const index = Number(endpoint.searchParams.get('segment_index'));
    started.push(index);
    if (index === 1) {
      await siblingsReady.promise;
      throw new Error('segment 1 failed');
    }
    const aborted = once(signal, 'abort');
    if (started.includes(2) && started.includes(3)) siblingsReady.resolve();
    await aborted;
    // Let the mock transports reject on a later turn, as real socket shutdown can.
    await new Promise(resolve => setImmediate(resolve));
    stopped.push(index);
    throw new Error('socket closed for segment ' + index);
  } });
  const file = await harness.downloadDanmaku(videoUrl, 'fallback', 'stage');
  // node:test reports any unhandled rejection without a test-installed process listener.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started.sort(), [1, 2, 3]);
  assert.deepEqual(stopped.sort(), [2, 3]);
  assert.equal(harness.requests.filter(({ endpoint }) => endpoint.pathname === '/x/v1/dm/list.so').length, 1);
  assert.deepEqual(harness.writes, [[file, xml]]);
});

test('accepts empty or whitespace-padded success statuses and blank content encoding', async () => {
  for (const [biliStatus, grpcStatus] of [['', ' \t'], ['\t ', ' 0 '], [' 0 ', '']]) {
    const headers = { 'bili-status-code': biliStatus, 'grpc-status': grpcStatus, 'content-encoding': ' \t ' };
    const harness = createProtoHarness({ respond: endpoint => ({
      headers, body: endpoint.pathname.endsWith('/view') ? protoView(1) : protoElement(1, 1, 1, 'valid')
    }) });
    await harness.downloadDanmaku(videoUrl, 'status', 'stage');
    assert.deepEqual(harness.requests.map(({ endpoint }) => endpoint.pathname),
      ['/x/v2/dm/web/view', '/x/v2/dm/wbi/web/seg.so']);
    assert.equal(harness.writes.length, 1);
    assert.match(harness.writes[0][1], />valid<\/d>/);
  }
});

test('cancelling a segment request rejects without downloading fallback XML or writing a file', async () => {
  const controller = new AbortController();
  const reason = new Error('下载已取消');
  const harness = createProtoHarness({ respond: (endpoint, { signal }) => {
    if (endpoint.pathname.endsWith('/view')) return protoView(1);
    controller.abort(reason);
    signal.throwIfAborted();
    return Buffer.alloc(0);
  } });
  await assert.rejects(harness.downloadDanmaku(videoUrl, '取消', 'stage', controller.signal), error => error === reason);
  assert.deepEqual(harness.requests.map(({ endpoint }) => endpoint.pathname), ['/x/v2/dm/web/view', '/x/v2/dm/wbi/web/seg.so']);
  assert.equal(harness.writes.length, 0);
});

test('rejects oversized accumulated segments and serialized XML without fetching list.so or writing', async () => {
  // Repeated copies of a single dmid shrink to one XML row, so only cumulative bytes can exceed 600.
  const repeated = Buffer.concat(Array(25).fill(protoElement(1, 0, 1, 'copy')));
  assert.ok(repeated.length < 600 && repeated.length * 2 > 600);
  for (const [total, segment, maxBytes] of [[2, repeated, 600], [1, Buffer.alloc(0), 32]]) {
    const harness = createProtoHarness({
      maxBytes, respond: endpoint => endpoint.pathname.endsWith('/view') ? protoView(total) : segment
    });
    await assert.rejects(harness.downloadDanmaku(videoUrl, 'limit', 'stage'), /响应体过大|弹幕响应解压后过大/);
    assert.ok(harness.requests.every(({ endpoint }) => endpoint.pathname !== '/x/v1/dm/list.so'));
    assert.equal(harness.writes.length, 0);
  }
});

test('merges credential-free special CDN packages into XML and compiles their BAS text', async () => {
  const urls = ['https://i0.hdslb.com/bfs/dm/text.bin', '//i1.hdslb.com/bfs/dm/sub/dir/path.bin',
    'http://I0.HDSLB.COM/bfs/dm/text.bin#duplicate', 'http://s2.hdslb.com/bfs/dm/empty.bin?version=1'];
  const bas = 'def text caption { content = "BAS text" }';
  const harness = createProtoHarness({ respond: endpoint => {
    if (endpoint.pathname.endsWith('/view')) return protoView(1, urls);
    if (endpoint.pathname.endsWith('/seg.so')) return Buffer.concat([
      protoElement(1, 0, 1, 'regular'), protoElement(2, 10, 8, 'main-code')
    ]);
    if (endpoint.pathname.endsWith('text.bin')) return {
      headers: { 'content-encoding': 'gzip' },
      body: zlib.gzipSync(Buffer.concat([protoElement(3, 20, 9, bas), protoElement(4, 30, 8, 'cdn-code')]))
    };
    if (endpoint.pathname.endsWith('path.bin')) return protoElement(5, 40, 7, '[0,0,1,2,"advanced"]');
    return Buffer.alloc(0);
  } });
  await harness.downloadDanmaku(videoUrl, 'BAS', 'stage');
  const cdn = harness.requests.slice(2);
  assert.deepEqual(cdn.map(({ endpoint }) => endpoint.href), [
    urls[0], 'https:' + urls[1], 'https://s2.hdslb.com/bfs/dm/empty.bin?version=1'
  ]);
  for (const { headers, options } of cdn) {
    assert.deepEqual(headers, { Referer: 'https://www.bilibili.com/', 'Accept-Encoding': 'gzip, deflate' });
    assert.equal(options.allowRedirect, false);
    assert.equal(options.acceptStatus(200), true);
    assert.equal(options.acceptStatus(302), false);
    assert.equal(options.maxBytes, 1024 * 1024);
    assert.equal(options.signal, harness.requests[0].options.signal);
  }
  assert.equal(harness.writes.length, 1);
  const output = harness.writes[0][1];
  assert.match(output, /<maxlimit>3<\/maxlimit>/);
  assert.ok(output.includes('>' + bas + '</d>'));
  assert.doesNotMatch(output, /main-code|cdn-code/);
  const ass = xmlToAss(output);
  assert.match(ass, /regular/);
  assert.match(ass, /advanced/);
  assert.doesNotMatch(ass, /BAS text/);
  const { extractBasComments, compileBas, evaluateBas } = require('../src/danmaku/bas');
  const entries = extractBasComments(output);
  assert.deepEqual(entries, [{ startMs: 20, content: bas }]);
  const drawList = evaluateBas(compileBas(entries), 0.1);
  assert.deepEqual(drawList.map(item => item.content), ['BAS text']);
});

test('skips special package URLs outside the CDN authority and path allowlist', async () => {
  const urls = [
    'http://127.0.0.1/bfs/dm/a.bin', 'https://evil.example/bfs/dm/a.bin',
    'https://i0.hdslb.com/bfs/dm/../secret.bin', 'https://user:pass@i0.hdslb.com/bfs/dm/a.bin',
    'https://i0.hdslb.com/bfs/dm/sub/../a.bin', 'https://i0.hdslb.com:443/bfs/dm/a.bin',
    'http://i0.hdslb.com:80/bfs/dm/a.bin', 'https://i0.hdslb.com/bfs/dm/a..b.bin',
    'ftp://i0.hdslb.com/bfs/dm/a.bin', 'https://i0.hdslb.com/bfs/dm/file.txt',
    'https://i0.hdslb.com/BFS/DM/foo.bin'
  ];
  const harness = createProtoHarness({ respond: endpoint => endpoint.pathname.endsWith('/view')
    ? protoView(1, urls) : protoElement(1, 0, 1, 'regular') });
  await harness.downloadDanmaku(videoUrl, 'restricted', 'stage');
  assert.deepEqual(harness.requests.map(({ endpoint }) => endpoint.pathname),
    ['/x/v2/dm/web/view', '/x/v2/dm/wbi/web/seg.so']);
  assert.match(harness.writes[0][1], />regular<\/d>/);
});

test('limits special downloads to the first sixteen unique normalized URLs', async () => {
  const urls = Array.from({ length: 19 }, (_, i) => 'https://s0.hdslb.com/bfs/dm/' + i + '.bin');
  const view = protoView(1, ['bad', urls[0], ...urls]);
  const harness = createProtoHarness({ respond: endpoint => endpoint.pathname.endsWith('/view') ? view : Buffer.alloc(0) });
  await harness.downloadDanmaku(videoUrl, 'cap', 'stage');
  assert.deepEqual(harness.requests.slice(2).map(({ endpoint }) => endpoint.href), urls.slice(0, 16));
});

test('skips missing and corrupt CDN packages while retaining main segments and later packages', async () => {
  const urls = ['missing', 'corrupt', 'next'].map(name => 'https://i0.hdslb.com/bfs/dm/' + name + '.bin');
  const harness = createProtoHarness({ respond: (endpoint, options) => {
    if (endpoint.pathname.endsWith('/view')) return protoView(1, urls);
    if (endpoint.pathname.endsWith('/seg.so')) return protoElement(1, 0, 1, 'regular');
    if (endpoint.href === urls[0] && !options.acceptStatus(404)) throw new Error('请求失败（HTTP 404）');
    if (endpoint.href === urls[1]) return Buffer.from([0x0a, 0x7f]);
    return protoElement(2, 10, 9, 'remaining BAS');
  } });
  await harness.downloadDanmaku(videoUrl, 'partial', 'stage');
  assert.deepEqual(harness.requests.slice(2).map(({ endpoint }) => endpoint.href), urls);
  assert.equal(harness.writes.length, 1);
  assert.match(harness.writes[0][1], />regular<\/d>.*>remaining BAS<\/d>/);
});

test('stops on oversized CDN transfers, inflated bodies or combined segment bytes before XML fallback', async () => {
  const url = 'https://i0.hdslb.com/bfs/dm/limit.bin';
  const repeated = Buffer.concat(Array(20).fill(protoElement(1, 0, 1, 'repeat')));
  assert.ok(repeated.length < 512 && repeated.length * 2 > 512);
  for (const [response, error] of [
    [Buffer.alloc(513), /响应体过大/],
    [{ body: zlib.gzipSync(Buffer.alloc(513)), headers: { 'content-encoding': 'gzip' } }, /弹幕响应解压后过大/],
    [{ body: Buffer.from('unavailable'.repeat(30)), headers: { 'content-type': 'text/plain' } }, /弹幕响应解压后过大/],
    [repeated, /弹幕响应解压后过大/]
  ]) {
    const harness = createProtoHarness({ maxBytes: 512, respond: endpoint => {
      if (endpoint.pathname.endsWith('/view')) return protoView(1, [url]);
      return endpoint.pathname.endsWith('/seg.so') ? repeated : response;
    } });
    await assert.rejects(harness.downloadDanmaku(videoUrl, 'limit', 'stage'), error);
    assert.deepEqual(harness.requests.slice(2).map(({ endpoint }) => endpoint.href), [url]);
    assert.equal(harness.writes.length, 0);
  }
});

test('propagates cancellation of a CDN request without fetching later packages or XML', async () => {
  const urls = ['a', 'b'].map(name => 'https://i0.hdslb.com/bfs/dm/' + name + '.bin');
  const controller = new AbortController();
  const reason = new Error('下载已取消');
  const harness = createProtoHarness({ respond: (endpoint, { signal }) => {
    if (endpoint.pathname.endsWith('/view')) return protoView(1, urls);
    if (endpoint.pathname.endsWith('/seg.so')) return Buffer.alloc(0);
    controller.abort(reason);
    signal.throwIfAborted();
  } });
  await assert.rejects(harness.downloadDanmaku(videoUrl, 'cancel', 'stage', controller.signal), error => error === reason);
  assert.deepEqual(harness.requests.slice(2).map(({ endpoint }) => endpoint.href), [urls[0]]);
  assert.equal(harness.writes.length, 0);
});

test('keeps whitespace-sized protobuf elements under generic MIME types across 101 segments', async () => {
  const harness = createProtoHarness({ respond: endpoint => {
    if (endpoint.pathname.endsWith('/view')) return protoView(101);
    const id = Number(endpoint.searchParams.get('segment_index'));
    return { body: protoElement(id, 0, 1, 'x'.repeat(id % 2 ? 22 : 1)), headers: { 'content-type': 'text/plain' } };
  } });
  await harness.downloadDanmaku(videoUrl, 'long', 'stage');
  assert.match(harness.writes[0][1], /<maxlimit>101<\/maxlimit>/);
});

test('fetches and decodes uppercase .BIN special CDN URLs', async () => {
  const url = 'https://i0.hdslb.com/bfs/dm/SPECIAL.BIN';
  const bas = 'def text caption { content = "upper" }';
  const harness = createProtoHarness({ respond: endpoint => {
    if (endpoint.pathname.endsWith('/view')) return protoView(1, [url]);
    if (endpoint.pathname.endsWith('/seg.so')) return protoElement(1, 0, 1, 'regular');
    return protoElement(2, 20, 9, bas);
  } });
  await harness.downloadDanmaku(videoUrl, 'upper-bin', 'stage');
  assert.deepEqual(harness.requests.slice(2).map(({ endpoint }) => endpoint.href), [url]);
  assert.equal(harness.writes.length, 1);
  assert.match(harness.writes[0][1], />regular<\/d>.*>def text caption \{ content = "upper" \}<\/d>/);
});
