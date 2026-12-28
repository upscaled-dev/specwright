import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { frameworkSourceInspector } from "../framework-map/calls";
import { buildFrameworkGraph } from "../framework-map/graph";
import { FrameworkRetrieval } from "../framework-map/retrieval";
import { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import type { MapGraph } from "../webview/framework-map-protocol";
import { changedNodes } from "./changes";
import { analyzeImpact, bindImpactGraph } from "./index";

const root = path.resolve("sample-workspace");
const methodsFile = "pages/payments.ts";
const stepsFile = "steps/payments.ts";
const methods = "export class Payments { pay() { return 1; } refund() { return 2; } }";
const steps = [
  "import { Payments } from '../pages/payments';",
  "Given('I pay', () => new Payments().pay());",
  "Given('I get a refund', () => new Payments().refund());",
].join("\n");

async function produce(newMethods = methods, newSteps = steps, otherFiles: Record<string, string> = {}): Promise<MapGraph> {
  const feature = FeatureParser.create().parseFeatureContent([
    "Feature: Payments",
    "  @card",
    "  Scenario: Pay by card",
    "    Given I pay",
    "  @mobile",
    "  Scenario: Pay on mobile",
    "    Given I pay",
    "  Scenario: Refund",
    "    Given I get a refund",
  ].join("\n"), { captureStepLocations: true })!;
  const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "payments.feature") }));
  const files: Record<string, string> = { [stepsFile]: newSteps, [methodsFile]: newMethods, ...otherFiles };
  const inspector = frameworkSourceInspector(async (file) => files[file]);
  const definitions = [];
  for (const [file, source] of Object.entries(files)) {
    const registrations = await inspector.registrations(file, extractStepDefsFromSource(source));
    definitions.push(...registrations.map((definition) => ({ ...definition, filePath: path.join(root, file) })));
  }
  const graph = buildFrameworkGraph(root, scenarios, definitions);
  await inspector.addCalls(graph);
  return graph;
}

const nodeIndex = (graph: MapGraph) => new FrameworkRetrieval(graph).nodes;

