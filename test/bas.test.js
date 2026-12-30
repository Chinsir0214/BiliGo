const assert = require('node:assert/strict');
const test = require('node:test');
const { extractBasComments, parseBas, compileBas, mergeBasIntervals, evaluateBas } = require('../src/danmaku/bas');
const { decodeDmSeg, serializeDanmakuXml } = require('../src/download/danmaku-proto');
const { xmlToAss } = require('../src/danmaku/xml-to-ass');

const compile = (content, startMs = 0, options) => compileBas([{ startMs, content }], options);

test('extracts only nonempty Mode 9 with millisecond precision and XML/CDATA semantics', () => {
  const xml = '<i><!-- <d p="0,9">fake</d> --><d p="2,9">a&amp;b<![CDATA[<&lt;>]]></d>' +
    '<d p="0.123,9">first</d><d p="0,9"> \t </d><d p="0,7">other</d></i>';
  assert.deepEqual(extractBasComments(xml), [{ startMs: 123, content: 'first' }, { startMs: 2000, content: 'a&b<&lt;>' }]);
  const block = 'ü'.repeat(128 * 1024);
  const entry = text => '<d p="0,9">' + text + '</d>';
  assert.equal(extractBasComments(entry(block + 'a') + entry(block).repeat(9)).length, 8);
});

test('parses comments, escaped literals, units, aliases and nested button targets', () => {
  const elements = parseBas([
    '// def path ignored {}',
    'def text __proto__ { x = -.5 y = 50% duration = 1m30s rotateZ = -12deg textColor = #ff0033',
    ' content = "a\\n\\t\\"\\\\b // /*" bold = true textShadow = false }',
    '/* def text hidden {} */',
    'def button constructor { target = seek { time = 10s } text = "jump" }',
    'def path hasOwnProperty { viewBox = "-5 0 80 90" d = "M0,0 L80,90" borderColor = 0x00Ff11 borderWidth = 2 }'
  ].join('\n'));
  assert.ok(elements instanceof Map);
  assert.deepEqual([...elements.keys()], ['__proto__', 'constructor', 'hasOwnProperty']);
  const text = elements.get('__proto__').props;
  assert.equal(Object.getPrototypeOf(text), null);
  assert.deepEqual([text.x, text.y, text.rotateZ, text.duration, text.color], [-0.5, '50%', -12, 90000, 0xff0033]);
  assert.equal(text.content, 'a\n\t"\\b // /*');
  assert.ok(text.bold);
  assert.ok(!text.textShadow);
  assert.equal(elements.get('constructor').props.text, 'jump');
  assert.deepEqual(elements.get('hasOwnProperty').props.viewBox, [-5, 0, 80, 90]);
  assert.equal(elements.get('hasOwnProperty').props.borderColor, 0x00ff11);
});

test('sanitizes drawing properties and enforces per-element and per-script bounds', () => {
  const content = 'def path p { d = "M1 2;<script>" scale = 30 borderWidth = 300 fillAlpha = -1 __proto__ = 1 }' +
    'def text t { fontFamily = "  ' + 'x'.repeat(70) + '{}; " duration = 99m alpha = 5 }' +
    'def text empty { fontFamily = ";{}" duration = -3 }';
  const elements = parseBas(content);
  const p = elements.get('p').props, t = elements.get('t').props;
  assert.deepEqual([p.d, p.scale, p.borderWidth, p.fillAlpha], ['', 20, 200, 0]);
  assert.ok(!Object.hasOwn(p, '__proto__'));
  assert.deepEqual([t.fontFamily, t.duration, t.alpha], ['x'.repeat(64), 600000, 1]);
  assert.equal(elements.get('empty').props.fontFamily, 'SimHei');
  assert.equal(elements.get('empty').props.duration, 1);
  assert.equal(parseBas('def path p { d = "' + 'M'.repeat(65537) + '" }').get('p').props.d, '');
  const many = Array.from({ length: 501 }, (_, n) => 'def text e' + n + ' {}').join('\n');
  assert.equal(parseBas(many).size, 500);
  const steps = parseBas('def text t {} ' + 'set t { x = 1 } 1ms '.repeat(201));
  assert.equal(steps.get('t').steps.length, 200);
});

