import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { FeatureParser } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import { frameworkSourceInspector } from "../../framework-map/calls";
import type { MapGraph, MapNode } from "../../webview/framework-map-protocol";

const root = path.resolve("sample-workspace");
const parse = (lines: string[], directory = root) => FeatureParser.create()
  .parseFeatureContent(lines.join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!
  .scenarios.map((scenario) => ({ ...scenario, filePath: path.join(directory, "features", "checkout.feature") }));

const definitions = async (lines: string[], directory = root, name = "checkout.steps.ts") => {
  const source = lines.join("\n");
  const inspector = frameworkSourceInspector(async () => source);
  return (await inspector.registrations(name, extractStepDefsFromSource(source)))
    .map((definition) => ({ ...definition, filePath: path.join(directory, "steps", name) }));
};

const outgoing = (graph: MapGraph, node: MapNode) => graph.edges
  .filter((edge) => edge.from === node.id)
  .map((edge) => graph.nodes.find((target) => target.id === edge.to)!);

describe("buildFrameworkGraph", () => {
  it("connects populated scenario and outline steps to their sources in execution order", async () => {
    const scenarios = parse([
      "Feature: Checkout",
      "  Background:",
      "    Given a tenant",
      "  Scenario: Browse the store",
      "    When I browse",
      "  Rule: Cards are accepted",
      "    Background:",
      "      Given a cart",
      "    Scenario Outline: Buy with <card>",
      '      When I pay with "<card>"',
      '        """',
      "        Given this is docstring content",
      '        """',
      '      And I pay with "<card>"',
      "      Then I see a receipt",
      "      Examples:",
      "        | card  |",
      "        | Visa  |",
      String.raw`        | A\|B   |`,
    ]);
    const defs = await definitions([
      "Given('a tenant', () => {});",
      "Given('a cart', () => {});",
      "When('I pay with {string}', () => {});",
      'Given(/^I pay with "Visa"$/, () => {});',
      "When('I browse', () => {});",
    ]);
    const graph = buildFrameworkGraph(root, scenarios, [...defs, ...defs]);
    const regular = graph.nodes.find((node) => node.type === "Scenario")!;
    expect(regular).toMatchObject({ title: "Browse the store", line: 4, file: "features/checkout.feature" });
    expect(outgoing(graph, regular).map(({ title, line }) => [title, line])).toEqual([
      ["Given a tenant", 3], ["When I browse", 5],
    ]);
    const examples = graph.nodes.filter((node) => node.type === "Example");
    expect(examples.map(({ title, line }) => [title, line])).toEqual([["Buy with Visa", 18], ["Buy with A|B", 19]]);
    const steps = outgoing(graph, examples[0]!);
    expect(steps.map(({ title, line }) => [title, line])).toEqual([
      ["Given a tenant", 3], ["Given a cart", 8], ['When I pay with "Visa"', 10],
      ['And I pay with "Visa"', 14], ["Then I see a receipt", 15],
    ]);
    const matches = outgoing(graph, steps[2]!);
    expect(matches.map(({ title, file, line }) => [title, file, line])).toEqual([
      ["When I pay with {string}", "steps/checkout.steps.ts", 3],
      ["Given step definition", "steps/checkout.steps.ts", 4],
    ]);
    expect(outgoing(graph, steps[3]!)).toEqual(matches);
    expect(outgoing(graph, steps[4]!)).toEqual([]);
    expect(outgoing(graph, outgoing(graph, examples[1]!)[2]!)).toEqual([matches[0]]);
    expect(new Set(graph.nodes.map((node) => node.id)).size).toBe(graph.nodes.length);
  });

  it("keeps relative source identity across checkouts and excludes sibling workspace files", async () => {
    const feature = ["Feature: Checkout", "  Scenario: Place an order", "    Given a cart"];
    const stepFile = ["Given('a cart', () => {});"];
    const sibling = `${root}-sibling`;
    const otherRoot = path.resolve("other-workspace");
    const graph = buildFrameworkGraph(root, [...parse(feature), ...parse(feature, sibling)], [
      ...await definitions(stepFile, sibling), ...await definitions(stepFile),
    ]);
    expect(graph.nodes.map(({ file }) => file)).toEqual([
      "features/checkout.feature", "features/checkout.feature", "steps/checkout.steps.ts",
    ]);
    expect(buildFrameworkGraph(otherRoot, parse(feature, otherRoot), await definitions(stepFile, otherRoot))).toEqual(graph);
  });

  it("keeps the keyword and exact source line for tab-separated steps", async () => {
    const scenarios = parse(["Feature: Checkout", "  Scenario: Place an order", "\tGiven\ta cart"]);
    const graph = buildFrameworkGraph(root, scenarios, await definitions(["Given('a cart', () => {});"]));
    const [step] = outgoing(graph, graph.nodes[0]!);
    expect(step).toMatchObject({ title: "Given a cart", line: 3 });
    expect(outgoing(graph, step!)).toMatchObject([{ type: "Step definition", line: 1 }]);
  });

  it("uses example secrets for resolution while redacting them from labels", async () => {
    const scenarios = parse([
      "Feature: Authentication",
      "Scenario Outline: Sign in with <password>",
      '  When I authenticate with "<password>"',
      "  Then the token=abc123 is revoked",
      "Examples:",
      "  | password       |",
      "  | sample-pass-$& |",
    ]);
    const defs = await definitions([
      String.raw`When(/I authenticate with "sample-pass-\$&"/, () => {});`,
      `When('I authenticate with "sample-pass-$&"', () => {});`,
      "Then('the token=abc123 is revoked', () => {});",
    ]);
    const graph = buildFrameworkGraph(root, scenarios, defs);
    expect(graph.nodes[0]?.title).toBe("Sign in with [redacted]");
    expect(graph.nodes.filter((node) => node.type === "Step definition")).toHaveLength(3);
    expect(JSON.stringify(graph)).not.toMatch(/sample-pass-|abc123/);
  });

  it("masks an oversized secret in an example title and bounds expanded step text before resolution", async () => {
    const feature = [
      "Feature: Authentication",
      "Scenario Outline: Sign in with <password>",
      "  When I authenticate",
      "Examples:",
      "  | password |",
      `  | ${"private-value-".repeat(1024)} |`,
    ];
    const defs = await definitions(["When('I authenticate', () => {});"]);
    const graph = buildFrameworkGraph(root, parse(feature), defs);
    expect(graph.nodes[0]?.title).toBe("Sign in with [redacted]");
    expect(JSON.stringify(graph)).not.toContain("private-value-");
    const withSecretStep = feature.map((line, index) => (index === 2 ? `${line} using <password>` : line));
    expect(() => buildFrameworkGraph(root, parse(withSecretStep), defs)).toThrow("step text limit");
  });

  it("rejects a full snapshot when the node limit would be exceeded", () => {
    const scenarios = parse(["Feature: Checkout", "  Scenario: Place an order", "    Given a cart"]);
    const scenario = scenarios[0]!;
    const many = Array.from({ length: 25_001 }, (_value, index) => ({ ...scenario, lineNumber: index + 2 }));
    expect(() => buildFrameworkGraph(root, many, [])).toThrow("node or connection limit");
  });

  it("charges inherited background and tag expansion before copying it for each scenario", () => {
    const parser = FeatureParser.create();
    const feature = [
      "@checkout @smoke @payments",
      "Feature: Checkout", "  Background:",
      ...Array.from({ length: 40 }, (_, index) => `    Given setup ${index}`),
      "  Scenario: Pay", "    When I pay",
      "  Scenario: Cancel", "    When I cancel",
    ].join("\n");
    expect(parser.parseFeatureContent(feature)?.scenarios).toHaveLength(2);
    const expansionBudget = { remaining: 1000 };
    expect(parser.parseFeatureContent(feature, { captureStepLocations: true, expansionBudget })).toBeNull();
    expect(expansionBudget.remaining).toBeLessThan(0);
  });
});

it("applies keyword inheritance, wildcard definitions, and tag precedence without letting a scoped definition displace other scenarios", async () => {
  const parsed = parse([
    "Feature: Checkout", "@web", "Scenario: Pay online",
    "  Given a card", "  And a card", "  But the card is active", "  * confirm the card",
    "@mobile", "Scenario: Pay on a phone", "  Given a card",
    "Scenario: Pay at the counter", "  Given a card",
  ]);
  const defs = await definitions([
    "Given('a card', { tags: '@web' }, () => {});",
    "Given('a card', () => {});",
    "When('a card', () => {});",
    "Step('the card is active', () => {});",
    "Then('confirm the card', () => {});",
    "Given(/^a card$/y, () => {});",
    "Given('{unsupported} card', () => {});",
  ]);
  // Some providers omit tags for an untagged case.
  delete parsed[2]!.tags;
  const graph = buildFrameworkGraph(root, parsed, defs, { matchKeywords: true });
  const matches = (title: string) => outgoing(graph, graph.nodes.find(node => node.title === title)!)
    .map(step => outgoing(graph, step).map(({ line }) => line));
  expect(matches("Pay online")).toEqual([[1], [1], [4], [5]]);
  expect(matches("Pay on a phone")).toEqual([[2]]);
  expect(matches("Pay at the counter")).toEqual([[1, 2]]);
});

it("does not publish a partial graph with missing locations or oversized expressions", () => {
  const [item] = parse(["Feature: Checkout", "Scenario: Pay", "  When I pay"]);
  const source = item!;
  const missing = { ...source, stepLines: [] };
  expect(() => buildFrameworkGraph(root, [missing], [])).toThrow("missing a step source location");
  const oversized = { ...source, steps: [`When ${"payment ".repeat(1000)}`] };
  expect(() => buildFrameworkGraph(root, [oversized], [])).toThrow("step text limit");
  const graph = buildFrameworkGraph(root, [
    { ...source, filePath: "relative.feature" }, { ...source, lineNumber: 0 }, source, source,
  ], []);
  expect(graph.nodes.map(({ title, line }) => [title, line])).toEqual([["Pay", 2], ["When I pay", 3]]);
});

it("redacts the entire label when an example exceeds the secret pattern length budget", () => {
  const secrets = ["password", "token", "client-secret"].map(header => ({ header, value: `${header}-${"a".repeat(1500)}` }));
  const [row] = parse([
    "Feature: Credentials", "Scenario Outline: Review account", "  Given I have a card",
    "Examples:",
    `| ${secrets.map(({ header }) => header).join(" | ")} |`,
    `| ${secrets.map(({ value }) => value).join(" | ")} |`,
  ]);
  const graph = buildFrameworkGraph(root, [row!], []);
  expect(graph.nodes.map(({ title }) => title)).toEqual(["[redacted]", "Given [redacted]"]);
});

it("rejects extremely broad generated matching work before returning a partial map", () => {
  const [item] = parse(["Feature: Checkout", "Scenario: Pay", "  When I pay"]);
  const scenarios = Array.from({ length: 2501 }, (_, index) => ({
    ...item!, lineNumber: index + 2, steps: [`When processing payment ${index}`],
  }));
  const definitions = Array.from({ length: 2000 }, (_, line) => ({
    line, keyword: "When" as const, pattern: `refund attempt ${line}`, isRegex: false, filePath: path.join(root, "steps.ts"),
  }));
  expect(() => buildFrameworkGraph(root, scenarios, definitions)).toThrow("step matching limit");
});

it("matches a repeated step once when every scenario has its own tag", async () => {
  const count = 1200;
  const scenarios = parse(["Feature: Checkout", ...Array.from({ length: count }, (_, index) => [
    `@case-${index} ${index % 2 ? "@web" : "@mobile"}`, `Scenario: Pay ${index}`,
    ...Array.from({ length: 5 }, (_step, step) => `  Given setup ${step}`),
  ]).flat()]);
  const defs = await definitions([
    "Given('setup {int}', { tags: '@web' }, () => {});",
    "Given('setup {int}', () => {});",
    ...Array.from({ length: 998 }, (_, index) => `Given('unrelated ${index}', () => {});`),
  ]);
  const graph = buildFrameworkGraph(root, scenarios, defs);
  const lines = graph.nodes.filter(({ type }) => type === "Scenario").slice(0, 2)
    .map(node => outgoing(graph, node).map(step => outgoing(graph, step).map(({ line }) => line)));
  expect(lines).toEqual([Array(5).fill([2]), Array(5).fill([1])]);
  expect(graph.edges).toHaveLength(count * 10);
});

it("charges every match it filters again for a new tag set", async () => {
  // Each scenario costs 5,000 matches plus 11 characters of tag expression.
  const passing = 997;
  const scenarios = parse(["Feature: Checkout", ...Array.from({ length: passing + 1 }, (_, index) => [
    `@case-${index}`, `Scenario: Pay ${index}`, "  Given a card",
  ]).flat()]);
  const [tagged] = await definitions(["Given('a card', { tags: 'not @none' }, () => {});"]);
  const untagged = Array.from({ length: 4999 }, (_, index) => ({
    line: index + 1, keyword: "Given" as const, pattern: "a card", isRegex: false, filePath: tagged!.filePath,
  }));
  const defs = [tagged!, ...untagged];
  expect(buildFrameworkGraph(root, scenarios.slice(0, passing), defs).edges).toHaveLength(passing * 2);
  expect(() => buildFrameworkGraph(root, scenarios, defs)).toThrow("step matching limit");
});

it("keeps source locations when placeholder values are absent and bounds a long scenario label", async () => {
  const cases = parse([
    "Feature: Checkout", "Scenario Outline: Pay with <card>", "  When I pay with <unlisted>", "Examples:",
    "  | card |", "  | Visa |", "Scenario: Inspect receipt", "  Then a receipt appears",
  ]);
  const example = cases.find(item => item.isScenarioOutline)!;
  const regular = cases.find(item => !item.isScenarioOutline)!;
  const [definition] = await definitions(["When('I pay with <unlisted>', () => {});"]);
  const graph = buildFrameworkGraph(root, [example, { ...regular, name: "checkout ".repeat(500) }], [
    { ...definition!, line: -1 }, definition!,
  ]);
  expect(graph.nodes.map(({ title }) => title)).toEqual([
    "Pay with Visa", "When I pay with <unlisted>", "When I pay with <unlisted>", "[long label]", "Then a receipt appears",
  ]);
  expect(graph.nodes.filter(({ type }) => type === "Step definition")).toEqual([
    expect.objectContaining({ file: "steps/checkout.steps.ts", line: 1 }),
  ]);
});
