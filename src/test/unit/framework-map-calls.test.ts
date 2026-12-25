import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addFrameworkCalls, frameworkSourceInspector } from "../../framework-map/calls";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { FeatureParser } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import { StepResolver } from "../../providers/step-resolver";
import type { MapGraph, MapNode } from "../../webview/framework-map-protocol";

const root = path.resolve("sample-workspace");
const stepsFile = "steps/checkout.steps.ts";
const pageFile = "pages/checkout.page.ts";

function produce(steps: string, featureSteps: string[]): MapGraph {
  const feature = FeatureParser.create().parseFeatureContent(
    ["Feature: Checkout", "  Scenario: Pay", ...featureSteps].join("\n"), { captureStepLocations: true },
  )!;
  const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
  const definitions = extractStepDefsFromSource(steps).map((def) => ({ ...def, filePath: path.join(root, stepsFile) }));
  return buildFrameworkGraph(root, scenarios, definitions, new StepResolver());
}

const outgoing = (graph: MapGraph, node: MapNode) => graph.edges
  .filter((edge) => edge.from === node.id)
  .map((edge) => graph.nodes.find((target) => target.id === edge.to)!);

describe("addFrameworkCalls", () => {
  it("links the parsed step definitions to the methods and request sources they call", async () => {
    const steps = [
      "import { Checkout as CheckoutPage } from '../pages/checkout.page.js';",
      "const shared = new CheckoutPage();",
      "class LocalCheckout {",
      "  finish() {}",
      "}",
      "When('I check out', async ({ request }) => {",
      "  const checkout = new CheckoutPage();",
      "  await checkout.submit();",
      "  await new CheckoutPage().submit();",
      "  await new LocalCheckout().finish();",
      "  await request.get('https://customer:password@service.test/orders?token=abc123#secret');",
      "});",
      "Then('I confirm payment', async () => await shared.submit());",
    ].join("\n");
    const page = [
      "export class Checkout {",
      "  async submit() {",
      "    await this.request.post(`/payments`, { data: { privateKey: 'test-key' } });",
      "  }",
      "}",
    ].join("\n");
    const graph = produce(steps, ["    When I check out", "    Then I confirm payment"]);
    const files: Record<string, string> = { [stepsFile]: steps, [pageFile]: page };
    const read = vi.fn(async (file: string) => files[file]);
    await addFrameworkCalls(graph, read);

    const [when, then] = graph.nodes.filter(({ type }) => type === "Step definition");
    const linked = outgoing(graph, when!);
    expect(linked.map(({ title, type, file, line }) => [title, type, file, line])).toEqual([
      ["Checkout.submit", "Method", pageFile, 2],
      ["LocalCheckout.finish", "Method", stepsFile, 4],
      ["GET /orders", "API request", stepsFile, 11],
    ]);
    expect(outgoing(graph, then!)).toEqual([linked[0]]);
    expect(outgoing(graph, linked[0]!)).toMatchObject([{ title: "POST /payments", type: "API request", file: pageFile, line: 3 }]);
    expect(read.mock.calls.filter(([file]) => file === pageFile)).toHaveLength(1);
    expect(JSON.stringify(graph)).not.toMatch(/customer:password|service\.test|abc123|test-key/);
  });

  it("skips ambiguous imports, shadowed receivers, and dynamic routes", async () => {
    const steps = [
      "import { Checkout } from '../pages/checkout';",
      "import { Outside } from '../../../outside';",
      "import { Invalid } from './invalid';",
      "const shared = new Checkout();",
      "class Local { submit() {} }",
      "When('I check out', async ({ shared, request: api }) => {",
      "  const local = new Local();",
      "  { const local = somethingElse(); local.submit(); }",
      "  await shared.submit();",
      "  await new Checkout().submit();",
      "  await new Outside().submit();",
      "  await new Invalid().submit();",
      "  await api.get(`/orders/${example}`);",
      "  await api.get('/%74oken/known-value/verify');",
      "  const request = someOtherClient();",
      "  await request.get('/local');",
      "});",
    ].join("\n");
    const files: Record<string, string> = {
      [stepsFile]: steps,
      "pages/checkout.ts": "export class Checkout { submit() {} }",
      "pages/checkout.js": "export class Checkout { submit() {} }",
      "steps/invalid.ts": "export class Invalid { submit() {",
    };
    const graph = produce(steps, ["    When I check out"]);
    const read = vi.fn(async (file: string) => files[file]);
    await addFrameworkCalls(graph, read);
    expect(graph.nodes.filter(({ type }) => type === "Method")).toEqual([]);
    expect(graph.nodes.filter(({ type }) => type === "API request")).toMatchObject([
      { title: "GET /token/[redacted]/verify", file: stepsFile, line: 14 },
    ]);
    expect(read.mock.calls.some(([file]) => file.includes("outside"))).toBe(false);
  });

  it("leaves definitions unresolved when a handler or member cannot be tied to its source", async () => {
    const steps = [
      "class Checkout {",
      "  submit() {}",
      "  submit = () => {};",
      "  confirm() {}",
      "}",
      "When('I check out', () => new Checkout().submit());",
      "Then('I confirm payment', localHandler); Then('something else', () => new Checkout().confirm());",
    ].join("\n");
    const graph = produce(steps, ["    When I check out", "    Then I confirm payment"]);
    await addFrameworkCalls(graph, async (file) => (file === stepsFile ? steps : undefined));
    const stepDefinitions = graph.nodes.filter((node) => node.type === "Step definition");
    expect(stepDefinitions.map(({ line }) => line)).toEqual([6, 7]);
    expect(stepDefinitions.flatMap((node) => outgoing(graph, node))).toEqual([]);
  });

  it("rejects a partial graph when a required registration file cannot be parsed", async () => {
    const valid = "Given('a basket', handler); @decorate class Foo {}";
    const registered = frameworkSourceInspector(async () => valid);
    expect(await registered.registrations("steps.ts", extractStepDefsFromSource(valid))).toHaveLength(1);
    const text = "Given('a basket', handler); const broken = ;";
    const code = frameworkSourceInspector(async () => text);
    await expect(code.registrations("steps.ts", extractStepDefsFromSource(text))).rejects.toThrow("could not parse");
  });

  it("retains named callbacks and validates registration lines against syntax", async () => {
    const steps = [
      "/*",
      "Given('a false comment', handler);",
      "*/",
      "const data = `",
      "Given('a false template', handler);",
      "`;",
      "function handler() {}",
      "Given('a named callback', handler);",
      "Then('an inline callback', () => {});",
    ].join("\n");
    const code = frameworkSourceInspector(async () => steps);
    const extracted = extractStepDefsFromSource(steps);
    expect(extracted.map((def) => def.pattern)).toEqual([
      "a false comment", "a false template", "a named callback", "an inline callback",
    ]);
    const checked = await code.registrations(stepsFile, extracted);
    expect(checked.map((def) => [def.pattern, def.line + 1])).toEqual([
      ["a named callback", 8], ["an inline callback", 9],
    ]);
  });
});
