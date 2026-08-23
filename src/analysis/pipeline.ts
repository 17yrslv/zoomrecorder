/**
 * Оркестратор анализа: события + геометрия + настройки → сегменты,
 * трек камеры, трек курсора, эффекты кликов (docs/zoom-logic.md §11).
 */
import type {
  AnalysisResult,
  ClickEffect,
  Geometry,
  InputEvent,
  ZoomTrigger,
} from "./types";
import { normalizeEvents, parseEventsJsonl } from "./normalize";
import { detectActions } from "./actions";
import { buildSegments, buildTargetKeyframes } from "./grouping";
import { solveCameraTrack } from "./camera";
import { solveCursorTrack } from "./cursor";
import { DEFAULT_PARAMS, type AnalysisParams } from "./presets";

export interface ZoomSettingsInput {
  enabled: boolean;
  trigger: ZoomTrigger;
  defaultZoom: number;
  maxZoom: number;
  profile: "focused" | "smooth";
}

export interface CursorSettingsInput {
  smoothing: "off" | "stiff" | "default" | "gentle";
  idleHideMs: number;
}

export function analyzeSession(
  eventsJsonl: string | InputEvent[],
  geometry: Geometry,
  durationHint: number,
  zoom: ZoomSettingsInput,
  cursor: CursorSettingsInput,
  /**
   * Смещение часов событий относительно видео (сек): видео начинается
   * на столько позже событий (инициализация захвата/энкодера).
   * События переносятся на таймлайн видео — иначе зум отстаёт от кликов.
   */
  videoClockOffsetSec = 0,
): AnalysisResult {
  const params: AnalysisParams = {
    ...DEFAULT_PARAMS,
    defaultZoom: zoom.defaultZoom || DEFAULT_PARAMS.defaultZoom,
    maxZoom: zoom.maxZoom || DEFAULT_PARAMS.maxZoom,
    profile: zoom.profile,
    cursorSmoothing: cursor.smoothing,
    idleHideMs: cursor.idleHideMs ?? DEFAULT_PARAMS.idleHideMs,
  };

  const raw0 = typeof eventsJsonl === "string" ? parseEventsJsonl(eventsJsonl) : eventsJsonl;
  // Перенос на таймлайн видео; события до первого кадра в видео не попадают
  const offset = Math.max(0, videoClockOffsetSec);
  const raw =
    offset > 0
      ? raw0
          .map((e) => ({ ...e, t: e.t - offset }))
          .filter((e) => e.t >= 0)
      : raw0;
  const duration = Math.max(0, durationHint - offset);

  const { events } = normalizeEvents(raw, duration);

  const width = geometry.physicalWidth;
  const height = geometry.physicalHeight;

  const actions = detectActions(events, params, width, height);
  const segments = zoom.enabled
    ? buildSegments(actions, zoom.trigger, params, width, height, duration)
    : [];

  const fps = geometry.frameRate || 60;

  const clickEffects: ClickEffect[] = actions
    .filter((a): a is typeof a & { kind: "click" | "doubleClick" | "longClick" | "drag" } =>
      a.kind !== "typing")
    .map((a) => ({ t: a.t, x: a.x, y: a.y, kind: a.kind as ClickEffect["kind"] }));

  // Курсор считается до камеры: в зуме камера следует за его треком (§6.2)
  const cursorTrack = solveCursorTrack(
    events,
    clickEffects,
    duration,
    fps,
    params,
    width,
  );

  const keyframes = buildTargetKeyframes(segments, duration, params, cursorTrack);
  const cameraTrack = solveCameraTrack(keyframes, duration, fps, params);

  return { segments, cameraTrack, cursorTrack, clickEffects, duration };
}

export { parseEventsJsonl };
