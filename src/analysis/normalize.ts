/**
 * Шаг 1 анализа: нормализация сырого потока событий (docs/zoom-logic.md §4).
 * Сглаженный трек строится отдельно — сырые данные остаются истиной.
 */
import type { InputEvent } from "./types";

export interface NormalizedEvents {
  events: InputEvent[];
  duration: number;
}

export function parseEventsJsonl(text: string): InputEvent[] {
  const out: InputEvent[] = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s) as InputEvent);
    } catch {
      // битая строка (например, при остановке в момент записи) — пропускаем
    }
  }
  return out;
}

export function normalizeEvents(
  raw: InputEvent[],
  durationHint: number,
): NormalizedEvents {
  // 1. Сортировка по монотонному времени
  const events = [...raw].sort((a, b) => a.t - b.t);

  // 2. Отбрасываем события до старта и после остановки
  const clipped = events.filter((e) => e.t >= 0 && e.t <= durationHint + 0.5);

  // 3. Дедупликация подряд идущих pointerMove с одинаковой позицией
  const deduped: InputEvent[] = [];
  for (const e of clipped) {
    const prev = deduped[deduped.length - 1];
    if (
      e.type === "pointerMove" &&
      prev?.type === "pointerMove" &&
      Math.abs(prev.x - e.x) < 1e-6 &&
      Math.abs(prev.y - e.y) < 1e-6 &&
      e.t - prev.t < 0.05
    ) {
      continue;
    }
    deduped.push(e);
  }

  // 4. Длительность: максимум подсказки и последнего события
  const lastT = deduped.length ? deduped[deduped.length - 1].t : 0;
  const duration = Math.max(durationHint, lastT);

  return { events: deduped, duration };
}

/**
 * Дистанция в долях диагонали кадра (для mergeDistance, doubleClickDist).
 * Нормализованные координаты анизотропны — переводим в пиксели через геометрию.
 */
export function distDiag(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number,
  height: number,
): number {
  const dx = (x1 - x2) * width;
  const dy = (y1 - y2) * height;
  const diag = Math.hypot(width, height);
  return Math.hypot(dx, dy) / diag;
}
