const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { existsSync, readFileSync: readFile } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { extname, join, resolve, sep } = require('node:path');

async function runBrowserProbes() {
  const output = parent.document.querySelector('#renderer-probe-result');
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const key = (key, shiftKey = false) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
  const shell = document.querySelector('.app-shell');
  async function waitFor(predicate, message, tick = () => new Promise(resolve => setTimeout(resolve, 10))) {
    const deadline = performance.now() + 1500;
    while (!predicate()) {
      if (performance.now() >= deadline)
        throw new Error(message);
      await tick();
    }
  }
  async function customSelects() {
    const native = document.querySelector('#videoQuality');
    const wrapper = native.previousElementSibling;
    const trigger = wrapper.querySelector('.custom-select-button');
    const legacyQuality = native.value === 'bv*';
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const arrowOpened = trigger.getAttribute('aria-expanded') === 'true' && document.activeElement.classList.contains('custom-select-option');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const escapeClosed = trigger.getAttribute('aria-expanded') === 'false' && document.activeElement === trigger;
    trigger.click();
    document.querySelector('#urlInput').focus();
    const tabClosed = trigger.getAttribute('aria-expanded') === 'false' && !wrapper.classList.contains('open');
    trigger.click();
    document.body.click();
    const outsideClosed = trigger.getAttribute('aria-expanded') === 'false' && !wrapper.classList.contains('open');
    trigger.click();
    wrapper.querySelectorAll('.custom-select-option')[1].click();
    const selectedClosed = trigger.getAttribute('aria-expanded') === 'false' && native.value === 'bv[height<=2160]';
    await settle();
    const qualitySaved = native.value === 'bv[height<=2160]' && window.savedChanges.some(change => change.videoQuality === native.value);
    const optionTabStops = [...wrapper.querySelectorAll('[role=option]')].every(option => option.tabIndex === -1);
    const controlsLinked = trigger.getAttribute('aria-controls') === wrapper.querySelector('[role=listbox]').id;
    const subtitleMenu = document.querySelector('#subtitlePicker [role=listbox]');
    const subtitleTrigger = document.querySelector('#subtitlePicker .custom-select-button');
    const multiSemantics = subtitleMenu.getAttribute('aria-multiselectable') === 'true' && subtitleTrigger.getAttribute('aria-controls') === subtitleMenu.id;
    return { arrowOpened, escapeClosed, tabClosed, outsideClosed, selectedClosed, qualitySaved, legacyQuality, optionTabStops, controlsLinked, multiSemantics };
  }
  async function navigation() {
    const historyEmpty = document.querySelector('#historyList .empty-state');
    const historyDeferred = !window.historyReads;
    const settingsMenusDeferred = !document.querySelector('#settingsView select').previousElementSibling?.classList.contains('custom-select');
    document.querySelector('[data-view=history]').click();
    await settle();
    const historyEmptyReused = historyEmpty === document.querySelector('#historyList .empty-state');
    document.querySelector('[data-view=download]').click();
    document.querySelector('input[value=cover]').click();
    document.querySelector('input[value=audio]').click();
    const format = document.querySelector('#audioFormat');
    const audioWithExtras = !format.disabled && document.querySelector('#embedSubs').disabled && document.querySelector('#containerFormat').disabled;
    const subtitle = document.querySelector('input[value=subtitle]');
    const columnCount = () => getComputedStyle(document.querySelector('.format-grid')).gridTemplateColumns.split(' ').length;
    const withoutSubtitles = columnCount();
    subtitle.click();
    const withSubtitles = columnCount();
    subtitle.click();
    return { historyDeferred, settingsMenusDeferred, historyEmptyReused, audioWithExtras, withoutSubtitles, withSubtitles };
  }
  async function historyStatuses() {
    const statuses = ['completed', 'failed', 'cancelled'];
    window.bili.history = async () => statuses.map(status => ({ id: status, status, completedAt: 1000 }));
    document.querySelector('[data-view=history]').click();
    await settle();
    return statuses.map(status => document.querySelector(`[data-record-id="${status}"] .history-status.is-${status}`)?.textContent);
  }
  async function loginDialog() {
    const login = document.querySelector('#loginSmall');
    login.focus();
    login.click();
    await settle();
    const dialog = document.querySelector('#loginModal');
    const loginFocused = shell.inert && document.activeElement.id === 'closeModal' && dialog.getAttribute('aria-modal') === 'true';
    const loginWrapsBack = !key('Tab', true) && document.activeElement.id === 'refreshQr';
    const loginWrapsForward = !key('Tab') && document.activeElement.id === 'closeModal';
    key('Escape');
    const loginDismissed = dialog.classList.contains('hidden') && !shell.inert && document.activeElement === login && window.loginCancellations === 1;
    return { loginFocused, loginWrapsBack, loginWrapsForward, loginDismissed };
  }
  async function settings() {
    document.querySelector('[data-view=settings]').click();
    const formatTriggerEnabled = !document.querySelector('#audioFormat').previousElementSibling.querySelector('button').disabled;
    const threads = document.querySelector('#fragmentThreads');
    const threadsRestored = threads.value === '15' && threads.options.length === 16 && threads.previousElementSibling.querySelector('button').textContent === '15 个';
    const retries = document.querySelector('#performanceRetries');
    const retriesRestored = retries.value === '7' && retries.previousElementSibling.querySelector('button').textContent === '7 次';
    retries.value = '10';
    retries.dispatchEvent(new Event('change'));
    const concurrency = document.querySelector('#maxConcurrentTasks');
    const concurrencyRestored = concurrency.value === '8' && concurrency.previousElementSibling.querySelector('button').textContent === '8 个';
    await settle();
    const retriesSaved = window.savedChanges.some(change => change.retries === '10');
    const resetTrigger = document.querySelector('#resetSettingsBtn');
    const resetAtEnd = resetTrigger.matches('#settingsView .settings-options ~ .setting-row:last-child #resetSettingsBtn');
    resetTrigger.focus();
    resetTrigger.click();
    const resetDialog = document.querySelector('#resetSettingsModal');
    const resetFocused = shell.inert && document.activeElement.id === 'cancelResetSettings' && document.elementFromPoint(5, 70) === resetDialog;
    key('Escape');
    const resetDismissed = resetDialog.classList.contains('hidden') && !shell.inert && document.activeElement === resetTrigger;
    resetTrigger.click();
    document.querySelector('#confirmResetSettings').click();
    key('Escape');
    const resetBusy = !resetDialog.classList.contains('hidden') && document.activeElement === resetDialog && resetDialog.getAttribute('aria-busy') === 'true';
    await waitFor(() => window.finishReset, 'reset did not start');
    window.finishReset();
    await settle();
    const resetRestored = resetDialog.classList.contains('hidden') && !shell.inert && document.activeElement === resetTrigger && threads.value === '3' && threads.previousElementSibling.querySelector('button').textContent === '3 个' && retries.value === '3';
    const directoryUpdated = document.querySelector('#downloadDirText').textContent === 'Default/BiliGo' && document.querySelector('#destination').textContent === '保存至 Default/BiliGo';
    return { formatTriggerEnabled, threadsRestored, retriesRestored, concurrencyRestored, retriesSaved, resetAtEnd, resetFocused, resetDismissed, resetBusy, resetRestored, directoryUpdated };
  }
  async function downloadFeedback() {
    const running = document.querySelector('[data-task=running]');
    const progress = running.querySelector('progress');
    const queued = document.querySelector('[data-task=queued] progress');
    const progressInitiallyUnknown = progress.position === -1 && !progress.hasAttribute('value') && running.querySelector('.task-percent').textContent === '—';
    const progressNamed = progress.getAttribute('aria-label') === '下载进度：' + running.querySelector('.task-title').textContent;
    const queuedProgressZero = queued.hasAttribute('value') && queued.position === 0;
    const frames = [];
    window.requestAnimationFrame = callback => frames.push(callback);
    window.emitBili('download:progress', { id: 'running', percent: 0 });
    const hiddenProgressDeferred = progress.position === -1;
    const downloadTab = document.querySelector('[data-view=download]');
    downloadTab.focus();
    downloadTab.click();
    frames.shift()();
    const progressReachedZero = progress.hasAttribute('value') && progress.position === 0;
    window.emitBili('download:progress', { id: 'running', percent: 37.5, speed: '1 MB/s', eta: '00:10' });
    frames.shift()();
    const progressUpdated = progress.max === 100 && progress.value === 37.5 && running.querySelector('.task-percent').textContent === '37.5%' && running.querySelector('.task-info').textContent.includes('00:10');
    const toast = document.querySelector('#toast');
    window.emitBili('download:done', { id: 'running', code: 0 });
    const completionAnnounced = !running.isConnected && toast.getAttribute('role') === 'status' && toast.textContent === '下载完成，已移入任务记录' && document.activeElement === downloadTab;
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    window.emitBili('app:error', '稍后重试');
    await delay(300);
    window.emitBili('app:error', '稍后重试');
    await delay(2600);
    const toastKeptLatest = toast.classList.contains('show') && toast.textContent === '稍后重试';
    await delay(350);
    const toastExpired = !toast.classList.contains('show');
    return { progressInitiallyUnknown, progressNamed, queuedProgressZero, hiddenProgressDeferred, progressReachedZero, progressUpdated, completionAnnounced, toastKeptLatest, toastExpired };
  }
  async function downloadSubmission() {
    const $ = selector => document.querySelector(selector);
    const parseButton = $('#parseBtn');
    const parseIcon = parseButton.querySelector('[aria-hidden=true]');
    $('#urlInput').value = 'https://www.bilibili.com/video/BVtest';
    parseButton.click();
    const iconWhileLoading = Boolean(parseIcon && parseIcon.isConnected && !parseIcon.textContent.trim() && parseButton.disabled && parseButton.textContent.trim() === '正在加载全部内容…');
    await settle();
    const parseIconRestored = parseIcon?.parentElement === parseButton && parseButton.textContent.trim() === '解析内容';
    const boxes = [...document.querySelectorAll('#selectionList input')];
    boxes[2].click();
    const submitButton = $('#downloadBtn');
    const batches = [];
    let finishBatch;
    window.bili.startDownloads = async requests => {
      batches.push(requests.map(request => request.title));
      if (batches.length === 1) throw new Error('队列写入失败');
      await new Promise(resolve => { finishBatch = resolve; });
      return { tasks: requests.map((request, index) => ({
        id: 'submitted-' + index, title: request.title, url: request.url, mode: request.contentModes.join(',')
      })) };
    };
    submitButton.click();
    const submissionBusy = submitButton.disabled && submitButton.getAttribute('aria-busy') === 'true';
    await waitFor(() => !submitButton.hasAttribute('aria-busy'), 'failed batch did not settle');
    const selectionPreserved = !$('#selectionPanel').classList.contains('hidden') && !submitButton.disabled
      && boxes[0].checked && boxes[1].checked && !boxes[2].checked && boxes.slice(0, 3).every(box => !box.disabled)
      && !boxes[3].checked && boxes[3].disabled && !$('[data-task^=submitted]');
    const errorReported = !$('#selectionNotice').classList.contains('hidden') && $('#selectionNotice').textContent === '加入队列失败：队列写入失败';
    submitButton.click();
    submitButton.click();
    await waitFor(() => finishBatch, 'second batch did not start');
    window.emitBili('download:done', { id: 'submitted-0', code: 0 });
    window.emitBili('download:progress', { id: 'submitted-1', percent: 48 });
    finishBatch();
    await waitFor(() => !submitButton.hasAttribute('aria-busy'), 'second batch did not settle');
    const progress = $('[data-task=submitted-1] progress');
    const downloadSubmitted = $('#selectionPanel').classList.contains('hidden') && $('#urlInput').value === ''
      && $('#toast').textContent === '已将 2 个视频分别加入下载队列';
    return {
      iconWhileLoading, parseIconRestored, submissionBusy, selectionPreserved, errorReported, downloadSubmitted,
      batches, completedTaskAbsent: !$('[data-task=submitted-0]'), earlyProgress: progress?.value
    };
  }
  async function danmakuStudio() {
    const $ = selector => document.querySelector(selector);
    const record = { id: 0, title: '第一集', files: ['subtitles/video.xml', 'record/video.mp4'] };
    const records = [record, { id: 'audio', files: ['song.m4a'] }];
    const fixtureCanvas = document.createElement('canvas');
    fixtureCanvas.width = 1920;
    fixtureCanvas.height = 1080;
    const jpeg = fixtureCanvas.toDataURL('image/jpeg').split(',')[1];
    const bytes = Uint8Array.from(atob(jpeg), char => char.charCodeAt(0));
    const previews = [];
    window.bili.previewDanmaku = data => new Promise((resolve, reject) => previews.push({ data, resolve, reject }));
    const frame = { time: 7.5, duration: 30, bytes };

    let rejectRead;
    window.bili.history = () => new Promise((resolve, reject) => { rejectRead = reject; });
    $('.nav-item[data-view=danmaku]').click();
    const frameBox = $('.studio-frame');
    const hint = $('#studioPreviewHint');
    const emptyPreview = frameBox.dataset.state === 'empty' && !hint.hidden && hint.getAttribute('role') === 'status';
    window.bili.history = async () => records;
    $('[data-view=history]').click();
    await settle();
    $('[data-danmaku-record]').click();
    await settle();
    rejectRead(new Error('过期的记录读取'));
    await settle();
    const staleHistoryIgnored = !$('#toast').textContent.includes('过期的记录读取');
    const select = $('#studioRecord');
    const trigger = $('#studioRender');
    const jumped = $('.nav-item[aria-current=page]').dataset.view === 'danmaku' && $('#danmakuView').classList.contains('active-view')
      && $('#pageEyebrow').textContent === 'DANMAKU STUDIO / 03' && $('#pageTitle').textContent === '弹幕工坊'
      && select.value === String(record.id) && select.options.length === 2 && $('#studioXml').title === record.files[0]
      && $('#studioVideo').title === record.files[1] && !trigger.disabled;
    await waitFor(() => previews.length === 1, 'initial preview missing');
    const autoTime = previews[0].data.time === undefined;
    const loadingPreview = frameBox.dataset.state === 'loading' && !hint.hidden && hint.textContent === '正在生成预览…'
      && parseFloat(getComputedStyle(hint, '::before').width) > 0;
    previews[0].resolve(frame);
    const canvas = $('#studioCanvas');
    // Network turns let the real JPEG decoder finish while Chrome runs timers on a virtual clock.
    await waitFor(() => !canvas.hidden, 'preview image missing', () => fetch('/probe.js', { method: 'HEAD', cache: 'no-store' }));
    const time = $('#studioTime');
    const timelineReady = time.value === '7.5' && time.max === '30' && !time.disabled
      && frameBox.dataset.state === 'ready' && hint.hidden;
    const content = $('.main-content');
    const controls = $('.studio-controls').getBoundingClientRect();
    const preview = $('.studio-preview').getBoundingClientRect();
    const viewport = [innerWidth, innerHeight];
    const compactFits = content.scrollHeight <= content.clientHeight + 1;
    const grid = $('.studio-export-grid');
    const [formatField, fpsField] = [...grid.querySelectorAll(':scope > label')].map(label => label.getBoundingClientRect());
    const fieldsSideBySide = formatField.right <= fpsField.left && Math.abs(formatField.top - fpsField.top) < 1;
    const layoutFits = (window.innerWidth > 950 ? controls.right <= preview.left : controls.bottom <= preview.top)
      && content.scrollWidth === content.clientWidth && canvas.width === 1920 && canvas.height === 1080
      && canvas.clientWidth > 0 && canvas.clientHeight > 0
      && canvas.clientWidth <= frameBox.clientWidth && canvas.clientHeight <= frameBox.clientHeight;
    trigger.scrollIntoView({ block: 'center' });
    const bounds = trigger.getBoundingClientRect();
    const actionsReachable = bounds.top >= 0 && bounds.bottom <= window.innerHeight;
    function adjust(input, value) {
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }
    adjust($('#fontSize'), 50);
    adjust($('#fontSize'), 48);
    adjust(time, 12);
    await waitFor(() => previews.length === 2, 'adjusted preview missing');
    const debounced = previews[1].data.style.fontSize === 48 && previews[1].data.time === 12;
    adjust(time, 15);
    const panel = $('.studio-controls > details.studio-advanced');
    const summary = panel.querySelector('summary').getBoundingClientRect();
    const collapsed = !panel.open && summary.height > 0 && summary.top >= controls.top
      && summary.bottom <= controls.bottom && summary.bottom <= innerHeight;
    previews[1].reject(new Error('superseded'));
    await waitFor(() => previews.length === 3, 'latest preview missing');
    const staleIgnored = !canvas.hidden && frameBox.dataset.state === 'loading' && !hint.hidden && previews[2].data.time === 15;
    previews[2].reject(new Error('视频不可读取'));
    await settle();
    const previewFailed = frameBox.dataset.state === 'error' && canvas.hidden && !hint.hidden
      && hint.textContent === '预览生成失败：视频不可读取';
    adjust(time, 16);
    await waitFor(() => previews.length === 4, 'retry preview missing');
    previews[3].resolve({ ...frame, time: 16 });
    await waitFor(() => frameBox.dataset.state === 'ready', 'retry frame missing', () => fetch('/probe.js', { method: 'HEAD', cache: 'no-store' }));

    let finish, fail, request;
    window.bili.renderDanmakuVideo = data => {
      request = data;
      return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    };
    window.bili.cancelDanmaku = async () => fail(new Error('已取消弹幕视频导出'));
    const format = $('#studioFormat').previousElementSibling;
    const smoothFps = $('#studioSmoothFps');
    const exportHint = $('#studioExportHint');
    const notice = $('#toast');
    const fpsMenu = smoothFps.previousElementSibling;
    const fpsButton = fpsMenu.querySelector('.custom-select-button');
    const smoothDefault = smoothFps.value === '60' && exportHint.hidden && !fpsButton.disabled && fpsButton.getAttribute('aria-label') === '弹幕帧率：60fps 流畅弹幕';
    content.scrollTop = 0;
    fpsButton.scrollIntoView({ block: 'nearest' });
    fpsButton.focus();
    key('ArrowDown');
    const compactButton = fpsButton.getBoundingClientRect();
    const compactMenu = fpsMenu.querySelector('[role=listbox]').getBoundingClientRect();
    const menuGap = Math.max(compactMenu.top - compactButton.bottom, compactButton.top - compactMenu.bottom);
    const compactDirectionFits = innerHeight - compactButton.bottom >= compactMenu.height + menuGap
      ? compactMenu.top >= compactButton.bottom : compactMenu.bottom <= compactButton.top;
    const fpsOptionsVisible = [...fpsMenu.querySelectorAll('[role=option]')].every(option => {
      const rect = option.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      return rect.top >= 0 && rect.bottom <= innerHeight && option.contains(document.elementFromPoint(x, rect.top + 2))
        && option.contains(document.elementFromPoint(x, rect.bottom - 2));
    });
    key('End');
    const keyboardOption = fpsButton.getAttribute('aria-expanded') === 'true' && document.activeElement.textContent === '120fps 流畅弹幕';
    document.activeElement.click();
    window.frameElement.width = '1360';
    window.frameElement.height = '920';
    await waitFor(() => innerWidth === 1360 && innerHeight === 920, 'desktop viewport size');
    content.scrollTop = 0;
    fpsButton.click();
    const desktopOptions = fpsMenu.querySelector('[role=listbox]').getBoundingClientRect();
    const desktopMenuBelow = desktopOptions.top >= fpsButton.getBoundingClientRect().bottom && desktopOptions.bottom <= innerHeight;
    fpsButton.click();
    window.frameElement.width = '1000';
    window.frameElement.height = '700';
    await waitFor(() => innerWidth === 1000 && innerHeight === 700, 'compact viewport size');
    format.querySelector('.custom-select-button').click();
    format.querySelector('[data-value=mkv]').click();
    fpsButton.click();
    const smoothDisabled = smoothFps.disabled && fpsButton.disabled && smoothFps.closest('label').classList.contains('is-disabled')
      && fpsButton.getAttribute('aria-expanded') === 'false'
      && !exportHint.hidden && exportHint.textContent === 'MKV 封装可开关字幕轨，随播放器帧率渲染';
    trigger.click();
    const mkvRate = request.smoothFps;
    const track = $('#studioTrack');
    const progress = $('#studioProgress');
    const started = request.video === record.files[1] && request.format === 'mkv' && !progress.hidden && track.position === -1
      && trigger.disabled && trigger.textContent === '合成中…';
    window.emitBili('danmaku:progress', { percent: 62 });
    const advanced = track.value === 62 && $('#studioPercent').textContent === '62%';
    $('#studioCancel').click();
    await settle();
    const cancelled = progress.hidden && !trigger.disabled && trigger.textContent === '合成弹幕视频'
      && notice.textContent === '已取消合成弹幕视频' && !notice.classList.contains('is-error');
    format.querySelector('.custom-select-button').click();
    format.querySelector('[data-value=mp4]').click();
    const ass = $('#studioExport');
    const assOutput = { outputDir: 'subtitles', outputPath: 'subtitles/video.ass' };
    let finishOlderAss;
    window.bili.exportDanmakuAss = () => new Promise(resolve => { finishOlderAss = resolve; });
    ass.click();
    trigger.click();
    const smoothRestored = !smoothFps.disabled && !fpsButton.disabled && !smoothFps.closest('label').classList.contains('is-disabled')
      && fpsButton.textContent === '120fps 流畅弹幕' && request.format === 'mp4' && exportHint.hidden;
    const highRate = request.smoothFps;
    finish({ outputDir: 'record', outputPath: 'C:\\record\\video [弹幕].mp4' });
    await settle();
    let folder;
    window.bili.openFolder = async dir => { folder = dir; };
    $('#studioFolder').click();
    const saved = progress.hidden && !$('#studioFolder').hidden && folder === 'record' && notice.textContent === '弹幕视频已保存：video [弹幕].mp4';
    finishOlderAss(assOutput);
    await settle();
    folder = undefined;
    $('#studioFolder').click();
    const videoFolderPreserved = !$('#studioFolder').hidden && folder === 'record' && notice.textContent === '弹幕字幕已保存：video.ass';
    fpsButton.click();
    fpsMenu.querySelector('[data-value=source]').click();
    ass.click();
    trigger.click();
    const oldFolderHidden = $('#studioFolder').hidden && trigger.textContent === '合成中…';
    finishOlderAss(assOutput);
    await settle();
    const folderHiddenDuringRender = $('#studioFolder').hidden && !progress.hidden && notice.textContent === '弹幕字幕已保存：video.ass';
    const sourceRate = request.smoothFps;
    fail(new Error('编码失败'));
    await settle();
    const failed = progress.hidden && !trigger.disabled && notice.textContent.includes('编码失败') && notice.classList.contains('is-error');

    fpsButton.click();
    fpsMenu.querySelector('[data-value="60"]').click();
    trigger.click();
    const normalRate = request.smoothFps;
    $('#clearStudioVideo').click();
    const folderCleared = $('#studioFolder').hidden;
    window.bili.chooseDanmakuFile = async kind => kind === 'xml' ? 'local/test.xml' : 'local/test.webm';
    $('#chooseStudioXml').click();
    await settle();
    const originalJobNamed = !progress.hidden && progress.querySelector('label').textContent.includes('video.mp4');
    finish({ outputDir: 'record', outputPath: 'record/video [弹幕].mp4' });
    await settle();
    const oldOutputIgnored = progress.hidden && $('#studioFolder').hidden && !notice.classList.contains('is-error');
    const xmlOnly = select.value === '' && trigger.disabled && !ass.disabled && $('#studioXml').title === 'local/test.xml'
      && $('#studioFormat').disabled && format.querySelector('button').disabled && smoothFps.disabled && fpsButton.disabled
      && format.closest('label').classList.contains('is-disabled') && fpsMenu.closest('label').classList.contains('is-disabled')
      && !exportHint.hidden && exportHint.textContent === '选择视频后可合成 MP4 / MKV';
    window.bili.exportDanmakuAss = data => { request = data; return new Promise((resolve, reject) => { finish = resolve; fail = reject; }); };
    ass.click();
    const assBusy = ass.disabled && progress.hidden && !request.video && request.xml === 'local/test.xml';
    const style = request.style;
    fail(new Error('无法写入文件'));
    await settle();
    const assFailed = !ass.disabled && notice.classList.contains('is-error') && notice.textContent === '导出字幕失败：无法写入文件';
    ass.click();
    finish({ outputDir: 'local', outputPath: 'local/test.ass' });
    await settle();
    const assSaved = !ass.disabled && !notice.classList.contains('is-error') && notice.textContent === '弹幕字幕已保存：test.ass';
    $('#chooseStudioVideo').click();
    await settle();
    const localVideo = !trigger.disabled && $('#studioVideo').title === 'local/test.webm' && !$('#studioFormat').disabled && !smoothFps.disabled
      && !format.closest('label').classList.contains('is-disabled') && !fpsMenu.closest('label').classList.contains('is-disabled') && exportHint.hidden;
    await waitFor(() => previews.length === 5, 'local video preview missing');
    previews[4].resolve({ ...frame, hasBas: true });
    await waitFor(() => frameBox.dataset.state === 'ready', 'bas preview missing', () => fetch('/probe.js', { method: 'HEAD', cache: 'no-store' }));
    format.querySelector('.custom-select-button').click();
    format.querySelector('[data-value=mkv]').click();
    const basMkvHint = !exportHint.hidden
      && exportHint.textContent === 'MKV 封装可开关字幕轨，随播放器帧率渲染。检测到 BAS 高级弹幕，保留动态特效请使用 MP4 合成。';
    $('#clearStudioVideo').click();
    await waitFor(() => previews.length === 6, 'cleared video preview missing');
    previews[5].resolve({ ...frame, hasBas: true });
    await waitFor(() => frameBox.dataset.state === 'ready', 'cleared video frame missing', () => fetch('/probe.js', { method: 'HEAD', cache: 'no-store' }));
    const basClearedHint = !exportHint.hidden && exportHint.textContent === '选择视频后可合成 MP4 / MKV';
    panel.querySelector('summary').click();
    $('#autoSpeed').click();
    $('#preventShade').click();
    $('input[name="blockedTypes"][value="top"]').click();
    $('input[name="maxDensity"][value="50"]').click();
    await waitFor(() => previews.length === 7, 'advanced style preview missing');
    const advancedPreview = collapsed && panel.open && $('#scrollDuration').disabled && previews[6].data.style;
    previews[6].resolve(frame);
    return { jumped, staleHistoryIgnored, autoTime, loadingPreview, emptyPreview, previewFailed, timelineReady, layoutFits,
      viewport, compactFits, fieldsSideBySide, actionsReachable, debounced, advancedPreview, staleIgnored,
      smoothDefault, fpsOptionsVisible, compactDirectionFits, desktopMenuBelow, keyboardOption, smoothDisabled, smoothRestored,
      rates: { mkvRate, highRate, sourceRate, normalRate },
      started, advanced, cancelled, saved, failed, oldFolderHidden, videoFolderPreserved, folderHiddenDuringRender, folderCleared,
      originalJobNamed, oldOutputIgnored, xmlOnly, assBusy, style, assFailed, assSaved, localVideo, basMkvHint, basClearedHint };
  }
  try {
    await import('/renderer/main.mjs');
    if (document.readyState !== 'complete')
      await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
    await waitFor(() => document.querySelector('[data-task=queued]') && document.querySelector('#downloadDirText').textContent === 'Downloads/BiliGo', 'renderer did not restore settings and tasks');
    const outcome = {};
    for (const probe of [customSelects, navigation, loginDialog, settings, downloadFeedback, downloadSubmission, historyStatuses, danmakuStudio]) {
      outcome[probe.name] = await probe();
    }
    output.textContent = JSON.stringify(outcome);
  }
  catch (error) {
    output.textContent = JSON.stringify({ error: error.message });
  }
}

