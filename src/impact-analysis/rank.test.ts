import * as path from "node:path";
import { expect, it } from "vitest";
import { buildFrameworkGraph } from "../framework-map/graph";
import { ranks } from "../framework-map/search";
import { FeatureParser } from "../parsers/feature-parser";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph } from "./index";
import { impactGraph } from "./rank";
import { replayImpact } from "./replay";

function node(id: string, title: string, type: MapNode["type"] = "Scenario", line = 1): MapNode {
  return { id, title, type, file: "sample.ts", line };
}

function graph(): MapGraph {
  return {
    schemaVersion: 1, scope: "full",
    nodes: [
      node("visa", "Card order"), node("amex", "Card order", "Scenario", 2), node("audit", "View statements"),
      node("a", "When I confirm", "Step"), node("b", "When I confirm", "Step"),
      node("def", "When I confirm", "Step definition"), node("method", "Checkout.authorizePayment", "Method"),
      node("api", "POST /payments", "API request"),
    ],
    edges: [["visa", "a"], ["amex", "b"], ["a", "def"], ["b", "def"], ["def", "method"], ["method", "api"]]
      .map(([from, to]) => ({ from: from!, to: to! })),
  };
}

function bind(data: MapGraph) {
  return bindImpactGraph(data, "checkout", "a".repeat(40));
}

it("returns the stationary PageRank mass for shared callers and fuses tied ranks equally", () => {
  const result = analyzeImpact(graph(), { requirements: [{ id: "AC-1", text: "payments" }] });
  const damping = 0.85;
  const sum = 1 + damping + damping ** 2 + damping ** 3 + damping ** 4;
  expect(result.results.map((row) => row.scenario.id)).toEqual(["visa", "amex"]);
  for (const row of result.results) {
    expect(row.score).toBeCloseTo(2 / 61, 12);
    expect(row.evidence[0]?.pageRank).toBeCloseTo(damping ** 4 / (2 * sum), 12);
    expect(row.evidence[0]?.signals[0]?.path.map((n) => n.id)).toEqual([
      row.scenario.id, row.scenario.id === "visa" ? "a" : "b", "def", "method", "api",
    ]);
  }
});

it("finds a requirement across an in-budget Impact graph above the Map browsing title-work cap", () => {
  const data: MapGraph = {
    schemaVersion: 2, scope: "full", edges: [],
    nodes: Array.from({ length: 25_000 }, (_, index) => node(`payment-${index}`,
      `Generated transaction ${index} ${"orderreference ".repeat(17)}${index === 0 ? "refund" : "charge"}`, "Scenario", index + 1)),
  };
  const report = analyzeImpact(data, { requirements: [{ id: "PAY-3", text: "refund" }] });
  expect(report.requirements).toEqual([{ id: "PAY-3", textMatches: 1, linked: 0, status: "unlinked" }]);
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(["payment-0"]);
  expect(report.results[0]?.evidence[0]?.signals[0]).toMatchObject({ method: "bm25", terms: ["refund"] });
});

it("reweights a stronger shared seed when a lower ranked seed is specific to a single test", () => {
  const data = graph();
  const analysis = impactGraph(data);
  const ranked = analysis.rank({
    bm25: [{ node: data.nodes[7]!, terms: ["payments"], score: 2 }, { node: data.nodes[2]!, terms: ["statements"], score: 1 }],
    synonym: [], trigram: [],
  });
  expect(ranked.explain(data.nodes[2]!).graphRank).toBe(1);
  expect(ranked.explain(data.nodes[0]!).graphRank).toBe(2);
  expect(ranked.explain(data.nodes[2]!).score).toBeCloseTo(1 / 63 + 1 / 61, 12);
});

it("does not promote uncertain step edges or reverse direction through a sibling", () => {
  const data = graph();
  data.nodes.push(node("other", "Another definition", "Step definition"), node("missing", "Unknown", "Step"));
  data.edges.push({ from: "b", to: "other" }, { from: "audit", to: "missing" });
  const snapshot = bind(data);
  const report = analyzeImpact(snapshot, {
    source: snapshot.source, changedNodeIds: ["api"], requirements: [{ id: "AC", text: "payments" }],
  });
  expect(report.results.map((row) => row.scenario.id)).toEqual(["visa"]);
  expect(report.unresolved).toEqual({ ambiguous: 1, missing: 1 });
  expect(report.warnings).toHaveLength(2);
  const original = bind(graph());
  expect(analyzeImpact(original, { source: original.source, changedNodeIds: ["a"] }).total).toBe(1);
});

