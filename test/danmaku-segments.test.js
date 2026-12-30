const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir } = require('./helpers/test-env');
const { renderSegments, plan, isEncoderError } = require('../src/services/danmaku-segments');

function setup(t, { encoder = 'h264_nvenc', mismatch = false, short = false } = {}) {
  const cwd = createTempDir(t, 'biligo-segments-');
  const probes = [], workers = [], progress = [], joins = [];
  const context = {
    cwd, video: 'video.MOV', output: 'result.mp4', targetFps: 120,
    metadata: { width: 1920, height: 1080, duration: 40.17 },
    resources: { cpus: 32, freeMemory: 16 * 2 ** 30 },
    report: percent => progress.push(percent), stopAll: t.mock.fn(), assertRunning() {},
    async run(args, line) {
      if (args.includes('lavfi')) {
        assert.equal(args[args.indexOf('-frames:v') + 1], '1');
        probes.push(args[args.indexOf('-c:v') + 1]);
        if (!args.includes(encoder)) throw new Error('driver unavailable');
      } else if (args.includes('-an')) {
        workers.push(args);
        line('frame=120');
        await Promise.resolve();
        const filter = args[args.indexOf('-vf') + 1];
        const [, start, end] = filter.match(/start_pts=(\d+)(?::end_pts=(\d+))?/);
        const frames = end ? end - start : (context.nativeRate?.frames ?? Math.round(
          context.metadata.duration * context.targetFps)) - start;
        line('frame=' + (frames - Number(short)));
      } else if (args.includes('framehash')) {
        assert.equal(args[args.indexOf('-frames:v') + 1], '0');
        const inputs = args.filter((_, i) => args[i - 1] === '-i');
        assert.equal(args.filter(arg => arg === '-map').length, inputs.length);
        inputs.forEach((_, i) => line(`#extradata ${i}, 45, ${mismatch && i ? 'abc' : 'def'}`));
      } else {
        assert.ok(args.includes('concat'));
        joins.push(args);
      }
    }
  };
  return { context, probes, workers, progress, joins };
}

test('cuts on global CFR ticks, preserves the tail and muxes the original audio once', async t => {
  const { context, probes, workers, progress, joins } = setup(t);
  assert.equal(await renderSegments(context), true);
  assert.deepEqual(probes, ['h264_nvenc']);
  assert.equal(workers.length, 8);
  for (const [i, args] of workers.entries()) {
    if (i) assert.equal(args[args.indexOf('-ss') + 1], String(5 * i - 1));
    assert.ok(args.includes('-copyts') && args.includes('-start_at_zero'));
    const trim = `trim=start_pts=${600 * i}` + (i === 7 ? '' : `:end_pts=${600 * (i + 1)}`);
    const guard = `select='eq(start_pts,${600 * i})'`;
    assert.equal(args[args.indexOf('-vf') + 1], `fps=120,${trim},${guard},ass=danmaku.ass,setpts=PTS-STARTPTS`);
    assert.deepEqual(args.slice(args.indexOf('-c:v'), -1), workers[0].slice(workers[0].indexOf('-c:v'), -1));
    assert.ok(args.includes('-cq') && args.includes('vbr') && args.includes('yuv420p'));
    assert.equal(args[args.indexOf('-video_track_timescale') + 1], '90000');
  }
  assert.equal(progress[7], Math.floor(97 * 8 / context.metadata.duration));
  assert.deepEqual(progress.slice(-3), [97, 98, 99]);
  assert.deepEqual(joins, [['-f', 'concat', '-safe', '0', '-i', 'segments.txt', '-i', context.video,
    '-map', '0:v:0', '-map', '1:a?', '-c:v', 'copy', '-video_track_timescale', '90000',
    '-c:a', 'copy', context.output]]);
  const playlist = fs.readFileSync(path.join(context.cwd, 'segments.txt'), 'utf8');
  assert.equal(playlist, workers.map(args => `file '${args.at(-1)}'\n`).join(''));
});

for (const encoder of ['h264_qsv', 'h264_amf', 'libx264']) {
  test(`probes in order until ${encoder} and transcodes non-MP4 audio at mux only`, async t => {
    const { context, workers, joins, probes } = setup(t, { encoder });
    context.video = 'video.webm';
    context.targetFps = 60;
    assert.equal(await renderSegments(context), true);
    assert.deepEqual(probes, ['h264_nvenc', 'h264_qsv', ...(encoder === 'h264_qsv' ? [] : ['h264_amf'])]);
    assert.ok(workers.every(args => args.includes(encoder) && !args.includes('-c:a')));
    if (encoder === 'libx264') {
      assert.ok(workers.every(args => args[args.lastIndexOf('-threads:v') + 1] === '4'));
    }
    assert.deepEqual(joins[0].slice(-5), ['-c:a', 'aac', '-b:a', '192k', context.output]);
  });
}

test('falls back before probing if memory cannot sustain two 4K workers', async t => {
  const { context, probes } = setup(t);
  context.resources.freeMemory = 4 * 2 ** 30;
  Object.assign(context.metadata, { width: 3840, height: 2160 });
  assert.equal(await renderSegments(context), false);
  assert.deepEqual(probes, []);
});

