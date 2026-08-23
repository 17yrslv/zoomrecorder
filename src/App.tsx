import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import AutoPipeline from "./autopipeline/AutoPipeline";
import "./styles.css";

interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

interface StatusInfo {
  state: "idle" | "recording";
  durationSec: number;
  frames: number;
  sessionId: string | null;
  sessionDir: string | null;
  width: number;
  height: number;
  fps: number;
}

interface SessionResult {
  sessionId: string;
  sessionDir: string;
  sourceVideo: string;
  eventsFile: string;
  geometryFile: string;
  durationSec: number;
  framesRecorded: number;
}

interface ZoomSettings {
  enabled: boolean;
  trigger: "allClicks" | "ctrlClick" | "longClick";
  defaultZoom: number;
  maxZoom: number;
  profile: "focused" | "smooth";
}

interface CursorSettings {
  style: string;
  sizeScale: number;
  smoothing: "off" | "stiff" | "default" | "gentle";
  idleHideMs: number;
}

interface AppConfig {
  monitorIndex: number | null;
  fps: number;
  bitrateMbps: number;
  outputDir: string;
  zoom: ZoomSettings;
  cursor: CursorSettings;
}

const DEFAULT_CONFIG: AppConfig = {
  monitorIndex: null,
  fps: 60,
  bitrateMbps: 0,
  outputDir: "",
  zoom: {
    enabled: true,
    trigger: "allClicks",
    defaultZoom: 1.6,
    maxZoom: 3.0,
    profile: "smooth",
  },
  cursor: {
    style: "default",
    sizeScale: 1.0,
    smoothing: "default",
    idleHideMs: 1200,
  },
};

function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === null || patch === undefined) return base;
  if (typeof base !== "object" || base === null || Array.isArray(base)) return patch as T;
  if (typeof patch !== "object" || Array.isArray(patch)) return patch as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    out[k] = k in out ? deepMerge((base as Record<string, unknown>)[k], v) : v;
  }
  return out as T;
}

function fmtDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export default function App() {
  // Скрытое окно "main" — хост авто-рендера; "settings" — окно настроек
  if (getCurrentWindow().label === "main") {
    return <AutoPipeline />;
  }
  return <SettingsApp />;
}

interface RenderProgress {
  sessionId: string;
  stage: "analyze" | "render" | "done" | "error";
  progress: number;
  outputPath?: string;
  error?: string;
}

