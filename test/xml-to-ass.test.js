const assert = require('node:assert/strict');
const test = require('node:test');
const { compileDanmaku, xmlToAss, readDanmakuComments } = require('../src/danmaku/xml-to-ass');

const entry = (time, mode, text, size = 25) => `<d p="${time},${mode},${size},1193046,0,0,u,id">${text}</d>`;
const events = ass => ass.split('\n').filter(line => line.startsWith('Dialogue:'));
const advanced = (time, payload, size) => entry(time, 7, JSON.stringify(payload), size);
const stage = { width: 672, height: 438, opacity: 1 };
const crowdedXml = [1, 5, 4].flatMap(mode => Array.from({ length: 40 }, (_, i) => entry(0, mode, i))).join('');

function trackEvents(ass) {
  const lines = events(ass);
  return ['\\an7\\move', '\\an8\\pos', '\\an2\\pos'].map(tag => lines.filter(line => line.includes(tag)));
}

const rowPosition = line => Number(line.match(/\\(?:pos|move)\(\d+,(\d+)[,)]/)[1]);

test('writes modes 1–6 on layer zero in BGR and skips invalid or unsupported events', () => {
  const xml = '<i>' + [1, 2, 3, 4, 5, 6, 7, 8, 9].map(mode => entry(61.23, mode, `类型${mode}`)).join('') + '</i>';
  const ass = xmlToAss(xml);
  assert.match(ass, /PlayResX: 1920\nPlayResY: 1080/);
  assert.match(ass, /Style: Default,Microsoft YaHei,36,/);
  const lines = events(ass);
  assert.equal(lines.length, 6);
  assert.ok(lines.every(line => line.startsWith('Dialogue: 0,')));
  for (const line of lines.slice(0, 3)) {
    assert.match(line, /0:01:01\.23,0:01:10\.23/);
    assert.match(line, /\\an7\\move\(1920,(\d+),-\d+,\1\)/);
  }
  assert.match(lines[3], /\\an2\\pos\(960,1077\)/);
  assert.match(lines[4], /\\an8\\pos\(960,3\)/);
  assert.match(lines[5], /\\an7\\move\(-101,0,1920,0\)/);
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
  assert.match(lines[0], /\\move\(1920,0,-42,0\)/);
  assert.match(lines[1], /\\move\(1920,41,-42,41\)/);
  assert.match(lines[2], /\\move\(1920,0,-42,0\)/);
});

test('reuses an expired scrolling lane even when the frame is narrower than the gap', () => {
  const xml = entry(0, 1, 'A') + entry(9, 1, 'B');
  const lines = events(xmlToAss(xml, { width: 12 }));
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => line.includes('\\move(12,0,-3,0)')));
});

test('puts a faster follower in the next lane even after the previous tail entered', () => {
  const xml = entry(0, 1, 'A') + entry(1, 1, '长'.repeat(48));
  const lines = events(xmlToAss(xml));
  assert.match(lines[0], /\\move\(1920,0,-33,0\)/);
  assert.match(lines[1], /\\move\(1920,41,-1819,41\)/);
});

test('honors display area and shares occupied space between fixed tracks', () => {
  for (const [displayArea, counts] of [[0.25, [6, 6, 6]], [0.5, [13, 13, 13]], [0.75, [19, 19, 7]], [1, [26, 26, 0]]]) {
    assert.deepEqual(trackEvents(xmlToAss(crowdedXml, { displayArea })).map(rows => rows.length), counts);
  }
});

test('fits whole line boxes within each half of the viewport', () => {
  for (const height of [480, 540, 720, 1080, 1440, 2160]) {
    const row = Math.round(Math.round(height / 30) * 1.15);
    const [scrolling, top, bottom] = trackEvents(xmlToAss(crowdedXml, { height, width: Math.round(height * 16 / 9) }));
    assert.equal(scrolling.length, Math.floor(height / 2 / row));
    assert.equal(top.length, Math.floor((height / 2 - 3) / row));
    assert.equal(bottom.length, top.length);
    for (const [index, line] of scrolling.entries()) assert.equal(rowPosition(line), index * row);
    for (const [index, line] of top.entries()) {
      assert.equal(rowPosition(line), index * row + 3);
      assert.equal(rowPosition(bottom[index]), height - index * row - 3);
    }
  }
});

