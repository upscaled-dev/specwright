import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { describe, it, expect, vi } from "vitest";
import { FeatureParser, isOutlineExampleRow, scenarioDisplayName } from "../../parsers/feature-parser";
import { Logger } from "../../utils/logger";
import { OutlineExampleRow, OutlineStub, RegularScenario, Scenario } from "../../types";

function makeLoggerMock(): Logger {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
  return logger;
}

/**
 * Unit tests for the Gherkin parser at src/parsers/feature-parser.ts.
 *
 * Most tests use inline Gherkin strings via `parseFeatureContent` so they are pure.
 * Five tests read from disk: the four pinned CodeLens counts and the `parseFeatureFile` sanity
 * check, which proves the fs path works.
 *
 * The files under src/test/unit/fixtures/ are snapshots of features/ taken from git history.
 * The repo-root features/ directory is a live manual-testing sandbox whose tags and scenarios
 * drift, so the pinned lens counts must never read it. The snapshots carry a .feature.txt
 * extension on purpose, so workspace feature discovery never picks them up.
 */

const FIXTURES_DIR = path.resolve(__dirname, "fixtures");

const NL = "\n";
const lines = (...rows: string[]): string => rows.join(NL);

describe("FeatureParser.parseFeatureContent: invalid input", () => {
  it("ignores orphan steps and stops collecting Background steps at narrative text", () => {
    const parsed = FeatureParser.create().parseFeatureContent(lines(
      "Feature: Checkout", "Given an orphan step", "Some feature description", "Background:",
      "  Given a basket", "    | item |", "    | apple |", "End of background description",
      "  Given another orphan step", "Scenario: Pay", "  When I pay", "Some scenario description",
    ));
    expect(parsed?.scenarios).toHaveLength(1);
    expect(parsed?.scenarios[0]).toMatchObject({
      name: "Pay", steps: ["When I pay"], backgroundSteps: ["Given a basket"],
    });
  });

  it.each(["", "# drafting a feature"])("offers no CodeLens before a Feature or Scenario is written: %s", (text) => {
    expect(FeatureParser.create().provideScenarioCodeLenses(text, "/ws/draft.feature")).toEqual([]);
  });

  it("keeps unnamed scenarios and outlines discoverable while the user types", () => {
    const logger = makeLoggerMock();
    const parsed = FeatureParser.create(logger).parseFeatureContent(lines(
      "Feature: Checkout", "Scenario:", "  Given a basket", "Scenario Outline:", "  Given a <method> payment",
    ));
    expect(parsed?.scenarios.map((scenario) => scenario.name)).toEqual(["Unnamed Scenario", "Unnamed Scenario Outline"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Empty scenario name"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Empty scenario outline name"));
  });

  it("retains rule and background context on an outline before examples exist", () => {
    const parsed = FeatureParser.create().parseFeatureContent(lines(
      "Feature: Checkout", "Background:", "  Given a basket", "Rule: Payments", "Background:",
      "  Given a payment provider", "Scenario Outline: Pay with <method>", "  When I pay with <method>",
    ));
    expect(parsed?.scenarios[0]).toMatchObject({ name: "Pay with <method>", ruleName: "Payments",
      backgroundSteps: ["Given a basket", "Given a payment provider"], isScenarioOutline: true });
  });

  it("uses a readable positional name for an unfinished example header", () => {
    const parsed = FeatureParser.create().parseFeatureContent(lines(
      "Feature: Checkout", "Rule:", "Scenario Outline: Pay", "  Given <method>",
      "Examples:", "  | method |        |", "  | cash   | receipt |",
    ));
    expect(parsed?.scenarios[0]?.name).toContain("param1: receipt");
    expect(parsed?.scenarios[0]?.ruleName).toBeUndefined();
  });

  it("returns null for an empty string", () => {
    const parser = FeatureParser.create();
    expect(parser.parseFeatureContent("")).toBeNull();
  });

  it("returns null for content that has no Feature: line", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Scenario: orphan scenario without a feature",
      "  Given I have 0 widgets"
    );
    expect(parser.parseFeatureContent(content)).toBeNull();
  });
});

