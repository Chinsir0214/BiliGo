const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createDanmakuService } = require('../src/services/danmaku-service');
const { createTaskWorkspace } = require('../src/download/file-workspace');
const { xmlToAss } = require('../src/danmaku/xml-to-ass');
const { createTempDir } = require('./helpers/test-env');

const sourceXml = '<i><d p="1,1,25,16777215,0,0,abc,1">测试弹幕</d></i>';
const style = { displayArea: 0.25, fontSize: 54, opacity: 0.6, scrollDuration: 6 };
const metadata = [
  '    title           : Stream #0:9: Video: h264, 64x64',
  '  Duration: 00:00:10.00, start: 0.000',
  '  Stream #0:0[0x1](und): Video: h264, yuv420p, 1280x720 [SAR 1:1], 25 fps',
  '    title           : Duration: 00:00:01.00', ''
].join('\n');

function setup(t, { ext = 'mp4', probe = metadata, render, xmlText = sourceXml, createBasRenderer, rawWrite, resources, autoEncoder = false } = {}) {
  const outputDir = createTempDir(t, 'biligo-danmaku-test-');
  const xml = path.join(outputDir, '弹幕.xml');
  const video = path.join(outputDir, `片 段 [1]'.${ext}`);
  fs.writeFileSync(xml, xmlText);
  fs.writeFileSync(video, 'original video');
  const request = { xml, video, outputDir, style };
  const calls = [];
  const progress = [];
  function spawnProcess(command, args, options) {
    assert.equal(command, 'our-ffmpeg');
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.kill = t.mock.fn(() => {
      child.stderr.end();
      child.emit('close', null);
    });
    const call = { args, ...options, child };
    calls.push(call);
    function complete() {
      if (child.stderr.writableEnded) return; // Killed before this scheduled callback.
      if (args.at(-1) === video) {
        child.stderr.end(probe);
        child.emit('close', 1);
        return;
      }
      call.ass = fs.readFileSync(path.join(options.cwd, 'danmaku.ass'), 'utf8');
      if (args.includes('bas.png')) call.png = fs.readFileSync(path.join(options.cwd, 'bas.png'));
      if (!args.includes('null') && !args.includes('framehash') && !args.includes('framecrc')) {
        fs.writeFileSync(path.resolve(options.cwd, args.at(-1)), 'encoded copy');
      }
      if (render) return render(call);
      child.stderr.end('frame=4 time=00:00:04.00\rframe=5 time=00:00:05.00\r');
      child.emit('close', 0);
    }
    if (args.includes('pipe:0')) {
      call.frames = [];
      child.stdin = new Writable({ highWaterMark: 1, write(bytes, _, done) {
        call.frames.push(bytes);
        if (rawWrite) rawWrite(call, done);
        else setImmediate(done);
      } });
      child.stdin.once('finish', () => setImmediate(complete));
    } else setImmediate(complete);
    return child;
  }
  const makeWorkspace = t.mock.fn(createTaskWorkspace);
  const stopProcess = t.mock.fn(child => { child?.stderr.end(); child?.emit('close', null); });
  const service = createDanmakuService({
    resolveTool: name => { assert.equal(name, 'ffmpeg'); return 'our-ffmpeg'; },
    send: (channel, payload) => { assert.equal(channel, 'danmaku:progress'); progress.push(payload); },
    makeWorkspace, spawnProcess, stopProcess, createBasRenderer, resources,
    selectEncoder: autoEncoder ? undefined : () => 'libx264'
  });
  return { ...service, outputDir, xml, video, request, calls, makeWorkspace, stopProcess, progress };
}