test('evaluates serial and parallel steps with later writes winning and discrete properties effective immediately', () => {
  const scene = compile('def text t { duration = 4s color = #000000 } ' +
    '{ set t { x = 100 color = #ffffff } 1s then set t { x = 300 content = "new" bold = true } 2s } ' +
    '{ set t { y = 80 } 2s } { set t { y = 40 } 2s }', 1000);
  assert.deepEqual(evaluateBas(scene, 0.99), []);
  const [half] = evaluateBas(scene, 1.5);
  assert.deepEqual([half.x, half.y, half.color, half.content], [50, 10, '#808080', '']);
  const [later] = evaluateBas(scene, 3);
  assert.deepEqual([later.x, later.y, later.content], [200, 40, 'new']);
  assert.ok(later.bold);
  assert.deepEqual(evaluateBas(scene, 5), []);
  const instant = compile('def text a { duration = 3s } set a { x = 4 } then set a { x = 10 } 2s500ms');
  assert.equal(evaluateBas(instant, 1.25)[0].x, 7);
});

test('inverts cubic-bezier time accurately and resolves mixed px/percent values before interpolation', () => {
  // For x(t)=t^3 and y(t)=1-(1-t)^3, at x=1/8 the eased value is 7/8.
  const scene = compile('def text a { x = 100 fontSize = 5% } set a { x = 50% } 1s, "cubic-bezier(0,1,0,1)"');
  const [item] = evaluateBas(scene, 0.125, 960, 540);
  assert.ok(Math.abs((item.x - 50) / (480 - 50) - 0.875) <= 1e-5);
  assert.equal(item.fontSize, 48);
  for (const easing of ['ease', 'ease-in', 'ease-out', 'ease-in-out']) {
    const [frame] = evaluateBas(compile('def text t {} set t { x = 1 } 1s, "' + easing + '"'), 0.5);
    const expected = { ease: 0.802403388, 'ease-in': 0.315356813, 'ease-out': 0.684643187, 'ease-in-out': 0.5 };
    assert.ok(Math.abs(frame.x - expected[easing]) <= 1e-5, easing);
  }
});

test('flattens inherited transforms, parent-relative units and stable draw order', () => {
  const scene = compile('def path parent { x = 20 y = 10 scale = 2 alpha = .5 rotateZ = 30 ' +
    'viewBox = "0 0 200 100" d = "M0 0Z" borderWidth = 4 zIndex = 2 } ' +
    'def button child { parent = parent x = 50% y = 25% scale = .5 alpha = .4 rotateZ = 10 text = "ok" } ' +
    'def text invisible { alpha = 0 } def text tiny { scale = 0 }');
  const frame = evaluateBas(scene, 0, 960, 540);
  assert.deepEqual(frame.map(item => item.id), ['parent', 'child']);
  const [parent, child] = frame;
  assert.deepEqual([child.scale, child.alpha, child.rotateZ], [1, 0.2, 40]);
  assert.ok(Math.abs(child.x - (10 + 50 * Math.sqrt(3) - 12.5)) < 1e-8);
  assert.ok(Math.abs(child.y - (5 + 50 + 12.5 * Math.sqrt(3))) < 1e-8);
  assert.equal(child.fillColor, '#00a1d6');
  assert.equal(parent.fillAlpha, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(frame)), frame.map(item => ({ ...item })));
  const cycle = compile('def text a { parent = b } def text b { parent = a } def text c { parent = missing }');
  assert.deepEqual(evaluateBas(cycle, 0).map(item => item.id), ['b', 'a', 'c']);
  const ordered = compileBas([{ startMs: 0, content: 'def text z {} def text a {}' }, { startMs: 0, content: 'def text b {}' }]);
  assert.deepEqual(evaluateBas(ordered, 0).map(item => item.id), ['z', 'a', 'b']);

  // Non-uniform/negative scaleX/scaleY must apply after rotateZ, matching canvas translate -> scale -> rotate.
  const skewed = compile(
    'def path p { x = 100 y = 50 scale = 2 scaleX = 1.5 scaleY = -0.5 rotateZ = 90 viewBox = "0 0 200 100" anchorX = 0.5 anchorY = 0.5 } ' +
    'def text c { parent = p x = 60% y = 40% }'
  );
  const [, skewedChild] = evaluateBas(skewed, 0, 1920, 1080);
  assert.ok(Math.abs(skewedChild.x - 130) < 1e-8);
  assert.ok(Math.abs(skewedChild.y - 30) < 1e-8);
});

