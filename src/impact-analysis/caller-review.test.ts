import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { addFrameworkCalls } from "../framework-map/calls";
import { buildFrameworkGraph } from "../framework-map/graph";
import { FrameworkRetrieval } from "../framework-map/retrieval";
import { graphJson, inspectSnapshot, maxGraphBytes, saveSnapshot, serializeGraph } from "../framework-map/storage";
import { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import type { MapGraph } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph, reviewCallers } from "./index";

const root = path.resolve("caller-review-test");
const payment = "Given('a {word} payment using {word}', () => {});";
const refund = "Given('a {word} refund using {word}', () => {});";
const definitions = [payment, refund].join("\n");

function outline(rows: readonly (readonly [string, string, string])[], tag = "@SW_CASE_cards") {
  return [tag, "  Scenario Outline: Charge <card> using <password>", "    Given a <card> <action> using <password>",
    "    Examples:", "      | card | action | sw_example_id | password |",
    ...rows.map(([card, action, id]) => `      | ${card} | ${action} | ${id} | private-marker-${card} |`)];
}

const visa = ["Visa", "payment", "visa"] as const;
const amex = ["Amex", "payment", "amex"] as const;
const maestro = ["Maestro", "payment", "maestro"] as const;

function snapshot(lines: readonly string[], revision = "a", {
  file = "checkout.feature", source = definitions, repository = "checkout",
} = {}) {
  const { scenarios } = FeatureParser.create().parseFeatureContent(["Feature: Checkout", ...lines].join("\n"), {
    captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true,
  })!;
  const registrations = extractStepDefsFromSource(source).flatMap(definition =>
    definition.keyword ? [{ ...definition, keyword: definition.keyword, filePath: path.join(root, "steps.ts") }] : []);
  const graph = buildFrameworkGraph(root, scenarios.map(scenario => ({ ...scenario, filePath: path.join(root, file) })), registrations);
  const bound = bindImpactGraph(graph, repository, revision.repeat(40));
  const nodeIds = graph.nodes.filter(node => node.type === "Step definition" && node.line === 1).map(node => node.id);
  return { bound, reviewed: { source: bound.source, nodeIds } };
}

const directCharge = "() => new Checkout().charge()";

async function callSnapshot(revision: string, handler: string, setup = "", standard = directCharge, members = "class Checkout {") {
  const registrations = [
    members + " charge() {} delegatedCharge() { this.charge(); } }",
    setup,
    `Given('a standard payment', ${standard});`,
    `Given('a delegated payment', ${handler});`,
    `Given('a deferred payment', ${revision === "a" ? directCharge : "() => {}"});`,
  ].join("\n");
  const { scenarios } = FeatureParser.create().parseFeatureContent([
    "Feature: Checkout",
    ...["standard", "delegated", "deferred"].flatMap(kind => [
      `  @SW_CASE_${kind}`, `  Scenario: ${kind} payment`, `    Given a ${kind} payment`,
    ]),
  ].join("\n"), { captureStepLocations: true })!;
  const definitions = extractStepDefsFromSource(registrations).flatMap(definition =>
    definition.keyword ? [{ ...definition, keyword: definition.keyword, filePath: path.join(root, "steps.ts") }] : []);
  const graph = buildFrameworkGraph(root, scenarios.map(scenario => ({
    ...scenario, filePath: path.join(root, "checkout.feature"),
  })), definitions);
  await addFrameworkCalls(graph, async file => file === "steps.ts" ? registrations : undefined);
  const bound = bindImpactGraph(JSON.parse(serializeGraph(graph)), "checkout", revision.repeat(40));
  const nodeIds = graph.nodes.flatMap(node => node.type === "Method" && node.title === "Checkout.charge" ? [node.id] : []);
  return { bound, reviewed: { source: bound.source, nodeIds } };
}