test('exports an XML-only record as ASS and preserves pre-existing output', async t => {
  const h = setup(t);
  const old = path.join(h.outputDir, '弹幕.ass');
  fs.writeFileSync(old, 'keep');
  const { outputPath, outputDir } = await h.exportAss({ ...h.request, video: undefined });
  assert.equal(fs.existsSync(path.join(outputDir, '.biligo-staging')), false);
  assert.equal(outputDir, h.outputDir);
  assert.equal(outputPath, path.join(h.outputDir, '弹幕 (2).ass'));
  assert.equal(fs.readFileSync(outputPath, 'utf8'), xmlToAss(sourceXml, style));
  assert.equal(fs.readFileSync(old, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(h.xml, 'utf8'), sourceXml);
  assert.equal(h.calls.length, 0);
  assert.equal(h.makeWorkspace.mock.callCount(), 1);
});

test('exports ASS with the selected style, dimensions and duration of a paired video', async t => {
  const h = setup(t, { probe: metadata.replace('00:00:10.00', '00:00:03.00') });
  const { outputPath } = await h.exportAss(h.request);
  assert.deepEqual(h.calls[0].args, ['-nostdin', '-hide_banner', '-i', h.video]);
  assert.equal(fs.readFileSync(outputPath, 'utf8'), xmlToAss(sourceXml, { ...style, width: 1280, height: 720, duration: 3 }));
});

for (const [pixel, matrix] of [
  ['yuv420p(tv, bt709, progressive)', 'TV.709'],
  ['yuv420p(tv, smpte170m)', 'TV.601'],
  ['yuvj420p(pc, smpte170m)', 'PC.601'],
  ['yuvj420p(bt470bg)', 'PC.601'],
  ['yuv444p(pc, smpte240m)', 'PC.240M'],
  ['yuv420p(fcc)', 'TV.FCC'],
  ['yuv420p10le(tv, bt2020nc/bt2020/smpte2084)', 'TV.709'],
  ['yuv420p10le(tv, bt2020c/bt2020/smpte2084)', 'TV.709'],
  ['yuv420p(tv, unknown/bt709/bt709, progressive)', undefined]
]) {
  test(`uses the video matrix from ${pixel} in ASS`, async t => {
    const cover = '  Stream #0:2: Video: mjpeg, yuvj420p(pc, bt709), 100x100 (attached pic)\n';
    const h = setup(t, { probe: cover + metadata.replace('yuv420p', pixel) });
    await h.preview(h.request);
    const header = h.calls[1].ass.match(/^YCbCr Matrix: (.+)$/m);
    assert.equal(header?.[1], matrix);
  });
}

for (const [format, ext, smoothFps] of [['mp4', 'mp4'], ['mp4', 'mov'], ['mp4', 'webm'], ['mkv', 'mkv', 120]]) {
  test(`renders ${ext} into a separate ${format} with the requested streams and codecs`, async t => {
    const h = setup(t, { ext });
    const { outputPath, outputDir } = await h.renderVideo({ ...h.request, format, smoothFps });
    assert.equal(fs.existsSync(path.join(outputDir, '.biligo-staging')), false);
    assert.equal(outputDir, h.outputDir);
    assert.equal(outputPath, path.join(h.outputDir, `${path.parse(h.video).name} [弹幕].${format}`));
    assert.equal(fs.readFileSync(h.video, 'utf8'), 'original video');
    assert.equal(fs.readFileSync(h.xml, 'utf8'), sourceXml);
    assert.equal(fs.readFileSync(outputPath, 'utf8'), 'encoded copy');
    const [inspection, encoding] = h.calls;
    assert.deepEqual(inspection.args.slice(-2), ['-i', h.video]);
    assert.equal(encoding.ass, xmlToAss(sourceXml, { ...style, width: 1280, height: 720, duration: 10 }));
    assert.match(path.basename(encoding.cwd), /^biligo-dm-/);
    assert.equal(fs.existsSync(encoding.cwd), false);
    assert.equal(fs.existsSync(path.dirname(encoding.args.at(-1))), false);
    assert.equal(path.isAbsolute(encoding.args.at(-1)), true);
    const args = encoding.args.slice(encoding.args.indexOf('-i'), -1);
    if (format === 'mkv') {
      assert.deepEqual(args, ['-i', h.video, '-i', 'danmaku.ass', '-map', '0:v', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-disposition:s:0', 'default']);
    } else {
      const codec = ext === 'webm' ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy'];
      assert.deepEqual(args, ['-i', h.video, '-map', '0:V:0', '-map', '0:a?', '-vf', 'ass=danmaku.ass',
        '-fps_mode', 'passthrough', '-enc_time_base', 'filter', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', ...codec]);
    }
    assert.deepEqual(h.progress, [0, 40, 100].map(percent => ({ percent })));
  });
}

const nativeFilter = 'ass=danmaku.ass';
const filter60 = 'fps=60,ass=danmaku.ass';
const filter120 = 'fps=120,ass=danmaku.ass';
for (const [rate, smoothFps, expectedFilter] of [
  ['24 fps', 60, filter60],
  ['30 fps', true, filter60],
  ['59.5 fps', 60, nativeFilter],
  ['59.94 fps', 60, nativeFilter],
  ['60 fps', 60, nativeFilter],
  ['120 fps', 60, nativeFilter],
  ['24 fps', 120, filter120],
  ['30 fps', 120, filter120],
  ['60 fps', 120, filter120],
  ['119.49 fps', 120, filter120],
  ['119.5 fps', 120, nativeFilter],
  ['119.88 fps', 120, nativeFilter],
  ['120 fps', 120, nativeFilter],
  ['144 fps', 120, nativeFilter],
  ['30 fps', false, nativeFilter],
  ['30 tbr, 120 fps', true, nativeFilter],
  ['120 tbr', true, nativeFilter],
  ['1k tbn', 60, filter60],
  ['1k tbn', 120, filter120]
]) {
  test(`selects the MP4 filter for ${rate} with smoothFps=${smoothFps}`, async t => {
    const probe = metadata.replace('25 fps', rate) + '  Stream #0:1: Video: h264, 1920x1080, 120 fps\n';
    const h = setup(t, { probe });
    await h.renderVideo({ ...h.request, format: 'mp4', smoothFps });
    const { args } = h.calls[1];
    assert.equal(args[args.indexOf('-vf') + 1], expectedFilter);
  });
}

test('reports indeterminate progress when the stream duration is unavailable', async t => {
  const h = setup(t, { probe: metadata.replace('00:00:10.00', 'N/A') });
  await h.renderVideo({ ...h.request, format: 'mp4' });
  assert.match(h.calls[1].ass, /Dialogue: 0,0:00:01\.00,0:00:07\.00,/);
  assert.ok(h.progress.length);
  assert.ok(h.progress.every(event => event.percent === null));
});

const longProbe = metadata.replace('00:00:10.00', '00:02:00.00');
const manyCores = { cpus: 32, freeMemory: 16 * 2 ** 30 };

for (const [reason, probe] of [
  ['short video', metadata],
  ['unknown duration', metadata.replace('00:00:10.00', 'N/A')],
  ['unverified native frame rate', longProbe.replace('25 fps', '120 fps')],
  ['tbr without fps', longProbe.replace('25 fps', '120 tbr')]
]) {
  test('uses single-process hardware encoding for ' + reason, async t => {
    const h = setup(t, { probe, resources: manyCores, autoEncoder: true });
    await h.renderVideo({ ...h.request, format: 'mp4', smoothFps: 120 });
    assert.ok(h.calls[1].args.includes('lavfi'));
    assert.equal(h.calls.filter(call => call.args.includes('-vf')).length, 1);
    assert.ok(h.calls.at(-1).args.includes('h264_nvenc'));
    assert.ok(!h.calls.some(call => call.args.includes('concat')));
  });
}

test('single-process NVENC initialization failure discards partial output and retries software once', async t => {
  const rm = fs.promises.rm;
  let locked = true;
  const remove = t.mock.method(fs.promises, 'rm', async (file, options) => {
    if (locked && file.endsWith('.mp4')) {
      locked = false;
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return rm(file, options);
  });
  const h = setup(t, { autoEncoder: true, render({ args, child }) {
    if (args.includes('h264_nvenc') && !args.includes('lavfi')) {
      child.stderr.end('OpenEncodeSessionEx failed: out of memory\nConversion failed!\n');
      child.emit('close', 1);
    } else {
      child.stderr.end();
      child.emit('close', 0);
    }
  } });
  const { outputPath } = await h.renderVideo({ ...h.request, format: 'mp4' });
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls[3].args.includes('libx264'));
  assert.ok(h.calls.slice(2).every(call => call.args.includes('-y')));
  const attempts = remove.mock.calls.filter(call => call.arguments[0] === h.calls[2].args.at(-1));
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].arguments[1], { force: true, maxRetries: 3 });
  assert.ok(fs.existsSync(outputPath));
  assert.ok(!fs.existsSync(h.calls[3].cwd));
});

test('an invalid packet kills the probe immediately and caches the result until the video changes', async t => {
  const h = setup(t, { probe: longProbe, resources: manyCores, render({ args, child }) {
    if (args.includes('framecrc')) {
      child.stderr.write('#tb 0: 1/1000\n0, 0, 0, 40, 1, 0x123\n0, 40, 40, 41, 1, 0x123\n');
      assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [['SIGKILL']]);
      return;
    }
    child.stderr.end();
    child.emit('close', 0);
  } });
  const request = { ...h.request, format: 'mp4' };
  await h.renderVideo(request);
  await h.renderVideo({ ...request, style: { fontSize: 36 } });
  assert.equal(h.calls.filter(call => call.args.includes('framecrc')).length, 1);
  fs.appendFileSync(h.video, 'new data');
  await h.renderVideo(request);
  assert.equal(h.calls.filter(call => call.args.includes('framecrc')).length, 2);
});

for (const resources of [{ ...manyCores, cpus: 2 }, { ...manyCores, freeMemory: 1 }]) {
  test('skips native probing when segmentation exceeds resources ' + JSON.stringify(resources), async t => {
    const h = setup(t, { probe: longProbe, resources });
    await h.renderVideo({ ...h.request, format: 'mp4' });
    assert.ok(!h.calls.some(call => call.args.includes('framecrc')));
    assert.ok(h.calls.at(-1).args.includes('libx264'));
  });
}

test('workspace cleanup EBUSY preserves the primary render error', async t => {
  const h = setup(t, { render({ child }) {
    child.stderr.end('codec unavailable\n');
    child.emit('close', 1);
  } });
  h.makeWorkspace.mock.mockImplementation(options => {
    const workspace = createTaskWorkspace(options);
    return { ...workspace, cleanup() {
      workspace.cleanup();
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    } };
  });
  await assert.rejects(h.renderVideo({ ...h.request, format: 'mp4' }), /codec unavailable/);
});

for (const smoothFps of [false, 60]) {
  test(`verifies native 60 fps packets before parallel export, smoothFps=${smoothFps}`, async t => {
    let workers = 0;
    const h = setup(t, {
      probe: longProbe.replace('25 fps', '60 fps'), autoEncoder: true, resources: manyCores,
      render({ args, child, cwd }) {
        if (args.includes('framecrc')) {
          child.stderr.write('#tb 0: 1/15360\n');
          for (let i = 0; i < 7200; i++) child.stderr.write(`0, ${i * 256}, ${i * 256}, 256, 1, 0x123\n`);
        } else if (args.includes('-an')) {
          workers++;
          assert.ok(args.includes('h264_nvenc'));
          assert.equal(path.dirname(cwd), h.makeWorkspace.mock.calls.at(-1).result.stageDir);
          const [, start, end] = args[args.indexOf('-vf') + 1].match(/start_pts=(\d+)(?::end_pts=(\d+))?/);
          child.stderr.write('frame=' + ((end ?? 7200) - start) + '\n');
        } else if (args.includes('framehash')) {
          for (let i = 0; i < workers; i++) child.stderr.write(`#extradata ${i}, 45, abcdef\n`);
        }
        child.stderr.end();
        child.emit('close', 0);
      }
    });
    await h.renderVideo({ ...h.request, format: 'mp4', smoothFps });
    assert.ok(workers > 8);
    assert.ok(h.calls.at(-1).args.includes('concat'));
    assert.equal(h.calls.filter(call => call.args.includes('lavfi')).length, 1);
    assert.deepEqual(fs.readdirSync(h.outputDir).sort(), [path.basename(h.xml), path.basename(h.video),
      path.parse(h.video).name + ' [弹幕].mp4'].sort());
    workers = 0;
    await h.renderVideo({ ...h.request, format: 'mp4', smoothFps, style: { fontSize: 36 } });
    assert.ok(workers > 8);
    assert.ok(h.calls.at(-1).args.includes('concat'));
    assert.equal(h.calls.filter(call => call.args.includes('framecrc')).length, 1);
  });
}

test('aggregates segment progress and throttles updates across a hardware retry', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let segments = 0;
  const h = setup(t, { probe: longProbe, resources: manyCores, autoEncoder: true, render({ args, child }) {
    if (args.includes('lavfi')) {
      child.stderr.end();
      child.emit('close', 0);
    } else if (args.includes('h264_nvenc')) {
      child.stderr.write('frame=240\n');
      now += 100;
      child.stderr.write('frame=360\n');
      now += 100;
      child.stderr.end('no more sessions\n');
      child.emit('close', 1);
    } else {
      if (args.includes('libx264')) {
        segments++;
        child.stderr.write('frame=120\n');
        now += 200;
        const [, start, end] = args[args.indexOf('-vf') + 1].match(/start_pts=(\d+)(?::end_pts=(\d+))?/);
        child.stderr.write('frame=' + ((end ?? 14400) - start) + '\n');
      }
      if (args.includes('framehash')) {
        for (let i = 0; i < segments; i++) child.stderr.write(`#extradata ${i}, 45, abcdef\n`);
      }
      now += 200;
      child.stderr.end();
      child.emit('close', 0);
    }
  } });
  const { outputPath } = await h.renderVideo({ ...h.request, format: 'mp4', smoothFps: 120 });
  assert.ok(fs.existsSync(outputPath));
  const values = h.progress.map(event => event.percent);
  assert.deepEqual(values.slice(0, 2), [0, 1]);
  assert.ok(segments > 8);
  assert.deepEqual(values.slice(-4), [97, 98, 99, 100]);
  assert.ok(values.every((percent, i) => !i || percent > values[i - 1]));
  assert.ok(h.calls.at(-1).args.includes('concat'));
  assert.equal(fs.existsSync(h.calls.at(-1).cwd), false);
});

for (const reason of ['cancel', 'shutdown', 'worker failure']) {
  test(reason + ' concurrently stops every live segment before cleanup', async t => {
    const ready = Promise.withResolvers();
    const workers = [];
    const h = setup(t, { probe: longProbe, resources: manyCores, autoEncoder: true, render(call) {
      if (call.args.includes('lavfi')) {
        call.child.stderr.end();
        call.child.emit('close', reason === 'worker failure' ? 1 : 0);
      } else {
        workers.push(call);
        if (workers.length === 1) setImmediate(ready.resolve);
      }
    } });
    const release = Promise.withResolvers();
    const stopped = new Set();
    h.stopProcess.mock.mockImplementation(async child => {
      stopped.add(child);
      await release.promise;
      child.stderr.end();
      child.emit('close', null);
    });
    const work = h.renderVideo({ ...h.request, format: 'mp4', smoothFps: 120 });
    const rejection = assert.rejects(work, reason === 'worker failure' ? /broken worker/ : /取消/);
    await ready.promise;
    assert.ok(workers.length > 1);
    assert.ok(workers.every(({ args }) => args.includes('-an')));
    let stopping;
    if (reason === 'worker failure') {
      const failed = workers.shift();
      failed.child.stderr.end('broken worker\n');
      failed.child.emit('close', 1);
    } else {
      stopping = h[reason]();
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stopped, new Set(workers.map(call => call.child)));
    assert.ok(fs.existsSync(workers[0].cwd));
    release.resolve();
    await Promise.all([stopping, rejection]);
    assert.equal(fs.existsSync(workers[0].cwd), false);
    assert.equal(fs.existsSync(path.join(h.outputDir, '.biligo-staging')), false);
    assert.ok(!h.calls.some(call => call.args.includes('concat')));
    assert.ok(!h.progress.some(({ percent }) => percent === 100));
  });
}

test('reports an unreadable video instead of publishing a subtitle with the wrong resolution', async t => {
  const h = setup(t, { probe: 'Invalid data found when processing input\n' });
  await assert.rejects(h.exportAss(h.request), /Invalid data/);
  await assert.rejects(h.exportAss(h.request), /Invalid data/);
  assert.equal(h.calls.length, 2);
  assert.equal(h.makeWorkspace.mock.callCount(), 0);
});

test('rejects overlapping renders and waits for staged files and the temporary ASS to be removed on cancel', async t => {
  const started = Promise.withResolvers();
  const h = setup(t, { render: call => started.resolve(call) });
  const work = h.renderVideo({ ...h.request, format: 'mp4' });
  const rejected = assert.rejects(work, /取消/);
  const call = await started.promise;
  await assert.rejects(h.renderVideo({ ...h.request, format: 'mkv' }), /正在导出/);
  assert.equal(await h.cancel(), true);
  await rejected;
  assert.equal(h.stopProcess.mock.calls[0].arguments[0], call.child);
  assert.equal(fs.existsSync(call.cwd), false);
  assert.equal(fs.existsSync(path.dirname(call.args.at(-1))), false);
  assert.equal(fs.existsSync(path.join(h.outputDir, path.basename(call.args.at(-1)))), false);
  assert.equal(await h.cancel(), false);
});

test('rolls back an FFmpeg failure without publishing partial output', async t => {
  const h = setup(t, { render({ child }) { child.stderr.end('codec unavailable\n'); child.emit('close', 1); } });
  await assert.rejects(h.renderVideo({ ...h.request, format: 'mp4' }), /codec unavailable/);
  assert.equal(fs.existsSync(h.calls[1].cwd), false);
  assert.equal(fs.existsSync(path.dirname(h.calls[1].args.at(-1))), false);
  assert.equal(fs.readFileSync(h.video, 'utf8'), 'original video');
});

for (const video of [true, false]) {
  test(`previews one time-aligned frame ${video ? 'from a video' : 'on the XML-only background'}`, async t => {
    const h = setup(t);
    const request = { ...h.request, video: video ? h.video : undefined };
    const { time, duration, bytes } = await h.preview({ ...request, time: 2.5 });
    assert.equal(time, 2.5);
    assert.equal(duration, video ? 10 : 7);
    assert.equal(bytes.toString(), 'encoded copy');
    const frame = h.calls.at(-1);
    const input = video ? ['-ss', '2.500000', '-i', h.video] : ['-f', 'lavfi', '-i', 'color=c=0x111827:s=1920x1080:d=1'];
    assert.deepEqual(frame.args.slice(2, 2 + input.length), input);
    assert.equal(frame.args[frame.args.indexOf('-vf') + 1], 'setpts=PTS+2.500000/TB,ass=danmaku.ass');
    assert.equal(frame.args[frame.args.indexOf('-frames:v') + 1], '1');
    assert.equal(frame.ass, xmlToAss(sourceXml, video ? { ...style, width: 1280, height: 720, duration: 10 } : style));
    assert.equal(fs.existsSync(frame.cwd), false);
    assert.deepEqual(h.progress, []);
    const automatic = await h.preview(request);
    assert.ok(automatic.time > 1 && automatic.time < 7);
  });
}

test('uses decimal seconds for seeking and subtitle timing at sub-microsecond preview times', async t => {
  const h = setup(t);
  await h.preview({ ...h.request, time: 1e-7 });
  const frame = h.calls.at(-1);
  assert.deepEqual(frame.args.slice(2, 6), ['-ss', '0.000000', '-i', h.video]);
  assert.equal(frame.args[frame.args.indexOf('-vf') + 1], 'setpts=PTS+0.000000/TB,ass=danmaku.ass');
});

test('reuses the probe and compiled subtitle across seeks, with a fresh directory for each frame', async t => {
  const h = setup(t);
  const reads = t.mock.method(fs.promises, 'readFile');
  await h.preview(h.request);
  await h.preview({ ...h.request, time: 3, style: { ...style } });
  const [probe, first, second] = h.calls;
  assert.equal(h.calls.length, 3);
  assert.equal(probe.args.at(-1), h.video);
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === h.xml).length, 1);
  assert.equal(first.ass, second.ass);
  assert.notEqual(first.cwd, second.cwd);
  for (const frame of [first, second]) {
    assert.match(path.basename(frame.cwd), /^biligo-dm-/);
    assert.equal(fs.existsSync(frame.cwd), false);
  }
});