it("keeps explicit links ahead of suggestions and exact vocabulary distinct from typo repair", () => {
  const data = bind(graph());
  const request = { source: data.source, requirements: [
    { id: "AC-1", text: "unavailable", linked: ["audit", "audit"] },
    { id: "AC-2", text: "authorize payment" },
  ] };
  const report = analyzeImpact(data, request);
  expect(report.results[0]).toMatchObject({ scenario: { id: "audit" }, mapped: true, linked: ["AC-1"], score: 0 });
  expect(report.requirements).toEqual([
    { id: "AC-1", textMatches: 0, linked: 1, status: "linked" },
    { id: "AC-2", textMatches: 2, linked: 0, status: "unlinked" },
  ]);
  expect(report.results[1]?.evidence[0]?.signals.map((s) => s.method)).toEqual(["bm25"]);
  expect(JSON.stringify(report)).not.toContain("unavailable");
  expect(JSON.stringify(analyzeImpact(data, request))).toBe(JSON.stringify(report));
});

it("uses an explicit glossary, supports Unicode and never guesses from control words alone", () => {
  const data = graph();
  data.nodes.push(node("drink", "Café"));
  const run = (text: string, synonyms?: string[][]) => analyzeImpact(data, {
    requirements: [{ id: "AC-1", text }], ...synonyms && { synonyms },
  });
  expect(run("When I then the").total).toBe(0);
  expect(run("Kaffee").total).toBe(0);
  expect(run("Kaffee", [["Café", "kaffee"]]).results[0]?.scenario.id).toBe("drink");
  expect(run("paymnts").results[0]?.evidence[0]?.signals[0]).toMatchObject({
    method: "trigram", terms: ["payments"], correction: { source: "paymnts", term: "payments", similarity: 2 / 3 },
  });
  const privateQuery = run("Bearer paymnts");
  expect(privateQuery.total).toBe(0);
  expect(JSON.stringify(privateQuery)).not.toContain("paymnts");
});

it.each([
  "Authorization: token reimbursemnt", "Authorization: TOKEN 'reimbursemnt'", "Authorization: Bearer reimbursemnt",
  "Authorization: Basic reimbursemnt", "Authorization: ApiKey reimbursemnt", "Authorization: OAuth reimbursemnt",
  "Authorization: Digest username=someone, response=reimbursemnt", '"Authorization": "Custom reimbursemnt"', "token=reimbursemnt",
  "Authorization: Bearer\n reimbursemnt", "Authorization: Basic\r\n  reimbursemnt", "Authorization: Token\r\n\treimbursemnt",
  "Authorization:   \n Token reimbursemnt", "Authorization: Custom other\r\n reimbursemnt",
  "Authorization: -----BEGIN PRIVATE KEY-----\nreimbursemnt\n-----END PRIVATE KEY-----",
  'Authorization "reimbursemnt"', "Authorization: Bearer\nreimbursemnt", "Authorization: Basic\r\nreimbursemnt",
  "Authorization: Token\nreimbursemnt", "Authorization: \nreimbursemnt",
])("withholds credential values from serialized typo evidence for %s", text => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("refund", "reimbursement")], edges: [] };
  const report = analyzeImpact(data, { requirements: [{ id: "AC", text }] });
  expect(report.total).toBe(0);
  expect(JSON.stringify(report)).not.toContain("reimbursemnt");
});

it("still repairs ordinary wording after an authorization value", () => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("refund", "reimbursement")], edges: [] };
  for (const text of [
    '"Authorization": "Custom paylod" reimbursemnt', "Authorization: Custom paylod\nreimbursemnt",
    "Authorization: Custom paylod\r\n \r\n reimbursemnt", "Authorization:\n\nreimbursemnt",
    "Authorization: Bearer\n\nreimbursemnt",
    "Authorization: -----BEGIN PRIVATE KEY-----\npaylod\n-----END PRIVATE KEY-----\nreimbursemnt",
  ]) {
    const report = analyzeImpact(data, { requirements: [{ id: "AC", text }] });
    expect(report.results[0]?.evidence[0]?.signals[0]).toMatchObject({
      method: "trigram", correction: { source: "reimbursemnt", term: "reimbursement" },
    });
    expect(JSON.stringify(report)).not.toContain("paylod");
  }
});

