const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (entity, name) => {
    if (name[0] !== '#') return XML_ENTITIES[name];
    const value = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return value > 0 && value <= 0x10FFFF && !(value >= 0xD800 && value <= 0xDFFF)
      ? String.fromCodePoint(value) : '\uFFFD';
  });
}

function escapeAssText(text) {
  // A second backslash would still let libass interpret the N in a literal "\N".
  // A zero-width word joiner separates the literal slash from any following tag.
  return text.replaceAll('\\', '\\\u2060').replace(/[{}]/g, '\\$&').replace(/\r\n|\r|\n/g, '\\N');
}

function readEvent(tag, height) {
  for (const [, key, quoted, singleQuoted] of tag.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (key !== 'p') continue;
    const [time, mode, size, color] = decodeEntities(quoted ?? singleQuoted).split(',');
    const start = Math.round(Number(time) * 100);
    const type = Number(mode);
    if (!time.trim() || !Number.isSafeInteger(start) || start < 0 || ![1, 2, 3, 4, 5].includes(type)) return;
    const pixels = Math.round(Number(size));
    const fontSize = Math.min(height, Number.isSafeInteger(pixels) && pixels > 0 ? pixels : 25);
    const value = Number(color);
    const rgb = color?.trim() && Number.isInteger(value) && value >= 0 && value <= 0xFFFFFF ? value : 0xFFFFFF;
    return { start, type, fontSize, rgb, text: '' };
  }
}

function readComments(xml, height) {
  const comments = [];
  // Scan markup so a <d> written inside a comment or CDATA is never read as an event.
  const markup = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/g;
  let event;
  let offset = 0;
  for (const match of xml.matchAll(markup)) {
    const tag = match[0];
    if (event) event.text += decodeEntities(xml.slice(offset, match.index));
    offset = match.index + tag.length;
    if (match[1] !== undefined) {
      if (event) event.text += match[1];
    } else if (/^<d\s/.test(tag) && !tag.endsWith('/>')) {
      event = readEvent(tag, height);
    } else if (/^<\/d\s*>$/.test(tag) && event) {
      if (event.text.trim()) comments.push(event);
      event = undefined;
    }
  }
  return comments.sort((left, right) => left.start - right.start);
}

function timestamp(centiseconds) {
  const pair = value => String(value).padStart(2, '0');
  return `${Math.floor(centiseconds / 360000)}:${pair(Math.floor(centiseconds / 6000) % 60)}:${pair(Math.floor(centiseconds / 100) % 60)}.${pair(centiseconds % 100)}`;
}

function xmlToAss(xml, { width = 1920, height = 1080, duration = Infinity } = {}) {
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes', 'WrapStyle: 2', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Microsoft YaHei,25,&H00FFFFFF,&H000000FF,&H00172024,&H64000000,-1,0,0,0,100,100,0,0,1,2,0,7,0,0,0,1',
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  const comments = readComments(xml, height);
  const rowHeight = Math.min(height, comments.reduce((size, comment) => Math.max(size, comment.fontSize + 6), 31));
  const rowCount = Math.max(1, Math.floor(height / rowHeight));
  const tracks = { scroll: [], top: [], bottom: [] };
  const videoEnd = Math.round(duration * 100);
  for (const { start, type, fontSize, rgb, text } of comments) {
    if (start >= videoEnd) break;
    const scrolling = type <= 3;
    const rows = scrolling ? tracks.scroll : type === 4 ? tracks.bottom : tracks.top;
    let row = rows.findIndex(end => end <= start);
    if (row === -1) row = rows.length;
    if (row >= rowCount) continue;
    const lifetime = scrolling ? 800 : 400;
    const end = Math.min(start + lifetime, videoEnd);
    rows[row] = end;
    const inset = row * rowHeight + Math.min(3, Math.floor(rowHeight / 2));
    let placement;
    if (scrolling) {
      // Estimate the width in ems, including wide CJK glyphs, to clear the left edge.
      const extent = text.length * fontSize;
      const timing = end < start + lifetime ? `,0,${lifetime * 10}` : '';
      placement = `\\an7\\move(${width},${inset},${-extent},${inset}${timing})`;
    } else {
      const bottom = type === 4;
      placement = `\\an${bottom ? 2 : 8}\\pos(${Math.round(width / 2)},${bottom ? height - inset : inset})`;
    }
    const color = (rgb & 255) << 16 | (rgb & 0xFF00) | rgb >>> 16;
    const bgr = color.toString(16).toUpperCase().padStart(6, '0');
    lines.push(`Dialogue: 0,${timestamp(start)},${timestamp(end)},Default,,0,0,0,,{${placement}\\c&H${bgr}&\\fs${fontSize}}${escapeAssText(text)}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { xmlToAss };
