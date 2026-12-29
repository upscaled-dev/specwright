import { expect, it } from "vitest";
import { textIndexLimits } from "../framework-map/search";
import type { MapGraph } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph, rankImpact } from "./index";

const graph = (titles: string[]): MapGraph => ({
  schemaVersion: 1, scope: "full", edges: [],
  nodes: titles.map((title, i) => ({ id: `row${i}`, type: "Scenario", title, file: "refunds.feature", line: i + 1 })),
});
const request = { requirements: [{ id: "AC1", text: "refund" }] };

it("normalizes fused scores among optional candidates and measures partial adjacent-word overlap", () => {
  const map = bindImpactGraph(graph([
    "Refund", "Refund order to card", "Refund order to bank", "Refund via a paper voucher",
  ]), "refunds", "a".repeat(40));
  const input = { source: map.source, requirements: [{ ...request.requirements[0]!, linked: ["row0"] }] };
  const ranking = rankImpact(map, input);
  const report = analyzeImpact(map, input);
  const [mapped, card, bank, voucher] = report.results;
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(["row0", "row1", "row2", "row3"]);
  expect(mapped!.score).toBeGreaterThan(card!.score);
  expect(voucher!.score).toBeLessThan(bank!.score);
  const expected = {
    status: "available", lambda: 0.75, limit: 10, total: 3, omitted: 0, baseline: ["row1", "row2", "row3"],
    mmr: [
      { id: "row1", baselineRank: 1, relevance: 1, maxSimilarity: 0 },
      { id: "row3", baselineRank: 3, relevance: voucher!.score / card!.score, maxSimilarity: 0 },
      // Refund/order and order/to match. The cards and bank endings give a four-pair union.
      { id: "row2", baselineRank: 2, relevance: bank!.score / card!.score, maxSimilarity: 0.5 },
    ],
  };
  expect(ranking.compareSuggestions()).toEqual(expected);
  expect(analyzeImpact(map, input, undefined, "compare-suggestions")).toEqual({ ...report, suggestionComparison: expected });
});

it("normalizes one-token titles and reports omissions when a tie crosses the cutoff", () => {
  const titles = [...Array.from({ length: 11 }, (_, i) => i % 2 ? "(ＲＥＦＵＮＤ)." : "Refund"), "Reimbursement"];
  const input = { pageSize: 1, requirements: [...request.requirements, { id: "AC2", text: "reimbursement" }] };
  const { suggestionComparison } = analyzeImpact(graph(titles), input, undefined, "compare-suggestions");
  const baseline = Array.from({ length: 10 }, (_, i) => `row${i}`);
  expect(suggestionComparison).toMatchObject({
    status: "available", total: 12, omitted: 2, baseline,
    mmr: [
      { id: "row0", baselineRank: 1, maxSimilarity: 0 },
      { id: "row11", baselineRank: 12, maxSimilarity: 0 },
      ...baseline.slice(1, 9).map((id, i) => ({ id, baselineRank: i + 2, maxSimilarity: 1 })),
    ],
  });
});

it("keeps the earlier candidate when unequal relevance and similarity tie at the cutoff", () => {
  const map = graph([
    "refund card payment cash bank transfer receipt sale charge order cancel invoice",
    "payment zxaa receipt cash zxac bank card zxae sale refund zxag transfer",
    "cash zxba card bank zxbc transfer sale zxbe payment receipt zxbg refund",
    "card zxca payment sale zxcc transfer refund zxce receipt bank zxcg cash",
    "sale zxda bank payment zxdc card receipt zxde transfer cash zxdg refund",
    "refund zxea sale card zxec bank receipt zxee transfer payment zxeg cash",
    "card zxfa cash transfer zxfc sale payment zxfe refund receipt zxfg bank",
    "refund zxga payment bank zxgc transfer card zxge cash receipt zxgg sale",
    "transfer zxha receipt card zxhc payment refund zxhe bank sale zxhg cash",
    "refund card payment cash bank transfer receipt voucher shop sale process item",
    "receipt transfer bank cash payment card refund item pay batch wallet order",
  ]);
  const requirements = "refund card payment cash bank transfer receipt sale".split(" ").map((text, i) => ({ id: `AC${i + 1}`, text }));
  const report = analyzeImpact(map, { requirements }, undefined, "compare-suggestions");
  const ids = map.nodes.map(({ id }) => id);
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(ids);
  expect(report.results[9]!.score).toBe(report.results[0]!.score);
  expect(report.results[10]!.score / report.results[0]!.score).toBeCloseTo(7 / 8, 15);
  const comparison = report.suggestionComparison;
  expect(comparison).toMatchObject({ status: "available", total: 11, omitted: 1, baseline: ids.slice(0, 10) });
  if (comparison?.status !== "available") {throw new Error("Expected the suggestion comparison.");}
  expect(comparison.mmr.map(({ id }) => id)).toEqual(ids.slice(0, 10));
  // The tenth row has six shared pairs out of sixteen. The eleventh row has no shared pairs.
  // Both give 21/32 after the relevance and similarity weights are applied.
  expect(comparison.mmr[9]).toEqual({ id: "row9", baselineRank: 10, relevance: 1, maxSimilarity: 3 / 8 });
});

