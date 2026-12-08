const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { compileDanmaku } = require('../danmaku/xml-to-ass');
const { extractBasComments, compileBas, evaluateBas } = require('../danmaku/bas');
const { createTaskWorkspace } = require('../download/file-workspace');
const { killProcessTree } = require('../infra/process');

const MATRIX_SPACES = {
  bt709: '709', smpte170m: '601', bt470bg: '601', smpte240m: '240M',
  fcc: 'FCC', bt2020nc: '709', bt2020c: '709'
};

function colorMatrix(line) {
  const pixel = line.match(/,\s*(\w+)\(([^()]*)\)\s*,\s*\d+x\d+/);
  if (!pixel) return;
  // FFmpeg groups space/primaries/transfer together. Only the first names the matrix.
  const fields = pixel[2].split(/\s*,\s*/);
  const space = fields.map(field => MATRIX_SPACES[field.split('/')[0]]).find(Boolean);
  if (space) return (pixel[1].startsWith('yuvj') || fields.includes('pc') ? 'PC.' : 'TV.') + space;
}

async function fileKey(file) {
  const { mtimeMs, size } = await fs.promises.stat(file);
  return `${file}\0${mtimeMs}\0${size}`;
}

function seconds(clock) {
  const [hours, minutes, secs] = clock.split(':').map(Number);
  return hours * 3600 + minutes * 60 + secs;
}

