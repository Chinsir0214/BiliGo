const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { xmlToAss } = require('../danmaku/xml-to-ass');
const { isDanmakuXmlPath, isDanmakuVideoPath } = require('../download/options');
const { createTaskWorkspace } = require('../download/file-workspace');
const { killProcessTree } = require('../infra/process');
const { isAllowedLocalPath } = require('../security');

function seconds(clock) {
  const [hours, minutes, secs] = clock.split(':').map(Number);
  return hours * 3600 + minutes * 60 + secs;
}

function createDanmakuService({
  readHistory, send, resolveTool, makeWorkspace = createTaskWorkspace,
  spawnProcess = spawn, stopProcess = killProcessTree
}) {
  let activeJob;
  let quitting = false;
  const pendingExports = new Set();

  function inputs(recordId, needsVideo) {
    const record = readHistory().find(item => item.id === recordId);
    if (!record) throw new Error('未找到任务记录');
    const { outputDir, files = [] } = record;
    if (!path.isAbsolute(outputDir || '') || !fs.statSync(outputDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('任务输出目录不存在');
    }
    function firstFile(predicate, label) {
      const file = files.find(predicate);
      if (!file || !isAllowedLocalPath(file, [outputDir]) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`未找到记录中的${label}文件`);
      }
      return file;
    }
    return { outputDir, xml: firstFile(isDanmakuXmlPath, '弹幕 XML'), video: needsVideo && firstFile(isDanmakuVideoPath, '视频') };
  }

  async function writeAss(recordId) {
    const { outputDir, xml } = inputs(recordId, false);
    const subtitle = xmlToAss(await fs.promises.readFile(xml, 'utf8'));
    const workspace = makeWorkspace({ destinationRoot: outputDir, taskId: randomUUID() });
    try {
      const name = path.parse(xml).name + '.ass';
      await fs.promises.writeFile(path.join(workspace.stageDir, name), subtitle, { flag: 'wx' });
      const [outputPath] = await workspace.commit(outputDir);
      return { outputPath };
    } finally {
      workspace.cleanup();
    }
  }

  async function exportAss(recordId) {
    if (quitting) throw new Error('应用正在退出');
    const work = writeAss(recordId);
    pendingExports.add(work);
    try {
      return await work;
    } finally {
      pendingExports.delete(work);
    }
  }

  function assertRunning(job) {
    if (job.cancelled) throw new Error('已取消弹幕视频导出');
  }

  function run(job, executable, args, cwd, onLine, probe = false) {
    assertRunning(job);
    return new Promise((resolve, reject) => {
      const child = spawnProcess(executable, ['-nostdin', '-hide_banner', ...args], {
        cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe']
      });
      job.child = child;
      let lastLine = '';
      const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      lines.on('line', line => {
        if (line.trim()) lastLine = line.trim();
        if (!job.cancelled) onLine(line);
      });
      child.once('error', reject);
      child.once('close', code => {
        job.child = null;
        if (job.cancelled) return reject(new Error('已取消弹幕视频导出'));
        // With only an input, FFmpeg prints metadata and exits with code 1.
        if (code === 0 || (probe && code === 1)) return resolve();
        reject(new Error(`FFmpeg 导出失败：${lastLine || `退出码 ${code}`}`));
      });
    });
  }

  async function render(job, recordId, format) {
    const { outputDir, xml, video } = inputs(recordId, true);
    const executable = resolveTool('ffmpeg');
    let dimensions;
    let duration;
    await run(job, executable, ['-i', video], undefined, line => {
      const clock = line.match(/^\s*Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/);
      if (clock) duration = seconds(clock[1]) || undefined;
      const size = line.match(/^\s*Stream #\d+:\d+(?:\[[^\]]*\]|\([^)]*\))*:\s*Video:.*?[, ]([1-9]\d*)x([1-9]\d*)(?=[ ,\[]|$)/);
      if (!dimensions && size && !line.includes('(attached pic)')) dimensions = { width: +size[1], height: +size[2] };
    }, true);
    assertRunning(job);
    const subtitle = xmlToAss(await fs.promises.readFile(xml, 'utf8'), { ...dimensions, duration });
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'biligo-dm-'));
    const assFile = path.join(tempDir, 'danmaku.ass');
    let workspace;
    try {
      assertRunning(job);
      await fs.promises.writeFile(assFile, subtitle, { flag: 'wx' });
      workspace = makeWorkspace({ destinationRoot: outputDir, taskId: randomUUID() });
      const output = path.join(workspace.stageDir, `${path.parse(video).name} [弹幕].${format}`);
      const args = ['-i', video];
      if (format === 'mkv') {
        args.push('-i', 'danmaku.ass', '-map', '0:v', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-disposition:s:0', 'default');
      } else {
        args.push('-map', '0:V:0', '-map', '0:a?', '-vf', 'ass=danmaku.ass', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
        if (/\.(mp4|mov)$/i.test(video)) args.push('-c:a', 'copy');
        else args.push('-c:a', 'aac', '-b:a', '192k');
      }
      let lastProgress = 0;
      send('danmaku:progress', { recordId, percent: duration > 0 ? 0 : null });
      await run(job, executable, [...args, output], tempDir, line => {
        const clock = line.match(/\btime=(\d+:\d+:\d+(?:\.\d+)?)/);
        const now = Date.now();
        if (!clock || now - lastProgress < 200) return;
        lastProgress = now;
        const percent = duration > 0 ? Math.min(99, Math.floor(seconds(clock[1]) * 100 / duration)) : null;
        send('danmaku:progress', { recordId, percent });
      });
      assertRunning(job);
      job.committing = true;
      const [outputPath] = await workspace.commit(outputDir);
      if (duration > 0) send('danmaku:progress', { recordId, percent: 100 });
      return { outputPath };
    } finally {
      try { workspace?.cleanup(); }
      finally {
        await fs.promises.rm(assFile, { force: true });
        await fs.promises.rmdir(tempDir);
      }
    }
  }

  async function renderVideo({ recordId, format }) {
    if (quitting) throw new Error('应用正在退出');
    if (activeJob) throw new Error('已有弹幕视频正在导出');
    const job = { child: null, cancelled: false, committing: false, work: null };
    activeJob = job;
    try {
      job.work = render(job, recordId, format);
      return await job.work;
    } finally {
      activeJob = null;
    }
  }

  async function cancel() {
    const job = activeJob;
    if (!job) return false;
    if (job.committing) {
      await job.work.catch(() => {});
      return false;
    }
    job.cancelled = true;
    await Promise.allSettled([stopProcess(job.child), job.work]);
    return true;
  }

  async function shutdown() {
    quitting = true;
    await Promise.allSettled([cancel(), ...pendingExports]);
  }

  return { exportAss, renderVideo, cancel, shutdown };
}

module.exports = { createDanmakuService };
