const { movieTiming } = require('./danmaku-movie-timing');

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// A rounded fps from FFmpeg's banner can hide a VFR stream. Prefer sample
// tables, otherwise keep a bounded window for B-frames
// arriving in decode order, and reject gaps, duplicate PTS or shifted origins.
async function nativeFrameRate({ video, metadata, run, assertRunning }) {
  if (!(metadata.previewFps > 0)) return;
  const timing = await movieTiming(video);
  assertRunning();
  if (timing) return rate(timing, metadata.previewFps);
  let scale, ticks, valid = true, frames = 0;
  const pending = new Set();
  try {
    await run(['-loglevel', 'error', '-copyts', '-start_at_zero', '-i', video,
      '-map', '0:V:0', '-copytb', '1', '-c:v', 'copy', '-avoid_negative_ts', 'disabled',
      '-f', 'framecrc', 'pipe:2'], line => {
      if (!valid) return false;
      if (line.startsWith('#')) {
        const timebase = line.match(/^#tb 0:\s*1\/(\d+)$/);
        if (timebase) scale = Number(timebase[1]);
        return;
      }
      const packet = line.match(/^0,\s*-?\d+,\s*(\d+),\s*(\d+),/);
      if (!packet || !Number.isSafeInteger(scale) || !scale) {
        valid = false;
        return false;
      }
      ticks ??= Number(packet[2]);
      const index = Number(packet[1]) / ticks;
      if (!Number.isSafeInteger(ticks) || !ticks || Math.abs(scale / ticks - metadata.previewFps) > 0.01
          || Number(packet[2]) !== ticks || !Number.isSafeInteger(index)
          || index < frames || index > frames + 64 || pending.has(index)) {
        valid = false;
        return false;
      }
      pending.add(index);
      while (pending.delete(frames)) frames++;
    });
  } catch {
    assertRunning();
    return;
  }
  if (valid && !pending.size) return rate({ scale, ticks, frames }, metadata.previewFps);
}

function rate({ scale, ticks, frames }, previewFps) {
  if (!frames || Math.abs(scale / ticks - previewFps) > 0.01) return;
  const divisor = gcd(scale, ticks);
  return { num: scale / divisor, den: ticks / divisor, frames };
}

module.exports = { nativeFrameRate };
