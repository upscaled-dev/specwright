import { expect, it } from "vitest";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph } from "./index";
import { phraseSearch } from "./phrases";
import { replayImpact } from "./replay";
import { phraseTerms } from "./search-lexicon";

const scenario = (id: string, title: string): MapNode => ({ id, title, type: "Scenario", file: "checkout.feature", line: 1 });

it("retains repetitions, stopwords and the earliest contiguous match within each title", () => {
  const nodes = [scenario("repeated", "Card red and red and red"), scenario("missing", "red red"),
    scenario("interrupted", "red and blue red"), scenario("left", "red and"), scenario("right", "red"),
    scenario("oversized", `red and ${"x".repeat(65)} red`)];
  const search = phraseSearch(nodes)!;
  expect(search("red and red")).toEqual({
    hits: [{ node: nodes[0], terms: ["red", "and", "red"], tokenStart: 1, score: 1 }],
  });
  expect(search(`red and ${"x".repeat(65)} red`)).toEqual({ hits: [], skipped: "token" });
  expect(search("... ").hits).toEqual([]);
  expect(search("red and violet").hits).toEqual([]);
});

it("keeps identifiers, comparison operators and signed decimals distinct", () => {
  const titles = [
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance >= -12.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance > -12.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance >= +12.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance >= 12.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance >= -12.05",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:7 balance >= -12.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-02 id:007 balance >= -12.50",
    "Check @AC_SHOP-142_TIER SHOP-124 AC-2 id:007 balance >= -12.50",
    "Check @AC_SHOP-142_OTHER SHOP-142 AC-2 id:007 balance >= -12.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance >= -.50",
    "Check @AC_SHOP-142_TIER SHOP-142 AC-2 id:007 balance >= -50",
  ];
  const search = phraseSearch(titles.map((title, i) => scenario(String(i), title)))!;
  const query = "@ac_shop-142_tier shop-142 ac-2 ID:007 balance >= -12.50";
  expect(search(query).hits.map(({ node, terms, tokenStart }) => [node.id, terms, tokenStart])).toEqual([
    ["0", ["@ac_shop-142_tier", "shop-142", "ac-2", "id:007", "balance", ">=", "-12.50"], 1],
  ]);
  expect(search("balance >= -.50").hits.map(({ node }) => node.id)).toEqual(["9"]);
});

it("keeps compound identifiers and suffixed units from matching their bare prefixes", () => {
  const titles = ["pay > 5%", "pay > 5 %", "pay > 5", "@SW_CASE_card-limit", "@SW_CASE_card",
    "charge AC1-A", "charge AC1- description", "charge SHOP-142.1", "charge SHOP-142"];
  const search = phraseSearch(titles.map((title, i) => scenario(String(i), title)))!;
  for (const [query, matches] of [
    ["pay > 5", ["2"]], ["pay > 5%", ["0", "1"]], ["@SW_CASE_card", ["4"]],
    ["charge AC1", ["6"]], ["charge SHOP-142", ["8"]],
  ] as const) {expect(search(query).hits.map(({ node }) => node.id)).toEqual(matches);}
});

it("keeps leading currency and its sign with the complete quantity", () => {
  const amounts = ["$5", "-$5", "+$5", "€5", "5", "$-5", "-$.50", "$-.50", "-.50", "+£.50", "£+.50", "€ 5"];
  const search = phraseSearch(amounts.map((amount, i) => scenario(String(i), `Require ${amount} to submit`)))!;
  for (const [i, amount] of amounts.slice(0, -1).entries()) {
    const expected = i === 3 ? ["3", "11"] : [String(i)];
    const hits = search(`${amount} to submit`).hits;
    expect(hits.map(({ node }) => node.id)).toEqual(expected);
    expect(hits[0]).toMatchObject({ terms: [amount, "to", "submit"], tokenStart: 1 });
  }
});

it("keeps spaced currency prefixes with the amount that follows", () => {
  const titles = ["pay 12.50 £ -7", "pay 12.50£ -7", "pay 5 $6", "pay 5$ 6", "pay 5€ 6", "pay 5 €", "pay 5 € 6 €"];
  const search = phraseSearch(titles.map((title, i) => scenario(String(i), title)))!;
  expect(search("12.50 £-7").hits.map(({ node }) => node.id)).toEqual(["0"]);
  expect(search("5 $6").hits.map(({ node }) => node.id)).toEqual(["2"]);
  expect(search("5€ 6").hits.map(({ node }) => node.id)).toEqual(["4"]);
  expect(search("5€").hits.map(({ node }) => node.id)).toEqual(["4", "5", "6"]);
  expect(search("5€ 6€").hits.map(({ node }) => node.id)).toEqual(["6"]);
});

