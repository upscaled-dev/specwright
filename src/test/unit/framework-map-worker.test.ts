import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { serialize } from "node:v8";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LegacyExecutionDiscovery } from "../../core/legacy-discovery";
import type { TestDiscoveryManager } from "../../core/test-discovery-manager";
import { frameworkSourceInspector } from "../../framework-map/calls";
import { sourceSnippet } from "../../framework-map/scan";
import { maxGraphBytes, prepareSnapshot } from "../../framework-map/storage";
import { type GraphJob, type GraphResult, graphInWorker, matchingDefinitionSize, matchingInput } from "../../framework-map/worker-client";
import { FeatureParser, scenarioDisplayName } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import { PLAYWRIGHT_CONFIG_NAMES } from "../../utils/working-dir";

let temporary: string;
let worker: string;
let waitingWorker: string;

beforeAll(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), "framework-map-worker-test-"));
  worker = path.join(temporary, "framework-map-worker.cjs");
  waitingWorker = path.join(temporary, "waiting-worker.cjs");
  await Promise.all([
    build({ entryPoints: [path.resolve(__dirname, "../../framework-map/worker.ts")], outfile: worker, bundle: true, platform: "node" }),
    fs.writeFile(waitingWorker, 'require("node:worker_threads").parentPort.on("message", () => {});'),
  ]);
});

afterAll(async () => {await fs.rm(temporary, { recursive: true, force: true });});

