const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

const GENERIC_FONTS = new Set(['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);

function setFont(item) {
  const families = String(item.fontFamily || '')
    .replace(/['";{}\\\r\n\x00-\x1f\x7f]/g, '')
    .split(',')
    .map(name => name.trim())
    .filter(Boolean)
    .map(name => GENERIC_FONTS.has(name.toLowerCase()) ? name : '"' + name + '"');
  families.push('"Microsoft YaHei"', 'sans-serif');
  ctx.font = (item.bold ? 'bold ' : '') + item.fontSize + 'px ' + families.join(', ');
}

function drawText(item) {
  setFont(item);
  ctx.textBaseline = 'top';
  const lines = item.content.split('\n');
  const lineHeight = item.fontSize * 1.2;
  let width = 0;
  for (const line of lines) width = Math.max(width, ctx.measureText(line).width);
  ctx.translate(-item.anchorX * width, -item.anchorY * lines.length * lineHeight);
  const align = item.textAlign === 'center' || item.textAlign === 'right' ? item.textAlign : 'left';
  ctx.textAlign = align;
  const textX = align === 'center' ? width / 2 : align === 'right' ? width : 0;
  const shadowColor = item.textShadow ? 'rgba(0,0,0,0.8)' : 'transparent';
  if (item.textShadow) {
    ctx.shadowColor = shadowColor;
    ctx.shadowOffsetX = item.stageScale;
    ctx.shadowOffsetY = item.stageScale;
    ctx.shadowBlur = 2 * item.stageScale;
  }
  ctx.fillStyle = item.color;
  if (item.strokeWidth > 0) {
    ctx.lineWidth = item.strokeWidth;
    ctx.strokeStyle = item.strokeColor;
    ctx.lineJoin = 'round';
  }
  lines.forEach((line, index) => {
    const y = index * lineHeight;
    if (item.strokeWidth > 0) {
      if (item.textShadow) ctx.shadowColor = shadowColor;
      ctx.strokeText(line, textX, y);
      ctx.shadowColor = 'transparent';
      ctx.fillText(line, textX, y);
    } else {
      ctx.fillText(line, textX, y);
    }
  });
}

function paintShape(shape, item) {
  if (item.fillColor && item.fillAlpha > 0) {
    ctx.globalAlpha = item.alpha * item.fillAlpha;
    ctx.fillStyle = item.fillColor;
    ctx.fill(shape);
  }
  if (item.borderWidth > 0 && item.borderAlpha > 0) {
    ctx.globalAlpha = item.alpha * item.borderAlpha;
    ctx.lineWidth = item.borderWidth;
    ctx.strokeStyle = item.borderColor;
    ctx.stroke(shape);
  }
}

function drawPath(item) {
  let shape;
  try { shape = new Path2D(item.d); } catch { return; }
  const box = item.viewBox;
  const validBox = box && box[2] > 0 && box[3] > 0;
  let width = item.width;
  let height = item.height;
  if (validBox) {
    if (width != null && height == null) height = width * (box[3] / box[2]);
    else if (height != null && width == null) width = height * (box[2] / box[3]);
  }
  width ??= (box?.[2] ?? 100) * item.stageScale;
  height ??= (box?.[3] ?? 100) * item.stageScale;
  if (width <= 0 || height <= 0) return;
  ctx.translate(-item.anchorX * width, -item.anchorY * height);
  if (box && (box[2] <= 0 || box[3] <= 0)) return;
  // Transform only the geometry so stroke widths stay in output pixels.
  const a = box ? width / box[2] : item.stageScale;
  const d = box ? height / box[3] : item.stageScale;
  const geometry = new Path2D();
  geometry.addPath(shape, { a, d, e: box ? -box[0] * a : 0, f: box ? -box[1] * d : 0 });
  paintShape(geometry, item);
}

function drawButton(item) {
  setFont(item);
  const lines = item.text.split('\n');
  const lineHeight = item.fontSize * 1.2;
  let measured = 0;
  for (const line of lines) measured = Math.max(measured, ctx.measureText(line).width);
  const width = item.width ?? measured + item.fontSize * 1.2;
  const height = item.height ?? lines.length * lineHeight + item.fontSize * 0.7;
  if (width <= 0 || height <= 0) return;
  ctx.translate(-item.anchorX * width, -item.anchorY * height);
  const shape = new Path2D();
  shape.roundRect(0, 0, width, height, item.borderRadius ?? Math.min(8 * item.stageScale, item.fontSize * 0.35));
  paintShape(shape, item);
  ctx.globalAlpha = item.alpha * item.textAlpha;
  ctx.fillStyle = item.textColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  lines.forEach((line, i) => ctx.fillText(line, width / 2, height / 2 + (i - (lines.length - 1) / 2) * lineHeight));
}

function drawItem(item) {
  ctx.save();
  try {
    ctx.globalAlpha = item.alpha;
    ctx.translate(item.x, item.y);
    ctx.scale(item.scale * (item.scaleX ?? 1), item.scale * (item.scaleY ?? 1));
    const rad = Math.PI / 180;
    if (item.rotateX || item.rotateY) {
      // Orthographic projection of CSS rotateX(...) rotateY(...) rotateZ(...).
      const rx = (item.rotateX || 0) * rad, ry = (item.rotateY || 0) * rad, rz = (item.rotateZ || 0) * rad;
      const cx = Math.cos(rx), sx = Math.sin(rx);
      const cy = Math.cos(ry), sy = Math.sin(ry);
      const cz = Math.cos(rz), sz = Math.sin(rz);
      ctx.transform(cy * cz, sz * cx + cz * sy * sx, -cy * sz, cz * cx - sz * sy * sx, 0, 0);
    } else if (item.rotateZ) {
      ctx.rotate(item.rotateZ * rad);
    }
    if (item.type === 'text') drawText(item);
    else if (item.type === 'path') drawPath(item);
    else if (item.type === 'button') drawButton(item);
  } finally {
    ctx.restore();
  }
}

window.basBridge.onRender(async ({ id, width, height, format, drawList }) => {
  try {
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.clearRect(0, 0, width, height);
    for (const item of drawList) drawItem(item);
    let bytes;
    if (format === 'png') {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('BAS 画布 PNG 编码失败');
      bytes = new Uint8Array(await blob.arrayBuffer());
    } else {
      bytes = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
    }
    window.basBridge.sendResult({ id, bytes });
  } catch (error) {
    window.basBridge.sendResult({ id, error: String(error.message || error) });
  }
});
