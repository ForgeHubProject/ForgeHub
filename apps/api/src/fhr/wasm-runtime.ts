import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { StructuredDiff } from "./structured-diff.js";

/** One unresolved conflict a handler's merge reports, at a diff path. */
export type WasmConflict = { path: string; ours: unknown; theirs: unknown };

export type WasmMergeResult = { blob: Buffer; conflicts: WasmConflict[] };

export type WasmPreview = { bytes: Uint8Array; mediaType: string };

/** A GLB a handler imported from its own format (FHR SPEC §7 `import`). */
export type WasmImport = { bytes: Uint8Array };

export type WasmHandler = {
  diff(base: Buffer, head: Buffer): Promise<StructuredDiff>;
  /**
   * The media type of the handler's optional `preview` call (FHR SPEC §7);
   * null or absent when it has none — a format the browser draws from its own
   * bytes. Known once the worker is ready.
   */
  readonly previewType?: string | null;
  /** Convert one blob for display. Rejects when there is no previewType. */
  preview?(blob: Buffer): Promise<WasmPreview>;
  /**
   * Whether the handler declares a semantic merge (its `info` capabilities).
   * Absent or false: merge must not be asked for. Known once the worker is
   * ready, which instantiateWasmHandler awaits.
   */
  readonly semanticMerge?: boolean;
  /**
   * Three-way merge. The blob holds ours wherever the handler could not
   * reconcile, and `conflicts` says where; empty conflicts is a clean merge.
   */
  merge?(base: Buffer, ours: Buffer, theirs: Buffer): Promise<WasmMergeResult>;
  /**
   * Transcoding through glTF (FHR SPEC §7 `import` / `export`): a handler that
   * can read its format into a GLB, and one that can write a GLB out as its
   * format. Both false or absent for a handler that does neither. `formats`
   * is the extensions the handler owns — the targets `export` accepts.
   */
  readonly canImport?: boolean;
  readonly canExport?: boolean;
  readonly formats?: readonly string[];
  /** The handler's own format → a GLB, faithfully. Rejects unless canImport. */
  import?(blob: Buffer): Promise<WasmImport>;
  /** A GLB → one of `formats`. Rejects unless canExport. */
  export?(glb: Buffer, format: string): Promise<Uint8Array>;
  /**
   * A newer build has replaced this one: stop its worker once the calls in
   * flight settle. A later call still works (it respawns, then stops again).
   */
  retire?(): void;
  /**
   * Which wasm contract the build speaks: "fhr-wasm-1" (FHR SPEC §7, any
   * language) or "go-js" (the older Go-only build). Known once ready.
   */
  readonly abi?: WasmAbi;
};

export type WasmAbi = "fhr-wasm-1" | "go-js";

/**
 * Parse a wasm handler's merge output: JSON with the conflicts, and the merged
 * blob either as `bytes` (fhr-wasm-1, raw) or base64 in the JSON (a Go build).
 */
function parseMergeOutput(raw: string, handlerId: string, bytes?: Uint8Array): WasmMergeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`wasm ${handlerId}: unparseable merge output`);
  }
  const obj = parsed as { error?: string; blob?: string; conflicts?: WasmConflict[] };
  if (obj.error) throw new Error(`wasm ${handlerId}: ${obj.error}`);
  if (bytes) return { blob: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), conflicts: obj.conflicts ?? [] };
  if (typeof obj.blob !== "string") throw new Error(`wasm ${handlerId}: merge returned no blob`);
  return { blob: Buffer.from(obj.blob, "base64"), conflicts: obj.conflicts ?? [] };
}

const DEFAULT_WORKER = fileURLToPath(new URL("./wasm-worker.cjs", import.meta.url));
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * FHR_WASM_TIMEOUT_MS, or 5 s. Blank (as a compose file passes an unset
 * variable) or not a whole number above 0 means the default: read as a number,
 * "" would be a 0 ms timeout that fails every call.
 */
function timeoutFromEnv(): number {
  const raw = process.env["FHR_WASM_TIMEOUT_MS"]?.trim();
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (Number.isSafeInteger(n) && n > 0) return n;
  console.warn(`[fhr] ignoring FHR_WASM_TIMEOUT_MS=${JSON.stringify(raw)}: expected milliseconds above 0. Using ${DEFAULT_TIMEOUT_MS}.`);
  return DEFAULT_TIMEOUT_MS;
}