describe("FeatureParser.parseFeatureContent: plain feature", () => {
  it("ignores commented keys on feature, outline and Examples tag lines", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "@feature # @REQ_SHOP-1",
      "Feature: Payments",
      "  @payment#card  # @REQ_SHOP-2",
      "  Scenario Outline: Pay <amount>",
      "    Given a payment of <amount>",
      "    @invoice\t# @TEST_SHOP-3",
      "    Examples: Invoices",
      "      | amount |",
      "      | 10     |",
    );
    expect(parser.parseFeatureContent(content)?.scenarios).toMatchObject([
      { tags: ["@feature", "@payment#card", "@invoice"], examplesBlockTags: ["@invoice"] },
    ]);
  });

  it("parses two scenarios with names and tags", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Plain",
      "",
      "  @smoke",
      "  Scenario: First",
      "    Given I have 0 widgets",
      "",
      "  @smoke @critical",
      "  Scenario: Second",
      "    Given I have 1 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.feature).toBe("Plain");
    expect(parsed!.scenarios).toHaveLength(2);
    expect(parsed!.scenarios[0]!.name).toBe("First");
    expect(parsed!.scenarios[0]!.tags).toEqual(["@smoke"]);
    expect(parsed!.scenarios[1]!.name).toBe("Second");
    expect(parsed!.scenarios[1]!.tags).toEqual(["@smoke", "@critical"]);
  });
});

describe("FeatureParser.parseFeatureContent: Gherkin * step keyword", () => {
  it("parses mixed Given/*/* steps as scenario steps in order", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Asterisk",
      "",
      "  Scenario: Login",
      "    Given I am on the login page",
      "    * I have valid credentials",
      "    * I click the login button",
      "    Then I see the dashboard"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    expect(parsed!.scenarios[0]!.steps).toEqual([
      "Given I am on the login page",
      "* I have valid credentials",
      "* I click the login button",
      "Then I see the dashboard",
    ]);
  });

  it("parses a scenario whose steps are all * keywords", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: All Asterisks",
      "",
      "  Scenario: Dangling",
      "    * step one",
      "    * step two",
      "    * step three"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    expect(parsed!.scenarios[0]!.steps).toEqual([
      "* step one",
      "* step two",
      "* step three",
    ]);
  });
});

describe("FeatureParser.parseFeatureContent: Background propagation", () => {
  it("prepends feature-level Background as backgroundSteps on each scenario", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: With Background",
      "",
      "  Background:",
      "    Given I have 0 widgets",
      "    And I add 1 widget",
      "",
      "  Scenario: A",
      "    When I add 1 widget",
      "    Then I have 2 widgets total",
      "",
      "  Scenario: B",
      "    When I add 2 widgets",
      "    Then I have 3 widgets total"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    for (const s of parsed!.scenarios) {
      expect(s.backgroundSteps).toEqual([
        "Given I have 0 widgets",
        "And I add 1 widget",
      ]);
      // Background steps are stored separately, not folded into `steps`
      expect(s.steps).not.toContain("Given I have 0 widgets");
    }
  });
});

describe("FeatureParser.parseFeatureContent: Rule scoping", () => {
  it("associates scenarios under a Rule: with the rule name via ruleName", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Rules",
      "",
      "  Rule: Adding",
      "    Scenario: Add one",
      "      Given I add 1 widget",
      "",
      "  Rule: Removing",
      "    Scenario: Remove one",
      "      When I remove 1 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    expect(parsed!.scenarios[0]!.ruleName).toBe("Adding");
    expect(parsed!.scenarios[1]!.ruleName).toBe("Removing");
  });
});

describe("FeatureParser.parseFeatureContent: Background stacking", () => {
  it("stacks feature- and rule-level Backgrounds in [feature, rule] order on scenarios inside the rule", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Stacked",
      "",
      "  Background:",
      "    Given I have 0 widgets",
      "",
      "  Rule: Adding",
      "",
      "    Background:",
      "      Given I add 1 widget",
      "",
      "    Scenario: Inner",
      "      When I add 1 widget",
      "      Then I have 2 widgets total"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    const s = parsed!.scenarios[0]!;
    expect(s.ruleName).toBe("Adding");
    expect(s.backgroundSteps).toEqual([
      "Given I have 0 widgets", // feature-level first
      "Given I add 1 widget",   // then rule-level
    ]);
  });
});

