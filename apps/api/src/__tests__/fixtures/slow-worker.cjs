"use strict";
// Test fixture: a stand-in for the real wasm worker whose diff runs
// synchronously, the way a wasm call does, for as many milliseconds as the base
// has bytes, then echoes the byte lengths. For the runtime's queue and timeout.
const { parentPort } = require("node:worker_threads");
parentPort.on("message", (msg) => {
  if (!msg || msg.type !== "diff") return;
  const until = Date.now() + msg.base.length;
  while (Date.now() < until) {
    /* busy, like a wasm call: nothing can interrupt it but terminate() */
  }
  const raw = JSON.stringify({
    version: "1.0",
    format: "gltf-scene",
    changes: [{ path: "echo", kind: "modified", before: msg.base.length, after: msg.head.length }],
  });
  parentPort.postMessage({ type: "result", id: msg.id, raw });
});
parentPort.postMessage({ type: "ready" });
