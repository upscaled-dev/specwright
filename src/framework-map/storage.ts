import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileVersion } from "../traceability/file-version";
import type { MapGraph, SnapshotStatus } from "../webview/framework-map-protocol";
import { encodeSnapshot, graphRecords, readSnapshot, type SnapshotEncoding, validGraph } from "./snapshot-codec";

export { maxPortablePathLength, portablePath } from "./snapshot-codec";

export const graphPath = ".specwright/graph.json";
const stagingPath = ".specwright/.graph.lock";
// A writer stops publishing when its lease ends. Others wait twice as long before they break its
// lock, and a writer whose lock was broken anyway leaves the graph and the next lock alone.
const lockLeaseMs = 2 * 60 * 1000;
// Linux reports EPERM and Windows reports EISDIR on file systems without hard links.
const linkUnsupported = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EISDIR"]);
export const maxGraphBytes = 16 * 1024 * 1024;
export interface Snapshot {
  status: SnapshotStatus;
  graph?: MapGraph;
  version?: string;
}

type JsonReplacer = (key: string, value: unknown) => unknown;

export function graphJson(value: object, spaces = 2, replacer?: JsonReplacer): string {
  const text = tryGraphJson(value, spaces, replacer);
  if (text === undefined) {throw new Error("Framework Map exceeds the snapshot size limit.");}
  return text;
}

export function tryGraphJson(value: object, spaces = 2, replacer?: JsonReplacer): string | undefined {
  const text = `${JSON.stringify(value, replacer, spaces)}\n`;
  return Buffer.byteLength(text) <= maxGraphBytes ? text : undefined;
}

export function serializeGraph(graph: MapGraph): string {
  if (!validGraph(graph)) {throw new Error("Invalid framework map.");}
  let bytes = 0;
  for (const record of graphRecords(graph, false)) {
    bytes += Buffer.byteLength(record);
    if (bytes > maxGraphBytes) {throw new Error("Framework Map exceeds the snapshot size limit.");}
  }
  return graphJson(graph);
}

export function prepareSnapshot(graph: MapGraph, signal?: AbortSignal): SnapshotEncoding {
  return encodeSnapshot(graph, maxGraphBytes, signal);
}

async function statOrMissing(file: string) {
  try {return await fs.lstat(file, { bigint: true });}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {return undefined;}
    throw error;
  }
}

// The directory is fixed by the host. A link in the checkout must never redirect a write.
async function checkedDirectory(root: string, create: boolean): Promise<string | undefined> {
  const parent = await statOrMissing(root);
  if (!parent?.isDirectory()) {
    if (!create && !parent) {return undefined;}
    throw new Error("Unsafe snapshot root.");
  }
  const directory = path.join(root, ".specwright");
  if (create) {
    try {await fs.mkdir(directory);}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== "EEXIST") {throw error;}}
  }
  const stat = await statOrMissing(directory);
  if (!stat) {return undefined;}
  if (!stat.isDirectory() || await fs.realpath(directory) !== path.join(await fs.realpath(root), ".specwright")) {
    throw new Error("Unsafe snapshot directory.");
  }
  return `${stat.dev}/${stat.ino}`;
}

export { checkedDirectory as checkedSpecwrightDirectory };

/** The message is complete enough to show as is. */
export class GraphLockError extends Error {}

const lockedBy = (file: string) =>
  new GraphLockError(`Another save holds ${file}. Retry when other windows finish. If this is still here after four minutes, delete that path.`);

const lostLock = (file: string) =>
  new GraphLockError(`The graph was not saved because this window no longer holds ${file}. Retry the save.`);

function createFile(file: string): Promise<fs.FileHandle | undefined> {
  return fs.open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {return undefined;}
    throw error;
  });
}

async function removeFile(file: string): Promise<void> {
  await fs.unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {throw error;}
  });
}

