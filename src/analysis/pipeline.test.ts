import { describe, expect, it } from "vitest";
import type { InputEvent, ZoomTrigger } from "./types";
import { analyzeSession } from "./pipeline";
import { detectActions } from "./actions";
import { normalizeEvents } from "./normalize";
import { buildSegments, buildTargetKeyframes } from "./grouping";
import { solveCursorTrack } from "./cursor";
import { DEFAULT_PARAMS } from "./presets";

const GEO = {
  physicalWidth: 1920,
  physicalHeight: 1080,
  logicalWidth: 1920,
  logicalHeight: 1080,
  frameRate: 60,
  dpiScale: 1,
};

const ZOOM = {
  enabled: true,
  trigger: "allClicks" as ZoomTrigger,
  defaultZoom: 1.6,
  maxZoom: 3.0,
  profile: "focused" as const,
};

const CURSOR = { smoothing: "default" as const, idleHideMs: 1200 };

/** Клик: подвод курсора + down/up. */
function click(t: number, x: number, y: number, mods: string[] = []): InputEvent[] {
  return [
    { type: "pointerMove", t: t - 0.3, x, y },
    { type: "mouseDown", t, button: "left", x, y, modifiers: mods },
    { type: "mouseUp", t: t + 0.08, button: "left", x, y },
  ];
}

function move(t: number, x: number, y: number): InputEvent {
  return { type: "pointerMove", t, x, y };
}

describe("нормализация", () => {
  it("сортирует и дедуплицирует", () => {
    const raw: InputEvent[] = [
      move(2.0, 0.5, 0.5),
      move(0.5, 0.1, 0.1),
      move(0.51, 0.1, 0.1), // дубликат позиции
    ];
    const { events, duration } = normalizeEvents(raw, 3.0);
    expect(events.length).toBe(2);
    expect(events[0].t).toBe(0.5);
    expect(duration).toBe(3.0);
  });
});

describe("детекция действий", () => {
  it("двойной клик склеивается в одно действие", () => {
    const events = [...click(1.0, 0.3, 0.3), ...click(1.15, 0.305, 0.305)];
    const actions = detectActions(events, DEFAULT_PARAMS, 1920, 1080);
    const clickActions = actions.filter((a) => a.kind !== "typing");
    expect(clickActions.length).toBe(1);
    expect(clickActions[0].kind).toBe("doubleClick");
  });

  it("длинный клик определяется по длительности", () => {
    const events: InputEvent[] = [
      move(1.0, 0.5, 0.5),
      { type: "mouseDown", t: 2.0, button: "left", x: 0.5, y: 0.5, modifiers: [] },
      { type: "mouseUp", t: 2.7, button: "left", x: 0.5, y: 0.5 }, // 700ms > 450
    ];
    const actions = detectActions(events, DEFAULT_PARAMS, 1920, 1080);
    expect(actions.some((a) => a.kind === "longClick")).toBe(true);
  });

  it("drag не распадается на клики", () => {
    const events: InputEvent[] = [
      { type: "mouseDown", t: 1.0, button: "left", x: 0.2, y: 0.2, modifiers: [] },
      move(1.2, 0.4, 0.4), // большое смещение
      move(1.4, 0.6, 0.6),
      { type: "mouseUp", t: 1.5, button: "left", x: 0.6, y: 0.6 },
    ];
    const actions = detectActions(events, DEFAULT_PARAMS, 1920, 1080);
    const clicks = actions.filter((a) => a.kind !== "typing");
    expect(clicks.length).toBe(1);
    expect(clicks[0].kind).toBe("drag");
  });

  it("typing-секция даёт одно действие", () => {
    const events: InputEvent[] = [
      move(1.0, 0.7, 0.8),
      ...[1.1, 1.2, 1.3, 1.4, 1.5].map(
        (t): InputEvent => ({
          type: "keyDown",
          t,
          keyClass: "printable",
          modifiers: [],
        }),
      ),
    ];
    const actions = detectActions(events, DEFAULT_PARAMS, 1920, 1080);
    const typing = actions.filter((a) => a.kind === "typing");
    expect(typing.length).toBe(1);
  });
});

