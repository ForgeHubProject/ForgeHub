import { extname } from "node:path";
import { handlerDeclaredMaxBytes, officialFormats } from "./manifest.js";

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
 *
 * Per handler (FHR#74): handlers differ by far more than the files they're
 * given. Measured the same way, a JSON diff takes ~0.8 s per MiB and an image
 * diff ~0.01 s, so the manifest's `[limits]` says what each handler takes at
 * this default, and a server's own setting scales them all alike: at 16 MiB
 * every handler gets half its manifest figure. A handler the manifest says
 * nothing about gets the setting itself, as every handler did before.
 */
export const DEFAULT_HANDLER_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The browser tier's ceiling for a handler at the default (SPEC-RENDERING open
 * question 3, measured on the glTF handler): the reader's machine, with a 15 s
 * timeout to the server's 5 s, takes ~3 times the server's figure. Handlers
 * the manifest gives less get proportionally less; none gets more.
 */
export const BROWSER_MAX_BYTES = 100 * 1024 * 1024;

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

/** What the manifest declares for a handler, or null (no handler, no figure, no manifest). */
async function declared(handlerId: string | null | undefined): Promise<number | null> {
  if (!handlerId) return null;
  return handlerDeclaredMaxBytes(handlerId).catch(() => null);
}

/**
 * The largest file, per side, this server gives `handlerId`: its manifest
 * figure scaled by this server's setting, or the setting when the manifest
 * gives none (FHR#74).
 */
export async function handlerMaxBytesFor(handlerId: string | null | undefined): Promise<number> {
  const budget = handlerMaxBytes();
  const figure = await declared(handlerId);
  if (figure === null) return budget;
  return Math.max(1, Math.floor((figure * budget) / DEFAULT_HANDLER_MAX_BYTES));
}

/** The official handler the manifest maps a file's extension to, or null. */
async function handlerForPath(filePath: string): Promise<string | null> {
  const ext = extname(filePath).toLowerCase();
  if (!ext) return null;
  return (await officialFormats().catch(() => null))?.get(ext) ?? null;
}

/** {@link handlerMaxBytesFor} the handler a file's extension maps to. */
export async function fileMaxBytes(filePath: string): Promise<number> {
  return handlerMaxBytesFor(await handlerForPath(filePath));
}

/** The browser tier's ceiling for a handler: {@link BROWSER_MAX_BYTES}, less for a handler the manifest gives less. */
export async function browserMaxBytesFor(handlerId: string | null | undefined): Promise<number> {
  const figure = await declared(handlerId);
  if (figure === null) return BROWSER_MAX_BYTES;
  return Math.min(BROWSER_MAX_BYTES, Math.floor((figure * BROWSER_MAX_BYTES) / DEFAULT_HANDLER_MAX_BYTES));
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