test('clips windows, merges nearby intervals and preserves the largest gaps', () => {
  const scripts = [[5, 6], [-1, 1], [2, 3], [10, 12], [13, 14], [4, 4]]
    .map(([startSec, endSec]) => ({ startSec, endSec }));
  assert.deepEqual(mergeBasIntervals(scripts, { maxDurationSec: 11 }), [[0, 3], [5, 6], [10, 11]]);
  const separate = Array.from({ length: 20 }, (_, i) => ({ startSec: i * i * 3, endSec: i * i * 3 + 1 }));
  const windows = mergeBasIntervals(separate);
  assert.equal(windows.length, 16);
  assert.deepEqual(windows[0], [0, 49]);
  const scene = compile('def text a {} set a { x = 1 } 2s500ms', 300, { maxDurationSec: 2 });
  assert.ok(scene.hasBas);
  assert.equal(scene.maxEndSec, 2);
  assert.deepEqual(scene.intervals, [[0.3, 2]]);
  assert.deepEqual(evaluateBas(scene, 2), []);
  assert.equal(compile('def text a {}').maxEndSec, 4);
  assert.equal(compile('def button b {} set b { x = 1 } 5s').maxEndSec, 5);
  assert.equal(compile('def button b { duration = 4s } set b { x = 1 } 5s').maxEndSec, 4);
  assert.equal(compile('/* no elements */').hasBas, false);
});

test('caps inherited scale and removes backslashes and control characters from canvas fonts', () => {
  const scene = compile('def text a { scale = 20 } def text b { parent = a scale = 20 } ' +
    'def text c { parent = b scale = 20 fontFamily = "Ar\x00i\\tal\\\\" }');
  const items = evaluateBas(scene, 0);
  assert.deepEqual(items.map(item => item.scale), [20, 20, 20]);
  assert.equal(items[2].fontFamily, 'Arial');
});

test('uses linear progress for invalid bezier x coordinates and hides descendants of inactive parents', () => {
  for (const curve of ['cubic-bezier(-.1,0,.5,0)', 'cubic-bezier(.5,0,1.1,0)']) {
    const scene = compile('def text t {} set t { x = 80 } 2s, "' + curve + '"');
    assert.equal(evaluateBas(scene, 0.5)[0].x, 20);
  }
  const scene = compile('def text short { duration = 1s } def text child { parent = short duration = 3s } ' +
    'def text hidden { alpha = 0 } def text hiddenChild { parent = hidden }');
  assert.deepEqual(evaluateBas(scene, 0.9).map(item => item.id), ['short', 'child']);
  assert.deepEqual(evaluateBas(scene, 1), []);
});

test('recovers at later declarations, limits parent depth and clamps final font sizes', () => {
  const nested = Array.from({ length: 40 }, (_, i) =>
    'def text e' + i + ' { x = 1 ' + (i ? 'parent = e' + (i - 1) : '') + ' }').join('\n');
  const scene = compile('not_a_statement !!! def text large { fontSize = 200% } ' +
    'def text small { fontSize = .01 } ' + nested +
    ' def path fill { fillColor = #ff0000 } def path clear { fillColor = #ff0000 fillAlpha = 0 }');
  const items = new Map(evaluateBas(scene, 0).map(item => [item.id, item]));
  assert.equal(items.get('large').fontSize, 500);
  assert.equal(items.get('small').fontSize, 1);
  assert.ok(items.get('e39').x <= 17);
  assert.equal(items.get('fill').fillAlpha, 1);
  assert.equal(items.get('clear').fillAlpha, 0);
});