it("matches a whole method identifier exactly without suggesting it as an opposite identifier", () => {
  const data = graph();
  data.nodes.find(({ id }) => id === "method")!.title = "Form.isValid";
  const run = (text: string) => analyzeImpact(data, { requirements: [{ id: "AC", text }] });
  for (const text of ["isValid", "isvalid"]) {
    const { results } = run(text);
    expect(results.map(({ scenario }) => scenario.id)).toEqual(["visa", "amex"]);
    expect(results[0]?.evidence[0]?.signals).toEqual([expect.objectContaining({ method: "bm25", terms: ["isvalid"] })]);
  }
  for (const text of ["isInvalid", "isinvalid"]) {expect(run(text).total).toBe(0);}
});

it.each([
  ["authorized", "unauthorized"], ["unauthorized", "authorized"],
  ["valid", "invalid"], ["invalid", "valid"], ["e10045", "e10046"], ["payment9", "paymnts"],
])("does not interpret %s as a typo for %s", (title, text) => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("different", title)], edges: [] };
  expect(analyzeImpact(data, { requirements: [{ id: "AC", text }] })).toMatchObject({ total: 0, results: [] });
});

it.each([
  ["PayPal checkout", "paypal", "PayPal", "paypal"],
  ["paypal checkout", "PayPal", "paypal", "paypal"],
  ["E2E checkout", "e2e", "E2E", "e2e"],
  ["e2e checkout", "E2E", "e2e", "e2e"],
  ["Café checkout", "Cafe\u0301", "Café", "café"],
  ["Cafe\u0301 checkout", "Café", "Cafe\u0301", "café"],
  ["CheckoutV2 opens", "checkoutv2", "CheckoutV2", "checkoutv2"],
] as const)("uses one exact text term to find %s with either spelling", (title, first, second, term) => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("checkout", title)], edges: [] };
  const run = (before: string) => analyzeImpact(data, { requirements: [{ id: "AC", before, after: null }] });
  expect(run(first)).toMatchObject({
    total: 1, results: [{ scenario: { title }, evidence: [{ signals: [
      { method: "bm25", terms: [term] }, { method: "phrase", terms: [term] },
    ] }] }],
  });
  expect(run(first)).toEqual(run(second));
});

it("rejects malformed or out-of-scope input before returning a misleading empty result", () => {
  const data = graph();
  const bound = bind(data);
  expect(() => analyzeImpact(bound, { source: bound.source, changedNodeIds: ["unknown"] })).toThrow(/Unknown node ID/);
  expect(() => analyzeImpact(bound, {
    source: bound.source, requirements: [{ id: "AC-1", text: "pay", linked: ["api"] }],
  })).toThrow(/point to a scenario or example/);
  for (const bad of [
    {}, { changedNodeIds: ["api"], pageSize: 101 },
    { requirements: [{ id: "AC-1", text: "pay" }, { id: "AC-1", text: "debit" }] },
    { requirements: [{ id: "AC-1", text: "X".repeat(2049) }] },
    { changedNodeIds: ["api"], synonyms: [["bank", "lender"], ["BANK", "branch"]] },
    { changes: [{ file: "../outside", before: "", after: "" }] },
    { changes: [{ file: "a.ts", before: null, after: "a".repeat(524289) }] },
  ]) {expect(() => analyzeImpact(data, bad)).toThrow();}
  data.edges.push({ from: "api", to: "def" });
  expect(() => analyzeImpact(data, { changedNodeIds: ["api"] })).toThrow(/Invalid framework map/);
});

it("requires source proof for each kind of explicit ID even on an empty page", () => {
  const data = graph();
  const bound = bind(data);
  for (const references of [
    { changedNodeIds: ["api"] },
    { requirements: [{ id: "AC", text: "payments", linked: ["visa"] }] },
  ]) {
    const request = { ...references, page: 50, pageSize: 1 };
    expect(() => analyzeImpact(data, request)).toThrow(/require a bound impact graph/);
    expect(() => analyzeImpact(bound, request)).toThrow(/original bound graph/);
    expect(analyzeImpact(bound, { ...request, source: bound.source })).toMatchObject({
      source: bound.source, page: 50, results: [],
    });
  }
});