test('scales relative fonts to the resolution and reserves extra rows only for tall comments', () => {
  const xml = entry(0, 1, 'A B\n中', 50) + entry(0, 1, '中') + entry(0, 1, '文');
  const lines = events(xmlToAss(xml, { height: 540, fontSize: 48 }));
  assert.match(lines[0], /\\move\(1920,0,-96,0\).*\\fs48\}/);
  assert.match(lines[1], /\\move\(1920,110,-28,110\).*\\fs24\}/);
  assert.match(lines[2], /\\move\(1920,138,-28,138\)/);
  const lowResolution = events(xmlToAss(xml, { height: 480, fontSize: 48 }));
  assert.match(lowResolution[0], /\\move\(1920,0,-86,0\).*\\fs43\}/);
  assert.match(lowResolution[1], /\\move\(1920,98,-25,98\).*\\fs21\}/);
  assert.match(lowResolution[2], /\\move\(1920,122,-25,122\)/);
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

test('reverse scrolling mirrors normal collisions, tall rows and end clipping on its own tracks', () => {
  const comments = [[0, 'A', 25], [0.1, '中\n文', 50], [1, '长'.repeat(48), 25], [2, 'B', 25]];
  const scrolling = comments.map(([time, text, size]) => entry(time, 1, text, size)).join('');
  const reverse = comments.map(([time, text, size]) => entry(time, 6, text, size)).join('');
  const options = { duration: 3 };
  const expected = events(xmlToAss(scrolling, options));
  const actual = events(xmlToAss(reverse + scrolling, options));
  const forwards = actual.filter(line => line.includes('\\move(1920,'));
  const backwards = actual.filter(line => line.includes('\\move(-'));
  assert.deepEqual(forwards, expected);
  assert.deepEqual(backwards, expected.map(line =>
    line.replace(/\\move\(1920,(\d+),(-\d+),\1,0,9000\)/, '\\move($2,$1,1920,$1,0,9000)')));
});

test('maps relative advanced coordinates to the viewport and keeps classic stage pixels centered', () => {
  const xml = advanced(0, [0, 1, 1, 2, 'edges', 0, 0, 1, 0], 30)
    + advanced(0, ['-0.5', '1.5', 1, 2, 'overscan'])
    + advanced(0, [1, 1, 1, 2, 'absolute', 0, 0, 200, 150]);
  const lines = events(xmlToAss(xml, { width: 1344, height: 1000, displayArea: 0, fontSize: 100 }));
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => line.startsWith('Dialogue: 1,') && line.includes('\\an7') && line.includes('\\c&H563412&')));
  assert.match(lines[0], /\\move\(0,1000,1344,0,0,500\)/);
  assert.match(lines[0], /\\fs60\b/);
  assert.match(lines[1], /\\pos\(-672,1500\)/);
  assert.match(lines[2], /\\move\(2,64,400,362,0,500\)/);
  const [wide] = events(xmlToAss(advanced(0, [0, 0, 1, 2, 'big'], 500), { width: 1344, height: 438 }));
  assert.match(wide, /\\pos\(0,0\)/);
  assert.match(wide, /\\fs500\b/);
});

test('reads dirty advanced JSON without changing strings containing brackets, commas or escaped quotes', () => {
  const text = '[0,0,1,2,"a,] \\"b\\" {\\\\b1}&#10;c/n下一行\r\nend&#9;ok",]';
  const trailingSlash = '[0,0,1,2,"a\\\\",]';
  const xml = entry(0, 7, text) + entry(0, 7, trailingSlash) + ['broken', '{ }', '[0,0,1,2]', '["bad",0,1,2,"x"]',
    '[0,"Infinity",1,2,"x"]', '[0,0,1,"NaN","x"]', '[0,0,1,0,"x"]', '[0,0,1,2,""]',
    '[0,0,1,0.001,"too short"]'].map(raw => entry(0, 7, raw)).join('');
  const lines = events(xmlToAss(xml));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith('a,] "b" \\{\\\u2060b1\\}\\Nc\\N下一行\\Nend\tok'));
  assert.ok(lines[1].endsWith('}a\\\u2060'));
});

