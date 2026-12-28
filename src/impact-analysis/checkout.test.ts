import { readFileSync } from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import { frameworkSourceInspector } from "../framework-map/calls";
import { buildFrameworkGraph } from "../framework-map/graph";
import { serializeGraph } from "../framework-map/storage";
import { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import request from "./example/request.json";
import { analyzeImpact, bindImpactGraph, type ImpactRequest } from "./index";
import { datedBenchmarkImpact, datedReplayImpact, pilotImpact, replayImpact } from "./replay";

async function checkout(extraRows = 0) {
  const root = path.resolve("checkout");
  const feature = [
    "Feature: Checkout", "Scenario Outline: Order with <card>", '  When I pay with "<card>"',
    "  Then I see a receipt", "  Examples:", "    | card |", "    | Visa |", "    | Amex |",
    ...Array.from({ length: extraRows }, (_, i) => `    | Value ${i + 1} |`),
    "Scenario: Return an order", "  When I request a refund",
  ].join("\n");
  const steps = [
    "import { Checkout } from './checkout';",
    "When('I pay with {string}', async () => new Checkout().submit());",
    "Then('I see a receipt', async () => {});",
    "When('I request a refund', async () => new Checkout().refund());",
  ].join("\n");
  const parsed = FeatureParser.create().parseFeatureContent(feature,
    { captureStepLocations: true, deferExampleSubstitution: true })!;
  const files = new Map([["steps.ts", steps], ["checkout.ts", request.changes[0]!.after]]);
  const inspector = frameworkSourceInspector(async (file) => files.get(file));
  const definitions = await inspector.registrations("steps.ts", extractStepDefsFromSource(steps));
  const graph = buildFrameworkGraph(root,
    parsed.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") })),
    definitions.map((def) => ({ ...def, filePath: path.join(root, "steps.ts") })));
  await inspector.addCalls(graph);
  return graph;
}

it("traces a changed method to both examples and keeps the glossary suggestion separate", async () => {
  const graph = await checkout();
  // The sample is a version 1 export. Its labels are bound to that content.
  expect(serializeGraph({ ...graph, schemaVersion: 1 })).toBe(readFileSync(path.join(__dirname, "example/graph.json"), "utf8").replaceAll("\r\n", "\n"));
  const report = analyzeImpact(graph, request);
  expect(report.changed.map((node) => node.title)).toEqual(["Checkout.submit"]);
  expect(report.results.map((row) => [row.scenario.title, row.scenario.line, row.mapped])).toEqual([
    ["Order with Visa", 7, true], ["Order with Amex", 8, true], ["Return an order", 9, false],
  ]);
  expect(report.results[0]?.changePath?.map((node) => [node.file, node.line])).toEqual([
    ["checkout.feature", 7], ["checkout.feature", 3], ["steps.ts", 2], ["checkout.ts", 2],
  ]);
  expect(report.results[0]?.evidence[0]?.signals.map((signal) => signal.method)).toEqual(["bm25", "trigram"]);
  expect(report.results[2]?.evidence[0]?.signals[0]).toMatchObject({ method: "synonym", terms: ["refund"] });
  expect(report.requirements.map((item) => item.status)).toEqual(["unlinked", "unlinked", "no-match"]);
  expect(report.warnings).toEqual([]);
});

it("finds both versions of a clause in the steps produced from Gherkin", async () => {
  const graph = await checkout();
  const id = "SHOP-142.1";
  const report = analyzeImpact(graph, { requirements: [{ id, before: "I see a receipt", after: "request a refund" }] });
  expect(report.requirements).toEqual([{ id, linked: 0, textMatches: 3, status: "unlinked", sides: [
    { side: "before", textMatches: 2, status: "unlinked" }, { side: "after", textMatches: 1, status: "unlinked" },
  ] }]);
  const evidence = report.results.map(({ scenario, mapped, evidence }) => {
    const clause = evidence[0];
    const phrase = clause?.signals.find((signal) => signal.method === "phrase");
    return [scenario.title, scenario.line, mapped, clause?.id, clause?.side, phrase?.tokenStart,
      phrase?.terms, phrase?.path.map(({ file, line }) => [file, line])];
  });
  expect(evidence).toEqual([
    ["Order with Visa", 7, false, id, "before", 1, ["i", "see", "a", "receipt"], [["checkout.feature", 7], ["checkout.feature", 4]]],
    ["Order with Amex", 8, false, id, "before", 1, ["i", "see", "a", "receipt"], [["checkout.feature", 8], ["checkout.feature", 4]]],
    ["Return an order", 9, false, id, "after", 2, ["request", "a", "refund"], [["checkout.feature", 9], ["checkout.feature", 10]]],
  ]);
});

it("compares both versions in a labelled checkout and points to the matching source fields", async () => {
  const graph = await checkout();
  const cases = graph.nodes.filter(({ type }) => type === "Example" || type === "Scenario");
  const [visa, amex, refund] = cases.map(({ id }) => id);
  const query = { changes: request.changes, requirements: [{ id: "SHOP-142.1", before: "receipt", after: "refund" }] };
  const labels = { ...replayImpact(graph, query), relevant: [visa, amex, refund] };
  const report = replayImpact(graph, query, labels);
  const { bm25, bm25f } = report.comparison!;
  expect(report.mapped).toMatchObject({ found: 2 });
  expect(bm25.results.map(({ id }) => id)).toEqual([visa, amex, refund]);
  const payment = (id: string | undefined) => ({
    id, outcome: "relevant", evidence: [{ id: "SHOP-142.1", side: "before", matches: [
      { field: "Step", terms: ["receipt"], file: "checkout.feature", line: 4 },
      { field: "Step definition", terms: ["receipt"], file: "steps.ts", line: 3 },
    ] }],
  });
  const returnOrder = {
    id: refund, outcome: "relevant", evidence: [{ id: "SHOP-142.1", side: "after", matches: [
      { field: "Step", terms: ["refund"], file: "checkout.feature", line: 10 },
      { field: "Step definition", terms: ["refund"], file: "steps.ts", line: 4 },
      { field: "Method", terms: ["refund"], file: "checkout.ts", line: 3 },
      { field: "API request", terms: ["refund"], file: "checkout.ts", line: 3 },
    ] }],
  };
  expect(bm25f).toMatchObject({
    status: "available", precision: 1, recall: 1, results: [payment(visa), payment(amex), returnOrder],
    additional: { found: 1, results: [returnOrder] },
  });
});

it("filters checkout examples before paging and replay while retaining the linked return", async () => {
  const graph = bindImpactGraph(await checkout(1), "checkout", "a".repeat(40));
  const [visa, amex, other, refund] = graph.graph.nodes.filter(({ type }) => type === "Example" || type === "Scenario")
    .map(({ id }) => id);
  const base: ImpactRequest = {
    source: graph.source, requirements: [{ id: "AC1", before: "refund", after: "receipt", linked: [refund!] }],
  };
  const constrained = { ...base, constraints: {
    all: ["see a receipt"], any: ["pay with visa", "pay with AMEX"], none: ["request a refund"],
  } };
  const original = analyzeImpact(graph, base);
  const report = analyzeImpact(graph, { ...constrained, page: 3, pageSize: 1 });
  expect(report).toMatchObject({ boolean: { status: "available", excluded: 1 }, total: 3, mapped: 1, pages: 3 });
  expect(report.results).toEqual([{
    ...original.results.find(({ scenario }) => scenario.id === amex),
    constraintEvidence: [
      { group: "all", operand: 0, file: "checkout.feature", line: 4, tokenStart: 2 },
      { group: "any", operand: 1, file: "checkout.feature", line: 3, tokenStart: 2 },
    ],
  }]);
  expect(analyzeImpact(graph, { ...constrained, pageSize: 1 }).results).toEqual(original.results.slice(0, 1));
  const outcomes = { relevant: [visa, amex, refund], irrelevant: [other] };
  const grade = (query: ImpactRequest) => replayImpact(graph, query, { ...replayImpact(graph, query), ...outcomes });
  const baseline = grade(base).comparison!;
  const replay = grade(constrained);
  expect(replay).toMatchObject({
    mapped: { total: 1, found: 1 }, suggestions: { total: 2, precision: 1 }, shortlist: { total: 3, recall: 1 },
  });
  const { boolean, ...comparisons } = replay.comparison!;
  expect(comparisons).toEqual(baseline);
  const relevant = [visa, amex].map((id) => ({ id, outcome: "relevant" }));
  expect(boolean).toEqual({
    status: "available", total: 2, found: 2, irrelevant: 0, unreviewed: 0, precision: 1, recall: 2 / 3, missed: 1,
    missedIds: [refund], results: relevant, additional: { found: 2, irrelevant: 0, unreviewed: 0, results: relevant },
  });
});

it("filters before the ten-place cutoff and binds dated labels and blind forms to the literals", async () => {
  const graph = await checkout(12);
  const caseId = "scenario:checkout.feature:20";
  const asOf = "2026-12-01T12:00:00.000Z";
  const base = { requirements: [{ id: "AC1", text: "receipt" }] };
  const query = { ...base, constraints: { all: ["Order with Value 12"], none: ["out of stock"] } };
  const edited = { ...query, constraints: { ...query.constraints, none: ["sold out"] } };
  const review = { relevant: [caseId], laterDefects: [
    { id: "SHOP-142", reportedAt: "2026-12-01T12:00:00.001Z", reproducers: [caseId] },
  ] };
  const labels = { ...datedReplayImpact(graph, query, asOf), ...review };
  const expected = { id: caseId, outcome: "relevant" };
  const report = datedBenchmarkImpact(graph, query, asOf, labels);
  expect(report).toMatchObject({
    suggestions: { found: 1 },
    shortlist: { total: 1, recall: 1 },
    comparison: {
      combined: { found: 0 },
      boolean: { status: "available", results: [expected], additional: { results: [expected] } },
    },
    laterDefects: { suggested: 1 },
  });
  expect(() => datedReplayImpact(graph, edited, asOf, labels)).toThrow(/same graph and change/);
  const form = pilotImpact(graph, query, undefined, undefined, asOf);
  const changed = pilotImpact(graph, edited, undefined, undefined, asOf);
  expect(form).not.toHaveProperty("comparison");
  expect(form).not.toHaveProperty("boolean");
  expect(form).not.toHaveProperty("suggestions");
  expect(form).toHaveProperty("cases", expect.arrayContaining([expect.objectContaining({
    id: caseId, title: "Order with Value 12", file: "checkout.feature", line: 20, relevant: null,
  })]));
  expect(changed.snapshot).not.toBe(form.snapshot);
  if (!("cases" in form) || !("cases" in changed)) {throw new Error("Expected blind forms.");}
  expect(changed.predictionFingerprint).not.toBe(form.predictionFingerprint);
  expect(() => pilotImpact(graph, edited, form, undefined, asOf)).toThrow(/same graph, change and predictions/);
  const filled = { ...form, cases: form.cases.map((row) => ({ ...row, relevant: row.id === caseId })) };
  expect(pilotImpact(graph, query, filled, undefined, asOf)).toMatchObject({
    suggestions: { found: 1 },
    comparison: { boolean: { status: "available", results: [expected], additional: { results: [expected] } } },
  });
});

it("retains all shared callers before paging, including the final two examples", async () => {
  const graph = await checkout(5000);
  const report = analyzeImpact(graph, { changes: request.changes, page: 51, pageSize: 100 });
  expect(report).toMatchObject({ total: 5002, mapped: 5002, pages: 51 });
  expect(report.results.map(({ scenario }) => [scenario.title, scenario.line])).toEqual([
    ["Order with Value 4999", 5007], ["Order with Value 5000", 5008],
  ]);
  expect(report.results.every(({ changePath }) => changePath?.at(-1)?.title === "Checkout.submit")).toBe(true);
});