test('decodes a special BAS packet to standard XML and serializable frame commands', () => {
  const source = Buffer.from('def text label { content = "A & B" x = 50% color = #00aaff }');
  // DmSegMobileReply.elems[0] with progress=1234, mode=9 and a short UTF-8 content field.
  const elem = Buffer.concat([Buffer.from([0x10, 0xd2, 0x09, 0x18, 9, 0x3a, source.length]), source]);
  const { elems } = decodeDmSeg(Buffer.concat([Buffer.from([0x0a, elem.length]), elem]));
  const xml = serializeDanmakuXml({ cid: '42', elems, maxBytes: 4096 }).toString();
  assert.doesNotMatch(xmlToAss(xml), /^Dialogue:/m);
  const scene = compileBas(extractBasComments(xml));
  assert.deepEqual(scene.intervals, [[1.234, 5.234]]);
  const list = evaluateBas(scene, 1.234, 640, 360);
  assert.equal(list.length, 1);
  const { id, type, content, x, y, color } = list[0];
  assert.deepEqual({ id, type, content, x, y, color }, { id: 'label', type: 'text', content: 'A & B', x: 320, y: 0, color: '#00aaff' });
  assert.equal(Object.getPrototypeOf(list[0]), null);
  assert.deepEqual(JSON.parse(JSON.stringify(list)), [{ ...list[0] }]);
});

test('supports bare easing, steps, delayed declarations and minimum default lifetime', () => {
  const scene = compile(String.raw`def text t { content = "\u0078\r\'" color = "#f00" fontFamily = Arial }
    set t { x = 100 } 500ms, steps(4, start)
    then { def text b { color = "#ff0000" } set b { y = 100 } 1s, cubic-bezier(0,1,0,1) }`);
  const [first] = evaluateBas(scene, 0);
  assert.deepEqual([first.content, first.fontFamily, first.color, first.x], ["x\r'", 'Arial', '#ff0000', 25]);
  assert.equal(evaluateBas(scene, .49).length, 1);
  const [, b] = evaluateBas(scene, .625);
  assert.ok(Math.abs(b.y - 87.5) < 1e-6);
  assert.equal(b.color, '#ff0000');
  assert.equal(evaluateBas(scene, 3.999).length, 2);
  assert.equal(scene.maxEndSec, 4.5);
  const step = compile('def text t {} set t { y = 100 } 1s steps(2)');
  assert.equal(evaluateBas(step, .75)[0].y, 50);
});

test('anchors children inside a scaled box and isolates their stacking order', () => {
  const scene = compile('def path p { x = 100 width = 200 anchorX = .5 scale = 2 } ' +
    'def text other { zIndex = 2 } def text child { parent = p zIndex = 10 x = 75% }');
  const frame = evaluateBas(scene, 0);
  assert.deepEqual(frame.map(item => item.id), ['p', 'child', 'other']);
  assert.equal(frame[1].x, 200);
});

test('canvas transforms geometry separately from strokes and draws styled multiline buttons', async () => {
  const calls = [];
  class Path2D {
    addPath(path, matrix) { calls.push(['path', matrix.a, matrix.d]); }
    roundRect(x, y, w, h, r) { calls.push(['rect', w, h, r]); }
  }
  const ctx = new Proxy({ measureText: () => ({ width: 10 }) }, {
    get: (obj, key) => obj[key] ?? ((...args) => calls.push([key, ...args]))
  });
  let render, result;
  const basBridge = { onRender(fn) { render = fn; }, sendResult(msg) { result = msg; } };
  const canvas = { getContext: () => ctx, toBlob: fn => fn(new Blob()) };
  const source = require('node:fs').readFileSync(require.resolve('../src/danmaku/bas-canvas-renderer'), 'utf8');
  require('node:vm').runInNewContext(source, { document: { getElementById: () => canvas }, window: { basBridge }, Path2D });
  const scene = compile('def path p { viewBox = "0 0 10 10" width = 40 height = 80 borderWidth = 4 } ' +
    'def path q {} def text a { content = "stroke" strokeWidth = 4 strokeColor = #abc } ' +
    'def button b { text = "a\\nb" width = 100 height = 80 fontFamily = Arial bold = true borderRadius = 4 color = #abc }');
  await render({ width: 960, height: 540, drawList: evaluateBas(scene, 0, 960, 540), format: 'png' });
  assert.equal(result.error, undefined);
  assert.deepEqual(calls.filter(([op]) => op === 'path'), [['path', 2, 4], ['path', .5, .5]]);
  assert.deepEqual(calls.find(([op]) => op === 'rect'), ['rect', 50, 40, 2]);
  assert.equal(calls.find(([op]) => op === 'strokeText')[1], 'stroke');
  assert.deepEqual(calls.filter(([op]) => op === 'fillText').map(call => call[1]), ['stroke', 'a', 'b']);
  assert.equal(ctx.fillStyle, '#aabbcc');
  assert.match(ctx.font, /^bold .*Arial/);
});

