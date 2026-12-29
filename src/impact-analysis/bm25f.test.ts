import { expect, it } from "vitest";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { bm25fLimitWarning, fieldSearch } from "./bm25f";
import { bindImpactGraph } from "./index";
import { phraseSearch } from "./phrases";
import { impactGraph } from "./rank";
import { benchmarkImpact, replayImpact } from "./replay";
import { fieldTerms } from "./search-lexicon";

function node(id: string, type: MapNode["type"], title: string, line = 1, file = "checkout.feature"): MapNode {
  return { id, type, title, file, line };
}

function graph(nodes: MapNode[], links: [string, string][] = []): MapGraph {
  return { schemaVersion: 1, scope: "full", nodes, edges: links.map(([from, to]) => ({ from, to })) };
}

it("combines normalized field frequencies before saturating once per term and counts scenario document frequency", () => {
  const a = node("a", "Scenario", "refund refund short");
  const b = node("b", "Example", "refund");
  const c = node("c", "Scenario", "review");
  const data = graph([
    a, b, c, node("step", "Step", "receipt refund"), node("other", "Step", "receipt"),
    node("b-step", "Step", "receipt"), node("definition", "Step definition", "refund receipt"),
    node("handler", "Handler", "refund"), node("method", "Method", "review receipt"),
    node("request", "API request", "POST /refund"),
  ], [
    ["a", "step"], ["a", "other"], ["b", "b-step"], ["step", "definition"], ["other", "definition"],
    ["definition", "handler"], ["definition", "method"], ["handler", "method"],
    ["handler", "request"], ["method", "request"],
  ]);
  const search = fieldSearch(impactGraph(data))!;
  const scores = search.search("refund receipt refund")!.scores;

  const weight = (weightedCount: number, length: number, total: number) =>
    weightedCount / (0.25 + 0.75 * 3 * length / total);
  const termScore = (frequency: number) => Math.log(1.6) * 2.2 * frequency / (1.2 + frequency);
  const aRefund = weight(8, 3, 5) + weight(3, 3, 4) + weight(2.5, 2, 2) + weight(2.5, 1, 1) + weight(3, 2, 2);
  const aReceipt = weight(6, 3, 4) + weight(2.5, 2, 2) + weight(2.5, 2, 2);
  expect(scores.get(a)).toBeCloseTo(termScore(aRefund) + termScore(aReceipt), 13);
  expect(scores.get(b)).toBeCloseTo(termScore(weight(4, 1, 5)) + termScore(weight(3, 1, 4)), 13);
  expect(scores.has(c)).toBe(false);
});

it("excludes ambiguous definitions and their descendants unless a case has another verified path", () => {
  const ambiguous = node("a", "Scenario", "First");
  const verified = node("b", "Scenario", "Second");
  const data = graph([
    ambiguous, verified, node("ambiguous", "Step", "review"), node("verified", "Step", "review"),
    node("d1", "Step definition", "review"), node("d2", "Step definition", "quarantine"),
    node("method", "Method", "authorize"),
  ], [
    ["a", "ambiguous"], ["b", "verified"], ["ambiguous", "d1"], ["ambiguous", "d2"], ["verified", "d1"],
    ["d1", "method"], ["d2", "method"],
  ]);
  const search = fieldSearch(impactGraph(data))!;
  expect([...search.search("review")!.scores.keys()]).toEqual([ambiguous, verified]);
  expect([...search.search("authorize")!.scores.keys()]).toEqual([verified]);
  expect(search.search("quarantine")!.scores.size).toBe(0);
});

it("omits exact review identifiers and retains complete operators and signed quantities", () => {
  expect([...fieldTerms("PAY-12.4 @AC_PAY-12_SCOPE id:007 AC 23 @SW_CASE_card "
    + "Checkout.authorizeVouchers >= -12.50 <= +12.50 != 12.50 £ -7 > -5 %")]).toEqual([
    "checkout", "authorize", "vouchers", ">=", "-12.50", "<=", "+12.50", "!=", "12.50", "£-7", ">", "-5%",
  ]);
  expect([...fieldTerms("5 $6")]).toEqual(["5", "$6"]);
  expect([...fieldTerms("5€ 6")]).toEqual(["5€", "6"]);
  expect([...fieldTerms("5 €")]).toEqual(["5€"]);
  expect([...fieldTerms("5 € 6 €")]).toEqual(["5€", "6€"]);
  expect([...fieldTerms("$5 $")]).toEqual(["$5"]);
  const titles = ["-12.50", "+12.50", "12.50", ">=", ">", "=", "PAY-12.4", "pay 12 4", "AC 23", "id:007"];
  const search = fieldSearch(impactGraph(graph(titles.map(title => node(title, "Scenario", title)))))!;
  for (const title of titles.slice(0, 6)) {
    expect([...search.search(title)!.scores.keys()].map(({ id }) => id)).toEqual([title]);
  }
  for (const title of ["PAY-12.4", "ac", "23", "007", "id"]) {
    expect(search.search(title)!.scores.size).toBe(0);
  }
});