describe("changedNodes", () => {
  it("returns only the changed method and registration at their after-graph locations", async () => {
    const afterMethods = "// Payments\n" + methods.replace("return 1", "return 3");
    const afterSteps = "\n\n" + steps.replace("new Payments().refund()", "new Payments().refund() + 1");
    const graph = await produce(afterMethods, afterSteps);
    const pay = graph.nodes.find((node) => node.title === "Payments.pay");
    const refund = graph.nodes.find((node) => node.title === "Payments.refund");
    const refundStep = graph.nodes.find((node) => node.type === "Step definition" && node.title === "Given I get a refund");
    expect(pay).toMatchObject({ id: `method:${methodsFile}:2:24`, line: 2 });
    expect(refund).toMatchObject({ line: 2 });
    expect(refundStep).toMatchObject({ id: `definition:${stepsFile}:5`, line: 5 });

    const report = analyzeImpact(graph, { changes: [
      { file: methodsFile, before: methods, after: afterMethods },
      { file: stepsFile, before: steps, after: afterSteps },
    ] });
    expect(report.changed.map(({ id }) => id)).toEqual([refundStep!.id, pay!.id]);
    expect(report.warnings).toEqual([]);
    expect(report.results.map(({ scenario, changePath, mapped }) => [
      scenario.title, mapped, changePath?.map(({ file, line }) => [file, line]),
    ])).toEqual([
      ["Pay by card", true, [["payments.feature", 3], ["payments.feature", 4], [stepsFile, 4], [methodsFile, 2]]],
      ["Pay on mobile", true, [["payments.feature", 6], ["payments.feature", 7], [stepsFile, 4], [methodsFile, 2]]],
      ["Refund", true, [["payments.feature", 8], ["payments.feature", 9], [stepsFile, 5]]],
    ]);
  });

  it.each([
    ["multiline string", 'Given(\n  "I pay",\n  () => 1\n);', "Given I pay", 1],
    ["template literal", "When(`I pay`, () => 1);", "When I pay", 1],
    ["regular expression", "Then(/^I pay$/i, async () => 1);", "Then step definition", 1],
    ["CommonJS factory callback", [
      "const { createBdd: bind } = require('playwright-bdd');",
      "const { Step } = bind(test);",
      "Step('I pay', function () { return 1; });",
    ].join("\n"), "Step I pay", 3],
  ])("traces an edit to a %s registration", async (_name, before, title, line) => {
    const refund = "\nGiven('I get a refund', () => 2);";
    const after = before.replace("1", "3") + refund;
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before: before + refund, after }] });
    expect(report.changed).toMatchObject([{ id: `definition:${stepsFile}:${line}`, type: "Step definition", title, file: stepsFile, line }]);
    expect(report.results.map(({ scenario, mapped }) => [scenario.title, mapped])).toEqual([
      ["Pay by card", true], ["Pay on mobile", true],
    ]);
    expect(report.warnings).toEqual([]);
  });

  it("traces an added registration from a new source file", async () => {
    const report = analyzeImpact(await produce(), { changes: [{ file: stepsFile, before: null, after: steps }] });
    expect(report.changed.map(({ title }) => title)).toEqual(["Given I pay", "Given I get a refund"]);
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile", "Refund"]);
    expect(report.warnings).toEqual([`Some changed source in ${stepsFile} could not be mapped to the after graph.`]);
  });

  it("reports the containing array edit as well as the added registration", async () => {
    const before = [
      "const registrations = [",
      "  Given('I get a refund', () => 1),",
      "];",
    ].join("\n");
    const after = before.replace("];", "  Given('I pay', () => 2),\n];");
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-1)?.line])).toEqual([
      ["Pay by card", 3], ["Pay on mobile", 3],
    ]);
    expect(report.warnings).toEqual([`Some changed source in ${stepsFile} could not be mapped to the after graph.`]);
  });

  it("reports missing links from an unsupported pattern form and retains a mapped edit", async () => {
    const after = steps.replace("'I pay'", "('I pay')").replace("new Payments().refund()", "new Payments().refund() + 1");
    const graph = await produce(methods, after);
    expect(graph.nodes.filter(({ type }) => type === "Step definition").map(({ title }) => title)).toEqual([
      "Given I get a refund",
    ]);
    const report = analyzeImpact(graph, { changes: [{ file: stepsFile, before: steps, after }] });
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-1)?.id])).toEqual([
      ["Refund", `definition:${stepsFile}:3`],
    ]);
    expect(report.unresolved).toMatchObject({ missing: 2, ambiguous: 0 });
    expect(report.warnings).toContain("Steps with missing definitions have incomplete paths.");
  });

  it.each([
    ["directive escape", String.raw`'use\x20strict'; return this;`, "'use strict'; return this;"],
    ["tagged template escape", "return tag `\\u0061`;", "return tag `a`;"],
    ["optional chain boundary", "return value?.customer.name;", "return (value?.customer).name;"],
    ["conditional empty body", "if (enabled); return 1;", "if (enabled) return 1;"],
  ])("retains a semantic change to a %s", async (_name, beforeBody, afterBody) => {
    const before = `Given('I pay', function () { ${beforeBody} });\nGiven('I get a refund', () => 2);`;
    const after = before.replace(beforeBody, afterBody);
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed.map(({ title }) => title)).toEqual(["Given I pay"]);
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile"]);
    expect(report.warnings).toEqual([]);
  });

  it("ignores comments, whitespace, line moves, quotes and optional semicolons", async () => {
    const afterMethods = "// Payments\nexport class Payments {\n  pay() { return 1 }\n\n  refund() { return 2 }\n}";
    const afterSteps = "// Payment scenarios\n" + steps.replaceAll("'", '"').replaceAll(";", "");
    const graph = await produce(afterMethods, afterSteps);
    expect(changedNodes(nodeIndex(graph), [
      { file: methodsFile, before: methods, after: afterMethods },
      { file: stepsFile, before: steps, after: afterSteps },
    ])).toEqual({ ids: [], warnings: [], unresolvedChangedFiles: 0 });
  });

  it("warns about removed source and still resolves surviving edits", async () => {
    const afterMethods = "export class Payments { pay() { return 3; } }";
    const afterSteps = steps.replace("Given('I get a refund', () => new Payments().refund());", "");
    const graph = await produce(afterMethods, afterSteps);
    expect(graph.nodes.filter(({ type }) => type === "Method").map(({ title }) => title)).toEqual(["Payments.pay"]);
    expect(changedNodes(nodeIndex(graph), [
      { file: methodsFile, before: methods, after: afterMethods },
      { file: stepsFile, before: steps, after: afterSteps },
      { file: "support/setup.js", before: "start();", after: null },
    ])).toEqual({ ids: [`method:${methodsFile}:1:24`], unresolvedChangedFiles: 3, warnings: [
      `Code was removed from ${methodsFile}. The after graph may omit its former callers.`,
      `Code was removed from ${stepsFile}. The after graph may omit its former callers.`,
      "Source file support/setup.js was removed. The after graph may omit its former callers.",
    ] });
  });

  it("reports unparseable, unsupported and unmapped changes without excerpts or unrelated nodes", async () => {
    const beforeMethods = "const fee = 1;\n" + methods;
    const afterMethods = beforeMethods.replace("fee = 1", "fee = 2");
    const graph = await produce(afterMethods);
    expect(changedNodes(nodeIndex(graph), [
      { file: methodsFile, before: beforeMethods, after: afterMethods },
      { file: stepsFile, before: steps, after: "consume('https://payment.test?token=private-value'" },
      { file: "support/stale.js", before: "function [", after: "export const age = 1;" },
      { file: "rules.feature", before: "", after: "Feature: private text" },
    ])).toEqual({ ids: [], unresolvedChangedFiles: 4, warnings: [
      `Could not parse the after source for ${stepsFile}.`,
      "Could not parse the before source for support/stale.js.",
      `Some changed source in ${methodsFile} could not be mapped to the after graph.`,
      "Source changes in rules.feature use an unsupported file type.",
    ] });
  });

  it("reports a mixed edit when the changed method has no caller in the after graph", async () => {
    const afterMethods = methods.replace("return 1", "return 3").replace("return 2", "return 4");
    const graph = await produce(afterMethods, steps.split("\n").slice(0, 2).join("\n"));
    expect(changedNodes(nodeIndex(graph), [{ file: methodsFile, before: methods, after: afterMethods }])).toEqual({
      ids: [`method:${methodsFile}:1:24`],
      warnings: [`Some changed source in ${methodsFile} could not be mapped to the after graph.`],
      unresolvedChangedFiles: 1,
    });
  });

  it("keeps a helper edit unresolved when the after graph lacks a matching declaration", async () => {
    const before = "export const pay = () => 1;";
    const after = "// Payment handler\nexport const pay = () => 2;";
    const imported = "import { pay } from '../pages/payments';\nGiven('I pay', pay);";
    const withoutLink = await produce(after, imported.replace("pay);", "() => pay());"));
    const stale = await produce(before, imported);

    for (const graph of [withoutLink, stale]) {
      expect(changedNodes(nodeIndex(graph), [{ file: methodsFile, before, after }])).toEqual({
        ids: [], unresolvedChangedFiles: 1,
        warnings: [`Some changed source in ${methodsFile} could not be mapped to the after graph.`],
      });
    }
  });

  it.each([
    "return new Payments()[method]();",
    "const client = new Payments(); { const client = other; return client.pay(); }",
    "return indirectly();",
  ])("warns about a method edit without a static call for %s", async (body) => {
    const before = `${methods}\nexport function handle() { ${body} }`;
    const after = before.replace("return 1", "return 3");
    const imported = "import { handle } from '../pages/payments';\nGiven('I pay', handle);";
    const graph = await produce(after, imported);
    expect(graph.nodes.filter(({ type }) => type === "Handler")).toMatchObject([{ title: "handle", file: methodsFile, line: 2 }]);
    expect(changedNodes(nodeIndex(graph), [{ file: methodsFile, before, after }])).toEqual({
      ids: [], unresolvedChangedFiles: 1,
      warnings: [`Some changed source in ${methodsFile} could not be mapped to the after graph.`],
    });
  });

  it.each(["export function pay()", "export const pay = () =>"])("isolates a class method declared in %s", async (declaration) => {
    const before = [
      `${declaration} {`,
      "  class Client { ship() { this.request.post('/paid'); } unused() { return 1; } }",
      "  new Client().ship();",
      "}",
      "export function refund() { class Client { ship() {} } new Client().ship(); }",
    ].join("\n");
    const after = before.replace("/paid", "/shipped").replace("return 1", "return 2");
    const imported = ["import { pay, refund } from '../pages/payments';", "Given('I pay', pay);", "Given('I get a refund', refund);"].join("\n");
    const graph = await produce(after, imported);
    const methodChange = { changes: [{ file: methodsFile, before: before.replace("return 1", "return 2"), after }] };
    const report = analyzeImpact(graph, methodChange);
    expect(report.changed).toMatchObject([{ type: "Method", title: "Client.ship", file: methodsFile, line: 2 }]);
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.map(({ type }) => type)])).toEqual([
      ["Pay by card", ["Scenario", "Step", "Step definition", "Handler", "Method"]],
      ["Pay on mobile", ["Scenario", "Step", "Step definition", "Handler", "Method"]],
    ]);
    expect(report.warnings).toEqual([]);

    const unrepresented = { changes: [{ file: methodsFile, before: before.replace("/paid", "/shipped"), after }] };
    expect(analyzeImpact(graph, unrepresented).changed).toMatchObject([{ type: "Handler", title: "pay" }]);
    const removed = new Set(graph.nodes.filter(({ type, line }) => line === 2 && (type === "Method" || type === "API request")).map(({ id }) => id));
    const old = { ...graph, nodes: graph.nodes.filter(({ id }) => !removed.has(id)),
      edges: graph.edges.filter(({ from, to }) => !removed.has(from) && !removed.has(to)) };
    expect(analyzeImpact(old, methodChange).changed).toMatchObject([{ type: "Handler", title: "pay" }]);
  });

  it("keeps unsupported setup changes visible alongside a mapped handler edit", async () => {
    const before = "let counter = 1;\nexport function pay() { return counter + 1; }";
    const after = "let counter = 2;\nexport function pay() { return counter + 2; }";
    const imported = "import { pay } from '../pages/payments';\nGiven('I pay', pay);";
    const graph = await produce(after, imported);
    expect(changedNodes(nodeIndex(graph), [{ file: methodsFile, before, after }])).toEqual({
      ids: [`handler:${methodsFile}:2:16`], unresolvedChangedFiles: 1,
      warnings: [`Some changed source in ${methodsFile} could not be mapped to the after graph.`],
    });
  });

  it("maps a handler-local method edit through both imported and file-local registrations", async () => {
    const after = [
      "export function pay({ request }) {",
      "  class Client { ship() { this.request.post('/paid'); } }",
      "  new Client(request).ship();",
      "}",
      "Given('I get a refund', pay);",
    ].join("\n");
    const imported = "import { pay } from '../pages/payments';\nGiven('I pay', pay);";
    const report = analyzeImpact(await produce(after, imported), {
      changes: [{ file: methodsFile, before: after.replace("/paid", "/unpaid"), after }],
    });
    const importedPath = [["Step definition", "Given I pay", stepsFile, 2], ["Handler", "pay", methodsFile, 1],
      ["Method", "Client.ship", methodsFile, 2]];
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.slice(2).map(({ type, title, file, line }) => [type, title, file, line])]))
      .toEqual([
        ["Pay by card", importedPath],
        ["Pay on mobile", importedPath],
        ["Refund", [["Step definition", "Given I get a refund", methodsFile, 5]]],
      ]);
    expect(report.warnings).toEqual([]);
  });

  it.each(["function other(pay) {}", "const alias = pay;"])("treats removal of %s as a change outside the exported handler", async (removed) => {
    const after = "export function pay() { return 1; }";
    const before = `${after}\n${removed}`;
    const imported = "import { pay } from '../pages/payments';\nGiven('I pay', pay);";
    const graph = await produce(after, imported);
    expect(changedNodes(nodeIndex(graph), [{ file: methodsFile, before, after }])).toEqual({
      ids: [], unresolvedChangedFiles: 1,
      warnings: [`Some changed source in ${methodsFile} could not be mapped to the after graph.`],
    });
  });

  it("attributes a nested registration edit to its mapped enclosing handler", async () => {
    const before = "export function pay() {\n  Given('I get a refund', () => 1);\n}";
    const after = before.replace("() => 1", "() => 2");
    const imported = "import { pay } from '../pages/payments';\nGiven('I pay', pay);";
    const change = { changes: [{ file: methodsFile, before, after }] };

    const report = analyzeImpact(await produce(after, imported), change);
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-1)?.id])).toEqual([
      ["Pay by card", `handler:${methodsFile}:1:16`], ["Pay on mobile", `handler:${methodsFile}:1:16`],
    ]);
    expect(report.warnings).toEqual([]);

    const withoutHandler = analyzeImpact(await produce(after, "Given('I pay', () => {});"), change);
    expect(withoutHandler.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-1)?.id])).toEqual([
      ["Refund", `definition:${methodsFile}:2`],
    ]);
    expect(withoutHandler.warnings).toEqual([]);
  });

  it("traces an edited named handler through every mapped registration to its callers", async () => {
    const before = [
      "function pay(page) { return page.pay({ pay: 1 }); }",
      "Given('I pay', pay);",
      "Step('I get a refund', pay);",
    ].join("\n");
    const after = before.replace("pay: 1", "pay: 3");
    const graph = await produce(methods, after);
    const report = analyzeImpact(graph, { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed.map(({ title, line }) => [title, line])).toEqual([
      ["Given I pay", 2], ["Step I get a refund", 3],
    ]);
    expect(report.results.map(({ scenario, mapped, changePath }) => [scenario.title, mapped, changePath?.at(-1)?.id])).toEqual([
      ["Pay by card", true, `definition:${stepsFile}:2`],
      ["Pay on mobile", true, `definition:${stepsFile}:2`],
      ["Refund", true, `definition:${stepsFile}:3`],
    ]);
    expect(report.handlers).toEqual([
      { id: `definition:${stepsFile}:2`, name: "pay", file: stepsFile, line: 1 },
      { id: `definition:${stepsFile}:3`, name: "pay", file: stepsFile, line: 1 },
    ]);
    expect(report.warnings).toEqual([]);
  });

  it.each(["() => { return 1; }", "function pay() { return 1; }"])("traces an edit to a const handler written as %s", async (handler) => {
    const before = `const pay = ${handler};\nWhen('I pay', { tags: '@mobile' }, pay);`;
    const after = "// Payment handler\n" + before.replace("return 1", "return 3");
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    const id = `definition:${stepsFile}:3`;
    expect(report.changed.map((node) => node.id)).toEqual([id]);
    expect(report.handlers).toEqual([{ id, name: "pay", file: stepsFile, line: 2 }]);
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-1)?.line])).toEqual([
      ["Pay on mobile", 3],
    ]);
  });

  it.each([
    ["let binding", "let pay = () => { return 1; };\nGiven('I pay', pay);"],
    ["reassigned function", "function pay() { return 1; }\nfunction replace() { pay = other; }\nGiven('I pay', pay);"],
    ["duplicate functions", "function pay() { return 1; }\nfunction pay() { return 2; }\nGiven('I pay', pay);"],
    ["nested registration", "function pay() { return 1; }\nfunction register() {\n  Given('I pay', pay);\n}"],
    ["aliased handler", "const pay = () => { return 1; };\nconst alias = pay;\nGiven('I pay', alias);"],
    ["computed reference", "function pay() { return 1; }\nconst data = { [pay]: 1 };\nGiven('I pay', pay);"],
    ["shorthand reference", "function pay() { return 1; }\nconst data = { pay };\nGiven('I pay', pay);"],
  ])("warns when an edit to a %s cannot be mapped", async (_description, before) => {
    const after = before.replace("return 1", "return 3");
    const graph = await produce(methods, after);
    expect(graph.nodes.find(({ type, title }) => type === "Step definition" && title === "Given I pay")).toBeDefined();
    const report = analyzeImpact(graph, { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed).toEqual([]);
    expect(report.results).toEqual([]);
    expect(report.handlers).toBeUndefined();
    expect(report.warnings).toContain(`Some changed source in ${stepsFile} could not be mapped to the after graph.`);
  });

  it.each([
    ["const alias = pay;\n", ""],
    ["const data = { pay: 1 };\n", "const data = { paid: 1 };\n"],
  ])("keeps changes to unrelated source out of the handler diff", async (beforeSetup, afterSetup) => {
    const source = "function pay() { return 1; }\nGiven('I pay', pay);\nGiven('I get a refund', () => 2);";
    const before = beforeSetup + source;
    const after = afterSetup + source;
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed).toEqual([]);
    expect(report.handlers).toBeUndefined();
    expect(report.warnings).toEqual([`Some changed source in ${stepsFile} could not be mapped to the after graph.`]);
  });

  it("reports a new registration using an unchanged function", async () => {
    const before = "function pay() { return 1; }\nGiven('I get a refund', () => 2);";
    const after = `${before}\nGiven('I pay', pay);`;
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed.map(({ id }) => id)).toEqual([`definition:${stepsFile}:3`]);
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile"]);
    expect(report.handlers).toBeUndefined();
    expect(report.warnings).toEqual([]);
  });

  it("warns about unrelated declaration edits alongside a mapped handler edit", async () => {
    const before = "const pay = () => 1, retries = 2;\nGiven('I pay', pay);";
    const after = before.replace("=> 1", "=> 3").replace("retries = 2", "retries = 5");
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed.map(({ id }) => id)).toEqual([`definition:${stepsFile}:2`]);
    expect(report.warnings).toContain(`Some changed source in ${stepsFile} could not be mapped to the after graph.`);
  });

  it("rejects a handler mapping when both registrations share a graph line", async () => {
    const before = "const pay = () => 1;\nGiven('I pay', pay); Given('I get a refund', pay);";
    const after = before.replace("=> 1", "=> 3");
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed).toEqual([]);
    expect(report.handlers).toBeUndefined();
    expect(report.warnings).toContain(`Changed source in ${stepsFile} could not be attributed to a unique graph node.`);
  });

  it("rejects a handler mapping when the map has the registration at a stale line", async () => {
    const before = "const pay = () => 1;\nGiven('I pay', pay);";
    const after = "\n" + before.replace("=> 1", "=> 3");
    const report = analyzeImpact(await produce(methods, before), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed).toEqual([]);
    expect(report.handlers).toBeUndefined();
    expect(report.warnings).toContain(`Some changed source in ${stepsFile} could not be mapped to the after graph.`);
  });

  it("traces a large shared handler when only some of its registrations are mapped", async () => {
    const before = [
      `const pay = () => '${"x".repeat(180_000)}';`,
      "Given('I pay', pay);",
      "Then('I get a refund', pay);",
      ...Array.from({ length: 3000 }, (_, index) => `Given('Unmapped payment ${index}', pay);`),
    ].join("\n");
    const after = before.replace("'xxx", "'yxx");
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.handlers?.map(({ id }) => id)).toEqual([`definition:${stepsFile}:2`, `definition:${stepsFile}:3`]);
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile", "Refund"]);
    expect(report.warnings).toEqual([`Some changed source in ${stepsFile} could not be mapped to the after graph.`]);
  });

  it("reports a computed method edit when the producer cannot verify its caller", async () => {
    const before = methods.replace("pay()", "['pay']()");
    const after = before.replace("return 1", "return 3");
    const graph = await produce(after);
    expect(graph.nodes.filter(({ type }) => type === "Method")).toEqual([]);
    expect(analyzeImpact(graph, { changes: [{ file: methodsFile, before, after }] })).toMatchObject({
      changed: [], results: [], unresolved: { missing: 0 },
      warnings: [`Some changed source in ${methodsFile} could not be mapped to the after graph.`],
    });
  });

  it("reports ambiguity when registrations share one graph line", async () => {
    const before = "Given('I pay', () => 1); Given('I get a refund', () => 2);";
    const after = before.replace("() => 2", "() => 3");
    const graph = await produce(methods, after);
    expect(graph.nodes.filter(({ type }) => type === "Step definition").map(({ title }) => title)).toEqual(["Given I pay"]);
    expect(changedNodes(nodeIndex(graph), [{ file: stepsFile, before, after }])).toEqual({
      ids: [], warnings: [`Changed source in ${stepsFile} could not be attributed to a unique graph node.`],
      unresolvedChangedFiles: 1,
    });
  });

  it("attributes nested registration edits to their enclosing method and handler", async () => {
    const beforeMethods = methods.replace("return 1", "return When('audit payment', () => 1)");
    const afterMethods = beforeMethods.replace("() => 1", "() => 3");
    const beforeSteps = steps.replace("() => new Payments().refund()", [
      "() => {",
      "  new Payments().refund();",
      "  return Given('audit refund', () => 2);",
      "}",
    ].join("\n"));
    const afterSteps = beforeSteps.replace("() => 2", "() => 4");
    const index = nodeIndex(await produce(afterMethods, afterSteps));
    expect(changedNodes(index, [
      { file: methodsFile, before: beforeMethods, after: afterMethods },
      { file: stepsFile, before: beforeSteps, after: afterSteps },
    ])).toEqual({ ids: [`definition:${stepsFile}:3`, `method:${methodsFile}:1:24`], warnings: [], unresolvedChangedFiles: 0 });
    expect(index.get(`method:${methodsFile}:1:24`)?.title).toBe("Payments.pay");
    expect(index.get(`definition:${stepsFile}:3`)?.title).toBe("Given I get a refund");
  });

  it("warns when changed registration tags can omit a previous caller", async () => {
    const before = steps.replace("'I pay',", "'I pay', { tags: '@card' },");
    const after = before.replace("@card", "@mobile");
    const definitionId = `definition:${stepsFile}:2`;
    const original = bindImpactGraph(await produce(methods, before), "payments", "a".repeat(40));
    const previous = analyzeImpact(original, { source: original.source, changedNodeIds: [definitionId] });
    expect(previous.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card"]);
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report.changed.map(({ id }) => id)).toEqual([definitionId]);
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-1)?.id])).toEqual([
      ["Pay on mobile", definitionId],
    ]);
    expect(report.warnings).toContain(`Registration tags changed in ${stepsFile}. The after graph may omit former callers.`);
  });

  it("keeps a tagged override separate from its fallback when the method changes", async () => {
    const afterMethods = methods.replace("return 1", "return 3");
    const taggedSteps = `${steps}\nGiven('I pay', { tags: '@mobile' }, () => 2);`;
    const report = analyzeImpact(await produce(afterMethods, taggedSteps), {
      changes: [{ file: methodsFile, before: methods, after: afterMethods }],
    });
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.at(-2)?.line])).toEqual([
      ["Pay by card", 2],
    ]);
    expect(report.warnings).toEqual([]);
  });

  it("leaves repeated registration patterns unresolved when one body changes", async () => {
    const before = `${steps}\nGiven('I pay', () => 2);`;
    const after = before.replace("() => 2", "() => 3");
    const report = analyzeImpact(await produce(methods, after), { changes: [{ file: stepsFile, before, after }] });
    expect(report).toMatchObject({
      changed: [], results: [], unresolved: { ambiguous: 2, missing: 0 },
      warnings: [
        `Changed source in ${stepsFile} could not be attributed to a unique graph node.`,
        "Ambiguous step links were excluded from all paths.",
      ],
    });
  });

  it("resolves an edited regex registration to the producer's generic definition title", async () => {
    const before = steps.replace("'I pay'", "/^I (?:pay|settle)$/i");
    const after = before.replace("pay|settle", "pay|transfer");
    const index = nodeIndex(await produce(methods, after));
    const id = `definition:${stepsFile}:2`;
    expect(index.get(id)?.title).toBe("Given step definition");
    expect(changedNodes(index, [{ file: stepsFile, before, after }])).toEqual({
      ids: [id], warnings: [`Code was removed from ${stepsFile}. The after graph may omit its former callers.`],
      unresolvedChangedFiles: 1,
    });
  });

  it("applies shared factory tag changes to each affected registration", async () => {
    const before = [
      "import { createBdd } from 'playwright-bdd';",
      "const { Given } = createBdd(test, { tags: '@card' });",
      steps,
    ].join("\n");
    const after = before.replace("@card", "@mobile");
    const index = nodeIndex(await produce(methods, after));
    expect(changedNodes(index, [{ file: stepsFile, before, after }])).toEqual({
      ids: [`definition:${stepsFile}:4`, `definition:${stepsFile}:5`],
      unresolvedChangedFiles: 1,
      warnings: [
        `Registration tags changed in ${stepsFile}. The after graph may omit former callers.`,
        `Some changed source in ${stepsFile} could not be mapped to the after graph.`,
      ],
    });
  });
  it("does not attribute a generic definition to another regex on the same line", async () => {
    const before = "Given(/^I pay$/, () => Given(/^I get a refund$/, () => 1));";
    const after = before.replace("=> 1", "=> 2");
    const index = nodeIndex(await produce(methods, after));
    expect(index.get(`definition:${stepsFile}:1`)?.title).toBe("Given step definition");
    expect(changedNodes(index, [{ file: stepsFile, before, after }])).toEqual({
      ids: [], warnings: [`Changed source in ${stepsFile} could not be attributed to a unique graph node.`],
      unresolvedChangedFiles: 1,
    });
  });
});