describe("FeatureParser.parseFeatureContent: Scenario Outline (single Examples)", () => {
  it("expands one scenario per example row, naming them '<idx>: <outline> - <header>: <value>, ...'", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Outline",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "    When I add <added> widgets",
      "    Then I have <total> widgets total",
      "",
      "    Examples:",
      "      | start | added | total |",
      "      | 0     | 1     | 1     |",
      "      | 2     | 2     | 4     |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    expect(parsed!.scenarios[0]!.name).toBe(
      "1: Adding - start: 0, added: 1, total: 1"
    );
    expect(parsed!.scenarios[1]!.name).toBe(
      "2: Adding - start: 2, added: 2, total: 4"
    );
    expect(parsed!.scenarios[0]!.isScenarioOutline).toBe(true);
  });
});

describe("FeatureParser.parseFeatureContent: Scenario Outline (multiple Examples)", () => {
  it("sums rows across every Examples block", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Multi-examples",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples: happy",
      "      | start |",
      "      | 0     |",
      "      | 1     |",
      "",
      "    Examples: edge",
      "      | start |",
      "      | 10    |",
      "      | 99    |",
      "      | 100   |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(5); // 2 + 3
    // Example index restarts at 1 and increments across all blocks
    expect(parsed!.scenarios[0]!.name).toMatch(/^1: Adding - start: 0/);
    expect(parsed!.scenarios[1]!.name).toMatch(/^2: Adding - start: 1/);
    expect(parsed!.scenarios[2]!.name).toMatch(/^3: Adding - start: 10/);
    expect(parsed!.scenarios[4]!.name).toMatch(/^5: Adding - start: 100/);
  });
});

describe("FeatureParser.parseFeatureContent: Named Examples blocks", () => {
  it("preserves the names and tags of Examples and Scenarios blocks", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Named",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples: happy path",
      "      | start |",
      "      | 0     |",
      "",
      "    @edge",
      "    Scenarios: edge cases",
      "      | start |",
      "      | 99    |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    const s0 = parsed!.scenarios[0]!;
    const s1 = parsed!.scenarios[1]!;
    expect(isOutlineExampleRow(s0) ? s0.examplesBlockName : undefined).toBe("happy path");
    expect(s1).toMatchObject({ examplesBlockName: "edge cases", examplesBlockTags: ["@edge"] });
    expect(s1.scenarioTags).toBeUndefined();
    expect(s1.gherkin).toContain("@edge\n    Scenarios: edge cases");
  });
});

describe("FeatureParser.parseFeatureContent: Tag inheritance (positive)", () => {
  it("merges outline-level and Examples-block tags onto each expanded scenario", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Tagged",
      "",
      "  @outlineTag",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    @critical",
      "    Examples: edge",
      "      | start |",
      "      | 0     |",
      "      | 1     |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    for (const s of parsed!.scenarios) {
      expect(s.tags).toEqual(["@outlineTag", "@critical"]);
      expect(isOutlineExampleRow(s) ? s.examplesBlockTags : undefined).toEqual(["@critical"]);
    }
  });
});

describe("FeatureParser.parseFeatureContent: Tag inheritance", () => {
  it("propagates feature-level tags but NOT rule-level tags onto scenario.tags", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "@featureLevel",
      "Feature: Bleed",
      "",
      "  @ruleLevel",
      "  Rule: Adding",
      "",
      "    Scenario: Plain",
      "      Given I add 1 widget"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    const s = parsed!.scenarios[0]!;
    expect(s.tags).toEqual(["@featureLevel"]);
    expect(s.tags).not.toContain("@ruleLevel");
  });

  it("applies feature-level tags to every scenario, before the scenario's own tags", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "@featureLevel",
      "Feature: AllScenarios",
      "",
      "  Scenario: First",
      "    Given I have 0 widgets",
      "",
      "  @own",
      "  Scenario: Second",
      "    Given I have 1 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    expect(parsed!.scenarios[0]!.tags).toEqual(["@featureLevel"]);
    expect(parsed!.scenarios[1]!.tags).toEqual(["@featureLevel", "@own"]);
  });
});

