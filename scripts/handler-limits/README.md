# Per-handler limits (FHR#74)

How large a file each official FHR handler can take on the server, measured. The figures go in FHR's `manifest.toml` under `[limits]`, and ForgeHub scales them by `FORGEHUB_HANDLER_MAX_BYTES` (`apps/api/src/fhr/limits.ts`).

## Method

`bench.mts` loads a handler's `fhr-wasm-1` module into ForgeHub's own runtime (`instantiateWasmHandler`, the server's code path). For each size it calls the handler with a fresh worker and a 120 s timeout, so the true time shows, and records the time and the handler memory the call leaves. It diffs, and also merges where the handler merges.

`gen.py` makes the pairs. Each side is about the size asked for, and the head changes:
- every 10th record (rows, objects, cells, features, elements);
- a band of pixels in an image;
- a tenth of a WAV's samples;
- every mesh in the 3D formats, the glTF worst case the 32 MiB default was measured on.

The default bar is the one glTF meets at 32 MiB:
- the slower of diff and merge stays near 4 s, inside the 5 s server timeout;
- handler memory stays under about 512 MiB.

A handler's figure is the largest round size (1, 2, 4, 6, 8, 12, 16, 32, 64 or 128 MiB) that meets that bar. Nothing goes above 128 MiB: two sides of that are the runtime's whole 256 MiB queue.

## Running it

Build the modules from an FHR checkout as the release workflows do, then run the benchmark from this repository's root:

```bash
cd packages/handler-csv && GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 go build -mod=mod -trimpath -ldflags="-s -w" -buildmode=c-shared -o /tmp/fhr1/forge-handler-csv.fhr1.wasm .
```

```bash
npx --prefix apps/api tsx scripts/handler-limits/bench.mts /tmp/fhr1 scripts/handler-limits/gen.py /tmp/bench csv 1,2,4,8,16,32
```

## Results (2026-12-13, Intel i7-8750H, 6 cores, 15 GiB; FHR at b836ba6)

Time and handler memory for one diff (merge for glTF and OBJ, where it is measured too), at about the size per side shown.

| handler | ~4 MiB | ~8 MiB | ~16 MiB | ~32 MiB | ~64 MiB | ~128 MiB | figure |
|---|---|---|---|---|---|---|---|
| gltf-scene | | 1.1 s / 64 MiB (merge 1.3 s) | 1.7 s (merge 2.3 s) | 3.1 s / 239 MiB (merge 4.1 s / 276 MiB) | 6.5 s | 12.0 s / 932 MiB | 32 MiB |
| png | | 0.2 s / 21 MiB | 0.2 s | 0.2 s | 0.4 s | 1.0 s / 261 MiB | 128 MiB |
| gif | | 0.2 s | 0.2 s | 0.3 s | 0.7 s | 1.3 s / 336 MiB (174 MiB) | 128 MiB |
| jpeg | 0.2 s | 0.2 s | 0.2 s | 0.3 s | 0.4 s | 0.7 s / 248 MiB | 128 MiB |
| wav | | 0.3 s | 0.2 s | 0.2 s | 0.4 s | 1.0 s / 260 MiB | 128 MiB |
| stl | | 0.6 s | 0.8 s | 1.4 s / 162 MiB | 2.8 s / 319 MiB | 5.7 s / 631 MiB (96 MiB: 4.6 s) | 64 MiB |
| csv | 1.3 s (5 MiB) | 2.4 s / 194 MiB (11 MiB) | 4.6 s / 378 MiB (22 MiB) | 9.3 s (45 MiB) | 18.6 s (92 MiB) | | 16 MiB |
| off | 1.1 s | 2.3 s / 73 MiB | 4.1 s / 142 MiB | 8.0 s | 16.5 s | | 12 MiB |
| ply | 1.4 s | 2.8 s / 133 MiB | 5.2 s / 249 MiB | 10.3 s | | | 8 MiB |
| ipynb | 1.9 s / 60 MiB | 3.5 s / 112 MiB | 6.8 s / 245 MiB | 13.1 s | | | 8 MiB |
| obj | 2.0 s / 145 MiB | 3.8 s / 264 MiB (merge 0.3 s) | 7.5 s / 596 MiB | 15.2 s / 1.2 GiB | | | 6 MiB |
| json | 4.0 s / 127 MiB | 7.4 s / 240 MiB | 13.6 s | 27.6 s | | | 4 MiB |
| dxf | 3.3 s / 248 MiB | 6.4 s / 517 MiB | 12.2 s / 1012 MiB | 27.1 s / 3.6 GiB | | | 4 MiB |
| geojson | 5.8 s / 123 MiB (2 MiB: 3.4 s) | 11.5 s | 22.6 s | | | | 2 MiB |
| toml | 9.4 s / 217 MiB (1.2 MiB: 2.8 s) | 17.8 s / 490 MiB | 35.6 s | | | | 1 MiB |
| svg | 11.1 s / **4 GiB** (2.2 MiB: 5.0 s / 305 MiB; 1.1 MiB: 2.1 s) | crashed | | | | | 1 MiB |

The handlers not measured here keep the default, 32 MiB, until they are: 3ds, 3mf, amf, blend, dae, fbx, usd, vrml, x3d, figcraft and psd.

These are worst cases on purpose. A file with a few changes diffs faster than one with a change in every tenth record, as the glTF figure assumes every mesh moved. A file over its limit isn't lost: the page offers the browser tier and `forge diff --web`.
