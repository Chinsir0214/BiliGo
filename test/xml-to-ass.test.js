const assert = require('node:assert/strict');
const test = require('node:test');
const { compileDanmaku, xmlToAss } = require('../src/danmaku/xml-to-ass');

const entry = (time, mode, text, size = 25) => `<d p="${time},${mode},${size},1193046,0,0,u,id">${text}</d>`;
const events = ass => ass.split('\n').filter(line => line.startsWith('Dialogue:'));
const crowdedXml = [1, 5, 4].flatMap(mode => Array.from({ length: 40 }, (_, i) => entry(0, mode, i))).join('');

function trackEvents(ass) {
  const lines = events(ass);
  return ['\\an7\\move', '\\an8\\pos', '\\an2\\pos'].map(tag => lines.filter(line => line.includes(tag)));
}

const rowPosition = line => Number(line.match(/\\(?:pos|move)\(\d+,(\d+)[,)]/)[1]);

test('writes scrolling, bottom and top ASS events in BGR and skips other modes', () => {
  const xml = '<i>' + [1, 2, 3, 4, 5, 6, 7, 8, 9].map(mode => entry(61.23, mode, `类型${mode}`)).join('') + '</i>';
  const ass = xmlToAss(xml);
  assert.match(ass, /PlayResX: 1920\nPlayResY: 1080/);
  assert.match(ass, /Style: Default,Microsoft YaHei,36,/);
  const lines = events(ass);
  assert.equal(lines.length, 5);
  for (const line of lines.slice(0, 3)) {
    assert.match(line, /0:01:01\.23,0:01:10\.23/);
    assert.match(line, /\\an7\\move\(1920,(\d+),-\d+,\1\)/);
  }
  assert.match(lines[3], /\\an2\\pos\(960,1077\)/);
  assert.match(lines[4], /\\an8\\pos\(960,3\)/);
  assert.ok(lines.every(line => line.includes('\\c&H563412&\\fs36')));
});

test('keeps literal ASS markup, newlines, named and numeric XML entities distinct', () => {
  const text = '&amp;&lt;&gt;&quot;&apos;&#x1F642;&#20013;&amp;lt; {\\b1} \\N\r\n' +
    '下一行&#10;末行<![CDATA[&{原文}]]>';
  const xml = `<i><!--${entry(0, 1, '注释')}--><d key="other p='1,7'" p='0,5,25,255'>${text}</d></i>`;
  const lines = events(xmlToAss(xml));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith(`&<>"'🙂中&lt; \\{\\\u2060b1\\} \\\u2060N\\N下一行\\N末行&\\{原文\\}`));
});

test('uses the first safe scrolling row while previous comments are still on screen', () => {
  const xml = [entry(1, 1, '三'), entry(0, 1, '一'), entry(0.1, 2, '二')].join('');
  const lines = events(xmlToAss(xml));
  assert.match(lines[0], /\\move\(1920,0,-36,0\)/);
  assert.match(lines[1], /\\move\(1920,36,-36,36\)/);
  assert.match(lines[2], /\\move\(1920,0,-36,0\)/);
});

test('reuses an expired scrolling lane even when the frame is narrower than the gap', () => {
  const xml = entry(0, 1, 'A') + entry(9, 1, 'B');
  const lines = events(xmlToAss(xml, { width: 12 }));
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => line.includes('\\move(12,0,-18,0)')));
});

test('puts a faster follower in the next lane even after the previous tail entered', () => {
  const xml = entry(0, 1, 'A') + entry(1, 1, '长'.repeat(48));
  const lines = events(xmlToAss(xml));
  assert.match(lines[0], /\\move\(1920,0,-18,0\)/);
  assert.match(lines[1], /\\move\(1920,36,-1728,36\)/);
});

test('gives the independent scrolling and fixed tracks their respective display areas', () => {
  assert.deepEqual(trackEvents(xmlToAss(crowdedXml)).map(rows => rows.length), [30, 15, 15]);
  assert.deepEqual(trackEvents(xmlToAss(crowdedXml, { displayArea: 0.25 })).map(rows => rows.length), [15, 7, 7]);
  assert.deepEqual(trackEvents(xmlToAss(crowdedXml, { displayArea: 0.75 })).map(rows => rows.length), [30, 22, 22]);
});