it("rejects an otherwise valid fallback when the repository, commit or graph fingerprint differs", () => {
  const data = graph();
  const original = bind(data);
  const changed = { ...data, nodes: data.nodes.map(node => node.id === "visa" ? { ...node, title: "Delete account" } : node) };
  const request = {
    source: original.source,
    requirements: [{ id: "AC", text: "payments", linked: ["missing"] }],
    changedNodeIds: ["also-missing"],
  };
  for (const other of [
    bindImpactGraph(data, "other-checkout", original.source.revision),
    bindImpactGraph(data, original.source.repositoryId, "b".repeat(40)),
    bind(changed),
  ]) {
    expect(() => analyzeImpact(other, request)).toThrow(/request source does not match/);
  }
  expect(() => analyzeImpact({ ...original, graph: changed }, request)).toThrow(/content does not match/);
  const textOnly = { requirements: [{ id: "AC", text: "payments", linked: [] }], changedNodeIds: [] };
  expect(analyzeImpact(data, textOnly)).toMatchObject({ mapped: 0, total: 2 });
  expect(analyzeImpact(data, textOnly)).not.toHaveProperty("source");
  expect(() => analyzeImpact(data, { ...textOnly, source: original.source })).toThrow(/require a bound impact graph/);
});

it("validates the bound graph and request identities without printing inputs", () => {
  const data = graph();
  const bound = bind(data);
  for (const repository of ["", "_checkout", "x".repeat(101), "/private/checkout", "https://user:secret@example.invalid"]) {
    expect(() => bindImpactGraph(data, repository, bound.source.revision)).toThrow(/Use a repository ID/);
  }
  for (const revision of ["main", "abc123", "A".repeat(40), "a".repeat(41)]) {
    expect(() => bindImpactGraph(data, "checkout", revision)).toThrow(/full lowercase commit ID/);
  }
  const request = { source: bound.source, changedNodeIds: ["api"] };
  for (const source of [
    { ...bound.source, revision: "" },
    { ...bound.source, graphFingerprint: "a".repeat(63) },
    { ...bound.source, extra: "secret" },
  ]) {
    expect(() => analyzeImpact({ ...bound, source }, request)).toThrow(/valid source identity/);
    expect(() => analyzeImpact(bound, { ...request, source })).toThrow(/^Invalid impact source proof\.$/);
  }
  const extra = { ...bound, path: "/private/checkout" };
  expect(() => analyzeImpact(extra, request)).toThrow(/^Expected a bound impact graph with a valid source identity\.$/);
});

it("bounds fuzzy comparisons and still ranks known terms", () => {
  const data = graph();
  const suffix = (i: number) => i.toString(16).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  const terms = Array.from({ length: 14000 }, (_, i) => `reference${suffix(i)}`);
  while (terms.length) {
    data.nodes.push(node(`extra-${terms.length}`, terms.splice(-200).join(" ")));
  }
  const missing = Array.from({ length: 80 }, (_, i) => `unfamiliarvocabulary${suffix(i)}`).join(" ");
  const report = analyzeImpact(data, { requirements: [{ id: "AC", text: `payments ${missing}` }] });
  expect(report.warnings).toEqual([expect.stringContaining("Skipped typo matching for AC")]);
  expect(report.results.map((row) => row.scenario.id)).toEqual(["visa", "amex"]);
});

it("preserves code paths and explicit links when text analysis exceeds the shared index limit", () => {
  const data = graph();
  for (let i = 0; i < 1001; i++) {data.nodes.push(node(String(i), "z ".repeat(1000)));}
  const snapshot = bind(data);
  const report = analyzeImpact(snapshot, {
    source: snapshot.source, changedNodeIds: ["method"],
    requirements: [{ id: "A", text: "confirm", linked: ["audit"] }, { id: "B", text: "charge" }],
  });
  expect(report.requirements).toEqual([
    { id: "A", linked: 1, textMatches: null, status: "linked" },
    { id: "B", linked: 0, textMatches: null, status: "unavailable" },
  ]);
  expect(report.mapped).toBe(3);
  expect(report.warnings).toEqual([
    "Title index limit reached: 1,000,000 words within the first 1,008 of 1,009 titles. Text analysis is unavailable. Narrow the map and retry.",
  ]);
});

it("combines independent channels without awarding rank to absent signals", () => {
  const result = analyzeImpact(graph(), {
    requirements: [{ id: "AC", text: "payments records" }],
    synonyms: [["records", "statements"]],
  });
  expect(result.total).toBe(3);
  expect(result.results.find(({ scenario }) => scenario.id === "audit")?.evidence[0]?.signals.map((s) => s.method))
    .toEqual(["synonym"]);
  const visa = result.results.find(({ scenario }) => scenario.id === "visa")!;
  expect(visa.evidence[0]?.signals.map((s) => s.method)).toEqual(["bm25"]);
  expect(visa.score).toBeCloseTo(1 / 61 + 1 / (60 + visa.evidence[0]!.graphRank!), 12);
});