for (const issue of ['mismatch', 'short', 'software-short']) {
  test(`rejects unsafe concatenation on ${issue} segment`, async t => {
    const { context, joins } = setup(t, { mismatch: issue === 'mismatch', short: issue !== 'mismatch' });
    if (issue === 'software-short') context.codec = 'libx264';
    const run = context.run;
    fs.writeFileSync(path.join(context.cwd, 'segments.txt'), 'stale');
    fs.writeFileSync(path.join(context.cwd, 'source.mp4'), 'keep');
    context.run = (args, line) => {
      if (args.includes('-an')) fs.writeFileSync(path.join(context.cwd, args.at(-1)), 'partial');
      return run(args, line);
    };
    assert.equal(await renderSegments(context), false);
    assert.deepEqual(joins, []);
    assert.deepEqual(fs.readdirSync(context.cwd), ['source.mp4']);
  });
}

test('retries a locked segment before returning to single-process encoding', async t => {
  const { context } = setup(t, { short: true });
  const segment = path.join(context.cwd, 'h264_nvenc-0.mp4');
  fs.writeFileSync(segment, 'partial');
  const rm = fs.promises.rm;
  let attempts = 0;
  t.mock.method(fs.promises, 'rm', async (file, options) => {
    if (file === segment && ++attempts === 1) {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return rm(file, options);
  });
  assert.equal(await renderSegments(context), false);
  assert.equal(attempts, 2);
  assert.equal(fs.existsSync(segment), false);
});

test('a free worker takes more work while earlier segments remain in flight', async t => {
  const { context, progress } = setup(t);
  context.metadata.duration = 120;
  const release = Promise.withResolvers();
  const run = context.run;
  const issued = [];
  let live = 0, peak = 0;
  context.run = async (args, line) => {
    if (!args.includes('-an')) return run(args, line);
    issued.push(args.at(-1));
    peak = Math.max(peak, ++live);
    if (issued.length < 8) {
      line('frame=120');
      await release.promise;
    }
    await run(args, line);
    live--;
  };
  const work = renderSegments(context);
  await new Promise(resolve => setImmediate(resolve));
  try {
    // Seven workers are still one second into their first six-second task.
    assert.equal(live, 7);
    assert.equal(peak, 8);
    assert.equal(issued.length, 20);
    assert.equal(progress.at(-1), Math.floor((7 + 13 * 6) / 120 * 97));
  } finally {
    release.resolve();
  }
  assert.equal(await work, true);
  const playlist = fs.readFileSync(path.join(context.cwd, 'segments.txt'), 'utf8');
  assert.deepEqual([...playlist.matchAll(/file '([^']+)'/g)].map(m => m[1]), issued);
});

test('32 threads can drive more than eight software workers with bounded encoder threads', async t => {
  const { context, workers, probes } = setup(t);
  context.metadata.duration = 120;
  context.codec = 'libx264';
  const run = context.run;
  let live = 0, peak = 0;
  context.run = async (args, line) => {
    if (!args.includes('-an')) return run(args, line);
    peak = Math.max(peak, ++live);
    await run(args, line);
    live--;
  };
  assert.equal(await renderSegments(context), true);
  assert.deepEqual(probes, []);
  assert.equal(peak, 12);
  assert.equal(workers.length, 20);
  assert.ok(workers.every(args => args.includes('libx264') && args[args.lastIndexOf('-threads:v') + 1] === '2'));
});

for (const limit of [4, 0]) {
  test('reduces hardware concurrency before software fallback with session limit ' + limit, async t => {
    const { context, workers, joins } = setup(t);
    context.codec = 'h264_nvenc';
    context.metadata.duration = 120;
    const run = context.run;
    const attempts = [];
    let started = 0, live = 0, peak = 0, failed = false;
    let batch = Promise.withResolvers();
    context.stopAll = async () => {
      attempts.push(started);
      started = 0;
      failed = false;
      batch.resolve();
      batch = Promise.withResolvers();
    };
    context.run = async (args, line) => {
      if (args.includes('libx264')) assert.deepEqual(fs.readdirSync(context.cwd), []);
      if (!args.includes('-an') || !args.includes('h264_nvenc')) return run(args, line);
      fs.writeFileSync(path.join(context.cwd, args.at(-1)), 'partial');
      fs.writeFileSync(path.join(context.cwd, 'segments.txt'), 'stale');
      const index = ++started;
      peak = Math.max(peak, ++live);
      failed ||= live > limit;
      const pending = batch.promise;
      try {
        await Promise.resolve();
        if (failed) {
          if (index === 1) throw new Error('OpenEncodeSessionEx failed: no more sessions');
          await pending;
          throw new Error('stopped');
        }
        await run(args, line);
      } finally {
        live--;
      }
    };
    assert.equal(await renderSegments(context), true);
    assert.equal(peak, 8);
    assert.deepEqual(attempts, limit ? [8] : [8, 4, 2, 1]);
    const codec = limit ? 'h264_nvenc' : 'libx264';
    assert.equal(joins.length, 1);
    assert.equal(workers.length, 20);
    assert.ok(workers.every(args => args.includes(codec)));
  });
}

for (const cancelled of [true, false]) {
  test((cancelled ? 'cancellation' : 'disk failure') + ' halts dispatch without retrying the queue', async t => {
    const { context, joins } = setup(t);
    context.codec = 'h264_nvenc';
    context.metadata.duration = 120;
    let stopped = false, issued = 0;
    context.assertRunning = () => {
      if (stopped) throw new Error('cancelled');
    };
    const pending = Promise.withResolvers();
    context.stopAll = async () => pending.resolve();
    context.run = async args => {
      assert.ok(args.includes('-an'));
      if (++issued === 1) {
        await Promise.resolve();
        stopped = cancelled;
        throw new Error(cancelled ? 'no more sessions' : 'h264_nvenc-0.mp4: I/O error');
      }
      await pending.promise;
      throw new Error('killed');
    };
    await assert.rejects(renderSegments(context), cancelled ? /cancelled/ : /I\/O error/);
    assert.equal(issued, 8);
    assert.deepEqual(joins, []);
  });
}

test('avoids a nearly empty second wave for a short uniform clip', async t => {
  const { context, workers } = setup(t);
  context.metadata.duration = 60;
  assert.equal(await renderSegments(context), true);
  assert.equal(workers.length, 8);
});

test('partitions dense comments more finely and always concatenates in timeline order', async t => {
  const { context, workers } = setup(t);
  context.metadata.duration = 60;
  context.ass = 'Dialogue: 0,0:00:30.00,0:01:00.00,Default,,0,0,0,,dense\n'.repeat(120);
  assert.equal(await renderSegments(context), true);
  const timeline = workers.map(args => ({
    start: +args[args.indexOf('-vf') + 1].match(/start_pts=(\d+)/)[1] / context.targetFps,
    file: args.at(-1)
  })).sort((a, b) => a.start - b.start);
  const dense = timeline.filter(item => item.start >= 30);
  assert.ok(dense.length > timeline.length / 2);
  const playlist = fs.readFileSync(path.join(context.cwd, 'segments.txt'), 'utf8');
  assert.deepEqual([...playlist.matchAll(/file '([^']+)'/g)].map(m => m[1]), timeline.map(item => item.file));
});

test('retains an exact fractional native frame rate and checks the last frame count', async t => {
  const { context, workers, joins, progress } = setup(t);
  context.nativeRate = { num: 60000, den: 1001, frames: 2408 };
  context.targetFps = 60000 / 1001;
  context.metadata.duration = 120; // Audio continues long after the last video frame.
  assert.equal(await renderSegments(context), true);
  assert.equal(workers.length, 8);
  assert.deepEqual(progress.slice(-3), [97, 98, 99]);
  for (const args of workers) {
    assert.match(args[args.indexOf('-vf') + 1], /fps=60000\/1001,/);
    assert.equal(Number(args[args.indexOf('-video_track_timescale') + 1]) % 60000, 0);
  }
  assert.equal(Number(joins[0][joins[0].indexOf('-video_track_timescale') + 1]) % 60000, 0);
  const playlist = fs.readFileSync(path.join(context.cwd, 'segments.txt'), 'utf8');
  const periods = [...playlist.matchAll(/^duration ([\d.]+)/gm)].map(m => Math.round(Number(m[1]) * 1e6));
  assert.equal(periods.length, workers.length - 1);
  let elapsed = 0;
  for (const [i, period] of periods.entries()) {
    elapsed += period;
    const args = workers[i];
    const end = Number(args[args.indexOf('-vf') + 1].match(/end_pts=(\d+)/)[1]);
    assert.equal(elapsed, Math.round(end * 1001 * 1e6 / 60000));
  }
  const missing = setup(t);
  missing.context.nativeRate = context.nativeRate;
  missing.context.targetFps = context.targetFps;
  missing.context.metadata.duration = context.metadata.duration;
  const run = missing.context.run;
  missing.context.run = (args, line) => {
    if (args.includes('-an') && args.at(-1) === workers.at(-1).at(-1)) return line('frame=1');
    return run(args, line);
  };
  assert.equal(await renderSegments(missing.context), false);
  assert.deepEqual(missing.joins, []);
});

test('bounds software concurrency and budgets ASS memory for each worker', () => {
  const metadata = { duration: 180, width: 1920, height: 1080 };
  const resources = { cpus: 128, freeMemory: 64 * 2 ** 30 };
  assert.equal(plan(metadata, resources, true).concurrency, 12);
  resources.freeMemory = 2 * 2 ** 30;
  const ass = 'x'.repeat(48 * 2 ** 20);
  for (const software of [false, true]) {
    assert.ok(plan(metadata, resources, software));
    assert.equal(plan(metadata, resources, software, ass), undefined);
  }
});

test('detects QSV and AMF initialization failures while preserving disk errors', () => {
  for (const message of ['MFXVideoENCODE_Init returned -3', 'Failed to create AMF context', 'AMF_NOT_INITIALIZED']) {
    assert.equal(isEncoderError(new Error(message)), true);
    assert.equal(isEncoderError(new Error(message + ': No space left on device')), false);
  }
});
