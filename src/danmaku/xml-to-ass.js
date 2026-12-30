const { renderMode7, inferMode7Stage } = require('./mode7');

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
  let parts;
  let attr;
  for (const [, key, quoted, singleQuoted] of tag.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (key === 'p') parts = decodeEntities(quoted ?? singleQuoted).split(',');
    if (key === 'attr') attr = decodeEntities(quoted ?? singleQuoted);
  }
  if (!parts) return;
  const [time, mode, size, color, created, pool, midHash = '', dmid = '', weight] = parts;
  const startMs = Number(time) * 1000;
  const start = Math.round(Number(time) * ticksPerSecond);
  const type = Number(mode);
  if (!time.trim() || !Number.isSafeInteger(start) || startMs < 0 || !modes.includes(type)) return;
  const pixels = Math.round(Number(size));
  const fontSize = Number.isSafeInteger(pixels) && pixels > 0 ? pixels : 25;
  const value = Number(color);
  const rgb = color?.trim() && Number.isSafeInteger(value) && value >= 0 ? value & 0xFFFFFF : 0xFFFFFF;
  return { start, startMs, type, fontSize, rgb, color: rgb, ctime: Number(created) || 0,
    pool: Number(pool) || 0, midHash, dmid, weight: Number(weight) || 0,
    attr: Number(attr ?? parts[9]) | 0, text: '' };
}

function priority({ pool, attr }) {
  return pool === 1 || (attr & 1) ? 2 : (attr & 4) ? 1 : 0;
}