test('uses intrinsic multiline bounds for anchored parents without explicit dimensions', () => {
  const scene = compile('def text p { content = "AB\\nZ" fontSize = 20 anchorX = .5 anchorY = .5 } ' +
    'def text c { parent = p x = 100% y = 100% }');
  const [, child] = evaluateBas(scene, 0);
  assert.deepEqual([child.x, child.y], [11, 24]);
});

test('supports single-quoted multiline strings and case-sensitive escape decoding', () => {
  const elements = parseBas([
    "def text t { content = 'line1",
    "line2\\n\\r\\t\\'\\u0041\\N\\R\\T\\U0041' }",
    "def text bad { content = 'unterminated"
  ].join('\n'));
  assert.equal(elements.get('t').props.content, "line1\nline2\n\r\t'A\\N\\R\\T\\U0041");
  assert.equal(elements.get('bad').props.content, '');
  const dquote = parseBas('def text d { content = "a\nb\\N\\R\\T\\U0041" }');
  assert.equal(dquote.get('d').props.content, 'a\nb\\N\\R\\T\\U0041');
  const trailing = parseBas('def text u { content = "abc\\');
  assert.equal(trailing.get('u').props.content, '');
});

test('supports short 0x hex, #RRGGBBAA, rgb(), and rgba() colors', () => {
  const elements = parseBas([
    'def text c0 { color = 0x0 }',
    'def text c1 { color = 0xfff }',
    'def text c2 { color = #11223344 }',
    'def text c3 { color = rgb(255, 0, 128) }',
    'def text c4 { color = rgba(300, -10, 12.6, 0.5) }',
    'def path p { fillColor = 0xAbC borderColor = rgba(10, 20, 30, 0.8) strokeColor = rgb(1, 2, 3) }'
  ].join('\n'));
  assert.equal(elements.get('c0').props.color, 0x000000);
  assert.equal(elements.get('c1').props.color, 0x000fff);
  assert.equal(elements.get('c2').props.color, 0x112233);
  assert.equal(elements.get('c3').props.color, 0xff0080);
  assert.equal(elements.get('c4').props.color, (255 << 16) | 13);
  assert.equal(elements.get('p').props.fillColor, 0x000abc);
  assert.equal(elements.get('p').props.borderColor, (10 << 16) | (20 << 8) | 30);
});

