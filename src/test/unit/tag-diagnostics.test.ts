import { describe, it, expect, vi } from "vitest";
import * as tableCells from "../../parsers/table-cells";
import { FeatureParser } from "../../parsers/feature-parser";
import { buildTraceabilitySnapshot } from "../../traceability/traceability-model";
import { computeTagDiagnostics, prefixesOverlap } from "../../traceability/tag-diagnostics";
import { JIRA_KEY_SHAPE, projectFromKey } from "../../xray/xray-adapter";
import { InMemoryTraceabilityAdapter } from "../../traceability/in-memory-adapter";
import { KeyGrammar } from "../../traceability/contracts";

const GRAMMAR: KeyGrammar = {
  testPrefix: "TEST_",
  reqPrefix: "REQ_",
  keyShape: JIRA_KEY_SHAPE,
  canonicalizeKey: (key) => key.toUpperCase(),
  projectOf: projectFromKey,
};

const messages = (feature: string, grammar: KeyGrammar = GRAMMAR): string[] =>
  computeTagDiagnostics(feature, grammar).map((d) => d.message);

describe("computeTagDiagnostics rule 1: one test tag per unit", () => {
  it("ignores test keys and requirement suggestions mentioned in tag comments", () => {
    expect(messages("Feature: F\n@TEST_CALC-1  # @TEST_CALC-2 @CALC-3\nScenario: A\n Given x")).toEqual([]);
  });

  it.each(["Examples", "Scenarios"])("keeps each tagged %s block its own unit", (keyword) => {
    const block = (key: string): string => `\n  @TEST_${key}\n  ${keyword}:\n    | a |\n    | 1 |\n`;
    const outline = `Feature: F\nScenario Outline: O\n  Given <a>\n${block("CALC-1")}${block("CALC-2")}`;
    expect(messages(`${outline}\n@TEST_CALC-3\nScenario: A\n  Given x\n`)).toEqual([]);
  });

  it("flags each test tag when a scenario carries more than one", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario: A\n  Given x\n";
    const diags = computeTagDiagnostics(feature, GRAMMAR);
    expect(diags).toHaveLength(2);
    expect(diags.every((d) => d.message.includes("more than one test tag"))).toBe(true);
    expect(diags[0]).toMatchObject({ line: 2, startCol: 0, endCol: 12 });
    expect(diags[1]).toMatchObject({ line: 2, startCol: 13, endCol: 25 });
  });

  it("flags an outline carrying two test tags", () => {
    const feature =
      "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario Outline: O\n  When step <a>\n\n  Examples:\n    | a |\n    | 1 |\n";
    const diags = computeTagDiagnostics(feature, GRAMMAR);
    expect(diags).toHaveLength(2);
    expect(diags.every((d) => d.message.includes("Scenario Outline"))).toBe(true);
  });

  it("flags a split Examples block carrying two test tags while leaving the outline tag alone", () => {
    const feature =
      "Feature: F\n\n@TEST_CALC-1\nScenario Outline: O\n  When step <a>\n\n  @TEST_CALC-2 @TEST_CALC-3\n  Examples: edge\n    | a |\n    | 1 |\n";
    const diags = computeTagDiagnostics(feature, GRAMMAR);
    expect(diags).toHaveLength(2);
    expect(diags.every((d) => d.message.includes("Examples block"))).toBe(true);
    expect(diags.every((d) => d.line === 6)).toBe(true);
  });

  it.each(["Scenario", "Example"])("keeps test tags on a %s and its Examples in their own units", (keyword) => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-1", `${keyword}: Pay`, "  Given a <method> payment",
      "  @TEST_CALC-2 @TEST_CALC-3", "  Examples: Cash", "    | method |", "    | coins |",
      "@TEST_CALC-4", "Example: Pay by card", "  Given a card payment",
    ].join("\n");

    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([
      expect.objectContaining({ line: 4, startCol: 2, message: expect.stringContaining("Examples block") }),
      expect.objectContaining({ line: 4, startCol: 15, message: expect.stringContaining("Examples block") }),
    ]);
  });
});

