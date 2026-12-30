const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { createAppRuntime } = require('../src/main');
const { createBasRenderer } = require('../src/danmaku/bas-renderer');
const { createAuthSession } = require('../src/auth/session');
const { createLocalDataReader } = require('../src/local-data');
const { createQueueStore } = require('../src/download/queue-store');
const { createTaskWorkspace } = require('../src/download/file-workspace');

function mainFixture(t, { settings = '{}', history = '[]', overrides = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'biligo-main-')));
  const dataDir = path.join(root, 'userData', 'bili-go');
  const downloadDir = path.join(root, 'downloads', 'BiliGo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const saved = {
    id: 'saved-task', title: 'saved', url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    contentModes: ['video-audio'], outputDir: downloadDir, queuedAt: '2026-01-01T00:00:00.000Z'
  };
  const reads = [];
  const writes = [];
  const readErrors = new Map();
  const queueWrites = [];
  const sent = [];
  const handlers = new Map();
  const put = (file, value) => fs.writeFileSync(path.join(dataDir, file), value);
  const read = file => fs.readFileSync(path.join(dataDir, file), 'utf8');
  const remove = file => fs.unlinkSync(path.join(dataDir, file));
  put('settings.json', settings);
  put('history.json', history);
  put('queue.json', JSON.stringify([saved]));

  const fileSystem = {
    ...fs,
    readFileSync(file, encoding) {
      const name = path.basename(file);
      reads.push(name);
      if (readErrors.has(name)) throw readErrors.get(name);
      return fs.readFileSync(file, encoding);
    },
    renameSync(source, target) {
      fs.renameSync(source, target);
      writes.push(path.basename(target));
    }
  };
  const contents = new EventEmitter();
  contents.setWindowOpenHandler = () => {};
  contents.send = (...message) => sent.push(message);
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = contents; }
    setMenuBarVisibility() {}
    loadFile() {}
    isDestroyed() { return false; }
  }

  const app = new EventEmitter();
  const exit = Promise.withResolvers();
  let completedQuits = 0;
  app.getPath = key => path.join(root, key);
  app.whenReady = async () => {};
  app.requestSingleInstanceLock = () => true;
  app.getVersion = () => '1.3.0';
  app.quit = () => {
    let prevented = false;
    app.emit('before-quit', { preventDefault() { prevented = true; } });
    if (!prevented) {
      completedQuits++;
      exit.resolve();
    }
  };

  const shell = {};
  const dialog = {};
  const runtime = createAppRuntime({
    electron: {
      app, BrowserWindow: Window, shell, dialog,
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      session: { defaultSession: {
        setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
        webRequest: { onBeforeSendHeaders() {} }
      } }
    },
    process: Object.assign(new EventEmitter(), { platform: process.platform }),
    createLogger: () => ({ log() {}, flushSync() {} }),
    createAuthSession: () => ({ shutdown() {} }),
    createLocalDataReader: () => createLocalDataReader({ fs: fileSystem }),
    createQueueStore: file => {
      const store = createQueueStore(file, { fs: fileSystem });
      return {
        read: store.read,
        write(items) { store.write(items); queueWrites.push(items); }
      };
    },
    createTaskWorkspace() { throw new Error('test workspace unavailable'); },
    resolveTool: name => name,
    ...overrides
  });
  t.after(async () => {
    if (!completedQuits) app.quit();
    await exit.promise;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    saved, downloadDir, shell, dialog, put, read, remove, readErrors, reads, writes, queueWrites, sent,
    start: runtime.start,
    load: () => contents.emit('did-finish-load'),
    closeMainWindow: () => runtime.getWindow().emit('closed'),
    activate: () => app.emit('activate'),
    invoke: (channel, ...args) => handlers.get(channel)({ sender: contents }, ...args),
    quit: app.quit, exited: exit.promise, closeWindows: () => app.emit('window-all-closed'),
    get completedQuits() { return completedQuits; }
  };
}