test('invalidates the compilation on XML and style changes and both caches on video changes', async t => {
  const h = setup(t);
  const reads = t.mock.method(fs.promises, 'readFile');
  await h.preview(h.request);
  const updatedXml = sourceXml.replace('测试弹幕', '更新弹幕');
  fs.writeFileSync(h.xml, updatedXml);
  fs.utimesSync(h.xml, 1, 1);
  await h.preview(h.request);
  assert.ok(h.calls.at(-1).ass.includes('更新弹幕'));
  const restyled = { ...h.request, style: { ...style, fontSize: 45 } };
  await h.preview(restyled);
  assert.match(h.calls.at(-1).ass, /Style: Default,Microsoft YaHei,30,/);
  assert.equal(h.calls.filter(call => call.args.at(-1) === h.video).length, 1);

  fs.utimesSync(h.video, 2, 2);
  await h.preview(restyled);
  fs.appendFileSync(h.video, 'x');
  fs.utimesSync(h.video, 2, 2);
  await h.preview(restyled);
  assert.equal(h.calls.filter(call => call.args.at(-1) === h.video).length, 3);
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === h.xml).length, 5);
});

test('the end of the timeline still seeks the last frame of a 35-frame 24000/1001 fps video', async t => {
  const h = setup(t, { probe: metadata.replace('00:00:10.00', '00:00:01.46').replace('25 fps', '23.98 fps') });
  const { time } = await h.preview({ ...h.request, time: 1.46 });
  const frameSeconds = 1001 / 24000;
  assert.ok(time > 33 * frameSeconds && time <= 34 * frameSeconds);
  assert.deepEqual(h.calls[1].args.slice(2, 6), ['-ss', time.toFixed(6), '-i', h.video]);
});

