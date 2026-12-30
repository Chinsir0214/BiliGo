const assert = require('node:assert/strict');
const test = require('node:test');
const { MIXIN_KEY_ENC_TAB, mixinKeyFromUrls, signWbiParams, createWbiSigner } = require('../src/resource/wbi');
const { decodeDmWebView, decodeDmSeg, serializeDanmakuXml } = require('../src/download/danmaku-proto');
const { xmlToAss } = require('../src/danmaku/xml-to-ass');

const imgUrl = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png?op=1';
const subUrl = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png';
const mixin = 'ea1db124af3c7062474693fa704f4ff8';

test('derives the WBI mixin and exactly signs a sorted, filtered, percent-encoded query', () => {
  assert.deepEqual([...MIXIN_KEY_ENC_TAB].sort((a, b) => a - b), Array.from({ length: 64 }, (_, i) => i));
  assert.equal(mixinKeyFromUrls(imgUrl, subUrl), mixin);
  assert.equal(mixinKeyFromUrls('invalid', subUrl), null);
  assert.equal(mixinKeyFromUrls('https://i.test/a.png', 'https://i.test/b.png'), null);
  for (const length of [32, 58]) {
    const shortImg = 'https://i.test/' + 'a'.repeat(length / 2) + '.png';
    const shortSub = 'https://i.test/' + 'b'.repeat(length / 2) + '.png';
    assert.equal(mixinKeyFromUrls(shortImg, shortSub), null);
  }
  const params = { wts: 1, w_rid: 'old', b: '弹幕&', missing: undefined, count: 0, a: "hi !'()*there", blank: null };
  assert.equal(signWbiParams(params, mixin, 1702204169),
    'a=hi%20there&b=%E5%BC%B9%E5%B9%95%26&count=0&wts=1702204169&w_rid=a697bbe23286d9ec7b5a7f01d6fe63dc');
});

test('caches logged-out WBI keys until invalidation or expiry and retries invalid responses', async () => {
  const nav = 'https://api.bilibili.com/x/web-interface/nav';
  const signal = new AbortController().signal;
  let calls = 0, clock = 0;
  const signer = createWbiSigner({
    now: () => clock, ttlMs: 100,
    cookieHeader: url => { assert.equal(url, nav); return 'session=1'; },
    requestJson: async (url, headers, options) => {
      assert.equal(url, nav);
      assert.deepEqual(headers, { Referer: 'https://www.bilibili.com/', Cookie: 'session=1' });
      assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
      calls++;
      return calls === 1 ? { code: -1 } : { code: -101, data: { wbi_img: { img_url: imgUrl, sub_url: subUrl } } };
    }
  });
  assert.equal(await signer.getMixinKey(signal), null);
  assert.equal(await signer.getMixinKey(signal), mixin);
  clock = 99;
  assert.equal(await signer.getMixinKey(signal), mixin);
  assert.equal(calls, 2);
  clock = 100;
  assert.equal(await signer.getMixinKey(signal), mixin);
  assert.equal(calls, 3);
  signer.invalidate();
  assert.equal(await signer.getMixinKey(signal), mixin);
  assert.equal(calls, 4);
});

