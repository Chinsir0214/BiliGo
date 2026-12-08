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
  assert.deepEqual(frame.map(item => item.id), ['child', 'parent']);
  const [child, parent] = frame;
  assert.deepEqual([child.x, child.y, child.scale, child.alpha, child.rotateZ], [60, 17.5, 1, 0.2, 40]);
  assert.equal(child.fillColor, '#00a1d6');
  assert.equal(parent.fillAlpha, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(frame)), frame.map(item => ({ ...item })));
  const cycle = compile('def text a { parent = b } def text b { parent = a } def text c { parent = missing }');
  assert.deepEqual(evaluateBas(cycle, 0).map(item => item.id), ['a', 'b', 'c']);
  const ordered = compileBas([{ startMs: 0, content: 'def text z {} def text a {}' }, { startMs: 0, content: 'def text b {}' }]);
  assert.deepEqual(evaluateBas(ordered, 0).map(item => item.id), ['z', 'a', 'b']);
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