it("uses the same normalized groups for field evidence and length", () => {
  const code = node("code", "Scenario", "Code");
  const tooLong = node("long", "Scenario", `${"x".repeat(59)}ﬁCode`);
  const fits = node("fits", "Scenario", `${"x".repeat(58)}ﬁCode`);
  const equality = node("equal", "Scenario", "Balance = 5");
  const inequality = node("different", "Scenario", "Balance ≠ 5");
  const decomposed = node("decomposed", "Scenario", "Balance =\u0338 5");
  const search = fieldSearch(impactGraph(graph([code, tooLong, fits, equality, inequality, decomposed])))!;
  const scores = search.search("code")!.scores;
  expect([...scores.keys()]).toEqual([code, fits]);
  expect(scores.get(fits)).toBe(scores.get(code));
  expect([...search.search("≠")!.scores.keys()]).toEqual([inequality, decomposed]);
  expect([...search.search("=\u0338")!.scores.keys()]).toEqual([inequality, decomposed]);
  expect([...search.search("=")!.scores.keys()]).toEqual([equality]);
});

it("omits a whole field token that crosses the length limit during case folding", () => {
  const token = `${"x".repeat(63)}İ`;
  expect([...fieldTerms(token, "all")]).toEqual([]);
  expect([...fieldTerms("İ", "all")]).toEqual(["i\u0307"]);
});

it("keeps signs, currencies, decimals, group separators and units in a single match", () => {
  const quantities = [
    "5ms", "-5ms", "+5ms", "−5ms", "-5.5ms", "+5.5ms", "-5s", "-50ms", "-5.50USD", "$-5.50USD",
    "$5.50USD", "5.50USD", "-.5kg", ".5kg", "+.5kg", "-5,000.00USD", "5,000.00USD",
  ];
  const cases = quantities.map((title, i) => node(String(i), "Scenario", title));
  const fields = fieldSearch(impactGraph(graph(cases)))!;
  const phrases = phraseSearch(cases)!;
  for (const scenario of cases) {
    const { title } = scenario;
    expect([...fields.search(title)!.scores.keys()], title).toEqual([scenario]);
    expect(phrases(title).hits.map(({ node }) => node), title).toEqual([scenario]);
  }
});

it.each([
  ["review.AC1", ["review", "replay.AC1", "AC1", "1", "ac"], ["review"]],
  ["see.id:007", ["see", "id", "007", "id:007", "see.id:008"], ["see", "see.id:008"]],
  ["id:007", ["see.id:007", "id", "007"], []],
  ["AC1", ["review.AC1", "AC1", "ac", "1"], []],
  ["Checkout.authorizeVouchers", ["Checkout", "authorize", "vouchers", "Billing.authorize"],
    ["Checkout", "authorize", "vouchers", "Billing.authorize"]],
  ["PAY-12.4", ["12", "4", "PAY", "PAY-12", "PAY-12.4"], []],
] as const)("ignores recognized review identifiers in dotted wording %s", (query, titles, selected) => {
  const cases = titles.map(title => node(title, "Scenario", title));
  const fields = fieldSearch(impactGraph(graph(cases)))!;
  expect([...fields.search(query)!.scores.keys()].map(({ id }) => id).sort()).toEqual([...selected].sort());
});

it("reuses identical clauses while each side contributes, preserves case ties and excludes mapped cases from additional", () => {
  const a = node("a", "Scenario", "receipt", 1);
  const b = node("b", "Example", "refund", 2);
  const c = node("c", "Example", "refund", 3);
  const bound = bindImpactGraph(graph([a, b, c]), "checkout", "a".repeat(40));
  const query = { source: bound.source, requirements: [
    { id: "both", before: "refund", after: "refund", linked: ["b"] }, { id: "original", text: "receipt" },
  ] };
  const labels = { ...replayImpact(bound, query), relevant: ["a", "c"], irrelevant: ["b"] };
  const report = benchmarkImpact(bound, query, labels);
  const original = { id: "a", outcome: "relevant", evidence: [{ id: "original",
    matches: [{ field: "title", terms: ["receipt"], file: a.file, line: a.line }] }] };
  const refunds = [b, c].map(({ id, file, line }) => ({
    id, outcome: id === "b" ? "irrelevant" : "relevant",
    evidence: ["before", "after"].map(side => ({ id: "both", side, matches: [{ field: "title", terms: ["refund"], file, line }] })),
  }));
  expect(report.comparison).toMatchObject({
    links: { results: [{ id: "b", outcome: "irrelevant" }] },
    bm25: { results: [{ id: "b" }, { id: "c" }, { id: "a" }] },
    bm25f: { status: "available", results: [...refunds, original], additional: { found: 2, results: [refunds[1], original] } },
  });
});