function SettingsApp() {
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [renderProgress, setRenderProgress] = useState<RenderProgress | null>(null);
  const saveTimer = useRef<number | null>(null);

  useEffect(() => {
    invoke<MonitorInfo[]>("list_monitors").then(setMonitors).catch(() => {});
    invoke<Record<string, unknown>>("load_config")
      .then((raw) => setConfig(deepMerge(DEFAULT_CONFIG, raw)))
      .finally(() => setConfigLoaded(true));

    const poll = window.setInterval(() => {
      invoke<StatusInfo>("get_status").then(setStatus).catch(() => {});
    }, 400);

    // Остановка записи: скрытое окно рендерит видео, следим за прогрессом
    const stoppedPromise = listen<SessionResult>("recording-stopped", (ev) => {
      setRenderProgress({ sessionId: ev.payload.sessionId, stage: "analyze", progress: 0 });
    });
    const progressPromise = listen<RenderProgress>("render-progress", (ev) => {
      setRenderProgress(ev.payload);
    });

    return () => {
      window.clearInterval(poll);
      stoppedPromise.then((un) => un());
      progressPromise.then((un) => un());
    };
  }, []);

  // Автосохранение конфига с дебаунсом
  useEffect(() => {
    if (!configLoaded) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      invoke("save_config", { config }).catch(console.error);
    }, 500);
  }, [config, configLoaded]);

  const toggleRecording = useCallback(async () => {
    const result = await invoke<string>("toggle_recording");
    if (result.startsWith("error:")) {
      alert(`Не удалось ${status?.state === "recording" ? "остановить" : "начать"} запись: ${result.slice(6)}`);
      return;
    }
    if (result === "recording") {
      setRenderProgress(null);
    }
    invoke<StatusInfo>("get_status").then(setStatus).catch(() => {});
  }, [status?.state]);

  const recording = status?.state === "recording";
  const expectedFrames = status ? Math.round(status.durationSec * status.fps) : 0;
  const dropPct =
    recording && expectedFrames > 100
      ? Math.max(0, (1 - status!.frames / expectedFrames) * 100)
      : 0;

  const update = <K extends keyof AppConfig>(key: K, value: AppConfig[K]) =>
    setConfig((c) => ({ ...c, [key]: value }));
  const updateZoom = (patch: Partial<ZoomSettings>) =>
    setConfig((c) => ({ ...c, zoom: { ...c.zoom, ...patch } }));
  const updateCursor = (patch: Partial<CursorSettings>) =>
    setConfig((c) => ({ ...c, cursor: { ...c.cursor, ...patch } }));

  return (
    <div className="app">
      <header className="header">
        <div className="header-title">
          <span className="rec-dot" data-state={recording ? "rec" : "idle"} />
          <h1>ZoomRecorder</h1>
        </div>
        <div className="header-status">
          {recording ? (
            <>
              <span className="timer">{fmtDuration(status!.durationSec)}</span>
              <span className="meta">
                {status!.width}×{status!.height} · {status!.frames} кадров
                {dropPct > 3 && <span className="warn"> · потеряно {dropPct.toFixed(1)}%</span>}
              </span>
            </>
          ) : renderProgress?.stage === "analyze" ? (
            <span className="meta processing">Анализ записи…</span>
          ) : renderProgress?.stage === "render" ? (
            <span className="meta processing">
              Рендер видео… {Math.round(renderProgress.progress * 100)}%
            </span>
          ) : renderProgress?.stage === "done" ? (
            <span className="meta done">Готово: {renderProgress.outputPath}</span>
          ) : renderProgress?.stage === "error" ? (
            <span className="meta warn" title={renderProgress.error}>
              Ошибка рендера — исходник сохранён в сессии
            </span>
          ) : (
            <span className="meta">Готов к записи</span>
          )}
        </div>
      </header>

      <button
        className={`record-btn ${recording ? "stop" : ""}`}
        onClick={toggleRecording}
        disabled={!configLoaded}
      >
        {recording ? "Остановить запись" : "Начать запись"}
        <span className="hotkey">Ctrl+Alt+R</span>
      </button>

      <section className="card">
        <h2>Источник</h2>
        <label className="field">
          <span>Монитор</span>
          <select
            value={config.monitorIndex === null ? "" : String(config.monitorIndex)}
            disabled={recording}
            onChange={(e) =>
              update("monitorIndex", e.target.value === "" ? null : Number(e.target.value))
            }
          >
            <option value="">Основной (авто)</option>
            {monitors.map((m) => (
              <option key={m.index} value={m.index}>
                {m.name} — {m.width}×{m.height}
                {m.isPrimary ? " (основной)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Частота кадров</span>
          <select
            value={config.fps}
            disabled={recording}
            onChange={(e) => update("fps", Number(e.target.value))}
          >
            <option value={60}>60 fps</option>
            <option value={30}>30 fps</option>
          </select>
        </label>
        <label className="field">
          <span>Битрейт, Мбит/с (0 = авто)</span>
          <input
            type="number"
            min={0}
            max={120}
            step={2}
            value={config.bitrateMbps}
            disabled={recording}
            onChange={(e) => update("bitrateMbps", Number(e.target.value))}
          />
        </label>
      </section>

      <section className="card">
        <h2>Автозум</h2>
        <label className="field row">
          <input
            type="checkbox"
            checked={config.zoom.enabled}
            onChange={(e) => updateZoom({ enabled: e.target.checked })}
          />
          <span>Включить автозум к кликам</span>
        </label>
        <label className="field">
          <span>Триггер зума</span>
          <select
            value={config.zoom.trigger}
            onChange={(e) => updateZoom({ trigger: e.target.value as ZoomSettings["trigger"] })}
          >
            <option value="allClicks">Все клики</option>
            <option value="ctrlClick">Только Ctrl+клик</option>
            <option value="longClick">Только длинные клики</option>
          </select>
        </label>
        <label className="field">
          <span>Увеличение: ×{config.zoom.defaultZoom.toFixed(1)}</span>
          <input
            type="range"
            min={1}
            max={config.zoom.maxZoom}
            step={0.1}
            value={config.zoom.defaultZoom}
            onChange={(e) => updateZoom({ defaultZoom: Number(e.target.value) })}
          />
        </label>
        <label className="field">
          <span>Характер движения</span>
          <select
            value={config.zoom.profile}
            onChange={(e) => updateZoom({ profile: e.target.value as ZoomSettings["profile"] })}
          >
            <option value="focused">Focused — быстрый и точный</option>
            <option value="smooth">Smooth — плавный, кинематографичный</option>
          </select>
        </label>
      </section>

      <section className="card">
        <h2>Курсор</h2>
        <label className="field">
          <span>Сглаживание</span>
          <select
            value={config.cursor.smoothing}
            onChange={(e) =>
              updateCursor({ smoothing: e.target.value as CursorSettings["smoothing"] })
            }
          >
            <option value="off">Выключено</option>
            <option value="stiff">Stiff — почти без инерции</option>
            <option value="default">Default — стандартное</option>
            <option value="gentle">Gentle — мягкое, с инерцией</option>
          </select>
        </label>
        <label className="field">
          <span>Размер: ×{config.cursor.sizeScale.toFixed(2)}</span>
          <input
            type="range"
            min={0.5}
            max={2}
            step={0.05}
            value={config.cursor.sizeScale}
            onChange={(e) => updateCursor({ sizeScale: Number(e.target.value) })}
          />
        </label>
        <label className="field">
          <span>Скрывать после простоя, мс</span>
          <input
            type="number"
            min={0}
            max={10000}
            step={100}
            value={config.cursor.idleHideMs}
            onChange={(e) => updateCursor({ idleHideMs: Number(e.target.value) })}
          />
        </label>
      </section>

      <section className="card">
        <h2>Вывод</h2>
        <label className="field">
          <span>Папка для видео (пусто = Видео/ZoomRecorder)</span>
          <input
            type="text"
            value={config.outputDir}
            placeholder="Например: D:\Video\ZoomRecorder"
            onChange={(e) => update("outputDir", e.target.value)}
          />
        </label>
        <button
          className="link-btn"
          onClick={() => invoke("open_folder").catch(console.error)}
        >
          Открыть папку записей
        </button>
      </section>

      <footer className="footer">
        Запись и финальное видео создаются автоматически: остановите запись по Ctrl+Alt+R —
        и готовый файл с зумом появится в папке записей.
      </footer>
    </div>
  );
}