test('parses length expressions, p/h units, unary signs, unquoted fonts, booleans, viewBox and aliases', () => {
  const elements = parseBas([
    'def text t { x = 50% - 20 y = 50%-20px',
    '  fontSize = 24P duration = 0.1H rotateX = 45DEG fontFamily = Microsoft YaHei',
    '  bold = TRUE textShadow = False textAlign = CENTER',
    '  text = "alias" content = "real" textAlpha = 0.2 alpha = 0.8 }',
    'def text t2 { x = - 50 y = 10p fontFamily = sans-serif bold = "1" textShadow = "0" text = "fromAlias" textAlpha = 0.3 }',
    'def path p { viewBox = "0,0,100,200" width = 100 + 20% height = calc(50% - 20px) borderWidth = 10P }',
    'def button b { content = "aliasBtn" text = "realBtn" }',
    'def button b2 { content = "onlyContent" }'
  ].join('\n'));
  const t = elements.get('t').props;
  assert.deepEqual(t.x, [-20, 0.5]);
  assert.deepEqual(t.y, [-20, 0.5]);
  assert.equal(t.fontSize, 24);
  assert.equal(t.duration, 360000);
  assert.equal(t.rotateX, 45);
  assert.equal(t.fontFamily, 'Microsoft YaHei');
  assert.equal(t.bold, 1);
  assert.equal(t.textShadow, 0);
  assert.equal(t.textAlign, 'center');
  assert.equal(t.content, 'real');
  assert.equal(t.alpha, 0.8);
  const t2 = elements.get('t2').props;
  assert.equal(t2.x, -50);
  assert.equal(t2.y, 10);
  assert.equal(t2.fontFamily, 'sans-serif');
  assert.equal(t2.bold, 1);
  assert.equal(t2.textShadow, 0);
  assert.equal(t2.content, 'fromAlias');
  assert.equal(t2.alpha, 0.3);
  assert.deepEqual(elements.get('p').props.viewBox, [0, 0, 100, 200]);
  assert.deepEqual(elements.get('p').props.width, [100, 0.2]);
  assert.deepEqual(elements.get('p').props.height, [-20, 0.5]);
  assert.equal(elements.get('p').props.borderWidth, 10);
  assert.equal(elements.get('b').props.text, 'realBtn');
  assert.equal(elements.get('b2').props.text, 'onlyContent');

  // Evaluate mixed expression & check canonical/alias ordering when canonical appears first.
  const scene = compile(
    'def text e { x = 50% - 20 y = calc(50% - 20px) content = "first" text = "second" alpha = 0.7 textAlpha = 0.1 } ' +
    'def button btn { width = 200 height = 80 borderRadius = 50% } ' +
    'def path br { borderWidth = 10% } ' +
    'def text sw { strokeWidth = 5% }'
  );
  const frame = new Map(evaluateBas(scene, 0, 960, 540).map(item => [item.id, item]));
  assert.equal(frame.get('e').x, 480 - 10);
  assert.equal(frame.get('e').y, 270 - 10);
  assert.equal(frame.get('e').content, 'first');
  assert.equal(frame.get('e').alpha, 0.7);
  assert.equal(frame.get('btn').borderRadius, 20);
  assert.equal(frame.get('br').borderWidth, 54);
  assert.equal(frame.get('sw').strokeWidth, 27);
});

test('inherits and clamps scaleX/scaleY, culls zero scaleX/scaleY, and handles discrete textAlign', () => {
  const scene = compile([
    'def text p { scaleX = 2 scaleY = -3 }',
    'def text c { parent = p scaleX = 15 scaleY = 10 }',
    'def text zx { scaleX = 0 }',
    'def text zy { parent = p scaleY = 0 }',
    'def text a { textAlign = left duration = 3s } set a { textAlign = RIGHT } 2s'
  ].join('\n'));
  const frame = evaluateBas(scene, 0.5);
  assert.deepEqual(frame.map(i => i.id), ['p', 'c', 'a']);
  const c = frame.find(i => i.id === 'c');
  assert.equal(c.scaleX, 20);
  assert.equal(c.scaleY, -20);
  assert.equal(frame.find(i => i.id === 'a').textAlign, 'right');
});

test('handles def path fillColor/fillAlpha visibility activation and proportional viewBox sizing', () => {
  const scene = compile([
    'def path whiteDefault { fillAlpha = 0.5 }',
    'def path animated { d = "M0 0Z" } set animated { fillColor = #ff0000 } 1s then set animated { fillAlpha = 0 } 1s then set animated { fillColor = #00ff00 } 1s',
    'def path stayedClear { fillAlpha = 0 } set stayedClear { fillColor = #00ff00 } 1s',
    'def path explicitZero { fillColor = #ff0000 fillAlpha = 0 } set explicitZero { fillColor = #00ff00 } 1s',
    'def path wOnly { viewBox = "0 0 200 100" width = 400 }',
    'def text wChild { parent = wOnly x = 100% y = 100% }',
    'def path hOnly { viewBox = "0 0 200 100" height = 50 }',
    'def text hChild { parent = hOnly x = 100% y = 100% }'
  ].join('\n'));
  const at0 = new Map(evaluateBas(scene, 0).map(i => [i.id, i]));
  assert.equal(at0.get('whiteDefault').fillColor, '#ffffff');
  assert.equal(at0.get('whiteDefault').fillAlpha, 0.5);
  assert.equal(at0.get('stayedClear').fillAlpha, 0);
  assert.equal(at0.get('explicitZero').fillAlpha, 0);
  assert.deepEqual([at0.get('wChild').x, at0.get('wChild').y], [400, 200]);
  assert.deepEqual([at0.get('hChild').x, at0.get('hChild').y], [100, 50]);
  const at05 = new Map(evaluateBas(scene, 0.5).map(i => [i.id, i]));
  assert.equal(at05.get('animated').fillAlpha, 0.5);
  const at1 = new Map(evaluateBas(scene, 1).map(i => [i.id, i]));
  assert.equal(at1.get('animated').fillAlpha, 1);
  const at25 = new Map(evaluateBas(scene, 2.5).map(i => [i.id, i]));
  assert.equal(at25.get('animated').fillAlpha, 0);
});