it("consumes a long compound identifier as one occupied position", () => {
  const longId = `X${"-1".repeat(2047)}_`;
  expect(Array.from(phraseTerms(longId))).toEqual([undefined]);
  const graph: MapGraph = { schemaVersion: 1, scope: "full", edges: [], nodes: [
    scenario("receipt", "Review receipt"), ...Array.from({ length: 120 }, (_, i) => scenario(String(i), longId)),
  ] };
  const report = analyzeImpact(graph, { requirements: [{ id: "AC-1", before: null, after: "review receipt" }] });
  expect(report.warnings).toEqual([]);
  expect(report.results).toEqual([expect.objectContaining({ scenario: { ...graph.nodes[0] }, evidence: [
    expect.objectContaining({ signals: expect.arrayContaining([expect.objectContaining({ method: "phrase", tokenStart: 0 })]) }),
  ] })]);
});

it("keeps links and proven paths ahead of phrase suggestions and counts links once per requirement", () => {
  const graph: MapGraph = { schemaVersion: 1, scope: "full", edges: [], nodes: [
    scenario("shuffled", "orange red blue"), scenario("exact", "red blue orange"),
    scenario("linked", "Payout"), { ...scenario("changed", "Schedule"), line: 2 },
  ] };
  const data = bindImpactGraph(graph, "checkout", "a".repeat(40));
  const report = analyzeImpact(data, { source: data.source, changedNodeIds: ["changed"], requirements: [
    { id: "edit", before: "red blue", after: "blue orange", linked: ["linked", "linked"] },
    { id: "add", before: null, after: "orange red blue" }, { id: "remove", before: "red blue orange", after: null },
    { id: "legacy", text: "red blue orange" },
  ] });
  expect(report.results.map(({ scenario, mapped, linked }) => [scenario.id, mapped, linked])).toEqual([
    ["linked", true, ["edit"]], ["changed", true, []], ["exact", false, []], ["shuffled", false, []],
  ]);
  expect(report.requirements.map(({ id, sides, textMatches, linked }) => [id, sides?.map(({ side }) => side), textMatches, linked]))
    .toEqual([["edit", ["before", "after"], 2, 1], ["add", ["after"], 2, 0], ["remove", ["before"], 2, 0], ["legacy", undefined, 2, 0]]);
  expect(report.results[1]?.changePath).toEqual([graph.nodes[3]]);
  expect(report.results[2]?.evidence.filter(({ signals }) => signals.some(({ method }) => method === "phrase"))
    .map(({ id, side }) => [id, side])).toEqual([["edit", "before"], ["edit", "after"], ["remove", "before"]]);
});

it("uses no synonym or typo expansions for phrases and does not need a BM25 hit for a literal match", () => {
  const graph: MapGraph = { schemaVersion: 1, scope: "full", edges: [], nodes: [
    scenario("correction", "when the payment"), scenario("glossary", "when the payout"), scenario("literal", "when the"),
  ] };
  const report = analyzeImpact(graph, { synonyms: [["refund", "payout"]], requirements: [
    { id: "typo", before: null, after: "when the paymnt" }, { id: "glossary", before: "when the refund", after: null },
    { id: "literal", before: null, after: "when the" },
  ] });
  const flags = report.results.map(({ scenario, evidence }) => [scenario.id, evidence.flatMap(({ id, signals }) =>
    signals.map(({ method }) => [id, method]))]);
  expect(flags).toEqual([
    ["correction", [["typo", "trigram"], ["literal", "phrase"]]],
    ["glossary", [["glossary", "synonym"], ["literal", "phrase"]]], ["literal", [["literal", "phrase"]]],
  ]);
});

it("bounds index vocabulary and positions independently of the term index", () => {
  const title = "! ".repeat(1000);
  const graph: MapGraph = { schemaVersion: 1, scope: "full", edges: [], nodes: [
    scenario("normal", "Where to refund"), ...Array.from({ length: 501 }, (_, i) => scenario(String(i), title)),
  ] };
  const data = bindImpactGraph(graph, "checkout", "a".repeat(40));
  const report = analyzeImpact(data, { source: data.source, changedNodeIds: ["0"], requirements: [
    { id: "edit", before: "Where to refund", after: "refund" }, { id: "add", before: null, after: "and" },
  ] });
  expect(report.warnings).toEqual([expect.stringContaining("Phrase index limit reached")]);
  expect(report.results.map(({ scenario, mapped }) => [scenario.id, mapped])).toEqual([["0", true], ["normal", false]]);
  expect(report.results[1]?.evidence.map(({ signals }) => signals.map(({ method }) => method))).toEqual([["bm25"], ["bm25"]]);
  expect(report.requirements[1]).toMatchObject({ textMatches: null, status: "unavailable", sides: [
    { side: "after", textMatches: null, status: "unavailable" },
  ] });
  const constrained = analyzeImpact(data, {
    source: data.source, changedNodeIds: ["0"], requirements: [{ id: "edit", text: "refund" }],
    constraints: { none: ["refund"] },
  });
  expect(constrained.boolean).toEqual({ status: "unavailable" });
  expect(constrained.results.map(({ scenario }) => scenario.id)).toEqual(["0"]);
  expect(constrained.warnings).toEqual([expect.stringContaining("Boolean constraints are unavailable")]);
  const distinct = Array.from({ length: 501 }, (_, i) => scenario(String(i),
    Array.from({ length: 200 }, (_, j) => `word${i * 200 + j}`).join(" ")));
  expect(phraseSearch(distinct)).toBeUndefined();
});