it("chooses the closest typo correction and breaks equal similarity ties by term", () => {
  const data: MapGraph = {
    schemaVersion: 1, scope: "full", edges: [],
    nodes: [node("1", "paymentzz"), node("2", "paymentz"), node("3", "paymentx")],
  };
  const request = { requirements: [{ id: "AC", text: "paymentq" }] };
  expect(analyzeImpact(data, request).results.map(({ scenario }) => scenario.id)).toEqual(["3"]);
  data.nodes.reverse();
  expect(analyzeImpact(data, request).results.map(({ scenario }) => scenario.id)).toEqual(["3"]);
});

it("keeps analytically equal BM25 and graph scores tied in source order", () => {
  // Average length 6. The length penalty divided by term frequency is 0.6 for all three.
  const nodes = [
    node("short", "invoice x"),
    node("medium", "invoice invoice x x x x", "Scenario", 2),
    node("long", "invoice invoice invoice x x x x x x x", "Scenario", 3),
  ];
  const report = analyzeImpact({ schemaVersion: 1, scope: "full", nodes, edges: [] }, {
    requirements: [{ id: "AC", text: "invoice" }],
  });
  expect(report.results.map((row) => row.scenario.id)).toEqual(["short", "medium", "long"]);
  for (const row of report.results) {
    expect(row.evidence[0]).toMatchObject({ graphRank: 1, signals: [{ method: "bm25", rank: 1 }] });
    expect(row.score).toBeCloseTo(2 / 61, 12);
  }
});

it("keeps reversed process order as a suggestion and requires an explicit criterion link", () => {
  const data: MapGraph = {
    schemaVersion: 1, scope: "full", edges: [],
    nodes: [
      node("reversed", "Withdrawal before identity verification"),
      node("intended", "Identity verification before withdrawal"),
    ],
  };
  const text = "Identity verification before withdrawal";
  const unlinked = analyzeImpact(data, { requirements: [{ id: "AC", text }] });
  expect(unlinked.requirements[0]).toEqual({ id: "AC", status: "unlinked", linked: 0, textMatches: 2 });
  expect(unlinked.results[0]?.score).toBe(unlinked.results[1]?.score);
  const bound = bind(data);
  const linked = analyzeImpact(bound, { source: bound.source, requirements: [{ id: "AC", text, linked: ["intended"] }] });
  expect(linked.results.map(({ scenario, mapped }) => [scenario.id, mapped])).toEqual([
    ["intended", true], ["reversed", false],
  ]);
});

it("keeps equal scores together even when their last bits straddle a rounding boundary", () => {
  // At mean length 45, the adjusted length penalty per occurrence is equal for the first two.
  const nodes = [43, 72, ...Array<number>(8).fill(42), 44].map((length, i) => {
    const count = i === 0 ? 2 : i === 1 ? 3 : 1;
    return node(String(i), "invoice ".repeat(count) + "x ".repeat(length - count));
  });
  const result = analyzeImpact({ schemaVersion: 1, scope: "full", nodes, edges: [] }, {
    requirements: [{ id: "AC", text: "invoice" }],
  });
  expect(result.results.slice(0, 2).map(({ scenario }) => scenario.id)).toEqual(["0", "1"]);
  for (const row of result.results.slice(0, 2)) {
    expect(row.evidence[0]).toMatchObject({ graphRank: 1, signals: [{ rank: 1 }] });
  }
  expect(result.results[2]?.evidence[0]?.signals[0]?.rank).toBe(3);
});

it("prevents a chain of near ties from collapsing distinct ranks at different scales", () => {
  for (const scale of [1, 1e-16]) {
    const scores = new Map([1, 1 - 8e-13, 1 - 16e-13, 0].map((value, i) => [node(String(i), "Pay"), value * scale]));
    expect([...ranks(scores).values()]).toEqual([1, 1, 3, 4]);
  }
});

it("still offers a more common spelling when a title contains the exact word", () => {
  const data = graph();
  const ids = (text: string) => analyzeImpact(data, { requirements: [{ id: "AC", text }] }).results.map(({ scenario }) => scenario.id).sort();
  data.nodes.push(node("refund-1", "Refund the settlements"), node("refund-2", "Review settlements"));
  expect(ids("settlemnts")).toEqual(["refund-1", "refund-2"]);
  expect(ids("settlement")).toEqual(["refund-1", "refund-2"]);
  data.nodes.push(node("typo", "Old settlemnts page"), node("singular", "Close a settlement"));
  expect(ids("settlemnts")).toEqual(["refund-1", "refund-2", "typo"]);
  expect(ids("settlement")).toEqual(["refund-1", "refund-2", "singular"]);
  // The rarer spelling is not offered for the common one, and a word already in the criterion is not repeated.
  expect(ids("settlements")).toEqual(["refund-1", "refund-2"]);
  const both = analyzeImpact(data, { requirements: [{ id: "AC", text: "settlement settlements" }] });
  expect(both.results.flatMap(({ evidence }) => evidence.flatMap(({ signals }) => signals.map(({ method }) => method))))
    .toEqual(["bm25", "bm25", "bm25"]);
});

