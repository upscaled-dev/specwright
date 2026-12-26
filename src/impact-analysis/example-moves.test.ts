import * as path from "node:path";
import { expect, it } from "vitest";
import { buildFrameworkGraph } from "../framework-map/graph";
import { serializeGraph } from "../framework-map/storage";
import { FeatureParser } from "../parsers/feature-parser";
import type { MapGraph } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph, reviewExampleMoves } from "./index";

const root = path.resolve("framework-map-test");
const repository = "checkout";
const tag = "@SW_CASE_pay-card";
const header = "      | card | sw_example_id |";
const outline = (name: string, directTag = tag) => [
  directTag, `  Scenario Outline: ${name} <card>`, "    Given a <card> payment",
];
const table = (card: string, id: string) => ["    Examples:", header, `      | ${card} | ${id} |`];
const feature = (...content: string[]) => ["Feature: Checkout", ...content];
const visa = feature(...outline("Authorise"), ...table("Visa", "visa"));

function fullGraph(...files: readonly (readonly string[])[]): MapGraph {
  const parser = FeatureParser.create();
  const scenarios = files.flatMap((lines, index) => {
    const parsed = parser.parseFeatureContent(lines.join("\n"), {
      captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true,
    })!;
    return parsed.scenarios.map(scenario => ({ ...scenario, filePath: path.join(root, `card-${index}.feature`) }));
  });
  return JSON.parse(serializeGraph(buildFrameworkGraph(root, scenarios, []))) as MapGraph;
}

const bind = (graph: MapGraph, revision = "a", repositoryId = repository) =>
  bindImpactGraph(graph, repositoryId, revision.repeat(40));

it.each([
  ["another outline in the same file with disjoint rows",
    [feature(...outline("Authorise"), ...table("Visa", "visa"), ...outline("Refund"), ...table("Amex", "amex"))]],
  ["another outline in a separate file with disjoint rows",
    [visa, feature(...outline("Refund"), ...table("Amex", "amex"))]],
  ["a tagged outline that lacks a populated row",
    [visa, feature(...outline("Refund"), "    Examples:", header)]],
  ["a tagged outline whose row lacks an ID",
    [visa, feature(...outline("Refund"), ...table("Amex", ""))]],
  ["a regular scenario",
    [visa, feature(tag, "  Scenario: Refund", "    Given a card payment")]],
] as const)("reports a duplicate owner in either deserialized snapshot with %s", (_, files) => {
  const [clean, conflict] = [fullGraph(visa), fullGraph(...files)];
  const oldVisa = clean.nodes[0]!;
  for (const [before, after, side] of [[clean, conflict, "after"], [conflict, clean, "before"]] as const) {
    const original = bind(before);
    const report = reviewExampleMoves(original, bind(after, "b"), { source: original.source, nodeIds: [oldVisa.id] });
    expect(report.results).toEqual([{
      status: "unresolved", side, reason: "duplicate-case-owner",
      before: { id: oldVisa.id, title: "Authorise Visa", file: oldVisa.file, line: oldVisa.line },
    }]);
  }
});

it.each([
  ["in one table", [...visa, "      | Amex | visa |"]],
  ["across tables", [...visa, ...table("Amex", "visa")]],
  ["across Examples and Scenarios tables", [
    ...visa, "    Scenarios: Backup cards", "      | sw_example_id | card |", "      | visa | Maestro |",
  ]],
] as const)("leaves a duplicate example ID %s unresolved on either side", (_, lines) => {
  const [clean, conflict] = [fullGraph(visa), fullGraph(lines)];
  expect(conflict.nodes.filter(({ type }) => type === "Example")).toHaveLength(2);
  for (const [before, after, side] of [[clean, conflict, "after"], [conflict, clean, "before"]] as const) {
    const original = bind(before);
    const reviewed = reviewExampleMoves(original, bind(after, "b"), { source: original.source, nodeIds: [clean.nodes[0]!.id] });
    expect(reviewed.results[0]).toMatchObject({ status: "unresolved", side, reason: "duplicate-example-id" });
    expect(reviewed.results[0]).not.toHaveProperty("after");
  }
});

