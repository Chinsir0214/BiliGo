const assert = require('node:assert/strict');
const test = require('node:test');
const { renderMode7, inferMode7Stage } = require('../src/danmaku/mode7');

function render(path, delay = 0, linear = true) {
  const text = JSON.stringify([0, 0, 1, 1, 'a', 90, -90, 100, 100, 1000, delay, true, '', linear, path]);
  return renderMode7({ text, start: 0, fontSize: 25 },
    { width: 672, height: 438, videoEnd: 100, opacity: .2, remaining: 64 }, value => value).segments;
}

test('resolves relative SVG points, compact signs, axes and closepath', () => {
  const segments = render('m10 20l10-20h30V40z');
  assert.deepEqual(segments.map(({ tags }) => tags.match(/\\move\(([^)]+)\)/)[1]),
    ['10,20,20,0', '20,0,50,0', '50,0,50,40', '50,40,10,20']);
  assert.match(segments[0].tags, /\\frx90\\fry-90\\b0/);
  assert.match(segments[0].tags, /\\fnSimHei\\alpha&H00&/);
});

test('samples smooth quadratic and cubic curves with bounded expansion', () => {
  const segments = render('M0 0q50 100 100 0t100 0c25 100 75 100 100 0s75-100 100 0');
  assert.ok(segments.length > 8 && segments.length <= 64);
  assert.match(segments.at(-1).tags, /,400,0\)/);
  assert.equal(render('M0 0' + 'q50 100 100 0'.repeat(5000)).length, 1);
});

test('negative delays seek into the full eased arc or hold the completed endpoint', () => {
  const path = 'M0 0H100V100';
  assert.match(render(path, -500, false)[0].tags, /\\move\(100,50,/);
  assert.match(render(path, -1200)[0].tags, /\\pos\(100,100\)/);
  assert.match(render('', -500)[0].tags, /\\move\(50,50,100,100,0,500\)/);
});

const defaultOptions = { width: 672, height: 438, videoEnd: 1000, opacity: 1, remaining: 64 };
const renderRaw = (raw, options = defaultOptions) =>
  renderMode7({ text: raw, start: 0, fontSize: 25 }, options, value => value);
const moveCoords = tags => tags.match(/\\move\(([^)]+)\)/)[1].split(',').slice(0, 4).map(Number);

test('normalizes dirty JSON payloads, numeric text, and font lists', () => {
  // Single quotes, invalid escapes, control chars, elided slots, bare JS tokens, JS numbers, multiple trailing commas.
  const dirty = "[0, 0, .5, +1., 'a\\'b \"c\" \\x\\u0041\\\\n\t\\n', +0, undefined, +.5, 1., NaN, , -Infinity, ' \"PingFang SC\", SimHei', , , ,]";
  const res = renderRaw(dirty);
  assert.ok(res);
  assert.equal(res.text, 'a\'b "c" \\xA\\n\t\n');
  assert.match(res.segments[0].tags, /\\fnPingFang SC(?=\\|$)/);
  assert.match(res.segments[0].tags, /\\alpha&H80&/);
  // Bare Infinity/undefined/NaN in required slots remain rejected.
  assert.equal(renderRaw('[undefined,0,1,1,"x"]'), undefined);
  assert.equal(renderRaw('[0,NaN,1,1,"x"]'), undefined);
  assert.equal(renderRaw('[0,0,1,+Infinity,"x"]'), undefined);
  assert.equal(renderRaw('[0,0,1,-Infinity,"x"]'), undefined);
  assert.equal(renderRaw('[0,0,1,Infinity,"x"]'), undefined);
  // Quoted "Infinity"/"NaN" stay rejected too.
  assert.equal(renderRaw('[0,"Infinity",1,1,"x"]'), undefined);
  assert.equal(renderRaw('[0,0,1,"NaN","x"]'), undefined);
  // Numeric finite text is accepted.
  assert.equal(renderRaw('[0,0,1,1,12345]').text, '12345');
  assert.equal(renderRaw('[0,0,1,1,0]').text, '0');
  // Double-quoted string with \' and invalid escapes and trailing commas.
  const escaped = renderRaw('[0,0,1,1,"it\\\'s \\q ok\\\\z\\u0021",,,]');
  assert.equal(escaped.text, "it's \\q ok\\z!");
  // Elided leading slot rejects missing x.
  assert.equal(renderRaw('[,0,1,1,"x"]'), undefined);
  // Comma-separated font list skips empty/quoted-only entries.
  const fontRes = renderRaw('[0,0,1,1,"x",0,0,0,0,0,0,1," , \'\' , \\"Noto Sans\\", Arial"]');
  assert.match(fontRes.segments[0].tags, /\\fnNoto Sans(?=\\|$)/);
  // Existing sanitization behavior preserved.
  const sanitized = renderRaw(JSON.stringify([0, 0, 1, 1, 'x', 0, 0, 0, 0, 0, 0, 1, 'A{B}\\C\nD']));
  assert.match(sanitized.segments[0].tags, /\\fnABCD(?=\\|$)/);
  // Trailing decimal point before exponent is normalized (1.e2 -> 1.0e2).
  assert.match(renderRaw('[1.e2,0,1,1,"exp"]').segments[0].tags, /\\pos\(100,0\)/);
  // Unclosed quotes fail gracefully.
  assert.equal(renderRaw('[0,0,1,1,"unclosed'), undefined);
  assert.equal(renderRaw("[0,0,1,1,'unclosed"), undefined);
});

