import * as fs from "node:fs/promises";
import * as path from "node:path";
import { nodeEvidenceFs } from "../traceability/evidence-resolution";
import { fileVersion } from "../traceability/file-version";
import { MAP_TYPES, type MapGraph, type SnapshotStatus } from "../webview/framework-map-protocol";
import { exact, record } from "../webview/protocol-validation";

export const graphPath = ".specwright/graph.json";
const stagingPath = ".specwright/.graph.lock";
export const maxGraphBytes = 16 * 1024 * 1024;

export interface Snapshot {
  status: SnapshotStatus;
  graph?: MapGraph;
  version?: string;
}

export function graphJson(value: object): string {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text) > maxGraphBytes) {throw new Error("Framework Map exceeds the snapshot size limit.");}
  return text;
}

export function portablePath(file: string): boolean {
  return file.length > 0 && file.length <= 2048 && !/[\\:\x00-\x1f]/.test(file)
    && file.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function validGraph(value: unknown): value is MapGraph {
  if (!record(value) || !exact(value, ["schemaVersion", "scope", "nodes", "edges"])
    || value["schemaVersion"] !== 1 || value["scope"] !== "full") {return false;}
  const nodes = value["nodes"];
  const edges = value["edges"];
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > 50000 || edges.length > 100000) {return false;}
  const levels = new Map<string, number>();
  for (const node of nodes) {
    if (!record(node) || !exact(node, ["id", "type", "title", "file", "line"])) {return false;}
    const id = node["id"];
    const title = node["title"];
    const file = node["file"];
    const line = node["line"];
    const level = MAP_TYPES.findIndex((kind) => kind === node["type"]);
    if (level < 0 || typeof id !== "string" || !id || id.length > 4096 || levels.has(id)
      || typeof file !== "string" || !portablePath(file) || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1
      || typeof title !== "string" || title.length > 4096 || /[\x00-\x08\x0b-\x1f]/.test(title)) {return false;}
    levels.set(id, Math.max(level, 1));
  }
  const seen = new Set<string>();
  const targets = new Set<string>();
  for (const edge of edges) {
    if (!record(edge) || !exact(edge, ["from", "to"])) {return false;}
    const from = edge["from"];
    const to = edge["to"];
    if (typeof from !== "string" || typeof to !== "string") {return false;}
    const start = levels.get(from);
    const end = levels.get(to);
    if (!start || !end || (end !== start + 1 && !(start === 3 && end === 5))) {return false;}
    const pair = JSON.stringify([from, to]);
    if (seen.has(pair)) {return false;}
    seen.add(pair);
    targets.add(to);
  }
  return [...levels].every(([id, level]) => level === 1 || targets.has(id));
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

export async function inspectSnapshot(root: string, current: string): Promise<Snapshot> {
  try {
    if (!await checkedDirectory(root, false)) {return { status: "absent" };}
    const file = path.join(root, graphPath);
    const stat = await statOrMissing(file);
    if (!stat) {return { status: "absent" };}
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxGraphBytes)) {return { status: "protected" };}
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
  // Use the same exclusive staging file in every window. Renaming it also releases the lock.
  const temp = path.join(root, stagingPath);
  let renamed = false;
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(current);
      await handle.sync();
    } finally {await handle.close();}
    if (identity !== await checkedDirectory(root, false)) {throw new Error("The directory changed.");}
    if (checked.status === "absent") {
      // An exclusive link publishes the entire file or leaves a concurrent creator alone.
      signal?.throwIfAborted();
      await fs.link(temp, file);
    } else {
      const stat = await statOrMissing(file);
      if (!stat?.isFile() || stat.nlink !== 1n || fileVersion(stat) !== checked.version) {
        throw new Error("The snapshot changed.");
      }
      signal?.throwIfAborted();
      await fs.rename(temp, file);
      renamed = true;
    }
  } finally {
    if (!renamed && identity === await checkedDirectory(root, false)) {
      await fs.unlink(temp).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {throw error;}
      });
    }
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
  const lock = path.join(root, stagingPath);
  signal.throwIfAborted();
  const handle = await fs.open(lock, "wx", 0o600);
  try {
    await handle.close();
    const stat = await statOrMissing(file);
    if (!stat) {return;}
    if (!stat.isFile() || stat.nlink !== 1n || identity !== await checkedDirectory(root, false)) {
      throw new Error("Unsafe local cache.");
    }
    signal.throwIfAborted();
    await fs.unlink(file);
  } finally {
    if (identity === await checkedDirectory(root, false)) {await fs.unlink(lock);}
  }
}