/**
 * A worker whose handler memory has grown past this is replaced after its call.
 * A wasm module's memory never shrinks, and without this one large model would
 * leave its handler holding that much until the API restarts. Measured on the
 * glTF handler (FHR#74): an 8 MB pair leaves ~40 MiB, 16 MB ~70 MiB, 32 MB
 * 200-330 MiB. A fresh worker costs ~60 ms, so files up to ~16 MB keep theirs.
 */
export const RECYCLE_MEMORY_BYTES = 128 * 1024 * 1024;

/**
 * The most input bytes that may wait for one handler. The calls are run one at
 * a time, and the waiting ones hold their files in memory; past this a call is
 * refused (WasmBusyError) rather than queued.
 */
export const MAX_QUEUED_BYTES = 256 * 1024 * 1024;

/** A call that ran past the timeout; its worker was stopped. */
export class WasmTimeoutError extends Error {
  constructor(
    readonly handlerId: string,
    readonly timeoutMs: number,
    what: string,
  ) {
    super(`wasm ${handlerId}: ${what} timed out after ${timeoutMs}ms`);
    this.name = "WasmTimeoutError";
  }
}

/** Refused without running: too much is already waiting for this handler. */
export class WasmBusyError extends Error {
  constructor(readonly handlerId: string) {
    super(`wasm ${handlerId}: too many files are waiting for this handler`);
    this.name = "WasmBusyError";
  }
}

type CallKind = "diff" | "merge" | "preview" | "import" | "export";
type WorkerResult = { raw?: string; bytes?: Uint8Array; mediaType?: string };
type Job = {
  what: CallKind;
  payload: Record<string, Buffer | string>;
  bytes: number;
  resolve: (r: WorkerResult) => void;
  reject: (e: Error) => void;
};

/** Parse a wasm handler's JSON diff output into a StructuredDiff. */
function parseDiffOutput(raw: string, handlerId: string): StructuredDiff {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`wasm ${handlerId}: unparseable diff output`);
  }
  const obj = parsed as { error?: string; format?: string; changes?: StructuredDiff["changes"] };
  if (obj.error) throw new Error(`wasm ${handlerId}: ${obj.error}`);
  return { version: "1.0", format: obj.format ?? handlerId, changes: obj.changes ?? [] };
}

const payloadBytes = (payload: Record<string, Buffer | string>) =>
  Object.values(payload).reduce((n, v) => n + (typeof v === "string" ? 0 : v.byteLength), 0);

/**
 * Runs an official FHR wasm handler in a Worker thread, one call at a time.
 *
 * - Each call is bounded by a timeout that starts when the worker is handed
 *   the call, so a call waiting behind a large one keeps its whole budget. A
 *   call that overruns terminates the worker (a synchronous wasm call cannot be
 *   interrupted otherwise) and rejects; the calls waiting behind it run on a
 *   fresh worker.
 * - After each call the worker reports its memory; past RECYCLE_MEMORY_BYTES
 *   it is replaced, so one large file doesn't keep its memory forever.
 * - Calls wait in this thread, not in the worker's message queue, and at most
 *   MAX_QUEUED_BYTES of input waits at once.
 *
 * Instances are reused across calls.
 */
class WasmWorkerHandler implements WasmHandler {
  private worker: Worker | null = null;
  private readyP: Promise<void> | null = null;
  private seq = 0;
  private queue: Job[] = [];
  private queuedBytes = 0;
  /** A call has left the queue and not settled: spawning a worker for it, or running. */
  private running = false;
  private inFlight: { id: number; job: Job; timer: NodeJS.Timeout } | null = null;
  private retired = false;
  semanticMerge = false;
  previewType: string | null = null;
  canImport = false;
  canExport = false;
  formats: readonly string[] = [];
  abi: WasmAbi | undefined = undefined;

  constructor(
    private readonly bytes: Buffer,
    private readonly handlerId: string,
    private readonly workerPath: string,
    private readonly timeoutMs: number,
    private readonly onLog: (line: string) => void,
    private readonly recycleBytes: number,
    private readonly maxQueuedBytes: number,
  ) {}