const chromeCandidates = [
  process.env.CHROME_BIN,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].filter(Boolean);
const chrome = chromeCandidates.find(existsSync);

test('renderer DOM supports controls, dialogs, and download feedback', async t => {
  if (!chrome) {
    if (process.env.CI) assert.fail('Chrome or Edge is required for renderer UI tests in CI');
    return t.skip('Chrome or Edge unavailable');
  }
  const srcRoot = resolve(__dirname, '..', 'src');
  const entry = '<script type="module" src="renderer/main.mjs"></script>';
  const source = readFile(join(srcRoot, 'index.html'), 'utf8');
  assert.ok(source.includes(entry), 'renderer module entry must be present');
  const html = source.replace(entry, '<script src="/mock.js"></script>' + entry + '<script type="module" src="/probe.js"></script>');
  const mock = `
    const savedSettings = {contentModes:['video-audio'],downloadDir:'Downloads/BiliGo',fragmentThreads:15,
      maxConcurrentTasks:8,containerFormat:'mp4',videoQuality:'bv',audioQuality:'ba/b',audioFormat:'original',
      retries:'7',filenameTemplate:'%(title)s.%(ext)s',subtitleLangs:'all',rateLimit:''};
    window.savedChanges = [];
    const callbacks = new Map();
    window.emitBili = (channel, payload) => callbacks.get(channel)(payload);
    window.bili = {
      appVersion: async () => '1.3.0',
      loginStatus: async () => ({loggedIn:false, profile:null}),
      startLogin: async () => ({qr:{size:1, data:[1]}}),
      cancelLogin: async () => { window.loginCancellations = (window.loginCancellations || 0) + 1; },
      getSettings: async () => ({...savedSettings}),
      setSettings: async changes => { window.savedChanges.push(changes); Object.assign(savedSettings, changes); return {...savedSettings}; },
      resetSettings: () => new Promise(resolve => {
        window.finishReset = () => resolve({...savedSettings, fragmentThreads:3, maxConcurrentTasks:1, retries:'3', downloadDir:'Default/BiliGo'});
      }),
      history: async () => { window.historyReads = (window.historyReads || 0) + 1; return []; },
      parseResource: async () => ({ title: '测试资源', type: 'video', items: [
        {title:'第一项'}, {title:'第二项'}, {title:'第三项'}, {title:'失效项',unavailable:true}
      ] }),
      listQueue: async () => [
        { id:'running', title:'《下载 & "合辑"》', mode:'video', status:'downloading' },
        { id:'queued', title:'排队任务', mode:'video', status:'queued' }
      ],
      checkForUpdates: async () => ({hasUpdate:false,currentVersion:'1.3.0'}),
      on(channel, callback) { callbacks.set(channel, callback); }
    };
  `;
  const probe = `(${runBrowserProbes.toString()})();`;
  const mimeTypes = {
    '.mjs': 'text/javascript; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml'
  };
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/harness') {
      // A fixed content viewport keeps browser window decorations out of layout assertions.
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end('<!doctype html><pre id="renderer-probe-result"></pre><iframe width="1000" height="700" src="/"></iframe>');
      return;
    }
    if (pathname === '/') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(html); return; }
    if (pathname === '/mock.js' || pathname === '/probe.js') {
      response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      response.end(pathname === '/mock.js' ? mock : probe);
      return;
    }
    const file = resolve(srcRoot, '.' + pathname);
    if (!file.startsWith(srcRoot + sep)) { response.writeHead(404).end(); return; }
    try {
      const body = readFile(file);
      response.setHeader('Content-Type', mimeTypes[extname(file)] || 'application/octet-stream');
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  const profile = await mkdtemp(join(tmpdir(), 'biligo-select-test-'));
  try {
    await new Promise(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
    const port = server.address().port;
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--window-size=1460,1100',
      '--user-data-dir=' + profile, '--virtual-time-budget=7500', '--dump-dom',
      'http://127.0.0.1:' + port + '/harness'
    ], { maxBuffer: 2 * 1024 * 1024, timeout: 15000 });
    const match = stdout.match(/<pre id="renderer-probe-result">([^<]+)<\/pre>/);
    assert.ok(match, 'browser probe result should be present');
    const outcome = JSON.parse(match[1].replaceAll('&quot;', '"'));
    assert.ifError(outcome.error);
    assert.deepEqual(outcome.customSelects, {
      arrowOpened: true,
      escapeClosed: true,
      tabClosed: true,
      outsideClosed: true,
      selectedClosed: true,
      qualitySaved: true,
      legacyQuality: true,
      optionTabStops: true,
      controlsLinked: true,
      multiSemantics: true
    });
    assert.deepEqual(outcome.navigation, {
      historyDeferred: true,
      settingsMenusDeferred: true,
      historyEmptyReused: true,
      audioWithExtras: true,
      withoutSubtitles: 2,
      withSubtitles: 3
    });
    assert.deepEqual(outcome.historyStatuses, ['完成', '失败', '已取消']);
    assert.deepEqual(outcome.loginDialog, {
      loginFocused: true,
      loginWrapsBack: true,
      loginWrapsForward: true,
      loginDismissed: true
    });
    assert.deepEqual(outcome.settings, {
      formatTriggerEnabled: true,
      threadsRestored: true,
      retriesRestored: true,
      concurrencyRestored: true,
      retriesSaved: true,
      resetAtEnd: true,
      resetFocused: true,
      resetDismissed: true,
      resetBusy: true,
      resetRestored: true,
      directoryUpdated: true
    });
    assert.deepEqual(outcome.downloadFeedback, {
      progressInitiallyUnknown: true,
      progressNamed: true,
      queuedProgressZero: true,
      hiddenProgressDeferred: true,
      progressReachedZero: true,
      progressUpdated: true,
      completionAnnounced: true,
      toastKeptLatest: true,
      toastExpired: true
    });
    assert.deepEqual(outcome.downloadSubmission, {
      iconWhileLoading: true,
      parseIconRestored: true,
      submissionBusy: true,
      selectionPreserved: true,
      errorReported: true,
      downloadSubmitted: true,
      batches: [['第一项', '第二项'], ['第一项', '第二项']],
      completedTaskAbsent: true,
      earlyProgress: 48
    });
    assert.deepEqual(outcome.danmakuStudio, {
      smoothDefault: true, fpsOptionsVisible: true, compactDirectionFits: true, desktopMenuBelow: true,
      keyboardOption: true, smoothDisabled: true, smoothRestored: true,
      rates: { mkvRate: false, highRate: 120, sourceRate: false, normalRate: 60 },
      jumped: true, staleHistoryIgnored: true, autoTime: true, emptyPreview: true, loadingPreview: true, previewFailed: true,
      timelineReady: true, layoutFits: true, viewport: [1000, 700], compactFits: true, fieldsSideBySide: true, actionsReachable: true,
      debounced: true, staleIgnored: true, started: true, advanced: true, cancelled: true, saved: true, failed: true,
      oldFolderHidden: true, videoFolderPreserved: true, folderHiddenDuringRender: true, folderCleared: true,
      originalJobNamed: true, oldOutputIgnored: true, xmlOnly: true, assBusy: true, assFailed: true,
      advancedPreview: { displayArea: 0.5, fontSize: 48, opacity: 0.8, scrollDuration: 9, preventShade: true,
        allowOverlap: false, mergeDuplicates: false, speedMode: 'auto', maxDensity: 50, blockedTypes: ['top'] },
      style: { displayArea: 0.5, fontSize: 48, opacity: 0.8, scrollDuration: 9, preventShade: false,
        allowOverlap: false, mergeDuplicates: false, speedMode: 'fixed', maxDensity: 0, blockedTypes: [] }, assSaved: true, localVideo: true,
      basMkvHint: true, basClearedHint: true
    });
  } finally {
    await new Promise(done => server.close(done));
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
});
