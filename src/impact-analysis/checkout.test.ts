import { readFileSync } from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import { frameworkSourceInspector } from "../framework-map/calls";
import { buildFrameworkGraph } from "../framework-map/graph";
import { serializeGraph } from "../framework-map/storage";
import { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import request from "./example/request.json";
import { analyzeImpact } from "./index";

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
  expect(serializeGraph(graph)).toBe(readFileSync(path.join(__dirname, "example/graph.json"), "utf8").replaceAll("\r\n", "\n"));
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

it("retains all shared callers before paging, including the final two examples", async () => {
  const graph = await checkout(5000);
  const report = analyzeImpact(graph, { changes: request.changes, page: 51, pageSize: 100 });
  expect(report).toMatchObject({ total: 5002, mapped: 5002, pages: 51 });
  expect(report.results.map(({ scenario }) => [scenario.title, scenario.line])).toEqual([
    ["Order with Value 4999", 5007], ["Order with Value 5000", 5008],
  ]);
  expect(report.results.every(({ changePath }) => changePath?.at(-1)?.title === "Checkout.submit")).toBe(true);
});
