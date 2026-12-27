import { fileVersion } from "./file-version";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FileHandle } from "node:fs/promises";
import { JIRA_ATTACHMENT_MAX_BYTES, jiraAttachmentProblem } from "../webview/jira-attachment-policy";
import type { Logger } from "../utils/logger";

const MAX_SPOOL_BYTES = 2 * JIRA_ATTACHMENT_MAX_BYTES;
const MAX_SNAPSHOTS = 100;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const COPY_CHUNK_BYTES = 256 * 1024;
const SNAPSHOT_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AttachmentSnapshot {
  readonly ref: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly createdAt: number;
}

export function isAttachmentSnapshot(value: unknown): value is AttachmentSnapshot {
  if (typeof value !== "object" || value === null) {return false;}
  const item = value as Record<string, unknown>;
  return typeof item["ref"] === "string" && SNAPSHOT_REF.test(item["ref"])
    && typeof item["name"] === "string" && path.basename(item["name"]) === item["name"]
    && typeof item["size"] === "number" && Number.isSafeInteger(item["size"]) && item["size"] >= 0
    && typeof item["sha256"] === "string" && /^[0-9a-f]{64}$/.test(item["sha256"])
    && typeof item["createdAt"] === "number" && Number.isFinite(item["createdAt"]);
}

export class AttachmentSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentSnapshotError";
  }
}

interface SpoolEntry {
  readonly ref: string;
  readonly size: number;
  readonly modifiedAt: number;
}

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function identityOf(stat: fs.BigIntStats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
}

function sameContents(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function* readChunks(
  file: FileHandle,
  size: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer<ArrayBuffer>> {
  let position = 0;
  while (position < size) {
    const bytes = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, size - position));
    let filled = 0;
    while (filled < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, position + filled);
      if (bytesRead === 0) {throw new AttachmentSnapshotError("The attachment was truncated while being read.");}
      filled += bytesRead;
    }
    position += filled;
    yield bytes;
  }
  signal?.throwIfAborted();
}

export interface AttachmentSpoolOptions {
  // `null` exercises the fail-closed platform path in platform-independent tests.
  readonly noFollowFlag?: number | null | undefined;
  readonly beforeOpen?: ((filePath: string) => void) | undefined;
}

export interface AttachmentSealProgress {
  readonly name: string;
  readonly index: number;
  readonly total: number;
  readonly copiedBytes: number;
  readonly totalBytes: number;
}

export async function pruneAttachmentSpool(
  spool: AttachmentSpool,
  removeReferences: (refs: readonly string[]) => Promise<void>
): Promise<number> {
  const candidates = await spool.cleanupCandidates();
  await removeReferences(candidates);
  return spool.deleteCandidates(candidates);
}

/** Owns immutable attachment bytes below the extension's workspace storage directory. */
export class AttachmentSpool {
  private readonly directory: string;

  constructor(
    storageRoot: string,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
    private readonly options: AttachmentSpoolOptions = {}
  ) {
    this.directory = path.join(storageRoot, "attachment-spool");
  }

  private get noFollow(): number | undefined {
    if (this.options.noFollowFlag === null) {return undefined;}
    return this.options.noFollowFlag ?? (process.platform === "win32" ? undefined : fs.constants.O_NOFOLLOW);
  }

  public get supported(): boolean {return Boolean(this.noFollow);}

  public async seal(
    paths: readonly string[],
    uploadLimitBytes = JIRA_ATTACHMENT_MAX_BYTES,
    signal?: AbortSignal,
    onProgress?: (progress: AttachmentSealProgress) => void,
    expectedVersion?: string,
    reserved = new Map<string, number>(),
  ): Promise<AttachmentSnapshot[]> {
    signal?.throwIfAborted();
    if (paths.length === 0) {return [];}
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const sealed: AttachmentSnapshot[] = [];
    try {
      for (const [offset, source] of paths.entries()) {
        sealed.push(await this.sealOne(
          source,
          Math.min(uploadLimitBytes, JIRA_ATTACHMENT_MAX_BYTES),
          reserved, expectedVersion, signal,
          (copiedBytes, totalBytes, name) => {
            try {onProgress?.({ name, index: offset + 1, total: paths.length, copiedBytes, totalBytes });} catch { /* optional progress */ }
          }
        ));
      }
      return sealed;
    } catch (error) {
      this.discard(sealed);
      throw error;
    }
  }