it.each([
  ["test.step", "() => test.step('charge', () => new Checkout().charge())", "", 1, 1, 0],
  ["a fixture", "({ checkout }) => checkout.charge()", "", 1, 0, 0],
  ["a callback body", "() => { const callback = () => new Checkout().charge(); }", "", 0, 1, 0],
  ["an indirect method", "() => new Checkout().delegatedCharge()", "", 1, 0, 0],
  // Without a verified receiver, construction and the method call each contribute a gap.
  ["a destructured method", "() => { const { charge } = new Checkout(); charge(); }", "", 2, 0, 0],
  ["a namespace import", "() => new pages.Checkout().charge()", "import * as pages from './pages';", 2, 0, 0],
  ["an optional computed call", "({ checkout }) => checkout?.['charge']()", "", 1, 0, 0],
  ["an unverified named handler", "charge", "const charge = () => new Checkout().charge(); keep(charge);", 0, 0, 1],
] as const)("keeps actual removals and reports a possible surviving caller after refactoring through %s", async (
  _, handler, setup, unclassifiedCalls, skippedBodies, uninspectedBodies,
) => {
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", handler, setup);
  const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(report).toMatchObject({
    status: "incomplete", reasons: ["unresolved-after-calls", "unresolved-callers"],
    unresolvedCalls: { after: { unclassifiedCalls, skippedBodies, uninspectedBodies } },
    current: [{ caller: { title: "standard payment", file: "checkout.feature", line: 3 } }],
    removed: [{ caller: { title: "deferred payment", file: "checkout.feature", line: 9 } }],
    unresolved: [{ caller: { title: "delegated payment", file: "checkout.feature", line: 6 }, side: "after", reason: "unresolved-path" }],
  });
});

it.each([
  ["function charge() { new Checkout().charge(); }", 9],
  ["const charge = () => new Checkout().charge();", 6],
] as const)("proves a surviving caller moved into the verified local declaration %s", async (setup, column) => {
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", "charge", setup);
  const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(report).toMatchObject({
    status: "complete", reasons: [], unresolved: [],
    current: [
      { caller: { title: "standard payment" } },
      { caller: { title: "delegated payment" }, path: [
        "scenario:checkout.feature:6", "step:checkout.feature:6:7", "definition:steps.ts:4", `handler:steps.ts:2:${column}`, ...after.reviewed.nodeIds,
      ] },
    ],
    removed: [{ caller: { title: "deferred payment" } }],
  });
});

it("follows a unique definition and withholds a caller whose replacement step is ambiguous", async () => {
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", directCharge, "Given('a delegated {word}', () => {});");
  const evidence = new FrameworkRetrieval(after.bound.graph).retrieve("Checkout.charge");
  expect(evidence.ambiguous).toBe(true);
  expect(evidence.results.filter(({ node }) => node.type === "Scenario")).toMatchObject([
    { node: { title: "standard payment", file: "checkout.feature", line: 3 }, match: "caller" },
  ]);

  const impact = analyzeImpact(after.bound, { source: after.reviewed.source, changedNodeIds: after.reviewed.nodeIds });
  expect(impact).toMatchObject({
    unresolved: { missing: 0, ambiguous: 1 }, mapped: 1,
    results: [{ scenario: { title: "standard payment", line: 3 } }],
  });

  const review = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(review).toMatchObject({
    status: "incomplete", reasons: ["unresolved-after-steps", "unresolved-callers"],
    current: [{ caller: { title: "standard payment" } }],
    removed: [{ caller: { title: "deferred payment" } }],
    unresolved: [{ caller: { title: "delegated payment" }, side: "after", reason: "unresolved-path" }],
  });
});

it("reports missing call mappings independently of resolved Gherkin steps in impact analysis", async () => {
  const { bound, reviewed } = await callSnapshot("b", "() => test.step('charge', () => new Checkout().charge())");
  expect(analyzeImpact(bound, { source: reviewed.source, changedNodeIds: reviewed.nodeIds })).toMatchObject({
    unresolved: { missing: 0, ambiguous: 0 },
    unresolvedCalls: { unclassifiedCalls: 1, skippedBodies: 1, uninspectedBodies: 0 },
    mapped: 1, results: [{ scenario: { title: "standard payment", file: "checkout.feature", line: 3 } }],
  });
  const previous = bindImpactGraph({ ...bound.graph, schemaVersion: 1 }, "checkout", "b".repeat(40));
  expect(analyzeImpact(previous, { source: previous.source, changedNodeIds: reviewed.nodeIds })).not.toHaveProperty("unresolvedCalls");
  const before = await callSnapshot("a", directCharge);
  const report = reviewCallers(before.bound, previous, { before: before.reviewed, after: { ...reviewed, source: previous.source } });
  expect(report.reasons).toEqual(["unknown-after-calls", "unresolved-callers"]);
  expect(report.removed).toEqual([]);
  expect(report).not.toHaveProperty("unresolvedCalls");
});