test('scales row coordinates without drift and keeps the last row in view', () => {
  for (const [height, secondScroll, lastFixed, lastScroll] of [
    [480, 16, 227, 464],
    [540, 18, 255, 522],
    [720, 24, 339, 696],
    [1080, 36, 507, 1044],
    [1440, 48, 675, 1392],
    [2160, 72, 1011, 2088]
  ]) {
    const [scrolling, top, bottom] = trackEvents(xmlToAss(crowdedXml, { height }));
    const fixedMargin = 3;
    assert.deepEqual([scrolling.length, top.length, bottom.length], [30, 15, 15], `${height}p row counts`);
    assert.deepEqual([scrolling[0], scrolling[1], scrolling.at(-1)].map(rowPosition), [0, secondScroll, lastScroll], `${height}p scrolling`);
    assert.deepEqual([top[0], top.at(-1)].map(rowPosition), [fixedMargin, lastFixed], `${height}p top`);
    assert.deepEqual([bottom[0], bottom.at(-1)].map(rowPosition), [height - fixedMargin, height - lastFixed], `${height}p bottom`);

    const fullTracks = trackEvents(xmlToAss(crowdedXml, { height, displayArea: 1 }));
    assert.deepEqual(fullTracks.map(rows => rows.length), [30, 30, 30], `${height}p full-height row counts`);
    assert.deepEqual(fullTracks.map(rows => rowPosition(rows.at(-1))), [lastScroll, lastScroll, height - lastScroll],
      `${height}p last full-height rows fit within the frame`);
  }

  const [scrolling, top] = trackEvents(xmlToAss(crowdedXml, { height: 720, fontSize: 37 }));
  assert.deepEqual([scrolling.length, rowPosition(scrolling.at(-1))], [29, 693]);
  assert.deepEqual([top.length, rowPosition(top.at(-1))], [14, 324]);
});

test('scales relative fonts to the resolution and reserves extra rows only for tall comments', () => {
  const xml = entry(0, 1, 'A B\n中', 50) + entry(0, 1, '中') + entry(0, 1, '文');
  const lines = events(xmlToAss(xml, { height: 540, fontSize: 48 }));
  assert.match(lines[0], /\\move\(1920,3,-72,3\).*\\fs48\}/);
  assert.match(lines[1], /\\move\(1920,99,-24,99\).*\\fs24\}/);
  assert.match(lines[2], /\\move\(1920,123,-24,123\)/);
  const lowResolution = events(xmlToAss(xml, { height: 480, fontSize: 48 }));
  assert.match(lowResolution[0], /\\move\(1920,3,-65,3\).*\\fs43\}/);
  assert.match(lowResolution[1], /\\move\(1920,88,-21,88\).*\\fs21\}/);
  assert.match(lowResolution[2], /\\move\(1920,110,-21,110\)/);
});

test('applies ASS inverse alpha to the primary text and outline', () => {
  for (const [opacity, alpha] of [[0.1, 'E6'], [0.8, '33'], [1, '00']]) {
    const ass = xmlToAss(entry(0, 1, '测试'), { opacity });
    assert.ok(ass.includes(`&H${alpha}FFFFFF,&H${alpha}0000FF,&H${alpha}172024`));
  }
});

test('chooses a frame inside the densest visible overlap and reports its timeline', () => {
  const xml = entry(1, 5, '早') + entry(20, 1, '甲') + entry(21, 1, '乙') + entry(22, 5, '丙');
  const compiled = compileDanmaku(xml);
  assert.ok(compiled.previewTime > 22 && compiled.previewTime < 26);
  assert.equal(compiled.duration, 30);
  const cropped = compileDanmaku(xml, { duration: 10 });
  assert.equal(cropped.duration, 10);
  assert.ok(cropped.previewTime > 1 && cropped.previewTime < 5);
});

test('clips subtitles to the video end while keeping a rolling comment at its original speed', () => {
  const xml = '<i>' + [entry(0, 1, '滚动'), entry(2, 5, '顶部'), entry(3, 4, '片尾')].join('') + '</i>';
  const lines = events(xmlToAss(xml, { duration: 3, scrollDuration: 6 }));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /0:00:00\.00,0:00:03\.00,.*\\move\([^)]+,0,6000\)/);
  assert.match(lines[1], /0:00:02\.00,0:00:03\.00,/);
});
