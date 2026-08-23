/**
 * Невидимый компонент скрытого окна "main": слушает остановку записи
 * и запускает авто-рендер. Очередь гарантирует один рендер за раз.
 */
import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { renderSession, type RenderSettings, type SessionPayload } from "./renderSession";

function jslog(msg: string) {
  invoke("js_log", { message: msg }).catch(() => {});
}

export default function AutoPipeline() {
  const busy = useRef(false);
  const queue = useRef<SessionPayload[]>([]);
  const seen = useRef<Set<string>>(new Set());

  useEffect(() => {
    jslog("AutoPipeline mounted");
    window.addEventListener("error", (e) => jslog(`window error: ${e.message}`));
    window.addEventListener("unhandledrejection", (e) =>
      jslog(`unhandled rejection: ${String(e.reason)}`),
    );

    async function enqueue(session: SessionPayload | null) {
      if (!session) return;
      if (seen.current.has(session.sessionId)) return;
      seen.current.add(session.sessionId);
      jslog(`render enqueued: ${session.sessionId}`);
      queue.current.push(session);
      void pump();
    }

    async function pump() {
      if (busy.current) return;
      const next = queue.current.shift();
      if (!next) return;
      busy.current = true;
      jslog(`render start: ${next.sessionId}`);
      try {
        await renderSession(next, await loadSettings());
      } catch (e) {
        jslog(`render FAILED: ${String(e)}`);
        const { emit } = await import("@tauri-apps/api/event");
        await emit("render-progress", {
          sessionId: next.sessionId,
          stage: "error",
          progress: 0,
          error: String(e),
        });
      } finally {
        busy.current = false;
        void pump();
      }
    }

    // Pull: сессия могла остановиться до загрузки этого окна
    invoke<SessionPayload | null>("take_pending_render")
      .then((s) => enqueue(s))
      .catch((e) => jslog(`take_pending_render error: ${String(e)}`));

    // Push: последующие остановки приходят событием
    const unlistenPromise = listen<SessionPayload>("recording-stopped", (ev) => {
      void enqueue(ev.payload);
    });

    return () => {
      unlistenPromise.then((un) => un());
    };
  }, []);

  return null;
}

async function loadSettings(): Promise<RenderSettings> {
  try {
    const cfg = await invoke<Record<string, unknown>>("load_config");
    const zoom = (cfg.zoom ?? {}) as RenderSettings["zoom"];
    const cursor = (cfg.cursor ?? {}) as RenderSettings["cursor"];
    return {
      zoom: {
        enabled: zoom.enabled !== false,
        trigger: zoom.trigger ?? "allClicks",
        defaultZoom: zoom.defaultZoom ?? 1.6,
        maxZoom: zoom.maxZoom ?? 3.0,
        profile: zoom.profile ?? "smooth",
      },
      cursor: {
        smoothing: cursor.smoothing ?? "default",
        idleHideMs: (cursor.idleHideMs as number) ?? 1200,
        sizeScale: (cursor.sizeScale as number) ?? 1,
      },
      bitrateMbps: (cfg.bitrateMbps as number) ?? 0,
    };
  } catch {
    return {
      zoom: {
        enabled: true,
        trigger: "allClicks",
        defaultZoom: 1.6,
        maxZoom: 3.0,
        profile: "smooth",
      },
      cursor: { smoothing: "default", idleHideMs: 1200, sizeScale: 1 },
      bitrateMbps: 0,
    };
  }
}
