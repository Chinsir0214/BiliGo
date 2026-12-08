const assert = require('node:assert/strict');
const test = require('node:test');
const { compileDanmaku, xmlToAss } = require('../src/danmaku/xml-to-ass');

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
  assert.match(lines[5], /\\an7\\move\(-90,0,1920,0\)/);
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

test('scales the whole advanced stage uniformly with margins and a source-relative font', () => {
  const xml = advanced(0, [0, 1, 1, 2, 'edges', 0, 0, 1, 0], 30)
    + advanced(0, ['-0.5', '1.5', 1, 2, 'overscan'])
    + advanced(0, [1, 1, 1, 2, 'absolute', 0, 0, 200, 150]);
  const lines = events(xmlToAss(xml, { width: 1344, height: 1000, displayArea: 0, fontSize: 100 }));
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => line.startsWith('Dialogue: 1,') && line.includes('\\an7') && line.includes('\\c&H563412&')));
  assert.match(lines[0], /\\move\(0,938,1344,62,0,500\)/);
  assert.match(lines[0], /\\fs60\b/);
  assert.match(lines[1], /\\pos\(-672,1376\)/);
  assert.match(lines[2], /\\move\(2,64,400,362,0,500\)/);
  const [wide] = events(xmlToAss(advanced(0, [0, 0, 1, 2, 'big'], 500), { width: 1344, height: 438 }));
  assert.match(wide, /\\pos\(336,0\)/);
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
  assert.match(line, /\\alpha&HCC&/);
  assert.match(line, /\\t\(0,14000,\\alpha&H33&\)/);
  assert.match(line, /\\bord0\\shad0/);
  assert.match(line, /\\fnABCD(?=\\|\})/);
  const [plain] = events(xmlToAss(advanced(0, [0, 0, null, 2, 'plain', 0, 0, 'bad', '', '', '', 'true', 'Microsoft YaHei']), stage));
  assert.match(plain, /\\pos\(0,0\)/);
  assert.match(plain, /\\alpha&H00&/);
  assert.doesNotMatch(plain, /\\bord|\\shad|\\fn|\\t\(/);
});

test('converts wrapped single-axis and combined Flash rotations about the moving anchor', () => {
  const xml = advanced(0, [0, 0, 1, 2, 'z', '405'])
    + advanced(0, [0, 0, 1, 2, 'y', 0, '-45'])
    + advanced(0, [0, 0, 1, 2, 'both', 30, 45, 1, 1]);
  const [z, y, both] = events(xmlToAss(xml, stage));
  assert.match(z, /\\frz-45\b/);
  assert.doesNotMatch(z, /\\fr[xy]/);
  assert.match(y, /\\fry45\b/);
  assert.doesNotMatch(y, /\\fr[xz]/);
  assert.match(both, /\\frx20\.7\b/);
  assert.match(both, /\\fry-40\.89\b/);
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
  // Each of the 100 edges takes one second. The comment ends 330 ms into the second edge.
  const path = 'M0,0' + ' L600,0 600,600 0,600 0,0'.repeat(25);
  const xml = advanced(0, [0, 0, 1, 1.53, 'overrun', 0, 0, 0, 0, 100000, 200, 'FALSE', '', 'False', path]);
  const lines = events(xmlToAss(xml, stage));
  assert.match(lines[0], /0:00:00\.00,0:00:00\.20,.*\\pos\(0,0\)/);
  assert.ok(lines.every(line => line.includes('\\bord0\\shad0')));
  // At 0.70 s the first edge is halfway through its time and three quarters through its distance.
  const halfway = lines.find(line => {
    const [, start, end] = line.split(',');
    return start < '0:00:00.70' && end >= '0:00:00.70';
  });
  assert.ok(halfway);
  const [start, end] = halfway.split(',').slice(1, 3).map(stamp => Number(stamp.split(':').at(-1)));
  const [x1, , x2] = moveCoords(halfway);
  const xAtHalfway = x1 + (x2 - x1) * (0.7 - start) / (end - start);
  assert.ok(Math.abs(xAtHalfway - 450) <= 6);
  const corner = lines.find(line => line.split(',')[2] === '0:00:01.20');
  assert.ok(corner);
  assert.deepEqual(moveCoords(corner).slice(2), [600, 0]);
  const last = lines.at(-1);
  assert.match(last, /,0:00:01\.53,/);
  const easedY = Math.round(600 * (1 - (1 - 0.33) ** 2));
  assert.deepEqual(moveCoords(last).slice(2), [600, easedY]);
});

test('follows SVG vertices in proportion to arc length, with stationary ends and a continuous fade', () => {
  const xml = advanced(0, [1, 1, '0-1', 2, 'path', 0, 0, 2, 2, 700, 200, true, '', true, 'm 0 0 l 30,0 30,40']);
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

test('counts each advanced comment once for preview and preserves XML order when a segment starts at a tie', () => {
  const later = advanced(2, [10, 10, 1, 8, 'later']);
  const path = advanced(0, [0, 0, 1, 14, 'path', 0, 0, 0, 0, 4000, 0, 1, '', 1, 'M0,0 L100,0 100,100']);
  const { ass, duration, previewTime } = compileDanmaku(later + path, stage);
  assert.equal(duration, 14);
  assert.equal(previewTime, 6);
  assert.deepEqual(events(ass).filter(line => line.startsWith('Dialogue: 1,0:00:02.00,')).map(line => line.split('}').at(-1)), ['later', 'path']);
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
