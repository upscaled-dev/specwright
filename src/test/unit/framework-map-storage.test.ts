import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearCachedGraph, graphJson, graphPath, inspectSnapshot, maxGraphBytes, saveSnapshot, serializeGraph } from "../../framework-map/storage";
import { mapAction, type MapGraph } from "../../webview/framework-map-protocol";

const graph = (title: string): MapGraph => ({
  schemaVersion: 1, scope: "full",
  nodes: [
    { id: "scenario:pay.feature:2", title, file: "pay.feature", type: "Scenario", line: 2 },
    { id: "step:pay.feature:2:3", title: "Given a basket", file: "pay.feature", type: "Step", line: 3 },
  ],
  edges: [{ from: "scenario:pay.feature:2", to: "step:pay.feature:2:3" }],
});
const current = serializeGraph(graph("Pay by card"));
const old = serializeGraph(graph("Pay"));

it("allows only forward graph edges at the handler level", () => {
  const full = graph("Pay");
  const [, step] = full.nodes;
  const types = ["Step definition", "Handler", "Method", "API request"] as const;
  const [definition, handler, method, request] = types;
  for (const type of types) {full.nodes.push({ id: type, type, title: type, file: "pay.ts", line: 1 });}
  full.edges.push({ from: step!.id, to: definition }, { from: definition, to: handler },
    { from: handler, to: method }, { from: method, to: request }, { from: handler, to: request },
    { from: definition, to: method }, { from: definition, to: request });
  expect(JSON.parse(serializeGraph(full))).toEqual(full);

  for (const edge of [
    { from: step!.id, to: handler }, { from: handler, to: definition }, { from: handler, to: handler },
    { from: method, to: handler }, { from: request, to: handler },
  ]) {
    expect(() => serializeGraph({ ...full, edges: [...full.edges, edge] })).toThrow("Invalid framework map.");
  }
});