test('keeps the preview seek fallback when FFmpeg only reports tbr', async t => {
  const h = setup(t, { probe: metadata.replace('25 fps', '120 tbr') });
  await h.preview({ ...h.request, time: 10 });
  assert.deepEqual(h.calls[1].args.slice(2, 4), ['-ss', '9.950000']);
});

test('superseding a preview stops only its process and both previews clean up their files', async t => {
  const renderStarted = Promise.withResolvers();
  const previewStarted = Promise.withResolvers();
  const h = setup(t, { render(call) {
    if (call.args.at(-1) !== 'frame.jpg') return renderStarted.resolve(call);
    if (call.args.includes('setpts=PTS+2.000000/TB,ass=danmaku.ass')) return previewStarted.resolve(call);
    call.child.stderr.end();
    call.child.emit('close', 0);
  } });
  const render = h.renderVideo({ ...h.request, format: 'mp4' });
  const renderCall = await renderStarted.promise;
  const first = h.preview({ ...h.request, time: 2 });
  const rejected = assert.rejects(first, /取消弹幕预览/);
  const firstCall = await previewStarted.promise;
  const replacement = await h.preview({ ...h.request, time: 3 });
  assert.equal(replacement.time, 3);
  await rejected;
  assert.equal(h.stopProcess.mock.callCount(), 1);
  assert.equal(h.stopProcess.mock.calls[0].arguments[0], firstCall.child);
  assert.equal(fs.existsSync(firstCall.cwd), false);
  assert.equal(fs.existsSync(h.calls.at(-1).cwd), false);
  assert.equal(fs.existsSync(renderCall.cwd), true);
  renderCall.child.stderr.end();
  renderCall.child.emit('close', 0);
  await render;
});

