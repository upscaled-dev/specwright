import assert from "node:assert/strict";
import { expect, it } from "vitest";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph } from "./index";

// Enumerate all valid wiring of two independent steps, two definitions, a method and an API.
// Keeping the nodes in reverse order also checks that the input need not be topologically sorted.
function* maps(): Generator<MapGraph> {
  const types: MapNode["type"][] = ["Example", "Scenario", "Step", "Step", "Step definition", "Step definition", "Method", "API request"];
  const nodes = types.map((type, i) => ({ type, id: String(i), file: "checkout.ts", line: i + 1, title: "Checkout" }));
  const options = ["24", "25", "34", "35", "46", "56", "47", "57", "67"];
  for (let mask = 0; mask < 2 ** options.length; mask++) {
    const edges = ["02", "13", ...options.filter((_, i) => mask & (1 << i))]
      .map((pair) => ({ from: pair.charAt(0), to: pair.charAt(1) }));
    const used = new Set(["0", "1", ...edges.map((edge) => edge.to)]);
    if (edges.every((edge) => used.has(edge.from))) {
      yield { schemaVersion: 1, scope: "full", nodes: nodes.filter((node) => used.has(node.id)).reverse(), edges };
    }
  }
}

// Independently enumerate all forward paths, stopping before ambiguous definitions.
function forwardPaths(graph: MapGraph, node: MapNode): string[][] {
  const paths = [[node.id]];
  const next = graph.edges.filter((edge) => edge.from === node.id);
  if (node.type === "Step" && next.length !== 1) {return paths;}
  for (const { to } of next) {
    const child = graph.nodes.find((candidate) => candidate.id === to)!;
    for (const path of forwardPaths(graph, child)) {paths.push([node.id, ...path]);}
  }
  return paths;
}

it("agrees with every shortest forward path for every nonempty change set on the small maps", () => {
  let tested = 0;
  for (const graph of maps()) {
    const bound = bindImpactGraph(graph, "checkout", "a".repeat(40));
    const choices = graph.nodes.slice(-2).map((scenario) => forwardPaths(graph, scenario));
    for (let mask = 1; mask < 2 ** graph.nodes.length; mask++) {
      const changedNodeIds = graph.nodes.filter((_, i) => mask & (1 << i)).map((node) => node.id);
      const report = analyzeImpact(bound, { source: bound.source, changedNodeIds });
      const expected = choices.map((paths) => paths.filter((path) => changedNodeIds.includes(path.at(-1)!)))
        .filter((paths) => paths.length);
      assert.equal(report.mapped, expected.length);
      assert.equal(report.total, expected.length);
      assert.equal(report.results.length, expected.length);
      for (const [i, row] of report.results.entries()) {
        const possible = expected[i]!;
        const path = row.changePath!.map((node) => node.id);
        assert.equal(row.scenario.id, path[0]);
        assert.equal(path.length, Math.min(...possible.map((p) => p.length)));
        assert.ok(possible.some((p) => p.join() === path.join()));
      }
      tested++;
    }
  }
  expect(tested).toBe(58_863);
}, 20000);

// Every title contains exactly the same word, giving each node equal BM25 restart weight.
// Solve by repeated transitions with restart, independent of the engine's single pass.
function stationary(graph: MapGraph) {
  const { nodes, edges } = graph;
  const callers = nodes.map(({ id }) => edges.filter((edge) => edge.to === id)
    .map((edge) => nodes.findIndex((node) => node.id === edge.from))
    .filter((i) => nodes[i]?.type !== "Step" || edges.filter((edge) => edge.from === nodes[i]?.id).length === 1));
  let state = nodes.map(() => 1 / nodes.length);
  for (let iteration = 0; iteration < 250; iteration++) {
    const restart = state.reduce((mass, value, i) => mass + value * (callers[i]!.length ? 0.15 : 1), 0);
    const next = nodes.map(() => restart / nodes.length);
    for (const [i, targets] of callers.entries()) {
      for (const target of targets) {next[target] = next[target]! + state[i]! * 0.85 / targets.length;}
    }
    if (next.every((value, i) => Math.abs(value - state[i]!) < 1e-14)) {return next;}
    state = next;
  }
  throw new Error("Reference PageRank did not converge.");
}

it("agrees with iterative PageRank and the corresponding rank fusion on all 289 maps", () => {
  let tested = 0;
  for (const graph of maps()) {
    const expected = stationary(graph);
    const report = analyzeImpact(graph, { requirements: [{ id: "AC", text: "checkout" }] });
    assert.equal(report.total, 2);
    assert.deepEqual(report.results.map((row) => row.scenario.id).sort(), ["0", "1"]);
    for (const row of report.results) {
      const value = expected[graph.nodes.indexOf(row.scenario)]!;
      const position = 1 + expected.slice(-2).filter((other) => other - value > 1e-12).length;
      const evidence = row.evidence[0]!;
      assert.ok(Math.abs(evidence.pageRank! - value) < 1e-12);
      assert.equal(evidence.graphRank, position);
      assert.equal(evidence.signals[0]!.rank, 1);
      assert.equal(row.score, 1 / 61 + 1 / (60 + position));
    }
    tested++;
  }
  expect(tested).toBe(289);
});