function createDanmakuService({
  send, resolveTool, makeWorkspace = createTaskWorkspace,
  spawnProcess = spawn, stopProcess = killProcessTree, createBasRenderer = null
}) {
  let activeJob;
  let activePreview;
  let basRenderer;
  let quitting = false;
  const pendingExports = new Set();
  const probeCache = new Map();
  const compileCache = new Map();

  async function writeAss(request) {
    const { outputDir, xml } = request;
    const { ass } = await compile({}, request);
    const workspace = makeWorkspace({ destinationRoot: outputDir, taskId: randomUUID() });
    try {
      const name = path.parse(xml).name + '.ass';
      await fs.promises.writeFile(path.join(workspace.stageDir, name), ass, { flag: 'wx' });
      const [outputPath] = await workspace.commit(outputDir);
      return { outputPath, outputDir };
    } finally {
      workspace.cleanup();
    }
  }

  async function exportAss(request) {
    if (quitting) throw new Error('应用正在退出');
    const work = writeAss(request);
    pendingExports.add(work);
    try {
      return await work;
    } finally {
      pendingExports.delete(work);
    }
  }

  function assertRunning(job) {
    if (job.cancelled) throw new Error(job.cancelled);
  }

  async function run(job, args, cwd, onLine, probe = false, stdinFeed) {
    assertRunning(job);
    const flags = stdinFeed ? ['-hide_banner'] : ['-nostdin', '-hide_banner'];
    const child = spawnProcess(resolveTool('ffmpeg'), [...flags, ...args], {
      cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: [stdinFeed ? 'pipe' : 'ignore', 'ignore', 'pipe']
    });
    job.child = child;
    let lastLine = '', childFinished = false, framesSent = false;
    const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    lines.on('line', line => {
      if (line.trim()) lastLine = line.trim();
      if (!job.cancelled) onLine?.(line);
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', error => {
        childFinished = true;
        lines.close();
        reject(error);
      });
      child.once('close', code => {
        childFinished = true;
        if (job.cancelled) return reject(new Error(job.cancelled));
        // With only an input, FFmpeg prints metadata and exits with code 1.
        if ((code === 0 && (!stdinFeed || framesSent)) || (probe && code === 1)) return resolve(lastLine);
        reject(new Error(`FFmpeg 处理失败：${lastLine || `退出码 ${code}`}`));
      });
    });
    try {
      if (!stdinFeed) return await exited;
      const pump = new AbortController();
      const signal = AbortSignal.any([job.controller.signal, pump.signal]);
      const pipeFailed = new Promise((_, reject) => {
        child.stdin.on('error', reject);
        child.stdin.once('close', () => {
          if (!framesSent) reject(new Error('FFmpeg 提前关闭了帧输入'));
        });
      });
      const feed = (async () => {
        await stdinFeed(child.stdin, signal);
        signal.throwIfAborted();
        framesSent = true;
        child.stdin.end();
      })();
      try {
        await Promise.race([Promise.all([exited, feed]), pipeFailed]);
      } catch (error) {
        pump.abort(error);
        child.stdin.destroy();
        if (!job.cancelled && !childFinished) await stopProcess(child);
        await Promise.allSettled([exited, feed]);
        assertRunning(job);
        throw error;
      }
    } finally {
      if (stdinFeed) child.stdin.destroy();
      job.child = null;
    }
  }

  async function probeVideo(job, video) {
    let videoStream;
    let duration;
    const lastLine = await run(job, ['-i', video], undefined, line => {
      const clock = line.match(/^\s*Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/);
      if (clock) duration = seconds(clock[1]) || undefined;
      const size = line.match(/^\s*Stream #\d+:\d+(?:\[[^\]]*\]|\([^)]*\))*:\s*Video:.*?[, ]([1-9]\d*)x([1-9]\d*)(?=[ ,\[]|$)/);
      if (!videoStream && size && !line.includes('(attached pic)')) {
        const reportedFps = line.match(/,\s*(\d+(?:\.\d+)?) fps\b/);
        const rate = reportedFps ?? line.match(/,\s*(\d+(?:\.\d+)?) tbr\b/);
        videoStream = {
          width: +size[1], height: +size[2],
          fps: rate && Number(rate[1]),
          previewFps: reportedFps && Number(reportedFps[1])
        };
        const matrix = colorMatrix(line);
        if (matrix) videoStream.ycbcrMatrix = matrix;
      }
    }, true);
    if (!videoStream) throw new Error(`未能读取视频画面信息：${lastLine}`);
    return { ...videoStream, duration };
  }

  async function compile(job, { xml, video, style = {} }) {
    const [xmlKey, videoKey] = await Promise.all([fileKey(xml), video ? fileKey(video) : '']);
    const styleKey = JSON.stringify(style, Object.keys(style).sort());
    const key = `${xmlKey}\0${videoKey}\0${styleKey}`;
    assertRunning(job);
    if (compileCache.has(key)) return compileCache.get(key);

    let metadata = {};
    if (video) {
      metadata = probeCache.get(videoKey);
      if (!metadata) {
        metadata = await probeVideo(job, video);
        probeCache.set(videoKey, metadata);
        if (probeCache.size > 8) probeCache.delete(probeCache.keys().next().value);
      }
    }
    const source = await fs.promises.readFile(xml, 'utf8');
    assertRunning(job);
    const bas = compileBas(extractBasComments(source), { maxDurationSec: metadata.duration });
    const result = { ...compileDanmaku(source, { ...style, ...metadata }), metadata, bas };
    if (!video && bas.hasBas) {
      if (result.duration === 0) {
        const [start, end] = bas.intervals[0];
        result.previewTime = (start + end) / 2;
      }
      result.duration = Math.max(result.duration, bas.maxEndSec);
    }
    compileCache.set(key, result);
    if (compileCache.size > 4) compileCache.delete(compileCache.keys().next().value);
    return result;
  }

  async function withSubtitle(ass, processFile) {
    const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'biligo-dm-'));
    try {
      await fs.promises.writeFile(path.join(cwd, 'danmaku.ass'), ass);
      return await processFile(cwd);
    } finally {
      await fs.promises.rm(cwd, { recursive: true, force: true });
    }
  }

  async function encodeBasWindows(job, cwd, renderer, bas, { width, height }, fps, filter, args) {
    const frameSize = width * height * 4;
    let transparent;
    const filters = [`[0:V:0]${filter}[v0]`];
    for (const [i, [start, end]] of bas.intervals.entries()) {
      const file = `bas_${i}.mkv`;
      const count = Math.ceil((end - start) * fps);
      const rawArgs = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`,
        '-r', String(fps), '-i', 'pipe:0', '-c:v', 'png', '-pix_fmt', 'rgba', file];
      await run(job, rawArgs, cwd, null, false, async (stdin, signal) => {
        let previous, rgba;
        for (let frame = 0; frame < count; frame++) {
          signal.throwIfAborted();
          const draw = evaluateBas(bas, start + frame / fps, width, height);
          const key = JSON.stringify(draw);
          if (key !== previous) {
            rgba = draw.length ? await renderer.renderRgba(draw, width, height, signal) : (transparent ??= Buffer.alloc(frameSize));
            if (!(rgba instanceof Uint8Array) || rgba.byteLength !== frameSize) throw new Error('BAS 渲染帧尺寸无效');
            previous = key;
          }
          signal.throwIfAborted();
          if (!stdin.write(rgba)) await once(stdin, 'drain', { signal });
        }
      });
      const t1 = start.toFixed(6), t2 = end.toFixed(6);
      args.push('-itsoffset', t1, '-i', file);
      filters.push(`[v${i}][${i + 1}:v]overlay=0:0:eof_action=pass:shortest=0:alpha=straight:enable='between(t,${t1},${t2})'[v${i + 1}]`);
    }
    args.push('-filter_complex', filters.join(';'), '-map', `[v${bas.intervals.length}]`, '-map', '0:a?');
  }

  async function render(job, request) {
    const { outputDir, video, format, smoothFps = false } = request;
    const { ass, metadata, bas } = await compile(job, request);
    const { duration, fps } = metadata;
    const workspace = makeWorkspace({ destinationRoot: outputDir, taskId: randomUUID() });
    try {
      const output = path.join(workspace.stageDir, `${path.parse(video).name} [弹幕].${format}`);
      let lastProgress = 0;
      send('danmaku:progress', { percent: duration > 0 ? 0 : null });
      await withSubtitle(ass, async cwd => {
        assertRunning(job);
        const args = ['-i', video];
        if (format === 'mkv') {
          args.push('-i', 'danmaku.ass', '-map', '0:v', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-disposition:s:0', 'default');
        } else {
          const targetFps = smoothFps === true ? 60 : smoothFps;
          const upsample = Boolean(format === 'mp4' && targetFps && (fps === null || fps < targetFps - 0.5));
          const filter = upsample ? `fps=${targetFps},ass=danmaku.ass` : 'ass=danmaku.ass';
          const renderer = format === 'mp4' && bas.hasBas ? (basRenderer ??= createBasRenderer?.()) : null;
          const basFps = Math.min(120, Math.max(1, (upsample ? targetFps : fps) || 30));
          if (renderer) await encodeBasWindows(job, cwd, renderer, bas, metadata, basFps, filter, args);
          else args.push('-map', '0:V:0', '-map', '0:a?', '-vf', filter);
          args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
          if (/\.(mp4|mov)$/i.test(video)) args.push('-c:a', 'copy');
          else args.push('-c:a', 'aac', '-b:a', '192k');
        }
        await run(job, [...args, output], cwd, line => {
          const clock = line.match(/\btime=(\d+:\d+:\d+(?:\.\d+)?)/);
          const now = Date.now();
          if (!clock || now - lastProgress < 200) return;
          lastProgress = now;
          const percent = duration > 0 ? Math.min(99, Math.floor(seconds(clock[1]) * 100 / duration)) : null;
          send('danmaku:progress', { percent });
        });
      });
      assertRunning(job);
      job.committing = true;
      const [outputPath] = await workspace.commit(outputDir);
      if (duration > 0) send('danmaku:progress', { percent: 100 });
      return { outputPath, outputDir };
    } finally {
      workspace.cleanup();
    }
  }

  async function renderVideo(request) {
    if (quitting) throw new Error('应用正在退出');
    if (activeJob) throw new Error('已有弹幕视频正在导出');
    const job = { child: null, controller: new AbortController(), cancelled: false, committing: false, work: null };
    activeJob = job;
    try {
      job.work = render(job, request);
      return await job.work;
    } finally {
      activeJob = null;
    }
  }

  async function renderFrame(job, request) {
    const { ass, duration, previewTime, metadata, bas } = await compile(job, request);
    // FFmpeg rounds stderr duration to centiseconds. Seek just before the last frame's PTS.
    const lastTime = request.video && metadata.duration
      ? Math.max(0, duration - 1 / (metadata.previewFps || 25) - 0.01) : duration;
    const time = Math.min(request.time ?? previewTime, lastTime);
    const timestamp = time.toFixed(6);
    const input = request.video ? ['-ss', timestamp, '-i', request.video]
      : ['-f', 'lavfi', '-i', 'color=c=0x111827:s=1920x1080:d=1'];
    return withSubtitle(ass, async cwd => {
      assertRunning(job);
      const filter = `setpts=PTS+${timestamp}/TB,ass=danmaku.ass`;
      const { width = 1920, height = 1080 } = metadata;
      const draw = bas.hasBas && createBasRenderer ? evaluateBas(bas, time, width, height) : [];
      const renderer = draw.length ? (basRenderer ??= createBasRenderer()) : null;
      if (renderer) {
        const png = await renderer.renderPng(draw, width, height, job.controller.signal);
        await fs.promises.writeFile(path.join(cwd, 'bas.png'), png, { signal: job.controller.signal });
        input.push('-i', 'bas.png', '-filter_complex', `[0:V:0]${filter}[v];[v][1:v]overlay=0:0:alpha=straight[out]`, '-map', '[out]');
      } else input.push('-map', '0:V:0', '-vf', filter);
      await run(job, [...input,
        '-frames:v', '1', '-fps_mode', 'passthrough', '-q:v', '2', '-update', '1',
        '-abort_on', 'empty_output', 'frame.jpg'], cwd);
      return { bytes: await fs.promises.readFile(path.join(cwd, 'frame.jpg')), duration, time, hasBas: bas.hasBas };
    });
  }

  async function stopJob(job, message) {
    if (!job) return;
    job.cancelled = message;
    job.controller.abort(new Error(message));
    job.child?.stdin?.destroy();
    await Promise.all([job.child && stopProcess(job.child), Promise.allSettled([job.work])]);
  }

  async function preview(request) {
    if (quitting) throw new Error('应用正在退出');
    const previous = activePreview;
    const job = { child: null, controller: new AbortController(), cancelled: false, work: null };
    activePreview = job;
    try {
      job.work = stopJob(previous, '已取消弹幕预览').then(() => {
        assertRunning(job);
        return renderFrame(job, request);
      });
      return await job.work;
    } finally {
      if (activePreview === job) activePreview = null;
    }
  }

  async function cancel() {
    const job = activeJob;
    if (!job) return false;
    if (job.committing) {
      await Promise.allSettled([job.work]);
      return false;
    }
    await stopJob(job, '已取消弹幕视频导出');
    return true;
  }

  async function shutdown() {
    quitting = true;
    const stopping = [cancel(), stopJob(activePreview, '已取消弹幕预览'), ...pendingExports];
    try {
      if (basRenderer) stopping.push(basRenderer.destroy());
    } finally {
      basRenderer = null;
      await Promise.allSettled(stopping);
    }
  }

  return { exportAss, renderVideo, preview, cancel, shutdown };
}

module.exports = { createDanmakuService };
