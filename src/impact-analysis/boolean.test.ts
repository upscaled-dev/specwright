import { expect, it } from "vitest";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph } from "./index";
import { replayImpact } from "./replay";

const node = (id: string, title: string, type: MapNode["type"] = "Scenario"): MapNode =>
  ({ id, title, type, file: "refund.feature", line: 1 });
const graphWith = (nodes: MapNode[], pairs: string[][] = []): MapGraph => ({
  schemaVersion: 1, scope: "full", nodes, edges: pairs.map(([from, to]) => ({ from: from!, to: to! })),
});

it("matches whole phrases in vetted titles, without adding text candidates", () => {
  const exact = "ID:007 >= -5ms";
  const graph = graphWith([
    node("pass", "Refund eligible"), node("amount", exact, "Step"), node("proof", "Then proof accepted", "Step"),
    node("split", "Refund ID:007 >="), node("fragment", "-5ms", "Step"),
    node("other-id", "Refund id:7 >= -5ms proof accepted"),
    node("other-operator", "Refund id:007 > -5ms proof accepted"),
    node("other-sign", "Refund id:007 >= +5ms proof accepted"),
    node("other-unit", "Refund id:007 >= -5s proof accepted"),
    node("blocked", `Refund ${exact} proof accepted audit pending`),
    node("glossary", `Refund ${exact} proof approved`), node("typo", `Refund ${exact} proof acceptd`),
    node("ambiguous", `Refund ${exact}`), node("ambiguous-but-eligible", `Refund ${exact} proof accepted`),
    node("approve", "When I approve", "Step"), node("accept", "proof accepted", "Step definition"),
    node("audit", "audit pending", "Step definition"), node("unranked", `Balance ${exact} proof accepted`),
  ], [
    ["pass", "amount"], ["pass", "proof"], ["split", "fragment"], ["split", "proof"],
    ["ambiguous", "approve"], ["ambiguous-but-eligible", "approve"], ["approve", "accept"], ["approve", "audit"],
  ]);
  const request = { requirements: [{ id: "AC1", text: "refund" }], synonyms: [["accepted", "approved"]] };
  const report = analyzeImpact(graph, {
    ...request, constraints: { all: [exact.toLowerCase(), "proof accepted"], none: ["audit pending"] },
  });
  const baseline = analyzeImpact(graph, request);
  expect(baseline.total).toBe(11);
  expect(report).toMatchObject({ boolean: { status: "available", excluded: 9 }, unresolved: { ambiguous: 1 } });
  const passed = ["pass", "ambiguous-but-eligible"];
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(passed);
  expect(report.results.map(({ scenario, score }) => [scenario.id, score])).toEqual(
    baseline.results.filter(({ scenario }) => passed.includes(scenario.id))
      .map(({ scenario, score }) => [scenario.id, score]));
  expect(report.results[0]?.constraintEvidence).toEqual([
    { group: "all", operand: 0, file: "refund.feature", line: 1, tokenStart: 0 },
    { group: "all", operand: 1, file: "refund.feature", line: 1, tokenStart: 1 },
  ]);
});

it("uses canonical comparison symbols and token lengths in required and excluded phrases", () => {
  const word = `${"x".repeat(63)}é`;
  const decomposed = word.normalize("NFD");
  const graph = graphWith([
    node("equal", "Refund age = 21"), node("different", "Refund age ≠ 21"),
    node("blocked", `Refund age =\u0338 21 ${decomposed}`),
  ]);
  const report = analyzeImpact(graph, {
    requirements: [{ id: "AC1", text: "refund" }], constraints: { all: ["age =\u0338 21"], none: [word] },
  });
  expect(report.boolean).toMatchObject({ status: "available", excluded: 2 });
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(["different"]);
  expect(report.results[0]?.constraintEvidence).toEqual([
    { group: "all", operand: 0, file: "refund.feature", line: 1, tokenStart: 1 },
  ]);
});

it("keeps proven paths even when all suggestions are excluded", () => {
  const graph = bindImpactGraph(graphWith([
    node("mapped", "Refund original"), node("optional", "Refund other"),
    node("step", "When I undo payment", "Step"), node("definition", "When I undo payment", "Step definition"),
  ], [["mapped", "step"], ["step", "definition"]]), "refund", "a".repeat(40));
  const request = {
    source: graph.source, requirements: [{ id: "AC1", text: "refund" }], changedNodeIds: ["definition"],
    constraints: { none: ["refund"] },
  };
  const report = analyzeImpact(graph, request);
  expect(report).toMatchObject({ boolean: { status: "available", excluded: 1 }, total: 1, mapped: 1 });
  expect(report.results[0]?.changePath?.map(({ id }) => id)).toEqual(["mapped", "step", "definition"]);
  expect(report.results[0]?.constraintEvidence).toBeUndefined();
  const form = replayImpact(graph, request);
  expect(replayImpact(graph, request, { ...form, relevant: ["mapped"] })).toMatchObject({
    mapped: { found: 1 }, shortlist: { total: 1, found: 1 },
    comparison: { boolean: { status: "available", total: 0, recall: 0, results: [], additional: { results: [] } } },
  });
  expect(analyzeImpact(graph, { ...request, constraints: { none: ["missing phrase"] } }).results[1])
    .toMatchObject({ scenario: { id: "optional" }, constraintEvidence: [] });
});