test('retains the original motion and fade timing on a clipped long-lived advanced comment', () => {
  const xml = advanced(1, [10, 20, '0.25-1.5', '14', 'fade', 0, 0, 50, 60, '3000', '1000', 'false', 'A{B}\\C\nD']);
  const [line] = events(xmlToAss(xml, { ...stage, opacity: 0.8, duration: 3 }));
  assert.match(line, /0:00:01\.00,0:00:03\.00/);
  assert.match(line, /\\move\(10,20,50,60,1000,4000\)/);
  assert.match(line, /\\alpha&HBF&/);
  assert.match(line, /\\t\(0,14000,\\alpha&H00&\)/);
  assert.match(line, /\\bord0\\shad0/);
  assert.match(line, /\\fnABCD(?=\\|\})/);
  const [plain] = events(xmlToAss(advanced(0, [0, 0, null, 2, 'plain', 0, 0, 'bad', '', '', '', 'true', 'Microsoft YaHei']), stage));
  assert.match(plain, /\\pos\(0,0\)/);
  assert.match(plain, /\\alpha&H00&/);
  assert.match(plain, /\\3c&H000000&\\bord1\\shad0\.5/);
  assert.match(plain, /\\fnMicrosoft YaHei/);
  assert.match(plain, /\\b0/);
  assert.doesNotMatch(plain, /\\t\(/);
});

test('converts wrapped single-axis and combined Flash rotations about the moving anchor', () => {
  const xml = advanced(0, [0, 0, 1, 2, 'z', '405'])
    + advanced(0, [0, 0, 1, 2, 'y', 0, '-45'])
    + advanced(0, [0, 0, 1, 2, 'both', 30, 45, 1, 1]);
  const [z, y, both] = events(xmlToAss(xml, stage));
  assert.match(z, /\\frz-45\b/);
  assert.doesNotMatch(z, /\\fr[xy]/);
  assert.match(y, /\\fry-45\b/);
  assert.doesNotMatch(y, /\\fr[xz]/);
  assert.match(both, /\\frx-20\.7\b/);
  assert.match(both, /\\fry40\.89\b/);
  assert.match(both, /\\frz-22\.21\b/);
  assert.doesNotMatch(both, /\\org/);
});

const moveCoords = line => line.match(/\\move\(([^)]*)\)/)[1].split(',').slice(0, 4).map(Number);

test('keeps the authored straight-line speed when motion outlasts the comment', () => {
  const xml = advanced(1, [10, 20, 1, 1, 'overrun', 0, 0, 210, 120, 2000, 300]);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /0:00:01\.00,0:00:02\.00,.*\\move\(10,20,210,120,300,2300\)/);
});

test('clips oversized move times to their visible endpoint', () => {
  const xml = advanced(0, [10, 20, 1, 1, 'stationary', 0, 0, 30, 40, 1e21, 100])
    + advanced(0, [10, 20, 1, 1, 'visible', 0, 0, 3000000010, 20, 3000000000, 100])
    + advanced(0, [10, 20, 1, 1e13, 'unsafe milliseconds']);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /\\pos\(10,20\)/);
  assert.match(lines[1], /\\move\(10,20,910,20,100,1000\)/);
  assert.doesNotMatch(lines.join('\n'), /[0-9]e[+-]/i);
});

test('jumps between two stationary intervals after a delayed zero-duration move', () => {
  const xml = advanced(0, [10, 20, 1, 1, 'jump', 0, 0, 110, 120, 0, 300]);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /0:00:00\.00,0:00:00\.30,.*\\pos\(10,20\)/);
  assert.match(lines[1], /0:00:00\.30,0:00:01\.00,.*\\pos\(110,120\)/);
  assert.doesNotMatch(lines.join('\n'), /\\move\(/);
});

test('uses only SVG vertices to scale a relative path with stale absolute endpoints', () => {
  const xml = advanced(0, [200, 300, 1, 1, 'relative path', 0, 0, 400, 500, 1000, 0, 1, '', 1, 'M0.25,0.5 L0.75,1']);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 1);
  assert.deepEqual(moveCoords(lines[0]), [168, 219, 504, 438]);
});

test('emits a stationary position for zero-length paths and endpoints on the same pixel', () => {
  const xml = advanced(0, [0, 0, 1, 1, 'zero length', 0, 0, 100, 200, 500, 300, 1, '', 1, 'M10,20 L10,20'])
    + advanced(0, [10.1, 20.1, 1, 1, 'same pixel', 0, 0, 10.4, 20.4, 500, 300]);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.match(line, /0:00:00\.00,0:00:01\.00,.*\\pos\(10,20\)/);
    assert.doesNotMatch(line, /\\move\(/);
  }
});

