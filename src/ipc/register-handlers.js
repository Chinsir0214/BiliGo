const fs = require('node:fs');
const path = require('node:path');
const { assertExternalUrl } = require('../security');
const { isPlayableMediaPath, isDanmakuXmlPath, isDanmakuVideoPath } = require('../download/options');

function boundedString(value, max, label, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.length) || value.length > max) {
    throw new TypeError(label + '无效');
  }
  return value;
}

function realPathForAccess(target, message) {
  try { return fs.realpathSync.native(target); }
  catch { throw new Error(message); }
}

function registerHandlers({
  ipcMain, isTrustedSender, app, authSession, resourceParser, downloads, danmaku,
  checkForUpdates, shell, clipboard, dialog, getWindow
}) {
  const chosenFiles = new Set();
  const activeWindow = () => {
    const win = getWindow();
    return win && !win.isDestroyed() ? win : undefined;
  };

  function handle(channel, fn) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event)) throw new Error('IPC 请求来源无效');
      return fn(...args);
    });
  }

  async function openLocal(target, directory) {
    if (directory && (target == null || target === '')) target = downloads.getSettings().downloadDir;
    if (typeof target !== 'string' || !path.isAbsolute(target)) throw new Error('不允许打开该路径');
    const resolved = path.resolve(target);
    if (!downloads.isAllowedLocalPath(resolved)) {
      const directoryPath = directory && chosenFiles.size && realPathForAccess(resolved, '不允许打开该路径');
      if (![...chosenFiles].some(file => path.dirname(file) === directoryPath)) throw new Error('不允许打开该路径');
    }
    const stat = fs.statSync(resolved);
    if (directory ? !stat.isDirectory() : !stat.isFile() || !isPlayableMediaPath(resolved)) {
      throw new Error(directory ? '下载目录无效' : '文件不可用或不允许打开');
    }
    const err = await shell.openPath(resolved);
    if (err) throw new Error('打开失败：' + err);
    return true;
  }

  function danmakuFile(file, matches, label) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError(label + '路径无效');
    const resolved = realPathForAccess(file, '不允许使用该文件');
    if (!chosenFiles.has(resolved) && !downloads.isAllowedLocalPath(resolved)) throw new Error('不允许使用该文件');
    if (!matches(resolved) || !fs.statSync(resolved).isFile()) throw new TypeError(label + '文件无效');
    return resolved;
  }

  function danmakuInput(request, needsVideo = false) {
    const xml = danmakuFile(request?.xml, isDanmakuXmlPath, '弹幕 XML');
    const video = needsVideo || request.video != null ? danmakuFile(request.video, isDanmakuVideoPath, '视频') : undefined;
    const { style = {} } = request;
    if (!style || typeof style !== 'object' || Array.isArray(style)) throw new TypeError('弹幕样式无效');
    const options = {};
    for (const [key, min, max] of [['displayArea', 0.25, 1], ['fontSize', 24, 64], ['opacity', 0.1, 1], ['scrollDuration', 6, 14], ['speedFactor', 0.4, 1.6]]) {
      const value = style[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < min || value > max) throw new TypeError('弹幕样式参数无效：' + key);
      options[key] = value;
    }
    for (const key of ['preventShade', 'allowOverlap', 'mergeDuplicates']) {
      if (style[key] === undefined) continue;
      if (typeof style[key] !== 'boolean') throw new TypeError('弹幕样式参数无效：' + key);
      options[key] = style[key];
    }
    const { maxDensity, speedMode, blockedTypes } = style;
    if (maxDensity !== undefined) {
      if (!Number.isInteger(maxDensity) || maxDensity < 0 || maxDensity > 500) throw new TypeError('弹幕样式参数无效：maxDensity');
      options.maxDensity = maxDensity;
    }
    if (speedMode !== undefined) {
      if (!['fixed', 'auto'].includes(speedMode)) throw new TypeError('弹幕样式参数无效：speedMode');
      options.speedMode = speedMode;
    }
    if (blockedTypes !== undefined) {
      const allowed = ['scroll', 'top', 'bottom', 'reverse', 'color', 'special'];
      if (!Array.isArray(blockedTypes) || Array.from(blockedTypes).some(type => !allowed.includes(type))) {
        throw new TypeError('弹幕样式参数无效：blockedTypes');
      }
      options.blockedTypes = [...new Set(blockedTypes)];
    }
    return { xml, video, outputDir: path.dirname(needsVideo ? video : xml), style: options };
  }

  handle('app:version', () => app.getVersion());
  handle('login:start', () => authSession.createLogin());
  handle('login:cancel', () => authSession.cancelLogin());
  handle('login:logout', () => authSession.logout());
  handle('login:status', async () => {
    const profile = await authSession.getProfile();
    return { loggedIn: Boolean(profile), profile };
  });
  handle('resource:parse', url => resourceParser.parseResource(url));
  handle('update:check', () => checkForUpdates());
  handle('download:start', data => downloads.download(data));
  handle('download:start-batch', items => downloads.downloadBatch(items));
  handle('download:cancel', id => downloads.cancel(boundedString(id, 80, '下载任务 ID')));
  handle('download:retry', id => downloads.retry(boundedString(id, 80, '下载任务 ID')));
  handle('queue:list', () => downloads.listQueue());
  handle('history:list', () => downloads.readHistory());
  handle('danmaku:choose-file', async kind => {
    if (kind !== 'xml' && kind !== 'video') throw new TypeError('弹幕输入类型无效');
    const xml = kind === 'xml';
    const result = await dialog.showOpenDialog(activeWindow(), {
      title: xml ? '选择弹幕 XML' : '选择视频文件',
      properties: ['openFile'],
      filters: [xml ? { name: '弹幕 XML', extensions: ['xml'] } : { name: '视频', extensions: ['mp4', 'mkv', 'webm', 'mov'] }]
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const file = fs.realpathSync.native(result.filePaths[0]);
    if (!(xml ? isDanmakuXmlPath(file) : isDanmakuVideoPath(file))) throw new TypeError('选择的文件格式无效');
    chosenFiles.add(file);
    return file;
  });
  handle('danmaku:export-ass', request => danmaku.exportAss(danmakuInput(request)));
  handle('danmaku:render-video', request => {
    const { format, smoothFps } = request ?? {};
    if (format !== 'mp4' && format !== 'mkv') throw new TypeError('弹幕视频格式无效');
    if (![undefined, false, true, 60, 120].includes(smoothFps)) throw new TypeError('弹幕帧率选项无效');
    return danmaku.renderVideo({ ...danmakuInput(request, true), format, smoothFps });
  });
  handle('danmaku:preview', request => {
    const time = request?.time;
    if (time !== undefined && (!Number.isFinite(time) || time < 0)) throw new TypeError('预览时间无效');
    return danmaku.preview({ ...danmakuInput(request), time });
  });
  handle('danmaku:cancel', () => danmaku.cancel());
  handle('history:clear', () => { downloads.writeHistory([]); return true; });
  handle('history:remove', ids => {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.length <= 80)) {
      throw new TypeError('记录 ID 列表无效');
    }
    const remove = new Set(ids);
    downloads.writeHistory(downloads.readHistory().filter(item => !remove.has(item?.id)));
    return true;
  });
  handle('settings:get', () => downloads.getSettings());
  handle('settings:set', changes => downloads.setSettings(changes));
  handle('settings:reset', () => downloads.resetSettings());
  handle('settings:chooseDir', async () => {
    const result = await dialog.showOpenDialog(activeWindow(),
      { properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    return downloads.setSettings({ downloadDir: result.filePaths[0] }).downloadDir;
  });
  handle('shell:open', target => openLocal(target, true));
  handle('video:play-local', file => openLocal(file, false));
  handle('video:open', url => shell.openExternal(assertExternalUrl(url)));
  handle('clipboard:write', value => {
    clipboard.writeText(boundedString(value, 65536, '剪贴板文本', true));
    return true;
  });
}

module.exports = { registerHandlers };
