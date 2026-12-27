import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Memento } from "vscode";
import type { AttachmentSnapshot } from "../../traceability/attachment-spool";
import { readFileVersion } from "../../traceability/file-version";
import { JIRA_ATTACHMENT_MAX_BYTES } from "../../webview/jira-attachment-policy";
import { AttachmentSpool, pruneAttachmentSpool } from "../../traceability/attachment-spool";
import { PublishLedger, PublishLedgerPersistenceError } from "../../traceability/publish-ledger";
import { Logger, LogLevel } from "../../utils/logger";

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
}));

const roots: string[] = [];
const tempRoot = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-spool-test-"));
  roots.push(root);
  return root;
};

// Generic spool behavior is platform-independent. Inject a read-compatible open flag through the
// no-follow capability seam so Windows CI does not exercise production's deliberate fail-closed
// path. UV_FS_O_FILEMAP is Windows' nonzero read-capable flag; POSIX retains the real O_NOFOLLOW.
// The dedicated null-flag tests below own the unsupported-platform contract.
const TEST_READ_CAPABILITY_FLAG = process.platform === "win32"
  ? fs.constants.UV_FS_O_FILEMAP
  : fs.constants.O_NOFOLLOW;

const supportedSpool = (
  storage: string,
  now: () => number = Date.now
): AttachmentSpool => new AttachmentSpool(
  storage,
  Logger.create(undefined, LogLevel.ERROR),
  now,
  { noFollowFlag: TEST_READ_CAPABILITY_FLAG }
);

// Windows file mapping can reject truncating writes. Preserve length and set a deterministic mtime.
function replaceBytesInPlace(file: string, bytes: string): void {
  fs.writeFileSync(file, bytes, { flag: "r+" });
  fs.utimesSync(file, 1, 1);
}

async function snapshotBytes(spool: AttachmentSpool, snapshot: AttachmentSnapshot): Promise<Buffer> {
  const verified = await spool.openSnapshot(snapshot);
  try {
    const chunks = [];
    for await (const chunk of verified.chunks()) {chunks.push(chunk);}
    return Buffer.concat(chunks);
  } finally {
    await verified.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {fs.rmSync(root, { recursive: true, force: true });}
});