test('subdivides quadratic ease-out by distance with a 40ms minimum step', () => {
  const xml = advanced(0, [0, 0, 1, 0.16, 'ease', 0, 0, 600, 0, '160', 0, 1, '', '0']);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 4);
  const moves = lines.map(moveCoords);
  assert.deepEqual(moves.map(move => move[0]), [0, moves[0][2], moves[1][2], moves[2][2]]);
  for (const [i, move] of moves.entries()) {
    const t = (i + 1) / moves.length;
    assert.ok(Math.abs(move[2] - 600 * (2 * t - t * t)) <= 0.5);
    assert.equal(move[3], 0);
  }
  assert.match(lines[0], /0:00:00\.00,0:00:00\.04/);
  assert.match(lines.at(-1), /0:00:00\.12,0:00:00\.16/);
});

test('samples the visible portion of an eased SVG path at the authored edge speed', () => {
  // Ease across the entire 60000px path, including portions after the visible end.
  const path = 'M0,0' + ' L600,0 600,600 0,600 0,0'.repeat(25);
  const xml = advanced(0, [0, 0, 1, 1.53, 'overrun', 0, 0, 0, 0, 100000, 200, 'FALSE', '', 'False', path]);
  const lines = events(xmlToAss(xml, stage));
  assert.match(lines[0], /0:00:00\.00,0:00:00\.20,.*\\pos\(0,0\)/);
  assert.ok(lines.every(line => line.includes('\\bord0\\shad0')));
  // At 0.70 s the eased distance is 598.5px, near the first corner.
  const halfway = lines.find(line => {
    const [, start, end] = line.split(',');
    return start < '0:00:00.70' && end >= '0:00:00.70';
  });
  assert.ok(halfway);
  const [start, end] = halfway.split(',').slice(1, 3).map(stamp => Number(stamp.split(':').at(-1)));
  const [x1, , x2] = moveCoords(halfway);
  const xAtHalfway = x1 + (x2 - x1) * (0.7 - start) / (end - start);
  assert.ok(Math.abs(xAtHalfway - 598.5) <= 6);
  const corner = lines.find(line => line.split(',')[2] === '0:00:00.70');
  assert.ok(corner);
  assert.deepEqual(moveCoords(corner).slice(2), [600, 0]);
  const last = lines.at(-1);
  assert.match(last, /,0:00:01\.53,/);
  const easedX = Math.round(1800 - 60000 * 0.0133 * (2 - 0.0133));
  assert.deepEqual(moveCoords(last).slice(2), [easedX, 600]);
});

test('follows SVG vertices in proportion to arc length, with stationary ends and a continuous fade', () => {
  const xml = advanced(0, [1, 1, '0-1', 2, 'path', 0, 0, 2, 2, 700, 200, true, '', true, 'm 0 0 l 30,0 0,40']);
  const lines = events(xmlToAss(xml, stage));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /0:00:00\.00,0:00:00\.20,.*\\pos\(0,0\)/);
  assert.deepEqual(moveCoords(lines[1]), [0, 0, 30, 0]);
  assert.match(lines[1], /0:00:00\.20,0:00:00\.50/);
  assert.match(lines[1], /\\alpha&HE6&/);
  assert.match(lines[1], /\\t\(0,300,\\alpha&HBF&\)/);
  assert.deepEqual(moveCoords(lines[2]), [30, 0, 30, 40]);
  assert.match(lines[2], /0:00:00\.50,0:00:00\.90/);
  assert.match(lines[3], /0:00:00\.90,0:00:02\.00,.*\\pos\(30,40\)/);
  const clipped = events(xmlToAss(xml, { ...stage, duration: 0.7 }));
  assert.equal(clipped.length, 3);
  assert.match(clipped[2], /0:00:00\.50,0:00:00\.70/);
  assert.match(clipped[2], /\\t\(0,200,\\alpha&HA6&\)/);
});

test('counts each advanced comment once for preview and preserves sorted comment order when a segment starts at a tie', () => {
  const later = advanced(2, [10, 10, 1, 8, 'later']);
  const path = advanced(0, [0, 0, 1, 14, 'path', 0, 0, 0, 0, 4000, 0, 1, '', 1, 'M0,0 L100,0 100,100']);
  const { ass, duration, previewTime } = compileDanmaku(later + path, stage);
  assert.equal(duration, 14);
  assert.equal(previewTime, 6);
  assert.deepEqual(events(ass).filter(line => line.startsWith('Dialogue: 1,0:00:02.00,')).map(line => line.split('}').at(-1)), ['path', 'later']);
  const hidden = compileDanmaku(advanced(0, [0, 0, 1, 0.001, 'zero']), stage);
  assert.deepEqual([events(hidden.ass).length, hidden.duration, hidden.previewTime], [0, 0, 0]);
});

