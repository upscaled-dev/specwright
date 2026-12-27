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

it("ranks a repeated workflow above its partial alignment and shows the earliest Gherkin lines", () => {
  const produced = workflow(`Feature: Transfers
  Scenario: Out-of-order transfer
    When I verify identity
    And I verify identity
    And I retry
    Then I release funds
  Scenario: Retried transfer
    When I verify identity
    And I retry
    And I verify identity
    Then I release funds`);
  const graph = { ...produced, edges: [...produced.edges].reverse() };
  const request = { requirements: [{ id: "transfer", text: "verify identity -> retry -> verify identity -> release funds" }] };
  const report = analyzeImpact(graph, request);
  const [complete, partial] = report.results;
  expect(report).toMatchObject({ total: 2, mapped: 0 });
  expect(complete).toMatchObject({ scenario: { title: "Retried transfer", file: "transfer.feature", line: 7 } });
  expect(complete?.evidence[0]?.workflow).toEqual({ requested: 4, matches: [
    { action: 1, line: 8 }, { action: 2, line: 9 }, { action: 3, line: 10 }, { action: 4, line: 11 },
  ] });
  expect(partial).toMatchObject({ scenario: { title: "Out-of-order transfer", file: "transfer.feature", line: 2 } });
  expect(partial?.evidence[0]?.workflow).toEqual({ requested: 4, matches: [
    { action: 1, line: 3 }, { action: 3, line: 4 }, { action: 4, line: 6 },
  ] });
  expect(complete!.score - partial!.score).toBeCloseTo(1 / 61, 12);

  const { snapshot } = replayImpact(graph, request);
  const replay = replayImpact(graph, request, {
    snapshot, relevant: [complete!.scenario.id], irrelevant: [partial!.scenario.id], missingTests: [],
  });
  expect(replay.comparison?.withoutOrder.results.map(({ id }) => id)).toEqual([partial!.scenario.id, complete!.scenario.id]);
  expect(replay.comparison?.combined.results.map(({ id }) => id)).toEqual([complete!.scenario.id, partial!.scenario.id]);
});

it("aligns versioned requirements against each outline row and preserves filters, links and pages", () => {
  const graph = workflow(`Feature: Payout
  Background:
    Given I validate identity
  Scenario Outline: Payout by <channel>
    When I select "<channel>"
    And I retry
    And I validate identity
    Then I disburse funds
    Examples:
      | channel |
      | cheque  |
      | wire    |
      | Wire    |`);
  const bound = bindImpactGraph(graph, "payouts", "a".repeat(40));
  const cheque = graph.nodes.find(({ line, type }) => line === 11 && type === "Example")!;
  const query = {
    source: bound.source, pageSize: 1,
    requirements: [{ id: "payout", linked: [cheque.id],
      before: 'select "wire" -> pay funds', after: "verify identity -> retry -> verify identity -> pay funds" }],
    synonyms: [["verify", "validate"], ["pay", "disburse"]],
    constraints: { none: ["payout by cheque"] },
  };
  const first = analyzeImpact(bound, query);
  const second = analyzeImpact(bound, { ...query, page: 2 });
  const third = analyzeImpact(bound, { ...query, page: 3 });
  expect(first).toMatchObject({ mapped: 1, total: 3, pages: 3, boolean: { status: "available", excluded: 0 } });
  expect(first.results[0]).toMatchObject({ scenario: cheque, mapped: true, linked: ["payout"] });
  expect(second.results[0]).toMatchObject({ scenario: { title: "Payout by wire", line: 12 }, mapped: false });
  expect(third.results[0]).toMatchObject({ scenario: { title: "Payout by Wire", line: 13 }, mapped: false });
  for (const result of [first, second, third]) {
    const row = result.results[0]!;
    expect(row.evidence.map(({ id, side, workflow }) => [id, side, workflow?.requested])).toEqual([
      ["payout", "before", 2], ["payout", "after", 4],
    ]);
    expect(row.evidence[0]?.workflow?.matches).toEqual(row.scenario.line === 12
      ? [{ action: 1, line: 5 }, { action: 2, line: 8 }] : [{ action: 2, line: 8 }]);
    expect(row.evidence[1]?.workflow?.matches).toEqual([
      { action: 1, line: 3 }, { action: 2, line: 6 }, { action: 3, line: 7 }, { action: 4, line: 8 },
    ]);
  }
  const filtered = analyzeImpact(bound, { ...query, constraints: { none: ["select wire"] } });
  expect(filtered).toMatchObject({ mapped: 1, total: 1, pages: 1, boolean: { status: "available", excluded: 2 } });
  expect(filtered.results[0]?.scenario.id).toBe(cheque.id);
});