describe("callers found through module boundaries", () => {
  it.each([
    ["a named re-export", { "pages/index.ts": "export { Payments } from './payments';" }],
    ["an aliased chain", {
      "pages/index.ts": "export { Client as Payments } from './clients';",
      "pages/clients.ts": "import { Payments as Local } from './payments';\nexport { Local as Client };",
    }],
  ])("traces a method edit to callers importing its class through %s", async (_name, barrels) => {
    const after = methods.replace("return 1", "return 3");
    const graph = await produce(after, steps.replace("../pages/payments", "../pages"), barrels);
    const report = analyzeImpact(graph, { changes: [{ file: methodsFile, before: methods, after }] });
    expect(report.changed).toMatchObject([{ type: "Method", title: "Payments.pay", file: methodsFile, line: 1 }]);
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile"]);
    expect(report.unresolvedCalls).toBeUndefined();
  });

  it("does not follow a cyclic class re-export", async () => {
    const graph = await produce(methods, steps.replace("../pages/payments", "../pages"), {
      "pages/index.ts": "export { Payments } from './other';", "pages/other.ts": "export { Payments } from './index';",
    });
    expect(graph.nodes.filter(({ type }) => type === "Method")).toEqual([]);
    expect(analyzeImpact(graph, { changes: [] }).unresolvedCalls).toMatchObject({ unclassifiedCalls: 4 });
  });

  it.each([
    ["re-exported by name", "export { createBdd } from 'playwright-bdd';", "createBdd"],
    ["imported and exported with an alias", "import { createBdd } from 'playwright-bdd';\nexport { createBdd as bdd };", "bdd"],
    ["exported from a module that imports the step file", [
      "import { other } from '../steps/payments';", "const { When } = other();", "export { createBdd } from 'playwright-bdd';",
    ].join("\n"), "createBdd"],
  ])("keeps the tags and named handler of a registration whose factory is %s", async (_name, shared, factory) => {
    const before = [
      `import { ${factory} } from '../support/bdd';`,
      "import { Payments } from '../pages/payments';",
      `const { Given } = ${factory}(test, { tags: '@mobile' });`,
      "function pay() { new Payments().pay(); }",
      "Given('I pay', pay);",
    ].join("\n");
    const after = methods.replace("return 1", "return 3");
    const report = analyzeImpact(await produce(after, before, { "support/bdd.ts": shared }), {
      changes: [{ file: methodsFile, before: methods, after }],
    });
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.map(({ type }) => type)])).toEqual([
      ["Pay on mobile", ["Scenario", "Step", "Step definition", "Handler", "Method"]],
    ]);
  });

  it.each([
    ["a decorator after export", "export @sealed class Payments { pay() { return 1; } refund() { return 2; } }"],
    ["an accessor field", "export class Payments { accessor total = 0; pay() { return 1; } refund() { return 2; } }"],
  ])("maps a class and registrations in a file with %s", async (_name, source) => {
    const before = `${source}\nGiven('I pay', () => new Payments().pay());`;
    const after = before.replace("return 1", "return 3");
    const report = analyzeImpact(await produce(after, "Given('I get a refund', () => 2);"), {
      changes: [{ file: methodsFile, before, after }],
    });
    expect(report.changed).toMatchObject([{ title: "Payments.pay", file: methodsFile, line: 1 }]);
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile"]);
    expect(report.warnings).toEqual([]);
  });

  it("maps an interpolated request with a static prefix and counts one without", async () => {
    const source = [
      "Given('I pay', async ({ request }) => {",
      "  await request.get(`/orders/${orderId}/items?expand=${fields}`);",
      "  await request.get(`https://shop.test/orders/order-${orderId}`);",
      "  await request.post(`/token/${secret}/verify`);",
      "  await request.get(`${base}/orders`);",
      "  await request.get(`https://${host}/orders`);",
      "});",
    ].join("\n");
    const graph = await produce(methods, source);
    const requests = graph.nodes.filter(({ type }) => type === "API request");
    expect(requests.map(({ title, line }) => [title, line])).toEqual([
      ["GET /orders/[...]/items", 2], ["GET /orders/[...]", 3], ["POST /token/[redacted]/verify", 4],
    ]);
    const bound = bindImpactGraph(graph, "payments", "a".repeat(40));
    const report = analyzeImpact(bound, { source: bound.source, changedNodeIds: [requests[0]!.id] });
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile"]);
    expect(report.unresolvedCalls).toEqual({ unclassifiedCalls: 2, skippedBodies: 0, uninspectedBodies: 0 });
    const search = (text: string) => analyzeImpact(graph, { requirements: [{ id: "AC", text }] }).results.length;
    expect(search("Dynamic pricing must apply to the basket")).toBe(0);
    expect(search("List the items in all orders")).toBe(2);
  });

  it("maps a step file that fits the budget after a large shared factory module", async () => {
    const padding = " ".repeat(5 * 1024 * 1024);
    const small = "import { bdd } from '../support/bdd';\nconst { Given } = bdd();\nGiven('I get a refund', () => {});";
    const graph = await produce(methods, small, {
      "steps/large.ts": `import { Payments } from '../pages/payments';\nGiven('I pay', () => new Payments().pay());${padding}`,
      "support/bdd.ts": `export { createBdd as bdd } from 'playwright-bdd';${padding}`,
    });
    expect(graph.nodes.filter(({ type }) => type === "Method").map(({ title }) => title)).toEqual(["Payments.pay"]);
  });

  it("counts the calls lost when a page object is past the parse budget", async () => {
    const oversized = methods + " ".repeat(8 * 1024 * 1024);
    const report = analyzeImpact(await produce(oversized), { changes: [] });
    // Each of the two definitions constructs the class and calls it.
    expect(report.unresolvedCalls).toMatchObject({ unclassifiedCalls: 4, skippedBodies: 0 });
  });
});

