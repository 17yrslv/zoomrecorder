/**
 * Авто-рендер финального видео после записи (docs/zoom-logic.md §18):
 * source.mp4 + метаданные → анализ → виртуальная камера + курсор → final.mp4.
 * Декод и кодирование — WebCodecs через mediabunny, файлы читаются/пишутся
 * бинарными Rust-командами (без загрузки всего файла в память).
 */
import {
  CanvasSource,
  CustomSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  StreamTargetChunk,
  VideoSampleSink,
} from "mediabunny";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { analyzeSession } from "../analysis/pipeline";
import type { Geometry, ZoomTrigger } from "../analysis/types";
import { drawFrame } from "../render/renderer";

export interface SessionPayload {
  sessionId: string;
  sessionDir: string;
  sourceVideo: string;
  eventsFile: string;
  geometryFile: string;
  durationSec: number;
  framesRecorded: number;
  width: number;
  height: number;
  fps: number;
  /** Смещение часов событий относительно видео (сек). */
  videoClockOffsetSec?: number;
}

export interface RenderSettings {
  zoom: {
    enabled: boolean;
    trigger: ZoomTrigger;
    defaultZoom: number;
    maxZoom: number;
    profile: "focused" | "smooth";
  };
  cursor: {
    smoothing: "off" | "stiff" | "default" | "gentle";
    idleHideMs: number;
    sizeScale: number;
  };
  bitrateMbps: number; // 0 = авто
}

interface ProgressEvent {
  sessionId: string;
  stage: "analyze" | "render" | "done" | "error";
  progress: number;
  outputPath?: string;
  error?: string;
}

async function report(p: ProgressEvent) {
  await emit("render-progress", p);
}

/** Бинарное чтение диапазона файла через Rust. */
function makeFileSource(path: string): CustomSource {
  return new CustomSource({
    getSize: async () => {
      const s = await invoke<number>("get_file_size", { path });
      return s;
    },
    read: async (start, end) => {
      const len = end - start;
      const result = await invoke<Uint8Array | ArrayBuffer>("read_range", {
        path,
        start,
        len,
      });
      // Tauri возвращает бинарные тела как ArrayBuffer или Uint8Array
      if (result instanceof Uint8Array) return result;
      return new Uint8Array(result);
    },
  });
}

/** Запись чанков финального MP4 через Rust (позиционно, бинарно). */
function makeFileTarget(path: string, chunkSize = 4 << 20): StreamTarget {
  const encoder = new TextEncoder();
  const pathBytes = encoder.encode(path);
  return new StreamTarget(
    new WritableStream<StreamTargetChunk>({
      async write(chunk) {
        if (chunk.type !== "write") return;
        const pos = BigInt(chunk.position);
        const payload = new Uint8Array(10 + pathBytes.length + chunk.data.byteLength);
        const view = new DataView(payload.buffer);
        view.setBigUint64(0, pos, true);
        view.setUint16(8, pathBytes.length, true);
        payload.set(pathBytes, 10);
        payload.set(chunk.data, 10 + pathBytes.length);
        await invoke("write_render_chunk", payload);
      },
    }),
    { chunked: true, chunkSize },
  );
}

function autoBitrate(w: number, h: number, fps: number, configured: number): number {
  if (configured > 0) return Math.round(configured * 1_000_000);
  const auto = w * h * fps * 0.2;
  return Math.round(Math.min(60_000_000, Math.max(8_000_000, auto)));
}

export async function renderSession(
  session: SessionPayload,
  settings: RenderSettings,
): Promise<string> {
  const jslog = (m: string) => invoke("js_log", { message: m }).catch(() => {});
  await report({ sessionId: session.sessionId, stage: "analyze", progress: 0 });
  jslog(`analyze: ${session.sessionId}`);

  // 1. Метаданные сессии
  const eventsText = await invoke<string>("read_text_file", { path: session.eventsFile });
  const geometryText = await invoke<string>("read_text_file", { path: session.geometryFile });
  const geometry = JSON.parse(geometryText) as Geometry;
  geometry.frameRate = geometry.frameRate || session.fps || 60;

  // 2. Анализ: события → сегменты → треки камеры и курсора.
  // События переносятся на таймлайн видео (компенсация инициализации захвата),
  // иначе зум отстаёт от кликов на доли секунды.
  const offset = session.videoClockOffsetSec ?? 0;
  jslog(`анализ: смещение часов ${offset.toFixed(3)}с`);
  const analysis = analyzeSession(
    eventsText,
    geometry,
    session.durationSec,
    settings.zoom,
    { smoothing: settings.cursor.smoothing, idleHideMs: settings.cursor.idleHideMs },
    offset,
  );
  await report({ sessionId: session.sessionId, stage: "analyze", progress: 1 });

  // 3. Декод исходника
  jslog("открываем source.mp4");
  const input = new Input({
    formats: [MP4],
    source: makeFileSource(session.sourceVideo),
  });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error("в source.mp4 нет видеодорожки");
  const sink = new VideoSampleSink(track);
  jslog("видеодорожка открыта");

  // 4. Канвас + выходной контейнер
  const canvas = new OffscreenCanvas(geometry.physicalWidth, geometry.physicalHeight);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("не удалось создать 2D-контекст");

  const finalPath = `${session.sessionDir.replace(/[\\/]+$/, "")}/final.mp4`;
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: false }),
    target: makeFileTarget(finalPath),
  });
  const bitrate = autoBitrate(
    geometry.physicalWidth,
    geometry.physicalHeight,
    geometry.frameRate,
    settings.bitrateMbps,
  );
  const videoSource = new CanvasSource(canvas, { codec: "avc", bitrate });
  output.addVideoTrack(videoSource, { frameRate: geometry.frameRate });
  await output.start();
  jslog("выходной контейнер запущен");

  // 5. Покадровый рендер: камера + курсор поверх исходника
  const totalFrames = Math.max(1, Math.round(analysis.duration * geometry.frameRate));
  let frame = 0;
  let prevT: number | null = null;
  let pending: { t: number } | null = null;

  for await (const sample of sink.samples()) {
    const t = sample.timestamp;
    if (pending) {
      const dur = Math.max(1 / 1000, t - pending.t);
      await videoSource.add(pending.t, dur);
      frame++;
      if (frame % 120 === 0) {
        await report({
          sessionId: session.sessionId,
          stage: "render",
          progress: Math.min(0.99, frame / totalFrames),
        });
      }
    }
    drawFrame(ctx, sample, t, analysis, geometry, {
      cursorSizeScale: settings.cursor.sizeScale ?? 1,
    });
    pending = { t };
    sample.close();
    prevT = t;
  }
  void prevT;

  if (pending) {
    await videoSource.add(pending.t, 1 / geometry.frameRate);
    frame++;
  }

  await report({ sessionId: session.sessionId, stage: "render", progress: 1 });
  jslog(`кадров отрендерено: ${frame}`);

  // 6. Финализация контейнера и перенос в папку вывода
  await videoSource.close();
  await output.finalize();
  jslog("контейнер финализирован");

  const outPath = await invoke<string>("finish_render", { sessionDir: session.sessionDir });
  invoke("render_done", { outputPath: outPath }).catch(() => {});
  await report({
    sessionId: session.sessionId,
    stage: "done",
    progress: 1,
    outputPath: outPath,
  });
  return outPath;
}