it.each([
  "verify identity->release funds", "verify identity ->", "-> verify identity -> release funds",
  "verify identity -> -> release funds", "verify identity -> I -> release funds",
  'verify identity -> "retry" -> release funds', 'verify "identity -> release" -> release funds',
  "verify identity -> do not release funds", "verify identity -> release funds unless approved",
  "verify identity except on retry -> release funds", "verify identity -> retry if blocked -> release funds",
  "verify identity -> retry and release funds", "verify identity -> release +funds",
  "verify identity -> release [redacted] funds", "verify identity before release funds -> retry",
  Array.from({ length: 17 }, () => "verify identity").join(" -> "),
])("leaves ordinary ranking usable without order evidence for unsupported workflow '%s'", (text) => {
  const report = analyzeImpact(transfer, { requirements: [{ id: "invalid", text }] });
  expect(report.total).toBeGreaterThan(0);
  for (const { evidence } of report.results) {
    expect(evidence[0]?.workflow).toBeUndefined();
    expect(evidence[0]?.stepOrder).toBeUndefined();
  }
});

it.each([
  "But I retry", "And I only retry if blocked", "And I must not retry", "And I retry except for transfers",
  "And I release funds unless blocked", "And I check balance >= 100", `And I ${"x".repeat(300)}`,
])("keeps witnesses on one side of unsupported step '%s'", (exception) => {
  const graph = workflow(`Feature: Transfers
  Scenario: Exceptional workflow
    When I verify identity
    ${exception}
    Then I release funds`);
  const report = analyzeImpact(graph, { requirements: [{ id: "exception", text: "verify identity -> release funds" }] });
  expect(report.results[0]?.evidence[0]?.workflow).toEqual({ requested: 2, matches: [{ action: 1, line: 3 }] });
});

it.each([
  "retry subject to approval", "am exempt from review", "retry excluding refunds", "use other than the saved profile",
  "retry whenever blocked", "release funds where authorized", "retry wherever approved",
])("preserves text scores for exception or conditional wording '%s' in steps and queries", (action) => {
  const graph = workflow(`Feature: Transfers
  Scenario: Exceptional workflow
    When I verify identity
    And I ${action}
    Then I release funds`);
  const result = (text: string) => analyzeImpact(graph, { requirements: [{ id: "exception", text }] }).results[0]!;
  const partial = result("verify identity -> release funds");
  expect(partial.score).toBe(result("verify identity release funds").score);
  expect(partial.evidence[0]?.workflow).toEqual({ requested: 2, matches: [{ action: 1, line: 3 }] });

  const unsupported = result(`verify identity -> ${action} -> release funds`);
  expect(unsupported.score).toBe(result(`verify identity ${action} release funds`).score);
  expect(unsupported.evidence[0]?.workflow).toBeUndefined();
});

it("treats exception words inside an exact quoted value as literal step text", () => {
  const graph = workflow(`Feature: Transfers
  Scenario: Choose a transfer status
    When I select "subject to approval whenever   blocked"
    Then I save changes`);
  const result = (text: string) => analyzeImpact(graph, { requirements: [{ id: "literal", text }] }).results[0]!;
  const full = result('select "subject to approval whenever blocked" -> save changes');
  expect(full.evidence[0]?.workflow).toEqual({ requested: 2, matches: [{ action: 1, line: 3 }, { action: 2, line: 4 }] });
  expect(full.score - result('select "subject to approval whenever blocked" save changes').score).toBeCloseTo(1 / 61, 12);
  expect(result('select "subject to approval whenever   blocked" -> save changes').evidence[0]?.workflow).toEqual({
    requested: 2, matches: [{ action: 2, line: 4 }],
  });
});

it("excludes foreign and duplicate lines and does not reuse a Step for repeated actions", () => {
  const protectedCase = transfer.nodes.find(({ title }) => title === "Protected release")!;
  const identity = transfer.nodes.find(({ title, line }) => title === "When I verify identity" && line === 6)!;
  const repeat = { id: "repeat", text: "verify identity -> verify identity -> release funds" };
  const query = { requirements: [repeat] };
  const alignProtected = (graph: typeof transfer) => analyzeImpact(graph, query).results
    .find(({ scenario }) => scenario.id === protectedCase.id)?.evidence[0]?.workflow;
  const expected = { requested: 3, matches: [{ action: 1, line: 6 }, { action: 3, line: 8 }] };
  expect(alignProtected(transfer)).toEqual(expected);
  const addStep = (file: string) => ({ ...transfer,
    nodes: [...transfer.nodes, { ...identity, id: "clone", file }],
    edges: [...transfer.edges, { from: protectedCase.id, to: "clone" }],
  });
  expect(alignProtected(addStep("foreign.feature"))).toEqual(expected);
  expect(alignProtected(addStep(identity.file))).toBeUndefined();
});