const basEntry = (time, id, seconds) => '<d p="' + time + ',9">def text ' + id + ' { content = "' + id + '" duration = ' + seconds + 's }</d>';
const smallProbe = metadata.replace('1280x720', '16x8').replace('25 fps', '4 fps');

function fakeCanvas(t) {
  const renderer = {
    renderPng: t.mock.fn(async () => Buffer.from('test PNG')),
    renderRgba: t.mock.fn(async (list, width, height) => Buffer.alloc(width * height * 4, list[0].id.charCodeAt(0))),
    destroy: t.mock.fn()
  };
  return { ...renderer, createBasRenderer: t.mock.fn(() => renderer) };
}

test('keeps the native preview and MP4 filter without creating a renderer for ordinary XML', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, { createBasRenderer: canvas.createBasRenderer });
  assert.equal((await h.preview({ ...h.request, time: 2 })).hasBas, false);
  await h.renderVideo({ ...h.request, format: 'mp4' });
  const [, preview, mp4] = h.calls;
  assert.equal(preview.args[preview.args.indexOf('-vf') + 1], 'setpts=PTS+2.000000/TB,ass=danmaku.ass');
  assert.equal(mp4.args[mp4.args.indexOf('-vf') + 1], 'ass=danmaku.ass');
  assert.ok([preview, mp4].every(call => !call.args.includes('-filter_complex') && call.stdio[0] === 'ignore'));
  await h.shutdown();
  assert.equal(canvas.createBasRenderer.mock.callCount(), 0);
});

