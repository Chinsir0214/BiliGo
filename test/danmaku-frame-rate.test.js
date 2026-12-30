const test = require('node:test');
const assert = require('node:assert/strict');
const { nativeFrameRate } = require('../src/services/danmaku-frame-rate');

function inspect(pts, durations = [], previewFps = 59.94) {
  return nativeFrameRate({
    video: 'source.mp4', metadata: { previewFps }, assertRunning() {},
    async run(args, line) {
      assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
      assert.equal(args[args.indexOf('-avoid_negative_ts') + 1], 'disabled');
      line('#tb 0: 1/60000');
      pts.forEach((ts, i) => line(`0, ${(i - 2) * 1001}, ${ts}, ${durations[i] ?? 1001}, 2614, 0xb136ae11`));
    }
  });
}

test('recovers the actual rational CFR grid from packets in B-frame decode order', async () => {
  assert.deepEqual(await inspect([0, 4004, 2002, 1001, 3003]), { num: 60000, den: 1001, frames: 5 });
});

test('rejects variable durations, off-grid PTS, holes, duplicates and shifted origins', async () => {
  assert.equal(await inspect([0, 1001], [1001, 1000]), undefined);
  for (const pts of [[0, 1002], [0, 2002], [0, 0], [0, 2002, 2002, 1001], [1001, 2002], [-1001, 0]]) {
    assert.equal(await inspect(pts), undefined);
  }
  assert.equal(await inspect([0, 1001], [], 60), undefined);
});

test('rate scan failure allows single-process fallback unless the job was cancelled', async () => {
  const context = { metadata: { previewFps: 60 }, run: async () => { throw new Error('scan failed'); } };
  assert.equal(await nativeFrameRate({ ...context, assertRunning() {} }), undefined);
  await assert.rejects(nativeFrameRate({ ...context, assertRunning() { throw new Error('cancelled'); } }), /cancelled/);
});

test('stops the packet probe on the first invalid packet', async () => {
  let stopped = false;
  const result = await nativeFrameRate({
    video: 'source.mkv', metadata: { previewFps: 60 }, assertRunning() {},
    async run(args, line) {
      line('#tb 0: 1/60');
      for (const packet of ['0, 0, 0, 1,', '0, 1, 1, 2,', 'unexpected']) {
        assert.notEqual(packet, 'unexpected');
        if (line(packet) === false) {
          stopped = true;
          break;
        }
      }
    }
  });
  assert.equal(stopped, true);
  assert.equal(result, undefined);
});

function words(...values) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => data.writeUInt32BE(value, index * 4));
  return data;
}

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
}

function movie(delta, offset, edit) {
  const samples = box('stbl',
    box('stsz', words(0, 100, 3)),
    box('stts', words(0, 2, 1, 1000, 2, delta)),
    box('ctts', words(0, 3, 1, 1000, 1, 2000, 1, offset)));
  const media = box('mdia', box('mdhd', words(0, 0, 0, 60000, 3000)),
    box('hdlr', words(0, 0), Buffer.from('vide')), box('minf', samples));
  return box('moov', box('mvhd', words(0, 0, 0, 1000, 50)),
    box('trak', box('edts', box('elst', words(0, 1, 50, edit, 65536))), media));
}

test('skips large mdat payloads and checks timing, composition and edit tables', async t => {
  const fs = require('node:fs/promises');
  const header = Buffer.concat([words(1), Buffer.from('mdat'), words(2, 0)]);
  const end = 2 ** 33;
  let moov;
  let payloadReads = 0;
  t.mock.method(fs, 'open', async () => ({
    async stat() { return { size: end + moov.length }; },
    async close() {},
    async read(buffer, start, length, position) {
      if (position >= header.length && position < end) payloadReads++;
      const source = position < end ? header : moov;
      const index = position < end ? position : position - end;
      return { bytesRead: source.copy(buffer, start, index, index + length) };
    }
  }));
  let scans = 0;
  const context = {
    video: 'video.MOV', metadata: { previewFps: 60 }, assertRunning() {},
    async run(args, line) {
      scans++;
      line('#tb 0: 1/60');
      line('0, 0, 0, 1,');
    }
  };
  moov = movie(1000, 0, 1000);
  assert.deepEqual(await nativeFrameRate(context), { num: 60, den: 1, frames: 3 });
  assert.equal(scans, 0);
  for (const invalid of [movie(999, 0, 1000), movie(1000, 1000, 1000), movie(1000, 0, 0)]) {
    moov = invalid;
    assert.deepEqual(await nativeFrameRate({ ...context, video: 'video.mp4' }), { num: 60, den: 1, frames: 1 });
  }
  assert.equal(scans, 3);
  assert.equal(payloadReads, 0);
});