function varint(number) {
  let n = BigInt.asUintN(64, BigInt(number));
  const bytes = [];
  while (n >= 128n) {
    bytes.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  return Buffer.from([...bytes, Number(n)]);
}

const integer = (field, n) => Buffer.concat([varint(field * 8), varint(n)]);
function data(field, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}
const message = (field, ...parts) => data(field, Buffer.concat(parts));

test('reads view configuration and repeated special DMs while skipping unknown protobuf fields', () => {
  const reply = Buffer.concat([
    integer(1, -3), message(4, integer(1, 120000), integer(2, 8), data(22, 'unknown')),
    data(6, 'https://test.invalid/一.bin'), integer(8, 9000000000), data(6, 'special2'),
    integer(21, 888), varint(22 * 8 + 1), Buffer.alloc(8, 0xff), varint(23 * 8 + 5), Buffer.alloc(4, 0xff)
  ]);
  assert.deepEqual(decodeDmWebView(reply), { state: -3, pageSize: 120000, total: 8,
    count: 9000000000, specialDms: ['https://test.invalid/一.bin', 'special2'] });
  assert.deepEqual(decodeDmWebView(message(4)), { state: 0, pageSize: 360000, total: 0, count: 0, specialDms: [] });
  assert.throws(() => decodeDmWebView(Buffer.alloc(0)));
});

const emptyElem = { id: 0n, progress: 0, mode: 0, fontsize: 0, color: 0, midHash: '', content: '',
  ctime: 0n, weight: 0, pool: 0, idStr: '', attr: 0 };
const bigId = 9007199254740993n;

test('keeps precise 64-bit element fields, modes 1 through 9 and proto3 defaults', () => {
  const elements = Array.from({ length: 9 }, (_, i) => message(1, integer(1, bigId + BigInt(i)),
    integer(2, 1234), integer(3, i + 1), integer(4, 25), integer(5, 0xffaabbcc), data(6, 'hash'), data(7, '🙂'),
    integer(8, bigId), integer(9, 10), data(10, 'action'), integer(11, 2), data(12, 'dmid'), integer(13, 7), integer(22, 18)));
  const reply = decodeDmSeg(Buffer.concat([...elements, message(1), integer(2, 1), data(23, 'unused')]));
  assert.equal(reply.state, 1);
  assert.deepEqual(reply.elems, [...elements.map((_, i) => ({ id: bigId + BigInt(i), progress: 1234, mode: i + 1,
    fontsize: 25, color: 0xffaabbcc, midHash: 'hash', content: '🙂', ctime: bigId,
    weight: 10, pool: 2, idStr: 'dmid', attr: 7 })), emptyElem]);
  assert.deepEqual(decodeDmSeg(Buffer.alloc(0)), { state: 0, elems: [] });
});

test('rejects invalid wire types, overlong varints and truncated fixed or length-delimited fields', () => {
  for (const bad of [
    Buffer.from('{'), Buffer.from('<'), Buffer.from([14]), Buffer.from([15]), Buffer.from([0]),
    Buffer.from([8, 0x80]), Buffer.alloc(11, 0x80), Buffer.from([8, ...Array(9).fill(0xff), 2]),
    Buffer.from([18, 20, 1]), Buffer.from([9, 0]), Buffer.from([13, 0]), message(1, Buffer.from([10, 1]))
  ]) {
    assert.throws(() => decodeDmSeg(bad));
  }
  assert.throws(() => decodeDmWebView(message(4, Buffer.from([8, 0x80]))));
});

test('deduplicates segment boundaries and stably orders equal times using exact bigint IDs and ctimes', () => {
  const elem = { ...emptyElem, progress: 500, mode: 1 };
  const first = { ...elem, id: bigId, idStr: 'a', ctime: 4n, content: 'a' };
  const elems = [first,
    { ...elem, id: bigId + 1n, content: 'b' }, { ...elem, id: bigId, idStr: 'c', ctime: 1n, content: 'c' },
    { ...first, content: 'duplicate idStr' }, { ...elem, id: bigId + 1n, content: 'duplicate id' },
    { ...elem, progress: 0, content: 'first' }, { ...elem, content: 'hash fallback' }, { ...elem, content: 'hash fallback' },
    { ...first, idStr: 'tie', content: 'tie' }];
  const xml = serializeDanmakuXml({ cid: 123, state: 2, elems }).toString('utf8');
  assert.deepEqual([...xml.matchAll(/<d p="[^"]+">([^<]+)<\/d>/g)].map(m => m[1]),
    ['first', 'hash fallback', 'c', 'a', 'tie', 'b']);
  assert.ok(xml.includes('<chatid>123</chatid><mission>0</mission><maxlimit>6</maxlimit><state>2</state>'));
  assert.ok(xml.includes('0.5,1,0,0,0,0,,9007199254740994,0'));
});

test('cleans XML 1.0 characters, preserves text quotes and whitespace and caps the UTF-8 byte length', () => {
  const elem = { ...emptyElem, progress: 1, mode: 7, fontsize: 25, color: -1, ctime: 3n, pool: 2, weight: 9,
    midHash: ',<"\'&>', idStr: 'I,D', content: '["🙂&<>"]\t\n\r\0\x08\x0b\x0c\x0e\x1f\ufffe\uffff\ud800a\udc00' };
  const input = { cid: 42, elems: [elem] };
  const bytes = serializeDanmakuXml(input);
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(bytes.toString(), '<?xml version="1.0" encoding="UTF-8"?><i><chatserver>chat.bilibili.com</chatserver>' +
    '<chatid>42</chatid><mission>0</mission><maxlimit>1</maxlimit><state>0</state><real_name>0</real_name><source>k-v</source>' +
    '<d p="0.001,7,25,4294967295,3,2,&lt;&quot;&apos;&amp;&gt;,ID,9">["🙂&amp;&lt;&gt;"]\t\n\ra</d></i>');
  assert.deepEqual(serializeDanmakuXml({ ...input, maxBytes: bytes.length }), bytes);
  assert.throws(() => serializeDanmakuXml({ ...input, maxBytes: bytes.length - 1 }), /弹幕响应解压后过大/);
});

test('carries reverse and advanced positioned, rotated and path comments from the wire into ASS', () => {
  const comment = (id, mode, content) => message(1, integer(1, id), integer(3, mode), integer(4, 25), data(7, content));
  const reply = Buffer.concat([
    comment(1, 6, 'reverse'),
    comment(2, 7, JSON.stringify([10, 20, 1, 1, 'position', 45])),
    comment(3, 7, JSON.stringify([0, 0, 1, 1, 'path', 0, 0, 0, 0, 1000, 0, 1, '', 1, 'M10,10 L40,10 40,50']))
  ]);
  const bytes = serializeDanmakuXml({ cid: 123, elems: decodeDmSeg(reply).elems });
  const events = xmlToAss(bytes.toString('utf8'), { width: 672, height: 438 }).split('\n').filter(s => s.startsWith('Dialogue:'));
  assert.equal(events.length, 4);
  assert.match(events[0], /^Dialogue: 0,.*\\move\(-\d+,0,672,0\).*\}reverse$/);
  assert.match(events[1], /^Dialogue: 1,.*\\pos\(10,20\).*\\frz-45\b.*\}position$/);
  assert.match(events[2], /\\move\(10,10,40,10\).*\}path$/);
  assert.match(events[3], /\\move\(40,10,40,50\).*\}path$/);
});

