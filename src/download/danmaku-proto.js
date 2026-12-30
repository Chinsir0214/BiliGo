const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

// Yield varints and length-delimited values. Neither reply uses fixed-width fields.
function* fields(bytes) {
  let offset = 0;
  function readVarint() {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      if (offset === bytes.length) throw new Error('截断的弹幕 Protobuf varint');
      const byte = bytes[offset++];
      if (i === 9 && byte > 1) throw new Error('弹幕 Protobuf varint 超过 64 位');
      value |= BigInt(byte & 0x7f) << BigInt(7 * i);
      if (byte < 0x80) return value;
    }
  }

  function take(length) {
    if (length > bytes.length - offset) throw new Error('截断的弹幕 Protobuf 字段');
    const start = offset;
    offset += length;
    return bytes.subarray(start, offset);
  }

  while (offset < bytes.length) {
    const tag = readVarint();
    if (tag < 8n || tag > 0xffffffffn) throw new Error('无效的弹幕 Protobuf 字段编号');
    const field = Number(tag >> 3n);
    switch (Number(tag & 7n)) {
      case 0: yield [field, readVarint()]; break;
      case 1: take(8); break;
      case 2: yield [field, take(Number(readVarint()))]; break;
      case 5: take(4); break;
      default: throw new Error('无效的弹幕 Protobuf wire type');
    }
  }
}

function decodeDmWebView(buffer) {
  if (!buffer.length) throw new Error('弹幕 Protobuf view 为空');
  const view = { state: 0, pageSize: 360000, total: 0, count: 0, specialDms: [] };
  for (const [field, value] of fields(buffer)) {
    if (typeof value === 'bigint') {
      if (field === 1) view.state = Number(BigInt.asIntN(32, value));
      if (field === 8) view.count = Number(BigInt.asIntN(64, value));
    } else if (field === 4) {
      for (const [key, n] of fields(value)) {
        if (typeof n !== 'bigint') continue;
        if (key === 1) view.pageSize = Number(BigInt.asIntN(64, n));
        if (key === 2) view.total = Number(BigInt.asIntN(64, n));
      }
    } else if (field === 6) {
      view.specialDms.push(utf8.decode(value));
    }
  }
  return view;
}

const elemInts = { 2: 'progress', 3: 'mode', 4: 'fontsize', 9: 'weight', 11: 'pool', 13: 'attr' };
const elemStrings = { 6: 'midHash', 7: 'content', 12: 'idStr' };

function decodeElem(bytes) {
  const elem = { id: 0n, progress: 0, mode: 0, fontsize: 0, color: 0, midHash: '', content: '',
    ctime: 0n, weight: 0, pool: 0, idStr: '', attr: 0 };
  for (const [field, value] of fields(bytes)) {
    if (typeof value === 'bigint') {
      if (field === 1) elem.id = BigInt.asIntN(64, value);
      else if (field === 8) elem.ctime = BigInt.asIntN(64, value);
      else if (field === 5) elem.color = Number(BigInt.asUintN(32, value));
      else if (elemInts[field]) elem[elemInts[field]] = Number(BigInt.asIntN(32, value));
    } else if (elemStrings[field]) {
      elem[elemStrings[field]] = utf8.decode(value);
    }
  }
  return elem;
}

function decodeDmSeg(buffer) {
  const reply = { state: 0, elems: [] };
  for (const [field, value] of fields(buffer)) {
    if (field === 1 && typeof value !== 'bigint') reply.elems.push(decodeElem(value));
    if (field === 2 && typeof value === 'bigint') reply.state = Number(BigInt.asIntN(32, value));
  }
  return reply;
}

function xmlText(value) {
  // In Unicode mode surrogate code points match only unpaired UTF-16 units.
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function safeAttr(value) {
  return xmlText(value).replaceAll(',', '').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function compareBigInt(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIds(a, b) {
  const x = String(a.id || a.idStr || 0);
  const y = String(b.id || b.idStr || 0);
  const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
  if (xn !== yn) return xn ? -1 : 1;
  return (xn ? x.length - y.length : 0) || compareBigInt(x, y);
}

function serializeDanmakuXml({ cid, state = 0, elems, maxBytes }) {
  const seen = new Set();
  const sorted = elems.filter(elem => {
    const key = elem.idStr || (elem.id !== 0n ? elem.id.toString() :
      JSON.stringify([elem.progress, elem.mode, String(elem.ctime), elem.midHash, elem.content, elem.color, elem.fontsize, elem.pool]));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.progress - b.progress || compareIds(a, b) || compareBigInt(a.ctime, b.ctime));

  const parts = [];
  let size = 0;
  function append(xml) {
    size += Buffer.byteLength(xml, 'utf8');
    if (size > maxBytes) throw new Error('弹幕响应解压后过大');
    parts.push(xml);
  }
  append('<?xml version="1.0" encoding="UTF-8"?><i><chatserver>chat.bilibili.com</chatserver>' +
    `<chatid>${xmlText(cid)}</chatid><mission>0</mission><maxlimit>${sorted.length}</maxlimit>` +
    `<state>${xmlText(state)}</state><real_name>0</real_name><source>k-v</source>`);
  for (const elem of sorted) {
    const p = [elem.progress / 1000, elem.mode, elem.fontsize, elem.color >>> 0, elem.ctime, elem.pool,
      safeAttr(elem.midHash), safeAttr(elem.idStr || elem.id), elem.weight].join(',');
    const attr = elem.attr | 0;
    append(`<d p="${p}"${attr ? ` attr="${attr}"` : ''}>${xmlText(elem.content)}</d>`);
  }
  append('</i>');
  return Buffer.from(parts.join(''), 'utf8');
}

module.exports = { decodeDmWebView, decodeDmSeg, serializeDanmakuXml };
