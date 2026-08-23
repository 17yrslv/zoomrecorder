/**
 * Шаг 3 анализа: действия → зум-сегменты (docs/zoom-logic.md §5, §7).
 * Близкие действия группируются в один camera-сеанс (mergeGap/mergeDistance),
 * cooldown защищает от «зоопарка» рывков камеры.
 */
import type { Action, ClickKind, CursorSample, ZoomSegment, ZoomTrigger } from "./types";
import type { AnalysisParams } from "./presets";
import { CAMERA_PROFILES } from "./presets";
import { distDiag } from "./normalize";
import { sampleCursor } from "./cursor";

/** Подходит ли действие под триггерную политику (§5.1). */
function isEligible(action: Action, trigger: ZoomTrigger): boolean {
  if (trigger === "ctrlClick") {
    return (
      action.kind !== "typing" &&
      (action as { modifiers?: string[] }).modifiers?.includes("ctrl") === true
    );
  }
  if (trigger === "longClick") {
    return action.kind === "longClick";
  }
  // allClicks: клики всех видов; typing не создаёт зум в MVP-политике
  // (слабый сигнал, §4), но сохраняется в actions для будущих этапов
  return action.kind === "click" || action.kind === "doubleClick" ||
    action.kind === "longClick" || action.kind === "drag";
}

export function buildSegments(
  actions: Action[],
  trigger: ZoomTrigger,
  params: AnalysisParams,
  width: number,
  height: number,
  duration: number,
): ZoomSegment[] {
  const segments: ZoomSegment[] = [];
  let seq = 0;

  for (const action of actions) {
    if (!isEligible(action, trigger)) continue;

    const zoom = Math.min(
      params.maxZoom,
      params.defaultZoom *
        (action.kind === "doubleClick" ? params.typingZoomBoost : 1),
    );

    const current = segments[segments.length - 1];
    if (
      current &&
      (action.t - current.lastActionT) * 1000 <= params.mergeGapMs &&
      distDiag(current.x, current.y, action.x, action.y, width, height) <=
        params.mergeDistance &&
      action.t >= current.start // не заглядываем в прошлое сегмента
    ) {
      // Продлеваем текущий сегмент: обновляем цель, растягиваем hold
      current.x = action.x;
      current.y = action.y;
      current.lastActionT = action.t;
      current.end = action.t + params.minHoldMs / 1000;
      current.zoom = Math.max(current.zoom, zoom);
    } else {
      const start = Math.max(0, action.t - params.preRollMs / 1000);
      segments.push({
        id: `zoom-${seq++}`,
        start,
        end: action.t + params.minHoldMs / 1000,
        x: action.x,
        y: action.y,
        zoom,
        trigger: action.kind as ClickKind,
        lastActionT: action.t,
      });
    }
  }

  // Финальная чистка: границы внутри записи, пересечения-«handoff» допустимы
  // (между близкими сегментами камера панорамирует, а не выходит в wide)
  for (const s of segments) {
    s.end = Math.min(s.end, duration);
    s.start = Math.min(s.start, Math.max(0, s.end - 0.1));
  }
  // Сегмент, целиком съеденный следующим, отбрасываем
  return segments.filter((s, i) => {
    const next = segments[i + 1];
    return !next || next.end > s.end || next.start > s.start;
  });
}

/**
 * Ключевые кадры цели камеры. Цель не переключается мгновенно:
 * между кадрами она скользит (smoothstep в solveCameraTrack), поэтому
 * переходы между зонами и выход в wide начинаются без рывка.
 * Схема: удержание прежней цели до s.start → скольжение к цели сегмента
 * за targetRampMs (lead-in до клика) → удержание → плавный выход в wide.
 */
export interface TargetKeyframe {
  t: number;
  x: number;
  y: number;
  zoom: number;
}

export function buildTargetKeyframes(
  segments: ZoomSegment[],
  duration: number,
  params: AnalysisParams,
  /** Трек сглаженного курсора: при наличии камера в зуме следует за ним. */
  cursorTrack?: CursorSample[],
): TargetKeyframe[] {
  const ramp = CAMERA_PROFILES[params.profile].rampMs / 1000;
  const zoomOut = params.zoomOutMs / 1000;
  const minGap = params.minSegmentGapMs / 1000;
  const wide = { x: 0.5, y: 0.5, zoom: 1 };
  const follow = cursorTrack !== undefined && cursorTrack.length > 0;
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

  const kfs: TargetKeyframe[] = [{ t: 0, ...wide }];
  let prev: ZoomSegment | null = null;

  const pushHold = (t: number) => {
    const cur = kfs[kfs.length - 1];
    kfs.push({ t, x: cur.x, y: cur.y, zoom: cur.zoom });
  };
  const pushCursorTarget = (t: number, zoom: number) => {
    const c = sampleCursor(cursorTrack!, t);
    kfs.push({ t, x: clamp01(c.x), y: clamp01(c.y), zoom });
  };

  for (const s of segments) {
    if (prev && s.start - prev.end >= zoomOut + minGap) {
      // успеваем выйти в общий план между сегментами
      pushHold(prev.end);
      kfs.push({ t: Math.min(prev.end + zoomOut, s.start), ...wide });
    }
    pushHold(s.start);
    const arrive = Math.min(s.start + ramp, s.end);
    if (follow) {
      // Cursor-follow (§6.2): камера в зуме следует за курсором — приезжает
      // в новую зону ещё до клика, без «пустого экрана» и рывка к цели
      pushCursorTarget(arrive, s.zoom);
      const step = 0.08;
      for (let t = arrive + step; t < s.end - 0.02; t += step) {
        pushCursorTarget(t, s.zoom);
      }
      if (s.end > arrive + 0.02) {
        pushCursorTarget(s.end, s.zoom);
      }
    } else {
      kfs.push({ t: arrive, x: s.x, y: s.y, zoom: s.zoom });
    }
    prev = s;
  }
  if (prev && duration > prev.end + 0.05) {
    pushHold(prev.end);
    kfs.push({ t: Math.min(prev.end + zoomOut, duration), ...wide });
  } else if (prev && duration > prev.end) {
    pushHold(duration);
  }

  // строгая монотонность времени (при наложениях заменяем последний кадр)
  const out: TargetKeyframe[] = [];
  for (const k of kfs) {
    const last = out[out.length - 1];
    if (last && k.t <= last.t) {
      last.x = k.x;
      last.y = k.y;
      last.zoom = k.zoom;
    } else {
      out.push({ ...k });
    }
  }
  return out;
}