it("aligns sixteen repeated actions and keeps all action positions and lines distinct", () => {
  const actions = Array.from({ length: 16 }, () => "verify identity");
  const graph = workflow(["Feature: Transfers", "  Scenario: Repeated review",
    ...actions.map((action) => `    When I ${action}`),
  ].join("\n"));
  const report = analyzeImpact(graph, { requirements: [{ id: "repeat", text: actions.join(" -> ") }] });
  expect(report.results[0]?.evidence[0]?.workflow).toEqual({
    requested: 16, matches: actions.map((_, i) => ({ action: i + 1, line: i + 3 })),
  });
});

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
  const first = scenarios.slice(0, 10).map(({ id }) => id);
  const firstWithOrder = relevant.slice(0, 10);
  expect(report.comparison?.withoutOrder).toMatchObject({ tie: { size: 24, taken: 10 } });
  expect(report.comparison?.withoutOrder.results.map(({ id }) => id)).toEqual(first);
  expect(report.comparison?.combined).toMatchObject({
    tie: { size: 12, taken: 10 }, found: 10, irrelevant: 0, unreviewed: 0, missedIds: relevant.filter(id => !firstWithOrder.includes(id)),
  });
  expect(report.comparison?.combined.additional.results.map(({ id }) => id)).toEqual(firstWithOrder);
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

it.each(["pay with paypal before request refund", "Pay with paypal -> request refund"])("matches the steps of %s in either spelling", (text) => {
  const graph = workflow(`Feature: Refunds
  Scenario: Refund a wallet payment
    Given I pay with PayPal
    When I request refund`);
  const evidence = analyzeImpact(graph, { requirements: [{ id: "AC", text }] }).results[0]?.evidence[0];
  expect(evidence?.stepOrder?.map(({ line }) => line) ?? evidence?.workflow?.matches.map(({ line }) => line)).toEqual([3, 4]);
});

it.each([
  ["call submitOrder", "call submit order"], ["call submitOrder", "call submitOrder"], ["call submitOrder", "call submitorder"],
  ["open CheckoutV2", "open checkout v2"], ["open CheckoutV2", "open checkoutv2"], ["pay with pay pal", "pay with PayPal"],
])("orders the step I %s for a requirement to %s", (step, action) => {
  const graph = workflow(`Feature: Order
  Scenario: Place an order
    Given I ${step}
    When I see receipt`);
  const evidence = (text: string) => analyzeImpact(graph, { requirements: [{ id: "AC", text }] }).results[0]?.evidence[0];
  expect(evidence(`${action} before see receipt`)?.stepOrder?.map(({ line }) => line)).toEqual([3, 4]);
  expect(evidence(`${action} -> see receipt`)?.workflow?.matches.map(({ line }) => line)).toEqual([3, 4]);
});

it("keeps separate numbers and quoted spacing distinct in step order", () => {
  const graph = workflow(`Feature: Order
  Scenario: Place an order
    Given I add item 1 5
    When I enter "a b"`);
  const ordered = (text: string) => analyzeImpact(graph, { requirements: [{ id: "AC", text }] }).results[0]?.evidence[0]?.stepOrder;
  expect(ordered('add item 1 5 before enter "a b"')).toHaveLength(2);
  expect(ordered('add item 15 before enter "a b"')).toBeUndefined();
  expect(ordered('add item 1 5 before enter "ab"')).toBeUndefined();
});

it.each([
  ["type invalid email", "type in valid email"], ["fill incorrect details", "fill in correct details"],
  ["check incomplete order", "check in complete order"], ["open tab 15", "open tab 1 5"],
])("does not order the step I %s for a requirement to %s", (step, action) => {
  const graph = workflow(`Feature: Order
  Scenario: Place an order
    Given I ${step}
    When I submit form`);
  const evidence = (text: string) => analyzeImpact(graph, { requirements: [{ id: "AC", text }] }).results[0]?.evidence[0];
  expect(evidence(`${action} before submit form`)?.stepOrder).toBeUndefined();
  expect(evidence(`submit form after ${action}`)?.stepOrder).toBeUndefined();
  expect(evidence(`${action} -> submit form`)?.workflow?.matches.map(({ line }) => line)).toEqual([4]);
});

it("orders a name in the glossary by its words, its spelling and its synonym", () => {
  const graph = workflow(`Feature: Order
  Scenario: Place an order
    Given I call submitOrder
    When I see receipt`);
  for (const name of ["submit order", "submitorder", "purchase"]) {
    const report = analyzeImpact(graph, {
      requirements: [{ id: "AC", text: `call ${name} before see receipt` }], synonyms: [["purchase", "submitOrder"]],
    });
    expect(report.results[0]?.evidence[0]?.stepOrder).toHaveLength(2);
  }
});
