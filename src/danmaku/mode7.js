const STAGE_WIDTH = 672;
const STAGE_HEIGHT = 438;
const HTML5_STAGE_WIDTH = 1080;
const HTML5_STAGE_HEIGHT = 608;
const FULLHD_STAGE_WIDTH = 1920;
const FULLHD_STAGE_HEIGHT = 1080;
const HTML5_EPOCH_SEC = 1514764800; // 2018-01-01T00:00:00Z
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
  const token = new RegExp('([mlhvzqtcsa])|(' + NUMBER + ')', 'iy');
  const arity = { M: 2, L: 2, H: 1, V: 1, Z: 0, Q: 4, T: 2, C: 6, S: 4, A: 7 };
  const points = [];
  let current = [0, 0], origin, control, previous, command, cursor = 0;
  function next() {
    while (cursor < path.length && /[\s,]/.test(path[cursor])) cursor++;
    token.lastIndex = cursor;
    const match = token.exec(path);
    if (match) cursor = token.lastIndex;
    return match;
  }
  function nextFlag() {
    while (cursor < path.length && /[\s,]/.test(path[cursor])) cursor++;
    const flag = path[cursor];
    if (flag !== '0' && flag !== '1') return null;
    cursor++;
    return Number(flag);
  }
  while (cursor < path.length) {
    if (points.length >= 4096) return [];
    const match = next();
    if (!match) return [];
    if (match[1]) command = match[1];
    if (!command) return [];
    const op = command.toUpperCase();
    const args = match[1] ? [] : [Number(match[2])];
    while (args.length < arity[op]) {
      if (op === 'A' && (args.length === 3 || args.length === 4)) {
        const flag = nextFlag();
        if (flag === null) return [];
        args.push(flag);
      } else {
        const number = next()?.[2];
        if (!number) return [];
        args.push(Number(number));
      }
    }
    if (!args.every(Number.isFinite)) return [];
    const relative = op !== command;
    const at = i => args[i] + (relative ? current[i % 2] : 0);
    const pair = i => [at(i), at(i + 1)];
    let end;
    if (op === 'Z') { end = origin; command = null; }
    else if (op === 'H') end = [at(0), current[1]];
    else if (op === 'V') end = [current[0], args[0] + (relative ? current[1] : 0)];
    else if (op === 'A') end = [args[5] + (relative ? current[0] : 0), args[6] + (relative ? current[1] : 0)];
    else end = pair(args.length - 2);
    if (op === 'M') { origin = end; command = relative ? 'l' : 'L'; }
    if ('QTCS'.includes(op)) {
      const cubic = 'CS'.includes(op);
      const reflect = (cubic ? 'CS' : 'QT').includes(previous);
      const a = op === 'Q' || op === 'C' ? pair(0) :
        reflect ? current.map((v, i) => 2 * v - control[i]) : current;
      const b = cubic ? pair(args.length - 4) : end;
      control = cubic ? b : a;
      // Bound the chord error by sampling more densely at high curvature.
      const bend = (p, q, r) => Math.hypot(...p.map((v, i) => v - 2 * q[i] + r[i]));
      const steps = clamp(Math.ceil(Math.sqrt(Math.max(bend(current, a, b), bend(a, b, end)))), 16, 64);
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        const left = between(between(current, a, t), between(a, b, t), t);
        const right = between(between(a, b, t), between(b, end, t), t);
        points.push(cubic ? between(left, right, t) : left);
      }
    } else if (op === 'A') {
      let [rx, ry, xAxisRotation, largeArcFlag, sweepFlag] = args;
      if (rx !== 0 && ry !== 0 && (current[0] !== end[0] || current[1] !== end[1])) {
        rx = Math.abs(rx);
        ry = Math.abs(ry);
        const phi = xAxisRotation * Math.PI / 180;
        const cos = Math.cos(phi), sin = Math.sin(phi);
        const dx = (current[0] - end[0]) / 2;
        const dy = (current[1] - end[1]) / 2;
        const x1p = cos * dx + sin * dy;
        const y1p = -sin * dx + cos * dy;
        const x1p2 = x1p * x1p, y1p2 = y1p * y1p;
        let rx2 = rx * rx, ry2 = ry * ry;
        const lambda = x1p2 / rx2 + y1p2 / ry2;
        if (lambda > 1 && Number.isFinite(lambda)) {
          const scale = Math.sqrt(lambda);
          rx *= scale;
          ry *= scale;
          rx2 = rx * rx;
          ry2 = ry * ry;
        }
        const den = rx2 * y1p2 + ry2 * x1p2;
        if (den > 0 && Number.isFinite(den) && Number.isFinite(rx2) && Number.isFinite(ry2)) {
          const num = Math.max(0, rx2 * ry2 - den);
          const factor = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(num / den);
          const cxp = factor * rx * y1p / ry;
          const cyp = factor * -ry * x1p / rx;
          const cx = cos * cxp - sin * cyp + (current[0] + end[0]) / 2;
          const cy = sin * cxp + cos * cyp + (current[1] + end[1]) / 2;
          const angle = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
          const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
          let deltaTheta = angle(
            (x1p - cxp) / rx, (y1p - cyp) / ry,
            (-x1p - cxp) / rx, (-y1p - cyp) / ry
          );
          if (!sweepFlag && deltaTheta > 0) deltaTheta -= 2 * Math.PI;
          else if (sweepFlag && deltaTheta < 0) deltaTheta += 2 * Math.PI;
          if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(theta1) && Number.isFinite(deltaTheta)) {
            const steps = clamp(Math.ceil(Math.abs(deltaTheta) * Math.max(rx, ry) / 12), 16, 64);
            for (let k = 1; k < steps; k++) {
              if (points.length >= 4096) return [];
              const theta = theta1 + deltaTheta * (k / steps);
              const ex = rx * Math.cos(theta), ey = ry * Math.sin(theta);
              points.push([cx + cos * ex - sin * ey, cy + sin * ex + cos * ey]);
            }
          }
        }
      }
    }
    if (op === 'M' && points.length === 1) points[0] = end;
    else points.push(end);
    current = end;
    previous = op;
  }
  return points.length >= 2 ? points : [];
}