test('bounds SVG expansion and falls back when the global budget is partly or fully spent', () => {
  const vertices = Array.from({ length: 100 }, (_, i) => [i + 1, i % 2 * 40].join(',')).join(' ');
  const path = advanced(0, [0, 0, 1, 10, 'long', 0, 0, 0, 0, 8000, 1000, 1, '', 1, 'M0,0 L' + vertices]);
  const single = events(xmlToAss(path, stage));
  assert.ok(single.length >= 1 && single.length <= 64);
  const full = advanced(0, [0, 0, 1, 2, 'first', 0, 0, 1, 1, 2000, 0, 1, '', 1, 'M0,0 L10,0 10,10']);
  const partial = advanced(0, [0, 0, 1, 3, 'partial', 0, 0, 0, 0, 3000, 0, 1, '', 1, 'M0,0 L10,0 10,10 20,10']);
  const next = advanced(0, [0, 0, 1, 2, 'next', 0, 0, 1, 1, 2000, 0, 1, '', 1, 'M0,0 L10,0 10,10']);
  // Two slots remain when the three-edge path arrives. The last comment arrives with none.
  const jump = advanced(0, [0, 0, 1, 2, 'jump', 0, 0, 100, 50, 0, 500]);
  const lines = events(xmlToAss(full.repeat(9999) + partial + jump + next, stage));
  assert.equal(lines.length, 20001);
  const partialFallback = lines.filter(line => line.endsWith('}partial'));
  assert.equal(partialFallback.length, 1);
  const budgetJump = lines.filter(line => line.endsWith('}jump'));
  assert.equal(budgetJump.length, 1);
  assert.match(budgetJump[0], /0:00:00\.00,0:00:02\.00,.*\\pos\(100,50\)/);
  assert.match(partialFallback[0], /0:00:00\.00,0:00:03\.00,.*\\move\(0,0,20,10,0,3000\)/);
  const fallback = lines.filter(line => line.endsWith('}next'));
  assert.equal(fallback.length, 1);
  assert.deepEqual(moveCoords(fallback[0]), [0, 0, 10, 10]);
});

test('adds the optional YCbCr matrix only to the script header', () => {
  const xml = entry(0, 5, 'same');
  const plain = xmlToAss(xml);
  assert.doesNotMatch(plain, /YCbCr Matrix/);
  assert.equal(xmlToAss(xml, { ycbcrMatrix: '' }), plain);
  const tagged = xmlToAss(xml, { ycbcrMatrix: 'PC.601' });
  assert.match(tagged.split('[V4+ Styles]')[0], /^YCbCr Matrix: PC\.601$/m);
  assert.equal(tagged.replace('YCbCr Matrix: PC.601\n', ''), plain);
});

test('reads XML attributes in either order, preserves decimal times and masks ARGB', () => {
  const xml = '<d p="1.0015,1,25,4279383126,10,1,u,9007199254740993,0,2" attr="5">test</d>';
  const [comment] = [...readDanmakuComments(xml)];
  assert.deepEqual(comment, { start: 100, startMs: 1001.5, type: 1, fontSize: 25, rgb: 0x123456,
    color: 0x123456, ctime: 10, pool: 1, midHash: 'u', dmid: '9007199254740993', weight: 0,
    attr: 5, text: 'test', order: 0 });
  assert.match(xmlToAss(xml), /\\c&H563412&/);
  assert.equal([...readDanmakuComments(xml.replace(' attr="5"', ''))][0].attr, 2);
});

test('sorts by precise time, priority, then numeric ID and enforces density without weight filtering', () => {
  const xml = [[0, 11], [0, 2], [4, 3], [1, 4], [0, 5, 1]].map(([attr, id, pool = 0]) =>
    `<d attr="${attr}" p="0,1,25,0,0,${pool},u,${id},0">${id}</d>`).join('');
  const lines = events(xmlToAss(xml + entry(0.001, 1, 'later') + entry(9, 1, 'expired'), { maxDensity: 2 }));
  assert.deepEqual(lines.map(line => line.split('}').at(-1)), ['4', '5', '3', '2', 'expired']);
  assert.deepEqual(events(xmlToAss(xml, { maxDensity: 1 })).map(line => line.split('}').at(-1)), ['4', '5', '3']);
});

