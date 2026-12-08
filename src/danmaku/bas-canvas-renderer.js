const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

function drawText(item) {
  ctx.font = (item.bold ? 'bold ' : '') + item.fontSize + 'px "' + item.fontFamily + '", "Microsoft YaHei", sans-serif';
  ctx.textBaseline = 'top';
  const lines = item.content.split('\n');
  const lineHeight = item.fontSize * 1.2;
  let width = 0;
  for (const line of lines) width = Math.max(width, ctx.measureText(line).width);
  ctx.translate(-item.anchorX * width, -item.anchorY * lines.length * lineHeight);
  if (item.textShadow) {
    ctx.shadowColor = 'rgba(0,0,0,0.8)';
    ctx.shadowOffsetX = 1;
    ctx.shadowOffsetY = 1;
    ctx.shadowBlur = 2;
  }
  ctx.fillStyle = item.color;
  lines.forEach((line, index) => ctx.fillText(line, 0, index * lineHeight));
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
  const width = item.width ?? box?.[2] ?? 100;
  const height = item.height ?? box?.[3] ?? 100;
  if (width <= 0 || height <= 0) return;
  ctx.translate(-item.anchorX * width, -item.anchorY * height);
  if (box) {
    if (box[2] <= 0 || box[3] <= 0) return;
    ctx.scale(width / box[2], height / box[3]);
    ctx.translate(-box[0], -box[1]);
  }
  paintShape(shape, item);
}

function drawButton(item) {
  ctx.font = item.fontSize + 'px "Microsoft YaHei", sans-serif';
  const padX = item.fontSize * 0.6, padY = item.fontSize * 0.35;
  const width = ctx.measureText(item.text).width + 2 * padX;
  const height = item.fontSize * 1.2 + 2 * padY;
  ctx.translate(-item.anchorX * width, -item.anchorY * height);
  const shape = new Path2D();
  shape.roundRect(0, 0, width, height, Math.min(8, item.fontSize * 0.35));
  paintShape(shape, item);
  ctx.globalAlpha = item.alpha * item.textAlpha;
  ctx.fillStyle = item.textColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(item.text, width / 2, height / 2);
}

function drawItem(item) {
  ctx.save();
  try {
    ctx.globalAlpha = item.alpha;
    ctx.translate(item.x, item.y);
    ctx.scale(item.scale, item.scale);
    const rad = Math.PI / 180;
    if (item.rotateZ) ctx.rotate(item.rotateZ * rad);
    if (item.rotateX || item.rotateY) ctx.scale(Math.cos(item.rotateY * rad), Math.cos(item.rotateX * rad));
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
