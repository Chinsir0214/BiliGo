const fs = require('node:fs/promises');

function header(data, start, end) {
  const type = data.toString('latin1', 4, 8);
  const length = data.readUInt32BE(0);
  const size = length === 1 ? Number(data.readBigUInt64BE(8)) : length || end - start;
  const offset = length === 1 ? 16 : 8;
  if (!Number.isSafeInteger(size) || size < offset || size > end - start) throw Error('Invalid box');
  return { type, offset, size };
}

function boxes(data) {
  const result = new Map();
  for (let pos = 0; pos < data.length;) {
    const { type, offset, size } = header(data.subarray(pos), pos, data.length);
    if (!result.has(type)) result.set(type, []);
    result.get(type).push(data.subarray(pos + offset, pos + size));
    pos += size;
  }
  return result;
}

function one(parent, type) {
  const entries = parent.get(type);
  if (entries?.length !== 1) throw Error('Missing or ambiguous box');
  return entries[0];
}

function clock(data) {
  if (data[0] > 1) throw Error('Unknown clock version');
  const offset = data[0] ? 20 : 12;
  const scale = data.readUInt32BE(offset);
  const duration = data[0] ? Number(data.readBigUInt64BE(offset + 4)) : data.readUInt32BE(offset + 4);
  return { scale, duration };
}

function editOrigin(track, movie, scale, duration) {
  if (!track.has('edts')) return 0;
  const edit = one(boxes(one(track, 'edts')), 'elst');
  const wide = edit[0] === 1;
  if (edit[0] > 1 || edit.readUInt32BE(4) !== 1 || edit.length !== (wide ? 28 : 20)
      || edit.readUInt32BE(edit.length - 4) !== 65536) throw Error('Complex edit');
  const length = wide ? Number(edit.readBigUInt64BE(8)) : edit.readUInt32BE(8);
  const origin = wide ? Number(edit.readBigInt64BE(16)) : edit.readInt32BE(12);
  const movieScale = clock(one(movie, 'mvhd')).scale;
  if (!movieScale || origin < 0 || !Number.isSafeInteger(origin)
      || Math.abs(length - duration * movieScale / scale) >= 1) throw Error('Trimmed edit');
  return origin;
}

function table(data, maxVersion) {
  const count = data.readUInt32BE(4);
  if (data[0] > maxVersion || !count || count > 1000000 || data.length !== 8 + count * 8) {
    throw Error('Unsupported timing table');
  }
  return data;
}

function contiguous(data, ticks, frames, origin) {
  if (!data) return origin === 0;
  const offsets = table(data, 1);
  const ranges = [];
  let total = 0;
  for (let i = 8; i < offsets.length; i += 8) {
    const count = offsets.readUInt32BE(i);
    const offset = offsets[0] ? offsets.readInt32BE(i + 4) : offsets.readUInt32BE(i + 4);
    const start = total + (offset - origin) / ticks;
    if (!count || !Number.isSafeInteger(start) || start < 0 || start + count > frames) return false;
    ranges.push({ start, count });
    total += count;
  }
  if (total !== frames) return false;
  ranges.sort((a, b) => a.start - b.start);
  let next = 0;
  for (const { start, count } of ranges) {
    if (start !== next) return false;
    next += count;
  }
  return true;
}

function timing(data) {
  const movie = boxes(data);
  if (movie.has('mvex')) return;
  let video;
  for (const entry of movie.get('trak') || []) {
    const track = boxes(entry);
    const media = boxes(one(track, 'mdia'));
    if (one(media, 'hdlr').toString('latin1', 8, 12) !== 'vide') continue;
    if (video) return;
    video = { track, media };
  }
  if (!video) return;
  const { track, media } = video;
  const { scale, duration } = clock(one(media, 'mdhd'));
  const samples = boxes(one(boxes(one(media, 'minf')), 'stbl'));
  const times = table(one(samples, 'stts'), 0);
  const ticks = times.readUInt32BE(12);
  let frames = 0;
  for (let i = 8; i < times.length; i += 8) {
    const count = times.readUInt32BE(i);
    if (!count || times.readUInt32BE(i + 4) !== ticks) return;
    frames += count;
  }
  if (!scale || !ticks || !Number.isSafeInteger(duration) || duration !== frames * ticks
      || one(samples, 'stsz').readUInt32BE(8) !== frames) return;
  const origin = editOrigin(track, movie, scale, duration);
  const offsets = samples.has('ctts') && one(samples, 'ctts');
  if (contiguous(offsets, ticks, frames, origin)) return { scale, ticks, frames };
}

async function movieTiming(video) {
  if (!/\.(?:mp4|mov|m4v)$/i.test(video)) return;
  try {
    const file = await fs.open(video, 'r');
    try {
      const { size } = await file.stat();
      const head = Buffer.alloc(16);
      let movie;
      let media = false;
      for (let pos = 0; pos < size;) {
        if ((await file.read(head, 0, 8, pos)).bytesRead !== 8) return;
        if (head.readUInt32BE(0) === 1 && (await file.read(head, 8, 8, pos + 8)).bytesRead !== 8) return;
        const box = header(head, pos, size);
        if (box.type === 'moof') return;
        if (box.type === 'mdat') media = true;
        if (box.type === 'moov') {
          if (movie || box.size > 64 * 1024 * 1024) return;
          movie = Buffer.alloc(box.size - box.offset);
          if ((await file.read(movie, 0, movie.length, pos + box.offset)).bytesRead !== movie.length) return;
        }
        pos += box.size;
      }
      if (media && movie) return timing(movie);
    } finally {
      await file.close();
    }
  } catch {
    // Unsupported or incomplete metadata requires packet inspection.
  }
}

module.exports = { movieTiming };
