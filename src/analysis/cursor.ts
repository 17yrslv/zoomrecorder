/**
 * Сглаживание курсора — отдельно от камеры (docs/zoom-logic.md §9.2):
 * dead zone, критически затухающая пружина к сырой позиции,
 * точные позиции кликов (snap), idle-hide с fade, скрытие вне области.
 */
import type { ClickEffect, CursorSample, InputEvent } from "./types";
import { CURSOR_PROFILES, type AnalysisParams } from "./presets";

export function solveCursorTrack(
  events: InputEvent[],
  clicks: ClickEffect[],
  duration: number,
  fps: number,
  params: AnalysisParams,
  pixelWidth: number,
): CursorSample[] {
  const stiffness = CURSOR_PROFILES[params.cursorSmoothing];
  const dt = 1 / fps;
  const deadZone = params.cursorDeadZonePx / Math.max(1, pixelWidth);

  const out: CursorSample[] = [];
  const clickTimes = clicks.map((c) => c);

  // Сырая позиция: последнее pointerMove с учётом dead zone
  let rawX = 0.5,
    rawY = 0.5,
    hasPos = false;
  let outOfBounds = false;
  // Сглаженная позиция (пружина)
  let sx = 0.5,
    sy = 0.5,
    vx = 0,
    vy = 0;
  let lastMoveT = -Infinity;

  let evIdx = 0;
  let lastSignificant: { x: number; y: number } | null = null;

  const n = Math.max(1, Math.ceil(duration * fps));
  for (let i = 0; i < n; i++) {
    const t = Math.min(i / fps, duration);

    // Продвигаем сырую позицию до момента t (один проход по событиям)
    while (evIdx < events.length && events[evIdx].t <= t) {
      const e = events[evIdx];
      if (e.type === "pointerMove") {
        const significant =
          !lastSignificant ||
          Math.hypot(e.x - lastSignificant.x, e.y - lastSignificant.y) > deadZone;
        if (significant) {
          lastSignificant = { x: e.x, y: e.y };
          rawX = e.x;
          rawY = e.y;
        }
        lastMoveT = e.t;
        outOfBounds = e.out === true;
      }
      evIdx++;
    }

    // Пружина к сырой позиции
    if (!hasPos) {
      sx = rawX;
      sy = rawY;
      hasPos = true;
    } else if (stiffness > 0) {
      const damping = 2 * Math.sqrt(stiffness);
      vx += (stiffness * (rawX - sx) - damping * vx) * dt;
      vy += (stiffness * (rawY - sy) - damping * vy) * dt;
      sx += vx * dt;
      sy += vy * dt;
    } else {
      sx = rawX;
      sy = rawY;
    }

    // Позиции кликов не искажаются: snap в кадре клика
    for (const c of clickTimes) {
      if (c.t <= t && t - c.t < dt * 1.5) {
        sx = c.x;
        sy = c.y;
        vx = 0;
        vy = 0;
        rawX = c.x;
        rawY = c.y;
      } else if (c.t > t) break;
    }

    // Idle-hide и видимость
    const idle = t - lastMoveT;
    let alpha = 1;
    if (!hasPos || outOfBounds) {
      alpha = 0;
    } else if (idle > params.idleHideMs / 1000) {
      const fade = (idle - params.idleHideMs / 1000) / (params.idleFadeMs / 1000);
      alpha = Math.max(0, 1 - fade);
    }

    out.push({ t, x: sx, y: sy, visible: alpha > 0.5, alpha });
  }
  return out;
}

/** Сглаженная позиция курсора в момент t (ближайший кадр трека). */
export function sampleCursor(track: CursorSample[], t: number): CursorSample {
  if (track.length === 0) {
    return { t, x: 0.5, y: 0.5, visible: false, alpha: 0 };
  }
  const fps = track.length > 1 ? 1 / (track[1].t - track[0].t) : 60;
  const i = Math.min(track.length - 1, Math.max(0, Math.round(t * fps)));
  return track[i];
}
