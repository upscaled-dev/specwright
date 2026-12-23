import { describe, expect, it } from "vitest";
import {
  exceedsSelectedBatchSourceLimit,
  groupSelectedSources,
  reportsSelectedScenario,
  selectedBatchCommandTooLarge,
} from "../../core/selected-test-batch";

describe("selected test batch bounds", () => {
  it("groups source rows by file and bounds the unescaped source selection", () => {
    expect(groupSelectedSources([
      { filePath: "/ws/a.feature", lines: [3] },
      { filePath: "/ws/a.feature", lines: [7] },
      { filePath: "/ws/b.feature", lines: [4] },
    ])).toEqual([
      { filePath: "/ws/a.feature", lines: [3, 7] },
      { filePath: "/ws/b.feature", lines: [4] },
    ]);
    expect(exceedsSelectedBatchSourceLimit(64, 0, { filePath: "/ws/a.feature", lines: [3] })).toBe(true);
    expect(selectedBatchCommandTooLarge("x".repeat(24 * 1024 + 1))).toBe(true);
  });

  it("matches reported outline rows by source identity and outline title, not substituted row title", () => {
    const selected = {
      filePath: "/ws/cards.feature",
      line: 7,
      name: "Card <type>",
      kind: "outline" as const,
      outlineName: "Card <type>",
    };
    expect(reportsSelectedScenario({
      featurePath: "/ws/cards.feature",
      lineNumber: 7,
      scenarioName: "Card debit",
      outlineName: "Card <type>",
      status: "passed",
    }, selected)).toBe(true);
    expect(reportsSelectedScenario({
      featurePath: "/ws/cards.feature",
      lineNumber: 7,
      scenarioName: "Card debit",
      status: "passed",
    }, { filePath: "/ws/cards.feature", line: 7, name: "Card cash", kind: "scenario" })).toBe(false);
    expect(reportsSelectedScenario({
      featurePath: "/ws/cards.feature",
      lineNumber: 8,
      scenarioName: "Card cash",
      outlineName: "Card <type>",
      status: "passed",
    }, { filePath: "/ws/cards.feature", line: 8, name: "Card <type>", kind: "outline" })).toBe(true);
  });
});