test('previews pure BAS at its first window midpoint and uses the original seek filter during gaps', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, { xmlText: '<i>' + basEntry(1, 'caption', 2) + '</i>', createBasRenderer: canvas.createBasRenderer });
  const request = { ...h.request, video: undefined };
  const gap = await h.preview({ ...request, time: 0.5 });
  assert.equal(gap.hasBas, true);
  assert.equal(canvas.renderPng.mock.callCount(), 0);
  assert.equal(h.calls[0].args[h.calls[0].args.indexOf('-vf') + 1], 'setpts=PTS+0.500000/TB,ass=danmaku.ass');
  const active = await h.preview(request);
  assert.deepEqual([active.hasBas, active.time, active.duration], [true, 2, 3]);
  assert.equal(canvas.renderPng.mock.callCount(), 1);
  const [list, width, height, signal] = canvas.renderPng.mock.calls[0].arguments;
  assert.deepEqual([list[0].content, width, height, signal.aborted], ['caption', 1920, 1080, false]);
  const frame = h.calls[1];
  assert.equal(frame.args[frame.args.indexOf('bas.png') - 1], '-i');
  assert.deepEqual(frame.png, Buffer.from('test PNG'));
  assert.match(frame.args[frame.args.indexOf('-filter_complex') + 1], /\[0:V:0\]setpts=PTS\+2\.000000\/TB,ass=danmaku\.ass\[v\];\[v\]\[1:v\]overlay=0:0:alpha=straight\[out\]/);
  assert.equal(frame.args[frame.args.indexOf('-map') + 1], '[out]');
  assert.ok(h.calls.every(call => !fs.existsSync(call.cwd)));
});