describe("computeTagDiagnostics rule 2/5: a test key across independent units", () => {
  it("flags the same key mapped on two independent scenarios", () => {
    const feature =
      "Feature: F\n\n@TEST_CALC-1\nScenario: A\n  Given x\n\n@TEST_CALC-1\nScenario: B\n  Given y\n";
    const diags = messages(feature);
    expect(diags).toHaveLength(2);
    expect(diags.every((m) => m.includes("more than one scenario"))).toBe(true);
  });

  it("flags a feature-level test tag inherited by multiple scenarios (rule 5)", () => {
    const feature =
      "@TEST_CALC-1\nFeature: F\n\nScenario: A\n  Given x\n\nScenario: B\n  Given y\n";
    const diags = computeTagDiagnostics(feature, GRAMMAR);
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({ line: 0 });
    expect(diags[0]!.message).toContain("inherited by multiple scenarios");
  });

  it("does not flag a feature-level test tag on a single-scenario feature", () => {
    const feature = "@TEST_CALC-1\nFeature: F\n\nScenario: A\n  Given x\n";
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([]);
  });
});

describe("computeTagDiagnostics: Gherkin inheritance semantics", () => {
  it("warns on a Rule tag inherited by two scenarios", () => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  Scenario: Browse", "    Given a browser",
      "  Scenario: Pay", "    Given a basket", "Rule: Retail", "  Scenario: Shop", "    Given a shop",
    ].join("\n");
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([{
      line: 1, startCol: 0, endCol: 12, severity: "warning",
      message: "Rule-level test CALC-9 is mapped on more than one scenario; a test maps to exactly one scenario.",
    }]);
  });

  it("keeps a Rule test tag within its own scope and honours a block-specific test tag", () => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  Scenario Outline: Pay with <card>",
      "    Given a <card>", "    Examples: Default", "      | card |", "      | Visa |",
      "    @TEST_CALC-10", "    Examples: Alternate", "      | card |", "      | Amex |",
      "Rule: Retail", "  Scenario: Shop", "    Given a shop",
    ].join("\n");
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([]);
  });

  it("flags both sources of conflicting test keys on the same scenario", () => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  @TEST_CALC-10", "  Scenario: Shop",
    ].join("\n");
    const parsed = FeatureParser.create().parseFeatureContent(feature)!;
    const snapshot = buildTraceabilitySnapshot([parsed], {}, GRAMMAR);
    expect(snapshot.links.map(({ testKey, scenario }) => [testKey, scenario.name]))
      .toEqual([["CALC-9", "Shop"], ["CALC-10", "Shop"]]);
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([
      expect.objectContaining({ line: 1, startCol: 0, message: expect.stringContaining("more than one test tag") }),
      expect.objectContaining({ line: 3, startCol: 2, message: expect.stringContaining("more than one test tag") }),
    ]);
  });

  it("uses the Examples block mapping when every outline row has a block test key", () => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  Scenario: Browse", "    Given a browser",
      "  Scenario Outline: Pay with <card>", "    Given a <card>", "    @TEST_CALC-10", "    Examples: Cards",
      "      | card |", "      | Visa |",
    ].join("\n");
    const parsed = FeatureParser.create().parseFeatureContent(feature)!;
    const snapshot = buildTraceabilitySnapshot([parsed], {}, GRAMMAR);
    expect(snapshot.links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line]))
      .toEqual([["CALC-9", "scenario", 4], ["CALC-10", "examplesBlock", 9]]);
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([]);
  });

  it("warns on the inherited outline mapping when only some rows are mapped by a block", () => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  Scenario: Browse", "    Given a browser",
      "  Scenario Outline: Pay with <card>", "    Given a <card>", "    @TEST_CALC-10", "    Examples: Cards",
      "      | card |", "      | Visa |", "    Scenarios: Default", "      | card |", "      | Debit |",
    ].join("\n");
    const parsed = FeatureParser.create().parseFeatureContent(feature)!;
    const snapshot = buildTraceabilitySnapshot([parsed], {}, GRAMMAR);
    expect(snapshot.links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line])).toEqual([
      ["CALC-9", "scenario", 4], ["CALC-9", "outline", 6], ["CALC-10", "examplesBlock", 9],
    ]);
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([
      expect.objectContaining({ line: 1, message: expect.stringContaining("mapped on more than one scenario") }),
    ]);
  });

  it("uses the outline mapping when tagged Examples has no valid data row", () => {
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  Scenario: Browse", "  Scenario Outline: Pay",
      "    @TEST_CALC-10", "    Examples: Cards", "      | card |", String.raw`      | incomplete\|`,
    ].join("\n");
    const parsed = FeatureParser.create().parseFeatureContent(feature)!;
    const snapshot = buildTraceabilitySnapshot([parsed], {}, GRAMMAR);
    expect(snapshot.links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line]))
      .toEqual([["CALC-9", "scenario", 4], ["CALC-9", "outline", 5]]);
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([
      expect.objectContaining({ line: 1, message: expect.stringContaining("mapped on more than one scenario") }),
    ]);
  });

  it("reads only the header and first data row per populated Examples block", () => {
    const header = "      | " + "card".repeat(2625) + " |";
    const feature = [
      "Feature: Checkout", "@TEST_CALC-9", "Rule: Web", "  Scenario: Browse",
      "  Scenario Outline: Pay", "    @TEST_CALC-10", "    Examples: Cards", header,
      ...Array.from({ length: 3000 }, (_, index) => `      | ${index} |`),
      "    Examples: Default", "      | card |", "      | Visa |",
    ].join("\n");
    const parseFeature = vi.spyOn(FeatureParser.prototype, "parseFeatureContent");
    const parseRow = vi.spyOn(tableCells, "parseRow");
    try {
      expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([
        expect.objectContaining({ line: 1, message: expect.stringContaining("mapped on more than one scenario") }),
      ]);
      expect(parseFeature).not.toHaveBeenCalled();
      expect(parseRow.mock.calls).toEqual([
        [header.trim()], ["| 0 |"], ["| card |"], ["| Visa |"],
      ]);
    } finally {
      parseRow.mockRestore();
      parseFeature.mockRestore();
    }
  });

  it("still inherits feature-level tags into scenarios nested under a Rule", () => {
    const feature =
      "@TEST_CALC-1\nFeature: F\n\nRule: R1\n\n  Scenario: A\n    Given x\n\n  Scenario: B\n    Given y\n";
    const diags = computeTagDiagnostics(feature, GRAMMAR);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toContain("inherited by multiple scenarios");
  });
});