const commonClause = "and ".repeat(99);
function commonPhraseGraph(): MapGraph {
  return { schemaVersion: 1, scope: "full", edges: [], nodes: [
    scenario("rare", `${commonClause}receipt`),
    ...Array.from({ length: 101 }, (_, i) => scenario(String(i), "and ".repeat(1000))),
  ] };
}

it("shares a comparison budget between distinct sides and still finds a phrase with a rare anchor", () => {
  const report = analyzeImpact(commonPhraseGraph(), { pageSize: 1, requirements: [
    { id: "edit", before: commonClause, after: `${commonClause}and` }, { id: "new", before: null, after: `${commonClause}receipt` },
  ] });
  expect(report.warnings).toEqual([expect.stringContaining("Skipped phrase matching for edit (after)")]);
  expect(report.requirements).toEqual([
    { id: "edit", linked: 0, textMatches: 102, status: "unlinked", sides: [
      { side: "before", textMatches: 102, status: "unlinked" }, { side: "after", textMatches: null, status: "unavailable" },
    ] },
    { id: "new", linked: 0, textMatches: 1, status: "unlinked", sides: [{ side: "after", textMatches: 1, status: "unlinked" }] },
  ]);
  expect(report.results[0]).toMatchObject({ scenario: { id: "rare" }, mapped: false, evidence: [
    { id: "edit", side: "before" }, { id: "new", side: "after", signals: expect.arrayContaining([
      expect.objectContaining({ method: "phrase", tokenStart: 0 }),
    ]) },
  ] });
});

it("reuses one ranking for identical clauses and retains every side and score contribution", () => {
  const report = analyzeImpact(commonPhraseGraph(), { pageSize: 1, requirements: [
    { id: "edit", before: commonClause, after: commonClause }, { id: "new", before: null, after: commonClause },
  ] });
  expect(report.warnings).toEqual([]);
  expect(report.requirements.map(({ textMatches, sides }) => [textMatches, sides?.map((side) => side.textMatches)]))
    .toEqual([[102, [102, 102]], [102, [102]]]);
  expect(report.results[0]?.score).toBeCloseTo(3 / 61, 12);
  expect(report.results[0]?.evidence.map(({ id, side, signals }) => [id, side, signals.map(({ method }) => method)]))
    .toEqual([["edit", "before", ["phrase"]], ["edit", "after", ["phrase"]], ["new", "after", ["phrase"]]]);
});

it("keeps the Boolean and baseline phrase budgets independent and reuses repeated operands", () => {
  const graph = commonPhraseGraph();
  const request = { pageSize: 1, requirements: [{ id: "edit", before: commonClause, after: "receipt" }] };
  const report = analyzeImpact(graph, {
    ...request, constraints: { all: [commonClause, commonClause], any: ["not present", commonClause, "receipt"] },
  });
  expect(report.warnings).toEqual([]);
  expect(report.boolean).toEqual({ status: "available", excluded: 0 });
  expect(report.results[0]?.evidence).toEqual(analyzeImpact(graph, request).results[0]?.evidence);
  expect(report.results[0]?.constraintEvidence?.map(({ group, operand }) => [group, operand])).toEqual([
    ["all", 0], ["all", 1], ["any", 1],
  ]);
});

it("withholds suggestions when any constraint exceeds its comparison budget", () => {
  const graph = bindImpactGraph(commonPhraseGraph(), "checkout", "a".repeat(40));
  const request = {
    source: graph.source, requirements: [{ id: "edit", text: "receipt", linked: ["0"] }],
    constraints: { all: [commonClause], none: [`${commonClause}and`] },
  };
  const analysis = analyzeImpact(graph, request);
  expect(analysis).toMatchObject({
    boolean: { status: "unavailable" }, total: 1, mapped: 1,
    warnings: [expect.stringContaining("Boolean constraints are unavailable")],
    results: [{ scenario: { id: "0" }, mapped: true }],
  });
  const form = replayImpact(graph, request);
  const report = replayImpact(graph, request, { ...form, relevant: ["rare", "0"] });
  expect(report).toMatchObject({
    mapped: { found: 1 }, shortlist: { total: 1, missedIds: ["rare"] },
    comparison: { combined: { found: 1, results: [{ id: "rare" }] } },
  });
  expect(report.comparison?.boolean).toEqual({ status: "unavailable" });
});

it("warns when an overlong token prevents a phrase comparison", () => {
  const graph: MapGraph = { schemaVersion: 1, scope: "full", edges: [], nodes: [scenario("title", "Await refund")] };
  const long = "x".repeat(65);
  const report = analyzeImpact(graph, { requirements: [
    { id: "edit", before: "unknown", after: long }, { id: "remove", before: long, after: null },
  ] });
  expect(report.warnings).toEqual([expect.stringContaining("Skipped phrase matching for edit (after)"),
    expect.stringContaining("Skipped phrase matching for remove (before)")]);
  expect(report.requirements[0]).toMatchObject({ textMatches: null, status: "unavailable", sides: [
    { side: "before", textMatches: 0, status: "no-match" }, { side: "after", textMatches: null, status: "unavailable" },
  ] });
});