test('first window loads before queue recovery and optional feature imports', async t => {
  const imports = [];
  const autoUpdater = { checkForUpdates: async () => ({ updateInfo: { version: '1.4.0' } }) };
  const main = require.cache[require.resolve('../src/main')];
  const originalRequire = main.require;
  t.mock.method(main, 'require', function (name) {
    imports.push(name);
    if (name === 'electron-updater') return { autoUpdater };
    return originalRequire.call(this, name);
  });
  const fixture = mainFixture(t);
  fixture.put('queue.json', '[]');
  await fixture.start();
  assert.deepEqual(fixture.reads, []);
  fixture.load();
  assert.ok(fixture.reads.includes('queue.json'));
  assert.ok(!imports.includes('qrcode'));
  assert.ok(!imports.includes('electron-updater'));
  const reads = fixture.reads.length;
  fixture.load();
  assert.equal(fixture.reads.length, reads);
  assert.equal((await fixture.invoke('update:check')).hasUpdate, true);
  assert.ok(imports.includes('electron-updater'));
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
});

function ticketLoginFixture(t, requestHeaders, verifyProfile) {
  let poll;
  let credentials;
  let pollSignal;
  const ticket = 'https://passport.biligame.com/crossDomain?ticket=fixture';
  const fixture = mainFixture(t, { overrides: {
    requestHeaders,
    requestJson: async (url, headers) => {
      if (url.endsWith('/generate')) return { code: 0, data: { qrcode_key: 'fixture', url: ticket } };
      assert.equal(new URL(url).pathname, '/x/web-interface/nav');
      return verifyProfile(headers.Cookie);
    },
    requestJsonWithHeaders: async (_url, _headers, { signal }) => {
      pollSignal = signal;
      return { data: { code: 0, data: { code: 0, url: ticket } }, headers: {} };
    },
    createAuthSession(options) {
      credentials = [options.cookieFile, options.profileFile];
      return createAuthSession({ ...options, setIntervalFn: callback => { poll = callback; } });
    }
  } });
  return {
    ...fixture, ticket, poll: () => poll(),
    get pollSignal() { return pollSignal; },
    get credentials() { return credentials; }
  };
}

test('runtime exchanges a QR ticket through a redirect and verifies the profile before sending success', async t => {
  const finishUrl = 'https://passport.bilibili.com/finish';
  const requests = [];
  const verifyProfile = t.mock.fn(cookie => {
    assert.equal(cookie, 'SESSDATA=from-ticket');
    assert.deepEqual(fixture.sent, []);
    assert.ok(fixture.credentials.every(file => !fs.existsSync(file)));
    return { code: 0, data: { uname: '测试用户' } };
  });
  const fixture = ticketLoginFixture(t, async (url, _headers, { signal, allowRedirect }) => {
    requests.push(url.href);
    assert.equal(signal, fixture.pollSignal);
    assert.equal(allowRedirect, true);
    if (url.href === fixture.ticket) return { statusCode: 302, headers: { location: finishUrl } };
    assert.equal(url.href, finishUrl);
    return { statusCode: 200, headers: { 'set-cookie': ['SESSDATA=from-ticket; Domain=.bilibili.com; Path=/; Secure'] } };
  }, verifyProfile);
  await fixture.start();
  await fixture.invoke('login:start');
  await fixture.poll();
  await fixture.poll();
  assert.deepEqual(fixture.sent.map(([channel]) => channel), ['login:success']);
  assert.deepEqual(requests, [fixture.ticket, finishUrl]);
  assert.equal(verifyProfile.mock.callCount(), 1);
  assert.equal(fixture.sent[0][1].profile.name, '测试用户');
  assert.ok(fixture.credentials.every(file => fs.existsSync(file)));
});