describe("framework-map matching worker", () => {
  it("links the parsed scenario through a real definition in the bundled worker", async () => {
    const root = temporary;
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Checkout", "Scenario: Pay", "  Given I have 2 items",
    ].join("\n"), { captureStepLocations: true })!;
    const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
    const source = "Given('I have {int} items', handler);";
    const code = frameworkSourceInspector(async () => source);
    const definitions = (await code.registrations("checkout.steps.ts", extractStepDefsFromSource(source)))
      .map((definition) => ({ ...definition, filePath: path.join(root, "checkout.steps.ts") }));
    const { graph } = await graphInWorker({ root, scenarios, definitions }, new AbortController().signal, worker);
    expect(graph.nodes.map(({ type, title, file, line }) => [type, title, file, line])).toEqual([
      ["Scenario", "Pay", "checkout.feature", 2],
      ["Step", "Given I have 2 items", "checkout.feature", 3],
      ["Step definition", "Given I have {int} items", "checkout.steps.ts", 1],
    ]);
    expect(graph.edges).toEqual([
      { from: graph.nodes[0]!.id, to: graph.nodes[1]!.id },
      { from: graph.nodes[1]!.id, to: graph.nodes[2]!.id },
    ]);
  });

  it.each([undefined, true] as const)("agrees with discovery on Rule-scoped matches (BDD tags %s)", async (playwrightBddTags) => {
    const file = "rule-tags.feature";
    const filePath = path.join(temporary, file);
    const content = [
      "@checkout", "Feature: Checkout", "  @web @mode!",
      "  Rule: Web", "    Example: Browse", "      Given I check out",
      "    Scenario Template: Pay with <method name>", "      Given I check out",
      "      @cards", "      Scenarios: Cards", "        | method name |",
      String.raw`        | Visa\|Debit   |`, "        | Amex        |",
      "  Rule: Retail", "    Scenario: Visit the store", "      Given I check out",
    ].join("\n");
    await fs.writeFile(filePath, content);
    const parser = FeatureParser.create();
    const files = { discoverTestFiles: async () => [filePath] } as TestDiscoveryManager;
    const { cases, diagnostics } = await new LegacyExecutionDiscovery(files, parser).discover();
    expect(diagnostics).toEqual([]);
    const discovered = cases.map(({ name, parameterized, source, suites, tags }) => [
      parameterized?.substitutedName ?? name, source.line, suites[1]?.name, tags,
    ]);
    expect(discovered).toEqual([
      ["Browse", 5, "Web", ["@checkout", "@web", "@mode"]],
      ["Visit the store", 15, "Retail", ["@checkout"]],
      ["Pay with Visa|Debit", 12, "Web", ["@checkout", "@web", "@mode", "@cards"]],
      ["Pay with Amex", 13, "Web", ["@checkout", "@web", "@mode", "@cards"]],
    ]);

    const parsed = parser.parseFeatureContent(content, {
      captureStepLocations: true, deferExampleSubstitution: true, ...(playwrightBddTags ? { playwrightBddTags } : {}),
    })!;
    const scenarios = parsed.scenarios.map((scenario) => ({ ...scenario, filePath }));
    expect(scenarios.find((scenario) => scenarioDisplayName(scenario) === "Browse")?.tags)
      .toEqual(["@checkout", "@web", playwrightBddTags ? "@mode!" : "@mode"]);

    const stepFile = "rule-tags.steps.ts";
    const source = [
      "import { createBdd } from 'playwright-bdd';",
      "const { Given } = createBdd();",
      "Given('I check out', { tags: '@web and @checkout' }, () => {});",
      "Given('I check out', { tags: '@cards' }, () => {});",
      "Given('I check out', () => {});",
    ].join("\n");
    const code = frameworkSourceInspector(async () => source);
    const definitions = (await code.registrations(stepFile, extractStepDefsFromSource(source)))
      .map((definition) => ({ ...definition, filePath: path.join(temporary, stepFile) }));
    const { graph } = await graphInWorker({ root: temporary, scenarios, definitions }, new AbortController().signal, worker);
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const targets = (id: string) => graph.edges.filter(({ from }) => from === id).map(({ to }) => nodes.get(to)!);
    const mapped = graph.nodes.filter(({ type }) => type === "Scenario" || type === "Example");
    expect(mapped.map(({ title, file: sourceFile, line }) => [title, sourceFile, line])).toEqual([
      ["Browse", file, 5], ["Pay with Visa|Debit", file, 12], ["Pay with Amex", file, 13], ["Visit the store", file, 15],
    ]);
    expect(mapped.map(({ id }) => targets(id).map((step) => [
      step.file, step.line, targets(step.id).map(({ file: definitionFile, line }) => [definitionFile, line]),
    ]))).toEqual([
      [[file, 6, [[stepFile, 3]]]],
      [[file, 8, [[stepFile, 3], [stepFile, 4]]]],
      [[file, 8, [[stepFile, 3], [stepFile, 4]]]],
      [[file, 16, [[stepFile, 5]]]],
    ]);
  });

  it("links a nameless Rule's Background only to its own scenarios in the map", async () => {
    const root = temporary;
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Checkout", "Background:", "  Given a basket",
      "Rule:", "  Background:", "    Given a cash register",
      "  Scenario: Pay cash", "    When I hand over cash",
      "Rule: Online", "  Background:", "    Given a payment page",
      "  Scenario: Pay online", "    When I submit a card",
    ].join("\n"), { captureStepLocations: true })!;
    const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
    const { graph } = await graphInWorker({ root, scenarios, definitions: [] }, new AbortController().signal, worker);

    const stepsFor = (title: string): Array<[string, string, number]> => {
      const scenario = graph.nodes.find((node) => node.type === "Scenario" && node.title === title);
      const targets = new Set(graph.edges.filter((edge) => edge.from === scenario?.id).map((edge) => edge.to));
      return graph.nodes.filter((node) => targets.has(node.id)).map((node) => [node.title, node.file, node.line]);
    };
    expect(stepsFor("Pay cash")).toEqual([
      ["Given a basket", "checkout.feature", 3], ["Given a cash register", "checkout.feature", 6],
      ["When I hand over cash", "checkout.feature", 8],
    ]);
    expect(stepsFor("Pay online")).toEqual([
      ["Given a basket", "checkout.feature", 3], ["Given a payment page", "checkout.feature", 11],
      ["When I submit a card", "checkout.feature", 13],
    ]);
  });

  it.each([
    ["playwright.config.ts", "import { defineBddConfig as bdd } from 'playwright-bdd';", "export default { testDir };"],
    ["playwright.config.cjs", "const { defineBddConfig: bdd } = require('playwright-bdd');", "module.exports = { testDir };"],
  ])("matches tagged scenarios, keywords and literal patterns with %s", async (config, imports, exports) => {
    const root = temporary;
    const feature = FeatureParser.create().parseFeatureContent([
      "@checkout",
      "Feature: Checkout",
      "  @web",
      "  Rule: Web",
      "    Scenario: Browser checkout",
      "      Given I check out",
      "      And I can't sign in",
      "      But I pay now",
      "      And I pay later",
      "      And I request a refund",
      "  Rule: Other channels",
      "    Scenario Outline: Checkout using <channel>",
      "      Given I check out",
      "      @mobile",
      "      Examples: Mobile",
      "        | channel |",
      "        | app     |",
      "      Examples: Default",
      "        | channel |",
      "        | store   |",
    ].join("\n"), { captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true })!;
    const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
    const source = [
      "import { createBdd } from 'playwright-bdd';",
      "const { Given, When, Then } = createBdd();",
      "Given('I check out', { tags: '@web and @checkout' }, () => {});",
      "Given('I check out', { tags: '@mobile' }, () => {});",
      "Given('I check out', () => {});",
      "When('I check out', { tags: '@web' }, () => {});",
      String.raw`Given('I can\'t sign in', () => {});`,
      "Then(\"I can't sign in\", () => {});",
      "Given(/pay now/, () => {});",
      "Given('I pay {dynamicType}', () => {});",
      "Given('I pay now', { tags: process.env.TAGS }, () => {});",
      "Given(/pay later/d, () => {});",
      "Given(/refund/v, () => {});",
    ].join("\n");
    const stepsFile = "checkout.steps.ts";
    const files = new Map([
      [stepsFile, source],
      [config, [
        imports,
        "const testDir = bdd({ features: '*.feature', steps: '*.steps.ts', matchKeywords: true });",
        exports,
      ].join("\n")],
    ]);
    const code = frameworkSourceInspector(async (file) => files.get(file));
    const definitions = (await code.registrations(stepsFile, extractStepDefsFromSource(source)))
      .map((definition) => ({ ...definition, filePath: path.join(root, stepsFile) }));
    const { matchKeywords } = await code.setupSources(PLAYWRIGHT_CONFIG_NAMES, async () => []);
    const { graph } = await graphInWorker({ root, scenarios, definitions, matchKeywords }, new AbortController().signal, worker);
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const targets = (id: string) => graph.edges.filter(({ from }) => from === id).map(({ to }) => nodes.get(to)!);
    const scenariosAndDefinitions = graph.nodes
      .filter(({ type }) => type === "Scenario" || type === "Example")
      .map(({ id, title }) => [
        title,
        targets(id).map((step) => [step.title, targets(step.id).map(({ file, line }) => [file, line])]),
      ]);
    expect(scenariosAndDefinitions).toEqual([
      ["Browser checkout", [
        ["Given I check out", [[stepsFile, 3]]],
        ["And I can't sign in", [[stepsFile, 7]]],
        ["But I pay now", [[stepsFile, 9]]],
        ["And I pay later", [[stepsFile, 12]]],
        ["And I request a refund", [[stepsFile, 13]]],
      ]],
      ["Checkout using app", [["Given I check out", [[stepsFile, 4]]]]],
      ["Checkout using store", [["Given I check out", [[stepsFile, 5]]]]],
    ]);
  });

  it("combines factory defaults, registration options, path scopes and complete Gherkin tags", async () => {
    const root = temporary;
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Checkout",
      "@web @store @日本",
      "Scenario: Web cart",
      "  Given I open a cart",
      "  Given I read its total",
      "  Given I confirm the balance",
      "@mobile @store @日本 @total(due)",
      "Scenario: Mobile cart",
      "  Given I open a cart",
      "  Given I read its total",
      "@web @store @total(due) # @日本",
      "Scenario: Web total",
      "  Given I open a cart",
      "  Given I read its total",
      "@web @日本 @total(due)",
      "Scenario: Other store",
      "  Given I read its total",
      "@web @store",
      "Scenario: No total scope",
      "  Given I open a cart",
      "  Given I read its total",
    ].join("\n"), { captureStepLocations: true, playwrightBddTags: true })!;
    const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
    const files = new Map([
      ["steps/@store/checkout.steps.ts", [
        "import { createBdd as register, test } from 'playwright-bdd';",
        "const { Given } = register(test, { tags: '@web' });",
        "Given('I open a cart', () => {});",
        String.raw`Given('I read its total', { tags: '@total\\(due\\) or @日本' }, () => {});`,
      ].join("\n")],
      ["steps/credit.steps.cjs", [
        "const { createBdd, test } = require('playwright-bdd');",
        "const { Given } = createBdd(test, { tags: process.env.BDD_TAGS });",
        "Given('I confirm the balance', () => {});",
      ].join("\n")],
    ]);
    const code = frameworkSourceInspector(async (file) => files.get(file));
    const definitions = [];
    for (const [file, source] of files) {
      const registrations = await code.registrations(file, extractStepDefsFromSource(source));
      definitions.push(...registrations.map((definition) => ({ ...definition, filePath: path.join(root, file) })));
    }
    const { graph } = await graphInWorker({ root, scenarios, definitions }, new AbortController().signal, worker);
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const outgoing = (id: string) => graph.edges.filter(({ from }) => from === id).map(({ to }) => nodes.get(to)!);
    const byScenario = graph.nodes.filter(({ type }) => type === "Scenario").map(({ id, title }) =>
      [title, outgoing(id).map((step) => outgoing(step.id).map(({ file, line }) => [file, line]))]);
    expect(byScenario).toEqual([
      ["Web cart", [[["steps/@store/checkout.steps.ts", 3]], [["steps/@store/checkout.steps.ts", 4]], []]],
      ["Mobile cart", [[], []]],
      ["Web total", [[["steps/@store/checkout.steps.ts", 3]], [["steps/@store/checkout.steps.ts", 4]]]],
      ["Other store", [[]]],
      ["No total scope", [[["steps/@store/checkout.steps.ts", 3]], []]],
    ]);
  });

  it("charges repeated factory defaults and inherited tag arrays before cloning the matching job", () => {
    const source = "Given('cart', () => {});";
    const [step] = extractStepDefsFromSource(source);
    const definition = {
      line: step!.line, pattern: step!.pattern, keyword: "Given" as const, isRegex: false,
      filePath: path.join(temporary, "cart.steps.ts"), defaultTags: "@web" + " ".repeat(100_000),
    };
    expect(() => matchingDefinitionSize(Array.from({ length: 200 }, () => definition))).toThrow("matching input limit");
    const parsed = FeatureParser.create().parseFeatureContent("Feature: Checkout\nScenario: Pay\n  Given a cart")!;
    const manyTags = Array.from({ length: 2000 }, () => "@web");
    const scenarios = Array.from({ length: 1000 }, () => ({ ...parsed.scenarios[0]!, tags: manyTags }));
    expect(() => matchingInput({ root: temporary, scenarios, definitions: [] })).toThrow("matching input limit");
  });

  it("keeps a 5,000-row outline linear across the worker boundary", () => {
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Large", "  Scenario Outline: Row <card>", '    When I pay with "<card>"', "    Examples:", "      | card |",
      ...Array.from({ length: 5000 }, (_, index) => "      | Value " + (index + 1) + " |"),
    ].join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!;
    const job = matchingInput({ root: temporary, scenarios: feature.scenarios, definitions: [] });
    expect(job.scenarios).toHaveLength(5000);
    expect(job.scenarios[0]).not.toHaveProperty("gherkin");
    expect(serialize(job).byteLength).toBeLessThan(3_000_000);
  });

  it("charges shared direct tags once when sending a large tagged outline", () => {
    const tags = ["@SW_CASE_pay-card", ...Array.from({ length: 15 }, (_, index) => "@" + "x".repeat(50) + index)];
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Payments", tags.join(" "), "  Scenario Outline: Pay <id>", "    Given transaction <id>",
      "    Examples:", "      | id | sw_example_id |",
      ...Array.from({ length: 10_000 }, (_, index) => `      | ${index} | p${index} |`),
    ].join("\n"), {
      captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true,
      expansionBudget: { remaining: 16 * 1024 * 1024 },
    })!;
    const scenarios = feature.scenarios.map(scenario => ({ ...scenario, filePath: path.join(temporary, "checkout.feature") }));
    const job = matchingInput({ root: temporary, scenarios, definitions: [] });
    expect(job.scenarios).toHaveLength(10_000);
    expect(job.scenarios[0]?.scenarioTags).toEqual(tags);
    expect(job.scenarios[9999]?.scenarioTags).toBe(job.scenarios[0]?.scenarioTags);
    expect(serialize(job).byteLength).toBeLessThan(16 * 1024 * 1024);
  });

  it("terminates the worker on timeout or cancellation", async () => {
    const job = { root: temporary, scenarios: [], definitions: [] };
    const active = new AbortController();
    await expect(graphInWorker(job, active.signal, waitingWorker, 10)).rejects.toThrow("matching time limit");

    const controller = new AbortController();
    const pending = graphInWorker(job, controller.signal, waitingWorker);
    const reason = new Error("map closed");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});

