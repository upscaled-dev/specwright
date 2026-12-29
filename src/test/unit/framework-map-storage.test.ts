import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeSnapshot } from "../../framework-map/snapshot-codec";
import { clearCachedGraph, exportFullGraph, GraphLockError, graphJson, graphPath, inspectSnapshot, maxGraphBytes, prepareSnapshot, saveSnapshot, serializeGraph } from "../../framework-map/storage";
import { mapAction, type MapGraph } from "../../webview/framework-map-protocol";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, link: vi.fn(actual.link), open: vi.fn(actual.open), unlink: vi.fn(actual.unlink) };
});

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
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    const actual = await vi.importActual<typeof fs>("node:fs/promises");
    for (const name of ["link", "open", "unlink"] as const) {vi.mocked(fs[name]).mockReset().mockImplementation(actual[name] as never);}
    await fs.rm(root, { recursive: true, force: true });
  });
  const fiveMinutes = 5 * 60_000;
  const age = async (target: string, milliseconds = fiveMinutes) => {
    const past = new Date(Date.now() - milliseconds);
    await fs.lutimes(target, past, past);
  };
  const entries = async () => (await fs.readdir(path.dirname(file))).sort();
  /** Pauses the next lock holder once its graph is written, or halfway through when asked. */
  const pauseWriter = (halfway = false) => {
    let reach!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => {reach = resolve;});
    const resumed = new Promise<void>((resolve) => {resume = resolve;});
    const acquire = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementation(async (...request) => {
      const handle = await acquire(...request);
      if (!String(request[0]).endsWith(".graph.lock")) {return handle;}
      vi.mocked(fs.open).mockImplementation(acquire);
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementation(async (data) => {
        const text = String(data);
        await write(halfway ? text.slice(0, 100) : text);
        reach();
        await resumed;
        if (halfway) {await write(text.slice(100));}
      });
      return handle;
    });
    return { reached, resume };
  };

  it("saves and reopens hooks and fixtures with call gaps and rejects illegal setup edges", async () => {
    const full: MapGraph = { ...graph("Pay"), schemaVersion: 2 };
    full.nodes.push(
      { id: "hook", type: "Hook", title: "Before", file: "hooks.ts", line: 3 },
      { id: "fixture", type: "Fixture", title: "catalog (auto)", file: "fixtures.ts", line: 5,
        callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 } },
    );
    full.edges.push({ from: full.nodes[0]!.id, to: "hook" }, { from: "hook", to: "fixture" });
    const json = serializeGraph(full);
    await saveSnapshot(root, json, { status: "absent" }, false);
    expect((await inspectSnapshot(root, old)).graph).toEqual(full);
    for (const edge of [{ from: "hook", to: full.nodes[1]!.id }, { from: "fixture", to: "fixture" }]) {
      expect(() => serializeGraph({ ...full, edges: [...full.edges, edge] })).toThrow("Invalid framework map.");
    }
    expect(() => serializeGraph({ ...full, schemaVersion: 1 })).toThrow("Invalid framework map.");
  });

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

  it("keeps a recent lock whatever the host clock says, and breaks one left by a crash", async () => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(lock, "partial graph");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 60 * 60_000 });
    await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow(lock);
    vi.useRealTimers();
    await age(lock, 3 * 60_000);
    await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow(GraphLockError);
    expect(await fs.readFile(lock, "utf8")).toBe("partial graph");
    await age(lock);
    await saveSnapshot(root, old, { status: "absent" }, false);
    expect(await entries()).toEqual(["graph.json"]);
    await fs.writeFile(lock, "partial graph");
    await age(lock);
    await clearCachedGraph(root, signal);
    expect(await entries()).toEqual([]);
  });

  it("keeps a live writer's lock and save when the file system clock is five minutes behind", async () => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    const writer = pauseWriter();
    const first = saveSnapshot(root, old, { status: "absent" }, false);
    await writer.reached;
    await age(lock);
    const create = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementation(async (...request) => {
      const handle = await create(...request);
      if (request[1] === "wx") {await age(String(request[0]));}
      return handle;
    });
    await expect(saveSnapshot(root, current, { status: "absent" }, false)).rejects.toThrow(GraphLockError);
    writer.resume();
    await expect(first).resolves.toMatchObject({ status: "current" });
    expect(await fs.readFile(file, "utf8")).toBe(old);
    expect(await entries()).toEqual(["graph.json"]);
  });

  it.each(["first save", "replacement"])("publishes and removes nothing once another window owns the lock (%s)", async (kind) => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    const previous = serializeGraph(graph("Pay with cash"));
    if (kind === "replacement") {await saveSnapshot(root, previous, { status: "absent" }, false);}
    const checked = await inspectSnapshot(root, current);
    const writer = pauseWriter();
    const first = saveSnapshot(root, old, checked, true);
    await writer.reached;
    await age(lock);
    const successor = pauseWriter(true);
    const second = saveSnapshot(root, current, checked, true);
    await successor.reached;
    writer.resume();
    await expect(first).rejects.toThrow("was not saved");
    expect((await fs.stat(lock)).size).toBe(100);
    if (kind === "replacement") {expect(await fs.readFile(file, "utf8")).toBe(previous);}
    else {await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });}
    successor.resume();
    await expect(second).resolves.toMatchObject({ status: "current" });
    expect(await entries()).toEqual(["graph.json"]);
  });

  it("stops at the end of its lease and removes its own lock", async () => {
    const writer = pauseWriter();
    const saving = saveSnapshot(root, old, { status: "absent" }, false);
    await writer.reached;
    const now = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(now + 3 * 60_000);
    writer.resume();
    await expect(saving).rejects.toThrow("was not saved");
    expect(await entries()).toEqual([]);
  });

  it("recovers a first save that died before it removed its lock", async () => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    const died = async () => {
      vi.mocked(fs.unlink).mockRejectedValueOnce(Object.assign(new Error("host died"), { code: "EIO" }));
      await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow("host died");
      expect((await fs.stat(file)).nlink).toBe(2);
    };
    await died();
    expect((await inspectSnapshot(root, old)).status).toBe("current");
    await expect(saveSnapshot(root, current, await inspectSnapshot(root, current), true)).rejects.toThrow(lock);
    await age(lock);
    const checked = await inspectSnapshot(root, current);
    expect(checked).toMatchObject({ status: "different", graph: graph("Pay") });
    await fs.writeFile(file, serializeGraph(graph("Edited elsewhere")));
    await age(lock);
    await expect(saveSnapshot(root, current, checked, true)).rejects.toThrow("snapshot changed");
    expect(await fs.readFile(file, "utf8")).toContain("Edited elsewhere");
    await fs.unlink(file);
    await fs.rm(lock, { force: true });

    await died();
    await age(lock);
    await saveSnapshot(root, current, await inspectSnapshot(root, current), true);
    expect(await fs.readFile(file, "utf8")).toBe(current);
    expect(await entries()).toEqual(["graph.json"]);
    await fs.unlink(file);
    await died();
    await age(lock);
    await clearCachedGraph(root, signal);
    expect(await entries()).toEqual([]);
  });

  it("clears an old leftover from a window that died while breaking a lock", async () => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    const breaking = `${lock}.breaking`;
    await fs.mkdir(breaking, { recursive: true });
    await fs.writeFile(`${lock}.clock`, "");
    await fs.writeFile(lock, "partial graph");
    await age(lock);
    await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow(breaking);
    await age(breaking);
    await saveSnapshot(root, old, { status: "absent" }, false);
    expect(await entries()).toEqual(["graph.json"]);
  });

  it("lets only one of several windows break the same old lock", async () => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(lock, "partial graph");
    await age(lock);
    const contenders = [current, old, serializeGraph(graph("Pay with cash"))];
    const results = await Promise.allSettled(contenders.map((json) => saveSnapshot(root, json, { status: "absent" }, false)));
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(await fs.readFile(file, "utf8")).toBe(contenders[results.findIndex(({ status }) => status === "fulfilled")]);
    expect(await entries()).toEqual(["graph.json"]);
  });

  it("never breaks an old lock that is a link or a directory, and names it", async () => {
    const lock = path.join(path.dirname(file), ".graph.lock");
    const outside = path.join(root, "outside");
    await fs.mkdir(path.dirname(file));
    await fs.mkdir(outside);
    await fs.symlink(outside, lock, "junction");
    await age(lock);
    await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow(lock);
    expect((await fs.lstat(lock)).isSymbolicLink()).toBe(true);
    await fs.unlink(lock);
    await fs.mkdir(lock);
    await age(lock);
    await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow(lock);
    expect(await entries()).toEqual([".graph.lock"]);
  });

  it.each(["ENOTSUP", "EPERM", "EISDIR"])("publishes the first snapshot without hard links (%s) and never overwrites", async (code) => {
    const unsupported = () => Promise.reject(Object.assign(new Error("link"), { code }));
    vi.mocked(fs.link).mockImplementation(unsupported);
    await saveSnapshot(root, old, { status: "absent" }, false);
    expect(await fs.readFile(file, "utf8")).toBe(old);
    expect(await fs.readdir(path.dirname(file))).toEqual(["graph.json"]);
    await expect(saveSnapshot(root, current, { status: "absent" }, false)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe(old);
  });

  it("does not copy when linking fails for another reason", async () => {
    vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error("disk"), { code: "EIO" }));
    await expect(saveSnapshot(root, old, { status: "absent" }, false)).rejects.toThrow("disk");
    expect(await fs.readdir(path.dirname(file))).toEqual([]);
  });

  it("protects partial, malformed, foreign, linked and out-of-root snapshots", async () => {
    await fs.mkdir(path.dirname(file));
    for (const text of ["", "{", old.replace('"full"', '"scenario-flow"'), old.replace('"schemaVersion": 1', '"schemaVersion": 3'),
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

  it("round-trips pinned compact records and compares normalized graphs across formats", async () => {
    const value: MapGraph = {
      schemaVersion: 2, scope: "full",
      nodes: [
        { file: "pay.feature", id: "scenario", title: "Pay", type: "Example", line: 3, caseIdentity: { outlineLine: 2, id: "pay", example: "card" } },
        { id: "step", file: "pay.feature", title: "Pay", line: 4, type: "Step" },
        { id: "before", type: "Hook", file: "hooks.ts", line: 4, title: "Before", callGaps: { skippedBodies: 2, uninspectedBodies: 3, unclassifiedCalls: 1 } },
      ],
      edges: [{ to: "before", from: "scenario" }, { from: "scenario", to: "step" }],
    };
    const compact = encodeSnapshot(value, 0);
    const raw = [...compact.records()].join("");
    expect(JSON.parse(raw)).toEqual({
      schemaVersion: 3, scope: "full", graphVersion: 2,
      files: ["pay.feature", "hooks.ts"], titles: ["Pay", "Before"],
      nodes: [
        ["scenario", "Example", 0, 0, 3, { id: "pay", outlineLine: 2, example: "card" }, null],
        ["step", "Step", 0, 0, 4, null, null],
        ["before", "Hook", 1, 1, 4, null, { unclassifiedCalls: 1, skippedBodies: 2, uninspectedBodies: 3 }],
      ],
      edges: [[0, 2], [0, 1]],
    });
    const sortedRoot: MapGraph = { edges: value.edges, nodes: value.nodes, schemaVersion: value.schemaVersion, scope: value.scope };
    const plain = serializeGraph(sortedRoot);
    expect(plain).toBe(`${JSON.stringify(sortedRoot, null, 2)}\n`);
    await saveSnapshot(root, compact, { status: "absent" }, false, signal);
    expect(await inspectSnapshot(root, "")).toMatchObject({ status: "different", graph: value });
    expect(await inspectSnapshot(root, prepareSnapshot(value))).toMatchObject({ status: "current" });
    await fs.writeFile(file, serializeGraph(value));
    expect(await inspectSnapshot(root, compact)).toMatchObject({ status: "current" });
    await fs.writeFile(file, plain.replaceAll("\n", "\r\n"));
    expect(await inspectSnapshot(root, compact)).toMatchObject({ status: "current" });
    expect(await inspectSnapshot(root, plain)).toMatchObject({ status: "current" });
    expect(await inspectSnapshot(root, "")).toMatchObject({ status: "different", graph: value });
  });

  it("rejects malformed compact indexes, truncated files and hand edits without replacing them", async () => {
    const plan = encodeSnapshot(graph("Pay by card"), 0);
    const raw = [...plan.records()].join("");
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const text of [
      raw.replace('[0,1]', '[0,99]'),
      raw.replace('[0,1]', '["0",1]'),
      raw.replace('"Scenario",0,0', '"Scenario",0,-1'),
      raw.replace('"Scenario",0,0', '"Scenario",0,0.5'),
      raw.replace('[0,1]', '[0,1,1]'),
      raw.replace('"graphVersion": 1', '"graphVersion": 4'),
      raw.replace('[0,1]', '[0, 1]'),
      raw.replace('"pay.feature"', '"../pay.feature"'),
      raw.replace('"pay.feature"', "7"),
      raw.replace('"Pay by card"', 'null'),
      raw.replace('"Pay by card"', `"${"x".repeat(30_000)}"`),
      raw.replace('    "pay.feature"', " ".repeat(66_000)),
      raw.replace('"graphVersion": 1,', '"ignoredVersion": 1,'),
      raw.replace('"scope": "full"', '"scope": "view"'),
      raw.replace('"nodes": [', '"nodes": {'),
      raw.replace('  ],\n  "titles"', '  ],\n  "wrongField"'),
      raw.replace('"pay.feature"', Array.from({ length: 50_001 }, () => '"pay.feature"').join(",\n    ")),
      raw.replace('["scenario:pay.feature:2","Scenario",0,0,2,null,null]', '["scenario:pay.feature:2","Example",0,0,2]'),
      raw.replace('"Scenario",0,0,2,null,null', '"Scenario",0,0,2,{"id":"bad id"},null'),
      raw.replace('"Step",1,0,3,null,null', '"Step",1,0,3,{"id":"pay"},null'),
      raw.replace('"Step",1,0,3,null,null', '"Step",1,0,3,null,{"skippedBodies":1}'),
      raw.replace('  ]\n}\n', '  ]\n[]\n'),
      raw.slice(0, -4),
    ]) {
      expect(text).not.toBe(raw);
      await fs.writeFile(file, text);
      const checked = await inspectSnapshot(root, plan);
      expect(checked).toEqual({ status: "protected" });
      await expect(saveSnapshot(root, plan, checked, true)).rejects.toThrow("protected");
      expect(await fs.readFile(file, "utf8")).toBe(text);
    }
    await fs.writeFile(file, Buffer.concat([Buffer.from(raw.slice(0, -2)), Buffer.from([0xc3, 0x28])]));
    expect(await inspectSnapshot(root, plan)).toEqual({ status: "protected" });
  });

  it("rejects malformed graph metadata before snapshot or full export writes", async () => {
    const value = graph("Pay by card");
    const sample = value.nodes[1]!;
    const malformed = [
      { ...value, nodes: [null], edges: [] },
      { ...value, nodes: [...value.nodes, { ...sample, caseIdentity: { id: "pay" } }] },
      { ...value, nodes: [...value.nodes, { ...sample, callGaps: { skippedBodies: 1 } }] },
      { ...value, edges: [...value.edges, null] },
      { ...value, nodes: [{ id: "hook", title: "setup", type: "Hook", file: "setup.ts", line: 1,
        callGaps: { unclassifiedCalls: 1 } }], edges: [], schemaVersion: 2 },
    ];
    for (const input of malformed) {expect(() => prepareSnapshot(input as MapGraph)).toThrow("Invalid framework map.");}
    const destination = path.join(root, "full.json");
    await fs.writeFile(destination, "existing");
    await expect(exportFullGraph(destination, malformed[0] as MapGraph, signal, () => {})).rejects.toThrow("Invalid framework map.");
    expect(await fs.readFile(destination, "utf8")).toBe("existing");
    expect(await fs.readdir(root)).toEqual(["full.json"]);
  });

  it("accepts an outline identity with no example ID in either format", async () => {
    const value: MapGraph = {
      schemaVersion: 2, scope: "full", nodes: [
        { id: "example", title: "Pay by card", file: "pay.feature", line: 6, type: "Example",
          caseIdentity: { id: "pay", outlineLine: 2 } },
      ], edges: [],
    };
    await saveSnapshot(root, encodeSnapshot(value, 0), { status: "absent" }, false, signal);
    expect(await inspectSnapshot(root, "")).toMatchObject({ status: "different", graph: value });
    expect(await inspectSnapshot(root, prepareSnapshot(value))).toMatchObject({ status: "current" });
  });

  it("guards against replacement while a snapshot is being streamed", async () => {
    await saveSnapshot(root, old, { status: "absent" }, false);
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(async (buffer) => {
        await fs.rename(file, `${file}.old`);
        await fs.writeFile(file, current);
        return read(buffer);
      });
      return handle;
    });
    expect(await inspectSnapshot(root, old)).toEqual({ status: "protected" });
    expect(await fs.readFile(file, "utf8")).toBe(current);
  });

  it("accepts both portable and compact snapshots larger than sixteen MiB", async () => {
    const title = "€".repeat(3700);
    const nodes = Array.from({ length: 1600 }, (_, i) => ({
      id: `case-${i}`, type: "Scenario" as const, file: "pay.feature", line: i + 1, title: `${title}${i}`,
    }));
    const value: MapGraph = { schemaVersion: 2, scope: "full", nodes, edges: [] };
    const plan = prepareSnapshot(value);
    expect(plan.storedBytes).toBeGreaterThan(maxGraphBytes);
    expect(plan.snapshotBytes).toBeGreaterThan(maxGraphBytes);
    expect(() => serializeGraph(value)).toThrow("snapshot size limit");
    await saveSnapshot(root, plan, { status: "absent" }, false, signal);
    expect((await fs.stat(file)).size).toBe(plan.storedBytes);
    const packed = await inspectSnapshot(root, "");
    expect(packed.graph?.nodes.length).toBe(nodes.length);
    expect(packed.graph?.nodes.at(-1)).toEqual(nodes.at(-1));
    const portable = encodeSnapshot(value, Number.POSITIVE_INFINITY);
    await saveSnapshot(root, portable, packed, true, signal);
    expect((await fs.stat(file)).size).toBe(plan.snapshotBytes);
    expect(await inspectSnapshot(root, plan)).toMatchObject({ status: "current" });
  }, 15_000);

  it.each(["cancellation", "stale source"])("does not publish a packed write after %s", async (reason) => {
    await saveSnapshot(root, old, { status: "absent" }, false);
    const controller = new AbortController();
    const plan = encodeSnapshot(graph("New title"), 0);
    const checked = await inspectSnapshot(root, plan);
    const writer = pauseWriter();
    let stale = false;
    const pending = saveSnapshot(root, plan, checked, true, controller.signal, () => {
      if (stale) {throw new Error("Source changed.");}
    });
    await writer.reached;
    if (reason === "cancellation") {controller.abort();}
    else {stale = true;}
    writer.resume();
    await expect(pending).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe(old);
    expect(await entries()).toEqual(["graph.json"]);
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

it("measures UTF-8 graph bytes and preserves the saved format and validation", () => {
  const value = graph("Payer en €");
  const json = serializeGraph(value);
  const snapshot = prepareSnapshot(value);
  expect([...snapshot.records()].join("")).toBe(json);
  expect(snapshot).toMatchObject({ snapshotBytes: Buffer.byteLength(json), storedBytes: Buffer.byteLength(json), compact: false });
  expect(() => prepareSnapshot({ ...value, edges: [] })).toThrow("Invalid framework map.");
});