test('runtime cancels the in-flight QR ticket request without saving credentials or reporting success', async t => {
  const requested = Promise.withResolvers();
  let requestSignal;
  const verifyProfile = t.mock.fn();
  const fixture = ticketLoginFixture(t, (_url, _headers, { signal }) => {
    requestSignal = signal;
    requested.resolve();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, verifyProfile);
  await fixture.start();
  await fixture.invoke('login:start');
  const polling = fixture.poll();
  assert.equal(await Promise.race([requested.promise.then(() => true), polling.then(() => false)]), true);
  assert.equal(requestSignal, fixture.pollSignal);
  assert.equal(fixture.invoke('login:cancel'), true);
  assert.equal(requestSignal.aborted, true);
  await polling;
  assert.equal(verifyProfile.mock.callCount(), 0);
  assert.deepEqual(fixture.sent, []);
  assert.ok(fixture.credentials.every(file => !fs.existsSync(file)));
});

test('quit before the first window loads leaves saved downloads for the next launch', async t => {
  const fixture = mainFixture(t);
  await fixture.start();
  fixture.quit();
  fixture.load();
  await fixture.exited;
  assert.deepEqual(fixture.reads, []);
  assert.deepEqual(fixture.queueWrites, []);
});

test('closes the studio with the main window and provides a fresh studio when it reopens', async t => {
  const closes = [];
  const makeCanvas = t.mock.fn();
  const fixture = mainFixture(t, { overrides: {
    createBasRenderer: makeCanvas,
    createDanmakuService({ createBasRenderer: factory }) {
      assert.equal(typeof factory, 'function');
      const shutdown = t.mock.fn(async () => {});
      closes.push(shutdown);
      return { shutdown };
    }
  } });
  await fixture.start();
  fixture.closeMainWindow();
  assert.equal(closes[0].mock.callCount(), 1);
  assert.equal(fixture.completedQuits, 0);
  fixture.activate();
  assert.equal(closes.length, 2);
  fixture.quit();
  await fixture.exited;
  assert.equal(closes[1].mock.callCount(), 1);
  assert.equal(makeCanvas.mock.callCount(), 0);
});

function hiddenCanvas(t, idleMs = 30000) {
  const ipcMain = new EventEmitter();
  const frames = new EventEmitter();
  const windows = [];
  const sent = [];
  const webRequest = { onBeforeRequest(listener) { this.listener = listener; } };
  const session = { fromPartition(partition) {
    assert.equal(partition, 'bas-renderer');
    return { webRequest };
  } };
  function BrowserWindow(options) {
    const win = new EventEmitter();
    win.options = options;
    win.webContents = new EventEmitter();
    win.webContents.setWindowOpenHandler = listener => { win.open = listener; };
    win.webContents.send = (channel, payload) => {
      assert.equal(channel, 'bas:render');
      sent.push(payload);
      frames.emit('frame', win, payload);
    };
    win.loadFile = async file => { win.file = file; };
    win.isDestroyed = () => Boolean(win.dead);
    win.destroy = () => {
      assert.ok(!win.dead);
      win.dead = true;
      win.emit('closed');
    };
    windows.push(win);
    return win;
  }
  const renderer = createBasRenderer({ BrowserWindow, session, ipcMain, idleMs });
  t.after(() => renderer.destroy());
  return { ...renderer, windows, sent, ipcMain, webRequest,
    next: () => once(frames, 'frame'),
    reply: (sender, id, bytes) => ipcMain.emit('bas:result', { sender }, { id, bytes })
  };
}

test('isolates the hidden canvas and accepts each frame only from its own webContents', async t => {
  const h = hiddenCanvas(t);
  assert.equal(h.windows.length, 0);
  const firstSent = h.next();
  const png = h.renderPng([], 2, 1);
  const rgba = h.renderRgba([], 2, 1);
  const [win, first] = await firstSent;
  const prefs = win.options.webPreferences;
  assert.deepEqual([win.options.show, win.options.width, win.options.height], [false, 1, 1]);
  assert.deepEqual([prefs.partition, prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration, prefs.backgroundThrottling],
    ['bas-renderer', true, true, false, false]);
  assert.equal(path.basename(prefs.preload), 'bas-canvas-preload.js');
  assert.equal(path.basename(win.file), 'bas-canvas.html');
  const blocked = async url => (await new Promise(resolve => h.webRequest.listener({ url }, resolve))).cancel;
  assert.equal(await blocked(pathToFileURL(win.file).href), false);
  assert.equal(await blocked(pathToFileURL(path.join(path.dirname(win.file), 'bas-canvas-renderer.js')).href), false);
  assert.equal(await blocked(pathToFileURL(path.join(path.dirname(win.file), '..', 'index.html')).href), true);
  assert.equal(await blocked('https://example.invalid/canvas.js'), true);
  const preventDefault = t.mock.fn();
  win.webContents.emit('will-navigate', { preventDefault }, 'https://example.invalid/');
  assert.equal(preventDefault.mock.callCount(), 1);
  assert.deepEqual(win.open({ url: 'https://example.invalid/' }), { action: 'deny' });
  assert.equal(first.format, 'png');
  h.reply(new EventEmitter(), first.id, Buffer.from('foreign'));
  h.reply(win.webContents, first.id + 1, Buffer.from('wrong frame'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sent.length, 1);
  const secondSent = h.next();
  h.reply(win.webContents, first.id, Buffer.from('PNG'));
  assert.deepEqual(await png, Buffer.from('PNG'));
  const [sameWin, second] = await secondSent;
  assert.equal(sameWin, win);
  assert.deepEqual([second.width, second.height, second.format], [2, 1, 'rgba']);
  h.reply(win.webContents, second.id, Buffer.alloc(8, 127));
  assert.deepEqual(await rgba, Buffer.alloc(8, 127));
});

test('cancels queued or active frames and releases BAS windows and IPC listeners on every exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = hiddenCanvas(t, 100);
  const firstSent = h.next();
  const first = h.renderPng([], 1, 1);
  const queuedAbort = new AbortController();
  const queued = h.renderRgba([], 1, 1, queuedAbort.signal);
  const [win, frame] = await firstSent;
  const rejected = assert.rejects(queued, error => error === queuedAbort.signal.reason);
  queuedAbort.abort(new Error('cancel queued'));
  await rejected;
  h.reply(win.webContents, frame.id, Buffer.from('PNG'));
  await first;
  assert.equal(h.sent.length, 1);
  t.mock.timers.tick(99);
  assert.equal(win.isDestroyed(), false);
  t.mock.timers.tick(1);
  assert.equal(win.isDestroyed(), true);
  assert.equal(h.ipcMain.listenerCount('bas:result'), 0);
  for (const reason of ['abort', 'process gone', 'window closed', 'destroy']) {
    const next = h.next();
    const controller = new AbortController();
    const pending = assert.rejects(h.renderRgba([], 1, 1, controller.signal));
    const [live] = await next;
    if (reason === 'abort') controller.abort(new Error('cancel active'));
    else if (reason === 'process gone') live.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    else if (reason === 'window closed') live.destroy();
    else h.destroy();
    await pending;
    assert.equal(live.isDestroyed(), true);
    assert.equal(h.ipcMain.listenerCount('bas:result'), 0);
  }
});

for (const status of ['completed', 'failed']) {
  test(`quit during an asynchronous publish records ${status} outputs exactly once`, async t => {
    const publishing = Promise.withResolvers();
    const commit = Promise.withResolvers();
    const activeDownload = Promise.withResolvers();
    const fixture = mainFixture(t, { settings: '{"maxConcurrentTasks":2}', overrides: {
      createDownloadExecutor: () => ({
        run: task => task.id === 'active' ? activeDownload.promise : Promise.resolve(),
        stop: () => activeDownload.reject(new Error('interrupted'))
      }),
      createTaskWorkspace: () => ({
        stageDir: fixture.downloadDir,
        cleanup() {},
        commit() { publishing.resolve(); return commit.promise; }
      })
    } });
    const output = path.join(fixture.downloadDir, 'video.mp4');
    fixture.put('queue.json', JSON.stringify([fixture.saved, { ...fixture.saved, id: 'active' }, { ...fixture.saved, id: 'queued' }]));
    await fixture.start();
    fixture.load();
    await publishing.promise;
    assert.equal(await fixture.invoke('download:cancel', fixture.saved.id), false);
    if (status === 'completed' && process.platform !== 'darwin') fixture.closeWindows();
    else fixture.quit();
    assert.equal(fixture.completedQuits, 0);
    assert.equal(await fixture.invoke('download:cancel', 'active'), false);
    await assert.rejects(fixture.invoke('download:start', fixture.saved), /正在退出/);
    if (status === 'completed') commit.resolve([output]);
    else commit.reject(Object.assign(new Error('disk full'), { committedFiles: [output] }));
    await fixture.exited;
    assert.equal(fixture.completedQuits, 1);
    assert.deepEqual(fixture.queueWrites.at(-1).map(task => task.id), ['active', 'queued']);
    const history = JSON.parse(fixture.read('history.json')).items;
    assert.equal(history.length, 1);
    assert.equal(history[0].status, status);
    assert.deepEqual(history[0].files, [output]);
  });
}

test('quit waits for both ASS exports to publish and clean their workspaces', async t => {
  const gates = new Map(['first', 'second'].map(id => [id, {
    started: Promise.withResolvers(), release: Promise.withResolvers()
  }]));
  const fixture = mainFixture(t, { overrides: {
    createTaskWorkspace(options) {
      const workspace = createTaskWorkspace(options);
      const gate = gates.get(path.basename(options.destinationRoot));
      return {
        ...workspace,
        async commit(destination) {
          gate.started.resolve(workspace.stageDir);
          await gate.release.promise;
          return workspace.commit(destination);
        }
      };
    }
  } });
  const records = [...gates.keys()].map(id => {
    const outputDir = path.join(fixture.downloadDir, id);
    fs.mkdirSync(outputDir);
    const xml = path.join(outputDir, 'source.xml');
    fs.writeFileSync(xml, '<i><d p="1,1,25,16777215">导出</d></i>');
    return { id, outputDir, files: [xml] };
  });
  fixture.put('history.json', JSON.stringify(records));
  await fixture.start();
  const exports = records.map(record => fixture.invoke('danmaku:export-ass', { xml: record.files[0] }));
  try {
    const stages = await Promise.all([...gates.values()].map(gate => gate.started.promise));
    const stagesAtExit = fixture.exited.then(() => stages.filter(stage => fs.existsSync(stage)));
    fixture.quit();
    gates.get('first').release.resolve();
    const first = await exports[0];
    assert.ok(fs.existsSync(first.outputPath));
    assert.equal(fs.existsSync(stages[0]), false);
    assert.equal(fs.existsSync(stages[1]), true);
    assert.equal(fixture.completedQuits, 0);
    await assert.rejects(async () => fixture.invoke('danmaku:export-ass', { xml: records[0].files[0] }), /正在退出/);
    gates.get('second').release.resolve();
    const second = await exports[1];
    assert.ok(fs.existsSync(second.outputPath));
    assert.deepEqual(await stagesAtExit, []);
    assert.equal(fixture.completedQuits, 1);
  } finally {
    for (const gate of gates.values()) gate.release.resolve();
    await Promise.allSettled(exports);
  }
});

test('failed settings restore preserves the saved queue through quit and reports after window load', async t => {
  const fixture = mainFixture(t, { settings: '{' });
  await fixture.start();
  assert.deepEqual(fixture.queueWrites, []);
  assert.equal(fixture.sent.length, 0);
  fixture.load();
  assert.equal(fixture.sent[0][0], 'app:error');
  assert.match(fixture.sent[0][1], /设置读取失败.*JSON/);
  assert.throws(() => fixture.invoke('queue:list'), /设置读取失败/);
  fixture.quit();
  await fixture.exited;
  assert.deepEqual(fixture.queueWrites, []);
  assert.equal(fixture.read('settings.json'), '{');
});

test('repairing settings permits reloading the original queue and cancelling despite history failure', async t => {
  const fixture = mainFixture(t, { settings: '{', history: '{' });
  await fixture.start();
  fixture.load();
  fixture.put('settings.json', '{}');
  const queue = fixture.invoke('queue:list');
  assert.equal(queue.length, 1);
  assert.equal(queue[0].id, 'saved-task');
  assert.equal(await fixture.invoke('download:cancel', 'saved-task'), true);
  assert.equal(fixture.queueWrites.at(-1).length, 0);
  assert.equal(fixture.read('history.json'), '{');
  assert.ok(!fixture.writes.includes('history.json'));
  assert.ok(fixture.sent.some(([channel, message]) => channel === 'app:error' && /任务记录保存失败/.test(message)));
});

test('an unreadable queue rejects new downloads and stays untouched through quit', async t => {
  const fixture = mainFixture(t);
  const savedQueue = fixture.read('queue.json');
  fixture.readErrors.set('queue.json', Object.assign(new Error('access denied'), { code: 'EACCES' }));
  fixture.put('queue.json.tmp-backup', savedQueue);
  await fixture.start();
  fixture.load();
  assert.ok(fixture.sent.some(([channel, message]) => channel === 'app:error' && /队列快照读取失败.*access denied/.test(message)));
  assert.throws(() => fixture.invoke('queue:list'), /队列快照读取失败/);
  await assert.rejects(fixture.invoke('download:start', { url: fixture.saved.url, contentModes: ['video'] }), /队列快照读取失败/);
  await assert.rejects(fixture.invoke('download:cancel', fixture.saved.id), /队列快照读取失败/);
  fixture.quit();
  await fixture.exited;
  assert.deepEqual(fixture.queueWrites, []);
  assert.equal(fixture.read('queue.json'), savedQueue);
});

test('repairing a damaged queue restores and normalizes the legacy task snapshot', async t => {
  const fixture = mainFixture(t);
  fixture.put('queue.json', '{');
  await fixture.start();
  fixture.load();
  assert.throws(() => fixture.invoke('queue:list'), /队列快照读取失败/);
  assert.deepEqual(fixture.queueWrites, []);

  const legacy = { ...fixture.saved, cancelled: true, finalized: true, contentModes: ['audio', 'subtitle'], embedSubs: true };
  const invalid = { id: 'bad' };
  fixture.put('queue.json.tmp-backup', JSON.stringify({ tasks: [{ queueStatus: 'running', task: legacy }, invalid] }));
  const queue = fixture.invoke('queue:list');
  assert.equal(queue.length, 1);
  const [restored] = queue;
  assert.equal(restored.id, fixture.saved.id);
  assert.equal(restored.status, 'queued');
  assert.equal(restored.queuedAt, fixture.saved.queuedAt);
  assert.equal(restored.mode, 'audio,subtitle');
  const [rejected] = JSON.parse(fixture.read('queue.json.tmp-backup.rejected.json'));
  assert.deepEqual(rejected.entry, invalid);
  fixture.quit();
  await fixture.exited;
  const [persisted] = fixture.queueWrites.at(-1);
  assert.equal(persisted.queuedAt, fixture.saved.queuedAt);
  assert.equal(persisted.queueStatus, 'queued');
  assert.equal(persisted.embedSubs, false);
  assert.deepEqual(persisted.contentModes, ['audio', 'subtitle']);
});

test('history retry accepts the inherited legacy subtitle flag while direct IPC rejects it', async t => {
  const fixture = mainFixture(t);
  const legacy = { ...fixture.saved, contentModes: ['audio', 'subtitle'], embedSubs: true };
  fixture.remove('queue.json');
  fixture.put('history.json', JSON.stringify([{ id: legacy.id, outputDir: legacy.outputDir, retryTask: legacy }]));
  await fixture.start();
  await assert.rejects(fixture.invoke('download:start', legacy), /嵌入字幕仅支持视频模式/);
  assert.deepEqual(fixture.queueWrites, []);
  const retried = await fixture.invoke('download:retry', legacy.id);
  assert.equal(retried.mode, 'audio,subtitle');
  const [persisted] = fixture.queueWrites[0];
  assert.equal(persisted.id, retried.id);
  assert.equal(persisted.embedSubs, false);
  assert.deepEqual(persisted.contentModes, ['audio', 'subtitle']);
});

test('failed settings/history reads reject IPC updates without overwriting their files', async t => {
  for (const code of [null, 'EACCES', 'EIO']) {
    const fixture = mainFixture(t, { settings: '{', history: '{' });
    if (code) {
      const error = Object.assign(new Error('read failed'), { code });
      fixture.readErrors.set('settings.json', error);
      fixture.readErrors.set('history.json', error);
    }
    await fixture.start();
    assert.throws(() => fixture.invoke('settings:set', { retries: '5' }), /设置读取失败/);
    assert.throws(() => fixture.invoke('history:remove', ['old']), /下载记录读取失败/);
    assert.equal(fixture.writes.length, 0);
    assert.equal(fixture.read('settings.json'), '{');
    assert.equal(fixture.read('history.json'), '{');
  }
});

test('first launch with absent local files uses defaults without error notifications', async t => {
  const fixture = mainFixture(t);
  for (const file of ['settings.json', 'history.json', 'queue.json']) fixture.remove(file);
  await fixture.start();
  fixture.load();
  assert.equal(fixture.invoke('settings:get').maxConcurrentTasks, 1);
  assert.deepEqual(fixture.invoke('history:list'), []);
  assert.deepEqual(fixture.invoke('queue:list'), []);
  assert.deepEqual(fixture.sent, []);
  assert.deepEqual(fixture.writes, []);
});

test('shell and playback IPC open only the expected kind of local path and report shell errors', async t => {
  const fixture = mainFixture(t);
  await fixture.start();
  const media = path.join(fixture.downloadDir, 'movie.mp4');
  const executable = path.join(fixture.downloadDir, 'tool.exe');
  const directory = path.join(fixture.downloadDir, 'folder.mp4');
  fs.writeFileSync(media, '');
  fs.writeFileSync(executable, '');
  fs.mkdirSync(directory);
  const opened = [];
  let shellResult = '';
  fixture.shell.openPath = async target => { opened.push(target); return shellResult; };
  for (const file of [media, executable]) {
    await assert.rejects(fixture.invoke('shell:open', file), /下载目录无效/);
  }
  await assert.rejects(fixture.invoke('video:play-local', directory), /文件不可用/);
  await assert.rejects(fixture.invoke('video:play-local', executable), /文件不可用/);
  assert.deepEqual(opened, []);

  assert.equal(await fixture.invoke('shell:open', fixture.downloadDir), true);
  assert.equal(await fixture.invoke('video:play-local', media), true);
  shellResult = 'no application available';
  await assert.rejects(fixture.invoke('shell:open', fixture.downloadDir), /打开失败.*no application available/);
  await assert.rejects(fixture.invoke('video:play-local', media), /打开失败.*no application available/);
  assert.deepEqual(opened, [fixture.downloadDir, media, fixture.downloadDir, media]);
});

test('history:remove requires an array and persists only the selected removals', async t => {
  const items = [{ id: 'keep' }, { id: 'remove' }];
  const fixture = mainFixture(t, { history: JSON.stringify(items) });
  await fixture.start();
  assert.throws(() => fixture.invoke('history:remove', 'remove'), /记录 ID 列表无效/);
  assert.deepEqual(fixture.writes, []);
  assert.equal(fixture.invoke('history:remove', ['remove']), true);
  assert.deepEqual(fixture.invoke('history:list'), [items[0]]);
  assert.deepEqual(JSON.parse(fixture.read('history.json')).items, [items[0]]);
});

test('danmaku IPC validates sources, styles and time and determines its own output directory', async t => {
  const preview = t.mock.fn();
  const renderVideo = t.mock.fn();
  const fixture = mainFixture(t, { overrides: {
    createDanmakuService: () => ({ preview, renderVideo, shutdown() {} })
  } });
  await fixture.start();
  const xml = path.join(fixture.downloadDir, 'source.xml');
  const videos = path.join(fixture.downloadDir, 'videos');
  fs.mkdirSync(videos);
  const video = path.join(videos, 'video.mkv');
  fs.writeFileSync(xml, '');
  fs.writeFileSync(video, '');
  assert.throws(() => fixture.invoke('danmaku:export-ass', null), /路径无效/);
  assert.throws(() => fixture.invoke('danmaku:export-ass', { xml: video }), /XML文件无效/);
  assert.throws(() => fixture.invoke('danmaku:render-video', { xml, format: 'mkv' }), /视频路径无效/);
  assert.throws(() => fixture.invoke('danmaku:render-video', { xml, video, format: 'avi' }), /格式无效/);
  for (const smoothFps of [null, 1, 30, 59.94, 144, NaN, 'false', '60', '120']) {
    assert.throws(() => fixture.invoke('danmaku:render-video', { xml, video, format: 'mp4', smoothFps }), TypeError);
  }
  for (const style of [{ opacity: NaN }, { scrollDuration: 15 }, { displayArea: -1 }, { fontSize: '40' },
    { preventShade: 1 }, { allowOverlap: null }, { mergeDuplicates: 'false' }, { speedMode: 'slow' },
    { speedFactor: Infinity }, { speedFactor: 0.39 }, { speedFactor: 1.61 }, { maxDensity: 501 }, { maxDensity: 1.5 },
    { blockedTypes: 'top' }, { blockedTypes: ['unknown'] }, { blockedTypes: [['top']] }]) {
    assert.throws(() => fixture.invoke('danmaku:preview', { xml, style }), /样式参数无效/);
  }
  assert.throws(() => fixture.invoke('danmaku:preview', { xml, time: Infinity }), /预览时间无效/);
  const style = { opacity: 0.5, fontSize: 32, scrollDuration: 7, displayArea: 0.75,
    preventShade: true, allowOverlap: false, mergeDuplicates: true, speedMode: 'auto', speedFactor: 1.6,
    maxDensity: 500, blockedTypes: ['top', 'scroll'] };
  fixture.invoke('danmaku:render-video', { xml, video, format: 'mkv', style: { ...style, width: 1, blockedTypes: ['top', 'scroll', 'top'] }, outputDir: '/elsewhere' });
  assert.deepEqual(renderVideo.mock.calls[0].arguments, [{ xml, video, format: 'mkv', smoothFps: undefined, style, outputDir: videos }]);
  for (const smoothFps of [true, false, 60, 120]) {
    fixture.invoke('danmaku:render-video', { xml, video, format: 'mp4', smoothFps });
    assert.equal(renderVideo.mock.calls.at(-1).arguments[0].smoothFps, smoothFps);
  }
  fixture.invoke('danmaku:preview', { xml, video, time: 3.5, outputDir: videos });
  assert.deepEqual(preview.mock.calls[0].arguments, [{ xml, video, style: {}, time: 3.5, outputDir: fixture.downloadDir }]);
});

test('the system picker grants only the selected file and allows opening its output directory', async t => {
  const exportAss = t.mock.fn();
  const fixture = mainFixture(t, { overrides: {
    createDanmakuService: () => ({ exportAss, shutdown() {} })
  } });
  await fixture.start();
  const folder = path.dirname(fixture.downloadDir);
  const selected = path.join(folder, 'local.xml');
  const other = path.join(folder, 'other.xml');
  fs.writeFileSync(selected, '');
  fs.writeFileSync(other, '');
  fixture.dialog.showOpenDialog = t.mock.fn(async () => ({ canceled: false, filePaths: [selected] }));
  assert.throws(() => fixture.invoke('danmaku:export-ass', { xml: selected }), /不允许使用/);
  assert.equal(await fixture.invoke('danmaku:choose-file', 'xml'), selected);
  const [, options] = fixture.dialog.showOpenDialog.mock.calls[0].arguments;
  assert.equal(options.title, '选择弹幕 XML');
  assert.deepEqual(options.filters[0].extensions, ['xml']);
  fixture.invoke('danmaku:export-ass', { xml: selected });
  assert.equal(exportAss.mock.calls[0].arguments[0].outputDir, folder);
  assert.throws(() => fixture.invoke('danmaku:export-ass', { xml: other }), /不允许使用/);
  const missing = path.join(folder, 'missing.xml');
  assert.throws(() => fixture.invoke('danmaku:export-ass', { xml: missing }), { message: '不允许使用该文件' });
  fixture.shell.openPath = async () => '';
  assert.equal(await fixture.invoke('shell:open', folder), true);
  await assert.rejects(fixture.invoke('shell:open', path.dirname(folder)), /不允许打开/);
  await assert.rejects(fixture.invoke('shell:open', missing), { message: '不允许打开该路径' });
  fixture.dialog.showOpenDialog = t.mock.fn(async () => ({ canceled: true, filePaths: [] }));
  assert.equal(await fixture.invoke('danmaku:choose-file', 'video'), null);
  const [, videoOptions] = fixture.dialog.showOpenDialog.mock.calls[0].arguments;
  assert.equal(videoOptions.title, '选择视频文件');
  assert.deepEqual(videoOptions.filters[0].extensions, ['mp4', 'mkv', 'webm', 'mov']);
  fixture.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [] });
  assert.equal(await fixture.invoke('danmaku:choose-file', 'xml'), null);
  await assert.rejects(fixture.invoke('danmaku:choose-file', 'directory'), /类型无效/);
});

test('settings:set returns normalized settings and starts queued work when concurrency increases', async t => {
  const running = new Map();
  const fixture = mainFixture(t, { overrides: {
    createDownloadExecutor: () => ({
      run(task) {
        const gate = Promise.withResolvers();
        running.set(task.id, gate);
        return gate.promise;
      },
      stop(task) { running.get(task.id).reject(new Error('interrupted')); }
    }),
    createTaskWorkspace: () => ({ stageDir: fixture.downloadDir, cleanup() {} })
  } });
  fixture.put('queue.json', JSON.stringify([fixture.saved, { ...fixture.saved, id: 'next' }]));
  await fixture.start();
  fixture.load();
  assert.deepEqual([...running.keys()], [fixture.saved.id]);

  const settings = fixture.invoke('settings:set', { maxConcurrentTasks: '2', retries: 3 });
  assert.equal(settings.maxConcurrentTasks, 2);
  assert.equal(settings.retries, '3');
  assert.equal(settings.downloadDir, fixture.downloadDir);
  assert.deepEqual(settings, fixture.invoke('settings:get'));
  assert.deepEqual(JSON.parse(fixture.read('settings.json')), settings);
  assert.deepEqual([...running.keys()], [fixture.saved.id, 'next']);
});
