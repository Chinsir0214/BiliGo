const assert = require('node:assert/strict');
const test = require('node:test');
const { xmlToAss } = require('../src/danmaku/xml-to-ass');

const entry = (time, mode, text) => `<d p="${time},${mode},25,1193046,0,0,u,id">${text}</d>`;
const events = ass => ass.split('\n').filter(line => line.startsWith('Dialogue:'));

test('writes scrolling, bottom and top ASS events in BGR and skips other modes', () => {
  const xml = '<i>' + [1, 2, 3, 4, 5, 6, 7, 8, 9].map(mode => entry(61.23, mode, `类型${mode}`)).join('') + '</i>';
  const ass = xmlToAss(xml);
  assert.match(ass, /PlayResX: 1920\nPlayResY: 1080/);
  assert.match(ass, /Style: Default,Microsoft YaHei,/);
  const lines = events(ass);
  assert.equal(lines.length, 5);
  for (const line of lines.slice(0, 3)) {
    assert.match(line, /0:01:01\.23,0:01:09\.23/);
    assert.match(line, /\\an7\\move\(1920,(\d+),-\d+,\1\)/);
  }
  assert.match(lines[3], /\\an2\\pos\(960,1077\)/);
  assert.match(lines[4], /\\an8\\pos\(960,3\)/);
  assert.ok(lines.every(line => line.includes('\\c&H563412&\\fs25')));
});

test('keeps literal ASS markup, newlines, named and numeric XML entities distinct', () => {
  const text = '&amp;&lt;&gt;&quot;&apos;&#x1F642;&#20013;&amp;lt; {\\b1} \\N\r\n' +
    '下一行&#10;末行<![CDATA[&{原文}]]>';
  const xml = `<i><!--${entry(0, 1, '注释')}--><d key="other p='1,7'" p='0,5,25,255'>${text}</d></i>`;
  const lines = events(xmlToAss(xml));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith(`&<>"'🙂中&lt; \\{\\\u2060b1\\} \\\u2060N\\N下一行\\N末行&\\{原文\\}`));
});

test('reserves independent rows in time order and reuses them when free', () => {
  const xml = '<i>' + [entry(8, 1, 'later'), entry(0, 1, 'first'), entry(0, 2, 'second'),
    entry(0, 3, 'full'), entry(0, 5, 'top')].join('') + '</i>';
  const ass = xmlToAss(xml, { width: 320, height: 64 });
  assert.match(ass, /PlayResX: 320\nPlayResY: 64/);
  const lines = events(ass);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /\\move\(320,3,[^)]*\).*first$/);
  assert.match(lines[1], /\\move\(320,34,[^)]*\).*second$/);
  assert.match(lines[2], /\\pos\(160,3\).*top$/);
  assert.match(lines[3], /\\move\(320,3,[^)]*\).*later$/);
});

test('clips subtitles to the video end while keeping a rolling comment at its original speed', () => {
  const xml = '<i>' + [entry(0, 1, '滚动'), entry(2, 5, '顶部'), entry(3, 4, '片尾')].join('') + '</i>';
  const lines = events(xmlToAss(xml, { duration: 3 }));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /0:00:00\.00,0:00:03\.00,.*\\move\([^)]+,0,8000\)/);
  assert.match(lines[1], /0:00:02\.00,0:00:03\.00,/);
});
