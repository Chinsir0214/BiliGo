const { renderMode7 } = require('./mode7');

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const REFERENCE_HEIGHT = 1080;
const MODE7_LINE_BUDGET = 20000;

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

function readEvent(tag, modes, ticksPerSecond) {
  for (const [, key, quoted, singleQuoted] of tag.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (key !== 'p') continue;
    const [time, mode, size, color] = decodeEntities(quoted ?? singleQuoted).split(',');
    const start = Math.round(Number(time) * ticksPerSecond);
    const type = Number(mode);
    if (!time.trim() || !Number.isSafeInteger(start) || start < 0 || !modes.includes(type)) return;
    const pixels = Math.round(Number(size));
    const fontSize = Number.isSafeInteger(pixels) && pixels > 0 ? pixels : 25;
    const value = Number(color);
    const rgb = color?.trim() && Number.isInteger(value) && value >= 0 && value <= 0xFFFFFF ? value : 0xFFFFFF;
    return { start, type, fontSize, rgb, text: '' };
  }
}

function* readDanmakuComments(xml, modes = [1, 2, 3, 4, 5, 6, 7], ticksPerSecond = 100) {
  let order = 0;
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
      event = readEvent(tag, modes, ticksPerSecond);
    } else if (/^<\/d\s*>$/.test(tag) && event) {
      if (event.text.trim()) yield { ...event, order: order++ };
      event = undefined;
    }
  }
}

function timestamp(centiseconds) {
  const pair = value => String(value).padStart(2, '0');
  return `${Math.floor(centiseconds / 360000)}:${pair(Math.floor(centiseconds / 6000) % 60)}:${pair(Math.floor(centiseconds / 100) % 60)}.${pair(centiseconds % 100)}`;
}

function textWidth(lines, size) {
  let longest = 0;
  for (const line of lines) {
    let ems = 0;
    for (const char of line) ems += char <= '\x7f' ? 0.5 : 1;
    longest = Math.max(longest, ems);
  }
  return Math.ceil(longest * size);
}

function previewPoint(starts, ends) {
  ends.sort((a, b) => a - b);
  let finished = 0;
  let peak = 0;
  let time = 0;
  for (const [index, start] of starts.entries()) {
    while (ends[finished] <= start) finished++;
    const active = index + 1 - finished;
    if (active > peak) {
      peak = active;
      // All active comments remain on screen until the earliest end.
      time = (start + ends[finished]) / 200;
    }
  }
  return time;
}