describe("AttachmentSpool", () => {
  it("rejects invalid or oversized snapshot records before opening storage", async () => {
    const spool = supportedSpool(path.join(tempRoot(), "storage"));
    await expect(spool.openSnapshot({ ref: "../escape" } as never)).rejects.toThrow("record is invalid");
    await expect(spool.openSnapshot({ ref: "00000000-0000-4000-8000-000000000000", name: "report.zip",
      size: JIRA_ATTACHMENT_MAX_BYTES + 1, sha256: "a".repeat(64), createdAt: 1,
    })).rejects.toThrow("maximum file size");
  });

  it("seals and verifies an empty attachment with observed zero-byte progress", async () => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    const source = path.join(root, "empty.zip"); fs.writeFileSync(source, "");
    const sealedProgress: number[] = [];
    const verifiedProgress: number[] = [];
    const spool = supportedSpool(storage);

    const [snapshot] = await spool.seal([source], JIRA_ATTACHMENT_MAX_BYTES, undefined, (progress) => {
      sealedProgress.push(progress.copiedBytes);
    });
    const opened = await spool.openSnapshot(snapshot!, undefined, (bytes) => verifiedProgress.push(bytes));
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of opened.chunks()) {chunks.push(chunk);}
      expect(chunks).toEqual([]);
    } finally {
      await opened.close();
    }
    expect(sealedProgress).toEqual([0]);
    expect(verifiedProgress).toEqual([0]);
  });

  it("does not create spool storage for an empty selection", async () => {
    const storage = path.join(tempRoot(), "storage");
    await expect(supportedSpool(storage).seal([])).resolves.toEqual([]);
    expect(fs.existsSync(storage)).toBe(false);
  });

  it("rejects source bytes replaced after copying and before sealing completes", async () => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip"); fs.writeFileSync(source, "first");
    const spool = supportedSpool(storage);
    const sourceVersion = await readFileVersion(source);

    await expect(spool.seal([source], JIRA_ATTACHMENT_MAX_BYTES, undefined, () => {
      replaceBytesInPlace(source, "other");
    })).rejects.toThrow("changed while it was being sealed");
    expect(fs.readFileSync(source, "utf8")).toBe("other");
    expect(await readFileVersion(source)).not.toBe(sourceVersion);
    expect(fs.readdirSync(path.join(storage, "attachment-spool"))).toEqual([]);
  });

  it("rejects sealed bytes changed during initial verification", async () => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip"); fs.writeFileSync(source, "first");
    const spool = supportedSpool(storage);
    const [snapshot] = await spool.seal([source]);
    const sealed = path.join(storage, "attachment-spool", snapshot!.ref);
    const sealedVersion = await readFileVersion(sealed);

    await expect(spool.openSnapshot(snapshot!, undefined, () => {
      fs.chmodSync(sealed, 0o600);
      replaceBytesInPlace(sealed, "other");
    })).rejects.toThrow("failed its integrity check");
    expect(fs.readFileSync(sealed, "utf8")).toBe("other");
    expect(await readFileVersion(sealed)).not.toBe(sealedVersion);
  });

  it("rejects a snapshot whose file size changed", async () => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip"); fs.writeFileSync(source, "confirmed");
    const spool = supportedSpool(storage); const [snapshot] = await spool.seal([source]);
    const sealed = path.join(storage, "attachment-spool", snapshot!.ref);
    fs.chmodSync(sealed, 0o600); fs.writeFileSync(sealed, "short");
    await expect(spool.openSnapshot(snapshot!)).rejects.toThrow("changed or is unavailable");
  });

  it("rolls back the whole batch when a later file is not a regular file", async () => {
    const root = tempRoot(); const source = path.join(root, "report.zip"); fs.writeFileSync(source, "bytes");
    const storage = path.join(root, "storage"); const spool = supportedSpool(storage);
    await expect(spool.seal([source, root])).rejects.toThrow("Only regular, non-linked files");
    expect(fs.readdirSync(path.join(storage, "attachment-spool"))).toEqual([]);
  });

  it("rejects an inode replaced between checking and opening the source", async () => {
    const root = tempRoot(); const source = path.join(root, "report.zip"); fs.writeFileSync(source, "first");
    const spool = new AttachmentSpool(path.join(root, "storage"), Logger.create(), Date.now, {
      noFollowFlag: TEST_READ_CAPABILITY_FLAG,
      beforeOpen: () => { fs.renameSync(source, `${source}.old`); fs.writeFileSync(source, "other"); },
    });
    await expect(spool.seal([source])).rejects.toThrow("replaced while it was being opened");
  });

  it.each(["seal", "read"])("refuses a file truncated during %s and cleans incomplete copies", async (stage) => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip"); fs.writeFileSync(source, "confirmed");
    const spool = supportedSpool(storage);
    const snapshot = stage === "read" ? (await spool.seal([source]))[0]! : undefined;
    const realOpen = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const file = await realOpen(...args);
      if (String(args[0]) === (snapshot === undefined ? source : path.join(storage, "attachment-spool", snapshot.ref))) {
        vi.spyOn(file, "read").mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
      }
      return file;
    });
    await expect(snapshot ? spool.openSnapshot(snapshot) : spool.seal([source])).rejects.toThrow("truncated");
    if (stage === "seal") { expect(fs.readdirSync(path.join(storage, "attachment-spool"))).toEqual([]); }
  });

  it("removes both a completed file and the current copy when sealing is cancelled", async () => {
    const root = tempRoot();
    const storage = path.join(root, "storage");
    const directory = path.join(storage, "attachment-spool");
    const first = path.join(root, "first.zip");
    const second = path.join(root, "second.zip");
    fs.writeFileSync(first, "first");
    fs.writeFileSync(second, "second");
    const controller = new AbortController();
    const realOpen = fs.promises.open;
    let filesDuringRead: string[] = [];
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const file = await realOpen(...args);
      if (args[0] === second) {
        vi.spyOn(file, "read").mockImplementation(() => {
          filesDuringRead = fs.readdirSync(directory);
          controller.abort(new Error("Cancelled while sealing"));
          return Promise.resolve({ bytesRead: 6, buffer: Buffer.alloc(0) });
        });
      }
      return file;
    });

    await expect(supportedSpool(storage).seal([first, second], 1024, controller.signal)).rejects.toThrow("Cancelled while sealing");
    expect(filesDuringRead).toHaveLength(2);
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it("stops streaming before yielding a chunk changed after the snapshot was verified", async () => {
    const root = tempRoot();
    const storage = path.join(root, "storage");
    const spool = supportedSpool(storage);
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, Buffer.alloc(512 * 1024, 0x41));
    const [snapshot] = await spool.seal([source]);
    const sealed = path.join(storage, "attachment-spool", snapshot!.ref);
    fs.chmodSync(sealed, 0o600);
    const verified = await spool.openSnapshot(snapshot!);
    try {
      const chunks = verified.chunks()[Symbol.asyncIterator]();
      const first = await chunks.next();
      expect(first.done).toBe(false);
      expect(first.value).toEqual(Buffer.alloc(256 * 1024, 0x41));
      const fd = fs.openSync(sealed, "r+");
      try {fs.writeSync(fd, Buffer.from([0x42]), 0, 1, first.value.length);} finally {fs.closeSync(fd);}
      await expect(chunks.next()).rejects.toThrow("failed its integrity check");
    } finally {
      await verified.close();
    }
  });

  it.each(["count", "bytes"])("prunes only the oldest snapshots needed to recover the %s budget", async (limit) => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    const directory = path.join(storage, "attachment-spool"); fs.mkdirSync(directory, { recursive: true });
    const now = Date.now(); const count = limit === "count" ? 102 : 5;
    const refs = Array.from({ length: count }, (_, index) => `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`);
    for (const [index, ref] of refs.entries()) {
      const file = path.join(directory, ref); const fd = fs.openSync(file, "w");
      try { fs.ftruncateSync(fd, limit === "bytes" ? 1024 * 1024 * 1024 : 1); } finally { fs.closeSync(fd); }
      fs.utimesSync(file, new Date(now - 10_000 + index * 10), new Date(now - 10_000 + index * 10));
    }
    fs.mkdirSync(path.join(directory, "not-a-snapshot")); fs.writeFileSync(path.join(directory, "README"), "keep");
    const spool = supportedSpool(storage, () => now);
    const source = path.join(root, "new.zip"); fs.writeFileSync(source, "new");
    await expect(spool.seal([source])).rejects.toThrow("Local attachment storage is full");
    const candidates = await spool.cleanupCandidates();
    expect(candidates).toEqual(refs.slice(0, limit === "count" ? 2 : 1));
    expect(spool.deleteCandidates(candidates)).toBe(candidates.length);
    expect(await spool.cleanupCandidates()).toEqual([]);
    expect(fs.readFileSync(path.join(directory, "README"), "utf8")).toBe("keep");
  });

  it.each(["count", "bytes"])("accepts the exact %s budget and rolls back the next copy", async (limit) => {
    const root = tempRoot();
    const directory = path.join(root, "attachment-spool");
    fs.mkdirSync(directory);
    const sizes = limit === "count" ? Array<number>(99).fill(0) : [JIRA_ATTACHMENT_MAX_BYTES, JIRA_ATTACHMENT_MAX_BYTES - 1];
    for (const [index, size] of sizes.entries()) {
      const name = `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
      const file = path.join(directory, name);
      fs.writeFileSync(file, "");
      fs.truncateSync(file, size);
    }
    const source = path.join(root, "one-byte.zip");
    fs.writeFileSync(source, "x");
    const spool = supportedSpool(root);
    const [accepted] = await spool.seal([source]);
    const exact = fs.readdirSync(directory);
    expect(exact).toHaveLength(sizes.length + 1);
    expect(await snapshotBytes(spool, accepted!)).toEqual(Buffer.from("x"));

    await expect(spool.seal([source])).rejects.toThrow("Local attachment storage is full");
    expect(fs.readdirSync(directory)).toEqual(exact);
    expect(await spool.cleanupCandidates()).toEqual([]);
  });

  it("reports failed candidate deletion while keeping the bytes available", async () => {
    const root = tempRoot(); const source = path.join(root, "report.zip"); fs.writeFileSync(source, "bytes");
    const logger = Logger.create(); const warn = vi.spyOn(logger, "warn");
    const spool = new AttachmentSpool(path.join(root, "storage"), logger, Date.now, { noFollowFlag: TEST_READ_CAPABILITY_FLAG });
    const [snapshot] = await spool.seal([source]);
    const unlink = vi.spyOn(fs, "unlinkSync").mockImplementation(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
    expect(spool.deleteCandidates([snapshot!.ref])).toBe(0);
    expect(warn).toHaveBeenCalledWith("Attachment spool candidate deletion failed", expect.objectContaining({ snapshotRef: snapshot!.ref }));
    unlink.mockRestore();
    expect(await snapshotBytes(spool, snapshot!)).toEqual(Buffer.from("bytes"));
  });

  it("uploads the immutable confirmed bytes after the original is replaced", async () => {
    const root = tempRoot();
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, "confirmed");
    const spool = supportedSpool(path.join(root, "storage"));
    const [snapshot] = await spool.seal([source]);
    fs.writeFileSync(source, "changed");
    expect(await snapshotBytes(spool, snapshot!)).toEqual(Buffer.from("confirmed"));
    expect(snapshot).toMatchObject({ name: "report.zip", size: 9 });
    expect(snapshot?.ref).not.toContain(root);
  });

  it("refuses a symlink and makes cleanup idempotent", async () => {
    const root = tempRoot();
    const target = path.join(root, "target.zip");
    const link = path.join(root, "link.zip");
    fs.writeFileSync(target, "bytes");
    fs.symlinkSync(target, link);
    const spool = supportedSpool(path.join(root, "storage"));
    await expect(spool.seal([link])).rejects.toThrow();
    const snapshots = await spool.seal([target]);
    expect(spool.discard(snapshots)).toBe(1);
    expect(spool.discard(snapshots)).toBe(0);
  });

  it("refuses a forged snapshot reference outside the spool", () => {
    const root = tempRoot();
    const external = path.join(root, "external.zip");
    fs.writeFileSync(external, "keep");
    const spool = supportedSpool(path.join(root, "storage"));

    expect(spool.discard([{ ref: "../../external.zip" } as never])).toBe(0);
    expect(fs.readFileSync(external, "utf8")).toBe("keep");
  });

  it("fails closed without no-follow even when a symlink race resolves to the same inode", async () => {
    const root = tempRoot();
    const source = path.join(root, "report.zip");
    const original = path.join(root, "original.zip");
    const alias = path.join(root, "alias.zip");
    fs.writeFileSync(source, "confirmed");
    fs.linkSync(source, alias);
    expect(fs.statSync(source).ino).toBe(fs.statSync(alias).ino);
    let replaced = false;
    const spool = new AttachmentSpool(
      path.join(root, "storage"),
      Logger.create(undefined, LogLevel.ERROR),
      Date.now,
      {
        noFollowFlag: null,
        beforeOpen: (opened) => {
          if (opened !== source || replaced) {return;}
          replaced = true;
          fs.renameSync(source, original);
          fs.symlinkSync(alias, source);
        },
      }
    );

    await expect(spool.seal([source])).rejects.toThrow(/cannot open attachment files without following links/);
    expect(replaced).toBe(true);
  });

  it("refuses both sealing and snapshot reads when no no-follow primitive exists", async () => {
    const root = tempRoot();
    const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, "confirmed");
    const supported = supportedSpool(storage);
    const [snapshot] = await supported.seal([source]);
    const unsupported = new AttachmentSpool(
      storage,
      Logger.create(undefined, LogLevel.ERROR),
      Date.now,
      { noFollowFlag: null }
    );

    await expect(unsupported.seal([source])).rejects.toThrow(/attachment sealing is disabled/);
    await expect(unsupported.openSnapshot(snapshot!)).rejects.toThrow(/attachment sealing is disabled/);
  });

  it("rejects an oversized sparse file before allocating or copying its bytes", async () => {
    const root = tempRoot();
    const source = path.join(root, "large.zip");
    const fd = fs.openSync(source, "w");
    try {fs.ftruncateSync(fd, 26 * 1024 * 1024);} finally {fs.closeSync(fd);}
    const storage = path.join(root, "storage");
    const spool = supportedSpool(storage);

    await expect(spool.seal([source], 1024)).rejects.toThrow("1024 bytes per file");
    expect(fs.readdirSync(path.join(storage, "attachment-spool"))).toEqual([]);
  });

  it("detects replacement of sealed storage bytes", async () => {
    const root = tempRoot();
    const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, "confirmed");
    const spool = supportedSpool(storage);
    const [snapshot] = await spool.seal([source]);
    fs.chmodSync(path.join(storage, "attachment-spool", snapshot!.ref), 0o600);
    fs.writeFileSync(path.join(storage, "attachment-spool", snapshot!.ref), "tampered!");
    await expect(spool.openSnapshot(snapshot!)).rejects.toThrow(/integrity|changed/);
  });

  it("expires even retained snapshots after the bounded retention window", async () => {
    const root = tempRoot();
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, "confirmed");
    const storage = path.join(root, "storage");
    const spool = supportedSpool(storage, () => Date.now());
    const [snapshot] = await spool.seal([source]);
    const future = supportedSpool(storage, () => Date.now() + 8 * 24 * 60 * 60 * 1000);
    const candidates = await future.cleanupCandidates();
    expect(candidates).toEqual([snapshot!.ref]);
    expect(future.deleteCandidates(candidates)).toBe(1);
    await expect(future.openSnapshot(snapshot!)).rejects.toThrow();
  });

  it.each(["file count", "bytes"] as const)("applies the %s quota inside each workspace", async (quota) => {
    const root = tempRoot();
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, "confirmed");
    const first = supportedSpool(path.join(root, "workspace-a"));
    const secondRoot = path.join(root, "workspace-b");
    const second = supportedSpool(secondRoot);
    const directory = path.join(secondRoot, "attachment-spool");
    fs.mkdirSync(directory, { recursive: true });
    const count = quota === "file count" ? 100 : 2;
    for (let index = 0; index < count; index++) {
      const file = path.join(directory, `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
      fs.writeFileSync(file, "");
      if (quota === "bytes") {fs.truncateSync(file, JIRA_ATTACHMENT_MAX_BYTES);}
    }

    await expect(second.seal([source])).rejects.toThrow("Local attachment storage is full");
    const [snapshot] = await first.seal([source]);
    expect((await snapshotBytes(first, snapshot!)).toString()).toBe("confirmed");
    expect(await first.cleanupCandidates()).toEqual([]);
    expect(fs.readdirSync(directory)).toHaveLength(count);
  });

  it("keeps candidate bytes retryable when durable reference removal fails", async () => {
    const root = tempRoot();
    const storage = path.join(root, "storage");
    const source = path.join(root, "report.zip");
    fs.writeFileSync(source, "confirmed");
    const spool = supportedSpool(storage);
    const [snapshot] = await spool.seal([source]);
    const state = new Map<string, unknown>();
    let fail = false;
    const memento = {
      keys: () => [...state.keys()],
      get: <T>(key: string): T | undefined => state.get(key) as T | undefined,
      update: (key: string, value: unknown): Promise<void> => {
        if (fail) {return Promise.reject(new Error("memento unavailable"));}
        state.set(key, value);
        return Promise.resolve();
      },
    } as unknown as Memento;
    const ledger = new PublishLedger(memento, Logger.create(undefined, LogLevel.ERROR));
    await ledger.record({
      artifactId: "run-1",
      executionRef: "XNP-1",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1,
      pendingAttachments: [snapshot!],
    });
    fail = true;
    const future = supportedSpool(storage, () => Date.now() + 8 * 24 * 60 * 60 * 1000);

    await expect(pruneAttachmentSpool(future, (refs) => ledger.discardSnapshotRefs(refs)))
      .rejects.toBeInstanceOf(PublishLedgerPersistenceError);

    expect(await snapshotBytes(future, snapshot!)).toEqual(Buffer.from("confirmed"));
    expect(ledger.find("run-1", "acme.atlassian.net")?.pendingAttachments).toEqual([snapshot]);
  });
});