describe("computeTagDiagnostics: permitted shapes", () => {
  it("permits multiple requirement tags with a single test tag (rule 3)", () => {
    const feature = "Feature: F\n\n@REQ_CALC-9 @REQ_CALC-8 @TEST_CALC-1\nScenario: A\n  Given x\n";
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([]);
  });

  it("permits a clean one-test one-scenario mapping", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @REQ_CALC-9\nScenario: A\n  Given x\n";
    expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([]);
  });
});

describe("computeTagDiagnostics: non-Jira grammar", () => {
  it("lints through the active adapter's grammar (in-memory numeric keys)", () => {
    const grammar = new InMemoryTraceabilityAdapter().keyGrammar;
    const feature = "Feature: F\n\n@TC-1 @TC-2\nScenario: A\n  Given x\n";
    const diags = computeTagDiagnostics(feature, grammar);
    expect(diags).toHaveLength(2);
    expect(diags.every((d) => d.message.includes("more than one test tag"))).toBe(true);
  });
});

describe("computeTagDiagnostics: doc-string fences", () => {
  it("never treats tags or scenario keywords inside triple-quote or backtick fences as units", () => {
    const triple =
      'Feature: F\n\n@TEST_CALC-1\nScenario: A\n  Given a doc:\n  """\n  @TEST_CALC-1\n  Scenario: fake\n  """\n';
    expect(computeTagDiagnostics(triple, GRAMMAR)).toEqual([]);
    const backtick =
      "Feature: F\n\n@TEST_CALC-1\nScenario: A\n  Given a doc:\n  ```\n  @TEST_CALC-1\n  Scenario: fake\n  ```\n";
    expect(computeTagDiagnostics(backtick, GRAMMAR)).toEqual([]);
  });
});