function compileDanmaku(xml, {
  width = 1920, height = REFERENCE_HEIGHT, duration = Infinity,
  displayArea = 0.5, fontSize = 36, opacity = 0.8, scrollDuration = 9, ycbcrMatrix
} = {}) {
  const scale = height / REFERENCE_HEIGHT;
  const baseSize = Math.max(1, Math.round(fontSize * scale));
  const alpha = Math.round((1 - opacity) * 255).toString(16).toUpperCase().padStart(2, '0');
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes', 'WrapStyle: 2', ...(ycbcrMatrix ? [`YCbCr Matrix: ${ycbcrMatrix}`] : []), '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,Microsoft YaHei,${baseSize},&H${alpha}FFFFFF,&H${alpha}0000FF,&H${alpha}172024,&H64000000,-1,0,0,0,100,100,0,0,1,2,0,7,0,0,0,1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  // Allocate rows in 1080p units so rounding at the output resolution cannot change capacity.
  const rowHeight = Math.max(1, fontSize);
  const fixedRowCount = Math.max(0, Math.floor(REFERENCE_HEIGHT * displayArea / rowHeight));
  const scrollArea = Math.min(1, displayArea * 2);
  const scrollRowCount = Math.max(0, Math.floor(REFERENCE_HEIGHT * scrollArea / rowHeight));
  function marginForRows(count) {
    const freeHeight = height - Math.round(count * rowHeight * scale);
    return Math.min(3, Math.floor(Math.min(freeHeight, rowHeight * scale) / 2));
  }
  const fixedMargin = marginForRows(fixedRowCount);
  const scrollMargin = marginForRows(scrollRowCount);
  const tracks = {
    scroll: Array(scrollRowCount).fill(null),
    reverse: Array(scrollRowCount).fill(null),
    top: Array(fixedRowCount).fill(null),
    bottom: Array(fixedRowCount).fill(null)
  };
  const gap = Math.max(16, Math.round(baseSize * 0.8));
  const starts = [];
  const ends = [];
  const events = [];
  function addEvent(layer, order, start, end, tags, text) {
    events.push({ start, order, line: `Dialogue: ${layer},${timestamp(start)},${timestamp(end)},Default,,0,0,0,,{${tags}}${text}` });
  }
  const videoEnd = Math.round(duration * 100);
  let remaining = MODE7_LINE_BUDGET;
  const comments = [...readDanmakuComments(xml)].sort((left, right) => left.start - right.start);
  for (const comment of comments) {
    const { start, type, fontSize: sourceSize, rgb, text, order } = comment;
    if (start >= videoEnd) break;
    const color = (rgb & 255) << 16 | (rgb & 0xFF00) | rgb >>> 16;
    const bgr = color.toString(16).toUpperCase().padStart(6, '0');
    if (type === 7) {
      const advanced = renderMode7(comment, { width, height, opacity, videoEnd, remaining }, escapeAssText);
      if (!advanced) continue;
      starts.push(start);
      ends.push(advanced.end);
      remaining -= advanced.segments.length;
      for (const segment of advanced.segments) {
        addEvent(1, order, segment.start, segment.end, segment.tags + `\\c&H${bgr}&`, advanced.text);
      }
      continue;
    }
    const referenceSize = fontSize * sourceSize / 25;
    const size = Math.max(1, Math.round(referenceSize * scale));
    const textLines = text.split(/\r\n|\r|\n/);
    const span = Math.ceil(sourceSize * textLines.length / 25);
    const textHeight = size * textLines.length;
    if (textHeight > height) continue;
    const scrolling = type <= 3 || type === 6;
    const rows = type === 6 ? tracks.reverse : scrolling ? tracks.scroll : type === 4 ? tracks.bottom : tracks.top;
    const lifetime = scrolling ? Math.round(scrollDuration * 100) : 400;
    const extent = scrolling ? textWidth(textLines, size) : 0;
    const speed = (width + extent) / lifetime; // pixels per centisecond
    function fits(previous) {
      if (!previous || previous.end <= start) return true;
      if (!scrolling) return false;
      return start >= previous.start + (previous.extent + gap) / previous.speed
        && start >= previous.end - (width - gap) / speed;
    }
    let row = 0;
    while (row + span <= rows.length && !rows.slice(row, row + span).every(fits)) row++;
    if (row + span > rows.length) continue;
    const end = Math.min(start + lifetime, videoEnd);
    rows.fill({ start, end: start + lifetime, extent, speed }, row, row + span);
    starts.push(start);
    ends.push(end);
    const margin = scrolling ? scrollMargin : fixedMargin;
    const inset = Math.min(Math.round(row * rowHeight * scale) + margin, height - textHeight);
    let placement;
    if (scrolling) {
      const timing = end < start + lifetime ? `,0,${lifetime * 10}` : '';
      const from = type === 6 ? -extent : width;
      const to = type === 6 ? width : -extent;
      placement = `\\an7\\move(${from},${inset},${to},${inset}${timing})`;
    } else {
      const bottom = type === 4;
      placement = `\\an${bottom ? 2 : 8}\\pos(${Math.round(width / 2)},${bottom ? height - inset : inset})`;
    }
    addEvent(0, order, start, end, `${placement}\\c&H${bgr}&\\fs${size}`, escapeAssText(text));
  }
  // A path may start its next segment alongside another comment. Break ties in XML order.
  events.sort((a, b) => a.start - b.start || a.order - b.order);
  for (const event of events) lines.push(event.line);
  const previewTime = previewPoint(starts, ends);
  return { ass: lines.join('\n') + '\n', duration: Number.isFinite(duration) ? duration : (ends.at(-1) || 0) / 100, previewTime };
}

function xmlToAss(xml, options) {
  return compileDanmaku(xml, options).ass;
}

module.exports = { compileDanmaku, xmlToAss, readDanmakuComments };
