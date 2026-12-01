const assert = require('node:assert/strict');
const test = require('node:test');
const { compileDanmaku, xmlToAss } = require('../src/danmaku/xml-to-ass');

const entry = (time, mode, text, size = 25) => `<d p="${time},${mode},${size},1193046,0,0,u,id">${text}</d>`;
const events = ass => ass.split('\n').filter(line => line.startsWith('Dialogue:'));

test('writes scrolling, bottom and top ASS events in BGR and skips other modes', () => {
  const xml = '<i>' + [1, 2, 3, 4, 5, 6, 7, 8, 9].map(mode => entry(61.23, mode, `类型${mode}`)).join('') + '</i>';
  const ass = xmlToAss(xml);
  assert.match(ass, /PlayResX: 1920\nPlayResY: 1080/);
  assert.match(ass, /Style: Default,Microsoft YaHei,/);
  const lines = events(ass);
  assert.equal(lines.length, 5);
  for (const line of lines.slice(0, 3)) {
    assert.match(line, /0:01:01\.23,0:01:10\.23/);
    assert.match(line, /\\an7\\move\(1920,(\d+),-\d+,\1\)/);
  }
  assert.match(lines[3], /\\an2\\pos\(960,1077\)/);
  assert.match(lines[4], /\\an8\\pos\(960,3\)/);
  assert.ok(lines.every(line => line.includes('\\c&H563412&\\fs40')));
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
  assert.match(lines[0], /\\move\(1920,3,-40,3\)/);
  assert.match(lines[1], /\\move\(1920,53,-40,53\)/);
  assert.match(lines[2], /\\move\(1920,3,-40,3\)/);
});

test('reuses an expired scrolling lane even when the frame is narrower than the gap', () => {
  const xml = entry(0, 1, 'A') + entry(9, 1, 'B');
  const lines = events(xmlToAss(xml, { width: 12 }));
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => line.includes('\\move(12,3,-20,3)')));
});

test('puts a faster follower in the next lane even after the previous tail entered', () => {
  const xml = entry(0, 1, 'A') + entry(1, 1, '长'.repeat(48));
  const lines = events(xmlToAss(xml));
  assert.match(lines[0], /\\move\(1920,3,-20,3\)/);
  assert.match(lines[1], /\\move\(1920,53,-1920,53\)/);
});

test('limits occupied rows to the display area, placing bottom rows upwards', () => {
  const xml = [1, 5, 4].map(mode => Array.from({ length: 7 }, (_, i) => entry(0, mode, i)).join('')).join('');
  const lines = events(xmlToAss(xml, { displayArea: 0.25 }));
  assert.equal(lines.length, 15);
  assert.match(lines[4], /\\move\(1920,203,/);
  assert.match(lines[9], /\\pos\(960,203\)/);
  assert.match(lines[14], /\\pos\(960,877\)/);
  assert.equal(events(xmlToAss(xml, { displayArea: 0.5 })).length, 21);
});

test('scales relative fonts to the resolution and reserves extra rows only for tall comments', () => {
  const xml = entry(0, 1, 'A B\n中', 50) + entry(0, 1, '中') + entry(0, 1, '文');
  const lines = events(xmlToAss(xml, { height: 540, fontSize: 48 }));
  assert.match(lines[0], /\\move\(1920,3,-72,3\).*\\fs48\}/);
  assert.match(lines[1], /\\move\(1920,123,-24,123\).*\\fs24\}/);
  assert.match(lines[2], /\\move\(1920,153,-24,153\)/);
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
