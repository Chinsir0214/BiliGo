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
const { removeFile } = require('../infra/remove-file');
const { renderSegments, chooseEncoder, encoderArgs, isEncoderError, plan } = require('./danmaku-segments');
const { nativeFrameRate } = require('./danmaku-frame-rate');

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

function createJob() {
  return { children: new Set(), controller: new AbortController(), cancelled: false, committing: false, work: null };
}

function createDanmakuService({
  send, resolveTool, makeWorkspace = createTaskWorkspace,
  spawnProcess = spawn, stopProcess = killProcessTree, createBasRenderer = null, resources,
  selectEncoder = chooseEncoder
}) {
  let activeJob;
  let activePreview;
  let basRenderer;
  let quitting = false;
  const pendingExports = new Set();
  const probeCache = new Map();
  const compileCache = new Map();

  async function writeAss(job, request) {
    const { outputDir, xml } = request;
    const { ass } = await compile(job, request);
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
    const job = createJob();
    job.work = writeAss(job, request);
    pendingExports.add(job);
    try {
      return await job.work;
    } finally {
      pendingExports.delete(job);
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
    job.children.add(child);
    let lastLine = '', childFinished = false, framesSent = false, stoppedEarly = false;
    const diagnostics = [];
    const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    lines.on('line', line => {
      if (stoppedEarly) return;
      if (line.trim()) {
        lastLine = line.trim();
        // The actual driver/session error often precedes "Conversion failed!"
        // and a block of machine-readable progress records.
        if (!/^(?:\w+=|0,)/.test(lastLine)) {
          diagnostics.push(lastLine);
          if (diagnostics.length > 16) diagnostics.shift();
        }
      }
      if (!job.cancelled && onLine?.(line) === false) {
        stoppedEarly = true;
        if (!childFinished) child.kill('SIGKILL');
      }
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', error => {
        childFinished = true;
        lines.close();
        reject(error);
      });
      child.once('close', code => {
        job.children.delete(child);
        childFinished = true;
        if (job.cancelled) return reject(new Error(job.cancelled));
        if (stoppedEarly) return resolve(lastLine);
        // With only an input, FFmpeg prints metadata and exits with code 1.
        if ((code === 0 && (!stdinFeed || framesSent)) || (probe && code === 1)) return resolve(lastLine);
        reject(new Error(`FFmpeg 处理失败：${diagnostics.join('\n') || lastLine || `退出码 ${code}`}`));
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
      job.children.delete(child);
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

  function canonicalJson(value) {
    return JSON.stringify(value, (_, item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    });
  }

  async function compile(job, { xml, video, style = {} }) {
    const [xmlKey, videoKey] = await Promise.all([fileKey(xml), video ? fileKey(video) : '']);
    const styleKey = canonicalJson(style);
    const key = `${xmlKey}\0${videoKey}\0${styleKey}`;
    assertRunning(job);
    if (compileCache.has(key)) return compileCache.get(key);

    let probe = { metadata: {} };
    if (video) {
      probe = probeCache.get(videoKey);
      if (!probe) {
        probe = { metadata: await probeVideo(job, video) };
        probeCache.set(videoKey, probe);
        if (probeCache.size > 8) probeCache.delete(probeCache.keys().next().value);
      }
    }
    const { metadata } = probe;
    const source = await fs.promises.readFile(xml, 'utf8');
    assertRunning(job);
    const blockSpecial = Array.isArray(style.blockedTypes) && style.blockedTypes.includes('special');
    const bas = blockSpecial
      ? { scripts: [], intervals: [], hasBas: false, maxEndSec: 0 }
      : compileBas(extractBasComments(source), { maxDurationSec: metadata.duration });
    const result = { ...compileDanmaku(source, { ...style, ...metadata }), metadata, bas, probe };
    if (bas.hasBas && bas.intervals.length) {
      if (!/^Dialogue:/m.test(result.ass)) {
        const [start, end] = bas.intervals[0];
        result.previewTime = (start + end) / 2;
      }
      if (!video) result.duration = Math.max(result.duration, bas.maxEndSec);
    }
    compileCache.set(key, result);
    if (compileCache.size > 4) compileCache.delete(compileCache.keys().next().value);
    return result;
  }

  async function withSubtitle(ass, processFile, root = os.tmpdir()) {
    const cwd = await fs.promises.mkdtemp(path.join(root, 'biligo-dm-'));
    try {
      await fs.promises.writeFile(path.join(cwd, 'danmaku.ass'), ass);
      return await processFile(cwd);
    } finally {
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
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
    const { ass, metadata, bas, probe } = await compile(job, request);
    const { duration, fps } = metadata;
    const workspace = makeWorkspace({ destinationRoot: outputDir, taskId: randomUUID() });
    try {
      const output = path.join(workspace.stageDir, `${path.parse(video).name} [弹幕].${format}`);
      let lastProgress = -Infinity, lastPercent = 0;
      function report(value) {
        const percent = Math.min(99, Math.floor(value));
        const now = Date.now();
        if (job.cancelled || !(percent > lastPercent) || now - lastProgress < 200) return;
        lastPercent = percent;
        lastProgress = now;
        send('danmaku:progress', { percent });
      }
      send('danmaku:progress', { percent: duration > 0 ? 0 : null });
      await withSubtitle(ass, async cwd => {
        assertRunning(job);
        function onProgress(line) {
          const clock = line.match(/\btime=(\d+:\d+:\d+(?:\.\d+)?)/);
          if (clock && duration > 0) report(seconds(clock[1]) * 100 / duration);
        }
        const args = ['-y', '-i', video];
        if (format === 'mkv') {
          args.push('-i', 'danmaku.ass', '-map', '0:v', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-disposition:s:0', 'default');
          await run(job, [...args, output], cwd, onProgress);
          return;
        }
        const targetFps = smoothFps === true ? 60 : smoothFps;
        const upsample = Boolean(targetFps && (fps === null || fps < targetFps - 0.5));
        const context = {
          video, output, cwd, metadata, ass, report,
          resources: resources ?? { cpus: os.availableParallelism(), freeMemory: os.freemem() },
          targetFps: upsample ? targetFps : (metadata.previewFps || 30),
          run: (args, onLine) => run(job, args, cwd, onLine),
          stopAll: () => stopAll(job),
          assertRunning: () => assertRunning(job)
        };
        context.codec = await selectEncoder(context);
        if (!bas.hasBas && plan(metadata, context.resources, context.codec === 'libx264', ass)) {
          if (!upsample) {
            if (!Object.hasOwn(probe, 'nativeRate')) {
              const nativeRate = await nativeFrameRate(context);
              assertRunning(job);
              probe.nativeRate = nativeRate;
            }
            context.nativeRate = probe.nativeRate;
            if (context.nativeRate) context.targetFps = context.nativeRate.num / context.nativeRate.den;
          }
          if ((upsample || context.nativeRate) && await renderSegments(context)) return;
        }
        const filter = upsample ? `fps=${targetFps},ass=danmaku.ass` : 'ass=danmaku.ass';
        const renderer = bas.hasBas ? (basRenderer ??= createBasRenderer?.()) : null;
        const basFps = Math.min(120, Math.max(1, (upsample ? targetFps : fps) || 30));
        if (renderer) await encodeBasWindows(job, cwd, renderer, bas, metadata, basFps, filter, args);
        else args.push('-map', '0:V:0', '-map', '0:a?', '-vf', filter);
        if (!upsample) args.push('-fps_mode', 'passthrough', '-enc_time_base', 'filter');
        const audio = /\.(mp4|mov)$/i.test(video) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
        if (context.codec !== 'libx264') {
          try {
            await run(job, [...args, ...encoderArgs(context.codec, 1), ...audio, output], cwd, onProgress);
            return;
          } catch (error) {
            assertRunning(job);
            if (!isEncoderError(error)) throw error;
            // Only remove our unpublished partial output. Reuse BAS windows.
            await removeFile(output);
          }
        }
        await run(job, [...args, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
          '-pix_fmt', 'yuv420p', ...audio, output], cwd, onProgress);
      }, workspace.stageDir); // Remove the scratch subtree before commit enumerates staged files.
      assertRunning(job);
      job.committing = true;
      const [outputPath] = await workspace.commit(outputDir);
      if (duration > 0) send('danmaku:progress', { percent: 100 });
      return { outputPath, outputDir };
    } finally {
      try { await workspace.cleanup(); } catch { /* A locked file must not mask the render result. */ }
    }
  }

  async function renderVideo(request) {
    if (quitting) throw new Error('应用正在退出');
    if (activeJob) throw new Error('已有弹幕视频正在导出');
    const job = createJob();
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

  async function stopAll(job) {
    await Promise.allSettled([...job.children].map(async child => {
      child.stdin?.destroy();
      await stopProcess(child);
    }));
  }

  async function stopJob(job, message) {
    if (!job) return;
    job.cancelled = message;
    job.controller.abort(new Error(message));
    await Promise.allSettled([stopAll(job), job.work]);
  }

  async function preview(request) {
    if (quitting) throw new Error('应用正在退出');
    const previous = activePreview;
    const job = createJob();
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
    const stopping = [cancel(), stopJob(activePreview, '已取消弹幕预览'),
      ...[...pendingExports].map(job => stopJob(job, '已取消弹幕导出'))];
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