it("reads a bounded snippet late in a large source", () => {
  const text = `${"\n".repeat(200_000)}${"a".repeat(350)}\r\nsecond\nthird`;
  expect(sourceSnippet(text, 200_001, 5)).toBe(`${"a".repeat(300)}\nsecond\nthird`);
  expect(sourceSnippet(text, 200_004, 5)).toBe("");
});

it("sends shared background steps once and keeps an outline without populated examples distinct from a row", () => {
  const parsed = FeatureParser.create().parseFeatureContent([
    "Feature: Checkout", "Background:", "  Given a tenant", "Scenario: Buy", "  When I pay",
    "Scenario Outline: Pay with <card>", "  When I pay with <card>", "Examples:", "  | card |",
  ].join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!;
  const [regular, outline] = parsed.scenarios;
  expect(outline).toBeDefined();
  const backgroundSteps = regular!.backgroundSteps!;
  const job = matchingInput({ root: temporary, definitions: [], scenarios: [
    { ...regular!, backgroundSteps }, { ...outline!, backgroundSteps },
  ] });
  expect(job.scenarios[0]?.backgroundSteps).toEqual(["Given a tenant"]);
  expect(job.scenarios[1]).toMatchObject({ isScenarioOutline: true, outlineName: "Pay with <card>" });
  expect(job.scenarios[1]).not.toHaveProperty("exampleValues");
  expect(job.scenarios[1]?.backgroundSteps).toBe(job.scenarios[0]?.backgroundSteps);
});

it("rejects an oversized registration count and treats an early worker exit as a failed map", async () => {
  const definition = { filePath: path.join(temporary, "steps.ts"), line: 0, keyword: "Given" as const, pattern: "a cart", isRegex: false };
  expect(() => matchingDefinitionSize(Array.from({ length: 50_001 }, () => definition))).toThrow("step definition limit");
  const emptyWorker = path.join(temporary, "empty-worker.cjs");
  await fs.writeFile(emptyWorker, '"use strict";');
  await expect(graphInWorker({ root: temporary, scenarios: [], definitions: [] }, new AbortController().signal, emptyWorker))
    .rejects.toThrow("worker exited before returning a result");
});

it("keeps the strict worker budget and prepares compact storage from its live graph", async () => {
  // A repeated path appears in each step ID and on both ends of every scenario edge.
  const feature = FeatureParser.create().parseFeatureContent(
    "Feature: Checkout\nScenario: Audit\n" + "  Given I pay\n".repeat(16_000), { captureStepLocations: true })!;
  const file = "customer-accounts/".repeat(15) + "checkout.feature";
  const scenarios = feature.scenarios.map(row => ({ ...row, filePath: path.join(temporary, file) }));
  const job = { root: temporary, scenarios, definitions: [] };
  const signal = new AbortController().signal;
  await expect(graphInWorker(job, signal, worker)).rejects.toThrow("snapshot size limit");
  const { graph } = await graphInWorker({ ...job, live: true }, signal, worker);
  expect(graph.edges).toHaveLength(16_000);
  expect(graph.nodes.at(-1)).toMatchObject({ file, line: 16_002, title: "Given I pay" });
  const snapshot = prepareSnapshot(graph);
  expect(snapshot.snapshotBytes).toBeGreaterThan(maxGraphBytes);
  expect(snapshot.compact).toBe(true);
  expect(snapshot.storedBytes).toBeLessThan(maxGraphBytes);
  const longer = file.repeat(2);
  const oversized = scenarios.map(row => ({ ...row, filePath: path.join(temporary, longer) }));
  const { graph: larger } = await graphInWorker({ ...job, scenarios: oversized, live: true }, signal, worker);
  expect(prepareSnapshot(larger).snapshotBytes).toBeGreaterThan(32 * 1024 * 1024);
  expect(larger.edges.at(-1)?.to).toBe(larger.nodes.at(-1)?.id);
}, 15_000);

describe("matching worker replies before the client rebuilds graph edges", () => {
  async function reply(workerData: GraphJob) {
    const postMessage = vi.fn<(value: GraphResult) => void>();
    vi.resetModules();
    vi.doMock("node:worker_threads", () => ({ workerData, parentPort: { postMessage } }));
    try {
      await import("../../framework-map/worker");
      expect(postMessage).toHaveBeenCalledOnce();
      return postMessage.mock.calls[0]![0];
    } finally {
      vi.doUnmock("node:worker_threads");
      vi.resetModules();
    }
  }

  function job(step: string, captureStepLocations = true): GraphJob {
    const feature = FeatureParser.create().parseFeatureContent(
      "Feature: Checkout\nScenario: Pay\n  Given " + step, captureStepLocations ? { captureStepLocations: true } : {},
    )!;
    const scenarios = feature.scenarios.map(scenario => ({ ...scenario, filePath: path.join(temporary, "pay.feature") }));
    return { root: temporary, scenarios, definitions: [] };
  }

  it("shares endpoints with the node table and sends only source matches for setup", async () => {
    const input = job("I check out");
    const result = await reply(input);
    if (!("links" in result)) {throw new Error("Expected a matched graph");}
    expect(result.links).toHaveLength(1);
    expect(result.links[0]!.from).toBe(result.graph.nodes[0]);
    expect(result.links[0]!.to).toBe(result.graph.nodes[1]);
    expect(result.links[0]!.to.title).toBe("Given I check out");
    const hook = { node: { id: "hook:support.ts:1:0", type: "Hook" as const, title: "Before", file: "support.ts", line: 1 } };
    const live = await reply({ ...input, live: true, hooks: [hook] });
    expect(live).toMatchObject({ graph: { nodes: expect.arrayContaining([hook.node]) } });
    expect(await reply({ ...input, setupOnly: true, hooks: [hook] })).toEqual({
      setupSources: { ids: [hook.node.id], incomplete: true },
    });
  });

  it("preserves actionable limit errors and hides internal graph failures", async () => {
    expect(await reply(job("a".repeat(4097)))).toEqual({ error: "Framework Map exceeds the step text limit." });
    expect(await reply(job("private checkout", false))).toEqual({ error: "Could not build the framework map." });
  });
});
