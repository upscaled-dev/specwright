import * as path from "node:path";
import { expect, it } from "vitest";
import { buildFrameworkGraph } from "../framework-map/graph";
import { graphJson, maxGraphBytes } from "../framework-map/storage";
import { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import type { MapGraph } from "../webview/framework-map-protocol";
import { bindImpactGraph, reviewCallers } from "./index";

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