  public async openSnapshot(
    snapshot: AttachmentSnapshot,
    signal?: AbortSignal,
    onVerifyBytes?: (verifiedBytes: number) => void,
  ): Promise<{
    readonly chunks: (signal?: AbortSignal) => AsyncIterable<Buffer<ArrayBuffer>>;
    readonly close: () => Promise<void>;
  }> {
    if (!isAttachmentSnapshot(snapshot)) {throw new AttachmentSnapshotError("The attachment snapshot record is invalid.");}
    if (snapshot.size > JIRA_ATTACHMENT_MAX_BYTES) {throw new AttachmentSnapshotError("The attachment snapshot exceeds Jira's maximum file size.");}
    signal?.throwIfAborted();
    const { file, before } = await this.openVerified(this.snapshotPath(snapshot.ref));
    const changed = new AttachmentSnapshotError(`The sealed attachment ${snapshot.name} failed its integrity check.`);
    const check = async (): Promise<void> => {
      if (!sameContents(before, await this.identityOfFile(file))) {throw changed;}
    };
    try {
      if (Number(before.size) !== snapshot.size) {
        throw new AttachmentSnapshotError(`The sealed attachment ${snapshot.name} changed or is unavailable.`);
      }
      const hash = crypto.createHash("sha256");
      // Keep one digest per chunk so a later write cannot replace bytes between verification and upload.
      const chunkDigests: Buffer[] = [];
      let verifiedBytes = 0;
      for await (const chunk of readChunks(file, snapshot.size, signal)) {
        hash.update(chunk);
        chunkDigests.push(crypto.createHash("sha256").update(chunk).digest());
        verifiedBytes += chunk.length;
        try {onVerifyBytes?.(verifiedBytes);} catch { /* optional progress */ }
      }
      if (snapshot.size === 0) {
        try {onVerifyBytes?.(0);} catch { /* optional progress */ }
      }
      await check();
      if (hash.digest("hex") !== snapshot.sha256) {throw changed;}
      return {
        async *chunks(uploadSignal) {
          await check();
          let index = 0;
          for await (const chunk of readChunks(file, snapshot.size, uploadSignal)) {
            const digest = crypto.createHash("sha256").update(chunk).digest();
            if (chunkDigests[index++]?.equals(digest) !== true) {throw changed;}
            yield chunk;
          }
          await check();
        },
        close: () => file.close(),
      };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  public discard(snapshots: readonly Pick<AttachmentSnapshot, "ref">[]): number {
    let removed = 0;
    for (const snapshot of snapshots) {
      try {
        fs.unlinkSync(this.snapshotPath(snapshot.ref));
        removed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.logger.warn("Attachment snapshot cleanup failed", { snapshotRef: snapshot.ref, error: String(error) });
        }
      }
    }
    if (snapshots.length > 0) {
      this.logger.info("Attachment snapshot cleanup completed", { requested: snapshots.length, removed });
    }
    return removed;
  }

  public async cleanupCandidates(): Promise<string[]> {
    const entries = await this.entries();
    const expired = entries.filter((entry) => this.now() - entry.modifiedAt > MAX_AGE_MS);
    const expiredRefs = new Set(expired.map((entry) => entry.ref));
    const remaining = entries
      .filter((entry) => !expiredRefs.has(entry.ref))
      .sort((left, right) => left.modifiedAt - right.modifiedAt);
    let bytes = remaining.reduce((total, entry) => total + entry.size, 0);
    let count = remaining.length;
    const evicted: SpoolEntry[] = [];
    for (const entry of remaining) {
      if (bytes <= MAX_SPOOL_BYTES && count <= MAX_SNAPSHOTS) {break;}
      evicted.push(entry);
      bytes -= entry.size;
      count -= 1;
    }
    return [...expired.map((entry) => entry.ref), ...evicted.map((entry) => entry.ref)];
  }

  public deleteCandidates(refs: readonly string[]): number {
    let removed = 0;
    for (const ref of refs) {
      try {
        fs.unlinkSync(this.snapshotPath(ref));
        removed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.logger.warn("Attachment spool candidate deletion failed", { snapshotRef: ref, error: String(error) });
        }
      }
    }
    if (refs.length > 0) {this.logger.info("Attachment spool prune completed", { requested: refs.length, removed });}
    return removed;
  }