test('parses SVG elliptical arcs including compact flags, fallbacks, invalid flags, and leading M collapse', () => {
  // Compact flags 01 without separators before next coord.
  const compact = render('M0 0a10 10 0 0120 0');
  assert.ok(compact.length >= 16 && compact.length <= 64);
  assert.deepEqual(moveCoords(compact[0].tags).slice(0, 2), [0, 0]);
  assert.deepEqual(moveCoords(compact.at(-1).tags).slice(2), [20, 0]);
  // Verify arc goes through (10, -10) at midpoint (sweep=1 in y-down SVG).
  assert.ok(compact.some(s => {
    const p = moveCoords(s.tags).slice(2);
    return p[0] === 10 && p[1] === -10;
  }));
  // sweep=0 goes through (10, 10).
  const ccw = render('M0 0A10 10 0 0020 0');
  assert.ok(ccw.some(s => {
    const p = moveCoords(s.tags).slice(2);
    return p[0] === 10 && p[1] === 10;
  }));
  // Implicit repeated arc command.
  const repeated = render('M0 0a10 10 0 0120 0 10 10 0 0020 0');
  assert.deepEqual(moveCoords(repeated.at(-1).tags).slice(2), [40, 0]);
  // rx=0 falls back to a straight line.
  const flat = render('M0 0A0 10 0 0 1 50 30');
  assert.equal(flat.length, 1);
  assert.deepEqual(moveCoords(flat[0].tags), [0, 0, 50, 30]);
  // Invalid flag rejects the path and falls back to straight move (0,0)->(100,100).
  const badFlag = render('M0 0A10 10 0 2 1 20 0');
  assert.equal(badFlag.length, 1);
  assert.deepEqual(moveCoords(badFlag[0].tags), [0, 0, 100, 100]);
  // Consecutive leading M commands collapse without emitting a duplicate stationary vertex.
  const collapsed = render('M5 5 M10 20 L30 40');
  assert.equal(collapsed.length, 1);
  assert.deepEqual(moveCoords(collapsed[0].tags), [10, 20, 30, 40]);
  const collapsedRel = render('M5 5 m10 20 l30 40');
  assert.equal(collapsedRel.length, 1);
  assert.deepEqual(moveCoords(collapsedRel[0].tags), [15, 25, 45, 65]);
});

test('converts leading and trailing spaces to \\h per \\N-separated line', () => {
  const res = renderRaw(JSON.stringify([0, 0, 1, 1, '  a b  /n   c /nd  ']));
  assert.equal(res.text, '\\h\\ha b\\h\\h\\N\\h\\h\\hc\\h\\Nd\\h\\h');
});