test('encodes only the sparse BAS windows and reuses static and transparent RGBA frames', async t => {
  const canvas = fakeCanvas(t);
  const xmlText = '<i>' + basEntry(1, 'a', 0.5) + basEntry(2, 'b', 0.5) + basEntry(5, 'c', 0.5) + '</i>';
  const h = setup(t, { xmlText, probe: smallProbe, createBasRenderer: canvas.createBasRenderer });
  const { outputPath } = await h.renderVideo({ ...h.request, format: 'mp4' });
  assert.ok(fs.existsSync(outputPath));
  const [, first, second, final] = h.calls;
  assert.equal(h.calls.length, 4);
  for (const [i, call] of [first, second].entries()) {
    assert.equal(path.basename(call.args.at(-1)), 'bas_' + i + '.mkv');
    assert.deepEqual(call.stdio, ['pipe', 'ignore', 'pipe']);
    assert.ok(!call.args.includes('-nostdin'));
    for (const [key, value] of [['-f', 'rawvideo'], ['-r', '4'], ['-s', '16x8'], ['-i', 'pipe:0'], ['-c:v', 'png']]) {
      assert.equal(call.args[call.args.indexOf(key) + 1], value);
    }
    assert.deepEqual(call.args.filter((_, n) => call.args[n - 1] === '-pix_fmt'), ['rgba', 'rgba']);
    assert.ok(call.frames.every(frame => frame.length === 16 * 8 * 4));
    assert.equal(fs.existsSync(call.cwd), false);
  }
  assert.deepEqual(first.frames.map(frame => frame[0]), [97, 97, 0, 0, 98, 98]);
  assert.deepEqual(second.frames.map(frame => frame[0]), [99, 99]);
  assert.deepEqual(canvas.renderRgba.mock.calls.map(call => call.arguments[0][0].id), ['a', 'b', 'c']);
  assert.deepEqual(final.args.filter((_, i) => final.args[i - 1] === '-itsoffset'), ['1.000000', '5.000000']);
  assert.deepEqual(final.args.filter((_, i) => final.args[i - 1] === '-i'), [h.video, 'bas_0.mkv', 'bas_1.mkv']);
  assert.deepEqual(final.args.filter((_, i) => final.args[i - 1] === '-map'), ['[v2]', '0:a?']);
  const graph = final.args[final.args.indexOf('-filter_complex') + 1];
  assert.ok(graph.includes('[0:V:0]ass=danmaku.ass[v0]'));
  for (const [i, start, end] of [[0, '1.000000', '2.500000'], [1, '5.000000', '5.500000']]) {
    assert.ok(graph.includes('[v' + i + '][' + (i + 1) + ":v]overlay=0:0:eof_action=pass:shortest=0:alpha=straight:enable='between(t," +
      start + ',' + end + ")'[v" + (i + 1) + ']'));
  }
  assert.equal(fs.existsSync(final.cwd), false);
  assert.equal(fs.existsSync(path.join(h.outputDir, '.biligo-staging')), false);
});

test('keeps long smooth BAS video on the single overlay path', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, {
    xmlText: '<i>' + basEntry(1, 'caption', 0.1) + '</i>',
    probe: smallProbe.replace('00:00:10.00', '00:02:00.00'),
    resources: manyCores, createBasRenderer: canvas.createBasRenderer, autoEncoder: true
  });
  await h.renderVideo({ ...h.request, format: 'mp4', smoothFps: 120 });
  assert.equal(h.calls.length, 4);
  const { args } = h.calls.at(-1);
  assert.match(args[args.indexOf('-filter_complex') + 1], /fps=120,ass=danmaku\.ass.*overlay=/);
  assert.ok(args.includes('h264_nvenc'));
});

test('keeps BAS MKV export on the original stream-copy route', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, { xmlText: '<i>' + basEntry(1, 'caption', 2) + '</i>', createBasRenderer: canvas.createBasRenderer });
  await h.renderVideo({ ...h.request, format: 'mkv' });
  const [, final] = h.calls;
  assert.equal(h.calls.length, 2);
  assert.deepEqual(final.args.slice(final.args.indexOf('-i'), -1),
    ['-i', h.video, '-i', 'danmaku.ass', '-map', '0:v', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-disposition:s:0', 'default']);
  assert.equal(canvas.renderRgba.mock.callCount(), 0);
});

for (const reason of ['cancel', 'encoder failure', 'shutdown']) {
  test(reason + ' releases a backpressured raw frame pump and cleans both workspaces', async t => {
    const canvas = fakeCanvas(t);
    const blocked = Promise.withResolvers();
    const h = setup(t, { xmlText: '<i>' + basEntry(1, 'a', 2) + '</i>', probe: smallProbe,
      createBasRenderer: canvas.createBasRenderer, rawWrite(call) { blocked.resolve(call); }
    });
    const work = h.renderVideo({ ...h.request, format: 'mp4' });
    const rejection = assert.rejects(work, reason === 'encoder failure' ? /broken encoder/ : /取消/);
    const call = await blocked.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(call.child.stdin.writableLength, 16 * 8 * 4);
    if (reason === 'cancel') assert.equal(await h.cancel(), true);
    else if (reason === 'shutdown') await h.shutdown();
    else { call.child.stderr.end('broken encoder\n'); call.child.emit('close', 1); }
    await rejection;
    assert.ok(call.child.stdin.destroyed);
    assert.equal(h.calls.length, 2);
    assert.equal(fs.existsSync(call.cwd), false);
    assert.equal(fs.existsSync(path.join(h.outputDir, '.biligo-staging')), false);
    if (reason !== 'shutdown') await h.shutdown();
    assert.equal(canvas.destroy.mock.callCount(), 1);
  });
}