/** The time by the clock that stamps the lock. A file server's can differ from this machine's. */
async function fileSystemNow(lock: string): Promise<bigint | undefined> {
  const probe = `${lock}.clock`;
  await removeFile(probe);
  const handle = await createFile(probe);
  if (!handle) {return undefined;}
  try {return (await handle.stat({ bigint: true })).mtimeMs;}
  finally {
    await handle.close();
    await removeFile(probe);
  }
}

/** Removes a lock left by a crash. Throws with the path in the way when it has to stay. */
async function breakOldLock(root: string, identity: string, lock: string): Promise<void> {
  const now = await fileSystemNow(lock);
  const ifOld = async (file: string) => {
    const stat = await statOrMissing(file);
    return stat && now !== undefined && now - stat.mtimeMs >= BigInt(2 * lockLeaseMs) ? stat : undefined;
  };
  if (!(await ifOld(lock))?.isFile()) {throw lockedBy(lock);}
  // Only one window may break a lock. A second could otherwise remove the lock the first then takes.
  const breaking = `${lock}.breaking`;
  if ((await ifOld(breaking))?.isDirectory()) {await fs.rmdir(breaking).catch(() => undefined);}
  await fs.mkdir(breaking).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "EEXIST" ? lockedBy(breaking) : error;
  });
  try {
    if (!(await ifOld(lock))?.isFile() || identity !== await checkedDirectory(root, false)) {throw lockedBy(lock);}
    await fs.unlink(lock);
  } finally {
    if (identity === await checkedDirectory(root, false)) {await fs.rmdir(breaking).catch(() => undefined);}
  }
}

async function takeLock(root: string, identity: string) {
  const lock = path.join(root, stagingPath);
  let since = performance.now();
  let handle = await createFile(lock);
  if (!handle) {
    await breakOldLock(root, identity, lock);
    since = performance.now();
    handle = await createFile(lock);
  }
  if (!handle) {throw lockedBy(lock);}
  const held = handle;
  // The handle stays open until the end, so no other file can be given the same inode.
  const owned = async () => identity === await checkedDirectory(root, false)
    && (await statOrMissing(lock))?.ino === (await held.stat({ bigint: true })).ino;
  const usable = async () => performance.now() - since < lockLeaseMs && await owned();
  return { handle: held, lock, owned, usable };
}

// A first save links its lock to the graph. Dying before the lock is removed leaves both names.
async function hasOneOwner(root: string, stat: BigIntStats): Promise<boolean> {
  return stat.nlink === 1n
    || (stat.nlink === 2n && (await statOrMissing(path.join(root, stagingPath)))?.ino === stat.ino);
}

export async function inspectSnapshot(root: string, current: string | SnapshotEncoding, signal?: AbortSignal): Promise<Snapshot> {
  try {
    if (!await checkedDirectory(root, false)) {return { status: "absent" };}
    const file = path.join(root, graphPath);
    const stat = await statOrMissing(file);
    if (!stat) {return { status: "absent" };}
    if (!stat.isFile() || !await hasOneOwner(root, stat)) {return { status: "protected" };}
    const version = fileVersion(stat);
    const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || fileVersion(opened) !== version) {return { status: "protected" };}
      const legacyBytes = stat.size <= BigInt(maxGraphBytes) ? Number(stat.size) : undefined;
      const snapshot = await readSnapshot(handle, current, legacyBytes, signal);
      const latest = await statOrMissing(file);
      if (!latest || fileVersion(latest) !== version || fileVersion(await handle.stat({ bigint: true })) !== version) {
        return { status: "protected" };
      }
      return snapshot.current ? { status: "current", version } : { status: "different", graph: snapshot.graph, version };
    } finally {await handle.close();}
  } catch {
    signal?.throwIfAborted();
    return { status: "protected" };
  }
}

async function writeRecords(handle: fs.FileHandle, records: Iterable<string>, signal?: AbortSignal): Promise<void> {
  let batch = "";
  for (const record of records) {
    batch += record;
    if (batch.length < 64 * 1024) {continue;}
    signal?.throwIfAborted();
    await handle.writeFile(batch);
    batch = "";
  }
  if (batch) {signal?.throwIfAborted(); await handle.writeFile(batch);}
}