it("does not treat an unsupported call as a gap on paths to a reviewed step definition", async () => {
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", "({ checkout }) => checkout.charge()");
  const nodeIds = ["definition:steps.ts:4"];
  const report = reviewCallers(before.bound, after.bound, {
    before: { ...before.reviewed, nodeIds }, after: { ...after.reviewed, nodeIds },
  });
  expect(report).toMatchObject({
    status: "complete", reasons: [], unresolved: [], removed: [], current: [{ caller: { title: "delegated payment" } }],
  });
  expect(report).not.toHaveProperty("unresolvedCalls");
});

it("protects the surviving caller when the after export has no reviewed code node", async () => {
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", "({ checkout }) => checkout.charge()", "", "() => {}");
  expect(after.reviewed.nodeIds).toEqual([]);
  const report = reviewCallers(before.bound, after.bound, {
    before: before.reviewed, after: after.reviewed,
  });
  expect(report).toMatchObject({
    status: "incomplete", reasons: ["unresolved-after-calls", "unresolved-callers"], current: [],
    removed: [{ caller: { title: "standard payment" } }, { caller: { title: "deferred payment" } }],
    unresolved: [{ caller: { title: "delegated payment" }, side: "after", reason: "unresolved-path" }],
  });
});

it("keeps a moved surviving row and detects a surviving test that dropped its relationship", () => {
  const before = snapshot(outline([visa, amex]));
  const after = snapshot(outline([amex, ["Visa", "refund", "visa"], maestro]), "b", { file: "cards/moved.feature" });
  const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(report).toMatchObject({
    status: "complete", unresolved: [],
    current: [
      { caller: { title: "Charge Amex using [redacted]", file: "cards/moved.feature", line: 7 } },
      { caller: { title: "Charge Maestro using [redacted]", file: "cards/moved.feature", line: 9 } },
    ],
    removed: [{ caller: { title: "Charge Visa using [redacted]", file: "checkout.feature", line: 7 } }],
  });
  expect(report.current.map(({ path }) => path.at(-1))).toEqual(["definition:steps.ts:1", "definition:steps.ts:1"]);
  expect(report.removed[0]?.path).toEqual(["scenario:checkout.feature:7", "step:checkout.feature:7:4", "definition:steps.ts:1"]);
  expect(after.bound.graph.nodes.find(node => node.caseIdentity?.example === "visa"))
    .toMatchObject({ file: "cards/moved.feature", line: 8 });
  expect(JSON.stringify(report)).not.toContain("private-marker");
});

it.each([
  ["missing example identity", outline([amex, ["Visa", "payment", ""]])],
  ["duplicate identities for other examples", outline([amex, ["Maestro", "payment", "amex"]])],
  ["duplicate owners with other examples", [...outline([amex], "@SW_CASE_other"), ...outline([maestro], "@SW_CASE_other")]],
] as const)("leaves an absent old identity unresolved with %s", (_, lines) => {
  const before = snapshot(outline([visa, amex]));
  const after = snapshot(lines, "b", { file: "moved.feature" });
  const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(report).toMatchObject({ status: "incomplete", removed: [], reasons: ["unresolved-callers"] });
  expect(report.unresolved).toContainEqual(expect.objectContaining({
    caller: expect.objectContaining({ title: "Charge Visa using [redacted]", line: 7 }),
    reason: "identity-not-found", side: "after",
  }));
});