it("makes the whole trial unavailable when shared fields exceed the index position limit", () => {
  const cases = Array.from({ length: 501 }, (_, i) => node(`case${i}`, "Scenario", "refund", i + 1));
  const data = graph([...cases, node("step", "Step", "refund"), node("definition", "Step definition", "word ".repeat(819)),
    node("handler", "Handler", "word ".repeat(181))],
  [...cases.map(({ id }): [string, string] => [id, "step"]), ["step", "definition"], ["definition", "handler"]]);
  const query = { requirements: [{ id: "change", before: "refund", after: "word" }] };
  const labels = { ...replayImpact(data, query), relevant: ["case0"] };
  const report = replayImpact(data, query, labels);
  expect(report.warnings).toEqual(["BM25F comparison limit reached. Narrow the map or requirements and retry."]);
  expect(report.comparison).toMatchObject({
    bm25: { found: 1, total: 10 }, bm25f: { status: "unavailable" },
  });
  expect(report.comparison?.bm25f).toEqual({ status: "unavailable" });
});

const letters = (i: number) => `w${i.toString(2).replaceAll("0", "a").replaceAll("1", "b")}`;
const named = (first: string, second: string) => first + second[0]!.toUpperCase() + second.slice(1);

it.each([
  // 400,000 words in 200,000 names, plus their whole spellings.
  ["words", Array.from({ length: 20_000 }, () => Array.from({ length: 10 }, (_, i) => named(letters(i), "order")).join(" "))],
  // 1,200 distinct words in 110,000 distinct names.
  ["distinct words", Array.from({ length: 1100 }, (_, row) =>
    Array.from({ length: 100 }, (_, i) => named(letters(row), `x${letters(i)}`)).join(" "))],
])("does not count whole spellings of names toward the limit on %s", (_, titles) => {
  const data = graph([...titles.map((title, i) => node(`case${i}`, "Scenario", title, i + 1)), node("target", "Scenario", "Refund", titles.length + 1)]);
  const query = { requirements: [{ id: "change", before: null, after: "refund" }] };
  const report = replayImpact(data, query, { ...replayImpact(data, query), relevant: ["target"] });
  expect(report.warnings).not.toContain(bm25fLimitWarning);
  expect(report.comparison?.bm25f).toMatchObject({ status: "available", found: 1 });
}, 30000);

it("makes the whole trial unavailable if compact witnesses still exceed the evidence budget", () => {
  const file = "folder/".repeat(285) + "checkout.feature";
  const nodes: MapNode[] = [];
  const edges: [string, string][] = [];
  for (const i of [0, 1, 2]) {
    const types = ["Scenario", "Step", "Step definition", "Handler", "Method", "API request"] as const;
    for (const [j, type] of types.entries()) {
      nodes.push(node(`${i}:${j}`, type, "refund", 1, file));
      if (j) {edges.push([`${i}:${j - 1}`, `${i}:${j}`]);}
    }
  }
  const data = graph(nodes, edges);
  const query = { requirements: Array.from({ length: 8 }, (_, i) => ({ id: String(i), before: "refund", after: "refund" })) };
  const labels = { ...replayImpact(data, query), relevant: ["0:0"] };
  const report = replayImpact(data, query, labels);
  expect(report.comparison?.bm25f).toEqual({ status: "unavailable" });
  expect(report.warnings).toContain("BM25F comparison limit reached. Narrow the map or requirements and retry.");
});

it("cites the first matching step once and limits the evidence to four distinct terms", () => {
  const source = graph([
    node("refund", "Scenario", "Refund"),
    node("first", "Step", "issue card payment receipt for customer", 2),
    node("second", "Step", "email customer receipt", 3),
  ], [["refund", "first"], ["refund", "second"]]);
  const index = fieldSearch(impactGraph(source))!;
  const clause = index.search("issue card payment receipt customer email")!;
  const matches = index.witnesses(source.nodes[0]!, [clause])!;
  expect([...matches.get(clause)!.values()]).toEqual([{
    field: "Step", terms: ["issue", "card", "payment", "receipt"], file: "checkout.feature", line: 2,
  }]);
});