function normalizeString(content, singleQuoted) {
  let out = '"';
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\\') {
      if (i + 1 >= content.length) {
        out += '\\\\';
        break;
      }
      const next = content[i + 1];
      if (next === "'") {
        out += "'";
        i++;
      } else if (next === '"') {
        out += '\\"';
        i++;
      } else if ('\\/bfnrt'.includes(next)) {
        out += '\\' + next;
        i++;
      } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(content.slice(i + 2, i + 6))) {
        out += content.slice(i, i + 6);
        i += 5;
      } else {
        out += '\\\\';
      }
    } else if (singleQuoted && ch === '"') {
      out += '\\"';
    } else if (ch < '\x20') {
      out += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
    } else {
      out += ch;
    }
  }
  return out + '"';
}

function normalizeCode(segment) {
  let out = segment
    .replace(/(?<=[\[,:\s]|^)(?:[+-]?Infinity|undefined|NaN)(?=[,\]\s]|$)/g, 'null')
    .replace(/(?<=[\[,:\s]|^)\+(?=\d|\.\d)/g, '')
    .replace(/(?<=[\[,:\s+-]|^)\.(\d)/g, '0.$1')
    .replace(/(\d)\.(?=[,\]\seE]|$)/g, '$1.0')
    .replace(/(?:,\s*)+\]/g, ']');
  let prev;
  do {
    prev = out;
    out = out.replace(/\[\s*,/g, '[null,').replace(/,\s*,/g, ',null,');
  } while (out !== prev);
  return out;
}

function normalizeJson(json) {
  let out = '';
  let i = 0;
  while (i < json.length) {
    const ch = json[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < json.length && json[j] !== ch) {
        j += json[j] === '\\' ? 2 : 1;
      }
      if (j >= json.length) return '';
      out += normalizeString(json.slice(i + 1, j), ch === "'");
      i = j + 1;
    } else {
      let j = i;
      while (j < json.length && json[j] !== '"' && json[j] !== "'") j++;
      out += normalizeCode(json.slice(i, j));
      i = j;
    }
  }
  return out;
}

