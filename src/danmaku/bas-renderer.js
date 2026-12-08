const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PARTITION = 'bas-renderer';
const page = path.join(__dirname, 'bas-canvas.html');
const preload = path.join(__dirname, 'bas-canvas-preload.js');
const allowedUrls = new Set([page, preload, path.join(__dirname, 'bas-canvas-renderer.js')]
  .map(file => pathToFileURL(file).href));

// Electron has one webRequest listener per event on each shared Session.
const partitionUsers = new WeakMap();
function limitSession(ses) {
  const users = partitionUsers.get(ses) || 0;
  if (!users) ses.webRequest.onBeforeRequest((details, reply) => reply({ cancel: !allowedUrls.has(details.url) }));
  partitionUsers.set(ses, users + 1);
}
function releaseSession(ses) {
  const users = partitionUsers.get(ses) - 1;
  if (users) partitionUsers.set(ses, users);
  else {
    partitionUsers.delete(ses);
    ses.webRequest.onBeforeRequest(null);
  }
}

function createBasRenderer({ BrowserWindow, session, ipcMain, idleMs = 30000 }) {
  const queue = [];
  let live, current, idleTimer, disposed = false, nextId = 0;

  function closeWindow() {
    clearTimeout(idleTimer);
    if (!live) return;
    const { win, contents, ses, lost, preventNavigation } = live;
    live = null;
    ipcMain.removeListener('bas:result', onResult);
    win.removeListener('closed', lost);
    contents.removeListener('render-process-gone', lost);
    contents.removeListener('will-navigate', preventNavigation);
    contents.removeListener('will-frame-navigate', preventNavigation);
    if (!win.isDestroyed()) win.destroy();
    releaseSession(ses);
  }

  function finish(job, error, bytes) {
    job.signal?.removeEventListener('abort', job.abort);
    if (current === job) current = null;
    if (bytes === undefined) job.reject(error);
    else job.resolve(bytes);
    startNext();
  }

  function onResult(event, result) {
    if (!live || event.sender !== live.contents || !current || result?.id !== current.id) return;
    if (result.error) return finish(current, new Error(String(result.error)));
    const { bytes } = result;
    if (!(bytes instanceof Uint8Array) || !bytes.length ||
        (current.format === 'rgba' && bytes.length !== current.width * current.height * 4)) {
      return finish(current, new Error('BAS 画布返回的数据无效'));
    }
    finish(current, null, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  function getWindow() {
    if (live) return live;
    const ses = session.fromPartition(PARTITION);
    limitSession(ses);
    let win;
    try {
      win = new BrowserWindow({
        show: false, width: 1, height: 1,
        webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true,
          backgroundThrottling: false, partition: PARTITION }
      });
    } catch (error) {
      releaseSession(ses);
      throw error;
    }
    const contents = win.webContents;
    function lost() {
      if (live?.win !== win) return;
      closeWindow();
      if (current) finish(current, new Error('BAS 画布窗口已关闭'));
    }
    const preventNavigation = event => event.preventDefault();
    live = { win, contents, ses, lost, preventNavigation, ready: null };
    ipcMain.on('bas:result', onResult);
    win.on('closed', lost);
    contents.on('render-process-gone', lost);
    contents.on('will-navigate', preventNavigation);
    contents.on('will-frame-navigate', preventNavigation);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    live.ready = win.loadFile(page);
    return live;
  }

  async function send(job) {
    try {
      const window = getWindow();
      await window.ready;
      if (current !== job || live !== window) return;
      const { id, width, height, format, drawList } = job;
      window.contents.send('bas:render', { id, width, height, format, drawList });
    } catch (error) {
      if (current !== job) return;
      closeWindow();
      finish(job, error);
    }
  }

  function startNext() {
    if (disposed || current) return;
    clearTimeout(idleTimer);
    current = queue.shift();
    if (current) send(current);
    else if (live) {
      idleTimer = setTimeout(closeWindow, idleMs);
      idleTimer.unref?.();
    }
  }

  function render(format, drawList, width, height, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (disposed) throw new Error('BAS 画布渲染器已关闭');
      if (!Array.isArray(drawList) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
          width <= 0 || height <= 0 || !Number.isSafeInteger(width * height * 4)) throw new Error('BAS 画布尺寸或数据无效');
      const job = { id: ++nextId, drawList, width, height, format, resolve, reject, signal, abort };
      function abort() {
        if (current === job) closeWindow();
        else queue.splice(queue.indexOf(job), 1);
        finish(job, signal.reason);
      }
      signal?.addEventListener('abort', abort, { once: true });
      queue.push(job);
      startNext();
    });
  }

  function destroy() {
    disposed = true;
    closeWindow();
    const error = new Error('BAS 画布渲染器已关闭');
    if (current) finish(current, error);
    for (const job of queue.splice(0)) finish(job, error);
  }

  return {
    renderPng: (drawList, width, height, signal) => render('png', drawList, width, height, signal),
    renderRgba: (drawList, width, height, signal) => render('rgba', drawList, width, height, signal),
    destroy
  };
}

module.exports = { createBasRenderer };