const compareIds = new Intl.Collator('en', { numeric: true }).compare;
function compareComments(a, b) {
  return a.startMs - b.startMs || priority(b) - priority(a) || compareIds(a.dmid, b.dmid)
    || a.ctime - b.ctime || a.order - b.order;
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

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
function advance(char) {
  if (/[\uFE0F\u20E3]|\p{Extended_Pictographic}/u.test(char)) return 1;
  if (/^[ilI1!|.,:;' ]/.test(char)) return 0.35;
  if (/^[MW@#%&]/.test(char)) return 0.92;
  if (/^[A-Z]/.test(char)) return 0.75;
  if (char.codePointAt(0) <= 127) return 0.55;
  return /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\u0080-\u00ff]/u.test(char) ? 0.62 : 1;
}

function textWidth(lines, size, bold, outline) {
  let longest = 0;
  for (const line of lines) {
    let ems = 0;
    for (const { segment } of graphemes.segment(line)) ems += advance(segment);
    longest = Math.max(longest, ems);
  }
  return Math.ceil(longest * size * (bold ? 1.05 : 1) + 2 * outline);
}

// Sweep occupied intervals in the direction of placement. A linear trajectory
// can collide only if separation fails at entry or at the previous exit.
function findSlot(active, item, low, high, fromBottom, width, gap, overlap) {
  const { start, height, speed } = item;
  if (high - low < height) return;
  const conflicts = [];
  for (const prev of active) {
    if (prev.bottom <= low || prev.top >= high) continue;
    if (speed && start >= prev.start + (prev.extent + gap) / prev.speed
      && start >= prev.end - (width - gap) / speed) continue;
    conflicts.push(prev);
  }
  conflicts.sort(fromBottom ? (a, b) => b.bottom - a.bottom : (a, b) => a.top - b.top);
  let cursor = fromBottom ? high : low;
  for (const prev of conflicts) {
    if (fromBottom ? cursor - height >= prev.bottom : cursor + height <= prev.top) break;
    cursor = fromBottom ? Math.min(cursor, prev.top) : Math.max(cursor, prev.bottom);
  }
  const top = fromBottom ? cursor - height : cursor;
  if (top >= low && top + height <= high) return top;
  if (overlap) return minRightRow(conflicts, item, low, high - height, fromBottom, width);
}

// Each occupied box blocks a contiguous range of candidate top pixels.
// Binary-search the lowest tolerable right edge, sweeping all ranges together
// so a tall comment pays for every row it intersects, including stacked items.
function minRightRow(conflicts, { start, speed, height }, low, last, fromBottom, width) {
  const edges = [];
  const costs = [];
  for (const prev of conflicts) {
    const right = speed ? width + prev.extent - (start - prev.start) * prev.speed : prev.end;
    const first = Math.max(low, prev.top - height + 1);
    const after = Math.min(last + 1, prev.bottom);
    edges.push({ row: first, right, delta: prev.count }, { row: after, right, delta: -prev.count });
    costs.push(right);
  }
  edges.sort((a, b) => a.row - b.row);
  costs.sort((a, b) => a - b);
  let left = 0, right = costs.length - 1, best;
  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    let blocked = 0, count = 0, least = Infinity;
    for (let i = 0; i < edges.length - 1; i++) {
      const edge = edges[i];
      count += edge.delta;
      if (edge.right > costs[mid]) blocked += edge.delta;
      const next = edges[i + 1].row;
      if (blocked || edge.row === next || count > least || (count === least && !fromBottom)) continue;
      best = fromBottom ? next - 1 : edge.row;
      least = count;
    }
    if (least === Infinity) left = mid + 1;
    else right = mid - 1;
  }
  return best;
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
  displayArea = 0.5, fontSize = 36, opacity = 0.8, scrollDuration, ycbcrMatrix,
  speedMode, speedFactor, preventShade = false, allowOverlap = false,
  mergeDuplicates = false, maxDensity = 0, blockedTypes = [],
  fontFamily = 'Microsoft YaHei', bold = true, shadow = 0, outlineWidth
} = {}) {
  const scale = Math.min(width, height) / REFERENCE_HEIGHT;
  const outline = outlineWidth ?? Math.max(1, +(2 * scale).toFixed(2));
  const family = fontFamily.replace(/[,\r\n]/g, '').trim() || 'Microsoft YaHei';
  const adaptive = speedMode === 'auto' || (!speedMode && scrollDuration == null && speedFactor != null);
  const baseMs = Math.min(9000, Math.max(4000, Math.round(3800 * width / 682)));
  const factor = Math.min(1.6, Math.max(0.4, speedFactor ?? 1));
  const scrollTime = adaptive ? Math.round(baseMs / factor / 10) : Math.round((scrollDuration ?? 9) * 100);
  const baseSize = Math.max(1, Math.round(fontSize * scale));
  const alpha = Math.round((1 - opacity) * 255).toString(16).toUpperCase().padStart(2, '0');
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes', 'WrapStyle: 2', ...(ycbcrMatrix ? [`YCbCr Matrix: ${ycbcrMatrix}`] : []), '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${family},${baseSize},&H${alpha}FFFFFF,&H${alpha}0000FF,&H${alpha}172024,&H64000000,${bold ? -1 : 0},0,0,0,100,100,0,0,1,${outline},${shadow},7,0,0,0,1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  const tracks = { scroll: [], reverse: [], fixed: [] };
  const area = Math.round(height * displayArea);
  const blocked = new Set(blockedTypes);
  const lastSeen = new Map();
  const densityEnds = [];
  const gap = Math.max(16, Math.round(baseSize * 0.8));
  const starts = [];
  const ends = [];
  const events = [];
  function addEvent(layer, order, start, end, tags, text) {
    events.push({ start, order, line: `Dialogue: ${layer},${timestamp(start)},${timestamp(end)},Default,,0,0,0,,{${tags}}${text}` });
  }
  const videoEnd = Math.round(duration * 100);
  let remaining = MODE7_LINE_BUDGET;
  const comments = [...readDanmakuComments(xml)].sort(compareComments);
  const mode7Stage = inferMode7Stage(comments);
  for (const [order, comment] of comments.entries()) {
    const { start, type, fontSize: sourceSize, rgb, text } = comment;
    if (start >= videoEnd) break;
    const kind = type <= 3 ? 'scroll' : type === 4 ? 'bottom' : type === 5 ? 'top' : type === 6 ? 'reverse' : 'special';
    if (blocked.has(kind) || (blocked.has('color') && rgb !== 0xFFFFFF)) continue;
    const color = (rgb & 255) << 16 | (rgb & 0xFF00) | rgb >>> 16;
    const bgr = color.toString(16).toUpperCase().padStart(6, '0');
    if (type === 7) {
      const advanced = renderMode7(comment, { width, height, opacity, videoEnd, remaining, ...mode7Stage }, escapeAssText);
      if (!advanced) continue;
      starts.push(start);
      ends.push(advanced.end);
      remaining -= advanced.segments.length;
      for (const segment of advanced.segments) {
        addEvent(1, order, segment.start, segment.end, segment.tags + `\\c&H${bgr}&`, advanced.text);
      }
      continue;
    }
    const rank = priority(comment);
    if (maxDensity && rank < 2) {
      while (densityEnds.length && densityEnds[0] <= start) densityEnds.shift();
      if (rank === 0 && densityEnds.length >= maxDensity) continue;
    }
    const key = mergeDuplicates && rank < 2 ? text.trim().toLowerCase() : '';
    if (key && comment.startMs - lastSeen.get(key) < 5000) continue;
    const size = Math.max(1, Math.round(fontSize * sourceSize / 25 * scale));
    const textLines = text.split(/\r\n|\r|\n/);
    const scrolling = type <= 3 || type === 6;
    const bottom = type === 4;
    const lifetime = scrolling ? scrollTime : 400;
    const extent = textWidth(textLines, size, bold, outline);
    const percent = scrolling ? 100 : Math.min(100, Math.max(0.000001, Math.floor(width * 96e6 / extent) / 1e6));
    const textHeight = Math.ceil(Math.round(size * 1.15) * textLines.length * percent / 100);
    const speed = scrolling ? (width + extent) / lifetime : 0;
    const limit = preventShade && comment.pool !== 1 ? Math.round(height * 0.85) : height;
    const track = scrolling ? kind : 'fixed';
    const active = tracks[track] = tracks[track].filter(prev => prev.end > start);
    const item = { start, end: start + lifetime, extent, speed, height: textHeight };
    const margin = scrolling ? 0 : Math.min(3, Math.max(0, area - textHeight));
    const low = bottom ? Math.max(0, limit - area) : margin;
    const high = bottom ? limit - margin : Math.min(limit, area);
    const inset = findSlot(active, item, low, high, bottom, width, gap, allowOverlap || rank === 2);
    if (inset === undefined) continue;
    const end = Math.min(start + lifetime, videoEnd);
    // Stacked comments starting together in the same box have identical exit
    // times. The widest one bounds every entry check and right-edge cost.
    const stack = active.find(prev => prev.start === start && prev.top === inset && prev.height === textHeight);
    if (stack) {
      stack.count++;
      if (extent > stack.extent) Object.assign(stack, { extent, speed });
    } else {
      active.push({ ...item, count: 1, top: inset, bottom: inset + textHeight });
    }
    if (key) lastSeen.set(key, comment.startMs);
    if (maxDensity && rank < 2) {
      densityEnds.push(end);
      densityEnds.sort((a, b) => a - b);
      if (densityEnds.length > maxDensity) densityEnds.shift();
    }
    starts.push(start);
    ends.push(end);
    let placement;
    if (scrolling) {
      const timing = end < start + lifetime ? `,0,${lifetime * 10}` : '';
      const from = type === 6 ? -extent : width;
      const to = type === 6 ? width : -extent;
      placement = `\\an7\\move(${from},${inset},${to},${inset}${timing})`;
    } else {
      placement = `\\an${bottom ? 2 : 8}\\pos(${Math.round(width / 2)},${bottom ? inset + textHeight : inset})`;
    }
    if (percent < 100) placement += `\\fscx${percent}\\fscy${percent}`;
    addEvent(0, order, start, end, `${placement}\\c&H${bgr}&\\fs${size}`, escapeAssText(text));
  }
  // A path may start its next segment alongside another comment. Break ties in sorted comment order.
  events.sort((a, b) => a.start - b.start || a.order - b.order);
  for (const event of events) lines.push(event.line);
  const previewTime = previewPoint(starts, ends);
  return { ass: lines.join('\n') + '\n', duration: Number.isFinite(duration) ? duration : (ends.at(-1) || 0) / 100, previewTime };
}

function xmlToAss(xml, options) {
  return compileDanmaku(xml, options).ass;
}

module.exports = { compileDanmaku, xmlToAss, readDanmakuComments };