test('scales by the short edge, measures graphemes and fits oversized fixed text', () => {
  const family = '👨‍👩‍👧‍👦';
  const portrait = xmlToAss(entry(0, 1, family) + entry(0, 5, '中'.repeat(100)), { width: 1080, height: 1920 });
  assert.match(portrait, /\\move\(1080,0,-42,0\).*\\fs36/);
  assert.match(portrait, /\\fscx(27\.\d+)\\fscy\1/);
  for (const [width, height, outline] of [[640, 360, 1], [3840, 2160, 4]]) {
    const style = xmlToAss('', { width, height, fontFamily: 'Arial', bold: false, shadow: 1 });
    assert.ok(style.includes('Default,Arial,') && style.includes(`,0,0,0,0,100,100,0,0,1,${outline},1,7,`));
  }
});

test('uses viewport duration only when adaptive speed is requested', () => {
  const xml = entry(0, 1, 'a');
  for (const [options, duration] of [[{ width: 640, speedMode: 'auto' }, 4],
    [{ width: 1280, speedFactor: 1.5 }, 4.75], [{ speedFactor: 0.4 }, 22.5],
    [{ scrollDuration: 6, speedFactor: 1.6 }, 6], [{ scrollDuration: 6, speedMode: 'auto' }, 9]]) {
    assert.equal(compileDanmaku(xml, options).duration, duration);
  }
});

test('preserves the bottom subtitle region and falls back to the earliest clearing row', () => {
  const xml = entry(0, 4, 'normal') + entry(1, 4, 'sub').replace(',0,0,u', ',0,1,u');
  assert.deepEqual(events(xmlToAss(xml, { preventShade: true })).map(rowPosition), [915, 1077]);
  const crowded = entry(0, 1, 'long') + entry(0, 1, 'i') + entry(0, 1, 'last');
  const options = { displayArea: 0.08 };
  assert.equal(events(xmlToAss(crowded, options)).length, 2);
  assert.deepEqual(events(xmlToAss(crowded, { ...options, allowOverlap: true })).map(rowPosition), [0, 41, 41]);
  assert.deepEqual(events(xmlToAss(entry(0, 1, 'a').repeat(4), { ...options, allowOverlap: true })).map(rowPosition), [0, 41, 0, 41]);
  const mixed = ['i', 'WWWWWW', 'a', 'b', 'tall\ntext'].map(text => entry(0, 1, text)).join('');
  assert.deepEqual(events(xmlToAss(mixed, { displayArea: 0.16, allowOverlap: true })).map(rowPosition), [0, 41, 82, 123, 82]);
  assert.equal(events(xmlToAss(crowded + '<d attr="1" p="1,1,25,0">protected</d>', options)).length, 3);
});

test('merges ordinary duplicates within five seconds and filters only selected types', () => {
  const xml = entry(0, 1, 'First') + entry(1, 1, ' first ') + entry(5, 1, 'FIRST')
    + '<d attr="1" p="2,1,25,0">first</d>' + advanced(0, [0, 0, 1, 2, 'special']);
  const lines = events(xmlToAss(xml, { mergeDuplicates: true, blockedTypes: ['special'] }));
  assert.deepEqual(lines.map(line => line.split('}').at(-1)), ['First', 'first', 'FIRST']);
  assert.equal(events(xmlToAss(xml, { blockedTypes: ['color'] })).length, 0);
  const all = [1, 2, 3, 4, 5, 6].map(mode => entry(0, mode, 'x')).join('');
  assert.equal(events(xmlToAss(all, { blockedTypes: ['scroll', 'bottom', 'top', 'reverse'] })).length, 0);
});

test('infers HTML5 1080x608 stage for modern Mode 7 coordinates across landscape and portrait outputs', () => {
  const xml = advanced(0, [0, 0, 1, 2, 'html5', 0, 0, 800, 500, 1000, 0]);
  const [landscape] = events(xmlToAss(xml, { width: 1920, height: 1080, opacity: 1 }));
  // scale = min(1920/1080, 1080/608) = 1.7763..., offsetX = 0.789..., offsetY = 0
  assert.deepEqual(moveCoords(landscape), [1, 0, 1422, 888]);
  assert.ok(moveCoords(landscape)[2] <= 1920 && moveCoords(landscape)[3] <= 1080);
  const [portrait] = events(xmlToAss(xml, { width: 824, height: 1464, opacity: 1 }));
  // scale = 824/1080 = 0.76296..., offsetX = 0, offsetY = (1464 - 608*824/1080)/2 = 500.06
  assert.deepEqual(moveCoords(portrait), [0, 500, 610, 882]);
  assert.ok(moveCoords(portrait)[2] <= 824 && moveCoords(portrait)[3] <= 1464);
});
