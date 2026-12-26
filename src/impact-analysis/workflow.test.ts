import * as path from "node:path";
import { expect, it } from "vitest";
import { buildFrameworkGraph } from "../framework-map/graph";
import { FeatureParser } from "../parsers/feature-parser";
import { analyzeImpact, bindImpactGraph } from "./index";
import { replayImpact } from "./replay";

function workflow(feature: string) {
  const root = path.resolve("workflows");
  const parsed = FeatureParser.create().parseFeatureContent(feature,
    { captureStepLocations: true, deferExampleSubstitution: true })!;
  return buildFrameworkGraph(root, parsed.scenarios.map((scenario) => ({
    ...scenario, filePath: path.join(root, "transfer.feature"),
  })), []);
}

const transfer = workflow(`Feature: Transfers
  Scenario: Legacy release
    When I release the funds
    And I verify identity
  Scenario: Protected release
    When I verify identity
    And I record the audit trail
    And I release the funds`);

const criterion = { id: "AC1", text: "I must verify identity before I release the funds" };

it("ranks the matching workflow above its reversal and shows both Gherkin lines", () => {
  const report = analyzeImpact(transfer, { requirements: [criterion] });
  expect(report.results.map(({ scenario }) => scenario.title)).toEqual(["Protected release", "Legacy release"]);
  expect(report.results[0]?.evidence[0]?.stepOrder?.map(({ file, line }) => [file, line])).toEqual([
    ["transfer.feature", 6], ["transfer.feature", 8],
  ]);
  expect(report.results[1]?.evidence[0]?.stepOrder).toBeUndefined();
  expect(report.mapped).toBe(0);
  expect(report.requirements[0]?.status).toBe("unlinked");
});

it("matches both directions, independent of graph order, and keeps explicit links first across pages", () => {
  const graph = bindImpactGraph({ ...transfer, edges: [...transfer.edges].reverse() }, "transfers", "a".repeat(40));
  const legacy = transfer.nodes[0]!;
  const request = { source: graph.source, requirements: [
    { id: "current", text: "Release funds AFTER verify identity.", linked: [legacy.id] },
    { id: "past", text: "Verify identity after release funds" },
    criterion,
  ], pageSize: 1 };
  const first = analyzeImpact(graph, request);
  const next = analyzeImpact(graph, { ...request, page: 2 });
  expect(first.results[0]).toMatchObject({ scenario: legacy, linked: ["current"], mapped: true });
  expect(next.results[0]).toMatchObject({ scenario: { title: "Protected release" }, mapped: false });
  expect(first.results[0]!.score).toBeLessThan(next.results[0]!.score);
  const ordered = [...first.results, ...next.results].flatMap((row) =>
    row.evidence.flatMap(({ id, stepOrder }) => stepOrder ? [[id, stepOrder.map((step) => step.line)]] : []));
  expect(ordered).toEqual([["past", [3, 4]], ["current", [6, 8]], ["AC1", [6, 8]]]);
});

it("distinguishes individual outline rows using background steps and explicit business vocabulary", () => {
  const graph = workflow(`Feature: Payout
  Background:
    Given I validate identity
  Scenario Outline: Payout by <channel>
    When I record consent
    And I disburse by <channel>
    Then I see the receipt
    Examples:
      | channel |
      | cheque  |
      | wire    |`);
  const report = analyzeImpact(graph, {
    requirements: [{ id: "payout", text: "Pay by wire after verify identity" }],
    synonyms: [["verify", "validate"], ["disburse", "pay"]],
  });
  expect(report.results.map(({ scenario, evidence }) => [
    scenario.title, scenario.line, evidence[0]?.stepOrder?.map((step) => [step.title, step.line]),
  ])).toEqual([
    ["Payout by wire", 11, [["Given I validate identity", 3], ["And I disburse by wire", 6]]],
    ["Payout by cheque", 10, undefined],
  ]);
});

it.each([
  "Do not verify identity before release funds", "Never verify identity before release funds",
  "Verify identity and review risk before release funds", "Verify identity before release funds after review",
  "Verify identity before I", "Verify identity before verify identity", "Verify identity before release fundz",
  "Verify identity before release", "Verify identity before release +funds", "Verify identity after approval",
  "Verify identity before release funds unless exempt",
])("withholds order evidence for unsupported or incomplete wording '%s'", (text) => {
  const report = analyzeImpact(transfer, { requirements: [{ id: "AC", text }] });
  expect(report.total).toBeGreaterThan(0);
  expect(report.results.flatMap((row) => row.evidence).some((evidence) => evidence.stepOrder)).toBe(false);
});