it.each(["Scenario Outline:", "Scenario:"] as const)("keeps a Scenarios table tag from leaking past a %s", (keyword) => {
  const before = bind(fullGraph(visa));
  const after = bind(fullGraph(feature(
    `  ${keyword} Other <card>`, "    Given a different <card> payment",
    tag, "    Scenarios: Backup cards", header, "      | Amex | amex |",
    ...outline("Authorise", ""), ...table("Visa", "visa"),
  )), "b");
  const moved = after.graph.nodes.find(({ title }) => title === "Authorise Visa");
  expect(moved).toMatchObject({ type: "Example", line: 13 });
  expect(moved?.caseIdentity).toBeUndefined();
  expect(after.graph.nodes.find(({ title }) => title === "Other Amex")?.caseIdentity).toBeUndefined();
  expect(reviewExampleMoves(before, after, {
    source: before.source, nodeIds: [before.graph.nodes[0]!.id],
  }).results[0]).toMatchObject({ status: "unresolved", side: "after", reason: "identity-not-found" });
});

it.each([
  ["a feature tag", [tag, ...feature(...outline("Authorise", ""), ...table("Visa", "visa"))]],
  ["a rule tag", feature(tag, "  Rule: Cards", ...outline("Authorise", ""), ...table("Visa", "visa"))],
  ["an Examples tag", feature(...outline("Authorise", ""), tag, ...table("Visa", "visa"))],
  ["multiple case tags", feature(...outline("Authorise", tag + " @SW_CASE_other"), ...table("Visa", "visa"))],
  ["an invalid case tag", feature(...outline("Authorise", "@SW_CASE_pay-card-"), ...table("Visa", "visa"))],
  ["an absent example column", feature(...outline("Authorise"), "    Examples:", "      | card |", "      | Visa |")],
  ["duplicate example columns", feature(...outline("Authorise"), "    Examples:",
    "      | card | sw_example_id | sw_example_id |", "      | Visa | visa | visa |")],
  ["a missing example ID", feature(...outline("Authorise"), ...table("Visa", ""))],
  ["an invalid example ID", feature(...outline("Authorise"), ...table("Visa", "Visa"))],
] as const)("does not infer an identity from %s", (_, lines) => {
  const graph = fullGraph(lines);
  const before = bind(graph);
  const report = reviewExampleMoves(before, bind(fullGraph(visa), "b"), { source: before.source, nodeIds: [graph.nodes[0]!.id] });
  expect(report.results[0]).toMatchObject({ status: "unresolved", side: "before", reason: "missing-identity" });
  expect(report.results[0]).not.toHaveProperty("after");
  expect(graph.nodes[0]?.caseIdentity?.example).toBeUndefined();
});

it("reviews only requested examples and leaves legacy and unmatched links unresolved", () => {
  const graph = fullGraph(feature(...outline("Authorise"), ...table("Visa", "visa"), ...table("Amex", "amex")));
  const [oldVisa, oldAmex] = graph.nodes.filter(({ type }) => type === "Example");
  const step = graph.nodes.find(({ type }) => type === "Step")!;
  const before = bind(graph);
  const afterGraph = fullGraph(feature(...outline("Authorise"), ...table("Visa", "new-visa"), ...table("Amex", "amex")));
  const report = reviewExampleMoves(before, bind(afterGraph, "b"), {
    source: before.source, nodeIds: [oldAmex!.id, step.id, "unknown-id", oldVisa!.id],
  });
  expect(report.results).toMatchObject([
    { status: "resolved", before: { title: "Authorise Amex" }, after: { title: "Authorise Amex" } },
    { status: "unresolved", before: { id: step.id }, side: "before", reason: "not-example" },
    { status: "unresolved", before: { id: "unknown-id" }, side: "before", reason: "unknown-node" },
    { status: "unresolved", before: { id: oldVisa!.id }, side: "after", reason: "identity-not-found" },
  ]);
  expect(report.results.slice(1).every((row) => !("after" in row))).toBe(true);

  const legacyGraph = fullGraph(feature(...outline("Authorise", ""), ...table("Visa", "visa"), ...table("Amex", "amex")));
  const legacy = {
    ...legacyGraph,
    nodes: legacyGraph.nodes.map(node => node.id === oldVisa!.id
      ? { ...node, title: "1: Authorise - card: Visa, pin: private-marker" } : node),
  };
  const boundLegacy = bind(legacy);
  const requirements = [{ id: "PAY-1", text: "Visa" }];
  expect(analyzeImpact(legacy, { requirements }).total).toBe(1);
  expect(analyzeImpact(boundLegacy, {
    source: boundLegacy.source, requirements: [{ ...requirements[0]!, linked: [oldVisa!.id] }],
  }).mapped).toBe(1);
  const legacyReview = reviewExampleMoves(boundLegacy, bind(graph, "b"), {
    source: boundLegacy.source, nodeIds: [oldVisa!.id],
  });
  expect(legacyReview.results[0]).toMatchObject({
    status: "unresolved", side: "before", reason: "missing-identity", before: { title: "Example", line: oldVisa!.line },
  });
  expect(JSON.stringify(legacyReview)).not.toContain("private-marker");
  expect(reviewExampleMoves(before, bind(legacy, "b"), {
    source: before.source, nodeIds: [oldVisa!.id],
  }).results[0]).toMatchObject({ status: "unresolved", side: "after", reason: "identity-not-found" });
});

