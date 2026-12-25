import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { FeatureParser } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import { StepResolver } from "../../providers/step-resolver";
import type { MapGraph, MapNode } from "../../webview/framework-map-protocol";

const root = path.resolve("sample-workspace");
const parse = (lines: string[], directory = root) => FeatureParser.create()
  .parseFeatureContent(lines.join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!
  .scenarios.map((scenario) => ({ ...scenario, filePath: path.join(directory, "features", "checkout.feature") }));

const definitions = (lines: string[], directory = root, name = "checkout.steps.ts") =>
  extractStepDefsFromSource(lines.join("\n")).map((definition) => ({ ...definition, filePath: path.join(directory, "steps", name) }));

const outgoing = (graph: MapGraph, node: MapNode) => graph.edges
  .filter((edge) => edge.from === node.id)
  .map((edge) => graph.nodes.find((target) => target.id === edge.to)!);

describe("buildFrameworkGraph", () => {
  it("connects populated scenario and outline steps to their sources in execution order", () => {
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
    const defs = definitions([
      "Given('a tenant', () => {});",
      "Given('a cart', () => {});",
      "When('I pay with {string}', () => {});",
      'Given(/^I pay with "Visa"$/, () => {});',
      "When('I browse', () => {});",
    ]);
    const resolver = new StepResolver();
    const findStepMatches = vi.spyOn(resolver, "findStepMatches");
    const graph = buildFrameworkGraph(root, scenarios, [...defs, ...defs], resolver);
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
    expect(findStepMatches.mock.calls.filter(([text]) => text === 'I pay with "Visa"')).toHaveLength(1);
    expect(new Set(graph.nodes.map((node) => node.id)).size).toBe(graph.nodes.length);
  });

  it("keeps relative source identity across checkouts and excludes sibling workspace files", () => {
    const feature = ["Feature: Checkout", "  Scenario: Place an order", "    Given a cart"];
    const stepFile = ["Given('a cart', () => {});"];
    const sibling = `${root}-sibling`;
    const otherRoot = path.resolve("other-workspace");
    const graph = buildFrameworkGraph(root, [...parse(feature), ...parse(feature, sibling)], [
      ...definitions(stepFile, sibling), ...definitions(stepFile),
    ], new StepResolver());
    expect(graph.nodes.map(({ file }) => file)).toEqual([
      "features/checkout.feature", "features/checkout.feature", "steps/checkout.steps.ts",
    ]);
    expect(buildFrameworkGraph(otherRoot, parse(feature, otherRoot), definitions(stepFile, otherRoot), new StepResolver())).toEqual(graph);
  });

  it("keeps the keyword and exact source line for tab-separated steps", () => {
    const scenarios = parse(["Feature: Checkout", "  Scenario: Place an order", "\tGiven\ta cart"]);
    const graph = buildFrameworkGraph(root, scenarios, definitions(["Given('a cart', () => {});"]), new StepResolver());
    const [step] = outgoing(graph, graph.nodes[0]!);
    expect(step).toMatchObject({ title: "Given a cart", line: 3 });
    expect(outgoing(graph, step!)).toMatchObject([{ type: "Step definition", line: 1 }]);
  });

  it("uses example secrets for resolution while redacting them from labels", () => {
    const scenarios = parse([
      "Feature: Authentication",
      "Scenario Outline: Sign in with <password>",
      '  When I authenticate with "<password>"',
      "  Then the token=abc123 is revoked",
      "Examples:",
      "  | password       |",
      "  | sample-pass-$& |",
    ]);
    const defs = definitions([
      String.raw`When(/I authenticate with "sample-pass-\$&"/, () => {});`,
      `When('I authenticate with "sample-pass-$&"', () => {});`,
      "Then('the token=abc123 is revoked', () => {});",
    ]);
    const resolver = new StepResolver();
    const findStepMatches = vi.spyOn(resolver, "findStepMatches");
    const graph = buildFrameworkGraph(root, scenarios, defs, resolver);
    expect(graph.nodes[0]?.title).toBe("Sign in with [redacted]");
    expect(findStepMatches.mock.calls.map(([step]) => step)).toContain('I authenticate with "sample-pass-$&"');
    expect(graph.nodes.filter((node) => node.type === "Step definition")).toHaveLength(3);
    expect(JSON.stringify(graph)).not.toMatch(/sample-pass-|abc123/);
  });

  it("masks an oversized secret in an example title and bounds expanded step text before resolution", () => {
    const feature = [
      "Feature: Authentication",
      "Scenario Outline: Sign in with <password>",
      "  When I authenticate",
      "Examples:",
      "  | password |",
      `  | ${"private-value-".repeat(1024)} |`,
    ];
    const defs = definitions(["When('I authenticate', () => {});"]);
    const resolver = new StepResolver();
    const findStepMatches = vi.spyOn(resolver, "findStepMatches");
    const graph = buildFrameworkGraph(root, parse(feature), defs, resolver);
    expect(graph.nodes[0]?.title).toBe("Sign in with [redacted]");
    expect(JSON.stringify(graph)).not.toContain("private-value-");
    findStepMatches.mockClear();
    const withSecretStep = feature.map((line, index) => (index === 2 ? `${line} using <password>` : line));
    expect(() => buildFrameworkGraph(root, parse(withSecretStep), defs, resolver)).toThrow("step text limit");
    expect(findStepMatches).not.toHaveBeenCalled();
  });

  it("rejects a full snapshot when the node limit would be exceeded", () => {
    const scenarios = parse(["Feature: Checkout", "  Scenario: Place an order", "    Given a cart"]);
    const scenario = scenarios[0]!;
    const many = Array.from({ length: 25_001 }, (_value, index) => ({ ...scenario, lineNumber: index + 2 }));
    expect(() => buildFrameworkGraph(root, many, [], new StepResolver())).toThrow("node or connection limit");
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