describe("FeatureParser.provideScenarioCodeLenses: counts per fixture", () => {
  function readFixture(name: string): string {
    return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf-8");
  }

  it("background.feature: 1 Run Feature + 1 tag prompt + 2 scenarios * 2 = 6", () => {
    const parser = FeatureParser.create();
    const content = readFixture("background.feature.txt");
    const lenses = parser.provideScenarioCodeLenses(content, "background.feature");
    expect(lenses).toHaveLength(6);
  });

  it("rules.feature: 1 Run Feature + 1 tag (@rules) + 3 scenarios * 2 = 8", () => {
    const parser = FeatureParser.create();
    const content = readFixture("rules.feature.txt");
    const lenses = parser.provideScenarioCodeLenses(content, "rules.feature");
    expect(lenses).toHaveLength(8);
  });

  it("outline-multi-examples.feature: 1 Run Feature + 1 tag prompt + 1 outline*2 + 5 rows*2 = 14", () => {
    const parser = FeatureParser.create();
    const content = readFixture("outline-multi-examples.feature.txt");
    const lenses = parser.provideScenarioCodeLenses(content, "outline-multi-examples.feature");
    expect(lenses).toHaveLength(14);
  });

  it("complex.feature: 1 Run Feature + 1 tag prompt + 2 scenarios*2 + 1 outline*2 + 2 rows*2 = 12", () => {
    const parser = FeatureParser.create();
    const content = readFixture("complex.feature.txt");
    const lenses = parser.provideScenarioCodeLenses(content, "complex.feature");
    expect(lenses).toHaveLength(12);
  });

  it("offers no tag-expression CodeLens when the feature has no tags", () => {
    const lenses = FeatureParser.create().provideScenarioCodeLenses(
      "Feature: Plain\nScenario: One\n  Given a step\n",
      "plain.feature"
    );
    expect(lenses.filter((lens) =>
      lens.command?.command === "playwrightBddRunner.runFeatureFileWithTags"
    )).toEqual([]);
  });
});

describe("FeatureParser.provideScenarioCodeLenses: Gherkin keyword synonyms", () => {
  it("offers outline and row lenses on their source lines for an Example with Examples", () => {
    const file = "/ws/checkout.feature";
    const content = lines(
      "Feature: Checkout", "Example: Pay", "  Given a <method> payment",
      "  Examples:", "    | method |", "    | cash |",
    );
    const lenses = FeatureParser.create().provideScenarioCodeLenses(content, file);

    expect(lenses.filter((lens) => lens.command?.command === "playwrightBddRunner.runScenario")
      .map((lens) => [lens.command?.title, lens.range.start.line, lens.command?.arguments])).toEqual([
      ["▶️ Run Scenario Outline", 1, [file, 2, "Pay"]],
      ["▶️ Run Example", 5, [file, 6, "1: Pay - method: cash"]],
    ]);
  });

  it("emits Run/Debug lenses for 'Scenario Template:' (treated as an outline) and 'Example:'", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Synonyms",
      "",
      "  Scenario Template: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples:",
      "      | start |",
      "      | 0     |",
      "",
      "  Example: Solo",
      "    Given I have 0 widgets"
    );
    const titles = parser
      .provideScenarioCodeLenses(content, "synonyms.feature")
      .map((l) => l.command?.title ?? "");
    expect(titles).toContain("▶️ Run Scenario Outline");
    expect(titles).toContain("🐛 Debug Scenario Outline");
    expect(titles).toContain("▶️ Run Scenario");
    expect(titles).toContain("🐛 Debug Scenario");
  });
});

describe("FeatureParser.provideScenarioCodeLenses: doc strings", () => {
  const tagLensCount = (content: string): number => FeatureParser.create()
    .provideScenarioCodeLenses(content, "fenced.feature")
    .filter((lens) =>
      lens.command?.command === "playwrightBddRunner.runFeatureFileWithTags"
    ).length;

  it("ignores tag-shaped doc-string text but keeps one lens for a real tag", () => {
    const docString = [
      "Feature: Fenced",
      "  Scenario: Real",
      "    Then the text is:",
      "      \"\"\"",
      "      @example",
      "      \"\"\"",
    ];

    expect(tagLensCount(lines(...docString))).toBe(0);
    expect(tagLensCount(lines("@real", ...docString))).toBe(1);
  });

  it("offers no lens for a Scenario line inside a doc string, which is text the parser never sees", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Fenced",
      "",
      "  Scenario: Real",
      "    Then the text is:",
      "      \"\"\"",
      "      Scenario: not a scenario",
      "      \"\"\"",
      ""
    );

    const runLenses = parser
      .provideScenarioCodeLenses(content, "fenced.feature")
      .filter((lens) => lens.command?.command === "playwrightBddRunner.runScenario");

    expect(runLenses.map((lens) => lens.command?.arguments?.[2])).toEqual(["Real"]);
  });
});

