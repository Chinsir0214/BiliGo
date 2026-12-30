import { duration, errorMessage } from '../format.mjs';

export function createDanmaku(ctx) {
  const { $, api, options, selects, toast } = ctx;
  const panel = $('#danmakuView');
  const recordSelect = $('#studioRecord');
  const format = $('#studioFormat');
  const smoothFps = $('#studioSmoothFps');
  const exportHint = $('#studioExportHint');
  const timeline = $('#studioTime');
  const canvas = $('#studioCanvas');
  const previewFrame = $('.studio-frame');
  const hint = $('#studioPreviewHint');
  const progress = $('#studioProgress');
  const cancel = $('#studioCancel');
  /** @type {HTMLDetailsElement} */
  const advanced = $('.studio-advanced');
  const styleFields = ['displayArea', 'fontSize', 'opacity', 'scrollDuration'];
  let records = [];
  let source = { xml: undefined, video: undefined };
  let hasBas = false;
  let time;
  let timer;
  let previewVersion = 0;
  let openVersion = 0;
  let exporting = false;
  let rendering = false;
  let outputDir;
  let outputFolderRequest;

  /**
   * @returns {{ xml?: string, video?: string, style: {
   *   displayArea: number, fontSize: number, opacity: number, scrollDuration: number,
   *   preventShade: boolean, allowOverlap: boolean, mergeDuplicates: boolean,
   *   speedMode: 'fixed' | 'auto', maxDensity: number, blockedTypes: string[]
   * } }}
   */
  function request() {
    /** @type {NodeListOf<HTMLInputElement>} */
    const blocked = advanced.querySelectorAll('input[name="blockedTypes"]:checked');
    return { ...source, style: {
      displayArea: Number($('#displayArea').value),
      fontSize: Number($('#fontSize').value),
      opacity: Number($('#opacity').value),
      scrollDuration: Number($('#scrollDuration').value),
      preventShade: $('#preventShade').checked,
      allowOverlap: $('#allowOverlap').checked,
      mergeDuplicates: $('#mergeDuplicates').checked,
      speedMode: $('#autoSpeed').checked ? 'auto' : 'fixed',
      maxDensity: Number($('input[name="maxDensity"]:checked').value),
      blockedTypes: Array.from(blocked, input => input.value)
    } };
  }

  function syncActions() {
    $('#studioExport').disabled = !source.xml || exporting;
    $('#studioRender').disabled = !source.xml || !source.video || rendering;
    $('#studioExport').textContent = exporting ? '导出中…' : '导出字幕（.ass）';
    $('#studioRender').textContent = rendering ? '合成中…' : '合成弹幕视频';
  }

  function syncFormatControls() {
    const mkv = format.value === 'mkv';
    format.customControl.setDisabled(!source.video);
    smoothFps.customControl.setDisabled(!source.video || mkv);
    exportHint.textContent = !source.video ? '选择视频后可合成 MP4 / MKV'
      : mkv ? 'MKV 封装可开关字幕轨，随播放器帧率渲染' : '';
    if (source.video && hasBas && mkv) exportHint.textContent += '。检测到 BAS 高级弹幕，保留动态特效请使用 MP4 合成。';
    exportHint.hidden = !exportHint.textContent;
  }

  function showTime() {
    const value = Number(timeline.value);
    $('output[for="studioTime"]').textContent = duration(Math.floor(value)) + '.' + Math.round((value % 1) * 10);
  }

  async function preview(version) {
    try {
      const frame = await api.previewDanmaku({ ...request(), time });
      if (version !== previewVersion) return;
      const bitmap = await createImageBitmap(new Blob([frame.bytes], { type: 'image/jpeg' }));
      if (version === previewVersion) {
        hasBas = frame.hasBas === true;
        syncFormatControls();
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        canvas.hidden = false;
        hint.hidden = true;
        previewFrame.dataset.state = 'ready';
        time = frame.time;
        timeline.max = frame.duration;
        timeline.value = time;
        timeline.disabled = frame.duration <= 0;
        showTime();
      }
      bitmap.close();
    } catch (error) {
      if (version !== previewVersion) return;
      canvas.hidden = true;
      hint.hidden = false;
      hint.textContent = '预览生成失败：' + errorMessage(error);
      previewFrame.dataset.state = 'error';
    }
  }

  function schedulePreview() {
    clearTimeout(timer);
    const version = ++previewVersion;
    previewFrame.dataset.state = source.xml ? 'loading' : 'empty';
    hint.hidden = false;
    hint.textContent = source.xml ? '正在生成预览…' : '选择弹幕 XML 后显示预览';
    if (source.xml) timer = setTimeout(() => preview(version), 300);
  }

  function setSource(xml, video) {
    source = { xml, video };
    hasBas = false;
    outputDir = undefined;
    outputFolderRequest = undefined;
    $('#studioFolder').hidden = true;
    for (const [selector, file, empty] of [
      ['#studioXml', xml, '未选择弹幕 XML'], ['#studioVideo', video, '未选择视频（可选）']
    ]) {
      const label = $(selector);
      label.textContent = file ? file.split(/[\\/]/).pop() : empty;
      label.title = file || '';
    }
    $('#clearStudioVideo').hidden = !video;
    time = undefined;
    timeline.value = 0;
    timeline.disabled = true;
    showTime();
    canvas.hidden = true;
    syncActions();
    syncFormatControls();
    schedulePreview();
  }

  function selectRecord() {
    const record = records.find(item => String(item.id) === recordSelect.value);
    const xml = record?.files.find(options.isDanmakuXmlPath);
    const video = record?.files.find(options.isDanmakuVideoPath);
    if (xml !== source.xml || video !== source.video) setSource(xml, video);
  }

  async function open(recordId) {
    selects.setup(panel);
    syncFormatControls();
    if (recordId !== undefined) recordSelect.previousElementSibling.querySelector('button').focus();
    const version = ++openVersion;
    const previous = source;
    try {
      const items = await api.history();
      if (version !== openVersion) return;
      records = items.filter(item => item.files?.some(options.isDanmakuXmlPath));
      const selected = source === previous && recordId !== undefined ? String(recordId) : recordSelect.value;
      recordSelect.replaceChildren(new Option('选择本地文件', ''), ...records.map(item => new Option(item.title || item.id, item.id)));
      recordSelect.value = records.some(item => String(item.id) === selected) ? selected : '';
      recordSelect.customControl.render([...recordSelect.options].map(option => ({ value: option.value, label: option.textContent })));
      if (selected) selectRecord();
    } catch (error) {
      if (version !== openVersion) return;
      toast('读取任务记录失败：' + errorMessage(error), { error: true });
    }
  }

  function setLocal(xml, video) {
    recordSelect.value = '';
    recordSelect.customControl.sync();
    setSource(xml, video);
  }

  async function choose(kind) {
    try {
      const file = await api.chooseDanmakuFile(kind);
      if (file) setLocal(kind === 'xml' ? file : source.xml, kind === 'video' ? file : source.video);
    } catch (error) {
      toast('选择文件失败：' + errorMessage(error), { error: true });
    }
  }

  function updateProgress({ percent }) {
    const track = $('#studioTrack');
    if (percent === null) track.removeAttribute('value');
    else track.value = percent;
    $('#studioPercent').textContent = percent === null ? '处理中…' : percent + '%';
  }

  async function save(video) {
    const input = request();
    // A video render owns its source's output folder while subtitle exports can run alongside it.
    if (video || !rendering || !outputFolderRequest) outputFolderRequest = input;
    if (video) {
      rendering = true;
      outputDir = undefined;
      $('#studioFolder').hidden = true;
      cancel.disabled = false;
      progress.querySelector('label').textContent = '正在合成：' + $('#studioVideo').textContent;
      progress.hidden = false;
      updateProgress({ percent: null });
    } else exporting = true;
    syncActions();
    try {
      const output = video
        ? await api.renderDanmakuVideo({
          ...input,
          format: format.value,
          smoothFps: smoothFps.disabled || smoothFps.value === 'source' ? false : Number(smoothFps.value)
        })
        : await api.exportDanmakuAss(input);
      if (input === outputFolderRequest) {
        outputDir = output.outputDir;
        $('#studioFolder').hidden = false;
      }
      toast((video ? '弹幕视频' : '弹幕字幕') + '已保存：' + output.outputPath.split(/[\\/]/).pop());
    } catch (error) {
      const message = errorMessage(error);
      if (video && message.endsWith('已取消弹幕视频导出')) toast('已取消合成弹幕视频');
      else toast((video ? '合成弹幕视频失败：' : '导出字幕失败：') + message, { error: true });
    } finally {
      if (video) {
        rendering = false;
        progress.hidden = true;
      } else exporting = false;
      syncActions();
    }
  }

  function bind() {
    recordSelect.addEventListener('change', selectRecord);
    format.addEventListener('change', syncFormatControls);
    $('#chooseStudioXml').addEventListener('click', () => choose('xml'));
    $('#chooseStudioVideo').addEventListener('click', () => choose('video'));
    $('#clearStudioVideo').addEventListener('click', () => setLocal(source.xml));
    advanced.addEventListener('change', () => {
      $('#scrollDuration').disabled = $('#autoSpeed').checked;
      schedulePreview();
    });
    for (const key of styleFields) {
      const input = $('#' + key);
      input.addEventListener('input', () => {
        const value = Number(input.value);
        $('output[for="' + key + '"]').textContent = key === 'fontSize' ? value + ' px'
          : key === 'scrollDuration' ? value + ' 秒' : Math.round(value * 100) + '%';
        schedulePreview();
      });
    }
    timeline.addEventListener('input', () => {
      time = Number(timeline.value);
      showTime();
      schedulePreview();
    });
    $('#studioExport').addEventListener('click', () => save(false));
    $('#studioRender').addEventListener('click', () => save(true));
    ctx.on('danmaku:progress', updateProgress);
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      try { await api.cancelDanmaku(); }
      catch (error) { cancel.disabled = false; toast('取消合成失败：' + errorMessage(error), { error: true }); }
    });
    $('#studioFolder').addEventListener('click', async () => {
      try { await api.openFolder(outputDir); }
      catch (error) { toast('打开目录失败：' + errorMessage(error), { error: true }); }
    });
  }

  return { bind, open };
}