  private async sealOne(
    source: string,
    uploadLimitBytes: number,
    reserved: Map<string, number>,
    expected: string | undefined,
    signal?: AbortSignal,
    onProgress?: (copiedBytes: number, totalBytes: number, name: string) => void,
  ): Promise<AttachmentSnapshot> {
    signal?.throwIfAborted();
    const { file, before } = await this.openVerified(source);
    const size = Number(before.size);
    const name = path.basename(source);
    try {
      if (expected && expected !== fileVersion(before)) {
        throw new AttachmentSnapshotError(`${name} changed after the test run.`);
      }
      const problem = jiraAttachmentProblem({ name, size }, uploadLimitBytes);
      if (problem !== undefined) {throw new AttachmentSnapshotError(`${name}: ${problem}`);}
      const ref = crypto.randomUUID();
      const destination = this.snapshotPath(ref);
      const target = await fs.promises.open(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o400);
      try {
        try {
          // Reserve logical bytes before measuring so concurrent seals account for this copy.
          await target.truncate(size);
          const current = await this.entries(reserved);
          const currentBytes = current.reduce((total, item) => total + item.size, 0);
          if (current.length > MAX_SNAPSHOTS || currentBytes > MAX_SPOOL_BYTES) {
            throw new AttachmentSnapshotError("Local attachment storage is full (4 GiB or 100 files). Discard pending attachments before adding more.");
          }
          const hash = crypto.createHash("sha256");
          let position = 0;
          if (size === 0) {
            try {onProgress?.(0, size, name);} catch { /* optional progress */ }
          }
          for await (const chunk of readChunks(file, size, signal)) {
            hash.update(chunk);
            let written = 0;
            while (written < chunk.length) {
              signal?.throwIfAborted();
              const { bytesWritten } = await target.write(chunk, written, chunk.length - written, position + written);
              if (bytesWritten === 0) {throw new AttachmentSnapshotError("Could not write the local attachment copy.");}
              written += bytesWritten;
            }
            position += chunk.length;
            try {onProgress?.(position, size, name);} catch { /* optional progress */ }
          }
          await target.sync();
          const after = await this.identityOfFile(file);
          signal?.throwIfAborted();
          if (position !== size || !sameContents(before, after)) {
            throw new AttachmentSnapshotError(`Attachment ${name} changed while it was being sealed.`);
          }
          reserved.set(ref, size);
          return { ref, name, size, sha256: hash.digest("hex"), createdAt: this.now() };
        } finally {
          await target.close();
        }
      } catch (error) {
        this.discard([{ ref }]);
        throw error;
      }
    } finally {
      await file.close();
    }
  }

  private async openVerified(filePath: string): Promise<{ readonly file: FileHandle; readonly before: FileIdentity }> {
    const lstat = await fs.promises.lstat(filePath, { bigint: true });
    if (!lstat.isFile()) {throw new AttachmentSnapshotError("Only regular, non-linked files can be attached.");}
    const noFollow = this.noFollow;
    this.options.beforeOpen?.(filePath);
    if (noFollow === undefined || noFollow === 0) {
      throw new Error(
        "This platform cannot open attachment files without following links, so attachment sealing is disabled."
      );
    }
    const file = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow);
    try {
      const before = await this.identityOfFile(file);
      if (!sameContents(identityOf(lstat), before)) {
        throw new AttachmentSnapshotError("The attachment was replaced while it was being opened.");
      }
      return { file, before };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async identityOfFile(file: FileHandle): Promise<FileIdentity> {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) {throw new AttachmentSnapshotError("Only regular files can be attached.");}
    return identityOf(stat);
  }

  // Only reuse sizes for immutable files this batch has sealed. Always count reservations
  // from other windows, including a concurrent copy that has not yet finished.
  private async entries(reserved?: ReadonlyMap<string, number>): Promise<SpoolEntry[]> {
    let files: fs.Dirent[];
    try {
      files = await fs.promises.readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {return [];}
      throw error;
    }
    const entries: SpoolEntry[] = [];
    for (const { name: ref } of files) {
      if (!SNAPSHOT_REF.test(ref)) {continue;}
      const size = reserved?.get(ref);
      if (size !== undefined) {
        entries.push({ ref, size, modifiedAt: 0 });
        continue;
      }
      try {
        const stat = await fs.promises.lstat(this.snapshotPath(ref));
        if (stat.isFile()) {entries.push({ ref, size: stat.size, modifiedAt: stat.mtimeMs });}
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {throw error;}
      }
    }
    return entries;
  }

  private snapshotPath(ref: string): string {
    if (!SNAPSHOT_REF.test(ref)) {throw new AttachmentSnapshotError("The attachment snapshot reference is invalid.");}
    return path.join(this.directory, ref);
  }
}
