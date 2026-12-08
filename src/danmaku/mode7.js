const STAGE_WIDTH = 672;
const STAGE_HEIGHT = 438;
const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?`;
const ALPHA_RANGE = new RegExp(`^(${NUMBER})\\s*-\\s*(${NUMBER})$`, 'i');
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function numberField(value, fallback) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function enabled(value) {
  if (typeof value === 'string') value = value.toLowerCase();
  return value !== false && value !== 0 && value !== '0' && value !== 'false';
}

function parsePath(value) {
  if (typeof value !== 'string') return [];
  const path = value.trim();
  if (!/^[mM]/.test(path)) return [];
  const pair = new RegExp(`\\s*(?:l\\s*)?(${NUMBER})[\\s,]+(${NUMBER})\\s*,?\\s*`, 'iy');
  pair.lastIndex = 1;
  const points = [];
  while (pair.lastIndex < path.length) {
    const match = pair.exec(path);
    if (!match) return [];
    const point = [Number(match[1]), Number(match[2])];
    if (!point.every(Number.isFinite)) return [];
    points.push(point);
  }
  return points.length >= 2 ? points : [];
}

function parsePayload(source) {
  const json = source.trim();
  if (!json.startsWith('[')) return;
  // Match complete strings first: a literal ",]" in the caption is not a trailing comma.
  const clean = json.replace(/"(?:\\[\s\S]|[^"\\])*"|,\s*(?=\])/g, token =>
    token[0] === ',' ? '' : token.replace(/[\x00-\x1f]/g, char =>
      '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
  let fields;
  try {
    fields = JSON.parse(clean);
  } catch {
    return;
  }
  const [x, y, alpha, life, text, rotZ, rotY, endX, endY, duration, delay, outline, font, linear, path] = fields;
  const first = [numberField(x, NaN), numberField(y, NaN)];
  const lifetime = numberField(life, 0);
  if (!first.every(Number.isFinite) || lifetime <= 0 || typeof text !== 'string' || !text.trim()) return;
  const last = [numberField(endX, first[0]), numberField(endY, first[1])];
  const range = typeof alpha === 'string' && ALPHA_RANGE.exec(alpha.trim());
  const from = clamp(numberField(range ? range[1] : alpha, 1), 0, 1);
  const to = range ? clamp(numberField(range[2], 1), 0, 1) : from;
  return {
    first, last, path: parsePath(path), lifetime, text, from, to,
    rotZ: numberField(rotZ, 0), rotY: numberField(rotY, 0),
    duration: numberField(duration, undefined), delay: numberField(delay, 0),
    outline: enabled(outline), linear: enabled(linear),
    font: typeof font === 'string' ? font.replace(/[{}\\\r\n]/g, '').trim() : ''
  };
}

function scalePath({ first, last, path }, width, height, scale) {
  const points = path.length >= 2 ? path : [first, last];
  const coordinates = points.flat();
  const relative = coordinates.every(v => Math.abs(v) <= 1) ||
    (coordinates.some(v => !Number.isInteger(v)) && coordinates.every(v => Math.abs(v) <= 2));
  const offsetX = (width - STAGE_WIDTH * scale) / 2;
  const offsetY = (height - STAGE_HEIGHT * scale) / 2;
  return points.map(([x, y]) => [
    x * (relative ? STAGE_WIDTH : 1) * scale + offsetX,
    y * (relative ? STAGE_HEIGHT : 1) * scale + offsetY
  ]);
}

function rotationTags(rotZ, rotY) {
  const wrap = angle => 180 - (((180 - angle) % 360) + 360) % 360;
  const z = wrap(rotZ);
  const y = wrap(rotY);
  let angles = [0, -y, -z];
  if (z && y) {
    const rad = Math.PI / 180;
    const sy = Math.sin(y * rad), cy = Math.cos(y * rad);
    const sz = Math.sin(z * rad), cz = Math.cos(z * rad);
    angles = [Math.asin(clamp(sy * sz, -1, 1)), Math.atan2(-sy * cz, cy), Math.atan2(-cy * sz, cz)]
      .map(angle => angle / rad);
  }
  return angles.map((angle, i) => {
    const rounded = Number(angle.toFixed(2));
    return rounded ? `\\fr${'xyz'[i]}${rounded}` : '';
  }).join('');
}

function between(a, b, t) {
  return a.map((value, i) => value + (b[i] - value) * t);
}

function position(point) {
  return point.map(Math.round).join(',');
}

function renderMode7(comment, { width, height, opacity, videoEnd, remaining }, escapeAssText) {
  const parsed = parsePayload(comment.text);
  if (!parsed) return;
  const { lifetime, linear, from, to } = parsed;
  const lifeCs = Math.round(lifetime * 100);
  const start = comment.start;
  const end = Math.min(start + lifeCs, videoEnd);
  if (end <= start || !Number.isSafeInteger(lifeCs) || !Number.isSafeInteger(end)) return;
  const lifeMs = Math.round(lifetime * 1000);
  if (!Number.isSafeInteger(lifeMs)) return;
  const scale = Math.min(width / STAGE_WIDTH, height / STAGE_HEIGHT);
  const points = scalePath(parsed, width, height, scale);
  const first = points[0], last = points.at(-1);
  const lengths = points.slice(1).map(([x, y], i) => Math.hypot(x - points[i][0], y - points[i][1]));
  const distance = lengths.reduce((sum, length) => sum + length, 0);
  if (!Number.isFinite(distance)) return;
  const delay = clamp(Math.round(parsed.delay), 0, lifeMs);
  const duration = Math.max(0, Math.round(parsed.duration ?? (distance ? 500 : 0)));
  const finish = delay + duration;
  let style = `\\fs${Math.max(1, Math.round(comment.fontSize * scale))}${rotationTags(parsed.rotZ, parsed.rotY)}`;
  if (!parsed.outline) style += '\\bord0\\shad0';
  if (parsed.font && parsed.font !== 'Microsoft YaHei') style += '\\fn' + parsed.font;
  const text = escapeAssText(parsed.text).replaceAll('/n', '\\N');

  function alphaAt(ms) {
    const alpha = from + (to - from) * clamp(ms / lifeMs, 0, 1);
    return Math.round((1 - alpha * opacity) * 255).toString(16).toUpperCase().padStart(2, '0');
  }

  function tags(placement, t1, t2) {
    const a = alphaAt(t1), b = alphaAt(t2);
    const fade = a === b ? '' : `\\t(0,${t2 - t1},\\alpha&H${b}&)`;
    return `\\an7${placement}${style}\\alpha&H${a}&${fade}`;
  }

  const segments = [];
  function straight() {
    const clip = finish > lifeMs && finish > 0x7fffffff;
    const xy1 = position(first);
    const xy2 = position(clip ? between(first, last, (lifeMs - delay) / duration) : last);
    let placement;
    if (xy1 === xy2 || delay === lifeMs) placement = `\\pos(${xy1})`;
    else if (duration > 0) placement = `\\move(${xy1},${xy2},${delay},${clip ? lifeMs : finish})`;
    else if (!delay || remaining < 2) placement = `\\pos(${xy2})`;
    else {
      addSegment(0, delay, first, first);
      addSegment(delay, lifeMs, last, last);
      return { end, text, segments };
    }
    return { end, text, segments: [{ start, end, tags: tags(placement, 0, lifeMs) }] };
  }

  const toCs = ms => Math.min(lifeCs, Math.round(ms / 10));
  function addSegment(t1, t2, a, b) {
    const beginCs = start + toCs(t1);
    const endCs = start + toCs(t2);
    const visibleEnd = Math.min(end, endCs);
    if (visibleEnd <= beginCs) return;
    // ASS event times are centiseconds. Use the emitted interval for both the move and the fade.
    const visibleB = visibleEnd === endCs ? b : between(a, b, (visibleEnd - beginCs) / (endCs - beginCs));
    const xy1 = position(a), xy2 = position(visibleB);
    const placement = xy1 === xy2 ? `\\pos(${xy1})` : `\\move(${xy1},${xy2})`;
    segments.push({ start: beginCs, end: visibleEnd, tags: tags(placement, (beginCs - start) * 10, (visibleEnd - start) * 10) });
  }

  if (!distance || !duration || delay === lifeMs || (points.length === 2 && linear) || remaining < 2) return straight();

  addSegment(0, delay, first, first);
  const visibleFinish = Math.min(finish, lifeMs);
  const edges = [];
  let covered = 0, edgeStart = delay, total = 0;
  for (const [index, length] of lengths.entries()) {
    covered += length;
    const edgeEnd = delay + duration * (covered / distance);
    const visibleEnd = Math.min(edgeEnd, visibleFinish);
    const visibleMs = visibleEnd - edgeStart;
    if (visibleMs > 0) {
      // A clipped edge still follows its original timing and easing curve.
      const fraction = visibleMs / (edgeEnd - edgeStart);
      const count = linear ? 1 : Math.min(clamp(Math.ceil(Math.sqrt(length / 6) * fraction), 1, 24),
        Math.max(1, Math.floor(visibleMs / 40)));
      edges.push({ index, start: edgeStart, end: visibleEnd, fraction, count });
      total += count;
    }
    if (edgeEnd >= visibleFinish) break;
    edgeStart = edgeEnd;
  }

  // Spread the event budget over visible pieces, including the exact cutoff point.
  const limit = Math.min(total, 64 - Number(delay > 0) - Number(finish < lifeMs));
  let edgeIndex = 0, skippedPieces = 0;
  let previousTime = delay, previousPoint = first;
  for (let i = 1; i <= limit; i++) {
    const piece = Math.round(i * total / limit);
    while (piece > skippedPieces + edges[edgeIndex].count) {
      skippedPieces += edges[edgeIndex++].count;
    }
    const edge = edges[edgeIndex];
    const u = (piece - skippedPieces) / edge.count;
    const time = u === 1 ? edge.end : edge.start + u * (edge.end - edge.start);
    // Coalesce samples that share an ASS timestamp, preserving the visible endpoint.
    if (i < limit && (toCs(time) === toCs(previousTime) || toCs(time) === toCs(visibleFinish))) continue;
    const t = u * edge.fraction;
    const point = t === 1 ? points[edge.index + 1] : between(points[edge.index], points[edge.index + 1], linear ? t : t * (2 - t));
    addSegment(previousTime, time, previousPoint, point);
    previousTime = time;
    previousPoint = point;
  }
  addSegment(finish, lifeMs, last, last);
  return segments.length > remaining ? straight() : { end, text, segments };
}

module.exports = { renderMode7 };
