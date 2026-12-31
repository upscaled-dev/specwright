import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { trackingId } from "../defects/execution-case";
import { CALL_GAP_FIELDS, MAP_TYPES, type MapGraph, type MapNode } from "../webview/framework-map-protocol";
import { exact, record } from "../webview/protocol-validation";
import { addEdgeOnce, MAX_EDGES, MAX_NODES } from "./presentation";

export const maxPortablePathLength = 2048;
const maxNodeText = 4096;
// An escaped UTF-16 unit needs at most six JSON characters.
const maxLineLength = maxNodeText * 6 + 256;
const validTitle = (title: unknown): title is string => typeof title === "string"
  && title.length <= maxNodeText && !/[\x00-\x08\x0b-\x1f]/.test(title);

const allowedTargets: Record<typeof MAP_TYPES[number], readonly MapNode["type"][]> = {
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

function validNode(node: unknown, version: MapGraph["schemaVersion"]): node is MapNode & { type: typeof MAP_TYPES[number] } {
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
  if (!type || (version === 1 && (type === "Hook" || type === "Fixture")) || typeof id !== "string" || !id || id.length > maxNodeText
    || typeof file !== "string" || !portablePath(file) || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1
    || !validTitle(title)
    || (hasIdentity && !validCaseIdentity(node["caseIdentity"], type, line))
    || (hasCallGaps && !validCallGaps(node["callGaps"], type))) {return false;}
  return true;
}

export function validGraph(value: unknown): value is MapGraph {
  if (!record(value) || !exact(value, ["schemaVersion", "scope", "nodes", "edges"])
    || (value["schemaVersion"] !== 1 && value["schemaVersion"] !== 2) || value["scope"] !== "full") {return false;}
  const nodes = value["nodes"];
  const edges = value["edges"];
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > MAX_NODES || edges.length > MAX_EDGES) {return false;}
  const types = new Map<string, typeof MAP_TYPES[number]>();
  for (const node of nodes) {
    if (!validNode(node, value["schemaVersion"]) || types.has(node.id)) {return false;}
    types.set(node.id, node.type);
  }
  const seen = new Map<string, Set<string>>();
  const targets = new Set<string>();
  for (const edge of edges) {
    if (!record(edge) || !exact(edge, ["from", "to"])) {return false;}
    const from = edge["from"];
    const to = edge["to"];
    if (typeof from !== "string" || typeof to !== "string") {return false;}
    const start = types.get(from);
    const end = types.get(to);
    if (!start || !end || !allowedTargets[start].includes(end)) {return false;}
    if (!addEdgeOnce(seen, from, to)) {return false;}
    targets.add(to);
  }
  return [...types].every(([id, type]) => type === "Scenario" || type === "Example" || targets.has(id));
}

function invalid(): never {throw new Error("Invalid framework map.");}

function* table<T>(name: string, rows: readonly T[], trailing: string, format: (row: T) => string): Iterable<string> {
  if (!rows.length) {yield `  "${name}": []${trailing}\n`; return;}
  yield `  "${name}": [\n`;
  for (const [index, row] of rows.entries()) {
    yield `    ${format(row)}${index + 1 < rows.length ? "," : ""}\n`;
  }
  yield `  ]${trailing}\n`;
}

function orderedNode(node: MapNode): MapNode {
  const { id, type, title, file, line, caseIdentity, callGaps } = node;
  return {
    id, type, title, file, line,
    ...(caseIdentity && { caseIdentity: { id: caseIdentity.id,
      ...(caseIdentity.outlineLine !== undefined && { outlineLine: caseIdentity.outlineLine }),
      ...(caseIdentity.example !== undefined && { example: caseIdentity.example }) } }),
    ...(callGaps && { callGaps: {
      unclassifiedCalls: callGaps.unclassifiedCalls, skippedBodies: callGaps.skippedBodies, uninspectedBodies: callGaps.uninspectedBodies,
    } }),
  };
}

export function* graphRecords(graph: MapGraph, normalize = true): Iterable<string> {
  yield `{\n  "schemaVersion": ${graph.schemaVersion},\n  "scope": "full",\n`;
  const pretty = (record: object) => JSON.stringify(record, null, 2).replaceAll("\n", "\n    ");
  yield* table("nodes", graph.nodes, ",", (node) => pretty(normalize ? orderedNode(node) : node));
  yield* table("edges", graph.edges, "", (edge) => pretty(normalize ? { from: edge.from, to: edge.to } : edge));
  yield "}\n";
}

function dictionary(values: Iterable<string>): Map<string, number> {
  const names = new Map<string, number>();
  for (const value of values) {if (!names.has(value)) {names.set(value, names.size);}}
  return names;
}

