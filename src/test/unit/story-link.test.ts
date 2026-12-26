import * as vscode from "vscode";
import { expect, it } from "vitest";
import { FeatureParser } from "../../parsers/feature-parser";
import { StoryLink } from "../../stories/story-link";
import { storyCatalog, type StoryTarget } from "../../stories/story-catalog";
import type { JiraStory } from "../../stories/jira-story";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import type { StoryAction } from "../../webview/story-protocol";
import { makeContext } from "./helpers/command-manager-harness";

const source = `Feature: Checkout
  @REQ_SHOP-1
  Scenario Outline: Pay with <card>
    Given a "<card>"
    Examples: Local
      | card |
      | Visa |
    @TEST_SHOP-9
    Examples: Remote
      | card |
      | Amex |
  Scenario: Return
    Given a "receipt"
`;

const filePath = "/checkout/pay.feature";
const grammar = makeContext().traceabilityAdapter.keyGrammar;
function targets(content: string): StoryTarget[] {
  return FeatureParser.create().parseFeatureContent(content)!.scenarios.map(scenario => ({
    scenario: { ...scenario, filePath }, source: filePath, version: "one", item: { uri: vscode.Uri.file(filePath) } as vscode.TestItem,
  }));
}

function form(content: string, board?: ScenarioRef, filter = "", jira = new Map<string, JiraStory>()) {
  const rows = targets(content);
  const catalog = storyCatalog(rows, grammar, undefined, jira, [], []);
  const link = new StoryLink("criterion", grammar, rows, undefined, board ? "" : "SHOP-1", filter, board);
  const render = () => link.render(catalog, jira, false, false);
  const change = (action: StoryAction) => {link.change(action); return render();};
  return { render, change };
}

it("distinguishes a whole outline, a separately mapped block and a plain scenario on the board", () => {
  const ref = { filePath, kind: "outline", name: "Pay with <card>", line: 3 } as const;
  const local = form(source, ref).render();
  expect(local.scopes).toHaveLength(1);
  expect(local.target).toContain("Examples · Local");
  expect(local.target).toContain("1 example");
  const block = { ...ref, kind: "examplesBlock", line: 9, examplesBlockName: "Remote" } as const;
  expect(form(source, block).render().target).toContain("Examples · Remote");
  for (const moved of [{ ...block, examplesBlockName: "Other" }, { ...ref, filePath: "/elsewhere" }]) {
    expect(form(source, moved).render().scopes).toEqual([]);
  }
  expect(form(source, { filePath, name: "Return", kind: "scenario", line: 12 }).render().target).toContain("Return");
  expect(form("Feature: Empty\n  Scenario Outline: Stub\n    Given a step").render().scopes[0]!.label).toBe("Stub");
});

it("limits the form payload and makes every scenario, story and local criterion reachable", () => {
  const large = "Feature: Volume\n" + Array.from({ length: 210 }, (_, i) =>
    `  @REQ_SHOP-1 @REQ_TEST-${i + 1} @AC_SHOP-1_C${i}\n  Scenario: Payment ${i}\n    Given a step\n`).join("");
  const { render, change } = form(large, undefined, "AC-C209");
  expect(render()).toMatchObject({ pages: 5, selected: ["AC-C209"] });
  expect(render().criteria).toHaveLength(201);
  expect(render().hint).toContain("first 200");
  expect(change({ type: "linkPage", page: 6 }).page).toBe(1);
  expect(change({ type: "linkPage", page: 5 }).scopes).toHaveLength(10);
  expect(change({ type: "linkScope", id: 205 }).tags).toEqual(["@AC_SHOP-1_C209"]);
  expect(change({ type: "linkPage", page: 1 }).target).toContain("Payment 205");
  expect(change({ type: "linkCheck", id: "AC-C209", checked: false }).tags).toEqual([]);
  expect(change({ type: "linkField", field: "localId", value: "C201" }).tags).toEqual(["@AC_SHOP-1_C201"]);
  const board = form(large, { filePath, kind: "scenario", name: "Payment 0", line: 3 });
  expect(board.render().stories).toHaveLength(50);
  expect(board.change({ type: "linkField", field: "key", value: "test-210" }).stories).toEqual(["TEST-210"]);
});

it("never substitutes a local text ID for an unavailable criterion or an AC project subtask", () => {
  const jira = new Map([["SHOP-1", { title: "Cards", children: new Set(["AC-123"]), criteria: new Map([["AC-123", { label: "Receipt" }]]),
    readable: false, notice: "" }]]);
  const { change, render } = form(source, undefined, "", jira);
  render();
  change({ type: "linkScope", id: 0 });
  expect(change({ type: "linkField", field: "localId", value: "123" }).error).toContain("subtask");
  expect(form(source, undefined, "AC-REMOVED", jira).render().error).toContain("unavailable");
});

it("previews one canonical numbered tag for equivalent local IDs and preserves named codes", () => {
  const { render, change } = form(source);
  const localScope = render().scopes.find(scope => scope.label.includes("Examples · Local"))!;
  change({ type: "linkScope", id: localScope.id });
  for (const value of ["1", "01", "AC1", "AC 1", "AC01", "AC-1", "ac-01"]) {
    expect(change({ type: "linkField", field: "localId", value })).toMatchObject({ localId: value, tags: ["@AC_SHOP-1_1"] });
  }
  expect(change({ type: "linkField", field: "localId", value: "AC-AC1" }).tags).toEqual(["@AC_SHOP-1_AC1"]);
});