test('keeps native 120 fps for BAS window pre-encode and avoids fps=60 upsample when smoothFps is 60', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, {
    xmlText: '<i>' + basEntry(1, 'a', 0.1) + '</i>',
    probe: smallProbe.replace('4 fps', '120 fps'),
    createBasRenderer: canvas.createBasRenderer
  });
  await h.renderVideo({ ...h.request, format: 'mp4', smoothFps: 60 });
  const [, basCall, final] = h.calls;
  assert.equal(h.calls.length, 3);
  assert.equal(basCall.args[basCall.args.indexOf('-r') + 1], '120');
  const graph = final.args[final.args.indexOf('-filter_complex') + 1];
  assert.ok(graph.includes('[0:V:0]ass=danmaku.ass[v0]'));
  assert.ok(!graph.includes('fps=60'));
});

test('clamps BAS window pre-encode rate to 120 when video has no fps and 1000 tbr', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, {
    xmlText: '<i>' + basEntry(1, 'a', 0.1) + '</i>',
    probe: smallProbe.replace('4 fps', '1000 tbr'),
    createBasRenderer: canvas.createBasRenderer
  });
  await h.renderVideo({ ...h.request, format: 'mp4' });
  const [, basCall] = h.calls;
  assert.equal(h.calls.length, 3);
  assert.equal(basCall.args[basCall.args.indexOf('-r') + 1], '120');
});

test('extends XML-only preview duration to bas.maxEndSec while preserving ordinary danmaku previewTime', async t => {
  const canvas = fakeCanvas(t);
  const ordinaryHost = setup(t, { xmlText: sourceXml });
  const ordinary = await ordinaryHost.preview({ ...ordinaryHost.request, video: undefined });
  const mixedXml = sourceXml.replace('</i>', basEntry(10, 'late', 2) + '</i>');
  const h = setup(t, { xmlText: mixedXml, createBasRenderer: canvas.createBasRenderer });
  const mixed = await h.preview({ ...h.request, video: undefined });
  assert.equal(ordinary.duration, 7);
  assert.equal(mixed.hasBas, true);
  assert.equal(mixed.duration, 12);
  assert.equal(mixed.time, ordinary.time);
  assert.equal(canvas.renderPng.mock.callCount(), 0);
});

test('compilation keys preserve nested fields and array order while ignoring object key order', async t => {
  const h = setup(t);
  const reads = t.mock.method(fs.promises, 'readFile');
  for (const nested of [{ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }, { a: 1, b: [2, 1] }, { a: 2, b: [2, 1] }]) {
    await h.preview({ ...h.request, style: { ...style, nested } });
  }
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === h.xml).length, 3);
});

test('skips BAS in both preview and MP4 render when blockedTypes includes special', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, {
    xmlText: '<i>' + basEntry(1, 'caption', 2) + '</i>',
    createBasRenderer: canvas.createBasRenderer
  });
  const blockedRequest = { ...h.request, style: { ...style, blockedTypes: ['special'] } };
  const frame = await h.preview({ ...blockedRequest, time: 2 });
  assert.equal(frame.hasBas, false);
  assert.equal(canvas.renderPng.mock.callCount(), 0);
  await h.renderVideo({ ...blockedRequest, format: 'mp4' });
  assert.equal(canvas.renderRgba.mock.callCount(), 0);
  assert.equal(canvas.createBasRenderer.mock.callCount(), 0);
  const [, previewCall, mp4Call] = h.calls;
  assert.equal(previewCall.args[previewCall.args.indexOf('-vf') + 1], 'setpts=PTS+2.000000/TB,ass=danmaku.ass');
  assert.equal(mp4Call.args[mp4Call.args.indexOf('-vf') + 1], 'ass=danmaku.ass');
  assert.ok([previewCall, mp4Call].every(call => !call.args.includes('-filter_complex')));
});

test('seeks pure BAS XML paired with a video to the first BAS interval midpoint', async t => {
  const canvas = fakeCanvas(t);
  const h = setup(t, {
    xmlText: '<i>' + basEntry(1, 'caption', 2) + '</i>',
    createBasRenderer: canvas.createBasRenderer
  });
  const active = await h.preview(h.request);
  assert.deepEqual([active.hasBas, active.time, active.duration], [true, 2, 10]);
  assert.equal(canvas.renderPng.mock.callCount(), 1);
  const [list, width, height, signal] = canvas.renderPng.mock.calls[0].arguments;
  assert.deepEqual([list[0].content, width, height, signal.aborted], ['caption', 1280, 720, false]);
  const frame = h.calls[1];
  assert.deepEqual(frame.args.slice(2, 6), ['-ss', '2.000000', '-i', h.video]);
  assert.match(frame.args[frame.args.indexOf('-filter_complex') + 1], /\[0:V:0\]setpts=PTS\+2\.000000\/TB,ass=danmaku\.ass\[v\];\[v\]\[1:v\]overlay=0:0:alpha=straight\[out\]/);
});
