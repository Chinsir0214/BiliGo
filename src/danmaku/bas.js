const { readDanmakuComments } = require('./xml-to-ass');

const BAS_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const BAS_ID = /^[\p{L}_$][\p{L}\p{N}_$-]*$/u;
const BAS_PATH = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]+$/;
const BAS_UNSIGNED_LENGTH = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:%|px|p)?$/i;
const BAS_SIGNED_LENGTH = /^[+-](?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:%|px|p)?$/i;

function basTokens(source) {
  const tokens = [];
  const lexer = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[\p{L}\p{N}_$.#%+-]+|[^\s]/gu;
  for (const [raw] of source.matchAll(lexer)) {
    if (!/^(?:\s|\/[/*])/.test(raw)) tokens.push(raw);
  }
  return tokens;
}

function basString(raw) {
  if (!raw || raw.length < 2) return;
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || !raw.endsWith(quote)) return;
  let last = raw.length - 2;
  while (raw[last] === '\\') last--;
  if ((raw.length - 2 - last) % 2) return;
  return raw.slice(1, -1).replace(/\\(u[\da-fA-F]{4}|["'\\nrt])/g, (_, char) =>
    char[0] === 'u' ? String.fromCharCode(parseInt(char.slice(1), 16)) :
      ({ n: '\n', t: '\t', r: '\r' })[char] ?? char);
}

function basNumber(raw) {
  if (!BAS_NUMBER.test(raw)) return;
  const value = Number(raw);
  if (Number.isFinite(value)) return value;
}

function basTime(raw) {
  if (!raw) return;
  const plain = basNumber(raw);
  if (plain !== undefined) return plain;
  const negative = raw[0] === '-';
  const unsigned = /^[+-]/.test(raw) ? raw.slice(1) : raw;
  let end = 0, total = 0;
  for (const match of unsigned.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ms|s|m|h)/gyi)) {
    end += match[0].length;
    const unit = match[2].toLowerCase();
    const factor = unit === 'h' ? 3600000 : unit === 'm' ? 60000 : unit === 's' ? 1000 : 1;
    total += Number(match[1]) * factor;
  }
  if (end && end === unsigned.length && Number.isFinite(total)) return negative ? -total : total;
}

function basLength(raw, bounded) {
  if (typeof raw !== 'string') return;
  let expr = raw.trim();
  const calc = /^calc\(([^()]*)\)$/i.exec(expr);
  if (calc) expr = calc[1].trim();
  if (!expr) return;
  const termRegex = /([+-]?)\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(%|px|p)?\s*/gyi;
  let px = 0, percent = 0, count = 0, index = 0;
  while (index < expr.length) {
    termRegex.lastIndex = index;
    const match = termRegex.exec(expr);
    if (!match) return;
    if (count > 0 && !match[1]) return;
    const sign = match[1] === '-' ? -1 : 1;
    const num = Number(match[2]);
    if (!Number.isFinite(num)) return;
    const unit = (match[3] || '').toLowerCase();
    if (unit === '%') percent += sign * num;
    else px += sign * num;
    count++;
    index = termRegex.lastIndex;
  }
  if (!count || !Number.isFinite(px) || !Number.isFinite(percent)) return;
  if (count === 1) {
    if (percent !== 0 || expr.endsWith('%')) {
      const clamped = bounded ? Math.max(0, percent) : percent;
      return clamped + '%';
    }
    return bounded ? Math.min(200, Math.max(0, px)) : px;
  }
  if (bounded) {
    return [Math.min(200, Math.max(0, px)), Math.max(0, percent) / 100];
  }
  return [px, percent / 100];
}

function basDefaults(type) {
  const props = Object.assign(Object.create(null), {
    x: 0, y: 0, anchorX: 0, anchorY: 0, rotateX: 0, rotateY: 0, rotateZ: 0,
    scale: 1, scaleX: 1, scaleY: 1, alpha: 1, zIndex: 0, parent: null, duration: null
  });
  if (type === 'text') return Object.assign(props, {
    strokeWidth: 0, strokeColor: 0, content: '', fontSize: 25, fontFamily: 'SimHei', bold: 0, textShadow: 1, textAlign: 'left', color: 0xffffff
  });
  if (type === 'path') return Object.assign(props, {
    d: '', viewBox: null, width: null, height: null, borderWidth: 0, borderColor: 0xffffff,
    borderAlpha: 1, fillColor: null, fillAlpha: null
  });
  return Object.assign(props, {
    fontFamily: 'Microsoft YaHei', bold: 0, width: null, height: null, borderRadius: null,
    text: '', fontSize: 25, textColor: 0xffffff, textAlpha: 1, fillColor: 0x00a1d6,
    fillAlpha: 1, borderWidth: 0, borderColor: 0xffffff, borderAlpha: 1, duration: 4000
  });
}

function basProperty(key, raw) {
  const value = basString(raw);
  switch (key) {
    case 'content': case 'text': return value;
    case 'fontFamily': {
      const candidate = value ?? (raw.split(/\s+/).every(part => BAS_ID.test(part)) ? raw : '');
      return candidate.replace(/['";{}\\\r\n\x00-\x1f\x7f]/g, '').trim().slice(0, 64) || 'SimHei';
    }
    case 'textAlign': {
      const align = (value ?? raw).toLowerCase();
      return ['left', 'center', 'right'].includes(align) ? align : undefined;
    }
    case 'd': return value && value.length <= 65536 && BAS_PATH.test(value) ? value : '';
    case 'parent': {
      const parent = value ?? raw;
      return parent === 'null' || !BAS_ID.test(parent) ? null : parent;
    }
    case 'viewBox': {
      const parts = value?.trim().split(/[\s,]+/);
      if (parts?.length !== 4) return null;
      const box = parts.map(basNumber);
      return box.every(n => n !== undefined) ? box : null;
    }
    case 'bold': case 'textShadow': {
      const flag = (value ?? raw).toLowerCase();
      if (flag === 'true' || flag === '1') return 1;
      if (flag === 'false' || flag === '0') return 0;
      return;
    }
    case 'duration': {
      const ms = basTime(raw);
      return ms === undefined ? undefined : Math.min(600000, Math.max(1, ms));
    }
    case 'color': case 'textColor': case 'fillColor': case 'borderColor': case 'strokeColor': {
      raw = (value ?? raw).trim();
      if (/^#[\da-f]{3}$/i.test(raw)) raw = raw.replace(/[\da-f]/gi, '$&$&');
      if (/^#[\da-f]{8}$/i.test(raw)) raw = raw.slice(0, 7);
      if (/^#[\da-f]{6}$/i.test(raw)) return Number.parseInt(raw.slice(1), 16);
      if (/^0x[\da-f]{1,6}$/i.test(raw)) return Number.parseInt(raw.slice(2), 16);
      const rgb = /^rgba?\(([^()]+)\)$/i.exec(raw);
      if (rgb) {
        const parts = rgb[1].split(',').map(part => basNumber(part.trim()));
        if ((parts.length === 3 || parts.length === 4) && parts.every(n => n !== undefined)) {
          const clamp = n => Math.max(0, Math.min(255, Math.round(n)));
          return (clamp(parts[0]) << 16) | (clamp(parts[1]) << 8) | clamp(parts[2]);
        }
        return;
      }
      const color = basNumber(raw);
      if (Number.isInteger(color) && color >= 0 && color <= 0xffffff) return color;
      return;
    }
    case 'x': case 'y': case 'width': case 'height': case 'fontSize':
      return basLength(value ?? raw, false);
    case 'rotateX': case 'rotateY': case 'rotateZ': return basNumber(raw.replace(/deg$/i, ''));
    default: {
      if (boundedLengths.has(key)) return basLength(value ?? raw, true);
      const n = basNumber(raw);
      if (n === undefined) return;
      if (key === 'scale') return Math.min(20, Math.max(0, n));
      if (key === 'scaleX' || key === 'scaleY') return Math.min(20, Math.max(-20, n));
      if (key === 'alpha' || key.endsWith('Alpha')) return Math.min(1, Math.max(0, n));
      return n;
    }
  }
}

function cleanBasFields(type, schema, fields) {
  const props = Object.create(null);
  const canonical = new Set();
  for (const [name, raw] of fields) {
    let key = name;
    let isAlias = false;
    if (type === 'text') {
      if (name === 'textColor') key = 'color';
      else if (name === 'text') { key = 'content'; isAlias = true; }
      else if (name === 'textAlpha') { key = 'alpha'; isAlias = true; }
    } else if (type === 'button') {
      if (name === 'color') key = 'textColor';
      else if (name === 'content') { key = 'text'; isAlias = true; }
    }
    if (!Object.hasOwn(schema, key)) continue;
    const value = basProperty(key, raw);
    if (value === undefined) continue;
    if (isAlias && canonical.has(key)) continue;
    if (!isAlias) canonical.add(key);
    props[key] = value;
  }
  return props;
}

function parseBas(source) {
  const elements = new Map();
  if (typeof source !== 'string' || source.length > 262144 || Buffer.byteLength(source) > 262144) return elements;
  const tokens = basTokens(source);
  const animations = new Map();
  let cursor = 0;

  function skipBlock() {
    let depth = 0;
    do {
      const token = tokens[cursor++];
      if (token === '{') depth++;
      if (token === '}') depth--;
    } while (depth && cursor < tokens.length);
  }

  function consumeParen(raw) {
    let depth = 0;
    let steps = 0;
    while (cursor < tokens.length && steps < 64) {
      const t = tokens[cursor++];
      if (t === '{' || t === '}' || t === ';') { cursor--; break; }
      raw += t;
      steps++;
      if (t === '(') {
        depth++;
        if (depth > 8) break;
      } else if (t === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    return raw;
  }

  function fields() {
    if (tokens[cursor] !== '{') return;
    cursor++;
    const result = [];
    while (cursor < tokens.length) {
      const key = tokens[cursor];
      if (key === '}') { cursor++; break; }
      if (key === '{') { skipBlock(); continue; }
      // A new statement can start after a malformed declaration with a missing closing brace.
      if ((key === 'def' || key === 'set' || key === 'then') && tokens[cursor + 1] !== '=') break;
      cursor++;
      if (!BAS_ID.test(key) || tokens[cursor] !== '=') continue;
      cursor++;
      let raw = tokens[cursor];
      if (!raw || ['{', '}', ',', ';', 'def', 'set', 'then'].includes(raw) || tokens[cursor + 1] === '=') continue;
      cursor++;
      if ((raw === '+' || raw === '-') && cursor < tokens.length &&
          !['{', '}', ',', ';', 'def', 'set', 'then'].includes(tokens[cursor]) &&
          tokens[cursor + 1] !== '=') {
        raw += tokens[cursor++];
      }
      if (tokens[cursor] === '(') raw = consumeParen(raw);
      if (key === 'fontFamily' && basString(raw) === undefined) {
        while (cursor < tokens.length && BAS_ID.test(tokens[cursor]) &&
               !['def', 'set', 'then'].includes(tokens[cursor]) && tokens[cursor + 1] !== '=') {
          raw += ' ' + tokens[cursor++];
        }
      } else if (basLengths.has(key) && basString(raw) === undefined) {
        while (cursor < tokens.length) {
          const next = tokens[cursor];
          if ((next === '+' || next === '-') && cursor + 1 < tokens.length &&
              BAS_UNSIGNED_LENGTH.test(tokens[cursor + 1]) && tokens[cursor + 2] !== '=') {
            raw += next + tokens[cursor + 1];
            cursor += 2;
          } else if (BAS_SIGNED_LENGTH.test(next) && tokens[cursor + 1] !== '=') {
            raw += next;
            cursor++;
          } else {
            break;
          }
        }
      }
      if (tokens[cursor] === '{') skipBlock(); // target = seek|av|bangumi { ... }
      else result.push([key, raw]);
    }
    return result;
  }

  function statement(startMs, depth, serial = false) {
    const kind = tokens[cursor++];
    if (kind === '{') {
      if (depth < 32) return group(startMs, depth + 1);
      cursor--;
      skipBlock();
      return startMs;
    }
    if (kind !== 'def' && kind !== 'set') return startMs;
    let type;
    if (kind === 'def') {
      type = tokens[cursor];
      if (!['text', 'path', 'button'].includes(type)) return startMs;
      cursor++;
    }
    const id = tokens[cursor];
    if (!id || !BAS_ID.test(id) || ['def', 'set', 'then'].includes(id)) return startMs;
    cursor++;
    const assignments = fields();
    if (!assignments) return startMs;
    if (kind === 'def') {
      if (!elements.has(id) && elements.size >= 500) return startMs;
      const props = basDefaults(type);
      const overrides = cleanBasFields(type, props, assignments);
      Object.assign(props, overrides);
      if (type === 'path') {
        props.fillAlpha ??= props.fillColor === null ? 0 : 1;
        if (props.fillColor === null && props.fillAlpha != null && props.fillAlpha > 0) {
          props.fillColor = 0xffffff;
        }
      }
      elements.set(id, {
        id, type, props, startMs, steps: [],
        hasExplicitDuration: Object.hasOwn(overrides, 'duration'),
        hasExplicitFillAlpha: Object.hasOwn(overrides, 'fillAlpha')
      });
      return startMs;
    }
    const time = basTime(tokens[cursor]);
    const durationMs = time === undefined ? 0 : Math.min(600000, Math.max(0, time));
    if (time !== undefined) cursor++;
    let easing = 'linear';
    const index = cursor + Number(tokens[cursor] === ',');
    const name = tokens[index];
    const literal = basString(name);
    const lowerName = (literal ?? name)?.toLowerCase();
    if (literal !== undefined || lowerName === 'linear' || lowerName === 'step-start' ||
        lowerName === 'step-end' || basCurves.has(lowerName)) {
      easing = lowerName ?? name;
      cursor = index + 1;
    } else if ((lowerName === 'cubic-bezier' || lowerName === 'steps') && tokens[index + 1] === '(') {
      const close = tokens.slice(index + 2, index + 22).indexOf(')');
      if (close >= 0) {
        cursor = index + 3 + close;
        easing = tokens.slice(index, cursor).join('');
      }
    }
    if (!animations.has(id)) animations.set(id, []);
    const steps = animations.get(id);
    if (steps.length < 200) steps.push({ startMs, durationMs, easing, props: assignments, serial });
    return startMs + durationMs;
  }

  function group(startMs, depth) {
    let previousEnd = startMs, maxEnd = startMs;
    while (cursor < tokens.length) {
      const token = tokens[cursor];
      if (token === '}' && depth) { cursor++; break; }
      if (token === ';' || token === ',') { cursor++; continue; }
      if (token === 'then') cursor++;
      previousEnd = statement(token === 'then' ? previousEnd : startMs, depth, token === 'then');
      maxEnd = Math.max(maxEnd, previousEnd);
    }
    return maxEnd;
  }

  group(0, 0);
  for (const element of elements.values()) {
    const rawSteps = animations.get(element.id) ?? [];
    if (element.type === 'path') rawSteps.sort((a, b) => a.startMs - b.startMs);
    let fillActivated = element.hasExplicitFillAlpha || element.props.fillAlpha !== 0;
    for (const step of rawSteps) {
      const props = cleanBasFields(element.type, element.props, step.props);
      if (element.type === 'path' && !fillActivated) {
        if (Object.hasOwn(props, 'fillAlpha')) {
          fillActivated = true;
        } else if (Object.hasOwn(props, 'fillColor') && props.fillColor != null) {
          props.fillAlpha = 1;
          fillActivated = true;
        }
      }
      element.steps.push({ ...step, props });
    }
  }
  return elements;
}

const boundedLengths = new Set(['borderWidth', 'borderRadius', 'strokeWidth']);
const basColors = new Set(['color', 'textColor', 'fillColor', 'borderColor', 'strokeColor']);
const basLengths = new Set(['x', 'y', 'width', 'height', 'fontSize', ...boundedLengths]);
const basSwitches = new Set(['zIndex', 'bold', 'textShadow', 'textAlign', 'viewBox']);
const basCurves = new Map([
  ['ease', [0.25, 0.1, 0.25, 1]], ['ease-in', [0.42, 0, 1, 1]],
  ['ease-out', [0, 0, 0.58, 1]], ['ease-in-out', [0.42, 0, 0.58, 1]]
]);

function basCurve(name) {
  if (typeof name !== 'string') return null;
  const lower = name.trim().toLowerCase();
  if (lower === 'step-start') return { steps: 1, jump: 1, jumps: 1 };
  if (lower === 'step-end') return { steps: 1, jump: 0, jumps: 1 };
  const steps = /^steps\(\s*(\d+)\s*(?:,\s*(start|end|jump-start|jump-end|jump-none|jump-both)\s*)?\)$/.exec(lower);
  if (steps && Number.isSafeInteger(+steps[1]) && +steps[1] > 0) {
    const n = +steps[1];
    const mode = steps[2] || 'end';
    if (mode === 'jump-none' && n < 2) return null;
    const jump = mode === 'start' || mode === 'jump-start' || mode === 'jump-both' ? 1 : 0;
    const jumps = mode === 'jump-none' ? n - 1 : mode === 'jump-both' ? n + 1 : n;
    return { steps: n, jump, jumps };
  }
  if (basCurves.has(lower)) return basCurves.get(lower);
  const match = /^cubic-bezier\(([^()]*)\)$/.exec(lower);
  if (!match) return null;
  const args = match[1].split(',').map(v => v.trim() ? Number(v) : NaN);
  return args.length === 4 && args.every(Number.isFinite) &&
    args[0] >= 0 && args[0] <= 1 && args[2] >= 0 && args[2] <= 1 ? args : null;
}

function basEase(progress, curve) {
  if (curve?.steps) {
    const currentStep = Math.floor(progress * curve.steps) + curve.jump;
    const clamped = Math.max(0, Math.min(curve.jumps, currentStep));
    return clamped / curve.jumps;
  }
  if (!curve || progress <= 0 || progress >= 1) return progress;
  const [x1, y1, x2, y2] = curve;
  const cubic = (u, a, b) => 3 * (1 - u) * u * ((1 - u) * a + u * b) + u ** 3;
  let low = 0, high = 1, t = progress;
  for (let i = 0; i < 8; i++) {
    const error = cubic(t, x1, x2) - progress;
    if (error === 0) return cubic(t, y1, y2);
    if (error < 0) low = t;
    else high = t;
    const derivative = 3 * ((1 - t) ** 2 * x1 + 2 * (1 - t) * t * (x2 - x1) + t ** 2 * (1 - x2));
    const next = t - error / derivative;
    if (!(next > low && next < high)) break;
    if (Math.abs(next - t) < 1e-13) return cubic(next, y1, y2);
    t = next;
  }
  for (let i = 0; i < 40; i++) {
    t = (low + high) / 2;
    if (cubic(t, x1, x2) < progress) low = t;
    else high = t;
  }
  return cubic((low + high) / 2, y1, y2);
}

function basValue(key, value) {
  if (value == null) return value;
  if (basColors.has(key)) return [value >>> 16 & 255, value >>> 8 & 255, value & 255];
  // Independent px and percentage contributions survive interruptions before the viewport is known.
  if (basLengths.has(key)) {
    if (Array.isArray(value) && value.length === 2) return value.slice();
    return typeof value === 'string' && value.endsWith('%')
      ? [0, parseFloat(value) / 100] : [Number(value), 0];
  }
  return value;
}

function basTweenAt(tween, ms) {
  const { start, end, from, to } = tween;
  if (ms >= end) return to;
  if (ms < start) return from;
  const t = basEase((ms - start) / (end - start), tween.curve);
  const mix = (a, b) => (1 - t) * a + t * b;
  return Array.isArray(to) ? to.map((v, i) => mix(from[i], v)) : mix(from, to);
}

function compileBasElement(def) {
  const base = Object.create(null);
  for (const [key, value] of Object.entries(def.props)) {
    if (key !== 'duration' && key !== 'parent') base[key] = basValue(key, value);
  }
  const tracks = new Map();
  let animationEnd = 0;
  for (const step of [...def.steps].sort((a, b) => a.startMs - b.startMs)) {
    const start = step.startMs, end = start + step.durationMs;
    animationEnd = Math.max(animationEnd, end);
    const curve = basCurve(step.easing);
    for (const [key, raw] of Object.entries(step.props)) {
      if (!Object.hasOwn(base, key)) continue;
      if (!tracks.has(key)) tracks.set(key, []);
      const track = tracks.get(key);
      const previous = track.at(-1);
      let from;
      // Subsequent steps take over from the actual value at their start, even halfway through a tween.
      // For parallel same-start overrides, pop first so a replaced steps(..., start) or 0-duration step cannot pollute from.
      if (previous?.start === start) {
        if (step.serial) {
          from = basTweenAt(previous, start);
          track.pop();
        } else {
          track.pop();
          const prev = track.at(-1);
          from = prev ? basTweenAt(prev, start) : base[key];
        }
      } else {
        from = previous ? basTweenAt(previous, start) : base[key];
      }
      const to = basValue(key, raw);
      const interpolate = !basSwitches.has(key) && from != null && to != null &&
        (typeof to === 'number' || basLengths.has(key) || basColors.has(key));
      track.push({ start, end: interpolate ? end : start, from, to, curve });
    }
  }
  return { id: def.id, type: def.type, parent: def.props.parent, base, tracks,
    startMs: def.startMs,
    lifeMs: def.hasExplicitDuration ? def.startMs + def.props.duration : Math.max(def.startMs + 4000, animationEnd) };
}

function validateBasParents(elements) {
  const depths = new Map();
  for (const element of elements.values()) {
    const chain = [], visited = new Set();
    let node = element;
    while (node && !depths.has(node)) {
      chain.push(node);
      visited.add(node);
      const parent = elements.get(node.parent);
      if (!parent || visited.has(parent)) { node.parent = null; break; }
      node = parent;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const child = chain[i];
      const parentDepth = depths.get(elements.get(child.parent)) || 0;
      if (parentDepth >= 16) child.parent = null;
      depths.set(child, child.parent == null ? 1 : parentDepth + 1);
    }
  }
}

function mergeBasIntervals(scripts, { maxDurationSec = Infinity, mergeGapSec = 1, maxWindows = 16 } = {}) {
  const windows = [];
  for (const { startSec, endSec } of scripts) {
    const start = Math.max(0, startSec), end = Math.min(maxDurationSec, endSec);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) windows.push([start, end]);
  }
  windows.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const window of windows) {
    const prev = merged.at(-1);
    if (prev && window[0] - prev[1] <= Math.max(0, mergeGapSec)) prev[1] = Math.max(prev[1], window[1]);
    else merged.push(window);
  }
  const limit = Math.floor(maxWindows);
  if (!(limit > 0)) return [];
  if (merged.length <= limit) return merged;
  // Keeping the largest gaps is equivalent to repeatedly merging the smallest adjacent pair.
  const gaps = merged.slice(1).map(([start], i) => ({ index: i, size: start - merged[i][1] }));
  gaps.sort((a, b) => b.size - a.size || b.index - a.index);
  const keep = new Set(gaps.slice(0, limit - 1).map(gap => gap.index));
  const result = [merged[0]];
  for (let i = 1; i < merged.length; i++) {
    if (keep.has(i - 1)) result.push(merged[i]);
    else result.at(-1)[1] = merged[i][1];
  }
  return result;
}

function compileBas(entries, { maxDurationSec = Infinity } = {}) {
  const scripts = [];
  let maxEndSec = 0;
  for (const { startMs, content } of entries) {
    const startSec = startMs / 1000;
    if (!Number.isFinite(startSec) || startSec >= maxDurationSec) continue;
    const elements = new Map();
    let lifeMs = 0;
    for (const [id, def] of parseBas(content)) {
      const element = compileBasElement(def);
      elements.set(id, element);
      lifeMs = Math.max(lifeMs, element.lifeMs);
    }
    const endSec = Math.min(maxDurationSec, (startMs + lifeMs) / 1000);
    if (!elements.size || !(endSec > Math.max(0, startSec))) continue;
    validateBasParents(elements);
    scripts.push({ startSec, endSec, elements });
    maxEndSec = Math.max(maxEndSec, endSec);
  }
  return { scripts, intervals: mergeBasIntervals(scripts, { maxDurationSec }), hasBas: scripts.length > 0, maxEndSec };
}

function basTrackAt(track, ms, initial) {
  let low = 0, high = track.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (track[mid].start <= ms) low = mid + 1;
    else high = mid;
  }
  return low ? basTweenAt(track[low - 1], ms) : initial;
}

// Node has no canvas metrics. Estimate only implicit text boxes used as parents.
function parentBox(item) {
  if (item.type === 'path') {
    const box = item.viewBox;
    const validBox = box && box[2] > 0 && box[3] > 0;
    let w = item.width, h = item.height;
    if (validBox) {
      if (w != null && h == null) h = w * (box[3] / box[2]);
      else if (h != null && w == null) w = h * (box[2] / box[3]);
    }
    return [
      w ?? (box?.[2] ?? 100) * item.stageScale,
      h ?? (box?.[3] ?? 100) * item.stageScale
    ];
  }
  const button = item.type === 'button';
  const lines = (button ? item.text : item.content).split('\n');
  let widest = 0;
  for (const line of lines) {
    let em = 0;
    for (const char of line) em += char.codePointAt(0) < 128 ? 0.55 : 1;
    widest = Math.max(widest, em);
  }
  return [
    item.width ?? (widest * (item.bold ? 1.05 : 1) + (button ? 1.2 : 0)) * item.fontSize,
    item.height ?? (lines.length * 1.2 + (button ? 0.7 : 0)) * item.fontSize
  ];
}

function evaluateBas(compiled, timeSec, width = 1920, height = 1080) {
  const drawList = [];
  const stacking = new Map();
  if (!Number.isFinite(timeSec) || timeSec < 0 || !(width > 0 && height > 0) ||
      !(Number.isFinite(width) && Number.isFinite(height))) return drawList;
  const stageScale = Math.min(width / 1920, height / 1080);
  for (const { startSec, endSec, elements } of compiled.scripts) {
    if (timeSec < startSec || timeSec >= endSec) continue;
    const ms = timeSec * 1000 - startSec * 1000;
    const cache = new Map(), boxes = new Map();
    function resolve(element) {
      if (cache.has(element)) return cache.get(element);
      cache.set(element, null);
      if (ms < element.startMs || ms >= element.lifeMs) return null;
      const parent = element.parent != null ? resolve(elements.get(element.parent)) : null;
      if (element.parent != null && !parent) return null;
      if (parent && !boxes.has(parent)) boxes.set(parent, parentBox(parent));
      const [parentWidth, parentHeight] = parent ? boxes.get(parent) : [width, height];
      const draw = Object.assign(Object.create(null), { type: element.type, id: element.id, stageScale });
      for (const [key, initial] of Object.entries(element.base)) {
        const track = element.tracks.get(key);
        let value = track ? basTrackAt(track, ms, initial) : initial;
        if (Array.isArray(value) && !value.every(Number.isFinite)) return null;
        if (value != null && basLengths.has(key)) {
          const reference = key === 'fontSize' ? width :
            key === 'borderRadius' ? Math.min(draw.width ?? parentWidth, draw.height ?? parentHeight) :
            boundedLengths.has(key) ? Math.min(parentWidth, parentHeight) :
            (key === 'height' || key === 'y' ? parentHeight : parentWidth);
          const px = boundedLengths.has(key) ? Math.max(0, Math.min(200, value[0])) : value[0];
          value = px * stageScale + (value[1] ? value[1] * reference : 0);
          if (key === 'fontSize') value = Math.max(1, Math.min(500, value));
        } else if (value != null && basColors.has(key)) {
          value = '#' + value.map(n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')).join('');
        } else if (Array.isArray(value)) value = value.slice();
        if (key === 'alpha' || key.endsWith('Alpha')) value = value == null ? value : Math.max(0, Math.min(1, value));
        if (key === 'scale') value = Math.max(0, Math.min(20, value));
        if (key === 'scaleX' || key === 'scaleY') value = Math.max(-20, Math.min(20, value));
        draw[key] = value;
      }
      if (parent) {
        const angle = parent.rotateZ * Math.PI / 180;
        const lx = draw.x - parent.anchorX * parentWidth;
        const ly = draw.y - parent.anchorY * parentHeight;
        const rx = lx * Math.cos(angle) - ly * Math.sin(angle);
        const ry = lx * Math.sin(angle) + ly * Math.cos(angle);
        draw.x = parent.x + rx * parent.scale * parent.scaleX;
        draw.y = parent.y + ry * parent.scale * parent.scaleY;
        draw.scale = Math.max(0, Math.min(20, draw.scale * parent.scale));
        draw.scaleX = Math.max(-20, Math.min(20, draw.scaleX * parent.scaleX));
        draw.scaleY = Math.max(-20, Math.min(20, draw.scaleY * parent.scaleY));
        draw.alpha *= parent.alpha;
        draw.rotateX += parent.rotateX;
        draw.rotateY += parent.rotateY;
        draw.rotateZ += parent.rotateZ;
      }
      if (draw.alpha <= 0 || draw.scale <= 0 || draw.scaleX === 0 || draw.scaleY === 0 ||
          Object.values(draw).some(value => typeof value === 'number' && !Number.isFinite(value))) return null;
      cache.set(element, draw);
      return draw;
    }
    for (const element of elements.values()) {
      const draw = resolve(element);
      if (!draw) continue;
      const parent = cache.get(elements.get(element.parent));
      stacking.set(draw, parent);
      drawList.push(draw);
    }
  }
  // Each sibling group forms an independent stacking context.
  const groups = new Map();
  for (const item of drawList) {
    const parent = stacking.get(item);
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(item);
  }
  drawList.length = 0;
  function paint(children) {
    if (!children?.length) return;
    children.sort((a, b) => a.zIndex - b.zIndex);
    for (const item of children) {
      const sub = groups.get(item);
      if (sub) {
        const neg = sub.filter(c => c.zIndex < 0);
        const pos = sub.filter(c => c.zIndex >= 0);
        paint(neg);
        drawList.push(item);
        paint(pos);
      } else {
        drawList.push(item);
      }
    }
  }
  paint(groups.get(undefined));
  return drawList;
}

function extractBasComments(xml) {
  const entries = [];
  let bytes = 0;
  for (const { start, text } of readDanmakuComments(xml, [9], 1000)) {
    const size = Buffer.byteLength(text, 'utf8');
    if (size > 256 * 1024 || bytes + size > 2 * 1024 * 1024) continue;
    bytes += size;
    entries.push({ startMs: start, content: text });
  }
  return entries.sort((a, b) => a.startMs - b.startMs);
}

module.exports = { extractBasComments, parseBas, compileBas, mergeBasIntervals, evaluateBas };