describe("source edits outside a mapped region", () => {
  const selfCall = "export class Payments { pay() { return 1; } refund() { return this.pay(); } }";

  it("warns when a sibling method reaches the changed method through this", async () => {
    const after = selfCall.replace("return 1", "return 3");
    const report = analyzeImpact(await produce(after), { changes: [{ file: methodsFile, before: selfCall, after }] });
    expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Pay by card", "Pay on mobile"]);
    expect(report.warnings).toEqual([
      `A changed method in ${methodsFile} is also used through this in its class. Callers of the methods using it may be missing.`,
    ]);
  });

  it.each([
    ["only the changed method refers to itself", "refund() { return 2; }"],
    ["this belongs to a nested function", "refund() { return function () { return this.pay(); }; }"],
    ["this belongs to a nested object or class", "refund() { return [{ run() { return this.pay(); } }, class { run() { return this.pay(); } }]; }"],
    ["this is the class itself", "static create() { return this.pay(); } refund() {}"],
  ])("does not warn when %s", async (_name, sibling) => {
    const before = `export class Payments { pay() { return this.pay; } ${sibling} }`;
    const after = before.replace("return this.pay", "return !this.pay");
    const report = analyzeImpact(await produce(after), { changes: [{ file: methodsFile, before, after }] });
    expect(report.changed).toMatchObject([{ title: "Payments.pay" }]);
    expect(report.warnings).toEqual([]);
  });

  it("selects every scenario in an edited feature file", async () => {
    const report = analyzeImpact(await produce(), {
      changes: [{ file: "payments.feature", before: "Feature: Old", after: "Feature: Payments" }],
    });
    expect(report.results.map(({ scenario, mapped, changePath }) => [scenario.title, mapped, changePath?.map(({ id }) => id)])).toEqual([
      ["Pay by card", true, ["scenario:payments.feature:3"]],
      ["Pay on mobile", true, ["scenario:payments.feature:6"]],
      ["Refund", true, ["scenario:payments.feature:8"]],
    ]);
    expect(report.warnings).toEqual([]);
  });

  it("gives one warning when changed paths and map paths have different roots", async () => {
    const afterMethods = methods.replace("return 1", "return 3");
    const afterSteps = steps.replace("new Payments().refund()", "new Payments().refund() + 1");
    const graph = await produce(afterMethods, afterSteps);
    const changes = (prefix: string) => ({ changes: [
      { file: `${prefix}${methodsFile}`, before: methods, after: afterMethods },
      { file: `${prefix}${stepsFile}`, before: steps, after: afterSteps },
    ] });
    const basis = (warnings: string[]) => warnings.filter(warning => warning.includes("same folder"));
    expect(basis(analyzeImpact(graph, changes("e2e/")).warnings)).toEqual([
      `No changed path matches the map, but e2e/${methodsFile} overlaps a mapped path. Use paths relative to the same folder.`,
    ]);
    expect(basis(analyzeImpact(graph, changes("")).warnings)).toEqual([]);
    expect(basis(analyzeImpact(graph, { changes: [{ file: "README.md", before: "a", after: "b" }] }).warnings)).toEqual([]);
    const app = "\nexport class Payments { settle() { return 1; } }";
    expect(basis(analyzeImpact(graph, { changes: [
      { file: `src/${methodsFile}`, before: app, after: app.replace("return 1", "return 2") },
    ] }).warnings)).toEqual([]);
  });

  const imports = "import { fee, tax } from './fees';\nimport { audit } from './audit';";
  const unmapped = `Some changed source in ${methodsFile} could not be mapped to the after graph.`;

  it.each([
    ["methods", methods, "export class Payments { refund() { return 2; } pay() { return 1; } }"],
    ["registrations", `${methods}\nGiven('one', () => 1);\nGiven('two', () => 2);`, `${methods}\nGiven('two', () => 2);\nGiven('one', () => 1);`],
    ["imports around a side-effect import", `import './env';\n${imports}\n${methods}`,
      `import './env';\n${imports.split("\n").reverse().join("\n")}\n${methods}`],
    ["imports", `${imports}\n${methods}`, `import { audit } from './audit';\nimport { tax, fee } from './fees';\n${methods}`],
  ])("ignores a pure reorder of %s", async (_name, before, after) => {
    const report = analyzeImpact(await produce(after), { changes: [{ file: methodsFile, before, after }] });
    expect(report.changed).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it.each(["import type { Fee } from './fees';", "import { type Fee } from './fees';"])("ignores the added import `%s`", async (added) => {
    const after = `${added}\n${methods}`;
    const report = analyzeImpact(await produce(after), { changes: [{ file: methodsFile, before: methods, after }] });
    expect(report.warnings).toEqual([]);
  });

  it("maps only the edited method when the class is also reordered", async () => {
    const after = "export class Payments { refund() { return 2; } pay() { return 3; } }";
    const report = analyzeImpact(await produce(after), { changes: [{ file: methodsFile, before: methods, after }] });
    expect(report.changed).toMatchObject([{ title: "Payments.pay" }]);
    expect(report.warnings).toEqual([]);
  });

  it.each([
    ["an import source", imports, imports.replace("./fees", "./old-fees")],
    ["an imported name", imports, imports.replace("fee,", "fees as fee,")],
    ["the number of imports", imports, imports.split("\n")[0]!],
    ["a side-effect import that moves past another import", "import 'dotenv/config';\nimport { config } from './config';",
      "import { config } from './config';\nimport 'dotenv/config';"],
    ["the order of side-effect imports", "import './one';\nimport './two';", "import './two';\nimport './one';"],
    ["the order of other statements", "start();\nstop();", "stop();\nstart();"],
  ])("still warns about a change to %s", async (_name, before, after) => {
    const report = analyzeImpact(await produce(`${after}\n${methods}`), {
      changes: [{ file: methodsFile, before: `${before}\n${methods}`, after: `${after}\n${methods}` }],
    });
    expect(report.warnings).toEqual([unmapped]);
  });
});
