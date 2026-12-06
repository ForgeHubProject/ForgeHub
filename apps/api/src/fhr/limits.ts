/**
 * The largest file the server hands to an FHR handler (FHR#74): a semantic
 * diff, merge, preview or conversion. Handlers take whole files, so this many
 * bytes per side are read into memory and run. Viewing and downloading a file
 * are not limited by it (/rawblob streams any size).
 *
 * A file over it gets an honest 413 naming its size and this limit, and the
 * file view offers to compute the diff on the reader's own machine (in the
 * browser, or with `forge diff --web`), where the limit doesn't apply.
 *
 * The default is measured, not guessed. A glTF diff needs about four times its
 * two files in handler memory and takes ~40 ms per MiB when every mesh
 * changed; a merge takes ~100 ms per MiB. At 32 MiB a worst-case diff is
 * ~1.5 s and ~300 MB, a merge ~3.5 s, both inside the 5 s handler timeout
 * (FHR_WASM_TIMEOUT_MS). At 64 MiB a merge no longer fits it.
 *
 * `FORGEHUB_HANDLER_MAX_BYTES` sets another limit: a server with memory to
 * spare can raise it (and the timeout with it), a small one can lower it. A
 * value that isn't a positive integer is logged and ignored.
 */
export const DEFAULT_HANDLER_MAX_BYTES = 32 * 1024 * 1024;

const ENV = "FORGEHUB_HANDLER_MAX_BYTES";
let warnedFor: string | null = null;

export function handlerMaxBytes(): number {
  const raw = process.env[ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_HANDLER_MAX_BYTES;
  const n = Number(raw.trim());
  if (Number.isSafeInteger(n) && n >= 1) return n;
  if (warnedFor !== raw) {
    warnedFor = raw;
    console.warn(
      `[fhr] ignoring ${ENV}=${JSON.stringify(raw)}: expected a whole number of bytes above 0. ` +
        `Using the default (${DEFAULT_HANDLER_MAX_BYTES}).`,
    );
  }
  return DEFAULT_HANDLER_MAX_BYTES;
}

/** "32 MB", "1.5 GB": a limit or a size as a person reads it. */
export function formatSize(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  if (u === 0) return `${n} bytes`;
  const r = Math.round(n * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)} ${units[u]}`;
}
