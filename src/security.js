const fs = require('node:fs');
const path = require('node:path');

function parseUrl(value) {
  try { return new URL(String(value || '')); }
  catch { throw new Error('链接格式无效'); }
}

function isAllowedBilibiliHost(host) {
  return host === 'b23.tv' || host === 'bilibili.com' || host.endsWith('.bilibili.com');
}

function isSafeHttpsString(value, parsed) {
  return typeof value === 'string' && parsed.protocol === 'https:' && !parsed.username && !parsed.password;
}

function assertBilibiliUrl(value) {
  const parsed = parseUrl(value);
  if (!isSafeHttpsString(value, parsed) || !isAllowedBilibiliHost(parsed.hostname.toLowerCase())) {
    throw new Error('只支持 HTTPS Bilibili 链接');
  }
  return parsed.toString();
}

function assertExternalUrl(value) {
  const parsed = parseUrl(value);
  const host = parsed.hostname.toLowerCase();
  const releasePage = host === 'github.com' && /^\/Chinsir0214\/BiliGo(?:\/|$)/i.test(parsed.pathname);
  if (!isSafeHttpsString(value, parsed) || (!isAllowedBilibiliHost(host) && !releasePage)) {
    throw new Error('不允许打开该外部链接');
  }
  return parsed.toString();
}

function canonicalPath(value) {
  let existing = path.resolve(value);
  const missing = [];
  while (true) {
    try { return path.resolve(fs.realpathSync.native(existing), ...missing); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function isPathInside(root, target) {
  const relative = path.relative(canonicalPath(root), canonicalPath(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isAllowedLocalPath(target, roots) {
  if (typeof target !== 'string' || !target || !path.isAbsolute(target)) return false;
  return roots.some(root => {
    try { return Boolean(root && path.isAbsolute(root) && isPathInside(root, target)); }
    catch (_) { return false; }
  });
}

module.exports = { assertBilibiliUrl, assertExternalUrl, isAllowedLocalPath };
