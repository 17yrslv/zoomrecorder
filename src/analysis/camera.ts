/**
 * Виртуальная камера: пружинная симуляция второго порядка с критическим
 * затуханием (docs/zoom-logic.md §9.1). Позиция и масштаб — независимые
 * пружины; dt фиксирован (детерминированный результат при пересборке).
 */
import type { CameraSample } from "./types";
import { CAMERA_PROFILES, type AnalysisParams } from "./presets";

/**
 * Кламп центра: камера не выходит за границы исходного кадра (§6.1).
 * z=1 допускает ровно центр (0.5).
 */
function clampCenter(cx: number, cy: number, zoom: number): { cx: number; cy: number } {
  const half = 1 / (2 * Math.max(1, zoom));
  const lo = Math.min(0.5, half);
  const hi = Math.max(0.5, 1 - half);
  return { cx: Math.min(Math.max(cx, lo), hi), cy: Math.min(Math.max(cy, lo), hi) };
}

interface Spring1D {
  pos: number;
  vel: number;
}

function springStep(s: Spring1D, target: number, stiffness: number, dt: number) {
  const damping = 2 * Math.sqrt(stiffness); // критическое затухание (§9.1)
  const accel = stiffness * (target - s.pos) - damping * s.vel;
  s.vel += accel * dt;
  s.pos += s.vel * dt;
}

/**
 * Симуляция камеры по ключевым кадрам цели: цель скользит между кадрами
 * (smoothstep), пружина следует за скользящей целью — движение начинается
 * и заканчивается без рывка. dt фиксирован (детерминированность).
 */
export function solveCameraTrack(
  keyframes: { t: number; x: number; y: number; zoom: number }[],
  duration: number,
  fps: number,
  params: AnalysisParams,
): CameraSample[] {
  const { posStiffness, zoomStiffness } = CAMERA_PROFILES[params.profile];
  const dt = 1 / fps;
  const out: CameraSample[] = [];

  const cx: Spring1D = { pos: 0.5, vel: 0 };
  const cy: Spring1D = { pos: 0.5, vel: 0 };
  const zoom: Spring1D = { pos: 1, vel: 0 };

  const n = Math.max(1, Math.ceil(duration * fps));
  for (let i = 0; i < n; i++) {
    const t = Math.min(i / fps, duration);
    const target = targetAt(keyframes, t);

    springStep(cx, target.x, posStiffness, dt);
    springStep(cy, target.y, posStiffness, dt);
    springStep(zoom, target.zoom, zoomStiffness, dt);

    const z = Math.max(1, zoom.pos);
    const c = clampCenter(cx.pos, cy.pos, z);
    out.push({ t, cx: c.cx, cy: c.cy, zoom: z });
  }
  return out;
}

/** Цель в момент t: smoothstep-интерполяция между соседними кадрами. */
function targetAt(
  keyframes: { t: number; x: number; y: number; zoom: number }[],
  t: number,
): { x: number; y: number; zoom: number } {
  if (keyframes.length === 0) return { x: 0.5, y: 0.5, zoom: 1 };
  if (t <= keyframes[0].t) return keyframes[0];
  const last = keyframes[keyframes.length - 1];
  if (t >= last.t) return last;
  let hi = 1;
  while (hi < keyframes.length && keyframes[hi].t < t) hi++;
  const a = keyframes[hi - 1];
  const b = keyframes[hi];
  const span = b.t - a.t;
  const u = span <= 0 ? 1 : (t - a.t) / span;
  const e = u * u * (3 - 2 * u); // smoothstep
  return {
    x: a.x + (b.x - a.x) * e,
    y: a.y + (b.y - a.y) * e,
    zoom: a.zoom + (b.zoom - a.zoom) * e,
  };
}

/** Камера в произвольный момент t (ближайший кадр трека). */
export function cameraAt(track: CameraSample[], t: number): CameraSample {
  if (track.length === 0) return { t, cx: 0.5, cy: 0.5, zoom: 1 };
  const fps = 1 / (track[1]?.t - track[0]?.t || 1 / 60);
  const i = Math.min(track.length - 1, Math.max(0, Math.round(t * fps)));
  return track[i];
}