// The lens is anchored on the scenario's keyword line and its range spans the scenario's block, so
// both ends of that range are user-visible geometry.
describe("FeatureParser scenario CodeLens ranges", () => {
  function rangeOf(content: string, name: string): { start: number; end: number } {
    const lens = FeatureParser.create()
      .provideScenarioCodeLenses(content, "ranges.feature")
      .find((l) => l.command?.command === "playwrightBddRunner.runScenario"
        && l.command.arguments?.[2] === name);
    if (!lens) {throw new Error(`no run lens for ${name}`);}
    return { start: lens.range.start.line, end: lens.range.end.line };
  }

  it("ends a scenario before the next one's tag lines", () => {
    const content = lines(
      "Feature: Ranges", // 0
      "",                // 1
      "Scenario: First", // 2
      "  Given a step",  // 3
      "",                // 4
      "@wip",            // 5
      "Scenario: Second",// 6
      "  Given another"  // 7
    );

    expect(rangeOf(content, "First")).toEqual({ start: 2, end: 3 });
  });

  it("ends a scenario before a stray comment sitting between scenarios", () => {
    const content = lines(
      "Feature: Ranges",  // 0
      "Scenario: First",  // 1
      "  Given a step",   // 2
      "",                 // 3
      "# a stray comment",// 4
      "",                 // 5
      "Scenario: Second", // 6
      "  Given another"   // 7
    );

    expect(rangeOf(content, "First")).toEqual({ start: 1, end: 2 });
  });
});

describe("FeatureParser.parseFeatureContent: hyphenated tag extraction", () => {
  it("preserves hyphenated tags while exposing one tag-expression CodeLens", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Hyphenated",
      "",
      "  @rule-scoped @smoke",
      "  Scenario: One",
      "    Given I have 0 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios[0]!.tags).toEqual(["@rule-scoped", "@smoke"]);

    const lenses = parser.provideScenarioCodeLenses(content, "hyphenated.feature");
    const tagLenses = lenses.filter((lens) =>
      lens.command?.command === "playwrightBddRunner.runFeatureFileWithTags"
    );
    expect(tagLenses).toHaveLength(1);
    expect(tagLenses[0]?.command).toMatchObject({
      title: "🏷️ Run by tag…",
      arguments: ["hyphenated.feature"],
    });
  });
});

describe("FeatureParser tag regex: rejects punctuation", () => {
  it("parses '@smoke,@critical' (no space) as two separate tags in scenario.tags", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: NoSpaceTags",
      "",
      "  @smoke,@critical",
      "  Scenario: One",
      "    Given I have 0 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios[0]!.tags).toEqual(["@smoke", "@critical"]);
    expect(parsed!.scenarios[0]!.tags).not.toContain("@smoke,@critical");
  });

  it("uses one tag-expression CodeLens for multiple tags", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: NoSpaceTags",
      "",
      "  @smoke,@critical",
      "  Scenario: One",
      "    Given I have 0 widgets"
    );
    const lenses = parser.provideScenarioCodeLenses(content, "nospace.feature");
    const tagLenses = lenses.filter((lens) =>
      lens.command?.command === "playwrightBddRunner.runFeatureFileWithTags"
    );
    expect(tagLenses).toHaveLength(1);
    expect(tagLenses[0]?.command?.arguments).toEqual(["nospace.feature"]);
  });

  it("strips trailing ')' from '@foo)' in scenario.tags", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: ParenTag",
      "",
      "  @foo)",
      "  Scenario: One",
      "    Given I have 0 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios[0]!.tags).toEqual(["@foo"]);
    expect(parsed!.scenarios[0]!.tags).not.toContain("@foo)");
  });

  it("still offers one tag-expression CodeLens when tag punctuation is normalized", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: ParenTag",
      "",
      "  @foo)",
      "  Scenario: One",
      "    Given I have 0 widgets"
    );
    const lenses = parser.provideScenarioCodeLenses(content, "paren.feature");
    const tagLenses = lenses.filter((lens) =>
      lens.command?.command === "playwrightBddRunner.runFeatureFileWithTags"
    );
    expect(tagLenses).toHaveLength(1);
  });
});