  private spawn(): Promise<void> {
    return new Promise<void>((resolveReady, rejectReady) => {
      const worker = new Worker(this.workerPath, { workerData: { bytes: this.bytes, handlerId: this.handlerId } });
      this.worker = worker;
      let ready = false;

      worker.on("message", (msg: {
        type: string;
        id?: number;
        raw?: string;
        bytes?: Uint8Array;
        mediaType?: string;
        error?: string;
        semanticMerge?: boolean;
        previewType?: string | null;
        canImport?: boolean;
        canExport?: boolean;
        formats?: string[];
        abi?: WasmAbi;
        line?: string;
        crashed?: boolean;
        memoryBytes?: number;
      }) => {
        if (msg.type === "log") {
          this.onLog(msg.line ?? "");
        } else if (msg.type === "ready") {
          ready = true;
          this.semanticMerge = msg.semanticMerge === true;
          this.previewType = msg.previewType ?? null;
          this.canImport = msg.canImport === true;
          this.canExport = msg.canExport === true;
          this.formats = msg.formats ?? [];
          this.abi = msg.abi;
          resolveReady();
        } else if (msg.type === "init-error") {
          rejectReady(new Error(`wasm ${this.handlerId} init: ${msg.error}`));
        } else if (msg.type === "result" && this.worker === worker) {
          const call = this.inFlight;
          if (!call || call.id !== msg.id) return;
          clearTimeout(call.timer);
          this.inFlight = null;
          // A crash leaves the handler's memory in an unknown state, and a large
          // call leaves it big: either way this worker goes before the next call.
          if (msg.crashed || (msg.memoryBytes ?? 0) > this.recycleBytes) this.stop();
          this.finish(() =>
            msg.error
              ? call.job.reject(new Error(`wasm ${this.handlerId}: ${msg.error}`))
              : call.job.resolve({ raw: msg.raw, bytes: msg.bytes, mediaType: msg.mediaType }),
          );
        }
      });
      worker.on("error", (err) => {
        if (!ready) rejectReady(err);
        // Only act if this is still the live worker — a terminated worker's late
        // error/exit must not tear down a freshly respawned replacement.
        if (this.worker === worker) this.lost(err);
      });
      worker.on("exit", (code) => {
        if (code !== 0 && this.worker === worker) {
          this.lost(new Error(`wasm ${this.handlerId}: worker exited with code ${code}`));
        }
      });
    });
  }

  /** The worker died: the call it was running fails, and the next one respawns it. */
  private lost(err: Error): void {
    const call = this.inFlight;
    this.inFlight = null;
    this.stop();
    if (call) {
      clearTimeout(call.timer);
      this.finish(() => call.job.reject(err));
    }
  }

  /** Tear the worker down; the next call respawns it. */
  private stop(): void {
    if (this.worker) {
      void this.worker.terminate();
      this.worker = null;
    }
    this.readyP = null;
  }

  retire(): void {
    this.retired = true;
    if (!this.running && this.queue.length === 0) this.stop();
  }

  private ensure(): Promise<void> {
    if (!this.readyP) this.readyP = this.spawn();
    return this.readyP;
  }

  /** Queue one call; it runs when the calls before it have. */
  private call(what: CallKind, payload: Record<string, Buffer | string>): Promise<WorkerResult> {
    const bytes = payloadBytes(payload);
    // A call that would wait is refused when too much is waiting already. One
    // that runs at once is never refused: the size cap bounds it (limits.ts).
    if ((this.running || this.queue.length > 0) && this.queuedBytes + bytes > this.maxQueuedBytes) {
      return Promise.reject(new WasmBusyError(this.handlerId));
    }
    return new Promise<WorkerResult>((resolve, reject) => {
      this.queue.push({ what, payload, bytes, resolve, reject });
      this.queuedBytes += bytes;
      this.next();
    });
  }

