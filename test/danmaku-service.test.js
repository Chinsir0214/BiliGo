const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createDanmakuService } = require('../src/services/danmaku-service');
const { createTaskWorkspace } = require('../src/download/file-workspace');

const sourceXml = '<i><d p="1,1,25,16777215,0,0,abc,1">测试弹幕</d></i>';
const metadata = [
  '    title           : Stream #0:9: Video: h264, 64x64',
  '  Duration: 00:00:10.00, start: 0.000',
  '  Stream #0:0[0x1](und): Video: h264, yuv420p, 1280x720 [SAR 1:1]',
  '    title           : Duration: 00:00:01.00', ''
].join('\n');

function setup(t, { ext = 'mp4', probe = metadata, render } = {}) {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biligo-danmaku-test-'));
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const xml = path.join(outputDir, '弹幕.xml');
  const video = path.join(outputDir, `片 段 [1]'.${ext}`);
  fs.writeFileSync(xml, sourceXml);
  fs.writeFileSync(video, 'original video');
  const record = { id: 'record', files: [xml, video], outputDir };
  const calls = [];
  const progress = [];
  function spawnProcess(command, args, options) {
    assert.equal(command, 'our-ffmpeg');
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    const call = { args, ...options, child };
    calls.push(call);
    setImmediate(() => {
      if (calls[0] === call) {
        child.stderr.end(probe);
        child.emit('close', 1);
        return;
      }
      call.ass = fs.readFileSync(path.join(options.cwd, 'danmaku.ass'), 'utf8');
      fs.writeFileSync(args.at(-1), 'encoded copy');
      if (render) return render(call);
      child.stderr.end('frame=4 time=00:00:04.00\rframe=5 time=00:00:05.00\r');
      child.emit('close', 0);
    });
    return child;
  }
  const makeWorkspace = t.mock.fn(createTaskWorkspace);
  const stopProcess = t.mock.fn(child => { child.stderr.end(); child.emit('close', null); });
  const service = createDanmakuService({
    readHistory: () => [record], resolveTool: name => { assert.equal(name, 'ffmpeg'); return 'our-ffmpeg'; },
    send: (channel, payload) => { assert.equal(channel, 'danmaku:progress'); progress.push(payload); },
    makeWorkspace, spawnProcess, stopProcess
  });
  return { ...service, outputDir, xml, video, record, calls, makeWorkspace, stopProcess, progress };
}

test('exports an XML-only record as ASS and preserves pre-existing output', async t => {
  const h = setup(t);
  h.record.files = [h.xml];
  const old = path.join(h.outputDir, '弹幕.ass');
  fs.writeFileSync(old, 'keep');
  const { outputPath } = await h.exportAss('record');
  assert.equal(outputPath, path.join(h.outputDir, '弹幕 (2).ass'));
  assert.match(fs.readFileSync(outputPath, 'utf8'), /测试弹幕/);
  assert.equal(fs.readFileSync(old, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(h.xml, 'utf8'), sourceXml);
  assert.equal(h.calls.length, 0);
  assert.equal(h.makeWorkspace.mock.callCount(), 1);
});

for (const [format, ext] of [['mp4', 'mp4'], ['mp4', 'mov'], ['mp4', 'webm'], ['mkv', 'mkv']]) {
  test(`renders ${ext} into a separate ${format} with the requested streams and codecs`, async t => {
    const h = setup(t, { ext });
    const { outputPath } = await h.renderVideo({ recordId: 'record', format });
    assert.equal(outputPath, path.join(h.outputDir, `${path.parse(h.video).name} [弹幕].${format}`));
    assert.equal(fs.readFileSync(h.video, 'utf8'), 'original video');
    assert.equal(fs.readFileSync(h.xml, 'utf8'), sourceXml);
    assert.equal(fs.readFileSync(outputPath, 'utf8'), 'encoded copy');
    const [inspection, encoding] = h.calls;
    assert.deepEqual(inspection.args.slice(-2), ['-i', h.video]);
    assert.match(encoding.ass, /PlayResX:\s*1280/);
    assert.match(encoding.ass, /PlayResY:\s*720/);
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
    assert.deepEqual(h.progress, [0, 40, 100].map(percent => ({ recordId: 'record', percent })));
  });
}

test('falls back to standard ASS dimensions and indeterminate progress if metadata is unavailable', async t => {
  const h = setup(t, { probe: 'Duration: 00:00:00.00\n' });
  await h.renderVideo({ recordId: 'record', format: 'mp4' });
  assert.match(h.calls[1].ass, /PlayResX:\s*1920/);
  assert.match(h.calls[1].ass, /PlayResY:\s*1080/);
  assert.match(h.calls[1].ass, /Dialogue: 0,0:00:01\.00,0:00:09\.00,/);
  assert.ok(h.progress.length);
  assert.ok(h.progress.every(event => event.percent === null));
});

test('clips late events to the probed duration even when no video dimensions were parsed', async t => {
  const h = setup(t, { probe: 'Duration: 00:00:03.00\n' });
  await h.renderVideo({ recordId: 'record', format: 'mkv' });
  assert.match(h.calls[1].ass, /PlayResX:\s*1920/);
  assert.match(h.calls[1].ass, /Dialogue: 0,0:00:01\.00,0:00:03\.00,/);
});

test('rejects overlapping renders and waits for staged files and the temporary ASS to be removed on cancel', async t => {
  const started = Promise.withResolvers();
  const h = setup(t, { render: call => started.resolve(call) });
  const work = h.renderVideo({ recordId: 'record', format: 'mp4' });
  const rejected = assert.rejects(work, /取消/);
  const call = await started.promise;
  await assert.rejects(h.renderVideo({ recordId: 'record', format: 'mkv' }), /正在导出/);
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
  await assert.rejects(h.renderVideo({ recordId: 'record', format: 'mp4' }), /codec unavailable/);
  assert.equal(fs.existsSync(h.calls[1].cwd), false);
  assert.equal(fs.existsSync(path.dirname(h.calls[1].args.at(-1))), false);
  assert.equal(fs.readFileSync(h.video, 'utf8'), 'original video');
});

test('missing history, XML and video are reported before spawning or creating a workspace', async t => {
  const h = setup(t);
  await assert.rejects(h.exportAss('unknown'), /未找到任务记录/);
  fs.unlinkSync(h.video);
  await assert.rejects(h.renderVideo({ recordId: 'record', format: 'mp4' }), /视频文件/);
  fs.unlinkSync(h.xml);
  await assert.rejects(h.exportAss('record'), /XML文件/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.makeWorkspace.mock.callCount(), 0);
});