test('widens fractional relative overscan to +-4 while keeping integers at +-1', () => {
  const relOverscan = renderRaw(JSON.stringify([-3.5, 2.5, 1, 1, 'rel']));
  assert.match(relOverscan.segments[0].tags, /\\pos\(-2352,1095\)/);
  const absInt = renderRaw(JSON.stringify([3, 2, 1, 1, 'abs']));
  assert.match(absInt.segments[0].tags, /\\pos\(3,2\)/);
  const absFrac = renderRaw(JSON.stringify([4.5, 0.5, 1, 1, 'absf']));
  assert.match(absFrac.segments[0].tags, /\\pos\(5,1\)/);
});

test('budgets segments within videoEnd when a long path is clipped', () => {
  const vertices = Array.from({ length: 100 }, (_, i) => `${(i + 1) * 6},${i % 2 * 40}`).join(' ');
  const payload = JSON.stringify([0, 0, 1, 10, 'clip', 0, 0, 0, 0, 10000, 0, 1, '', 1, `M0,0 L${vertices}`]);
  const res = renderRaw(payload, { width: 672, height: 438, videoEnd: 200, opacity: 1, remaining: 64 });
  assert.equal(res.end, 200);
  // Path spans 10s, clipped at 2s (200cs). Budget should be concentrated in [0, 200cs], not wasted past videoEnd.
  assert.ok(res.segments.length >= 16 && res.segments.length <= 64);
  assert.equal(res.segments.at(-1).end, 200);
  assert.ok(res.segments.every(s => s.end <= 200));
});

test('matches libass positive fry sign for combined Flash rotZ and rotY', () => {
  const res = renderRaw(JSON.stringify([0, 0, 1, 1, 'rot', 16, 22]));
  assert.match(res.segments[0].tags, /\\frx-5\.93\\fry21\.22\\frz-14\.89/);
});

test('infers classic, HTML5 1080x608, and Full-HD 1920x1080 Mode 7 stages', () => {
  const m7 = (payload, ctime = 0) => ({ type: 7, ctime, text: JSON.stringify(payload) });
  // Classic: fits in 672x438, ignores outlier > 4096, ignores relative coords, keeps pre-2018 600x600 classic.
  assert.deepEqual(inferMode7Stage([
    m7([10, 20, 1, 1, 'classic', 0, 0, 3000000010, 20]),
    m7([0.2, 0.5, 1, 1, 'rel', 0, 0, 0.8, 0.9]),
    m7([0, 0, 1, 1, 'pre2018', 0, 0, 600, 600], 1514764799)
  ]), { stageWidth: 672, stageHeight: 438 });
  // Post-2018 comment with y > 438 infers HTML5 1080x608.
  assert.deepEqual(inferMode7Stage([
    m7([100, 500, 1, 1, 'modernY'], 1514764800)
  ]), { stageWidth: 1080, stageHeight: 608 });
  // HTML5 coords like BV1dR1tzMEUP (800x500, 1199x490) stay in 1080x608 (p90X <= 1350, p90Y <= 760).
  assert.deepEqual(inferMode7Stage([
    m7([0, 0, 1, 1, 'a', 0, 0, 800, 500], 1700000000),
    m7([100, 100, 1, 1, 'b', 0, 0, 1199, 490], 1700000000)
  ]), { stageWidth: 1080, stageHeight: 608 });
  // Full-HD when p90X > 1350 or p90Y > 760.
  assert.deepEqual(inferMode7Stage([
    m7([1400, 500, 1, 1, 'fhdX', 0, 0, 1600, 600], 1700000000)
  ]), { stageWidth: 1920, stageHeight: 1080 });
  assert.deepEqual(inferMode7Stage([
    m7([900, 800, 1, 1, 'fhdY', 0, 0, 950, 820], 1700000000)
  ]), { stageWidth: 1920, stageHeight: 1080 });
});
