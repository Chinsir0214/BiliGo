const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createDanmakuService } = require('../src/services/danmaku-service');
const { createTaskWorkspace } = require('../src/download/file-workspace');
const { xmlToAss } = require('../src/danmaku/xml-to-ass');

const sourceXml = '<i><d p="1,1,25,16777215,0,0,abc,1">测试弹幕</d></i>';
const style = { displayArea: 0.25, fontSize: 54, opacity: 0.6, scrollDuration: 6 };
const metadata = [
  '    title           : Stream #0:9: Video: h264, 64x64',
  '  Duration: 00:00:10.00, start: 0.000',
  '  Stream #0:0[0x1](und): Video: h264, yuv420p, 1280x720 [SAR 1:1], 25 fps',
  '    title           : Duration: 00:00:01.00', ''
].join('\n');

function setup(t, { ext = 'mp4', probe = metadata, render } = {}) {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biligo-danmaku-test-'));
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const xml = path.join(outputDir, '弹幕.xml');
  const video = path.join(outputDir, `片 段 [1]'.${ext}`);
  fs.writeFileSync(xml, sourceXml);
  fs.writeFileSync(video, 'original video');
  const request = { xml, video, outputDir, style };
  const calls = [];
  const progress = [];
  function spawnProcess(command, args, options) {
    assert.equal(command, 'our-ffmpeg');
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    const call = { args, ...options, child };
    calls.push(call);
    setImmediate(() => {
      if (args.at(-1) === video) {
        child.stderr.end(probe);
        child.emit('close', 1);
        return;
      }
      call.ass = fs.readFileSync(path.join(options.cwd, 'danmaku.ass'), 'utf8');
      fs.writeFileSync(path.resolve(options.cwd, args.at(-1)), 'encoded copy');
      if (render) return render(call);
      child.stderr.end('frame=4 time=00:00:04.00\rframe=5 time=00:00:05.00\r');
      child.emit('close', 0);
    });
    return child;
  }
  const makeWorkspace = t.mock.fn(createTaskWorkspace);
  const stopProcess = t.mock.fn(child => { child.stderr.end(); child.emit('close', null); });
  const service = createDanmakuService({
    resolveTool: name => { assert.equal(name, 'ffmpeg'); return 'our-ffmpeg'; },
    send: (channel, payload) => { assert.equal(channel, 'danmaku:progress'); progress.push(payload); },
    makeWorkspace, spawnProcess, stopProcess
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
      assert.deepEqual(args, ['-i', h.video, '-map', '0:V:0', '-map', '0:a?', '-vf', 'ass=danmaku.ass', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', ...codec]);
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

test('reports an unreadable video instead of publishing a subtitle with the wrong resolution', async t => {
  const h = setup(t, { probe: 'Invalid data found when processing input\n' });
  await assert.rejects(h.exportAss(h.request), /Invalid data/);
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
