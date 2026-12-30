const { createHash } = require('node:crypto');

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];

function mixinKeyFromUrls(imgUrl, subUrl) {
  function stem(url) {
    if (typeof url !== 'string' || !URL.canParse(url)) return '';
    const path = new URL(url).pathname;
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : '';
  }
  const img = stem(imgUrl), sub = stem(subUrl);
  if (!img || !sub) return null;
  const keys = img + sub;
  if (keys.length < 64) return null;
  return MIXIN_KEY_ENC_TAB.slice(0, 32).map(index => keys[index]).join('');
}

function signWbiParams(params, mixinKey, nowSec = Math.floor(Date.now() / 1000)) {
  const fields = { ...params, wts: nowSec };
  const query = Object.keys(fields).sort()
    .filter(key => key !== 'w_rid' && fields[key] != null)
    .map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(fields[key]).replace(/[!'()*]/g, '')))
    .join('&');
  const digest = createHash('md5').update(query + mixinKey).digest('hex');
  return query + '&w_rid=' + digest;
}

function createWbiSigner({ requestJson, cookieHeader, ttlMs = 30 * 60 * 1000, now = Date.now }) {
  const url = 'https://api.bilibili.com/x/web-interface/nav';
  let cache, pending, generation = 0;

  async function getMixinKey(signal) {
    signal?.throwIfAborted();
    if (cache && now() < cache.expires) return cache.key;
    if (!pending) {
      const work = { controller: new AbortController(), waiters: 0 };
      work.promise = fetchKey(work.controller.signal, generation).finally(() => {
        if (pending === work) pending = undefined;
      });
      pending = work;
    }
    // The nav request belongs to all downloads waiting for this key.
    const work = pending;
    work.waiters++;
    let onAbort;
    try {
      if (!signal) return await work.promise;
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([work.promise, cancelled]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (--work.waiters === 0 && signal?.aborted) {
        if (pending === work) pending = undefined;
        work.controller.abort(signal.reason);
      }
    }
  }

  async function fetchKey(signal, version) {
    const headers = { Referer: 'https://www.bilibili.com/' };
    const cookie = cookieHeader(url);
    if (cookie) headers.Cookie = cookie;
    const response = await requestJson(url, headers, { signal });
    signal?.throwIfAborted();
    const images = response?.data?.wbi_img;
    const key = mixinKeyFromUrls(images?.img_url, images?.sub_url);
    if (key && version === generation) cache = { key, expires: now() + ttlMs };
    return key;
  }

  function invalidate() {
    generation++;
    pending = undefined;
    cache = undefined;
  }

  return { getMixinKey, invalidate };
}

module.exports = { MIXIN_KEY_ENC_TAB, mixinKeyFromUrls, signWbiParams, createWbiSigner };