it("keeps typo repair for absent words when neighbors of exact words exhaust their own budget", () => {
  const data = graph();
  const suffix = (i: number) => i.toString(16).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  const terms = Array.from({ length: 14000 }, (_, i) => `reference${suffix(i)}`);
  for (let i = 0; i < terms.length; i += 200) {data.nodes.push(node(`extra-${i}`, terms.slice(i, i + 200).join(" ")));}
  const present = (start: number) => terms.slice(start, start + 90).join(" ");
  const report = analyzeImpact(data, { requirements: [
    { id: "A", text: present(0) }, { id: "B", text: present(200) }, { id: "C", text: "paymnts" },
  ] });
  expect(report.warnings).toEqual([expect.stringContaining("Skipped typo matching for B")]);
  expect(report.requirements[2]).toMatchObject({ id: "C", textMatches: 2 });
});

it("ignores the But keyword when a criterion matches a step", () => {
  const data: MapGraph = {
    schemaVersion: 1, scope: "full",
    nodes: [node("unrelated", "Sign in"), node("step", "But the page is blue", "Step"), node("pay", "Pay by card")],
    edges: [{ from: "unrelated", to: "step" }],
  };
  const report = analyzeImpact(data, { requirements: [{ id: "AC", text: "I pay but the card is declined" }] });
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(["pay"]);
});

it.each([11, 19])("analyzes text across 50,000 nodes with %i-word titles", (length) => {
  const filler = Array.from({ length: length - 1 }, (_, i) => `word${i}`).join(" ");
  const nodes = Array.from({ length: 50_000 }, (_, i) => node(`s${i}`, `${filler} ${i === 40_000 ? "refund" : "order"}`));
  const report = analyzeImpact({ schemaVersion: 1, scope: "full", nodes, edges: [] }, { requirements: [{ id: "AC", text: "refund" }] });
  expect(report.warnings).toEqual([]);
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(["s40000"]);
}, 20000);

it("keeps every score, rank, term and path recorded before repeated work was removed", () => {
  const data = graph();
  data.nodes.push(
    node("tie-1", "Settlement voucher ledger"), node("tie-2", "Settlement voucher ledger"),
    node("order", "ledger voucher settlement ledger"), node("part", "Voucher without anything else"),
    node("two", "reimbursements then settlements"), node("c", "Then the ledger shows a voucher", "Step"),
  );
  data.edges.push({ from: "audit", to: "c" }, { from: "part", to: "c" });
  const report = analyzeImpact(data, {
    requirements: [{ id: "A", text: "voucher ledger paymnts" }, { id: "B", text: "setlement reimbursemnts ledger" }],
    synonyms: [["voucher", "statements"]],
  });
  const rows = report.results.map(({ scenario, score, evidence }) => [scenario.id, score.toFixed(12), ...evidence.map(
    ({ id, pageRank, graphRank, signals }) => [id, pageRank?.toFixed(12), graphRank, ...signals.map((signal) =>
      [signal.method, signal.rank, signal.terms.join(" "), signal.path.map((step) => step.id).join(">"),
        ..."correction" in signal && signal.correction ? [`${signal.correction.source}>${signal.correction.term}`] : []].join("|"))].join(" ; "))]);
  expect(rows).toEqual([
    ["order", "0.080934360127",
      "A ; 0.120729875134 ; 2 ; bm25|1|ledger voucher|order",
      "B ; 0.237628053055 ; 1 ; bm25|1|ledger|order ; trigram|4|settlement|order|setlement>settlement",
    ],
    ["tie-1", "0.080389144905",
      "A ; 0.111198487481 ; 3 ; bm25|2|voucher ledger|tie-1",
      "B ; 0.222727549328 ; 2 ; bm25|2|ledger|tie-1 ; trigram|2|settlement|tie-1|setlement>settlement",
    ],
    ["tie-2", "0.080389144905",
      "A ; 0.111198487481 ; 3 ; bm25|2|voucher ledger|tie-2",
      "B ; 0.222727549328 ; 2 ; bm25|2|ledger|tie-2 ; trigram|2|settlement|tie-2|setlement>settlement",
    ],
    ["audit", "0.079421500631",
      "A ; 0.167854735176 ; 1 ; bm25|4|ledger voucher|audit>c ; synonym|1|statements|audit",
      "B ; 0.033291057446 ; 5 ; bm25|4|ledger|audit>c",
    ],
    ["part", "0.062019230769",
      "A ; 0.078018086608 ; 5 ; bm25|4|ledger voucher|part>c",
      "B ; 0.033291057446 ; 5 ; bm25|4|ledger|part>c",
    ],
    ["two", "0.032018442623",
      "B ; 0.172002833526 ; 4 ; trigram|1|reimbursements|two|reimbursemnts>reimbursements",
    ],
    ["visa", "0.031544957774",
      "A ; 0.023371235381 ; 6 ; trigram|1|payments|visa>a>def>method>api|paymnts>payments",
    ],
    ["amex", "0.031544957774",
      "A ; 0.023371235381 ; 6 ; trigram|1|payments|amex>b>def>method>api|paymnts>payments",
    ],
  ]);
  expect([...impactGraph(data).callers([{ node: data.nodes[7]!, terms: [], score: 1 }]).keys()].map(({ id }) => id).sort())
    .toEqual(["amex", "visa"]);
});

