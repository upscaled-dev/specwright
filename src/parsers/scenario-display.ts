import type { OutlineExampleRow, Scenario } from "../types";

export function isOutlineExampleRow(s: Scenario): s is OutlineExampleRow {
  return s.isScenarioOutline && "examplesBlockLineNumber" in s;
}

/** The title shown for a parsed scenario without changing its execution identity. */
export function scenarioDisplayName(s: Scenario): string {
  return isOutlineExampleRow(s) && s.substitutedName?.trim() && s.substitutedName !== s.outlineName
    ? s.substitutedName
    : s.name;
}