it.each([
  ["duplicate-case-owner", [...outline([visa]), ...outline([amex])]],
  ["duplicate-example-id", outline([visa, ["Maestro", "payment", "visa"]])],
] as const)("does not classify old relationships with %s as removed on either side", (reason, lines) => {
  const clean = snapshot(outline([visa]));
  const duplicate = snapshot(lines, "b");
  for (const [before, after, side] of [[clean, duplicate, "after"], [duplicate, clean, "before"]] as const) {
    const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
    expect(report).toMatchObject({ status: "incomplete", removed: [] });
    expect(report.unresolved[0]).toMatchObject({ reason, side, caller: { title: "Charge Visa using [redacted]" } });
  }
});

it("shows the location without raw labels for a legacy caller whose stable identity was unavailable", () => {
  const clean = snapshot(outline([visa]));
  const legacy = snapshot(outline([visa], ""), "b");
  const graph: MapGraph = { ...legacy.bound.graph, nodes: legacy.bound.graph.nodes.map(node =>
    node.type === "Example" || node.type === "Step" ? { ...node, title: "private-marker" } : node) };
  const before = bindImpactGraph(graph, "checkout", legacy.bound.source.revision);
  const report = reviewCallers(before, clean.bound, {
    before: { ...legacy.reviewed, source: before.source }, after: clean.reviewed,
  });
  expect(report).toMatchObject({
    status: "incomplete", removed: [], unresolved: [
      { caller: { title: "Example", line: 7 }, side: "before", reason: "missing-identity" },
    ],
  });
  expect(JSON.stringify(report)).not.toContain("private-marker");
});

it.each([
  ["missing", "refund", payment],
  ["ambiguous", "payment", [payment, payment].join("\n")],
] as const)("leaves the old caller unresolved when its reviewed replacement has a %s step", (_, action, source) => {
  const before = snapshot(outline([visa, amex]));
  const after = snapshot(outline([["Visa", action, "visa"], maestro]), "b", { source });
  expect(reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed })).toMatchObject({
    status: "incomplete", removed: [{ caller: { title: "Charge Amex using [redacted]" } }],
    reasons: ["unresolved-after-steps", "unresolved-callers"],
    unresolved: [{ caller: { title: "Charge Visa using [redacted]" }, side: "after", reason: "unresolved-path" }],
  });
});

it("counts unresolved before paths without inferring a removed relationship", () => {
  const before = snapshot(outline([visa]), "a", { source: [payment, payment].join("\n") });
  const after = snapshot(outline([amex]), "b");
  expect(reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed })).toMatchObject({
    status: "incomplete", reasons: ["unresolved-before-steps"], removed: [], unresolved: [],
    current: [{ caller: { title: "Charge Amex using [redacted]" } }],
  });
});

it("accepts an explicitly empty after target set for a deleted target", () => {
  const before = snapshot(outline([visa]));
  const after = snapshot(outline([["Visa", "refund", "visa"]]), "b");
  expect(after.reviewed.nodeIds).toHaveLength(0);
  expect(reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed })).toMatchObject({
    status: "complete", current: [], unresolved: [], removed: [{ caller: { title: "Charge Visa using [redacted]" } }],
  });
});

it("allows known local removals when an unrelated row lacks tracking", () => {
  const before = snapshot(outline([visa]));
  const after = snapshot(outline([["Visa", "refund", "visa"], ["Amex", "payment", ""]]), "b");
  expect(reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed })).toMatchObject({
    status: "complete", unresolved: [], removed: [{ caller: { title: "Charge Visa using [redacted]" } }],
  });
});

it.each([
  ["a getter on a shared instance", "const shared = new Checkout();", "() => { const due = shared.total; }"],
  ["a getter after a mapped call", "", "() => { const page = new Checkout(); page.open(); return page.total; }"],
  ["a getter on a fixture", "", "({ checkout }) => checkout.total"],
  ["a destructured getter", "const shared = new Checkout();", "() => { const { total } = shared; }"],
  ["a getter read by a method", "", "() => new Checkout().summary()"],
])("does not report a removal when the call moved into %s", async (_name, setup, handler) => {
  const members = "class Checkout { get total() { return this.charge(); } open() {} summary() { return this.total; }";
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", handler, setup, directCharge, members);
  const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(report.status).toBe("incomplete");
  expect(report.reasons).toContain("unresolved-after-calls");
  expect(report.unresolved).toMatchObject(expect.arrayContaining([
    expect.objectContaining({ caller: expect.objectContaining({ title: "delegated payment" }), reason: "unresolved-path" }),
  ]));
  expect(report.removed.map(({ caller }) => caller.title)).not.toContain("delegated payment");
});