it.each([
  ["checkout", "CheckoutV2 opens"], ["uploader", "S3Uploader starts"], ["client", "OAuth2Client signs in"],
  ["paypal", "PayPal refund"], ["e2e", "E2E run"], ["floor", "2ndFloorPlan loads"],
])("finds %s in the title %s by every text method", (text, title) => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("other", "Something else"), node("named", title)], edges: [] };
  const request = { requirements: [{ id: "AC", before: null, after: text }] };
  expect(analyzeImpact(data, request).results.map(({ scenario }) => scenario.id)).toEqual(["named"]);
  const labels = { ...replayImpact(data, request), relevant: ["named"] };
  const found = [{ id: "named", outcome: "relevant" }];
  expect(replayImpact(data, request, labels)).toMatchObject({
    comparison: { titles: { results: found }, bm25: { results: found }, bm25f: { results: [expect.objectContaining(found[0]!)] } },
  });
});

it("indexes camel-case names by the words they hold, with their whole spellings on top", () => {
  // Each title holds 25 words in 10 names. Counting whole spellings would add 10 more and pass one million.
  const names = ["submitOrder", "payPal", "openCartPage", "applyVoucherCode", "checkTotal", "printReceiptNow", "sendEmail",
    "closeSessionFast", "refundCard", "trackParcelLater"].join(" ");
  const nodes = Array.from({ length: 35_000 }, (_, i) => node(`s${i}`, names, "Scenario", i + 1));
  const report = analyzeImpact({ schemaVersion: 1, scope: "full", nodes, edges: [] }, {
    requirements: [{ id: "AC", text: "refund card" }], pageSize: 1,
  });
  expect(report).toMatchObject({ warnings: [], total: 35_000 });
}, 20000);

it("does not count whole spellings of names toward the distinct word limit", () => {
  const word = (i: number) => `w${i.toString(2).replaceAll("0", "a").replaceAll("1", "b")}`;
  const cap = (text: string) => text[0]!.toUpperCase() + text.slice(1);
  const nodes = Array.from({ length: 1100 }, (_, row) => node(`s${row}`,
    Array.from({ length: 100 }, (_, i) => word(row) + cap(word(i))).join(" "), "Scenario", row + 1));
  const report = analyzeImpact({ schemaVersion: 1, scope: "full", nodes, edges: [] }, { requirements: [{ id: "AC", text: word(1000) }] });
  expect(report.warnings).toEqual([]);
  expect(report.results[0]?.scenario.id).toBe("s1000");
}, 20000);

it("shows tied suggestions and callers in the order that replay grades, whatever the graph order", () => {
  const nodes = Array.from({ length: 20 }, (_, i) => node(`s${i}`, "Refund a card", "Scenario", i + 1));
  const request = { requirements: [{ id: "AC", text: "refund" }], pageSize: 10 };
  const page = (graph: MapGraph) => analyzeImpact(graph, request).results.map(({ scenario }) => scenario.id);
  for (const ordered of [nodes, [...nodes].reverse()]) {
    const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: ordered, edges: [] };
    const labels = replayImpact(data, request);
    const graded = replayImpact(data, request, labels);
    expect(page(data)).toEqual(nodes.slice(0, 10).map(({ id }) => id));
    expect(graded).toMatchObject({ comparison: { combined: { results: page(data).map((id) => ({ id })) } } });
  }
});