describe("FeatureParser.parseFeatureContent tags above Rule: are dropped with a warning", () => {
  it("does not propagate dropped tags to child scenarios and logs a warning", () => {
    const logger = makeLoggerMock();
    const parser = FeatureParser.create(logger);
    const content = lines(
      "Feature: RuleTags",
      "",
      "  @ruleLevelA @ruleLevelB",
      "  Rule: Adding",
      "",
      "    Scenario: Inner",
      "      Given I add 1 widget"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    expect(parsed!.scenarios[0]!.tags).toEqual([]);

    expect(logger.warn).toHaveBeenCalled();
    const warnMessages = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warnMessages.some((m) => m.includes("@ruleLevelA") && m.includes("@ruleLevelB"))).toBe(true);
  });
});

describe("FeatureParser.parseFeatureContent: zero-Examples Scenario Outline", () => {
  it("emits a single scenario with outlineLineNumber set and warns the user", () => {
    const logger = makeLoggerMock();
    const parser = FeatureParser.create(logger);
    const content = lines(
      "Feature: EmptyOutline",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples:",
      "      | start |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    const s = parsed!.scenarios[0]!;
    expect(s.isScenarioOutline).toBe(true);
    if (!s.isScenarioOutline) {throw new Error("expected outline");}
    expect(s.outlineLineNumber).toBeDefined();
    expect(s.outlineLineNumber).toBe(s.line);

    expect(logger.warn).toHaveBeenCalled();
    const warnMessages = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warnMessages.some((m) => m.includes("Adding") && m.includes("no Examples rows"))).toBe(true);
  });
});

describe("FeatureParser.parseFeatureContent: zero-Examples Scenario Outline is idempotent across calls", () => {
  it("produces identical output when the same parser parses the same content twice (no internal mutation)", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: EmptyOutline",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples:",
      "      | start |"
    );
    const first = parser.parseFeatureContent(content);
    const second = parser.parseFeatureContent(content);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.scenarios).toHaveLength(1);
    expect(second!.scenarios).toHaveLength(1);
    const s1 = first!.scenarios[0]!;
    const s2 = second!.scenarios[0]!;
    if (!s1.isScenarioOutline || !s2.isScenarioOutline) {throw new Error("expected outline");}
    expect(s1.outlineLineNumber).toBeDefined();
    expect(s2.outlineLineNumber).toBeDefined();
    expect(s1.outlineLineNumber).toBe(s2.outlineLineNumber);
    expect(s1.line).toBe(s2.line);
    expect(s1.name).toBe(s2.name);
    expect(s1.isScenarioOutline).toBe(s2.isScenarioOutline);
  });
});

describe("FeatureParser.parseFeatureContent: long Example headers are not truncated", () => {
  it("includes the full header name in the expanded scenario name", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: LongHeaders",
      "",
      "  Scenario Outline: Customer",
      "    Given I have <customer_full_name_first> as a name",
      "",
      "    Examples:",
      "      | customer_full_name_first |",
      "      | Alice                    |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    expect(parsed!.scenarios[0]!.name).toBe(
      "1: Customer - customer_full_name_first: Alice"
    );
    expect(parsed!.scenarios[0]!.name).not.toContain("...");
  });
});

