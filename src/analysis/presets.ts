/**
 * Стартовые параметры из docs/zoom-logic.md §16 — калибруемые,
 * а не «единственно верные».
 */

export interface AnalysisParams {
  // --- действия ---
  longClickMs: number; // порог длинного клика
  doubleClickMs: number; // окно двойного клика
  doubleClickDist: number; // в долях диагонали
  dragDistance: number; // смещение при нажатой кнопке → drag
  typingMinKeys: number; // мин. клавиш для секции набора
  typingGapMs: number; // пауза, завершающая секцию

  // --- группировка (§5) ---
  mergeGapMs: number;
  mergeDistance: number; // доля диагонали
  minHoldMs: number;
  minSegmentGapMs: number;
  preRollMs: number; // lead-in до действия

  // --- зум (§6) ---
  defaultZoom: number;
  maxZoom: number;
  typingZoomBoost: number;

  // --- камера (§9.1) ---
  profile: "focused" | "smooth";
  zoomOutMs: number; // оценка длительности выхода для планирования wide

  // --- курсор (§9.2) ---
  cursorSmoothing: "off" | "stiff" | "default" | "gentle";
  cursorDeadZonePx: number;
  idleHideMs: number;
  idleFadeMs: number;
}

export const DEFAULT_PARAMS: AnalysisParams = {
  longClickMs: 450,
  doubleClickMs: 400,
  doubleClickDist: 0.03,
  dragDistance: 0.04,
  typingMinKeys: 4,
  typingGapMs: 1500,

  mergeGapMs: 800,
  mergeDistance: 0.08,
  minHoldMs: 800,
  minSegmentGapMs: 300,
  preRollMs: 320,

  defaultZoom: 1.6,
  maxZoom: 3.0,
  typingZoomBoost: 1.15,

  profile: "smooth",
  zoomOutMs: 450,

  cursorSmoothing: "default",
  cursorDeadZonePx: 2,
  idleHideMs: 1200,
  idleFadeMs: 300,
};

/**
 * Характер камеры: жёсткости пружин (критическое затухание, §9.1) и
 * длительность скольжения цели между ключевыми кадрами (rampMs).
 * rampMs убирает рывок в начале движения: цель разгоняется плавно.
 * - focused: почти без задержки, успевает к моменту клика;
 * - smooth: текучее кинематографичное движение — по умолчанию.
 */
export const CAMERA_PROFILES = {
  focused: { posStiffness: 300, zoomStiffness: 270, rampMs: 80 },
  smooth: { posStiffness: 90, zoomStiffness: 70, rampMs: 220 },
} as const;

/** Жёсткость сглаживания курсора: от «почти нет» до мягкой инерции (§9.2). */
export const CURSOR_PROFILES = {
  off: 0, // без сглаживания
  stiff: 400,
  default: 150,
  gentle: 60,
} as const;