describe("Framework Map repository storage", () => {
  let root: string;
  let file: string;
  const signal = new AbortController().signal;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-map-"));
    file = path.join(root, graphPath);
  });
  afterEach(async () => {await fs.rm(root, { recursive: true, force: true });});

  it("checks without creating a directory, publishes a complete file and only replaces the approved version", async () => {
    const checked = await inspectSnapshot(root, current);
    expect(checked.status).toBe("absent");
    expect(await fs.readdir(root)).toEqual([]);
    await saveSnapshot(root, old, checked, false);
    const capabilities = path.join(root, ".specwright", "capabilities.json");
    await fs.writeFile(capabilities, "reviewed");
    const snapshot = await inspectSnapshot(root, current);
    expect(snapshot.graph).toEqual(graph("Pay"));
    await expect(saveSnapshot(root, current, snapshot, false)).rejects.toThrow();
    await fs.writeFile(file, serializeGraph(graph("Changed elsewhere")));
    await expect(saveSnapshot(root, current, snapshot, true)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toContain("Changed elsewhere");
    const latest = await inspectSnapshot(root, current);
    await saveSnapshot(root, current, latest, true);
    expect(await fs.readFile(file, "utf8")).toBe(current);
    expect(await fs.readFile(capabilities, "utf8")).toBe("reviewed");
    expect((await fs.readdir(path.dirname(file))).sort()).toEqual(["capabilities.json", "graph.json"]);
    expect((await inspectSnapshot(root, current)).status).toBe("current");
  });

  it("does not claim another creator's file or leave an empty graph on cancellation", async () => {
    const checked = await inspectSnapshot(root, current);
    await expect(saveSnapshot(root, current, checked, false, AbortSignal.abort())).rejects.toThrow();
    expect(await fs.readdir(root)).toEqual([]);
    const results = await Promise.allSettled([old, current].map((json) => saveSnapshot(root, json, checked, false)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect([current, old]).toContain(await fs.readFile(file, "utf8"));
    expect(await fs.readdir(path.dirname(file))).toEqual(["graph.json"]);
  });

  it("only lets one window replace a version and leaves an existing staging file untouched", async () => {
    await saveSnapshot(root, old, { status: "absent" }, false);
    const snapshot = await inspectSnapshot(root, current);
    const contenders = [current, serializeGraph(graph("Pay with cash"))];
    const results = await Promise.allSettled(contenders.map((json) => saveSnapshot(root, json, snapshot, true)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await fs.readFile(file, "utf8")).toBe(contenders[results.findIndex((result) => result.status === "fulfilled")]);
    const lock = path.join(path.dirname(file), ".graph.lock");
    await fs.writeFile(lock, "other writer");
    await expect(saveSnapshot(root, old, await inspectSnapshot(root, old), true)).rejects.toThrow();
    expect(await fs.readFile(lock, "utf8")).toBe("other writer");
  });

  it("only clears the local cache through an unlinked cache directory", async () => {
    await saveSnapshot(root, old, { status: "absent" }, false);
    const alias = path.join(root, "alias");
    await fs.symlink(root, alias, "junction");
    await expect(clearCachedGraph(alias, signal)).rejects.toThrow();
    await expect(clearCachedGraph(root, AbortSignal.abort())).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe(old);
    await clearCachedGraph(root, signal);
    expect(await fs.readdir(path.dirname(file))).toEqual([]);
    const lock = path.join(path.dirname(file), ".graph.lock");
    await fs.writeFile(lock, old);
    await expect(clearCachedGraph(root, signal)).rejects.toThrow();
    expect(await fs.readFile(lock, "utf8")).toBe(old);
  });

  it("protects partial, malformed, foreign, linked and out-of-root snapshots", async () => {
    await fs.mkdir(path.dirname(file));
    for (const text of ["", "{", old.replace('"full"', '"scenario-flow"'), old.replace('"schemaVersion": 1', '"schemaVersion": 2'),
      old.replace('"file": "pay.feature"', '"file": "../pay.feature"'), old.replace('"from": "scenario', '"from": "other'),
      old.replace('"title": "Pay"', '"title": "Pay", "code": "secret"')]) {
      await fs.writeFile(file, text);
      const snapshot = await inspectSnapshot(root, current);
      expect(snapshot.status).toBe("protected");
      await expect(saveSnapshot(root, current, snapshot, true)).rejects.toThrow();
      expect(await fs.readFile(file, "utf8")).toBe(text);
    }
    await fs.writeFile(file, old);
    await fs.link(file, path.join(root, "copy"));
    expect((await inspectSnapshot(root, current)).status).toBe("protected");
    await fs.rename(path.dirname(file), path.join(root, "elsewhere"));
    await fs.symlink(path.join(root, "elsewhere"), path.dirname(file), "junction");
    expect((await inspectSnapshot(root, current)).status).toBe("protected");
    await expect(saveSnapshot(root, current, { status: "absent" }, false)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe(old);
  });

  it("does not accept paths or file payloads in panel actions", () => {
    for (const input of [{ type: "delete" }, { type: "select", id: 1 }, { type: "save", replace: true, path: "/tmp/elsewhere" }, { type: "save", replace: 1 },
      { type: "source", id: "outside" }, { type: "export", format: "svg", contents: "payload" },
      { type: "export", format: "evidence", query: "unchecked" }, { type: "export", format: "evidence", results: [] },
      { type: "search", filter: "evidence", query: "a".repeat(257), page: 0 },
      { type: "root", index: -1 }, { type: "search", query: "", page: Infinity, filter: "nodes" }]) {
      expect(mapAction(input)).toBe(false);
    }
  });

  it("reads canonical snapshots across line endings and refuses nonfiles, corrupt bytes, and oversized files", async () => {
    const absent = path.join(root, "absent");
    await expect(inspectSnapshot(absent, current)).resolves.toEqual({ status: "absent" });
    await clearCachedGraph(absent, signal);
    await fs.mkdir(path.dirname(file));
    await clearCachedGraph(root, signal);
    expect(await fs.readdir(path.dirname(file))).toEqual([]);
    await fs.mkdir(file);
    await expect(inspectSnapshot(root, current)).resolves.toEqual({ status: "protected" });
    await expect(clearCachedGraph(root, signal)).rejects.toThrow("Unsafe local cache");
    await fs.rmdir(file);
    await fs.writeFile(file, current.replaceAll("\n", "\r\n"));
    await expect(inspectSnapshot(file, current)).resolves.toEqual({ status: "protected" });
    await expect(inspectSnapshot(root, current)).resolves.toMatchObject({ status: "current" });
    await fs.writeFile(file, Buffer.from([0xff]));
    await expect(inspectSnapshot(root, current)).resolves.toEqual({ status: "protected" });
    await fs.truncate(file, maxGraphBytes + 1);
    await expect(inspectSnapshot(root, current)).resolves.toEqual({ status: "protected" });
    expect(() => graphJson({ title: "x".repeat(maxGraphBytes) })).toThrow("snapshot size limit");
  });

  it("protects snapshots with invalid sources, graph ordering, or graph identity even if their JSON can be read", async () => {
    const baseline = graph("Pay by card");
    const [scenario, step] = baseline.nodes;
    const [edge] = baseline.edges;
    const alternatives = [
      { ...baseline, nodes: null },
      { ...baseline, edges: {} },
      { ...baseline, nodes: [scenario, { ...step, id: scenario!.id }] },
      { ...baseline, nodes: [scenario, { ...step, file: "C:\\outside\\checkout.feature" }] },
      { ...baseline, nodes: [scenario, { ...step, line: 2.5 }] },
      { ...baseline, nodes: [scenario, { ...step, title: "\u0001" }] },
      { ...baseline, edges: [{ ...edge, to: 12 }] },
      { ...baseline, edges: [{ from: step!.id, to: scenario!.id }] },
      { ...baseline, edges: [edge, edge] },
      { ...baseline, edges: [] },
    ];
    await fs.mkdir(path.dirname(file));
    for (const invalid of alternatives) {
      const json = graphJson(invalid);
      await fs.writeFile(file, json);
      const snapshot = await inspectSnapshot(root, current);
      expect(snapshot).toEqual({ status: "protected" });
      await expect(saveSnapshot(root, current, snapshot, true, signal)).rejects.toThrow("protected");
      expect(await fs.readFile(file, "utf8")).toBe(json);
    }
  });
});
