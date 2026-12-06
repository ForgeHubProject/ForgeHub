import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { instantiateWasmHandler, WasmBusyError, WasmTimeoutError } from "../fhr/wasm-runtime.js";

const echoWorker = fileURLToPath(new URL("./fixtures/echo-worker.cjs", import.meta.url));
const hangWorker = fileURLToPath(new URL("./fixtures/hang-worker.cjs", import.meta.url));
const slowWorker = fileURLToPath(new URL("./fixtures/slow-worker.cjs", import.meta.url));
/** The slow worker busies itself one millisecond per base byte. */
const takes = (ms: number) => Buffer.alloc(ms);

describe("wasm worker runtime", () => {
  it("runs diff in a worker and returns the parsed StructuredDiff", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: echoWorker });
    const diff = await h.diff(Buffer.from("aa"), Buffer.from("bbbb"));
    expect(diff.format).toBe("gltf-scene");
    // the fixture echoes byte lengths, proving base/head crossed the thread boundary
    expect(diff.changes[0]).toMatchObject({ path: "echo", before: 2, after: 4 });
  });

  it("reuses one worker across calls", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: echoWorker });
    const a = await h.diff(Buffer.from("a"), Buffer.from("b"));
    const b = await h.diff(Buffer.from("aa"), Buffer.from("bb"));
    expect(a.changes[0]).toMatchObject({ before: 1, after: 1 });
    expect(b.changes[0]).toMatchObject({ before: 2, after: 2 });
  });

  it("times out and rejects when the worker hangs, then respawns for the next call", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: hangWorker, timeoutMs: 80 });
    await expect(h.diff(Buffer.from("a"), Buffer.from("b"))).rejects.toThrow(/timed out/);
    // worker was terminated on timeout; a subsequent call respawns and times out again
    // (rather than throwing "worker unavailable"), proving self-healing.
    await expect(h.diff(Buffer.from("a"), Buffer.from("b"))).rejects.toThrow(/timed out/);
  }, 10_000);

  it("retire() lets the call in flight finish, then stops the worker", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: echoWorker });
    const workerOf = () => (h as unknown as { worker: unknown }).worker;

    const inFlight = h.diff(Buffer.from("aa"), Buffer.from("b"));
    h.retire!();
    expect(workerOf()).not.toBeNull(); // still busy: not torn down under the call
    expect((await inFlight).changes[0]).toMatchObject({ before: 2, after: 1 });
    expect(workerOf()).toBeNull();

    // A late caller holding the retired instance still gets an answer; the
    // worker respawns for it and stops again afterwards.
    expect((await h.diff(Buffer.from("a"), Buffer.from("bbb"))).changes[0]).toMatchObject({ before: 1, after: 3 });
    expect(workerOf()).toBeNull();
  });

  it("runs one call at a time: a call waiting behind a slow one keeps its whole timeout (FHR#74)", async () => {
    // Each call takes 250 ms of a 400 ms timeout. Timed from when it was
    // queued, the second would run out at 400 ms, before it finishes at ~500.
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: slowWorker, timeoutMs: 400 });
    const [a, b] = await Promise.all([h.diff(takes(250), Buffer.from("a")), h.diff(takes(250), Buffer.from("bb"))]);
    expect(a.changes[0]).toMatchObject({ before: 250, after: 1 });
    expect(b.changes[0]).toMatchObject({ before: 250, after: 2 });
  }, 10_000);

  it("a timeout fails only the call that ran over; the one waiting runs on a fresh worker", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: slowWorker, timeoutMs: 200 });
    const slow = h.diff(takes(2000), Buffer.from("a"));
    const next = h.diff(takes(10), Buffer.from("bbb"));
    const err = await slow.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(WasmTimeoutError);
    expect(err).toMatchObject({ handlerId: "gltf-scene", timeoutMs: 200 });
    expect((await next).changes[0]).toMatchObject({ before: 10, after: 3 });
  }, 10_000);

  it("replaces the worker after a call that leaves its memory above the limit", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: echoWorker, recycleBytes: 5 });
    const workerOf = () => (h as unknown as { worker: unknown }).worker;
    const first = workerOf();
    await h.diff(Buffer.from("a"), Buffer.from("b")); // reports 2 bytes
    expect(workerOf()).toBe(first);
    await h.diff(Buffer.from("aaa"), Buffer.from("bbbb")); // reports 7 bytes
    expect(workerOf()).toBeNull();
    // The next call starts a fresh worker and is answered as usual.
    expect((await h.diff(Buffer.from("a"), Buffer.from("bb"))).changes[0]).toMatchObject({ before: 1, after: 2 });
    expect(workerOf()).not.toBeNull();
    expect(workerOf()).not.toBe(first);
  });

  it("refuses a call when too much input is already waiting, never one that runs at once", async () => {
    const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", {
      workerPath: slowWorker,
      timeoutMs: 5000,
      maxQueuedBytes: 15,
    });
    // 301 bytes, over the limit, but nothing is waiting: it runs.
    const running = h.diff(takes(300), Buffer.from("a"));
    const waiting = h.diff(takes(10), Buffer.from("b")); // 11 bytes wait
    await expect(h.diff(takes(10), Buffer.from("c"))).rejects.toBeInstanceOf(WasmBusyError); // 22 would
    expect((await running).changes[0]).toMatchObject({ before: 300 });
    expect((await waiting).changes[0]).toMatchObject({ before: 10 });
    // Once the queue has drained, the same call is accepted.
    expect((await h.diff(takes(10), Buffer.from("c"))).changes[0]).toMatchObject({ before: 10 });
  }, 10_000);

  it("reads a blank FHR_WASM_TIMEOUT_MS as the 5 s default, never as 0 ms", async () => {
    // A compose file passes an unset variable as "": as a number that was 0.
    const before = process.env["FHR_WASM_TIMEOUT_MS"];
    process.env["FHR_WASM_TIMEOUT_MS"] = "";
    try {
      const h = await instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: slowWorker });
      expect((await h.diff(takes(50), Buffer.from("a"))).changes[0]).toMatchObject({ before: 50 });
    } finally {
      if (before === undefined) delete process.env["FHR_WASM_TIMEOUT_MS"];
      else process.env["FHR_WASM_TIMEOUT_MS"] = before;
    }
  });

  it("rejects instantiation when the worker never reports ready", async () => {
    const missing = fileURLToPath(new URL("./fixtures/does-not-exist.cjs", import.meta.url));
    await expect(instantiateWasmHandler(Buffer.from("x"), "gltf-scene", { workerPath: missing })).rejects.toThrow();
  });
});
