/**
 * Отладка: печатает положение виртуальной камеры в заданные моменты времени
 * для реальной сессии (использует тот же пайплайн анализа, что и рендер).
 * Запуск: npx tsx scripts/debug-camera.ts <sessionDir> t1 t2 ...
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { analyzeSession } from "../src/analysis/pipeline";
import type { Geometry } from "../src/analysis/types";

const [sessionDir, offsetArg, ...timeArgs] = process.argv.slice(2);
if (!sessionDir) {
  console.error("usage: debug-camera.ts <sessionDir> <offsetSec|-> t1 t2 ...");
  process.exit(1);
}
const offset = offsetArg && offsetArg !== "-" && !Number.isNaN(Number(offsetArg)) ? Number(offsetArg) : 0;
const times = timeArgs;

const eventsText = fs.readFileSync(path.join(sessionDir, "events.jsonl"), "utf-8");
const geometry = JSON.parse(
  fs.readFileSync(path.join(sessionDir, "geometry.json"), "utf-8"),
) as Geometry;
const duration = Number(process.argv[4] ? undefined : 0); // заглушка

// длительность из метаданных рендера: последний ключ/клик или 12с — берём max(t событий)+1
const lines = eventsText.split("\n").filter(Boolean);
const lastT = Math.max(...lines.map((l) => JSON.parse(l).t as number));

const analysis = analyzeSession(
  eventsText,
  geometry,
  Math.max(lastT + 0.5, 11),
  { enabled: true, trigger: "allClicks", defaultZoom: 1.6, maxZoom: 3.0, profile: "focused" },
  { smoothing: "default", idleHideMs: 1200 }, offset,
);

console.log("segments:");
for (const s of analysis.segments) {
  console.log(
    `  ${s.id}: [${s.start.toFixed(2)}..${s.end.toFixed(2)}] focus=(${s.x.toFixed(3)},${s.y.toFixed(3)}) zoom=${s.zoom.toFixed(2)}`,
  );
}
console.log("camera at times:");
for (const t of times.map(Number)) {
  const i = Math.min(analysis.cameraTrack.length - 1, Math.max(0, Math.round(t * geometry.frameRate)));
  const c = analysis.cameraTrack[i];
  const W = geometry.physicalWidth;
  const H = geometry.physicalHeight;
  const vw = W / c.zoom;
  const vh = H / c.zoom;
  const sx = Math.min(Math.max(c.cx * W - vw / 2, 0), W - vw);
  const sy = Math.min(Math.max(c.cy * H - vh / 2, 0), H - vh);
  console.log(
    `  t=${t}: cx=${c.cx.toFixed(4)} cy=${c.cy.toFixed(4)} zoom=${c.zoom.toFixed(3)} → crop ${Math.round(sx)},${Math.round(sy)} ${Math.round(vw)}x${Math.round(vh)}`,
  );
}
