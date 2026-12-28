import { describe, it, expect, vi } from "vitest";
import { FeatureParser } from "../../parsers/feature-parser";
import {
  appendTags,
  authorScenarioTest,
  buildTestTag,
  computeLinkEdit,
  computeUnlinkEdit,
  createAndTagTest,
  LinkEdit,
  linkScenarioPicks,
  UnlinkEdit,
} from "../../traceability/link-scenario";
import { AuthoredTest } from "../../traceability/contracts";
import { buildTraceabilitySnapshot } from "../../traceability/traceability-model";
import { InMemoryTraceabilityAdapter } from "../../traceability/in-memory-adapter";
import { JIRA_KEY_SHAPE, projectFromKey } from "../../xray/xray-adapter";
import { KeyGrammar } from "../../traceability/contracts";

const JIRA_GRAMMAR: KeyGrammar = {
  testPrefix: "TEST_",
  reqPrefix: "REQ_",
  keyShape: JIRA_KEY_SHAPE,
  canonicalizeKey: (key) => key.toUpperCase(),
  projectOf: projectFromKey,
};

function applyEdit(lines: readonly string[], edit: LinkEdit): string[] {
  const next = [...lines];
  if (edit.kind === "insertLine") {next.splice(edit.line, 0, edit.text);}
  else if (edit.kind === "replaceLine") {next[edit.line] = edit.text;}
  return next;
}

// Mirrors the command handler's WorkspaceEdit semantics: split on the document's own EOL (so each
// part is EOL-free line content), apply the structured edit, and rejoin with that EOL.
function applyLinkEditExact(text: string, edit: LinkEdit): string {
  if (edit.kind === "unchanged") {return text;}
  if (edit.kind === "refused") {throw new Error(edit.reason);}
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const parts = text.split(eol);
  if (edit.kind === "insertLine") {parts.splice(edit.line, 0, edit.text);}
  else {parts.splice(edit.line, (edit.lastLine ?? edit.line) - edit.line + 1, edit.text);}
  return parts.join(eol);
}

// The removal twin: a deleteLine drops the whole line and its terminator, a replaceLine swaps the
// EOL-free line content in place.
function applyUnlinkEditExact(text: string, edit: UnlinkEdit): string {
  if (edit.kind === "unchanged") {return text;}
  if (edit.kind === "refused") {throw new Error(edit.reason);}
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const parts = text.split(eol);
  if (edit.kind === "deleteLine") {parts.splice(edit.line, 1);}
  else {parts[edit.line] = edit.text;}
  return parts.join(eol);
}

describe("buildTestTag", () => {
  it("builds the tag from the adapter grammar prefix, never a hard-coded one", () => {
    expect(buildTestTag(JIRA_GRAMMAR, "CALC-1")).toBe("@TEST_CALC-1");
    expect(buildTestTag(new InMemoryTraceabilityAdapter().keyGrammar, "5")).toBe("@TC-5");
  });
});

describe("linkScenarioPicks", () => {
  it("is empty for an unsynced adapter so the command prompts to connect/sync instead of showing a blank picker", () => {
    const adapter = new InMemoryTraceabilityAdapter();
    expect(linkScenarioPicks(adapter.metadata.snapshot())).toEqual([]);
  });

  it("lists synced test cases in numeric key order with their summaries", async () => {
    const adapter = new InMemoryTraceabilityAdapter();
    adapter.seedCatalogue([{ key: "12", summary: "twelve" }, { key: "3", summary: "three" }], []);
    await adapter.metadata.sync({ testKeys: ["12", "3"] });
    expect(linkScenarioPicks(adapter.metadata.snapshot())).toEqual([
      { key: "3", summary: "three" },
      { key: "12", summary: "twelve" },
    ]);
  });
});

