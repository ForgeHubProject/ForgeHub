"""Synthetic base/head pairs for measuring FHR handlers (FHR#74 per-handler limits).

usage: python3 -I gen.py <format> <MiB> <base-out> <head-out>

Each pair is ~MiB per side. The head changes every 10th record (rows, objects,
cells, features, elements), a band of pixels for images, a stretch of samples
for audio, and every mesh for the 3D formats (the glTF worst case the server
limit was measured on).
"""
import io, json, struct, sys, random

fmt, mib, base_out, head_out = sys.argv[1], float(sys.argv[2]), sys.argv[3], sys.argv[4]
target = int(mib * 1024 * 1024)
rnd = random.Random(74)


def write(path, data):
    with open(path, "wb") as f:
        f.write(data)


def text_pair(record, header="", footer="", sep="\n", per=None):
    """Records i=0..n with record(i, changed) -> str, sized to target."""
    per = per or len(record(1, False)) + len(sep)
    n = max(1, target // per)
    for changed, out in ((False, base_out), (True, head_out)):
        parts = [record(i, changed and i % 10 == 0) for i in range(n)]
        write(out, (header + sep.join(parts) + footer).encode())


if fmt == "csv":
    text_pair(lambda i, c: f"{i},item-{i},{(i * 7) % 1000 + (1 if c else 0)},{'blue' if c else 'red'},2026-12-{i % 28 + 1:02d},note for row {i}",
              header="id,name,value,colour,date,note\n", footer="\n")
elif fmt == "json":
    text_pair(lambda i, c: json.dumps({"id": i, "name": f"item-{i}", "value": (i * 7) % 1000 + (1 if c else 0), "tags": ["a", "b" if not c else "c"], "ok": not c}),
              header="[\n", footer="\n]\n", sep=",\n")
elif fmt == "toml":
    text_pair(lambda i, c: f'[[items]]\nid = {i}\nname = "item-{i}"\nvalue = {(i * 7) % 1000 + (1 if c else 0)}\nok = {"false" if c else "true"}\n', sep="\n")
elif fmt == "geojson":
    def feat(i, c):
        x, y = (i % 3600) / 10 - 180, (i % 1800) / 10 - 90
        return json.dumps({"type": "Feature", "properties": {"id": i, "name": f"site-{i}", "kind": "b" if c else "a"},
                           "geometry": {"type": "LineString", "coordinates": [[x, y], [x + 0.01, y + (0.02 if c else 0.01)], [x + 0.02, y]]}})
    text_pair(feat, header='{"type":"FeatureCollection","features":[\n', footer="\n]}\n", sep=",\n")
elif fmt == "ipynb":
    def cell(i, c):
        src = [f"x{i} = compute({i})\n", f"print(x{i} * {2 if c else 1})\n"]
        return json.dumps({"cell_type": "code", "execution_count": i, "metadata": {}, "id": f"c{i}", "source": src,
                           "outputs": [{"output_type": "stream", "name": "stdout", "text": [f"result {i * (2 if c else 1)}\n"]}]})
    text_pair(cell, header='{"nbformat":4,"nbformat_minor":5,"metadata":{"kernelspec":{"name":"python3","display_name":"Python 3","language":"python"}},"cells":[\n',
              footer="\n]}\n", sep=",\n")
elif fmt == "svg":
    text_pair(lambda i, c: f'<rect id="r{i}" x="{i % 1000}" y="{(i // 1000) % 1000}" width="{5 if c else 4}" height="4" fill="{"#0a0" if c else "#a00"}"/>',
              header='<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">\n', footer="\n</svg>\n")
elif fmt == "dxf":
    text_pair(lambda i, c: f"0\nLINE\n8\nlayer{i % 50}\n10\n{i % 1000}.0\n20\n{(i // 1000) % 1000}.0\n11\n{i % 1000 + (2 if c else 1)}.0\n21\n{(i // 1000) % 1000 + 1}.0",
              header="0\nSECTION\n2\nENTITIES\n", footer="\n0\nENDSEC\n0\nEOF\n")
elif fmt == "wav":
    rate, ch = 44100, 2
    frames = max(1, target // 4)
    base = bytearray(rnd.getrandbits(8) for _ in range(min(frames * 4, 1 << 16)))
    pcm = (bytes(base) * (frames * 4 // len(base) + 1))[: frames * 4]
    def wav(data):
        return (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, ch, rate, rate * ch * 2, ch * 2, 16)
                + b"data" + struct.pack("<I", len(data)) + data)
    write(base_out, wav(pcm))
    head = bytearray(pcm)
    mid = len(head) // 2
    head[mid: mid + len(head) // 10] = bytes(len(head) // 10)  # a tenth goes silent
    write(head_out, wav(bytes(head)))
elif fmt in ("png", "gif", "jpeg"):
    from PIL import Image
    # Noise compresses poorly, so pixel count tracks file size: ~3 bytes a
    # pixel for PNG, ~1 for GIF (a palette), and JPEG at quality 95 ~ 2.
    bpp = {"png": 3.0, "gif": 1.0, "jpeg": 2.2}[fmt]
    side = int((target / bpp) ** 0.5)
    noise = rnd.randbytes(side * side * 3)
    img = Image.frombytes("RGB", (side, side), noise)
    head = img.copy()
    band = side // 10
    head.paste((0, 128, 255), (0, side // 2, side, side // 2 + band))
    for im, out in ((img, base_out), (head, head_out)):
        buf = io.BytesIO()
        if fmt == "gif":
            im.convert("P", palette=Image.ADAPTIVE).save(buf, "GIF")
        elif fmt == "jpeg":
            im.save(buf, "JPEG", quality=95)
        else:
            im.save(buf, "PNG", compress_level=1)
        write(out, buf.getvalue())
elif fmt in ("stl", "obj", "ply", "off", "gltf-scene"):
    # Meshes of 200 triangles each (a strip), every mesh moved in the head.
    def mesh_tris(m, moved):
        dz = 0.5 if moved else 0.0
        out = []
        for t in range(200):
            x, y = (m % 100) * 10 + t * 0.05, (m // 100) * 10
            out.append(((x, y, dz), (x + 0.05, y, dz), (x, y + 1, dz + 0.1)))
        return out
    if fmt == "stl":
        n_mesh = max(1, target // (200 * 50))
        for moved, out in ((False, base_out), (True, head_out)):
            tris = [t for m in range(n_mesh) for t in mesh_tris(m, moved)]
            body = b"".join(struct.pack("<12fH", 0, 0, 1, *a, *b, *c, 0) for a, b, c in tris)
            write(out, b"fhr74-bench".ljust(80, b"\0") + struct.pack("<I", len(tris)) + body)
    elif fmt in ("obj", "off", "ply"):
        per_mesh = {"obj": 200 * 3 * 30 + 200 * 20, "off": 200 * 3 * 28 + 200 * 18, "ply": 200 * 3 * 28 + 200 * 18}[fmt]
        n_mesh = max(1, target // per_mesh)
        for moved, out in ((False, base_out), (True, head_out)):
            verts, faces, lines = [], [], []
            for m in range(n_mesh):
                if fmt == "obj":
                    lines.append(f"o mesh{m}")
                for a, b, c in mesh_tris(m, moved):
                    k = len(verts)
                    verts += [a, b, c]
                    if fmt == "obj":
                        lines += [f"v {p[0]:.4f} {p[1]:.4f} {p[2]:.4f}" for p in (a, b, c)] + [f"f {k + 1} {k + 2} {k + 3}"]
                    faces.append((k, k + 1, k + 2))
            if fmt == "obj":
                data = "\n".join(lines) + "\n"
            else:
                vs = "\n".join(f"{p[0]:.4f} {p[1]:.4f} {p[2]:.4f}" for p in verts)
                fs = "\n".join(f"3 {a} {b} {c}" for a, b, c in faces)
                if fmt == "off":
                    data = f"OFF\n{len(verts)} {len(faces)} 0\n{vs}\n{fs}\n"
                else:
                    data = (f"ply\nformat ascii 1.0\nelement vertex {len(verts)}\nproperty float x\nproperty float y\nproperty float z\n"
                            f"element face {len(faces)}\nproperty list uchar int vertex_indices\nend_header\n{vs}\n{fs}\n")
            write(out, data.encode())
    else:  # GLB: one buffer, a mesh per strip, positions + indices each
        n_mesh = max(1, target // (200 * 3 * 12 + 200 * 3 * 4))
        for moved, out in ((False, base_out), (True, head_out)):
            bin_parts, views, accs, meshes, nodes = [], [], [], [], []
            off = 0
            for m in range(n_mesh):
                pts = [p for tri in mesh_tris(m, moved) for p in tri]
                pos = b"".join(struct.pack("<3f", *p) for p in pts)
                idx = struct.pack(f"<{len(pts)}I", *range(len(pts)))
                for blob, target_kind in ((pos, 34962), (idx, 34963)):
                    views.append({"buffer": 0, "byteOffset": off, "byteLength": len(blob), "target": target_kind})
                    bin_parts.append(blob)
                    off += len(blob)
                xs = [p[0] for p in pts]; ys = [p[1] for p in pts]; zs = [p[2] for p in pts]
                accs.append({"bufferView": len(views) - 2, "componentType": 5126, "count": len(pts), "type": "VEC3",
                             "min": [min(xs), min(ys), min(zs)], "max": [max(xs), max(ys), max(zs)]})
                accs.append({"bufferView": len(views) - 1, "componentType": 5125, "count": len(pts), "type": "SCALAR"})
                meshes.append({"name": f"mesh{m}", "primitives": [{"attributes": {"POSITION": len(accs) - 2}, "indices": len(accs) - 1}]})
                nodes.append({"name": f"node{m}", "mesh": m})
            binary = b"".join(bin_parts)
            gltf = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": list(range(n_mesh))}], "nodes": nodes,
                    "meshes": meshes, "accessors": accs, "bufferViews": views, "buffers": [{"byteLength": len(binary)}]}
            js = json.dumps(gltf).encode()
            js += b" " * ((4 - len(js) % 4) % 4)
            binary += b"\0" * ((4 - len(binary) % 4) % 4)
            total = 12 + 8 + len(js) + 8 + len(binary)
            write(out, struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<I4s", len(js), b"JSON") + js
                  + struct.pack("<I4s", len(binary), b"BIN\0") + binary)
else:
    sys.exit(f"unknown format {fmt}")
