import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  contentTypeForFile,
  EVIDENCE_MAX_FILE_BYTES,
  EvidenceEmbedder,
  EvidenceFs,
  evidenceRoots,
  nodeEvidenceFs,
  resolveEvidencePath,
  summarizeEvidenceSkips,
} from "../../traceability/evidence-resolution";

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
}));

function fakeFs(files: Record<string, Buffer>): EvidenceFs {
  return {
    exists: (p) => Object.prototype.hasOwnProperty.call(files, p),
    read: (p) => files[p] ?? Buffer.alloc(0),
  };
}

it("skips a Jira-sized file without reading it into the Xray payload", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-evidence-limit-"));
  const file = path.join(directory, "report.zip");
  fs.writeFileSync(file, "report");
  fs.truncateSync(file, 1024 * 1024 * 1024);
  const handle = await fs.promises.open(file, "r");
  const read = vi.spyOn(handle, "read");
  const open = vi.spyOn(fs.promises, "open").mockResolvedValueOnce(handle);
  try {
    const embedder = new EvidenceEmbedder(nodeEvidenceFs);
    expect(await embedder.embed("report.zip", file)).toBeUndefined();
    expect(embedder.skips).toEqual([{ ref: "report.zip", reason: "too-large" }]);
    expect(read).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
    read.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it("reads a regular evidence file and rejects a device", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-evidence-read-"));
  const file = path.join(directory, "report.txt");
  fs.writeFileSync(file, "report");
  try {
    expect(await nodeEvidenceFs.read(file, EVIDENCE_MAX_FILE_BYTES)).toEqual(Buffer.from("report"));
    await expect(nodeEvidenceFs.read(file, 5)).resolves.toBeUndefined();
    await expect(nodeEvidenceFs.read(file, 10, "old")).rejects.toThrow("changed");
    const embedder = new EvidenceEmbedder(nodeEvidenceFs);
    expect(await embedder.embed("report.txt", file, "old")).toBeUndefined();
    expect(embedder.skips).toEqual([{ ref: "report.txt", reason: "changed" }]);
    await expect(embedder.embed("report.txt", file, undefined, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    await expect(nodeEvidenceFs.read(os.devNull, EVIDENCE_MAX_FILE_BYTES)).rejects.toThrow("Only regular files");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("contentTypeForFile", () => {
  it.each([
    ["shot.png", "image/png"],
    ["photo.JPG", "image/jpeg"],
    ["photo.jpeg", "image/jpeg"],
    ["clip.webm", "video/webm"],
    ["trace.zip", "application/zip"],
    ["log.txt", "text/plain"],
    ["data.bin", "application/octet-stream"],
    ["noext", "application/octet-stream"],
  ])("maps %s to %s", (name, expected) => {
    expect(contentTypeForFile(name)).toBe(expected);
  });
});

describe("evidenceRoots", () => {
  it("maps shard working dirs to their owning roots and dedupes", () => {
    const roots = evidenceRoots(
      ["/roots/a/pkg1", "/roots/a/pkg2", "/roots/b/pkg"],
      (dir) => (dir.startsWith("/roots/a/") ? "/roots/a" : "/roots/b")
    );
    expect(roots).toEqual(["/roots/a", "/roots/b"]);
  });

  it("drops working dirs with no owning root", () => {
    expect(evidenceRoots(["/x", "/y"], (dir) => (dir === "/x" ? "/root" : undefined))).toEqual(["/root"]);
  });
});

describe("resolveEvidencePath", () => {
  it("rejects ambiguous and escaping legacy paths", async () => {
    expect(await resolveEvidencePath("shot.png", ["/a", "/b"], () => true)).toBeUndefined();
    for (const file of ["../shot.png", "..\\shot.png", "/outside", "C:\\outside", ""]) {
      const exists = vi.fn(() => true);
      expect(await resolveEvidencePath(file, ["/a"], exists)).toBeUndefined();
      expect(exists).not.toHaveBeenCalled();
    }
  });

  it("resolves a unique matching root", async () => {
    const files = fakeFs({ [path.join("/roots/b", "test-results/x.png")]: Buffer.from("x") });
    const abs = await resolveEvidencePath("test-results/x.png", ["/roots/a", "/roots/b"], files.exists);
    expect(abs).toBe(path.join("/roots/b", "test-results/x.png"));
  });

  it("returns undefined when no root names an existing file", async () => {
    const files = fakeFs({});
    expect(await resolveEvidencePath("test-results/x.png", ["/roots/a"], files.exists)).toBeUndefined();
  });
});

describe("EvidenceEmbedder", () => {
  it("base64-embeds a resolved file with its filename + content type", async () => {
    const abs = path.join("/root", "test-results/shot.png");
    const embedder = new EvidenceEmbedder(fakeFs({ [abs]: Buffer.from("PNGDATA") }));
    const embedded = await embedder.embed("test-results/shot.png", abs);
    expect(embedded).toEqual({
      filename: "shot.png",
      contentType: "image/png",
      data: Buffer.from("PNGDATA").toString("base64"),
    });
    expect(embedder.skips).toEqual([]);
  });

  it("skips a file over the 5 MB file cap (never sent oversize)", async () => {
    const abs = "/root/big.zip";
    const embedder = new EvidenceEmbedder(fakeFs({ [abs]: Buffer.alloc(EVIDENCE_MAX_FILE_BYTES + 1) }));
    expect(await embedder.embed("big.zip", abs)).toBeUndefined();
    expect(embedder.skips).toEqual([{ ref: "big.zip", reason: "too-large" }]);
  });

  it("passes the remaining byte allowance before reading and stops at the cap", async () => {
    const read = vi.fn((_path: string, max: number) => Buffer.alloc(Math.min(max, 4 * 1024 * 1024)));
    const embedder = new EvidenceEmbedder({ exists: () => true, read });
    for (let i = 0; i < 100; i++) {await embedder.embed("shot", "shot");}
    expect(read).toHaveBeenCalledTimes(7);
    expect(read.mock.calls.at(-1)?.[1]).toBe(1024 * 1024);
    expect(embedder.skips).toHaveLength(93);
  });

  it("skips once the shared 25 MB total budget would overflow", async () => {
    const fourMb = Buffer.alloc(4 * 1024 * 1024);
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 8; i++) {
      files[`/root/e${i}.png`] = fourMb;
    }
    const embedder = new EvidenceEmbedder(fakeFs(files));
    let embedded = 0;
    for (let i = 0; i < 8; i++) {
      if (await embedder.embed(`e${i}.png`, `/root/e${i}.png`) !== undefined) {
        embedded += 1;
      }
    }
    // 6 × 4 MB = 24 MB fits; the 7th would exceed 25 MB, so 6 embed and 2 are skipped.
    expect(embedded).toBe(6);
    expect(embedder.skips.every((s) => s.reason === "budget-exceeded")).toBe(true);
    expect(embedder.skips).toHaveLength(2);
  });
});

describe("summarizeEvidenceSkips", () => {
  it("returns undefined when nothing was skipped", () => {
    expect(summarizeEvidenceSkips([])).toBeUndefined();
  });

  it("groups counts by reason with the size thresholds named", () => {
    const note = summarizeEvidenceSkips([
      { ref: "a.zip", reason: "too-large" },
      { ref: "b.zip", reason: "too-large" },
      { ref: "c.png", reason: "budget-exceeded" },
      { ref: "d.png", reason: "missing" },
    ]);
    expect(note).toBe("Skipped 2 files over 5 MB, 1 file over the 25 MB evidence total, 1 evidence file not found.");
  });

  it("uses the singular form for a single skip", () => {
    expect(summarizeEvidenceSkips([{ ref: "a.zip", reason: "too-large" }])).toBe("Skipped 1 file over 5 MB.");
  });
});