test('preserves nonzero attr, sorts string IDs numerically and distinguishes anonymous styles', () => {
  const elem = { ...emptyElem, content: 'same' };
  const xml = serializeDanmakuXml({ cid: 1, elems: [
    { ...elem, idStr: '10' }, { ...elem, idStr: '2', attr: 5 },
    elem, { ...elem, color: 1 }, { ...elem, pool: 1 }, { ...elem, fontsize: 1 }
  ] }).toString();
  assert.match(xml, /<maxlimit>6<\/maxlimit>/);
  assert.match(xml, /,,2,0" attr="5">same<\/d><d p="[^"]+,,10,0">/);
});

test('coalesces WBI requests and retries after a shared rejection', async () => {
  let attempts = 0;
  const signer = createWbiSigner({ cookieHeader: () => '', requestJson: async () => {
    if (++attempts === 1) throw new Error('offline');
    return { data: { wbi_img: { img_url: imgUrl, sub_url: subUrl } } };
  } });
  const pair = () => Promise.all([signer.getMixinKey(), signer.getMixinKey()]);
  await assert.rejects(pair(), /offline/);
  assert.deepEqual(await pair(), [mixin, mixin]);
  assert.equal(attempts, 2);
});

test('cancelling one WBI waiter leaves the request alive until the last waiter exits', async () => {
  const first = new AbortController(), second = new AbortController();
  const requests = [];
  const signer = createWbiSigner({ cookieHeader: () => '', requestJson: (_, __, { signal }) => {
    requests.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  const a = signer.getMixinKey(first.signal), b = signer.getMixinKey(second.signal);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].aborted, false);
  second.abort();
  await assert.rejects(b, { name: 'AbortError' });
  assert.equal(requests[0].aborted, true);
});