async function publishNew(staged: string, file: string): Promise<void> {
  await fs.link(staged, file).catch((error: NodeJS.ErrnoException) => {
    if (!linkUnsupported.has(error.code ?? "")) {throw error;}
    return fs.copyFile(staged, file, fs.constants.COPYFILE_EXCL);
  });
}

export async function exportFullGraph(file: string, graph: MapGraph, signal: AbortSignal, assertCurrent: () => void): Promise<void> {
  signal.throwIfAborted();
  assertCurrent();
  if (!validGraph(graph)) {throw new Error("Invalid framework map.");}
  const directory = await fs.mkdtemp(path.join(path.dirname(file), ".framework-map-"));
  const staged = path.join(directory, "graph.json");
  try {
    const handle = await fs.open(staged, "wx", 0o600);
    try {await writeRecords(handle, graphRecords(graph, false), signal);}
    finally {await handle.close();}
    signal.throwIfAborted();
    assertCurrent();
    await publishNew(staged, file);
  } finally {
    await removeFile(staged);
    await fs.rmdir(directory);
  }
}

export async function saveSnapshot(root: string, current: string | SnapshotEncoding, checked: Snapshot, replace: boolean,
  signal?: AbortSignal, assertCurrent?: () => void): Promise<Snapshot> {
  if (checked.status !== "absent" && !(checked.status === "different" && replace && checked.version)) {
    throw new Error("The snapshot is protected.");
  }
  signal?.throwIfAborted();
  const identity = await checkedDirectory(root, true);
  if (!identity) {throw new Error("Missing snapshot directory.");}
  const file = path.join(root, graphPath);
  const before = await statOrMissing(file);
  // Use the same exclusive staging file in every window. Renaming it also releases the lock.
  const { handle, lock: temp, owned, usable } = await takeLock(root, identity);
  const readyToPublish = async () => {
    if (!await usable()) {throw lostLock(temp);}
    signal?.throwIfAborted();
    assertCurrent?.();
  };
  let renamed = false;
  try {
    if (typeof current === "string") {await handle.writeFile(current);}
    else {await writeRecords(handle, current.records(), signal);}
    await handle.sync();
    if (checked.status === "absent") {
      await readyToPublish();
      // An exclusive link publishes the entire file or leaves a concurrent creator alone.
      await publishNew(temp, file);
    } else {
      const stat = await statOrMissing(file);
      // Breaking the lock of a finished first save removes a link, which changes only the ctime.
      const unlinked = before?.nlink === 2n && fileVersion(before) === checked.version;
      if (!stat?.isFile() || stat.nlink !== 1n
        || fileVersion(unlinked ? { ...stat, ctimeNs: before.ctimeNs } : stat) !== checked.version) {
        throw new Error("The snapshot changed.");
      }
      await readyToPublish();
      await fs.rename(temp, file);
      renamed = true;
    }
  } finally {
    try {if (!renamed && await owned()) {await removeFile(temp);}}
    finally {await handle.close();}
  }
  const verified = await inspectSnapshot(root, current);
  if (verified.status !== "current") {throw new Error("Snapshot verification failed.");}
  return verified;
}

export async function clearCachedGraph(root: string, signal: AbortSignal): Promise<void> {
  const identity = await checkedDirectory(root, false);
  if (!identity) {return;}
  const file = path.join(root, graphPath);
  // A previous writer may still hold a complete private graph in the staging file.
  signal.throwIfAborted();
  const { handle, lock, owned, usable } = await takeLock(root, identity);
  try {
    const stat = await statOrMissing(file);
    if (!stat) {return;}
    if (!stat.isFile() || stat.nlink !== 1n || !await usable()) {
      throw new Error("Unsafe local cache.");
    }
    signal.throwIfAborted();
    await fs.unlink(file);
  } finally {
    try {if (await owned()) {await fs.unlink(lock);}}
    finally {await handle.close();}
  }
}
