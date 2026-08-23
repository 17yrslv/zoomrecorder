/**
 * Композиция кадра финального видео (docs/zoom-logic.md §13):
 * исходный кадр → виртуальная камера → курсор → click-ripple.
 * Курсор рисуется в source-space с той же трансформацией камеры,
 * поэтому остаётся корректным при любом зуме (§9.3).
 */
import type { AnalysisResult, Geometry } from "../analysis/types";
import { cameraAt } from "../analysis/camera";
import { sampleCursor } from "../analysis/cursor";

export interface RenderOptions {
  cursorSizeScale: number; // масштаб курсора из настроек
}

const RIPPLE_DURATION = 0.35;

/** Отрисовка одного кадра по времени t (секунды от начала записи). */
export function drawFrame(
  ctx: OffscreenCanvasRenderingContext2D,
  sample: { draw: (ctx: OffscreenCanvasRenderingContext2D, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number) => void },
  t: number,
  analysis: AnalysisResult,
  geometry: Geometry,
  options: RenderOptions,
) {
  const W = geometry.physicalWidth;
  const H = geometry.physicalHeight;
  const cam = cameraAt(analysis.cameraTrack, t);

  // Видимая область камеры в пикселях исходника (§6.1)
  const vw = W / cam.zoom;
  const vh = H / cam.zoom;
  const sx = Math.min(Math.max(cam.cx * W - vw / 2, 0), W - vw);
  const sy = Math.min(Math.max(cam.cy * H - vh / 2, 0), H - vh);

  sample.draw(ctx, sx, sy, vw, vh, 0, 0, W, H);

  const scaleX = W / vw;
  const scaleY = H / vh;

  // --- Click ripple (§10): от исходной точки клика, не от сглаженного курсора ---
  for (const c of analysis.clickEffects) {
    const dt = t - c.t;
    if (dt < 0 || dt > RIPPLE_DURATION) continue;
    const p = dt / RIPPLE_DURATION;
    const px = (c.x * W - sx) * scaleX;
    const py = (c.y * H - sy) * scaleY;
    const r = (10 + 26 * p) * scaleX;
    ctx.save();
    ctx.globalAlpha = (1 - p) * 0.55;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.lineWidth = 2.5 * scaleX;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.globalAlpha = (1 - p) * 0.2;
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.restore();
  }

  // --- Курсор ---
  const cur = sampleCursor(analysis.cursorTrack, t);
  if (cur.alpha > 0.01) {
    const px = (cur.x * W - sx) * scaleX;
    const py = (cur.y * H - sy) * scaleY;
    drawCursor(ctx, px, py, cur.alpha, 26 * options.cursorSizeScale * scaleX);
  }
}

/** Классическая стрелка, нормализована на высоту 26px, белый с чёрной обводкой. */
export function drawCursor(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  alpha: number,
  sizePx: number,
) {
  const s = sizePx / 26;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  ctx.scale(s, s);
  ctx.beginPath();
  ctx.moveTo(2.5, 1.5);
  ctx.lineTo(2.5, 19.5);
  ctx.lineTo(7.0, 15.3);
  ctx.lineTo(10.0, 21.0);
  ctx.lineTo(12.6, 19.7);
  ctx.lineTo(9.6, 14.2);
  ctx.lineTo(15.3, 13.7);
  ctx.closePath();
  ctx.fillStyle = "#ffffff";
  ctx.lineJoin = "round";
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = "#000000";
  ctx.stroke();
  ctx.fill();
  ctx.restore();
}