function parsePayload(source) {
  const json = source.trim();
  if (!json.startsWith('[')) return;
  const clean = normalizeJson(json);
  let fields;
  try {
    fields = JSON.parse(clean);
  } catch {
    return;
  }
  const [x, y, alpha, life, text, rotZ, rotY, endX, endY, duration, delay, outline, font, linear, path] = fields;
  const first = [numberField(x, NaN), numberField(y, NaN)];
  const lifetime = numberField(life, 0);
  const caption = typeof text === 'number' && Number.isFinite(text) ? String(text) : text;
  if (!first.every(Number.isFinite) || lifetime <= 0 || typeof caption !== 'string' || !caption.trim()) return;
  const last = [numberField(endX, first[0]), numberField(endY, first[1])];
  const range = typeof alpha === 'string' && ALPHA_RANGE.exec(alpha.trim());
  const from = clamp(numberField(range ? range[1] : alpha, 1), 0, 1);
  const to = range ? clamp(numberField(range[2], 1), 0, 1) : from;
  return {
    authored: !!range || numberField(alpha, null) !== null, first, last, path: parsePath(path), lifetime, text: caption, from, to,
    rotZ: numberField(rotZ, 0), rotY: numberField(rotY, 0),
    duration: numberField(duration, undefined), delay: numberField(delay, 0),
    outline: enabled(outline), linear: enabled(linear),
    font: typeof font === 'string'
      ? font.replace(/[{}\\\r\n]/g, '').split(',').map(part => part.replace(/["']/g, '').trim()).find(Boolean) || ''
      : ''
  };
}

function isRelativeCoordinates(points) {
  const coordinates = points.flat();
  return coordinates.every(v => Math.abs(v) <= 1) ||
    (coordinates.some(v => !Number.isInteger(v)) && coordinates.every(v => Math.abs(v) <= 4));
}

function inferMode7Stage(comments) {
  const xs = [];
  const ys = [];
  let hasModernCtime = false;
  for (const comment of comments) {
    if (comment.type !== 7) continue;
    const parsed = parsePayload(comment.text);
    if (!parsed) continue;
    const points = parsed.path.length >= 2 ? parsed.path : [parsed.first, parsed.last];
    if (isRelativeCoordinates(points)) continue;
    const modern = (comment.ctime || 0) >= HTML5_EPOCH_SEC;
    for (const [x, y] of points) {
      if (x >= 0 && x <= 4096 && y >= 0 && y <= 4096) {
        xs.push(x);
        ys.push(y);
        if (modern && y > STAGE_HEIGHT) hasModernCtime = true;
      }
    }
  }
  const exceedsClassic = xs.some(x => x > STAGE_WIDTH) || (hasModernCtime && ys.some(y => y > STAGE_HEIGHT));
  if (!exceedsClassic) return { stageWidth: STAGE_WIDTH, stageHeight: STAGE_HEIGHT };
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  const p90X = xs[Math.floor((xs.length - 1) * 0.9)];
  const p90Y = ys[Math.floor((ys.length - 1) * 0.9)];
  if (p90X > 1350 || p90Y > 760) {
    return { stageWidth: FULLHD_STAGE_WIDTH, stageHeight: FULLHD_STAGE_HEIGHT };
  }
  return { stageWidth: HTML5_STAGE_WIDTH, stageHeight: HTML5_STAGE_HEIGHT };
}

function scalePath({ first, last, path }, width, height, scale, stageWidth = STAGE_WIDTH, stageHeight = STAGE_HEIGHT) {
  const points = path.length >= 2 ? path : [first, last];
  if (isRelativeCoordinates(points)) return points.map(([x, y]) => [x * width, y * height]);
  const offsetX = (width - stageWidth * scale) / 2;
  const offsetY = (height - stageHeight * scale) / 2;
  return points.map(([x, y]) => [
    x * scale + offsetX,
    y * scale + offsetY
  ]);
}

function rotationTags(rotZ, rotY) {
  const wrap = angle => 180 - (((180 - angle) % 360) + 360) % 360;
  const z = wrap(rotZ);
  const y = wrap(rotY);
  let angles = [0, y, -z];
  if (z && y) {
    const rad = Math.PI / 180;
    const sy = Math.sin(y * rad), cy = Math.cos(y * rad);
    const sz = Math.sin(z * rad), cz = Math.cos(z * rad);
    angles = Math.abs(sy * sz) === 1
      ? [-sy * sz * 90, y, 0]
      : [Math.asin(clamp(-sy * sz, -1, 1)), Math.atan2(sy * cz, cy), Math.atan2(-cy * sz, cz)]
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

function renderMode7(comment, { width, height, opacity, videoEnd, remaining, stageWidth = STAGE_WIDTH, stageHeight = STAGE_HEIGHT }, escapeAssText) {
  const parsed = parsePayload(comment.text);
  if (!parsed) return;
  const { lifetime, linear, from, to } = parsed;
  const lifeCs = Math.round(lifetime * 100);
  const start = comment.start;
  const end = Math.min(start + lifeCs, videoEnd);
  if (end <= start || !Number.isSafeInteger(end)) return;
  const lifeMs = Math.round(lifetime * 1000);
  if (!Number.isSafeInteger(lifeMs)) return;
  const scale = Math.min(width / stageWidth, height / stageHeight);
  const points = scalePath(parsed, width, height, scale, stageWidth, stageHeight);
  const first = points[0], last = points.at(-1);
  const lengths = points.slice(1).map(([x, y], i) => Math.hypot(x - points[i][0], y - points[i][1]));
  const distance = lengths.reduce((sum, length) => sum + length, 0);
  if (!Number.isFinite(distance)) return;
  const delay = Math.min(Math.round(parsed.delay), lifeMs);
  const duration = Math.max(0, Math.round(parsed.duration ?? (distance ? 500 : 0)));
  const finish = delay + duration;
  let style = `\\fs${Math.max(1, Math.round(comment.fontSize * scale))}${rotationTags(parsed.rotZ, parsed.rotY)}`;
  const border = Math.max(1, +(2 * Math.min(width, height) / 1080).toFixed(2));
  style += '\\b0' + (parsed.outline ? `\\3c&H000000&\\bord${border}\\shad${border / 2}` : '\\bord0\\shad0');
  style += '\\fn' + (parsed.font || 'SimHei');
  const text = escapeAssText(parsed.text).replaceAll('/n', '\\N')
    .split('\\N')
    .map(line => line.replace(/^ +| +$/g, spaces => '\\h'.repeat(spaces.length)))
    .join('\\N');

  function alphaAt(ms) {
    const alpha = from + (to - from) * clamp(ms / lifeMs, 0, 1);
    return Math.round((1 - alpha * (parsed.authored ? 1 : opacity)) * 255).toString(16).toUpperCase().padStart(2, '0');
  }

  function tags(placement, t1, t2) {
    const a = alphaAt(t1), b = alphaAt(t2);
    const fade = a === b ? '' : `\\t(0,${t2 - t1},\\alpha&H${b}&)`;
    return `\\an7${placement}${style}\\alpha&H${a}&${fade}`;
  }

  const progress = ms => {
    const t = clamp((ms - delay) / duration, 0, 1);
    return linear ? t : t * (2 - t);
  };
  const segments = [];
  function straight() {
    const clip = finish > lifeMs && finish > 0x7fffffff;
    const xy1 = position(delay < 0 ? duration && finish > 0 ? between(first, last, progress(0)) : last : first);
    const xy2 = position(clip ? between(first, last, (lifeMs - delay) / duration) : last);
    let placement;
    if (xy1 === xy2 || delay === lifeMs) placement = `\\pos(${xy1})`;
    else if (duration > 0) placement = `\\move(${xy1},${xy2},${Math.max(0, delay)},${clip ? lifeMs : finish})`;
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

  if (finish <= 0) return straight();
  if (delay > 0) addSegment(0, delay, first, first);
  const visibleFinish = Math.min(finish, (end - start) * 10);
  const edges = [];
  let covered = 0, edgeStart = delay, total = 0;
  for (const [index, length] of lengths.entries()) {
    const offset = covered;
    covered += length;
    const fraction = covered / distance;
    // Invert ease-out once on the entire arc to find the time of each corner.
    const edgeEnd = delay + duration * (linear ? fraction : fraction / (1 + Math.sqrt(1 - fraction)));
    const start = Math.max(0, edgeStart);
    const visibleEnd = Math.min(edgeEnd, visibleFinish);
    const visibleMs = visibleEnd - start;
    if (visibleMs > 0 && length > 0) {
      const count = linear ? 1 : Math.min(clamp(Math.ceil(Math.sqrt(length / 6)), 1, 24),
        Math.max(1, Math.floor(visibleMs / 40)));
      edges.push({ index, start, end: visibleEnd, offset, length, count });
      total += count;
    }
    if (edgeEnd >= visibleFinish) break;
    edgeStart = edgeEnd;
  }

  // Spread the event budget over visible pieces, including the exact cutoff point.
  const limit = Math.min(total, 64 - Number(delay > 0) - Number(finish < lifeMs));
  let edgeIndex = 0, skippedPieces = 0;
  if (!edges.length) return straight();
  function pointAt(edge, time) {
    const fraction = clamp((distance * progress(time) - edge.offset) / edge.length, 0, 1);
    return between(points[edge.index], points[edge.index + 1], fraction);
  }
  let previousTime = edges[0].start, previousPoint = pointAt(edges[0], previousTime);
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
    const point = pointAt(edge, time);
    addSegment(previousTime, time, previousPoint, point);
    previousTime = time;
    previousPoint = point;
  }
  addSegment(finish, lifeMs, last, last);
  return segments.length > remaining ? straight() : { end, text, segments };
}

module.exports = { renderMode7, inferMode7Stage };