describe("FeatureParser.parseFeatureContent: outlineName field on expanded rows", () => {
  it("sets outlineName on every expanded row to the literal outline name", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Outline",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples:",
      "      | start |",
      "      | 0     |",
      "      | 1     |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    for (const s of parsed!.scenarios) {
      if (!s.isScenarioOutline) {throw new Error("expected outline");}
      expect(s.outlineName).toBe("Adding");
    }
  });

  it("sets outlineName on the zero-Examples stub scenario", () => {
    const logger = makeLoggerMock();
    const parser = FeatureParser.create(logger);
    const content = lines(
      "Feature: EmptyOutline",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples:",
      "      | start |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    const s = parsed!.scenarios[0]!;
    if (!s.isScenarioOutline) {throw new Error("expected outline");}
    expect(s.outlineName).toBe("Adding");
  });

  it("preserves an outline name that contains ' - ' verbatim on every expanded row", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: HyphenName",
      "",
      "  Scenario Outline: Login - Happy Path",
      "    Given I log in as <user>",
      "",
      "    Examples:",
      "      | user  |",
      "      | Alice |",
      "      | Bob   |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(2);
    for (const s of parsed!.scenarios) {
      if (!s.isScenarioOutline) {throw new Error("expected outline");}
      expect(s.outlineName).toBe("Login - Happy Path");
      expect(s.outlineName).not.toBe("Login");
    }
  });

  it("preserves outlineName when a header value itself contains ' - '", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: DashValue",
      "",
      "  Scenario Outline: Greeter",
      "    Given my name is <name>",
      "",
      "    Examples:",
      "      | name          |",
      "      | Alice - Smith |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.scenarios).toHaveLength(1);
    const s = parsed!.scenarios[0]!;
    if (!s.isScenarioOutline) {throw new Error("expected outline");}
    expect(s.outlineName).toBe("Greeter");
    expect(s.name).toContain("Alice - Smith");
  });
});

describe("FeatureParser.parseFeatureContent: substitutedName on expanded rows", () => {
  // playwright-bdd substitutes example values into the generated test title whenever the outline
  // TITLE carries `<placeholder>` tokens; substitutedName captures that title so run results can
  // be mapped back onto the row (the report never uses the tree's synthetic example label).
  it("substitutes every matching <header> token with the row's value", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Substituted",
      "",
      "  Scenario Outline: Add (<a>/<b>) widgets",
      "    Given I add <a> widgets",
      "",
      "    Examples:",
      "      | a | b |",
      "      | 2 | 2 |",
      "      | 3 | 4 |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    const rows = parsed!.scenarios.filter(isOutlineExampleRow);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.substitutedName).toBe("Add (2/2) widgets");
    expect(rows[1]!.substitutedName).toBe("Add (3/4) widgets");
  });

  it("leaves a placeholder with no matching Examples header literal", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: PartialMatch",
      "",
      "  Scenario Outline: Add <a> then <missing>",
      "    Given I add <a> widgets",
      "",
      "    Examples:",
      "      | a |",
      "      | 2 |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    const rows = parsed!.scenarios.filter(isOutlineExampleRow);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.substitutedName).toBe("Add 2 then <missing>");
    expect(scenarioDisplayName(rows[0]!)).toBe("Add 2 then <missing>");
  });

  it("keeps the synthetic row name when title placeholders have no matching Examples header", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: NoTitleMatch",
      "",
      "  Scenario Outline: Add <missing> widgets",
      "    Given I add <count> widgets",
      "",
      "    Examples:",
      "      | count |",
      "      | 2     |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    const rows = parsed!.scenarios.filter(isOutlineExampleRow);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.substitutedName).toBe("Add <missing> widgets");
    expect(scenarioDisplayName(rows[0]!)).toBe("1: Add <missing> widgets - count: 2");
  });

  it("keeps the synthetic row name when a resolved title is empty", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: EmptyTitle",
      "",
      "  Scenario Outline: <name>",
      "    Given a name",
      "",
      "    Examples:",
      "      | name |",
      "      |      |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    const row = parsed!.scenarios.find(isOutlineExampleRow);
    expect(row).toBeDefined();
    expect(row!.substitutedName).toBe("");
    expect(scenarioDisplayName(row!)).toBe("1: <name> - name: ");
    expect(scenarioDisplayName({ ...row!, substitutedName: "   " })).toBe(row!.name);
  });

  it("stays unset when the outline title has no placeholders (report shape is \"Example #N\")", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: PlainTitle",
      "",
      "  Scenario Outline: Adding",
      "    Given I have <start> widgets",
      "",
      "    Examples:",
      "      | start |",
      "      | 0     |"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    const rows = parsed!.scenarios.filter(isOutlineExampleRow);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.substitutedName).toBeUndefined();
  });
});