function* nodeValues(nodes: readonly MapNode[], key: "file" | "title"): Iterable<string> {
  for (const node of nodes) {yield node[key];}
}

function compactRecords(graph: MapGraph): () => Iterable<string> {
  const files = dictionary(nodeValues(graph.nodes, "file"));
  const titles = dictionary(nodeValues(graph.nodes, "title"));
  const ids = new Map(graph.nodes.map((node, index) => [node.id, index]));
  const fileTable = [...files.keys()];
  const titleTable = [...titles.keys()];
  return function* () {
    yield `{\n  "schemaVersion": 3,\n  "scope": "full",\n  "graphVersion": ${graph.schemaVersion},\n`;
    yield* table("files", fileTable, ",", (file) => JSON.stringify(file));
    yield* table("titles", titleTable, ",", (title) => JSON.stringify(title));
    yield* table("nodes", graph.nodes, ",", (node) => {
      const { id, type, line, caseIdentity, callGaps } = orderedNode(node);
      return JSON.stringify([id, type, titles.get(node.title), files.get(node.file), line, caseIdentity ?? null, callGaps ?? null]);
    });
    yield* table("edges", graph.edges, "", ({ from, to }) => JSON.stringify([ids.get(from), ids.get(to)]));
    yield "}\n";
  };
}

function signature(records: Iterable<string>, signal?: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;
  for (const record of records) {
    signal?.throwIfAborted();
    hash.update(record);
    bytes += Buffer.byteLength(record);
  }
  return { bytes, hash: hash.digest("hex") };
}

export interface SnapshotEncoding {
  readonly snapshotBytes: number;
  readonly storedBytes: number;
  readonly fingerprint: string;
  readonly storedFingerprint: string;
  readonly compact: boolean;
  records(): Iterable<string>;
}

export function encodeSnapshot(graph: MapGraph, compactThreshold: number, signal?: AbortSignal): SnapshotEncoding {
  if (!validGraph(graph)) {invalid();}
  const portable = signature(graphRecords(graph), signal);
  const compact = portable.bytes > compactThreshold;
  if (!compact) {
    const records = () => graphRecords(graph, false);
    return { snapshotBytes: portable.bytes, storedBytes: portable.bytes, fingerprint: portable.hash,
      storedFingerprint: signature(records(), signal).hash, compact, records };
  }
  const records = compactRecords(graph);
  const stored = signature(records(), signal);
  return { snapshotBytes: portable.bytes, storedBytes: stored.bytes, fingerprint: portable.hash,
    storedFingerprint: stored.hash, compact, records };
}

async function* snapshotLines(file: FileHandle, signal?: AbortSignal): AsyncGenerator<string> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer);
    if (!bytesRead) {break;}
    pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
    let offset = 0;
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n", offset)) {
      if (newline - offset > maxLineLength) {invalid();}
      const line = pending.slice(offset, newline);
      yield line.endsWith("\r") ? line.slice(0, -1) : line;
      offset = newline + 1;
    }
    pending = pending.slice(offset);
    if (pending.length > maxLineLength) {invalid();}
  }
  if (pending + decoder.decode() !== "") {invalid();}
}

function graphVersion(line: string, field: "schemaVersion" | "graphVersion") {
  if (line === `  "${field}": 1,`) {return 1;}
  if (line === `  "${field}": 2,`) {return 2;}
  return invalid();
}

function itemAt<T>(values: readonly T[], index: unknown): T {
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= values.length) {invalid();}
  return values[index] as T;
}

type NextLine = () => Promise<string>;

async function readTable<T>(next: NextLine, name: string, trailing: string, limit: number,
  compact: boolean, record: (value: unknown) => T): Promise<T[]> {
  const prefix = `  "${name}": [`;
  const start = await next();
  if (start === `${prefix}]${trailing}`) {return [];}
  if (start !== prefix) {invalid();}
  const rows = [];
  for (;;) {
    let line = await next();
    if (rows.length >= limit || !line.startsWith("    ")) {invalid();}
    let raw = line;
    if (!compact) {
      if (line !== "    {") {invalid();}
      let lines = 0;
      while (line !== "    }" && line !== "    },") {
        if (++lines > 20) {invalid();}
        line = await next();
        raw += `\n${line}`;
      }
    }
    const more = line.endsWith(",");
    rows.push(record(JSON.parse(more ? raw.slice(0, -1) : raw)));
    if (!more) {break;}
  }
  if (await next() !== `  ]${trailing}`) {invalid();}
  return rows;
}

function titleValue(title: unknown): string {
  if (!validTitle(title)) {invalid();}
  return title;
}

