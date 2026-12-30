const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { removeFile } = require('../infra/remove-file');

const ENCODERS = {
  // Dense 120 fps text benefits from VBR without the default bitrate cap.
  // CQ 26 kept higher SSIM than x264 CRF 20 on our 1080p stress clip.
  h264_nvenc: ['-preset', 'p4', '-rc', 'vbr', '-cq', '26', '-b:v', '0'],
  h264_qsv: ['-preset', 'medium', '-global_quality', '21'],
  h264_amf: ['-quality', 'balanced', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '21', '-qp_b', '23'],
  libx264: ['-preset', 'veryfast', '-crf', '20']
};

function encoderArgs(codec, threads) {
  return ['-c:v', codec, ...ENCODERS[codec], '-profile:v', 'high',
    '-pix_fmt', 'yuv420p', '-threads:v', String(threads)];
}

async function chooseEncoder({ metadata, targetFps, run, assertRunning }) {
  const source = `color=s=${metadata.width}x${metadata.height}:r=${targetFps}`;
  for (const codec of Object.keys(ENCODERS)) {
    if (codec === 'libx264') return codec;
    assertRunning();
    try {
      await run(['-f', 'lavfi', '-i', source, '-frames:v', '1',
        ...encoderArgs(codec, 1), '-f', 'null', '-']);
      return codec;
    } catch {
      assertRunning();
    }
  }
}

function plan({ duration, width, height }, resources, software, ass = '') {
  const { cpus, freeMemory } = resources ?? { cpus: os.availableParallelism(), freeMemory: os.freemem() };
  // Keep half the available RAM free for Electron, the OS and concurrent work.
  const videoMemory = software || width * height > 1920 * 1080 ? 192 * 2 ** 20 + width * height * 128
    : 160 * 2 ** 20 + width * height * 96; // hardware surfaces also live in VRAM
  const perWorker = videoMemory + ass.length * 4;
  const memoryLimit = Math.floor(freeMemory / 2 / perWorker);
  const cpuLimit = software ? Math.min(12, Math.floor(cpus / 2.5)) : Math.min(8, Math.floor(cpus / 2));
  const concurrency = Math.min(cpuLimit, memoryLimit, Math.floor(duration / 5));
  if (duration < 20 || !(concurrency >= 2)) return;
  // Decoder and libass only process part of the pipeline concurrently with x264.
  const threads = software ? Math.min(8, Math.floor(cpus / concurrency)) : 1;
  return { concurrency, threads };
}