  /** Start the next waiting call, if none is running. */
  private next(): void {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) {
      // A retired build keeps no idle worker around.
      if (this.retired) this.stop();
      return;
    }
    this.queuedBytes -= job.bytes;
    this.running = true;
    this.ensure().then(
      () => this.dispatch(job),
      (err: unknown) => {
        // The worker never got ready: drop it, so the next call tries a new one.
        this.stop();
        this.finish(() => job.reject(err instanceof Error ? err : new Error(String(err))));
      },
    );
  }

  /** Hand one call to the worker; its timeout starts now. */
  private dispatch(job: Job): void {
    const worker = this.worker;
    if (!worker) {
      this.finish(() => job.reject(new Error(`wasm ${this.handlerId}: worker unavailable`)));
      return;
    }
    const id = ++this.seq;
    const timer = setTimeout(() => {
      if (this.inFlight?.id !== id) return;
      this.inFlight = null;
      // Hung call: kill the worker so it can't wedge the calls behind it.
      this.stop();
      this.finish(() => job.reject(new WasmTimeoutError(this.handlerId, this.timeoutMs, job.what)));
    }, this.timeoutMs);
    this.inFlight = { id, job, timer };
    worker.postMessage({ type: job.what, id, ...job.payload });
  }

  /** The running call is done: settle it, then start the next. */
  private finish(settle: () => void): void {
    this.running = false;
    if (this.retired && this.queue.length === 0) this.stop();
    settle();
    this.next();
  }

  async diff(base: Buffer, head: Buffer): Promise<StructuredDiff> {
    return parseDiffOutput((await this.call("diff", { base, head })).raw ?? "", this.handlerId);
  }

  async merge(base: Buffer, ours: Buffer, theirs: Buffer): Promise<WasmMergeResult> {
    if (!this.semanticMerge) throw new Error(`wasm ${this.handlerId}: handler declares no semantic merge`);
    const { raw, bytes } = await this.call("merge", { base, ours, theirs });
    return parseMergeOutput(raw ?? "", this.handlerId, bytes);
  }

  async preview(blob: Buffer): Promise<WasmPreview> {
    if (!this.previewType) throw new Error(`wasm ${this.handlerId}: handler has no preview`);
    const { bytes, mediaType } = await this.call("preview", { blob });
    if (!bytes) throw new Error(`wasm ${this.handlerId}: preview returned no bytes`);
    return { bytes, mediaType: mediaType ?? this.previewType };
  }

  async import(blob: Buffer): Promise<WasmImport> {
    if (!this.canImport) throw new Error(`wasm ${this.handlerId}: handler cannot import`);
    const { bytes } = await this.call("import", { blob });
    if (!bytes) throw new Error(`wasm ${this.handlerId}: import returned no bytes`);
    return { bytes };
  }

  async export(glb: Buffer, format: string): Promise<Uint8Array> {
    if (!this.canExport) throw new Error(`wasm ${this.handlerId}: handler cannot export`);
    const { bytes } = await this.call("export", { blob: glb, format });
    if (!bytes) throw new Error(`wasm ${this.handlerId}: export returned no bytes`);
    return bytes;
  }
}

export type InstantiateOptions = {
  workerPath?: string;
  timeoutMs?: number;
  /** Lines an fhr-wasm-1 module writes to stdout/stderr (a crash's trace, say). Default: the API's stderr. */
  onLog?: (line: string) => void;
  /** Replace the worker after a call that leaves its memory above this. Default RECYCLE_MEMORY_BYTES. */
  recycleBytes?: number;
  /** Refuse a call when this much input is already waiting. Default MAX_QUEUED_BYTES. */
  maxQueuedBytes?: number;
};

/**
 * Instantiate an official FHR handler's WebAssembly build in a Worker and
 * return a typed diff() wrapper. Rejects if the wasm fails to initialize, so
 * the caller can try the handler's other build, or report it unavailable.
 *
 * Security: only *official* handlers reach here (see official-handlers.ts);
 * community handlers are never fetched or executed server-side. The wasm runs
 * inside an isolated worker, under a per-call timeout, with no file system,
 * network or environment: an fhr-wasm-1 module gets only the sandboxed WASI of
 * fhr-wasm1.cjs, a Go GOOS=js build only wasm_exec's minimal fs stub.
 */
export async function instantiateWasmHandler(
  bytes: Buffer,
  handlerId: string,
  opts: InstantiateOptions = {},
): Promise<WasmHandler> {
  const handler = new WasmWorkerHandler(
    bytes,
    handlerId,
    opts.workerPath ?? DEFAULT_WORKER,
    opts.timeoutMs ?? timeoutFromEnv(),
    opts.onLog ?? ((line) => process.stderr.write(`[wasm ${handlerId}] ${line}\n`)),
    opts.recycleBytes ?? RECYCLE_MEMORY_BYTES,
    opts.maxQueuedBytes ?? MAX_QUEUED_BYTES,
  );
  // Surface init failures now (spawn + wait for "ready") so official-handlers
  // can cache null and fall back rather than failing on first diff.
  await (handler as unknown as { ensure(): Promise<void> }).ensure();
  return handler;
}