describe("группировка в сегменты", () => {
  it("одиночный клик → один сегмент с lead-in и hold", () => {
    const events = click(2.0, 0.5, 0.5);
    const res = analyzeSession(events, GEO, 5.0, ZOOM, CURSOR);
    expect(res.segments.length).toBe(1);
    const s = res.segments[0];
    expect(s.start).toBeCloseTo(1.68, 2); // preRoll 320ms
    expect(s.end).toBeCloseTo(2.8, 2); // hold 800ms
    expect(s.zoom).toBeCloseTo(1.6, 2);
  });

  it("серия быстрых кликов в одной области → один сегмент", () => {
    // интервалы 600мс: меньше mergeGap (800мс), больше окна двойного клика (400мс)
    const events = [
      ...click(1.0, 0.3, 0.3),
      ...click(1.6, 0.32, 0.31),
      ...click(2.2, 0.31, 0.32),
      ...click(2.8, 0.33, 0.3),
    ];
    const res = analyzeSession(events, GEO, 6.0, ZOOM, CURSOR);
    expect(res.segments.length).toBe(1);
    expect(res.segments[0].lastActionT).toBeCloseTo(2.8, 2);
  });

  it("клики в четырёх углах → четыре сегмента", () => {
    const events = [
      ...click(1.0, 0.1, 0.1),
      ...click(3.0, 0.9, 0.1),
      ...click(5.0, 0.9, 0.9),
      ...click(7.0, 0.1, 0.9),
    ];
    const res = analyzeSession(events, GEO, 9.0, ZOOM, CURSOR);
    expect(res.segments.length).toBe(4);
  });

  it("ctrl-политика: обычные клики игнорируются", () => {
    const events = [...click(1.0, 0.5, 0.5), ...click(3.0, 0.2, 0.2, ["ctrl"])];
    const res = analyzeSession(events, GEO, 5.0, { ...ZOOM, trigger: "ctrlClick" }, CURSOR);
    expect(res.segments.length).toBe(1);
    expect(res.segments[0].x).toBeCloseTo(0.2, 2);
  });
});

describe("виртуальная камера", () => {
  it("клик у края: центр клампится в границы кадра", () => {
    const events = click(2.0, 0.02, 0.02);
    const res = analyzeSession(events, GEO, 5.0, ZOOM, CURSOR);
    const track = res.cameraTrack;
    // В середине hold (t=2.5) камера должна быть близка к цели, но в границах
    const at = track[Math.round(2.5 * 60)];
    const half = 1 / (2 * 1.6);
    expect(at.cx).toBeGreaterThanOrEqual(half - 1e-6);
    expect(at.cy).toBeGreaterThanOrEqual(half - 1e-6);
  });

  it("в начале и конце — wide (zoom=1)", () => {
    const events = click(3.0, 0.5, 0.5);
    const res = analyzeSession(events, GEO, 7.0, ZOOM, CURSOR);
    const track = res.cameraTrack;
    expect(track[0].zoom).toBeCloseTo(1.0, 3);
    expect(track[track.length - 1].zoom).toBeCloseTo(1.0, 3);
    // В середине hold — приближение к defaultZoom
    const mid = track[Math.round(3.4 * 60)];
    expect(mid.zoom).toBeGreaterThan(1.3);
    // Камера не выходит за границы
    for (const s of track) {
      expect(s.cx).toBeGreaterThanOrEqual(0);
      expect(s.cx).toBeLessThanOrEqual(1);
      expect(s.cy).toBeGreaterThanOrEqual(0);
      expect(s.cy).toBeLessThanOrEqual(1);
      expect(s.zoom).toBeGreaterThanOrEqual(1);
    }
  });

  it("zoom disabled → камера всегда wide", () => {
    const events = click(3.0, 0.5, 0.5);
    const res = analyzeSession(events, GEO, 6.0, { ...ZOOM, enabled: false }, CURSOR);
    expect(res.segments.length).toBe(0);
    for (const s of res.cameraTrack) expect(s.zoom).toBeCloseTo(1.0, 5);
  });
});

describe("курсор", () => {
  it("snap на клик: позиция клика не искажается", () => {
    const events = click(2.0, 0.42, 0.37);
    const res = analyzeSession(events, GEO, 4.0, ZOOM, CURSOR);
    const frame = res.cursorTrack[Math.round(2.0 * 60)];
    expect(frame.x).toBeCloseTo(0.42, 3);
    expect(frame.y).toBeCloseTo(0.37, 3);
  });

  it("idle: курсор скрывается после паузы", () => {
    const events = [...click(1.0, 0.5, 0.5), move(2.0, 0.6, 0.6)];
    const res = analyzeSession(events, GEO, 6.0, ZOOM, CURSOR);
    const late = res.cursorTrack[Math.round(4.5 * 60)]; // 2.5s после движения
    expect(late.alpha).toBe(0);
  });

  it("smoothing off повторяет сырую позицию", () => {
    const events = [move(0.1, 0.1, 0.1), move(0.5, 0.8, 0.8), move(0.9, 0.2, 0.2)];
    const track = solveCursorTrack(
      normalizeEvents(events, 1.5).events,
      [],
      1.5,
      60,
      { ...DEFAULT_PARAMS, cursorSmoothing: "off" },
      1920,
    );
    const f = track[Math.round(0.7 * 60)]; // после события 0.5, до 0.9
    expect(f.x).toBeCloseTo(0.8, 3);
    expect(f.y).toBeCloseTo(0.8, 3);
  });

  it("за пределами записи курсор скрыт", () => {
    const events: InputEvent[] = [
      move(0.5, 1.4, 0.5), // out: true будет установлен ниже вручную
    ];
    events[0] = { ...events[0], out: true } as InputEvent;
    const res = analyzeSession(events, GEO, 2.0, ZOOM, CURSOR);
    expect(res.cursorTrack[Math.round(1.0 * 60)].alpha).toBe(0);
  });
});

