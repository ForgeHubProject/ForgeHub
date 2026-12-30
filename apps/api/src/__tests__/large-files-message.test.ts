import { describe, expect, it } from "vitest";
import { largeFilesMessage, lfsPattern } from "../web-commit.js";

describe("the web's advice for files too large outside Git LFS (#350)", () => {
  it("tracks a file by its extension, or by its own path when it has none", () => {
    expect(lfsPattern("scans/site.ply")).toBe("*.ply");
    expect(lfsPattern("archive.tar.gz")).toBe("*.gz");
    expect(lfsPattern("bin/raw")).toBe("bin/raw");
    expect(lfsPattern(".bigdata")).toBe(".bigdata");
  });

  it("names every file, and one rule per kind of file", () => {
    expect(
      largeFilesMessage(
        [
          { path: "a.ply", size: 3 * 1024 ** 2 },
          { path: "b/c.ply", size: 1536 * 1024 },
          { path: "raw", size: 2 * 1024 ** 2 },
        ],
        1024 ** 2,
      ),
    ).toBe(
      "'a.ply' is 3 MiB, 'b/c.ply' is 1.5 MiB, 'raw' is 2 MiB: over this server's 1 MiB limit for files outside Git LFS. " +
        "To keep them in Git LFS, add these lines to .gitattributes, then upload again: " +
        "*.ply filter=lfs diff=lfs merge=lfs -text; raw filter=lfs diff=lfs merge=lfs -text",
    );
  });
});