it("rejects invalid snapshot identity fields before binding or reviewing", () => {
  const graph = fullGraph(visa);
  const before = bind(graph);
  const after = bind(graph, "b");
  const example = graph.nodes[0]!;
  const request = { source: before.source, nodeIds: [example.id] };
  for (const caseIdentity of [
    null, {}, "pay-card.visa", { id: "pay.card", outlineLine: 3, example: "visa" },
    { id: "pay-card", outlineLine: 3, example: "visa\n" }, { id: "pay-card", outlineLine: 0, example: "visa" },
    { id: "pay-card", outlineLine: example.line, example: "visa" }, { id: "pay-card", example: "visa" },
    { ...example.caseIdentity, unrelatedValue: "private" },
  ]) {
    const invalid = { ...graph, nodes: [{ ...example, caseIdentity }, ...graph.nodes.slice(1)] } as MapGraph;
    expect(() => bind(invalid, "b")).toThrow("Invalid framework map.");
    expect(() => reviewExampleMoves(before, { ...after, graph: invalid }, request)).toThrow("Invalid framework map.");
  }
  const wrongType = { ...graph, nodes: [{ ...example, type: "Scenario" as const }, ...graph.nodes.slice(1)] };
  expect(() => bind(wrongType, "b")).toThrow("Invalid framework map.");
});

it("rejects mixed repositories, invalid requests, unbound maps and altered bound content", () => {
  const graph = fullGraph(visa);
  const before = bind(graph);
  const after = bind(graph, "b");
  const id = graph.nodes[0]!.id;
  const request = { source: before.source, nodeIds: [id] };
  expect(() => reviewExampleMoves(before, bind(graph, "b", "other"), request)).toThrow("same repository ID");
  expect(() => reviewExampleMoves(graph, after, request)).toThrow("require a bound impact graph");
  expect(() => reviewExampleMoves(before, graph, request)).toThrow("requires two bound impact graphs");
  expect(() => reviewExampleMoves(before, after, { ...request, source: after.source })).toThrow("request source does not match");
  const changed = { ...graph, nodes: [{ ...graph.nodes[0]!, title: "Another card" }, ...graph.nodes.slice(1)] };
  expect(() => reviewExampleMoves(before, { ...after, graph: changed }, request)).toThrow("content does not match");
  expect(() => reviewExampleMoves({ ...before, graph: changed }, after, request)).toThrow("content does not match");
  expect(() => reviewExampleMoves(before, after, { nodeIds: [id] })).toThrow("source and nodeIds");
  expect(() => reviewExampleMoves(before, after, { ...request, changedNodeIds: [id] })).toThrow("source and nodeIds");
  for (const nodeIds of [[], [undefined], Array(1), [id, id], ["x".repeat(4097)], Array.from({ length: 1001 }, (_, i) => `${i}`)]) {
    expect(() => reviewExampleMoves(before, after, { ...request, nodeIds })).toThrow("1 to 1000 unique reviewed node IDs");
  }
});