describe("синхронизация часов", () => {
  it("смещение: события переносятся на таймлайн видео", () => {
    const events = click(3.0, 0.5, 0.5);
    const res = analyzeSession(events, GEO, 6.0, ZOOM, CURSOR, 1.0);
    // клик t=3.0 (часы событий) → t=2.0 на таймлайне видео, минус lead-in
    expect(res.segments.length).toBe(1);
    expect(res.segments[0].start).toBeCloseTo(2.0 - 0.32, 2);
  });

  it("события до первого кадра видео отбрасываются", () => {
    const events = [...click(0.5, 0.3, 0.3), ...click(2.5, 0.6, 0.6)];
    const res = analyzeSession(events, GEO, 5.0, ZOOM, CURSOR, 1.0);
    expect(res.segments.length).toBe(1);
    expect(res.segments[0].x).toBeCloseTo(0.6, 2);
  });

  it("focused: камера успевает к моменту клика (≥90% зума)", () => {
    const events = click(2.0, 0.5, 0.5);
    const res = analyzeSession(events, GEO, 5.0, ZOOM, CURSOR);
    const at = res.cameraTrack[Math.round(2.0 * 60)];
    expect(at.zoom).toBeGreaterThan(1 + (1.6 - 1) * 0.9);
  });
});

describe("ключевые кадры цели", () => {
  it("между далёкими сегментами есть wide, переходы скользят", () => {
    const segments = buildSegments(
      detectActions([...click(1.0, 0.1, 0.1), ...click(4.0, 0.9, 0.9)], DEFAULT_PARAMS, 1920, 1080),
      "allClicks",
      DEFAULT_PARAMS,
      1920,
      1080,
      7.0,
    );
    const kfs = buildTargetKeyframes(segments, 7.0, DEFAULT_PARAMS);
    // есть кадр выхода в wide между сегментами и возврат в wide в конце
    const wideKfs = kfs.filter((k) => k.zoom === 1);
    expect(wideKfs.length).toBeGreaterThanOrEqual(2);
    expect(kfs[kfs.length - 1].zoom).toBe(1);
    // времена монотонны
    for (let i = 1; i < kfs.length; i++) expect(kfs[i].t).toBeGreaterThan(kfs[i - 1].t);
  });

  it("близкие сегменты (handoff) без wide: цель скользит напрямую", () => {
    const segments = buildSegments(
      detectActions([...click(1.0, 0.1, 0.1), ...click(2.2, 0.85, 0.85)], DEFAULT_PARAMS, 1920, 1080),
      "allClicks",
      DEFAULT_PARAMS,
      1920,
      1080,
      5.0,
    );
    expect(segments.length).toBe(2);
    const kfs = buildTargetKeyframes(segments, 5.0, DEFAULT_PARAMS);
    // между концом первого и началом второго не должно быть wide-кадра
    const between = kfs.filter(
      (k) => k.t > segments[0].end - 0.05 && k.t < segments[1].start + 0.35 && k.zoom === 1,
    );
    expect(between.length).toBe(0);
  });

  it("cursor-follow: камера в зуме следует за курсором (§6.2)", () => {
    // клик слева, затем во время hold курсор уходит вправо-вниз
    const events: InputEvent[] = [
      ...click(2.0, 0.3, 0.3),
      move(2.3, 0.7, 0.7),
      move(2.5, 0.72, 0.72),
    ];
    const res = analyzeSession(events, GEO, 6.0, ZOOM, CURSOR);
    expect(res.segments.length).toBe(1);
    // конец сегмента (2.8): цель камеры уже у новой позиции курсора
    const i = Math.round(2.8 * 60);
    const cam = res.cameraTrack[i];
    expect(cam.cx).toBeGreaterThan(0.55);
    expect(cam.cy).toBeGreaterThan(0.55);
  });
});