describe("isOutlineExampleRow: gating helper", () => {
  function baseFields(): Omit<RegularScenario, "isScenarioOutline"> {
    return {
      name: "x",
      line: 1,
      range: new vscode.Range(0, 0, 0, 0),
      lineNumber: 1,
      steps: [],
      filePath: "",
    };
  }
  function makeRegularScenario(overrides: Partial<RegularScenario> = {}): RegularScenario {
    return { ...baseFields(), isScenarioOutline: false, ...overrides };
  }
  function makeOutlineRow(overrides: Partial<OutlineExampleRow> = {}): OutlineExampleRow {
    return {
      ...baseFields(),
      isScenarioOutline: true,
      outlineLineNumber: 5,
      outlineName: "Outline",
      examplesBlockLineNumber: 10,
      ...overrides,
    };
  }
  function makeOutlineStub(overrides: Partial<OutlineStub> = {}): OutlineStub {
    return {
      ...baseFields(),
      isScenarioOutline: true,
      outlineLineNumber: 5,
      outlineName: "Outline",
      ...overrides,
    };
  }

  it("returns true for expanded outline rows (examplesBlockLineNumber set)", () => {
    const s: Scenario = makeOutlineRow({ examplesBlockLineNumber: 10 });
    expect(isOutlineExampleRow(s)).toBe(true);
  });

  it("returns false for the zero-Examples stub (no examplesBlockLineNumber)", () => {
    const s: Scenario = makeOutlineStub({ outlineLineNumber: 5 });
    expect(isOutlineExampleRow(s)).toBe(false);
  });

  it("returns false for plain non-outline scenarios", () => {
    const s: Scenario = makeRegularScenario();
    expect(isOutlineExampleRow(s)).toBe(false);
  });

  it("returns false for a Scenario Outline declaration that is not an expanded row", () => {
    const s: Scenario = makeOutlineStub();
    expect(isOutlineExampleRow(s)).toBe(false);
  });
});

describe("FeatureParser.parseFeatureFile: fs path sanity", () => {
  it("loads complex.feature from disk and produces the same shape as parseFeatureContent", () => {
    const parser = FeatureParser.create();
    const fixturePath = path.join(FIXTURES_DIR, "complex.feature.txt");
    const fromFs = parser.parseFeatureFile(fixturePath);
    const fromString = parser.parseFeatureContent(fs.readFileSync(fixturePath, "utf-8"));
    expect(fromFs).not.toBeNull();
    expect(fromString).not.toBeNull();
    expect(fromFs!.feature).toBe(fromString!.feature);
    expect(fromFs!.scenarios.map((s) => s.name)).toEqual(
      fromString!.scenarios.map((s) => s.name)
    );
    // Sanity: 2 regular scenarios under the Rule + 2 expanded outline rows = 4
    expect(fromFs!.scenarios).toHaveLength(4);
  });
});

describe("FeatureParser.parseFeatureContent: filePath contract", () => {
  // The parser intentionally returns scenarios with an empty filePath. Callers (the
  // test provider) are responsible for stamping the absolute path on every scenario
  // before deriving test IDs. Regressions of this contract silently corrupt test IDs
  // in the hierarchical strategy; see addFeatureFileToTestController.
  it("leaves scenario.filePath as the empty string for the caller to populate", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: Caller-populated path",
      "",
      "  Scenario: One",
      "    Given I have 0 widgets",
      "  Scenario: Two",
      "    Given I have 1 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    expect(parsed!.filePath).toBe("");
    for (const scenario of parsed!.scenarios) {
      expect(scenario.filePath).toBe("");
    }
  });

  it("yields the expected ':<line>' ID when filePath is empty, and a full ID once the caller stamps it", () => {
    const parser = FeatureParser.create();
    const content = lines(
      "Feature: ID shape",
      "",
      "  Scenario: One",
      "    Given I have 0 widgets"
    );
    const parsed = parser.parseFeatureContent(content);
    expect(parsed).not.toBeNull();
    const scenario = parsed!.scenarios[0]!;

    const idBefore = `${scenario.filePath}:${scenario.lineNumber}`;
    expect(idBefore).toMatch(/^:\d+$/);

    scenario.filePath = "/abs/path/to/sample.feature";
    const idAfter = `${scenario.filePath}:${scenario.lineNumber}`;
    expect(idAfter).toMatch(/\.feature:\d+$/);
  });
});