describe("computeLinkEdit", () => {
  const lines = (feature: string): string[] => feature.split("\n");

  it("inserts a fresh tag line above a scenario that has no tags", () => {
    const feature = "Feature: F\n\nScenario: Untagged\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 3, "5", new InMemoryTraceabilityAdapter().keyGrammar);
    expect(edit).toEqual({ kind: "insertLine", line: 2, text: "@TC-5" });
  });

  it("inserts a req-prefixed tag in the same shape and position as a test tag", () => {
    const feature = "Feature: F\n\n  Scenario: A\n    Given x\n";
    expect(computeLinkEdit(lines(feature), 3, "CALC-1", JIRA_GRAMMAR, JIRA_GRAMMAR.reqPrefix)).toEqual({
      kind: "insertLine",
      line: 2,
      text: "  @REQ_CALC-1",
    });
  });

  it("re-maps the req tag and leaves the test tag alone when asked for the req prefix", () => {
    const feature = "Feature: F\n\n@REQ_CALC-9 @TEST_CALC-1\nScenario: A\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-8", JIRA_GRAMMAR, JIRA_GRAMMAR.reqPrefix);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@REQ_CALC-8 @TEST_CALC-1" });
  });

  it("preserves indentation when inserting", () => {
    const feature = "Feature: F\n\n  Scenario: Indented\n    Given x\n";
    const edit = computeLinkEdit(lines(feature), 3, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "insertLine", line: 2, text: "  @TEST_CALC-1" });
  });

  it("appends to an existing tag line rather than adding a second line", () => {
    const feature = "Feature: F\n\n@REQ_CALC-9\nScenario: A\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@REQ_CALC-9 @TEST_CALC-1" });
  });

  it("writes a story and criterion before an inline comment while preserving the CRLF line", () => {
    const feature = "Feature: F\r\n  @smoke#ui \t# UI @REQ_CALC-1 @REQ_CALC-2  \r\n  Scenario: A\r\n    Given x\r\n";
    const edit = appendTags(lines(feature), 3, "@REQ_CALC-1 @AC_CALC-1_PAYMENT");
    const result = applyLinkEditExact(feature, edit);
    expect(result).toBe(feature.replace("@smoke#ui", "@smoke#ui @REQ_CALC-1 @AC_CALC-1_PAYMENT"));
    expect(FeatureParser.create().parseFeatureContent(result)?.scenarios[0]?.tags).toEqual([
      "@smoke#ui", "@REQ_CALC-1", "@AC_CALC-1_PAYMENT",
    ]);
  });

  it("links a test key when the key appears only in an inline comment", () => {
    const feature = "Feature: F\n@smoke # check @TEST_CALC-1 and @TEST_CALC-2\nScenario: A\n  Given x\n";
    expect(computeLinkEdit(lines(feature), 3, "CALC-1", JIRA_GRAMMAR)).toEqual({
      kind: "replaceLine", line: 1, text: "@smoke @TEST_CALC-1 # check @TEST_CALC-1 and @TEST_CALC-2",
    });
  });

  it("is idempotent: re-linking the same key is a no-op", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1\nScenario: A\n  Given x\n";
    expect(computeLinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
  });

  it("treats a case-variant existing tag as already linked", () => {
    const feature = "Feature: F\n\n@test_calc-1\nScenario: A\n  Given x\n";
    expect(computeLinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
  });

  it("replaces the existing test tag when a different key is chosen (re-map), keeping req tags", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @REQ_CALC-9\nScenario: A\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-2", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@TEST_CALC-2 @REQ_CALC-9" });
  });

  it("preserves indentation when re-mapping an indented scenario's tag line", () => {
    const feature = "Feature: F\n\n  @TEST_CALC-1\n  Scenario: A\n    Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-2", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "  @TEST_CALC-2" });
  });

  it("re-maps the test tag on a split Examples block, not the outline tag", () => {
    const feature =
      "Feature: F\n\n@TEST_CALC-1\nScenario Outline: O\n  When step <a>\n\n  @TEST_CALC-2\n  Examples: edge\n    | a |\n    | 1 |\n";
    const edit = computeLinkEdit(lines(feature), 8, "CALC-3", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 6, text: "  @TEST_CALC-3" });
  });

  it("re-maps only the first test tag when a scenario line carries several", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario: A\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-9", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@TEST_CALC-9 @TEST_CALC-2" });
  });

  it.each([
    ["one line", "@TEST_CALC-1 @TEST_CALC-2", "@K"],
    ["the same key twice", "@TEST_CALC-2 @test_calc-2", "@K"],
    ["other families around them", "@smoke @TEST_CALC-1 @REQ_CALC-9 @TEST_CALC-2 @wip", "@smoke @K @REQ_CALC-9 @wip"],
    ["two lines", "  @TEST_CALC-1 @smoke\n  @TEST_CALC-2", "  @K @smoke"],
    ["lines with other content", "@TEST_CALC-1\n# note\n@TEST_CALC-2 @TEST_CALC-3\n@wip @TEST_CALC-4", "@K\n# note\n@wip"],
    ["a comment after a removed tag", "@TEST_CALC-1\n@TEST_CALC-2 # was @TEST_CALC-2", "@K\n# was @TEST_CALC-2"],
    ["a removed line above a description", "@TEST_CALC-1\n@TEST_CALC-2\nA description", "@K\nA description"],
  ])("leaves exactly the picked tag on override for %s", (_case, tags, expected) => {
    for (const eol of ["\n", "\r\n"]) {
      const feature = (block: string): string =>
        `@TEST_CALC-7\nFeature: F\n\n${block}\nScenario: A\n  Given x\n`.replaceAll("\n", eol);
      const source = feature(tags);
      const line = lines(source).findIndex((text) => text.startsWith("Scenario:")) + 1;
      for (const key of ["CALC-1", "CALC-2", "CALC-9"]) {
        const result = applyLinkEditExact(source, computeLinkEdit(lines(source), line, key, JIRA_GRAMMAR, JIRA_GRAMMAR.testPrefix, true));
        expect(result).toBe(feature(expected.replace("@K", `@TEST_${key}`)));
      }
    }
  });

  it("keeps the outline's and the other blocks' tags when an Examples block loses a second tag", () => {
    const source = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario Outline: O\n  When <a>\n\n" +
      "  @TEST_CALC-3\n  @TEST_CALC-4\n  Examples: one\n    | a |\n    | 1 |\n\n  @TEST_CALC-5\n  Examples: two\n    | a |\n    | 2 |\n";
    expect(applyLinkEditExact(source, computeLinkEdit(lines(source), 9, "CALC-4", JIRA_GRAMMAR, JIRA_GRAMMAR.testPrefix, true)))
      .toBe(source.replace("  @TEST_CALC-3\n", ""));
  });

  it("leaves an Examples block's tags alone when its outline is re-mapped", () => {
    const source = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario Outline: O\n  When <a>\n\n  @TEST_CALC-3\n  Examples:\n    | a |\n    | 1 |\n";
    expect(applyLinkEditExact(source, computeLinkEdit(lines(source), 4, "CALC-2", JIRA_GRAMMAR, JIRA_GRAMMAR.testPrefix, true)))
      .toBe(source.replace("@TEST_CALC-1 @TEST_CALC-2", "@TEST_CALC-2"));
  });

  it("leaves a Rule's tags alone when its first scenario is re-mapped", () => {
    const source = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nRule: R\n\n  @TEST_CALC-3 @TEST_CALC-4\n  Scenario: A\n    Given x\n";
    expect(applyLinkEditExact(source, computeLinkEdit(lines(source), 7, "CALC-4", JIRA_GRAMMAR, JIRA_GRAMMAR.testPrefix, true)))
      .toBe(source.replace("@TEST_CALC-3 @TEST_CALC-4", "@TEST_CALC-4"));
  });

  it("re-maps the matched token when an earlier tag starts with the same text", () => {
    const feature = "Feature: F\n@TEST_CALC-1_draft @TEST_CALC-1\nScenario: A\n  Given x\n";
    expect(FeatureParser.create().parseFeatureContent(feature)?.scenarios[0]?.tags)
      .toEqual(["@TEST_CALC-1_draft", "@TEST_CALC-1"]);
    expect(applyLinkEditExact(feature, computeLinkEdit(lines(feature), 3, "CALC-2", JIRA_GRAMMAR)))
      .toBe(feature.replace("@TEST_CALC-1\n", "@TEST_CALC-2\n"));
  });

  it.each(["\n", "# note\n", "\n  # note @TEST_CALC-7\n\n"])("treats a tag separated by %j as the scenario's own", (gap) => {
    const feature = `Feature: F\n\n@TEST_CALC-1\n${gap}Scenario: A\n  Given x\n`;
    const scenario = FeatureParser.create().parseFeatureContent(feature)!.scenarios[0]!;
    expect(scenario.tags).toEqual(["@TEST_CALC-1"]);
    const line = scenario.lineNumber;
    expect(computeLinkEdit(lines(feature), line, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
    expect(computeLinkEdit(lines(feature), line, "CALC-2", JIRA_GRAMMAR))
      .toEqual({ kind: "replaceLine", line: 2, text: "@TEST_CALC-2" });
    expect(computeUnlinkEdit(lines(feature), line, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "deleteLine", line: 2 });
    expect(appendTags(lines(feature), line, "@REQ_CALC-3"))
      .toEqual({ kind: "replaceLine", line: 2, text: "@TEST_CALC-1 @REQ_CALC-3" });
  });

  it("never reaches a tag another block claimed or a doc string holds", () => {
    for (const above of ["  Given x", "  | a |", '  """\n@TEST_CALC-1\n  """']) {
      const feature = `Feature: F\n@TEST_CALC-1\nScenario: B\n${above}\n\nScenario: A\n  Given x\n`;
      const line = lines(feature).indexOf("Scenario: A") + 1;
      expect(FeatureParser.create().parseFeatureContent(feature)?.scenarios[1]?.tags).toEqual([]);
      expect(computeUnlinkEdit(lines(feature), line, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
      expect(computeLinkEdit(lines(feature), line, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "insertLine", line: line - 1, text: "@TEST_CALC-1" });
    }
  });

  it("does not repeat a key the scenario already inherits from its Feature", () => {
    const feature = "@TEST_CALC-1\n\nFeature: F\n\nScenario: A\n  Given x\n";
    expect(computeLinkEdit(lines(feature), 5, "calc-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
  });

  it("appends after arbitrary existing tags, preserving their order", () => {
    const feature = "Feature: F\n\n@smoke @REQ_CALC-9 @wip\nScenario: A\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@smoke @REQ_CALC-9 @wip @TEST_CALC-1" });
  });

  it("inserts above a scenario without touching a distant feature-level tag", () => {
    const feature = "@TEST_CALC-1\nFeature: F\n\nScenario: A\n  Given x\n";
    const edit = computeLinkEdit(lines(feature), 4, "CALC-2", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "insertLine", line: 3, text: "@TEST_CALC-2" });
  });

  it("re-maps a scenario's own tag inside a Rule, not the Rule line", () => {
    const feature = "Feature: F\n\nRule: R1\n\n  @TEST_CALC-1\n  Scenario: A\n    Given x\n";
    const edit = computeLinkEdit(lines(feature), 6, "CALC-2", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 4, text: "  @TEST_CALC-2" });
  });

  it("re-maps a CRLF document byte-exact, never leaving a doubled carriage return", () => {
    const feature = "Feature: F\r\n\r\n@TEST_CALC-1\r\nScenario: A\r\n  Given x\r\n";
    const edit = computeLinkEdit(feature.split("\n"), 4, "CALC-2", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@TEST_CALC-2" });
    const result = applyLinkEditExact(feature, edit);
    expect(result).toBe("Feature: F\r\n\r\n@TEST_CALC-2\r\nScenario: A\r\n  Given x\r\n");
    expect(result).not.toContain("\r\r");
  });

  it("is idempotent on a CRLF document", () => {
    const feature = "Feature: F\r\n\r\n@TEST_CALC-1\r\nScenario: A\r\n  Given x\r\n";
    expect(computeLinkEdit(feature.split("\n"), 4, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
  });
});

describe("computeUnlinkEdit", () => {
  const lines = (feature: string): string[] => feature.split("\n");

  it("removes the tag token and its adjoining space when other tags share the line", () => {
    const feature = "Feature: F\n\n@REQ_CALC-9 @TEST_CALC-1\nScenario: A\n  Given x\n";
    const edit = computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@REQ_CALC-9" });
    expect(applyUnlinkEditExact(feature, edit)).toBe("Feature: F\n\n@REQ_CALC-9\nScenario: A\n  Given x\n");
  });

  it("closes up the surrounding tags when the removed tag sits between them", () => {
    const feature = "Feature: F\n\n@smoke @TEST_CALC-1 @wip\nScenario: A\n  Given x\n";
    const edit = computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@smoke @wip" });
  });

  it("removes a leading tag with its trailing space, keeping the following tags", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @REQ_CALC-9\nScenario: A\n  Given x\n";
    const edit = computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@REQ_CALC-9" });
  });

  it("removes only the named test tag when a line carries several", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario: A\n  Given x\n";
    expect(computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR)).toEqual({
      kind: "replaceLine",
      line: 2,
      text: "@TEST_CALC-2",
    });
    expect(computeUnlinkEdit(lines(feature), 4, "CALC-2", JIRA_GRAMMAR)).toEqual({
      kind: "replaceLine",
      line: 2,
      text: "@TEST_CALC-1",
    });
  });

  it("deletes the whole line including its line ending when the tag is alone", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1\nScenario: A\n  Given x\n";
    const edit = computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "deleteLine", line: 2 });
    expect(applyUnlinkEditExact(feature, edit)).toBe("Feature: F\n\nScenario: A\n  Given x\n");
  });

  it("deletes a lone indented tag line, leaving the scenario's indentation intact", () => {
    const feature = "Feature: F\n\n  @TEST_CALC-1\n  Scenario: A\n    Given x\n";
    const edit = computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "deleteLine", line: 2 });
    expect(applyUnlinkEditExact(feature, edit)).toBe("Feature: F\n\n  Scenario: A\n    Given x\n");
  });

  it("removes an outline-level tag from the outline keyword line's tags", () => {
    const feature =
      "Feature: F\n\n@TEST_CALC-1\nScenario Outline: O\n  When step <a>\n\n  Examples:\n    | a |\n    | 1 |\n";
    const edit = computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "deleteLine", line: 2 });
  });

  it("removes the test tag on a split Examples block, not the outline tag", () => {
    const feature =
      "Feature: F\n\n@TEST_CALC-1\nScenario Outline: O\n  When step <a>\n\n  @TEST_CALC-2\n  Examples: edge\n    | a |\n    | 1 |\n";
    const edit = computeUnlinkEdit(lines(feature), 8, "CALC-2", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "deleteLine", line: 6 });
  });

  it("treats a case-variant tag as the same key when removing", () => {
    const feature = "Feature: F\n\n@test_calc-1\nScenario: A\n  Given x\n";
    expect(computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "deleteLine", line: 2 });
  });

  it("removes the req tag under the req prefix, where the default test prefix finds nothing", () => {
    const feature = "Feature: F\n\n@REQ_CALC-9 @TEST_CALC-1\nScenario: A\n  Given x\n";
    expect(computeUnlinkEdit(lines(feature), 4, "CALC-9", JIRA_GRAMMAR, JIRA_GRAMMAR.reqPrefix)).toEqual({
      kind: "replaceLine",
      line: 2,
      text: "@TEST_CALC-1",
    });
    expect(computeUnlinkEdit(lines(feature), 4, "CALC-9", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
  });

  it("is a no-op when the key is not tagged on the scenario", () => {
    const feature = "Feature: F\n\n@REQ_CALC-9\nScenario: A\n  Given x\n";
    expect(computeUnlinkEdit(lines(feature), 4, "CALC-1", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
  });

  it("skips commented keys and leaves the comment in place when unlinking the only tag", () => {
    const feature = "Feature: F\n  @TEST_CALC-1 \t# keep @TEST_CALC-2  \n  Scenario: A\n    Given x\n";
    expect(computeUnlinkEdit(lines(feature), 3, "CALC-2", JIRA_GRAMMAR)).toEqual({ kind: "unchanged" });
    expect(computeUnlinkEdit(lines(feature), 3, "CALC-1", JIRA_GRAMMAR)).toEqual({
      kind: "replaceLine", line: 1, text: "  # keep @TEST_CALC-2  ",
    });
  });

  it("keeps the inline comment separator when unlinking an adjoining tag", () => {
    const feature = "Feature: F\n@smoke@TEST_CALC-1 # keep @TEST_CALC-1\nScenario: A\n  Given x\n";
    expect(computeUnlinkEdit(lines(feature), 3, "CALC-1", JIRA_GRAMMAR)).toEqual({
      kind: "replaceLine", line: 1, text: "@smoke # keep @TEST_CALC-1",
    });
  });

  it("deletes a lone CRLF tag line without leaving a doubled carriage return", () => {
    const feature = "Feature: F\r\n\r\n@TEST_CALC-1\r\nScenario: A\r\n  Given x\r\n";
    const edit = computeUnlinkEdit(feature.split("\n"), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "deleteLine", line: 2 });
    const result = applyUnlinkEditExact(feature, edit);
    expect(result).toBe("Feature: F\r\n\r\nScenario: A\r\n  Given x\r\n");
    expect(result).not.toContain("\r\r");
  });

  it("removes a shared tag on a CRLF line byte-exact, keeping the remaining tag and its EOL", () => {
    const feature = "Feature: F\r\n\r\n@REQ_CALC-9 @TEST_CALC-1\r\nScenario: A\r\n  Given x\r\n";
    const edit = computeUnlinkEdit(feature.split("\n"), 4, "CALC-1", JIRA_GRAMMAR);
    expect(edit).toEqual({ kind: "replaceLine", line: 2, text: "@REQ_CALC-9" });
    const result = applyUnlinkEditExact(feature, edit);
    expect(result).toBe("Feature: F\r\n\r\n@REQ_CALC-9\r\nScenario: A\r\n  Given x\r\n");
    expect(result).not.toContain("\r\r");
  });
});

describe("createAndTagTest", () => {
  const spec = { project: "CALC", summary: "Login", gherkin: "Scenario: Login\n  Given a user" };

  it("creates, then tags, then merges, in that order", async () => {
    const order: string[] = [];

    const created = await createAndTagTest(spec, {
      createTest: () => {
        order.push("create");
        return Promise.resolve<AuthoredTest>({ key: "CALC-9", warnings: [] });
      },
      insertTag: (key) => {
        order.push(`tag ${key}`);
        return Promise.resolve();
      },
      merge: (key) => order.push(`merge ${key}`),
    });

    expect(order).toEqual(["create", "tag CALC-9", "merge CALC-9"]);
    expect(created.key).toBe("CALC-9");
  });

  it("tags and merges nothing when the create answered no readable key, handing the response back", async () => {
    const touched: string[] = [];

    const created = await createAndTagTest(spec, {
      createTest: () => Promise.resolve<AuthoredTest>({ issueId: "45678", warnings: [] }),
      insertTag: (key) => {
        touched.push(key);
        return Promise.resolve();
      },
      merge: (key) => touched.push(key),
    });

    expect(touched).toEqual([]);
    expect(created).toEqual({ issueId: "45678", warnings: [] });
  });

  it("never merges a key whose tag write threw, so the failure reaches the caller intact", async () => {
    const merged: string[] = [];

    await expect(
      createAndTagTest(spec, {
        createTest: () => Promise.resolve<AuthoredTest>({ key: "CALC-9", warnings: [] }),
        insertTag: () => Promise.reject(new Error("refused")),
        merge: (key) => merged.push(key),
      })
    ).rejects.toThrow("refused");
    expect(merged).toEqual([]);
  });
});

describe("authorScenarioTest", () => {
  const spec = { project: "CALC", summary: "Login", gherkin: "Scenario: Login\n  Given a user" };
  const noopUi = { confirm: () => Promise.resolve(true), info: (): void => {}, error: (): void => {} };

  it("reports a keyless remote creation even when the provider cannot return an issue id", async () => {
    const error = vi.fn();
    const insertTag = vi.fn(() => Promise.resolve());
    const merge = vi.fn();
    await authorScenarioTest(spec, "Xray", { ...noopUi, error }, {
      createTest: () => Promise.resolve({ warnings: [] }), insertTag, merge,
    });
    expect(error).toHaveBeenCalledWith("The Xray test was created but its key could not be read back, so the tag was not inserted: add it by hand.");
    expect(insertTag).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  it("never calls createTest when the confirmation modal is dismissed", async () => {
    const createTest = vi.fn(() => Promise.resolve<AuthoredTest>({ key: "CALC-9", warnings: [] }));
    const insertTag = vi.fn(() => Promise.resolve());

    await authorScenarioTest(
      spec,
      "Xray",
      { ...noopUi, confirm: () => Promise.resolve(false) },
      { createTest, insertTag, merge: () => {} }
    );

    expect(createTest).not.toHaveBeenCalled();
    expect(insertTag).not.toHaveBeenCalled();
  });

  it("inserts the tag, merges the key, and shows a success toast after a confirmed create", async () => {
    const inserted: string[] = [];
    const merged: string[] = [];
    const info: string[] = [];

    await authorScenarioTest(
      spec,
      "Xray",
      { confirm: () => Promise.resolve(true), info: (m) => info.push(m), error: () => {} },
      {
        createTest: () => Promise.resolve<AuthoredTest>({ key: "CALC-9", issueId: "1", warnings: [] }),
        insertTag: (key) => {
          inserted.push(key);
          return Promise.resolve();
        },
        merge: (key) => merged.push(key),
      }
    );

    expect(inserted).toEqual(["CALC-9"]);
    expect(merged).toEqual(["CALC-9"]);
    expect(info[0]).toContain("Created CALC-9");
  });

  it("settles a successful create without waiting for its reindex-like warning notification", async () => {
    const warning = "Project CALC may require administrator reindexing";
    const never = new Promise<never>(() => undefined);
    const info = vi.fn((_message: string) => never);

    await authorScenarioTest(
      spec,
      "Xray",
      { confirm: () => Promise.resolve(true), info, error: () => {} },
      {
        createTest: () => Promise.resolve<AuthoredTest>({ key: "CALC-9", warnings: [warning] }),
        insertTag: () => Promise.resolve(),
        merge: () => {},
      }
    );

    expect(info).toHaveBeenCalledWith("Created CALC-9 and linked this scenario. 1 provider warning logged.");
    expect(String(info.mock.calls[0]?.[0])).not.toContain(warning);
  });

  it("never inserts a tag it could not read back; reports the remote write and its issue id instead", async () => {
    const inserted: string[] = [];
    const errors: string[] = [];

    await authorScenarioTest(
      spec,
      "Xray",
      { confirm: () => Promise.resolve(true), info: () => {}, error: (m) => errors.push(m) },
      {
        createTest: () => Promise.resolve<AuthoredTest>({ issueId: "45678", warnings: [] }),
        insertTag: (key) => {
          inserted.push(key);
          return Promise.resolve();
        },
        merge: () => {},
      }
    );

    expect(inserted).toEqual([]);
    expect(errors[0]).toContain("was created");
    expect(errors[0]).toContain("45678");
  });
});

describe("linkScenario end-to-end model update", () => {
  const grammar = new InMemoryTraceabilityAdapter().keyGrammar;

  function snapshotFrom(feature: string): ReturnType<typeof buildTraceabilitySnapshot> {
    const parsed = FeatureParser.create().parseFeatureContent(feature);
    return buildTraceabilitySnapshot(
      [{ filePath: "/ws/a.feature", scenarios: parsed?.scenarios ?? [] }],
      {},
      grammar
    );
  }

  it("moves an untraced scenario into a mapped link after the tag is inserted, and re-running is a no-op", () => {
    const feature = "Feature: F\n\nScenario: Untagged\n  Given x\n";
    const before = snapshotFrom(feature);
    expect(before.links).toEqual([]);
    expect(before.untraced.map((u) => u.scenario.name)).toEqual(["Untagged"]);

    const scenarioLine = before.untraced[0]!.scenario.line;
    const edit = computeLinkEdit(feature.split("\n"), scenarioLine, "5", grammar);
    const linked = applyEdit(feature.split("\n"), edit).join("\n");

    const after = snapshotFrom(linked);
    expect(after.untraced).toEqual([]);
    expect(after.links.map((l) => l.testKey)).toEqual(["5"]);

    const secondEdit = computeLinkEdit(linked.split("\n"), scenarioLine + 1, "5", grammar);
    expect(secondEdit).toEqual({ kind: "unchanged" });
  });
});