describe("computeTagDiagnostics: prefix suggestion (F5 finding #4)", () => {
  it("suggests the prefixed form for a key-shaped tag missing the test prefix", () => {
    const feature = "Feature: F\n\n@APEX-5\nScenario: A\n  Given x\n";
    const diags = computeTagDiagnostics(feature, GRAMMAR);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @TEST_APEX-5? Tags link to tests only with the TEST_ prefix.");
    expect(diags[0]).toMatchObject({ line: 2, startCol: 0, endCol: 7 });
  });

  it("marks the prefix suggestion Information while rule violations stay Warning", () => {
    const suggestion = computeTagDiagnostics("Feature: F\n\n@APEX-5\nScenario: A\n  Given x\n", GRAMMAR);
    expect(suggestion[0]!.severity).toBe("information");
    const violations = computeTagDiagnostics("Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario: A\n  Given x\n", GRAMMAR);
    expect(violations).toHaveLength(2);
    expect(violations.every((d) => d.severity === "warning")).toBe(true);
  });

  it("does not suggest for a tag already carrying the test or req prefix", () => {
    expect(computeTagDiagnostics("Feature: F\n\n@TEST_APEX-5\nScenario: A\n  Given x\n", GRAMMAR)).toEqual([]);
    expect(computeTagDiagnostics("Feature: F\n\n@REQ_APEX-5\nScenario: A\n  Given x\n", GRAMMAR)).toEqual([]);
  });

  it("does not suggest for a non-key-shaped tag", () => {
    expect(computeTagDiagnostics("Feature: F\n\n@smoke\nScenario: A\n  Given x\n", GRAMMAR)).toEqual([]);
    expect(computeTagDiagnostics("Feature: F\n\n@ui\nScenario: A\n  Given x\n", GRAMMAR)).toEqual([]);
  });

  it("never nags a lowercase or mixed-case key-shaped tag (team convention, not a dropped prefix)", () => {
    for (const body of ["@apex-5", "@v2-1", "@iso-8601", "@sprint-42", "@Apex-5"]) {
      const feature = `Feature: F\n\n${body}\nScenario: A\n  Given x\n`;
      expect(computeTagDiagnostics(feature, GRAMMAR)).toEqual([]);
    }
  });

  it("rewrites a wrong-separator test form to the joined key rather than doubling the prefix", () => {
    const diags = computeTagDiagnostics("Feature: F\n\n@TEST-APEX-5\nScenario: A\n  Given x\n", GRAMMAR);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @TEST_APEX-5? Tags link to tests only with the TEST_ prefix.");
  });

  it("rewrites a wrong-separator req form with the requirement-worded message", () => {
    const diags = computeTagDiagnostics("Feature: F\n\n@REQ-APEX-5\nScenario: A\n  Given x\n", GRAMMAR);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @REQ_APEX-5? Tags link to requirements only with the REQ_ prefix.");
  });

  it("keeps the plain suggestion when the strip remainder is not key-shaped (@TEST-5)", () => {
    const diags = computeTagDiagnostics("Feature: F\n\n@TEST-5\nScenario: A\n  Given x\n", GRAMMAR);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @TEST_TEST-5? Tags link to tests only with the TEST_ prefix.");
  });

  it("applies the wrong-separator strip against a lowercase custom prefix word", () => {
    const grammar: KeyGrammar = { ...GRAMMAR, testPrefix: "xt-" };
    const diags = computeTagDiagnostics("Feature: F\n\n@XT_APEX-5\nScenario: A\n  Given x\n", grammar);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @xt-APEX-5? Tags link to tests only with the xt- prefix.");
  });

  it("suggests prefixes for Rule tags and ignores Background tags", () => {
    const aboveRule = "Feature: F\n\n@APEX-5\nRule: R1\n\n  Scenario: A\n    Given x\n";
    expect(computeTagDiagnostics(aboveRule, GRAMMAR)).toEqual([expect.objectContaining({
      line: 2, startCol: 0, message: expect.stringContaining("Did you mean @TEST_APEX-5?"),
    })]);
    const aboveBackground = "Feature: F\n\n@APEX-5\nBackground:\n  Given x\n\nScenario: A\n  Given y\n";
    expect(computeTagDiagnostics(aboveBackground, GRAMMAR)).toEqual([]);
  });

  it("suggests for feature-level and outline tags too", () => {
    const featureLevel = computeTagDiagnostics("@APEX-5\nFeature: F\n\nScenario: A\n  Given x\n", GRAMMAR);
    expect(featureLevel).toHaveLength(1);
    expect(featureLevel[0]).toMatchObject({ line: 0 });
    expect(featureLevel[0]!.message).toContain("@TEST_APEX-5");
    const outline = computeTagDiagnostics(
      "Feature: F\n\n@APEX-5\nScenario Outline: O\n  When step <a>\n\n  Examples:\n    | a |\n    | 1 |\n",
      GRAMMAR
    );
    expect(outline).toHaveLength(1);
    expect(outline[0]!.message).toContain("@TEST_APEX-5");
  });

  it("interpolates the active grammar's prefix rather than a hard-coded TEST_", () => {
    const grammar: KeyGrammar = { ...GRAMMAR, testPrefix: "xt-" };
    const diags = computeTagDiagnostics("Feature: F\n\n@APEX-5\nScenario: A\n  Given x\n", grammar);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @xt-APEX-5? Tags link to tests only with the xt- prefix.");
  });

  it("stays silent on a mixed-case wrong-separator body (uppercase gate precedes the strip)", () => {
    expect(computeTagDiagnostics("Feature: F\n\n@TEST-apex-5\nScenario: A\n  Given x\n", GRAMMAR)).toEqual([]);
    expect(computeTagDiagnostics("Feature: F\n\n@Test-APEX-5\nScenario: A\n  Given x\n", GRAMMAR)).toEqual([]);
  });

  it("skips the separator strip when a prefix word strips to empty (testPrefix '_')", () => {
    const grammar: KeyGrammar = { ...GRAMMAR, testPrefix: "_" };
    const diags = computeTagDiagnostics("Feature: F\n\n@APEX-5\nScenario: A\n  Given x\n", grammar);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toBe("Did you mean @_APEX-5? Tags link to tests only with the _ prefix.");
  });
});

describe("prefixesOverlap: rule 4 config-level guard", () => {
  it("detects equal, forward-overlapping, and reverse-overlapping prefixes; clean prefixes pass", () => {
    expect(prefixesOverlap(GRAMMAR)).toBe(false);
    expect(prefixesOverlap({ ...GRAMMAR, reqPrefix: "TEST_" })).toBe(true);
    // test prefix contains req prefix (test.startsWith(req)).
    expect(prefixesOverlap({ ...GRAMMAR, reqPrefix: "TE" })).toBe(true);
    // req prefix contains test prefix (req.startsWith(test)).
    expect(prefixesOverlap({ ...GRAMMAR, testPrefix: "TE", reqPrefix: "TEST_" })).toBe(true);
  });

  it("emits no per-file diagnostics while the prefixes overlap (surfaced once elsewhere)", () => {
    const feature = "Feature: F\n\n@TEST_CALC-1 @TEST_CALC-2\nScenario: A\n  Given x\n";
    expect(computeTagDiagnostics(feature, { ...GRAMMAR, reqPrefix: "TE" })).toEqual([]);
  });
});
