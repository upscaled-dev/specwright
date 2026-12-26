import { expect, it } from "vitest";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { analyzeImpact, bindImpactGraph } from "./index";
import { impactGraph, ranks } from "./rank";

function node(id: string, title: string, type: MapNode["type"] = "Scenario"): MapNode {
  return { id, title, type, file: "sample.ts", line: 1 };
}

function graph(): MapGraph {
  return {
    schemaVersion: 1, scope: "full",
    nodes: [
      node("visa", "Card order"), node("amex", "Card order"), node("audit", "View statements"),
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
  for (let i = 0; i < 501; i++) {data.nodes.push(node(String(i), "z ".repeat(1000)));}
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
  expect(report.warnings).toEqual([expect.stringContaining("index limit")]);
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
    node("medium", "invoice invoice x x x x"),
    node("long", "invoice invoice invoice x x x x x x x"),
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