function decodeNode(row: unknown, version: MapGraph["schemaVersion"], files: readonly string[], titles: readonly string[]): MapNode {
  if (!Array.isArray(row) || row.length !== 7) {invalid();}
  const [id, type, title, file, line, caseIdentity, callGaps] = row as unknown[];
  const node = { id, type, title: itemAt(titles, title), file: itemAt(files, file), line,
    ...(caseIdentity !== null && { caseIdentity }), ...(callGaps !== null && { callGaps }) };
  if (!validNode(node, version)) {invalid();}
  return node;
}

function decodeEdge(row: unknown, nodes: readonly MapNode[]): MapGraph["edges"][number] {
  if (!Array.isArray(row) || row.length !== 2) {invalid();}
  return { from: itemAt(nodes, row[0]).id, to: itemAt(nodes, row[1]).id };
}

function intern(values: Map<string, string>, value: string): string {
  const entry = values.get(value);
  if (entry !== undefined) {return entry;}
  values.set(value, value);
  return value;
}

function portableEdge(value: unknown, ids: Map<string, string>): MapGraph["edges"][number] {
  if (!record(value) || !exact(value, ["from", "to"]) || typeof value["from"] !== "string" || typeof value["to"] !== "string") {invalid();}
  const from = ids.get(value["from"]);
  const to = ids.get(value["to"]);
  if (from === undefined || to === undefined) {invalid();}
  return Object.keys(value)[0] === "to" ? { to, from } : { from, to };
}

async function readLegacySnapshot(file: FileHandle, size: number, expected: string | SnapshotEncoding, signal?: AbortSignal) {
  // Older writers preserved arbitrary root key order. Only use the old bounded parser for v1/v2 files.
  const data = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(data, offset, Math.min(64 * 1024, size - offset), offset);
    if (!bytesRead) {invalid();}
    offset += bytesRead;
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(data).replaceAll("\r\n", "\n");
  const graph: unknown = JSON.parse(raw);
  if (!validGraph(graph) || raw !== `${JSON.stringify(graph, null, 2)}\n`) {invalid();}
  const current = typeof expected === "string" ? !!expected && raw === expected
    : signature(graphRecords(graph), signal).hash === expected.fingerprint;
  return { graph, current };
}

export async function readSnapshot(file: FileHandle, expected: string | SnapshotEncoding, legacyBytes: number | undefined, signal?: AbortSignal) {
  const lines = snapshotLines(file, signal);
  const hash = createHash("sha256");
  const next = async () => {
    const line = await lines.next();
    if (line.done) {invalid();}
    hash.update(line.value).update("\n");
    return line.value;
  };
  let compact = false;
  try {
    if (await next() !== "{") {invalid();}
    const schema = await next();
    compact = schema === '  "schemaVersion": 3,';
    if (await next() !== '  "scope": "full",') {invalid();}
    const version = graphVersion(compact ? await next() : schema, compact ? "graphVersion" : "schemaVersion");
    const files = compact ? await readTable(next, "files", ",", MAX_NODES, true, (file) => {
      if (typeof file !== "string" || !portablePath(file)) {invalid();}
      return file;
    }) : [];
    const titles = compact ? await readTable(next, "titles", ",", MAX_NODES, true, titleValue) : [];
    const paths = new Map<string, string>();
    const labels = new Map<string, string>();
    const nodes = await readTable(next, "nodes", ",", MAX_NODES, compact, (row) => {
      if (compact) {return decodeNode(row, version, files, titles);}
      if (!validNode(row, version)) {invalid();}
      row.file = intern(paths, row.file);
      row.title = intern(labels, row.title);
      return row;
    });
    const ids = new Map(nodes.map(({ id }) => [id, id]));
    const edges = await readTable(next, "edges", "", MAX_EDGES, compact,
      (row) => (compact ? decodeEdge(row, nodes) : portableEdge(row, ids)));
    if (await next() !== "}" || !(await lines.next()).done) {invalid();}
    const graph: MapGraph = { schemaVersion: version, scope: "full", nodes, edges };
    if (!validGraph(graph)) {invalid();}
    const raw = hash.digest("hex");
    if (typeof expected !== "string" && raw === expected.storedFingerprint) {return { graph, current: true };}
    // A compatible graph is only replaceable if its bytes match our canonical writer.
    if (raw !== signature(compact ? compactRecords(graph)() : graphRecords(graph, false), signal).hash) {invalid();}
    const current = typeof expected === "string" ? !!expected && createHash("sha256").update(expected).digest("hex") === raw
      : signature(graphRecords(graph), signal).hash === expected.fingerprint;
    return { graph, current };
  } catch (error) {
    signal?.throwIfAborted();
    if (compact || legacyBytes === undefined) {throw error;}
    return await readLegacySnapshot(file, legacyBytes, expected, signal);
  } finally {
    await lines.return(undefined);
  }
}
