import * as path from "node:path";
import { parse } from "@babel/parser";
import { describe, expect, it, vi } from "vitest";
import { addFrameworkCalls, frameworkSourceInspector, frameworkSourceRegions } from "../../framework-map/calls";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { FeatureParser } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import type { MapGraph, MapNode } from "../../webview/framework-map-protocol";

const root = path.resolve("sample-workspace");
const stepsFile = "steps/checkout.steps.ts";
const pageFile = "pages/checkout.page.ts";

async function produce(steps: string, featureSteps: string[]): Promise<MapGraph> {
  const feature = FeatureParser.create().parseFeatureContent(
    ["Feature: Checkout", "  Scenario: Pay", ...featureSteps].join("\n"), { captureStepLocations: true },
  )!;
  const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
  const inspector = frameworkSourceInspector(async () => steps);
  const definitions = (await inspector.registrations(stepsFile, extractStepDefsFromSource(steps)))
    .map((def) => ({ ...def, filePath: path.join(root, stepsFile) }));
  return buildFrameworkGraph(root, scenarios, definitions);
}

const outgoing = (graph: MapGraph, node: MapNode) => graph.edges
  .filter((edge) => edge.from === node.id)
  .map((edge) => graph.nodes.find((target) => target.id === edge.to)!);

describe("addFrameworkCalls", () => {
  it("links the parsed step definitions to the methods and request sources they call", async () => {
    const steps = [
      "import { Checkout as CheckoutPage } from '../pages/checkout.page.js';",
      "const shared = new CheckoutPage();",
      "class LocalCheckout { constructor() {}",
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
    const graph = await produce(steps, ["    When I check out", "    Then I confirm payment"]);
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
    expect(when?.callGaps).toBeUndefined();
    expect(then?.callGaps).toBeUndefined();
    expect(outgoing(graph, linked[0]!)).toMatchObject([{ title: "POST /payments", type: "API request", file: pageFile, line: 3 }]);
    expect(read.mock.calls.filter(([file]) => file === pageFile)).toHaveLength(1);
    expect(JSON.stringify(graph)).not.toMatch(/customer:password|service\.test|abc123|test-key/);
  });

  it("skips ambiguous imports and shadowed receivers and marks the dynamic part of a route", async () => {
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
    const graph = await produce(steps, ["    When I check out"]);
    const read = vi.fn(async (file: string) => files[file]);
    await addFrameworkCalls(graph, read);
    expect(graph.nodes.filter(({ type }) => type === "Method")).toEqual([]);
    expect(graph.nodes.filter(({ type }) => type === "API request")).toMatchObject([
      { title: "GET /orders/[...]", file: stepsFile, line: 13 },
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
    const graph = await produce(steps, ["    When I check out", "    Then I confirm payment"]);
    await addFrameworkCalls(graph, async (file) => (file === stepsFile ? steps : undefined));
    const stepDefinitions = graph.nodes.filter((node) => node.type === "Step definition");
    expect(stepDefinitions.map(({ line }) => line)).toEqual([6, 7]);
    expect(stepDefinitions.flatMap((node) => outgoing(graph, node))).toEqual([]);
  });

  it("distinguishes absent keyword settings from a config that failed to parse", async () => {
    const names = ["playwright.config.ts"];
    await expect(frameworkSourceInspector(async () => undefined).setupSources(names, async () => [])).resolves.toMatchObject({ matchKeywords: false });
    await expect(frameworkSourceInspector(async () => "const broken = ;").setupSources(names, async () => [])).rejects.toThrow("Playwright config");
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

it("follows named exports and unshadowed request fixtures without inventing dynamic calls", async () => {
  const steps = [
    "import { Payment as Checkout } from '../pages/checkout';",
    "import { Default } from '../pages/default.mjs';",
    "import { Settings } from '../pages/settings.cts';",
    "import { Remote } from 'outside';",
    "import { Flags } from './flags.ts?debug';",
    "class Computed { [dynamic]() {} submit() {} }",
    "class Local { 'send'() {} static reset() {} }",
    "When('I check out', async function submit({request: api, ...rest}, [, unused = 0]) {",
    "  const local = new Local();",
    "  const names = [unused];",
    "  local.send(); local.send();",
    "  new Checkout().submit(); new Checkout().submit();",
    "  new Default().submit(); new Settings().submit();",
    "  new Remote().submit(); new Flags().submit(); new Computed().submit();",
    "  local.reset();",
    "  future.send();",
    "  const future = new Local();",
    "  try { throw 0; } catch (shared) { shared.submit(); }",
    "  function helper() { api.delete('/nested'); }",
    "  const alias = { request: () => api.head('/hidden') };",
    "  api['post']('/dynamic-method');",
    "  await api.get('ftp://example.test/private');",
    "  await api.get('/bad/%ZZ');",
    "  await api.get('');",
    "  await api.get('/payments/%E2%98%83/abcdefghijklmnopqrstuvwxyz');",
    "});",
  ].join("\n");
  const files = new Map([
    [stepsFile, steps],
    ["pages/checkout/index.ts", "class Card { submit() {} }\nexport { Card as Payment };"],
    ["pages/default.mts", "export default class Default { submit() {} }"],
    ["pages/settings.cts", "export let Settings = makeSettings();"],
  ]);
  const graph = await produce(steps, ["    When I check out"]);
  await addFrameworkCalls(graph, async (file) => files.get(file));
  const definition = graph.nodes.find(({ type }) => type === "Step definition")!;
  expect(outgoing(graph, definition).map(({ title, file, line }) => [title, file, line])).toEqual([
    ["Local.send", stepsFile, 7],
    ["Card.submit", "pages/checkout/index.ts", 1],
    ["GET /payments/[redacted]/[redacted]", stepsFile, 25],
  ]);
});

it("follows an imported local name re-exported from a directory module", async () => {
  const steps = "import { forward as run } from './helpers';\nWhen('I check out', run);";
  const graph = await produce(steps, ["    When I check out"]);
  const files = new Map([
    [stepsFile, steps],
    ["steps/helpers/index.ts", "import { invoke as local } from './payment';\nexport { local as forward };"],
    ["steps/helpers/payment.ts", "const pay = function named() {};\nexport { pay as invoke };"],
  ]);
  await addFrameworkCalls(graph, async (file) => files.get(file));
  expect(outgoing(graph, graph.nodes.find(({ type }) => type === "Step definition")!)).toEqual([
    { type: "Handler", id: "handler:steps/helpers/payment.ts:1:6", title: "pay", file: "steps/helpers/payment.ts", line: 1 },
  ]);
});

describe("imported handler evidence", () => {
  const direct = "import { run } from './helper';\nWhen('I check out', run);";
  const exported = "export function run() {}";

  it.each([
    ["type-only import", direct.replace("import", "import type"), { "steps/helper.ts": exported }],
    ["type-only re-export", direct, { "steps/helper.ts": "export type { run } from './target';", "steps/target.ts": exported }],
    ["star re-export", direct, { "steps/helper.ts": "export * from './target';", "steps/target.ts": exported }],
    ["cyclic re-export", direct, {
      "steps/helper.ts": "export { other as run } from './target';",
      "steps/target.ts": "export { run as other } from './helper';",
    }],
    ["ambiguous path", direct, { "steps/helper.ts": exported, "steps/helper.js": exported }],
    ["shadowed import", `${direct}\nfunction outside(run) {}`, { "steps/helper.ts": exported }],
    ["reassigned import", `${direct}\nrun = other;`, { "steps/helper.ts": exported }],
    ["reassigned export", direct, { "steps/helper.ts": `${exported}\nrun = other;` }],
    ["dynamic binding", direct, { "steps/helper.ts": "export const run = makeHandler();" }],
    ["dynamic import", "const { run } = await import('./helper');\nWhen('I check out', run);", { "steps/helper.ts": exported }],
    ["nested registration", "import { run } from './helper';\n{\n  When('I check out', run);\n}", { "steps/helper.ts": exported }],
    ["shadowed registration", `const When = other;\n${direct}`, { "steps/helper.ts": exported }],
    ["hoisted block binding", `if (enabled) { var When = other; }\n${direct}`, { "steps/helper.ts": exported }],
    ["hoisted loop binding", `for (var When of others) {}\n${direct}`, { "steps/helper.ts": exported }],
    ["import-equals registration binding", `import When = require('./other');\n${direct}`, { "steps/helper.ts": exported }],
    ["enum registration binding", `enum When { First }\n${direct}`, { "steps/helper.ts": exported }],
    ["reassigned registration", `When = other;\n${direct}`, { "steps/helper.ts": exported }],
    ["destructured registration assignment", `({ value: [When] } = other);\n${direct}`, { "steps/helper.ts": exported }],
    ["import and const collision", `${direct}\nconst run = () => {};`, { "steps/helper.ts": exported }],
    ["import and function collision", `${direct}\nfunction run() {}`, { "steps/helper.ts": exported }],
    ["intermediary re-export collision", direct, {
      "steps/helper.ts": "import { run } from './target';\nconst run = () => {};\nexport { run };",
      "steps/target.ts": exported,
    }],
    ["workspace escape", direct.replace("./helper", "../../outside"), { "../outside.ts": exported }],
  ])("omits the edge for %s", async (_case, steps, helperFiles) => {
    const graph = await produce(steps, ["    When I check out"]);
    const files: Record<string, string> = { [stepsFile]: steps, ...helperFiles };
    const read = vi.fn(async (file: string) => files[file]);
    await addFrameworkCalls(graph, read);
    expect(graph.nodes.filter(({ type }) => type === "Step definition")).toHaveLength(1);
    expect(graph.nodes.filter(({ type }) => type === "Handler" || type === "Method" || type === "API request")).toEqual([]);
    expect(read.mock.calls.some(([file]) => file.includes("outside"))).toBe(false);
  });

  it("preserves the global registration beside a function-scoped var", async () => {
    const steps = `function separate() { var When = other; }\n${direct}`;
    const graph = await produce(steps, ["    When I check out"]);
    const files = new Map([[stepsFile, steps], ["steps/helper.ts", exported]]);
    await addFrameworkCalls(graph, async (file) => files.get(file));
    expect(outgoing(graph, graph.nodes.find(({ type }) => type === "Step definition")!)).toMatchObject([
      { type: "Handler", title: "run", file: "steps/helper.ts", line: 1 },
    ]);
  });

  it("keeps original coordinates for a typed arrow and its calls in a CRLF module", async () => {
    const graph = await produce(direct, ["    When I check out"]);
    const arrow = "/* 🚚 */ export const run = async ({ request: api }: Fixtures) => { await new Delivery().submit(); api.get('/%74oken/value?private=1'); };";
    const files = new Map([
      [stepsFile, direct],
      ["steps/helper.ts", [
        "class Delivery { submit() { this.request.post('/shipments'); } }",
        arrow,
        "",
      ].join("\r\n")],
    ]);
    await addFrameworkCalls(graph, async (file) => files.get(file));
    const handler = graph.nodes.find(({ type }) => type === "Handler")!;
    expect(handler.id).toBe(`handler:steps/helper.ts:2:${arrow.indexOf("run")}`);
    expect(outgoing(graph, handler)).toMatchObject([
      { type: "Method", title: "Delivery.submit", file: "steps/helper.ts", line: 1 },
      { type: "API request", id: `request:steps/helper.ts:2:${arrow.indexOf("api.get")}`,
        title: "GET /token/[redacted]", file: "steps/helper.ts", line: 2 },
    ]);
  });

  it.each([
    ["fixture binding", "", "request = replacement; request.get('/fake');", []],
    ["destructured fixture binding", "", "({ request } = replacement); request.get('/fake');", []],
    ["fixture member", "", "request['get'] = replacement; request.get('/fake');", []],
    ["instance method", "", "const client = new Client(); client.ship = replacement; client.ship();", []],
    ["destructured instance method", "", "const client = new Client(); ({ ship: client.ship } = replacement); client.ship();", []],
    ["enclosing prototype", "Client.prototype.ship = replacement;", "new Client().ship();", []],
    ["enclosing class binding", "Client = Replacement;", "new Client().ship();", []],
    ["enclosing instance", "const client = new Client(); client.ship = replacement;", "client.ship();", []],
    ["block enum shadow", "", "{ enum Client { Ship }; new Client().ship(); }", []],
    ["unrelated member", "const client = new Client(); client.id = 3;", "client.ship();", ["Client.ship", "POST /paid"]],
    ["unrelated block binding", "{ let Client = Replacement; Client.prototype.ship = replacement; }",
      "new Client().ship();", ["Client.ship", "POST /paid"]],
    ["unrelated nested callback", "", "const f = (request) => { request = replacement; }; request.get('/valid');", ["GET /valid"]],
  ])("checks %s before following calls from an imported handler", async (_name, setup, body, titles) => {
    const code = [
      "class Client { ship() { this.request.post('/paid'); } }",
      setup,
      `export function run({ request }) { ${body} }`,
    ].join("\n");
    const files = new Map([[stepsFile, direct], ["steps/helper.ts", code]]);
    const graph = await produce(direct, ["    When I check out"]);
    await addFrameworkCalls(graph, async (file) => files.get(file));
    expect(graph.nodes.filter(({ type }) => type === "Handler")).toHaveLength(1);
    expect(graph.nodes.filter(({ type }) => type === "Method" || type === "API request").map(({ title }) => title)).toEqual(titles);
  });

  it("excludes a method overridden by the imported class constructor", async () => {
    const graph = await produce(direct, ["    When I check out"]);
    const files = new Map([
      [stepsFile, direct],
      ["steps/helper.ts", "import { Client } from './client';\nexport function run() { new Client().ship(); }"],
      ["steps/client.ts", "export class Client { constructor(r) { this.ship = r.ship; } ship() {} }"],
    ]);
    await addFrameworkCalls(graph, async (file) => files.get(file));
    expect(graph.nodes.filter(({ type }) => type === "Handler").map(({ title }) => title)).toEqual(["run"]);
    expect(graph.nodes.filter(({ type }) => type === "Method")).toEqual([]);
  });

  it.each([
    ["this.request = request;", "", ["POST /shipments"]],
    ["request = replacement; this.request = request;", "", []],
    ["this.request = request; this.request = replacement;", "", []],
    ["this.request = request;", "this.request = replacement;", []],
  ])("checks constructor injection in `%s` and later writes in `%s`", async (initialization, mutation, titles) => {
    const files = new Map([
      [stepsFile, direct],
      ["steps/helper.ts", "import { Client } from './client';\nexport function run({ request }) { new Client(request).ship(); }"],
      ["steps/client.ts", [
        "export class Client {",
        `  constructor(request) { ${initialization} }`,
        `  ship() { ${mutation} this.request.post('/shipments'); }`,
        "}",
      ].join("\n")],
    ]);
    const graph = await produce(direct, ["    When I check out"]);
    await addFrameworkCalls(graph, async (file) => files.get(file));
    expect(graph.nodes.filter(({ type }) => type === "Method").map(({ title }) => title)).toEqual(["Client.ship"]);
    expect(graph.nodes.filter(({ type }) => type === "API request").map(({ title }) => title)).toEqual(titles);
  });
});

it("checks static Cucumber registration options and rejects ambiguous or dynamic registrations", async () => {
  const source = [
    "import { createBdd } from 'playwright-bdd';",
    "const { Given } = createBdd(undefined, { 'tags': `@card` });",
    "const { When } = createBdd(undefined, null);",
    "const { Then } = createBdd(...args);",
    "Given('static tags', { tags: `@visa` }, () => {});",
    "Given('option absent', { unrelated: false }, () => {});",
    "Given('ambiguous spread', { tags: '@a', ...another }, () => {});",
    "Given('computed options', { tags: '@a', [key]: dynamic }, () => {});",
    "Given('method option', { tags() {} }, () => {});",
    "Given('null handler', null);",
    "Given('undefined handler', undefined);",
    "Given('too many arguments', {}, () => {}, extra);",
    "Given('dynamic options', options, () => {});",
    "When(/^a card$/i, () => {});",
    "Then('dynamic factory', () => {});",
  ].join("\n");
  const inspector = frameworkSourceInspector(async () => source);
  const registrations = await inspector.registrations(stepsFile, extractStepDefsFromSource(source));
  expect(registrations).toEqual([
    { keyword: "Given", pattern: "static tags", isRegex: false, line: 4, defaultTags: "@card", tags: "@visa" },
    { keyword: "Given", pattern: "option absent", isRegex: false, line: 5, defaultTags: "@card" },
    { keyword: "When", pattern: "^a card$", isRegex: true, line: 13, flags: "i" },
  ]);
});

it("rejects a scan before a Visa-only factory can lose its tag at the code read limit", async () => {
  const steps = [
    "import { sharedBdd } from './factory';",
    "const { When } = sharedBdd(undefined, { tags: '@visa' });",
    "When('I pay', () => {});",
  ].join("\n");
  const definitions = extractStepDefsFromSource(steps);
  const factoryFile = "steps/factory.ts";
  const files = new Map([
    [stepsFile, steps],
    [factoryFile, "export { createBdd as sharedBdd } from 'playwright-bdd';"],
    ["playwright.config.ts", "import { defineBddConfig } from 'playwright-bdd'; defineBddConfig({ matchKeywords: true, steps: [] });"],
  ]);
  const healthy = frameworkSourceInspector(async (file) => files.get(file));
  const mappedDefinitions = (await healthy.registrations(stepsFile, definitions))
    .map((definition) => ({ ...definition, filePath: path.join(root, stepsFile) }));
  const feature = FeatureParser.create().parseFeatureContent([
    "Feature: Checkout",
    "  @visa", "  Scenario: Visa payment", "    When I pay",
    "  @amex", "  Scenario: Amex payment", "    When I pay",
  ].join("\n"), { captureStepLocations: true })!;
  const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "pay.feature") }));
  const graph = buildFrameworkGraph(root, scenarios, mappedDefinitions);
  expect(graph.edges.filter(({ to }) => to === `definition:${stepsFile}:3`)).toEqual([
    { from: "step:pay.feature:3:4", to: `definition:${stepsFile}:3` },
  ]);

  // Each extensionless import probes twelve candidate paths and each step file needs one read.
  for (let index = 0; index < 923; index++) {
    const extension = index === 922 ? ".ts" : "";
    files.set(`padding-${index}.steps.ts`, steps.replace("./factory", `./missing-${index}${extension}`));
  }
  const read = vi.fn(async (file: string) => files.get(file));
  const bounded = frameworkSourceInspector(read);
  for (let index = 0; index < 923; index++) {
    await bounded.registrations(`padding-${index}.steps.ts`, definitions);
  }
  await expect(bounded.registrations(stepsFile, definitions))
    .rejects.toThrow("Framework Map exceeds the code inspection limit.");
  expect(read.mock.calls.some(([file]) => file === factoryFile)).toBe(false);
  expect((await bounded.setupSources(["playwright.config.ts"], async () => [])).matchKeywords).toBe(true);
});

it("rechecks a shared step factory previously unavailable during optional setup inspection", async () => {
  const steps = [
    "import { sharedBdd } from './factory.ts';",
    "const { When } = sharedBdd(undefined, { tags: '@visa' });",
    "When('I pay', () => {});",
  ].join("\n");
  const factoryFile = "steps/factory.ts";
  const files = new Map([
    [stepsFile, steps],
    ["playwright.config.ts", `import { defineBddConfig } from 'playwright-bdd'; defineBddConfig({ steps: ['${stepsFile}'] });`],
  ]);
  const read = vi.fn(async (file: string, required?: "source" | "config") => {
    if (file === factoryFile) {return required ? "export { createBdd as sharedBdd } from 'playwright-bdd';" : null;}
    return files.get(file);
  });
  const inspector = frameworkSourceInspector(read);
  await inspector.setupSources(["playwright.config.ts"], async () => [stepsFile]);
  expect(await inspector.registrations(stepsFile, extractStepDefsFromSource(steps)))
    .toMatchObject([{ pattern: "I pay", defaultTags: "@visa" }]);
  expect(read.mock.calls.filter(([file]) => file === factoryFile)).toEqual([[factoryFile, undefined], [factoryFile, "source"]]);
});

it.each([
  "const { Given: When } = bdd();",
  "const { When } = bdd(undefined, options);",
])("requires inspection of an unavailable shared step factory for %s", async (binding) => {
  const steps = ["import { bdd } from './factory.ts';", binding, "When('I pay', () => {});"].join("\n");
  const inspector = frameworkSourceInspector(async (file) => file === stepsFile ? steps : null);
  await expect(inspector.registrations(stepsFile, extractStepDefsFromSource(steps)))
    .rejects.toThrow("Framework Map could not read a shared step factory.");
});

it.each(["{ testMode: true }", "{ tags: '' }"])("keeps a plain registration with unavailable factory options %s", async (options) => {
  const steps = ["import { bdd } from './factory.ts';", `const { When } = bdd(undefined, ${options});`, "When('I pay', () => {});"].join("\n");
  const inspector = frameworkSourceInspector(async (file) => file === stepsFile ? steps : null);
  expect(await inspector.registrations(stepsFile, extractStepDefsFromSource(steps)))
    .toEqual([{ keyword: "When", line: 2, pattern: "I pay", isRegex: false }]);
});

it("recognizes unique named handlers for comparing changes but leaves shared references and pre-declaration uses unverified", () => {
  const text = [
    "function handler() { return 1; }",
    "const submit = function named() { return 2; };",
    "Given('a basket', handler);",
    "When('a payment', submit);",
    "const value = { 'submit': 3 };",
    "value?.submit;",
    "Then('late confirmation', later);",
    "const later = () => true;",
    "const shared = () => true;",
    "Then('shared confirmation', shared); Then('another confirmation', shared);",
    "const unrelated = { shared };",
    "class Checkout { 'submit'() { return 1; } get count() { return 2; } }",
  ].join("\n");
  const regions = frameworkSourceRegions(stepsFile, text, parse);
  expect(regions.steps.map(({ definition, namedHandler, uniqueAtLine }) =>
    [definition.pattern, namedHandler?.line, namedHandler?.verified, uniqueAtLine])).toEqual(expect.arrayContaining([
    ["a basket", 1, true, true], ["a payment", 2, true, true], ["late confirmation", 8, false, true],
    ["shared confirmation", 9, false, false], ["another confirmation", 9, false, false],
  ]));
  expect(regions.methods.map(({ site }) => [site.title, site.line])).toEqual([["Checkout.submit", 12]]);
  const dynamic = frameworkSourceRegions("dynamic.cjs", "function load() {}\nGiven('load data', load);\neval(source);", parse);
  expect(dynamic.steps[0]?.namedHandler?.verified).toBe(false);
});

it("honors config precedence and rejects required registration files above the inspection budget", async () => {
  const files = new Map([
    ["playwright.config.ts", [
      "export const { defineBddConfig } = require('playwright-bdd');",
      "const testDir = defineBddConfig({ 'matchKeywords': true });",
      "export default { testDir };",
    ].join("\n")],
    ["playwright.config.js", "import { defineBddConfig } from 'playwright-bdd'; defineBddConfig({ matchKeywords: false });"],
  ]);
  const inspector = frameworkSourceInspector(async (file) => files.get(file));
  expect((await inspector.setupSources(["playwright.config.ts", "playwright.config.js"], async () => [])).matchKeywords).toBe(true);
  expect((await inspector.setupSources(["playwright.config.js", "playwright.config.ts"], async () => [])).matchKeywords).toBe(false);
  expect(await inspector.registrations("missing.ts", [])).toEqual([]);

  const large = "Given('a basket', () => {});" + " ".repeat(8 * 1024 * 1024);
  const bounded = frameworkSourceInspector(async () => large);
  await expect(bounded.registrations(stepsFile, extractStepDefsFromSource(large.slice(0, 28))))
    .rejects.toThrow("Framework Map exceeds the code inspection limit.");
});

it("uses a handler-local class and follows a directory import without following a constructor from a namespace", async () => {
  const steps = [
    "import { Checkout } from './';",
    "import * as pages from '../pages/checkout.page.ts';",
    "When('I check out', ({ request: api = fallback, ...rest }, ...args) => {",
    "  class Local { submit() {} }",
    "  const local = new Local();",
    "  const runtime = new pages.Checkout();",
    "  local.submit(); new Local().submit();",
    "  runtime.submit();",
    "  new Checkout().submit();",
    "  { function adjust() {} class Hidden {} new Hidden(); }",
    "  api.get('/fallback');",
    "});",
  ].join("\n");
  const files = new Map([
    [stepsFile, steps],
    ["steps/index.ts", "export class Checkout { submit() {} }"],
    [pageFile, "export class Checkout { submit() {} }"],
  ]);
  const graph = await produce(steps, ["    When I check out"]);
  await addFrameworkCalls(graph, async file => files.get(file));
  const definition = graph.nodes.find(({ type }) => type === "Step definition")!;
  expect(outgoing(graph, definition).map(({ title, file, line }) => [title, file, line])).toEqual([
    ["Local.submit", stepsFile, 4], ["Checkout.submit", "steps/index.ts", 1],
  ]);
});

it("does not link a registration whose factory keyword or required module cannot be verified", async () => {
  const steps = [
    "import { createBdd } from 'playwright-bdd';",
    "const { Given: When } = createBdd();",
    "const { Then } = createBdd(test, dynamicOptions);",
    "When('wrong keyword', handler);",
    "Then('dynamic tags', handler);",
    "Given('the checkout', () => {});",
  ].join("\n");
  const inspector = frameworkSourceInspector(async (file) => file === stepsFile ? steps : undefined);
  expect(await inspector.registrations(stepsFile, extractStepDefsFromSource(steps))).toEqual([
    { keyword: "Given", pattern: "the checkout", isRegex: false, line: 5 },
  ]);
  await expect(inspector.registrations("missing.ts", extractStepDefsFromSource(steps)))
    .rejects.toThrow("could not parse a step definition file");
  const graph = await produce(steps, ["    Given the checkout"]);
  await addFrameworkCalls(graph, async () => undefined);
  expect(outgoing(graph, graph.nodes.find(({ type }) => type === "Step definition")!)).toEqual([]);
});

it("locates named and inline source regions for independently reviewed registrations", () => {
  const text = [
    "const pay = () => 1;",
    "function payLater() { return 2; }",
    "When('I pay now', pay);",
    "When('I pay later', payLater);",
    "Then('show receipt', () => true);",
    "Then('show history', function () { return true; });",
    "const receipt = () => false;",
    "Then('the receipt is correct', receipt);",
    "receipt = () => true;",
    "class History { 123() {} print() {} }",
  ].join("\n");
  const regions = frameworkSourceRegions(stepsFile, text, parse);
  expect(regions.steps.map(({ definition, namedHandler }) => [definition.pattern, namedHandler?.verified])).toEqual(expect.arrayContaining([
    ["I pay now", true], ["I pay later", true], ["show receipt", undefined],
    ["show history", undefined], ["the receipt is correct", false],
  ]));
  expect(regions.methods.map(({ site }) => site.title)).toEqual(["History.print"]);
});

describe("BDD setup source selection", () => {
  const config = "playwright.config.ts";
  const header = 'import { defineBddConfig } from "playwright-bdd";';
  const globs = Array.from({ length: 65 }, (_, i) => `support/${i}.ts`);

  it.each(["options", '{ paths: ["legacy"], steps: "support" }', `{ steps: ${JSON.stringify(globs)} }`])(
    "leaves unsupported step options unresolved (case %$)", async options => {
      const inspector = frameworkSourceInspector(async () => `${header}\ndefineBddConfig(${options});`);
      const find = vi.fn(async () => []);
      const result = await inspector.setupSources([config], find);
      expect(find).not.toHaveBeenCalled();
      expect(result.hooks).toEqual([expect.objectContaining({ gap: true, node: expect.objectContaining({ file: config, line: 2 }) })]);
    },
  );

  it("bounds the combined search across configs and flags the first unscanned path", async () => {
    const source = [header, ...globs.map(file => `defineBddConfig({ steps: "${file}" });`)].join("\n");
    const inspector = frameworkSourceInspector(async () => source);
    const seen: string[] = [];
    const result = await inspector.setupSources([config], async path => {seen.push(path); return [];});
    expect(new Set(seen).size).toBe(64);
    const skipped = globs.findIndex(file => !seen.includes(file));
    expect(result.hooks).toMatchObject([{ gap: true, node: { file: config, line: skipped + 2 } }]);
  });

  it("follows multiple side-effect imports and a renamed CommonJS hook without invoking dynamic keywords", async () => {
    const files: Record<string, string> = {
      [config]: `${header}\ndefineBddConfig({ steps: "support.ts", features: "*.feature", matchKeywords: flag() });`,
      "support.ts": 'import "./before"; require("./after");',
      "before.ts": 'const { "Before": prepare, ...rest } = require("./hooks");\nprepare(() => {});',
      "after.ts": 'import { After } from "./hooks";\nAfter(() => {});',
      "hooks.ts": 'import { createBdd } from "playwright-bdd";\nexport const { Before, After } = createBdd();',
    };
    const inspector = frameworkSourceInspector(async file => files[file]);
    const result = await inspector.setupSources([config], async file => [file]);
    expect(result.matchKeywords).toBe(false);
    expect(result.hooks.map(({ node }) => [node.file, node.line, node.title])).toEqual([
      ["before.ts", 2, "Before"], ["after.ts", 2, "After"],
    ]);
  });
});