test('supports step-start, step-end, CSS steps modes, and avoids polluting from on parallel t=0 override', () => {
  const stepStart = compile('def text t {} set t { x = 100 } 1s, step-start');
  assert.equal(evaluateBas(stepStart, 0)[0].x, 100);
  assert.equal(evaluateBas(stepStart, 0.99)[0].x, 100);

  const stepEnd = compile('def text t {} set t { x = 100 } 1s, STEP-END');
  assert.equal(evaluateBas(stepEnd, 0)[0].x, 0);
  assert.equal(evaluateBas(stepEnd, 0.99)[0].x, 0);
  assert.equal(evaluateBas(stepEnd, 1)[0].x, 100);

  const jumpStart = compile('def text t {} set t { x = 100 } 1s, steps(4, jump-start)');
  assert.equal(evaluateBas(jumpStart, 0)[0].x, 25);
  assert.equal(evaluateBas(jumpStart, 0.5)[0].x, 75);

  const jumpEnd = compile('def text t {} set t { x = 100 } 1s, steps(4, jump-end)');
  assert.equal(evaluateBas(jumpEnd, 0)[0].x, 0);
  assert.equal(evaluateBas(jumpEnd, 0.5)[0].x, 50);

  const jumpNone = compile('def text t {} set t { x = 300 } 1s, steps(4, jump-none)');
  assert.equal(evaluateBas(jumpNone, 0)[0].x, 0);
  assert.ok(Math.abs(evaluateBas(jumpNone, 0.3)[0].x - 100) < 1e-6);
  assert.ok(Math.abs(evaluateBas(jumpNone, 0.6)[0].x - 200) < 1e-6);
  assert.equal(evaluateBas(jumpNone, 0.9)[0].x, 300);

  const jumpBoth = compile('def text t {} set t { x = 400 } 1s, steps(3, jump-both)');
  assert.equal(evaluateBas(jumpBoth, 0)[0].x, 100);
  assert.equal(evaluateBas(jumpBoth, 0.4)[0].x, 200);
  assert.equal(evaluateBas(jumpBoth, 0.8)[0].x, 300);
  assert.equal(evaluateBas(jumpBoth, 1)[0].x, 400);

  const badJumpNone = compile('def text t {} set t { x = 100 } 1s, steps(1, jump-none)');
  assert.equal(evaluateBas(badJumpNone, 0.5)[0].x, 50);

  // Parallel set at t=0 overriding steps(..., start) must compute `from` from base (0), not 25.
  const override = compile('def text t { x = 0 } { set t { x = 100 } 1s, steps(4, start) } { set t { x = 200 } 1s, linear }');
  assert.equal(evaluateBas(override, 0.5)[0].x, 100);

  // Parallel 0-duration set at t=0 must not pollute `from` of the overriding step at t=0.
  const zeroOverride = compile('def text t { x = 0 } { set t { x = 4 } } { set t { x = 10 } 2s }');
  assert.equal(evaluateBas(zeroOverride, 1)[0].x, 5);

  // Easing lookahead handles spaced cubic-bezier tokens.
  const spacedBezier = compile('def text t {} set t { x = 100 } 1s, cubic-bezier( 0 , 1 , 0 , 1 )');
  assert.ok(Math.abs(evaluateBas(spacedBezier, 0.125)[0].x - 87.5) < 1e-4);
});