it.each(["()", "!", "Refund …", "Refund [redacted]", "Refund " + "x".repeat(65)])(
  "withholds the comparison for unusable wording %s on an eligible case outside the page",
  (title) => {
    const map = graph(["Refund order", title]);
    map.nodes.push({ id: "step", type: "Step", file: "refunds.feature", title: "When I refund the order", line: 3 });
    map.edges.push({ from: "row1", to: "step" });
    const bound = bindImpactGraph(map, "refunds", "a".repeat(40));
    const input = { source: bound.source, pageSize: 1, requirements: [{ ...request.requirements[0]!, linked: ["row0"] }] };
    const report = analyzeImpact(bound, input);
    expect(report).toMatchObject({ total: 2, results: [{ scenario: { id: "row0" } }] });
    expect(analyzeImpact(bound, input, undefined, "compare-suggestions")).toEqual({
      ...report,
      suggestionComparison: { status: "unavailable", reason: "wording" },
      warnings: [...report.warnings, "Suggestion comparison is unavailable because an eligible title has incomplete or unusable wording."],
    });
  },
);

it("keeps the available baseline when the trial reaches the token limit and withholds it when Boolean filtering cannot run", () => {
  const map = graph(Array.from({ length: 4_000 }, () => "refund ".repeat(126)));
  const constraints = { all: ["refund"] };
  for (const [constrained, reason, warning] of [
    [{}, "budget", "Suggestion comparison limit reached. Narrow the map or request and retry."],
    [{ constraints }, "retrieval", "Suggestion comparison is unavailable because text suggestions were withheld."],
  ] as const) {
    const input = { ...request, pageSize: 1, ...constrained };
    const report = analyzeImpact(map, input);
    expect(analyzeImpact(map, input, undefined, "compare-suggestions")).toEqual({
      ...report, suggestionComparison: { status: "unavailable", reason }, warnings: [...report.warnings, warning],
    });
    expect(report.total).toBe(reason === "budget" ? map.nodes.length : 0);
  }
});

it("never returns partial rankings or field evidence when a comparison runs out of work", () => {
  const ranking = rankImpact(graph(["Refund card", "Refund bank"]), {
    requirements: [{ id: "AC1", before: "Refund card", after: "Refund bank" }],
  });
  const compare = () => [ranking.compareSuggestions(), ranking.comparison(2).bm25f] as const;
  const complete = compare();
  expect(complete[0]).toMatchObject({ status: "available", total: 2 });
  expect(complete[1]).toMatchObject({ status: "available", results: [expect.anything(), expect.anything()] });
  const original = textIndexLimits.work;
  try {
    // Try every interruption point on this small input, including the last evidence lookup.
    for (let work = 0; work <= 100; work++) {
      Object.assign(textIndexLimits, { work });
      const current = compare();
      for (const [i, result] of current.entries()) {
        if (result?.status === "available") {expect(result).toEqual(complete[i]);}
        else {
          expect(result).toMatchObject({ status: "unavailable" });
          expect(result).not.toHaveProperty("results");
          expect(result).not.toHaveProperty("mmr");
        }
      }
    }
    expect(compare()).toEqual(complete);
  } finally {
    Object.assign(textIndexLimits, { work: original });
  }
});