it("keeps a removal when unrelated library setup and plain class fields remain", async () => {
  const before = await callSnapshot("a", directCharge);
  const after = await callSnapshot("b", "() => new Checkout().summary()", "dayjs.extend(utc);", directCharge,
    "class Checkout { due = 1; summary() { return this.due; }");
  const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
  expect(report.removed.map(({ caller }) => caller.title)).toEqual(["delegated payment", "deferred payment"]);
});

type CallSnapshot = Awaited<ReturnType<typeof callSnapshot>>;

async function storedReview(before: CallSnapshot, after: CallSnapshot, olderSides: readonly ("before" | "after")[]) {
  const stored = async (side: "before" | "after", { bound, reviewed }: CallSnapshot) => {
    // Older exports have version 1 and no gap counts.
    const graph: MapGraph = olderSides.includes(side) ? { ...bound.graph, schemaVersion: 1,
      nodes: bound.graph.nodes.map(({ callGaps: _, ...node }) => node) } : bound.graph;
    const directory = await mkdtemp(path.join(tmpdir(), "caller-review-"));
    try {
      await saveSnapshot(directory, serializeGraph(graph), await inspectSnapshot(directory, ""), false);
      const loaded = await inspectSnapshot(directory, "");
      expect(loaded).toMatchObject({ status: "different", graph: { schemaVersion: olderSides.includes(side) ? 1 : 2 } });
      const rebound = bindImpactGraph(loaded.graph!, "checkout", bound.source.revision);
      return { bound: rebound, reviewed: { ...reviewed, source: rebound.source } };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  const old = await stored("before", before);
  const current = await stored("after", after);
  return reviewCallers(old.bound, current.bound, { before: old.reviewed, after: current.reviewed });
}

it("ends complete for stored exports that recorded no call gaps", async () => {
  const report = await storedReview(await callSnapshot("a", directCharge), await callSnapshot("b", "() => {}"), []);
  expect(report).toMatchObject({ status: "complete", reasons: [], unresolved: [],
    removed: [{ caller: { title: "delegated payment" } }, { caller: { title: "deferred payment" } }] });
});

it("does not call a removal proven when the stored before export never counted calls", async () => {
  const report = await storedReview(await callSnapshot("a", directCharge), await callSnapshot("b", "() => {}"), ["before"]);
  expect(report).toMatchObject({ status: "incomplete", reasons: ["unknown-before-calls"] });
});

it("leaves former callers unresolved when the stored after export never counted calls", async () => {
  const after = await callSnapshot("b", "() => test.step('charge', () => new Checkout().charge())");
  expect(await storedReview(await callSnapshot("a", directCharge), after, ["after"])).toMatchObject({
    status: "incomplete", reasons: ["unknown-after-calls", "unresolved-callers"], removed: [],
    unresolved: [
      { caller: { title: "delegated payment" }, side: "after", reason: "unresolved-path" },
      { caller: { title: "deferred payment" }, side: "after", reason: "unresolved-path" },
    ],
  });
});

it("leaves a caller unresolved when its case changes between a scenario and an outline", () => {
  const scenario = ["@SW_CASE_cards", "  Scenario: Charge a card", "    Given a Visa payment using cash"];
  const single = snapshot(scenario);
  const rows = snapshot(outline([visa, amex]), "b");
  for (const [before, after, titles] of [
    [single, rows, ["Charge a card"]],
    [rows, single, ["Charge Visa using [redacted]", "Charge Amex using [redacted]"]],
  ] as const) {
    const report = reviewCallers(before.bound, after.bound, { before: before.reviewed, after: after.reviewed });
    expect(report).toMatchObject({ status: "incomplete", reasons: ["unresolved-callers"], removed: [] });
    expect(report.unresolved.map(({ caller, side, reason }) => [caller.title, side, reason]))
      .toEqual(titles.map(title => [title, "after", "identity-not-found"]));
  }
});

it("rejects invalid requests, unrelated repositories, altered snapshots and unknown targets", () => {
  const before = snapshot(outline([visa]));
  const after = snapshot(outline([amex]), "b");
  const review = { before: before.reviewed, after: after.reviewed };
  const foreign = snapshot(outline([amex]), "b", { repository: "elsewhere" });
  const error = (request: unknown) => expect(() => reviewCallers(before.bound, after.bound, request));
  error({ before: null, after: after.reviewed }).toThrow("before graph");
  error({ ...review, after: { source: before.bound.source, nodeIds: [] } }).toThrow("request source does not match");
  error({ ...review, after: { ...after.reviewed, nodeIds: ["unknown"] } }).toThrow("Unknown reviewed target");
  error({ ...review, before: { ...before.reviewed, nodeIds: ["unknown"] } }).toThrow("Unknown reviewed target");
  for (const nodeIds of [[], [before.reviewed.nodeIds[0], before.reviewed.nodeIds[0]], Array(1001).fill("x"), Array(1)]) {
    error({ ...review, before: { ...before.reviewed, nodeIds } }).toThrow("1000 unique reviewed node IDs");
  }
  for (const request of [null, {}, { ...review, extra: "private" }, { ...review, after: { nodeIds: [] } }]) {
    error(request).toThrow("Expected");
  }
  expect(() => reviewCallers(before.bound, foreign.bound, { ...review, after: foreign.reviewed })).toThrow("same repository ID");
  expect(() => reviewCallers(before.bound, { ...after.bound, graph: before.bound.graph }, review)).toThrow("content does not match");
  expect(() => reviewCallers(before.bound, after.bound.graph, review)).toThrow("require a bound impact graph");
});

function sharedTargetGraph(id: string, callers: number, firstTitleSuffix = ""): MapGraph {
  const graph: MapGraph = { schemaVersion: 1, scope: "full", nodes: [
    { id, type: "Method", title: "Charge", file: "checkout.ts", line: 1 },
    { id: "definition", type: "Step definition", title: "Given a charge", file: "steps.ts", line: 1 },
  ], edges: [{ from: "definition", to: id }] };
  for (let line = 1; line <= callers; line++) {
    const caller = `scenario:${line}`;
    const step = `step:${line}`;
    graph.nodes.push(
      { id: caller, type: "Scenario", title: line === 1 ? "Charge a card" + firstTitleSuffix : "Charge a card",
        file: "checkout.feature", line },
      { id: step, type: "Step", title: "Given a charge", file: "checkout.feature", line },
    );
    graph.edges.push({ from: caller, to: step }, { from: step, to: "definition" });
  }
  return graph;
}

it("caps an amplified report from a shared long target ID", () => {
  const id = "method:" + "m".repeat(4089);
  const after = bindImpactGraph(sharedTargetGraph(id, 4100), "checkout", "b".repeat(40));
  expect(() => reviewCallers(undefined, after, { before: null, after: { source: after.source, nodeIds: [id] } }))
    .toThrow("Caller review exceeds the snapshot size limit");
});

it.each([false, true])("enforces the exact report limit with an unresolved former caller: %s", includeBefore => {
  const before = includeBefore ? snapshot(outline([visa], "")) : undefined;
  const callerCount = 3909;
  const report = (id: string, firstTitleSuffix = "") => {
    const after = bindImpactGraph(sharedTargetGraph(id, callerCount, firstTitleSuffix), "checkout", "b".repeat(40));
    return reviewCallers(before?.bound, after, {
      before: before?.reviewed ?? null, after: { source: after.source, nodeIds: [id] },
    });
  };
  const originalId = "m".repeat(4000);
  const headroom = maxGraphBytes - Buffer.byteLength(graphJson(report(originalId)));
  const target = originalId + "m".repeat(Math.floor(headroom / callerCount));
  const suffix = "x".repeat(headroom % callerCount);
  expect(Buffer.byteLength(graphJson(report(target, suffix)))).toBe(maxGraphBytes);
  expect(() => report(target, suffix + "x")).toThrow("Caller review exceeds the snapshot size limit");
});
