const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { compileDanmaku } = require('../danmaku/xml-to-ass');
const { createTaskWorkspace } = require('../download/file-workspace');
const { killProcessTree } = require('../infra/process');

function seconds(clock) {
  const [hours, minutes, secs] = clock.split(':').map(Number);
  return hours * 3600 + minutes * 60 + secs;
}

function createDanmakuService({
  send, resolveTool, makeWorkspace = createTaskWorkspace,
  spawnProcess = spawn, stopProcess = killProcessTree
}) {
  let activeJob;
  let activePreview;
  let quitting = false;
  const pendingExports = new Set();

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

  function run(job, args, cwd, onLine, probe = false) {
    assertRunning(job);
    return new Promise((resolve, reject) => {
      const child = spawnProcess(resolveTool('ffmpeg'), ['-nostdin', '-hide_banner', ...args], {
        cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe']
      });
      job.child = child;
      let lastLine = '';
      const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      lines.on('line', line => {
        if (line.trim()) lastLine = line.trim();
        if (!job.cancelled) onLine?.(line);
      });
      child.once('error', error => {
        job.child = null;
        lines.close();
        reject(error);
      });
      child.once('close', code => {
        job.child = null;
        if (job.cancelled) return reject(new Error(job.cancelled));
        // With only an input, FFmpeg prints metadata and exits with code 1.
        if (code === 0 || (probe && code === 1)) return resolve(lastLine);
        reject(new Error(`FFmpeg 处理失败：${lastLine || `退出码 ${code}`}`));
      });
    });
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
      }
    }, true);
    if (!videoStream) throw new Error(`未能读取视频画面信息：${lastLine}`);
    return { ...videoStream, duration };
  }

  async function compile(job, { xml, video, style }) {
    const metadata = video ? await probeVideo(job, video) : {};
    const source = await fs.promises.readFile(xml, 'utf8');
    assertRunning(job);
    return { ...compileDanmaku(source, { ...style, ...metadata }), metadata };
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

  async function render(job, request) {
    const { outputDir, video, format, smoothFps = false } = request;
    const { ass, metadata: { duration, fps } } = await compile(job, request);
    const workspace = makeWorkspace({ destinationRoot: outputDir, taskId: randomUUID() });
    try {
      const output = path.join(workspace.stageDir, `${path.parse(video).name} [弹幕].${format}`);
      const args = ['-i', video];
      if (format === 'mkv') {
        args.push('-i', 'danmaku.ass', '-map', '0:v', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-disposition:s:0', 'default');
      } else {
        const targetFps = smoothFps === true ? 60 : smoothFps;
        const filter = format === 'mp4' && targetFps && (fps === null || fps < targetFps - 0.5)
          ? `fps=${targetFps},ass=danmaku.ass` : 'ass=danmaku.ass';
        args.push('-map', '0:V:0', '-map', '0:a?', '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
        if (/\.(mp4|mov)$/i.test(video)) args.push('-c:a', 'copy');
        else args.push('-c:a', 'aac', '-b:a', '192k');
      }
      let lastProgress = 0;
      send('danmaku:progress', { percent: duration > 0 ? 0 : null });
      await withSubtitle(ass, cwd => run(job, [...args, output], cwd, line => {
        const clock = line.match(/\btime=(\d+:\d+:\d+(?:\.\d+)?)/);
        const now = Date.now();
        if (!clock || now - lastProgress < 200) return;
        lastProgress = now;
        const percent = duration > 0 ? Math.min(99, Math.floor(seconds(clock[1]) * 100 / duration)) : null;
        send('danmaku:progress', { percent });
      }));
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
    const job = { child: null, cancelled: false, committing: false, work: null };
    activeJob = job;
    try {
      job.work = render(job, request);
      return await job.work;
    } finally {
      activeJob = null;
    }
  }

  async function renderFrame(job, request) {
    const { ass, duration, previewTime, metadata } = await compile(job, request);
    // FFmpeg rounds stderr duration to centiseconds. Seek just before the last frame's PTS.
    const lastTime = request.video && metadata.duration
      ? Math.max(0, duration - 1 / (metadata.previewFps || 25) - 0.01) : duration;
    const time = Math.min(request.time ?? previewTime, lastTime);
    const timestamp = time.toFixed(6);
    const input = request.video ? ['-ss', timestamp, '-i', request.video]
      : ['-f', 'lavfi', '-i', 'color=c=0x111827:s=1920x1080:d=1'];
    return withSubtitle(ass, async cwd => {
      await run(job, [...input, '-map', '0:V:0', '-vf', `setpts=PTS+${timestamp}/TB,ass=danmaku.ass`,
        '-frames:v', '1', '-fps_mode', 'passthrough', '-q:v', '2', '-update', '1',
        '-abort_on', 'empty_output', 'frame.jpg'], cwd);
      return { bytes: await fs.promises.readFile(path.join(cwd, 'frame.jpg')), duration, time };
    });
  }

  async function stopJob(job, message) {
    if (!job) return;
    job.cancelled = message;
    await Promise.all([stopProcess(job.child), Promise.allSettled([job.work])]);
  }

  async function preview(request) {
    if (quitting) throw new Error('应用正在退出');
    const previous = activePreview;
    const job = { child: null, cancelled: false, work: null };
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
    await Promise.allSettled([cancel(), stopJob(activePreview, '已取消弹幕预览'), ...pendingExports]);
  }

  return { exportAss, renderVideo, preview, cancel, shutdown };
}

module.exports = { createDanmakuService };