it("withholds order for retries, negated actions, one combined step and fragments split across scenarios", () => {
  const graph = workflow(`Feature: Adverse paths
  Scenario: Retry
    When I verify identity
    And I release funds
    And I verify identity
  Scenario: Repeated release
    When I verify identity
    And I release funds
    And I release funds
  Scenario: Denied
    When I verify identity
    Then I do not release funds
  Scenario: Combined
    When I verify identity and release funds
  Scenario: Approval
    When I verify identity
  Scenario: Completion
    When I release funds`);
  const report = analyzeImpact(graph, { requirements: [criterion] });
  expect(report.total).toBe(6);
  for (const row of report.results) {expect(row.evidence[0]?.stepOrder).toBeUndefined();}
});

function permutations(actions: string[]): string[][] {
  if (!actions.length) {return [[]];}
  return actions.flatMap((action) => permutations(actions.filter((other) => other !== action))
    .map((rest) => [action, ...rest]));
}

const actions = ["reserve stock", "confirm payment", "dispatch parcel", "send receipt"];
const routes = permutations(actions);
const fulfilment = workflow(["Feature: Fulfilment", ...routes.flatMap((route, i) => [
  `Scenario: Route ${i}`, ...route.map((action) => `  When I ${action}`),
])].join("\n"));

it("ranks all twelve correct orderings first for each directed pair of four fulfilment actions", () => {
  for (const first of actions) {
    for (const second of actions) {
      if (first === second) {continue;}
      const expected = routes.flatMap((route, i) => route.indexOf(first) < route.indexOf(second) ? [`Route ${i}`] : []);
      for (const text of [`${first} before ${second}`, `${second} after ${first}`]) {
        const report = analyzeImpact(fulfilment, { requirements: [{ id: "AC", text }] });
        expect(report.total).toBe(24);
        expect(report.mapped).toBe(0);
        expect(report.results.slice(0, 12).map((row) => row.scenario.title)).toEqual(expected);
        expect(report.results.filter((row) => row.evidence[0]?.stepOrder).map((row) => row.scenario.title)).toEqual(expected);
      }
    }
  }
});

it("shows which fulfilment scenarios enter the first ten when step order is scored", () => {
  const query = { requirements: [{ id: "AC", text: "Confirm payment before reserve stock" }] };
  const { snapshot } = replayImpact(fulfilment, query);
  const scenarios = fulfilment.nodes.filter(({ type }) => type === "Scenario");
  const relevant = scenarios.filter((_node, i) =>
    routes[i]!.indexOf("confirm payment") < routes[i]!.indexOf("reserve stock")).map(({ id }) => id);
  const irrelevant = scenarios.slice(1).filter(({ id }) => !relevant.includes(id)).map(({ id }) => id);
  const report = replayImpact(fulfilment, query, { snapshot, relevant, irrelevant, missingTests: [] });
  expect(report.comparison?.withoutOrder).toMatchObject({ found: 4, irrelevant: 5, unreviewed: 1, missed: 8 });
  expect(report.comparison?.withoutOrder.results.map(({ id }) => id)).toEqual(scenarios.slice(0, 10).map(({ id }) => id));
  expect(report.comparison?.combined).toMatchObject({ found: 10, irrelevant: 0, unreviewed: 0, missedIds: relevant.slice(10) });
  expect(report.comparison?.combined.additional.results.map(({ id }) => id)).toEqual(relevant.slice(0, 10));
});

it("requires different lines within the scenario file, even for imported graphs with shared nodes", () => {
  const start = transfer.nodes.find((step) => step.line === 6)!;
  const legacy = transfer.nodes[0]!;
  const graph = {
    ...transfer,
    nodes: transfer.nodes.map((node) => node.line === 4 ? { ...node, file: "other.feature", line: 2 } : node),
    edges: [...transfer.edges, { from: legacy.id, to: start.id }],
  };
  for (const line of [2, 3, 6]) {
    const nodes = graph.nodes.map((node) => node === start ? { ...node, line } : node);
    const report = analyzeImpact({ ...graph, nodes }, { requirements: [criterion] });
    expect(report.results.filter((row) => row.evidence[0]?.stepOrder).map((row) => row.scenario.title))
      .toEqual(line === 2 ? ["Legacy release", "Protected release"] : ["Protected release"]);
  }
});

it("never treats a connector inside a quoted value as a process change", () => {
  const graph = workflow(`Feature: Calendar
  Scenario: Separate fields
    Given I select day
    Then yesterday`);
  const report = analyzeImpact(graph, { requirements: [{ id: "date", text: 'select "day before yesterday"' }] });
  expect(report.total).toBe(1);
  expect(report.results[0]?.evidence[0]?.stepOrder).toBeUndefined();
});

it("preserves case and filler words inside quoted example values", () => {
  const graph = workflow(`Feature: Codes
  Scenario Outline: Option <code>
    When I select "<code>"
    And I save changes
    Examples:
      | code |
      | the  |
      | i    |
      | I    |`);
  const report = analyzeImpact(graph, { requirements: [{ id: "code", text: 'Select "I" before save changes' }] });
  expect(report.results.filter((row) => row.evidence[0]?.stepOrder).map((row) => row.scenario.title))
    .toEqual(["Option I"]);
});
