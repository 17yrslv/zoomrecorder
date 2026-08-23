/**
 * Типы пайплайна анализа. Координаты x/y — нормализованные u,v ∈ [0,1]
 * относительно записанной области (см. docs/zoom-logic.md §3.1).
 * Время t — секунды от начала записи.
 */

export type InputEvent =
  | { type: "pointerMove"; t: number; x: number; y: number; out?: boolean }
  | { type: "mouseDown"; t: number; button: string; x: number; y: number; modifiers: string[] }
  | { type: "mouseUp"; t: number; button: string; x: number; y: number }
  | { type: "wheel"; t: number; deltaY: number; x: number; y: number }
  | { type: "keyDown"; t: number; keyClass: string; modifiers: string[] };

/** Действия высокого уровня (docs/zoom-logic.md §4). */
export type ClickKind = "click" | "doubleClick" | "longClick" | "drag";

export interface ClickAction {
  kind: ClickKind;
  t: number;
  x: number;
  y: number;
  modifiers: string[];
}

export interface TypingAction {
  kind: "typing";
  t: number; // начало секции набора
  tEnd: number;
  x: number;
  y: number; // устойчивая позиция курсора в момент набора
}

export type Action = ClickAction | TypingAction;

/** Триггерная политика автозума (§5.1). */
export type ZoomTrigger = "allClicks" | "ctrlClick" | "longClick";

export interface ZoomSegment {
  id: string;
  start: number; // включает lead-in (до действия)
  end: number; // действие + hold
  x: number; // точка фокуса
  y: number;
  zoom: number;
  trigger: ClickKind | "typing";
  /** последнее действие сегмента (для отладки) */
  lastActionT: number;
}

/** Цель камеры на интервале времени (для пружинной симуляции). */
export interface CameraTarget {
  tFrom: number;
  tTo: number;
  x: number;
  y: number;
  zoom: number;
}

/** Кадр виртуальной камеры. */
export interface CameraSample {
  t: number;
  cx: number; // центр видимой области, u ∈ [0,1]
  cy: number;
  zoom: number;
}

/** Кадр сглаженного курсора. */
export interface CursorSample {
  t: number;
  x: number;
  y: number;
  visible: boolean; // 0..1 было бы fade; bool + alpha ниже
  alpha: number;
}

export interface ClickEffect {
  t: number;
  x: number;
  y: number;
  kind: ClickKind;
}

export interface Geometry {
  physicalWidth: number;
  physicalHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  frameRate: number;
  dpiScale: number;
}

export interface AnalysisResult {
  segments: ZoomSegment[];
  cameraTrack: CameraSample[];
  cursorTrack: CursorSample[];
  clickEffects: ClickEffect[];
  duration: number;
}