describe("spool cleanup filesystem changes", () => {
  it("treats a candidate deleted by another cleanup as already gone", async () => {
    const root = tempRoot(); const source = path.join(root, "report.zip"); fs.writeFileSync(source, "bytes");
    const logger = Logger.create(); const warn = vi.spyOn(logger, "warn");
    const spool = new AttachmentSpool(path.join(root, "storage"), logger, Date.now, { noFollowFlag: TEST_READ_CAPABILITY_FLAG });
    const [snapshot] = await spool.seal([source]);
    expect(spool.deleteCandidates([snapshot!.ref])).toBe(1);
    expect(spool.deleteCandidates([snapshot!.ref])).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("surfaces storage traversal errors instead of claiming there are no snapshots", async () => {
    const root = tempRoot(); const storage = path.join(root, "storage");
    fs.mkdirSync(storage); fs.writeFileSync(path.join(storage, "attachment-spool"), "not a directory");
    const spool = supportedSpool(storage);
    await expect(spool.cleanupCandidates()).rejects.toThrow();
    expect(fs.readFileSync(path.join(storage, "attachment-spool"), "utf8")).toBe("not a directory");
  });
});

it("omits an evidence file replaced while the import response was pending", async () => {
  const root = tempRoot();
  const source = path.join(root, "shot.png");
  fs.writeFileSync(source, "original");
  const version = await readFileVersion(source);
  fs.writeFileSync(source, "replacement");
  const spool = supportedSpool(root);
  await expect(spool.seal([source], 1024, undefined, undefined, version)).rejects.toThrow("changed");
  expect(await spool.cleanupCandidates()).toEqual([]);
});

it("checks metadata once per new snapshot within a full batch", async () => {
  const root = tempRoot();
  const source = path.join(root, "shot.png");
  fs.writeFileSync(source, "shot");
  const spool = supportedSpool(root);
  const stat = vi.spyOn(fs.promises, "lstat");
  const sealed = await spool.seal(Array<string>(100).fill(source));
  expect(sealed).toHaveLength(100);
  const snapshots = new Set(sealed.map((file) => file.ref));
  const inspected = stat.mock.calls.filter(([file]) => snapshots.has(path.basename(String(file))));
  expect(inspected).toHaveLength(100);
});