test('draws negative zIndex children before their parent and positive children after', () => {
  const scene = compile(
    'def path p { zIndex = 1 } ' +
    'def text neg { parent = p zIndex = -2 } ' +
    'def text neg2 { parent = p zIndex = -1 } ' +
    'def text pos { parent = p zIndex = 0 } ' +
    'def text pos2 { parent = p zIndex = 5 } ' +
    'def text sibling { zIndex = 2 }'
  );
  assert.deepEqual(evaluateBas(scene, 0).map(i => i.id), ['neg', 'neg2', 'p', 'pos', 'pos2', 'sibling']);
});

test('canvas renderer handles generic fonts, textAlign, stroke shadow clearing, proportional path, scaleX/Y and Rx*Ry*Rz', async () => {
  const ops = [];
  class Path2D {
    addPath(path, matrix) { ops.push(['path', matrix.a, matrix.d]); }
    roundRect(x, y, w, h, r) { ops.push(['rect', w, h, r]); }
  }
  const state = { shadowColor: 'none', textAlign: 'start', font: '' };
  const ctx = new Proxy({
    measureText: () => ({ width: 100 })
  }, {
    get: (obj, key) => key in obj ? obj[key] : key in state ? state[key] : ((...args) => {
      ops.push([key, state.shadowColor, state.textAlign, ...args]);
    }),
    set: (obj, key, val) => {
      if (key in state) state[key] = val;
      ops.push(['set:' + key, val]);
      return true;
    }
  });
  let render, result;
  const basBridge = { onRender(fn) { render = fn; }, sendResult(msg) { result = msg; } };
  const canvas = { getContext: () => ctx, toBlob: fn => fn(new Blob()) };
  const source = require('node:fs').readFileSync(require.resolve('../src/danmaku/bas-canvas-renderer'), 'utf8');
  require('node:vm').runInNewContext(source, { document: { getElementById: () => canvas }, window: { basBridge }, Path2D });

  const scene = compile([
    'def text t { content = "L1\\nL2" fontFamily = "Noto Sans, sans-serif, monospace" textAlign = center strokeWidth = 2 textShadow = true }',
    'def text tr { content = "R" textAlign = right }',
    'def path p { viewBox = "0 0 200 100" width = 400 }',
    'def text s { scale = 2 scaleX = 1.5 scaleY = -0.5 rotateX = 30 rotateY = 20 rotateZ = 10 }'
  ].join('\n'));
  await render({ width: 1920, height: 1080, drawList: evaluateBas(scene, 0, 1920, 1080), format: 'png' });
  assert.equal(result.error, undefined);

  const fonts = ops.filter(([op]) => op === 'set:font').map(([, v]) => v);
  assert.equal(fonts[0], '25px "Noto Sans", sans-serif, monospace, "Microsoft YaHei", sans-serif');

  const strokes = ops.filter(([op]) => op === 'strokeText');
  const fills = ops.filter(([op]) => op === 'fillText');
  assert.equal(strokes[0][1], 'rgba(0,0,0,0.8)');
  assert.equal(strokes[0][2], 'center');
  assert.equal(strokes[0][4], 50);
  assert.equal(strokes[1][1], 'rgba(0,0,0,0.8)');
  assert.equal(fills[0][1], 'transparent');
  assert.equal(fills[0][4], 50);
  assert.equal(fills[1][1], 'transparent');
  assert.equal(fills[2][2], 'right');
  assert.equal(fills[2][4], 100);

  assert.deepEqual(ops.find(([op]) => op === 'path'), ['path', 2, 2]);
  assert.deepEqual(ops.filter(([op]) => op === 'scale').at(-1).slice(3), [3, -1]);

  const rad = Math.PI / 180;
  const cx = Math.cos(30 * rad), sx = Math.sin(30 * rad);
  const cy = Math.cos(20 * rad), sy = Math.sin(20 * rad);
  const cz = Math.cos(10 * rad), sz = Math.sin(10 * rad);
  const mat = ops.find(([op]) => op === 'transform').slice(3);
  const expected = [cy * cz, sz * cx + cz * sy * sx, -cy * sz, cz * cx - sz * sy * sx, 0, 0];
  for (let i = 0; i < 6; i++) assert.ok(Math.abs(mat[i] - expected[i]) < 1e-12);
});