function clock(time) {
  const [h, m, s] = time.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

// Difference array: count visible events per second in O(events + seconds).
// The fixed cost models decode/encode even with no text. Bound the influence
// of short bursts (especially Mode 7, which may generate many ASS events).
function schedule(ass, duration, concurrency) {
  const count = Math.min(concurrency * 4, Math.max(concurrency, Math.floor(duration / 6)));
  // Bound the histogram even if the input advertises a bogus duration.
  const costs = new Float64Array(duration <= 7 * 86400 ? Math.ceil(duration) : 0);
  for (const [, from, to] of ass.matchAll(/^Dialogue:\s*\d+,([\d:.]+),([\d:.]+),/gm)) {
    const start = Math.floor(clock(from)), end = Math.ceil(clock(to));
    if (start < costs.length && end > start) {
      costs[start]++;
      if (end < costs.length) costs[end]--;
    }
  }
  let active = 0;
  for (let i = 0; i < costs.length; i++) {
    active += costs[i];
    costs[i] = 1 + Math.min(active, 160) / 32;
  }
  const total = costs.length;
  const prefix = new Float64Array(total + 1);
  for (let i = 0; i < total; i++) prefix[i + 1] = prefix[i] + costs[i];
  const uneven = costs.some(cost => cost > 1.4 * prefix[total] / total);
  // For short, skewed jobs make one wave of comparable work, then subdivide
  // the long light parts for idle workers. Keep at least 4s for preroll costs.
  // On uniform clips, avoid a second wave that would leave most slots idle.
  const buckets = count < concurrency * (uneven ? 2 : 1.5) ? concurrency : count;
  const parts = [];
  let start = 0;
  function add(end) {
    const weight = uneven ? prefix[Math.ceil(end)] - prefix[start] : end - start;
    parts.push({ start, end, index: parts.length, weight });
    start = end;
  }
  for (let i = 1; i <= buckets; i++) {
    let end = Math.round(duration * i / buckets);
    if (i === buckets) end = duration;
    else if (uneven) {
      const goal = (prefix[total] - prefix[start]) / (buckets - i + 1);
      end = start + 4;
      while (end + 1 <= duration - 4 * (buckets - i)
          && prefix[end] + costs[end] / 2 < prefix[start] + goal) end++;
    }
    if (uneven && buckets === concurrency && end - start >= 11) add(Math.floor((start + end) / 2));
    add(end);
  }
  return uneven ? parts.sort((a, b) => b.weight - a.weight) : parts;
}

class IncompleteSegment extends Error {}

function isEncoderError(error) {
  const { message } = error;
  if (/no space left|disk full|permission denied|read-only file system|I\/O error/i.test(message)) return false;
  return /OpenEncodeSession|InitializeEncoder|MFXVideoENCODE_Init|(?:no more|too many|out of|concurrent).*session|session limit|no capable devices/i.test(message)
    || /(?:fail|error|unable|cannot|could not|unsupported|unavailable).*\bAMF\b|\bAMF_(?:FAIL|NOT_SUPPORTED|NOT_INITIALIZED|NO_DEVICE|OUT_OF_MEMORY)/i.test(message)
    || /error (?:while )?opening (?:the )?encoder|failed to (?:open|initiali[sz]e).*encoder/i.test(message)
    || /(?:nvenc|qsv|amf)(?!-\d+\.mp4).*(?:fail|error|out of memory|unavailable|unsupported|busy)/i.test(message);
}

async function encodeBatch(context, codec, { concurrency, threads }, queue, duration) {
  const { video, targetFps, nativeRate, run, stopAll, report, assertRunning } = context;
  const options = encoderArgs(codec, threads);
  const files = queue.map((_, i) => `${codec}-${i}.mp4`);
  const rate = nativeRate ? nativeRate.num + '/' + nativeRate.den : targetFps;
  let next = 0, processed = 0, failed = false;
  async function encode({ start, end, index }) {
    const last = index === files.length - 1;
    const firstFrame = Math.round(start * targetFps);
    const endFrame = last ? nativeRate?.frames : Math.round(end * targetFps);
    // Keep the preceding keyframe for VFR holds. Trim in the global CFR
    // time base before libass and only rebase the finished segment.
    const seek = start ? ['-ss', String(start - 1), '-noaccurate_seek'] : [];
    const trim = `trim=start_pts=${firstFrame}` + (last ? '' : `:end_pts=${endFrame}`);
    const guard = `select='eq(start_pts,${firstFrame})'`;
    const filter = `fps=${rate},${trim},${guard},ass=danmaku.ass,setpts=PTS-STARTPTS`;
    let frames, elapsed = 0;
    function update(seconds) {
      const current = Math.max(elapsed, Math.min(seconds, end - start));
      processed += current - elapsed;
      elapsed = current;
      report(Math.floor(97 * processed / duration));
    }
    await run(['-y', '-copyts', '-start_at_zero', ...seek, '-threads:v', '2', '-i', video,
      '-map', '0:V:0', '-an', '-filter_threads', '1', '-vf', filter,
      ...options, '-fps_mode', 'passthrough', '-video_track_timescale', timescale(nativeRate),
      '-nostats', '-stats_period', '0.2', '-progress', 'pipe:2', files[index]], line => {
      const frame = line.match(/^frame=\s*(\d+)/);
      if (frame) {
        frames = Number(frame[1]);
        update(frames / targetFps);
      }
    });
    if (!frames || (endFrame !== undefined && frames !== endFrame - firstFrame)) throw new IncompleteSegment();
    update(end - start);
  }
  async function worker() {
    while (!failed && next < queue.length) {
      assertRunning();
      try {
        await encode(queue[next++]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  const workers = Array.from({ length: concurrency }, worker);
  try {
    await Promise.all(workers);
  } catch (error) {
    failed = true;
    await Promise.allSettled([stopAll(), ...workers]);
    throw error;
  }
  return files;
}

function timescale(rate) {
  return rate ? String(Math.ceil(90000 / rate.num) * rate.num) : '90000';
}

async function compatibleSegments({ run, assertRunning }, files) {
  // Compare the actual AVC configuration records (including SPS/PPS) rather
  // than assuming a constant resolution, level and color matrix across seeks.
  // With zero packets, framehash writes just the stream headers to stderr.
  const hashes = new Map();
  try {
    await run(['-loglevel', 'error', ...files.flatMap(file => ['-i', file]),
      ...files.flatMap((_, i) => ['-map', `${i}:v:0`]),
      '-frames:v', '0', '-c:v', 'copy', '-f', 'framehash', 'pipe:2'], line => {
      const match = line.match(/^#extradata (\d+),\s*\d+,\s*([a-f0-9]+)/);
      if (match) hashes.set(match[1], match[2]);
    });
  } catch {
    assertRunning();
    return false;
  }
  return hashes.size === files.length && new Set(hashes.values()).size === 1;
}

async function discardSegments(cwd) {
  const names = await fs.readdir(cwd);
  const obsolete = names.filter(name => name === 'segments.txt' || /^(?:h264_nvenc|h264_qsv|h264_amf|libx264)-\d+\.mp4$/.test(name));
  await Promise.all(obsolete.map(name => removeFile(path.join(cwd, name))));
  return false;
}

async function renderSegments(context) {
  const { video, output, cwd, metadata, run, report, assertRunning, ass = '', nativeRate, targetFps } = context;
  const duration = nativeRate ? Math.min(metadata.duration, nativeRate.frames / targetFps) : metadata.duration;
  const timing = { ...metadata, duration };
  const hardware = plan(timing, context.resources, false, ass);
  if (!hardware) return discardSegments(cwd);
  const codec = context.codec ?? await chooseEncoder(context);
  let files, queue;
  if (codec !== 'libx264') {
    queue = schedule(ass, duration, hardware.concurrency);
    // Retry the same cuts, overwriting every partial file with one codec.
    for (let concurrency = hardware.concurrency; concurrency; concurrency = Math.floor(concurrency / 2)) {
      assertRunning();
      try {
        files = await encodeBatch(context, codec, { ...hardware, concurrency }, queue, duration);
        break;
      } catch (error) {
        assertRunning();
        if (error instanceof IncompleteSegment) return discardSegments(cwd);
        if (!isEncoderError(error)) throw error;
      }
    }
  }
  if (!files) {
    context.codec = 'libx264';
    const software = plan(timing, context.resources, true, ass);
    if (!software) return discardSegments(cwd);
    if (codec !== 'libx264') await discardSegments(cwd);
    queue = schedule(ass, duration, software.concurrency);
    try {
      files = await encodeBatch(context, 'libx264', software, queue, duration);
    } catch (error) {
      assertRunning();
      if (error instanceof IncompleteSegment) return discardSegments(cwd);
      throw error;
    }
  }
  assertRunning();
  if (!await compatibleSegments(context, files)) return discardSegments(cwd);
  // Use differences of absolute, microsecond-rounded cut times. MP4's default
  // movie duration rounds to milliseconds, which can drift for 60000/1001.
  const micros = time => Math.round(Math.round(time * targetFps) * 1e6 / targetFps);
  const playlist = queue.sort((a, b) => a.index - b.index).map(({ index, start, end }) => {
    const duration = nativeRate && index < files.length - 1
      ? 'duration ' + ((micros(end) - micros(start)) / 1e6).toFixed(6) + '\n' : '';
    return "file '" + files[index] + "'\n" + duration;
  });
  await fs.writeFile(path.join(cwd, 'segments.txt'), playlist.join(''));
  report(98);
  const audio = /\.(mp4|mov)$/i.test(video) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
  await run(['-f', 'concat', '-safe', '0', '-i', 'segments.txt', '-i', video,
    '-map', '0:v:0', '-map', '1:a?', '-c:v', 'copy', '-video_track_timescale', timescale(nativeRate),
    ...audio, output]);
  report(99);
  return true;
}

module.exports = { renderSegments, chooseEncoder, encoderArgs, isEncoderError, plan };