it.each([
  ["Authorization: manager approves refunds over 100", "Manager approves large refunds", "manager approves refunds"],
  ["Basic checkout must succeed", "Checkout opens", "checkout"],
])("matches every ordinary word of the requirement %s", (text, title, terms) => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("step", title), node("other", "Sign in")], edges: [] };
  expect(analyzeImpact(data, { requirements: [{ id: "AC", text }] }).results).toEqual([expect.objectContaining({
    scenario: data.nodes[0], evidence: [expect.objectContaining({ signals: [expect.objectContaining({ method: "bm25", terms: terms.split(" ") })] })],
  })]);
});

it("warns about each criterion that lost a credential, without repeating it", () => {
  const data = graph();
  const report = analyzeImpact(data, { requirements: [
    { id: "A", text: "Payments with Authorization: Bearer hunter" }, { id: "B", before: "Basic checkout", after: "Payments with password=hunter" },
  ] });
  expect(report.warnings).toEqual(["A", "B (after)"].map((id) => `Part of ${id} looks like a credential and was left out of term matching.`));
  expect(report.total).toBe(2);
  expect(JSON.stringify(report)).not.toContain("hunter");
});

it("exports and matches no encoded password from a step that quotes a Basic header", () => {
  const parsed = FeatureParser.create().parseFeatureContent(
    'Feature: Sign in\n  Scenario: Send a header\n    Given I send the header value "Basic SmltOmdhYmxl"',
    { captureStepLocations: true, deferExampleSubstitution: true })!;
  const root = path.resolve("sign-in");
  const data = buildFrameworkGraph(root, parsed.scenarios.map(scenario => ({ ...scenario, filePath: path.join(root, "auth.feature") })), []);
  const report = analyzeImpact(data, { requirements: [{ id: "AC", text: 'Send the header "Basic SmltOmdhYmxl"' }] });
  expect(report.total).toBe(1);
  expect(report.warnings).toContain("Part of AC looks like a credential and was left out of term matching.");
  expect(JSON.stringify([data, report])).not.toMatch(/SmltOmdhYmxl/i);
});

it("warns about a bare web token and does not match the words of any placeholder", () => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("token", "Token expires like a redacted jwt"), node("send", "Send it")], edges: [] };
  const run = (text: string) => analyzeImpact(data, { requirements: [{ id: "AC", text }] });
  const report = run("Send eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4");
  expect(report.warnings).toEqual(["Part of AC looks like a credential and was left out of term matching."]);
  expect(report.results.map(({ scenario }) => scenario.id)).toEqual(["send"]);
  expect(run("Send [redacted] and [jwt-like-token]")).toMatchObject({ warnings: [], total: 1 });
  // One placeholder replaces another together with real wording.
  expect(run("Send [redacted] Authorization: hunter [redacted]").warnings).toHaveLength(1);
});

it.each([["CheckoutV2", "CheckoutV2 opens"], ["PayPal", "PayPal opens"]])("accepts the name %s as a glossary entry", (name, title) => {
  const data: MapGraph = { schemaVersion: 1, scope: "full", nodes: [node("named", title), node("other", "Checkout")], edges: [] };
  expect(analyzeImpact(data, { requirements: [{ id: "AC", text: "till" }], synonyms: [["till", name]] }).results).toEqual([
    expect.objectContaining({ scenario: data.nodes[0], evidence: [expect.objectContaining({
      signals: [expect.objectContaining({ method: "synonym", terms: [name.toLowerCase()] })],
    })] }),
  ]);
});

it("keeps correction evidence stable when two misspellings repair to the same word or title", () => {
  const data: MapGraph = {
    schemaVersion: 1, scope: "full", edges: [],
    nodes: [node("card", "payments accounts"), node("other", "payrolladministration")],
  };
  for (const text of ["paymentz paymentx accountx", "accountx paymentx paymentz"]) {
    const report = analyzeImpact(data, { requirements: [{ id: "AC1", text }] });
    expect(report.results).toMatchObject([{
      scenario: { id: "card" },
      evidence: [{ signals: [expect.objectContaining({
        method: "trigram", correction: { source: "accountx", term: "accounts", similarity: 0.75 },
      })] }],
    }]);
  }
});
