/**
 * Шаг 2 анализа: сырые события → действия высокого уровня
 * (docs/zoom-logic.md §4). Клик = mouseDown + близкий mouseUp;
 * drag и длинный клик не распадаются на обычные клики.
 */
import type { Action, ClickAction, ClickKind, InputEvent, TypingAction } from "./types";
import type { AnalysisParams } from "./presets";
import { distDiag } from "./normalize";

export function detectActions(
  events: InputEvent[],
  params: AnalysisParams,
  width: number,
  height: number,
): Action[] {
  const clicks: ClickAction[] = [];
  const typing: TypingAction[] = [];

  // --- Клики ---
  let press: Extract<InputEvent, { type: "mouseDown" }> | null = null;
  let pressMoved = 0; // накопленное смещение при нажатой кнопке

  for (const e of events) {
    if (e.type === "mouseDown" && e.button === "left") {
      press = e;
      pressMoved = 0;
    } else if (e.type === "pointerMove" && press) {
      pressMoved = Math.max(
        pressMoved,
        distDiag(press.x, press.y, e.x, e.y, width, height),
      );
    } else if (e.type === "mouseUp" && e.button === "left" && press) {
      const durMs = (e.t - press.t) * 1000;
      let kind: ClickKind;
      if (pressMoved > params.dragDistance) {
        kind = "drag";
      } else if (durMs >= params.longClickMs) {
        kind = "longClick";
      } else {
        kind = "click";
      }
      clicks.push({
        kind,
        t: press.t,
        x: press.x,
        y: press.y,
        modifiers: press.modifiers,
      });
      press = null;
    }
  }

  // --- Склейка двойных кликов ---
  const mergedClicks: ClickAction[] = [];
  for (const c of clicks) {
    const prev = mergedClicks[mergedClicks.length - 1];
    if (
      prev &&
      prev.kind === "click" &&
      c.kind === "click" &&
      (c.t - prev.t) * 1000 <= params.doubleClickMs &&
      distDiag(prev.x, prev.y, c.x, c.y, width, height) <= params.doubleClickDist
    ) {
      mergedClicks[mergedClicks.length - 1] = {
        ...c,
        kind: "doubleClick",
        t: prev.t,
      };
    } else {
      mergedClicks.push(c);
    }
  }

  // --- Typing-секции (§4): ритм printable-клавиш, один кандидат на секцию ---
  let buf: { t: number }[] = [];
  let lastCursor: { x: number; y: number; t: number } | null = null;
  const flushTyping = () => {
    if (buf.length >= params.typingMinKeys && lastCursor) {
      typing.push({
        kind: "typing",
        t: buf[0].t,
        tEnd: buf[buf.length - 1].t,
        x: lastCursor.x,
        y: lastCursor.y,
      });
    }
    buf = [];
  };
  for (const e of events) {
    if (e.type === "pointerMove" && !e.out) {
      lastCursor = { x: e.x, y: e.y, t: e.t };
      // перемещение курсора прерывает текущий буфер набора
      flushTyping();
    } else if (e.type === "keyDown") {
      if (e.keyClass === "printable") {
        if (buf.length && (e.t - buf[buf.length - 1].t) * 1000 > params.typingGapMs) {
          flushTyping();
        }
        buf.push({ t: e.t });
      } else if (e.keyClass === "enter" || e.keyClass === "escape") {
        flushTyping();
      }
    }
  }
  flushTyping();

  // Объединяем и сортируем по времени; typing — слабый сигнал, клики главнее
  const all = [...mergedClicks, ...typing];
  all.sort((a, b) => a.t - b.t);
  return all;
}
