import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { trackingId } from "../defects/execution-case";
import { nodeEvidenceFs } from "../traceability/evidence-resolution";
import { fileVersion } from "../traceability/file-version";
import { CALL_GAP_FIELDS, MAP_TYPES, type MapGraph, type MapNode, type SnapshotStatus } from "../webview/framework-map-protocol";
import { exact, record } from "../webview/protocol-validation";
import { MAX_EDGES, MAX_NODES } from "./presentation";

export const graphPath = ".specwright/graph.json";
const stagingPath = ".specwright/.graph.lock";
// A writer stops publishing when its lease ends. Others wait twice as long before they break its
// lock, and a writer whose lock was broken anyway leaves the graph and the next lock alone.
const lockLeaseMs = 2 * 60 * 1000;
// Linux reports EPERM and Windows reports EISDIR on file systems without hard links.
const linkUnsupported = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EISDIR"]);
export const maxGraphBytes = 16 * 1024 * 1024;
export const maxPortablePathLength = 2048;

const allowedTargets: Record<MapNode["type"], readonly MapNode["type"][]> = {
  Scenario: ["Step", "Hook", "Fixture"],
  Example: ["Step", "Hook", "Fixture"],
  Step: ["Step definition"],
  "Step definition": ["Handler", "Fixture", "Method", "API request"],
  Hook: ["Fixture", "Method", "API request"],
  Handler: ["Fixture", "Method", "API request"],
  Fixture: ["Method", "API request"],
  Method: ["API request"],
  "API request": [],
};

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

export function portablePath(file: string): boolean {
  return file.length > 0 && file.length <= maxPortablePathLength && !/[\\:\x00-\x1f]/.test(file)
    && file.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function validCaseIdentity(value: unknown, type: MapNode["type"], line: number): boolean {
  if (!record(value) || !trackingId(value["id"])) {return false;}
  if (type === "Scenario") {return exact(value, ["id"]);}
  if (type !== "Example") {return false;}
  const outlineLine = value["outlineLine"];
  const hasExample = "example" in value;
  return exact(value, hasExample ? ["id", "outlineLine", "example"] : ["id", "outlineLine"])
    && typeof outlineLine === "number" && Number.isSafeInteger(outlineLine) && outlineLine > 0 && outlineLine < line
    && (!hasExample || trackingId(value["example"]) !== undefined);
}

function validCallGaps(value: unknown, type: MapNode["type"]): boolean {
  if (type !== "Step definition" && type !== "Handler" && type !== "Method" && type !== "Hook" && type !== "Fixture") {return false;}
  if (!record(value) || !exact(value, CALL_GAP_FIELDS)) {return false;}
  return CALL_GAP_FIELDS.every(key => {
    const count = value[key];
    // Bound every count so aggregating all nodes stays within safe integers.
    return typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= 0xffffffff;
  }) && CALL_GAP_FIELDS.some(key => value[key] !== 0);
}

function validGraph(value: unknown): value is MapGraph {
  if (!record(value) || !exact(value, ["schemaVersion", "scope", "nodes", "edges"])
    || (value["schemaVersion"] !== 1 && value["schemaVersion"] !== 2) || value["scope"] !== "full") {return false;}
  const nodes = value["nodes"];
  const edges = value["edges"];
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > MAX_NODES || edges.length > MAX_EDGES) {return false;}
  const types = new Map<string, MapNode["type"]>();
  for (const node of nodes) {
    if (!record(node)) {return false;}
    const hasIdentity = "caseIdentity" in node;
    const hasCallGaps = "callGaps" in node;
    if (!exact(node, ["id", "type", "title", "file", "line",
      ...(hasIdentity ? ["caseIdentity"] : []), ...(hasCallGaps ? ["callGaps"] : [])])) {return false;}
    const id = node["id"];
    const title = node["title"];
    const file = node["file"];
    const line = node["line"];
    const type = MAP_TYPES.find((kind) => kind === node["type"]);
    if (!type || (value["schemaVersion"] === 1 && (type === "Hook" || type === "Fixture")) || typeof id !== "string" || !id || id.length > 4096 || types.has(id)
      || typeof file !== "string" || !portablePath(file) || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1
      || typeof title !== "string" || title.length > 4096 || /[\x00-\x08\x0b-\x1f]/.test(title)
      || (hasIdentity && !validCaseIdentity(node["caseIdentity"], type, line))
      || (hasCallGaps && !validCallGaps(node["callGaps"], type))) {return false;}
    types.set(id, type);
  }
  const seen = new Set<string>();
  const targets = new Set<string>();
  for (const edge of edges) {
    if (!record(edge) || !exact(edge, ["from", "to"])) {return false;}
    const from = edge["from"];
    const to = edge["to"];
    if (typeof from !== "string" || typeof to !== "string") {return false;}
    const start = types.get(from);
    const end = types.get(to);
    if (!start || !end || !allowedTargets[start].includes(end)) {return false;}
    const pair = JSON.stringify([from, to]);
    if (seen.has(pair)) {return false;}
    seen.add(pair);
    targets.add(to);
  }
  return [...types].every(([id, type]) => type === "Scenario" || type === "Example" || targets.has(id));
}

export function serializeGraph(graph: MapGraph): string {
  if (!validGraph(graph)) {throw new Error("Invalid framework map.");}
  return graphJson(graph);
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

export async function inspectSnapshot(root: string, current: string): Promise<Snapshot> {
  try {
    if (!await checkedDirectory(root, false)) {return { status: "absent" };}
    const file = path.join(root, graphPath);
    const stat = await statOrMissing(file);
    if (!stat) {return { status: "absent" };}
    if (!stat.isFile() || !await hasOneOwner(root, stat) || stat.size > BigInt(maxGraphBytes)) {return { status: "protected" };}
    const version = fileVersion(stat);
    const bytes = await nodeEvidenceFs.read(file, maxGraphBytes, version);
    if (!bytes) {return { status: "protected" };}
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
    if (raw === current) {return { status: "current", version };}
    const graph: unknown = JSON.parse(raw);
    // Only replace a complete, canonical snapshot. Preserve custom keys and hand-edited files.
    if (!validGraph(graph) || graphJson(graph) !== raw) {return { status: "protected" };}
    return { status: "different", graph, version };
  } catch {
    return { status: "protected" };
  }
}

export async function saveSnapshot(root: string, current: string, checked: Snapshot, replace: boolean, signal?: AbortSignal): Promise<Snapshot> {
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
  };
  let renamed = false;
  try {
    await handle.writeFile(current);
    await handle.sync();
    if (checked.status === "absent") {
      await readyToPublish();
      // An exclusive link publishes the entire file or leaves a concurrent creator alone.
      await fs.link(temp, file).catch((error: NodeJS.ErrnoException) => {
        if (!linkUnsupported.has(error.code ?? "")) {throw error;}
        // A copy is not atomic, but it still refuses a file that already exists.
        return fs.copyFile(temp, file, fs.constants.COPYFILE_EXCL);
      });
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
