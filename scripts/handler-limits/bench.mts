// FHR#74 per-handler limits: how long each official handler's fhr-wasm-1 module
// takes, and how much memory it leaves, diffing (and merging) pairs of growing
// size, through ForgeHub's own runtime. A fresh worker per call (recycle at 0),
// a 120 s timeout so the true time shows.
// usage, from the repository root (see README.md here):
//   npx --prefix apps/api tsx scripts/handler-limits/bench.mts <modules dir> scripts/handler-limits/gen.py <work dir> <handler>[,<handler>…] [sizes in MiB, default 8,16,32,64,128]
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { instantiateWasmHandler, type WasmHandler } from "../../apps/api/src/fhr/wasm-runtime.ts";

const [MODS, GEN, WORK, FORMATS, SIZES] = process.argv.slice(2);
const sizes = (SIZES ?? "8,16,32,64,128").split(",").map(Number);
mkdirSync(WORK!, { recursive: true });

let lastMemory = 0;
let patched = false;
function watchMemory(h: WasmHandler) {
  if (patched) return;
  const proto = Object.getPrototypeOf(h) as { spawn: () => Promise<void> };
  const spawn = proto.spawn;
  proto.spawn = function (this: { worker: import("node:worker_threads").Worker }) {
    const p = spawn.call(this);
    this.worker.on("message", (m: { type: string; memoryBytes?: number }) => {
      if (m.type === "result") lastMemory = m.memoryBytes ?? 0;
    });
    return p;
  };
  patched = true;
}

const MiB = 1024 * 1024;
async function timed(fn: () => Promise<unknown>): Promise<string> {
  const t = performance.now();
  try {
    await fn();
    return `${Math.round(performance.now() - t)} ms, ${Math.round(lastMemory / MiB)} MiB`;
  } catch (e) {
    return `ERROR after ${Math.round(performance.now() - t)} ms: ${(e as Error).message.slice(0, 120)}`;
  }
}

for (const fmt of FORMATS!.split(",")) {
  const wasm = readFileSync(join(MODS!, `forge-handler-${fmt}.fhr1.wasm`));
  const h = await instantiateWasmHandler(wasm, fmt, { timeoutMs: 120_000, recycleBytes: 0, onLog: () => {} });
  watchMemory(h);
  for (const size of sizes) {
    const base = join(WORK!, `${fmt}-base`);
    const head = join(WORK!, `${fmt}-head`);
    execFileSync("python3", ["-I", GEN!, fmt, String(size), base, head]);
    const b = readFileSync(base);
    const hd = readFileSync(head);
    // A tiny call first: the worker spawned at load isn't watched, the next one (measured) is.
    if (size === sizes[0]) await h.diff(b.subarray(0, 0), b.subarray(0, 0)).catch(() => {});
    lastMemory = 0;
    const diff = await timed(() => h.diff(b, hd));
    let merge = "n/a";
    if (h.semanticMerge && h.merge) {
      lastMemory = 0;
      merge = await timed(() => h.merge!(b, hd, b));
    }
    console.log(`${fmt}\t${(Math.max(b.length, hd.length) / MiB).toFixed(1)} MiB\tdiff ${diff}\tmerge ${merge}`);
    rmSync(base);
    rmSync(head);
    const ms = Number(/^(\d+) ms/.exec(diff)?.[1] ?? 1e9);
    if (diff.startsWith("ERROR") || ms > 20_000) break;
  }
  (h as unknown as { stop?: () => void }).stop?.();
}
process.exit(0);
