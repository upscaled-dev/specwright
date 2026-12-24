import { isOutlineExampleRow } from "../parsers/feature-parser";
import { Scenario } from "../types";
import { normalizePathKey } from "../utils/playwright-json-parser";

export function groupScenariosByOutline(scenarios: Scenario[]): Map<string, Scenario[]> {
  const groups = new Map<string, Scenario[]>();
  for (const scenario of scenarios) {
    if (scenario.isScenarioOutline) {
      // Keyed by line as well as name: two outlines with the same title in one file must not
      // merge into a single tree node (their test-item ids would collide).
      const key = `${scenario.outlineLineNumber}:${scenario.outlineName}`;
      const group = groups.get(key) ?? [];
      group.push(scenario);
      groups.set(key, group);
    } else {
      groups.set(`${scenario.filePath}:${scenario.lineNumber}`, [scenario]);
    }
  }
  return groups;
}

export function countScenarios(scenarios: Iterable<Scenario>): { readonly features: number; readonly scenarios: number; readonly examples: number } {
  const files = new Set<string>();
  const declarations = new Set<string>();
  const examples = new Set<string>();
  for (const scenario of scenarios) {
    const file = normalizePathKey(scenario.filePath);
    files.add(file);
    const declarationLine = scenario.isScenarioOutline ? scenario.outlineLineNumber : scenario.lineNumber;
    declarations.add(`${file}:${declarationLine}`);
    if (isOutlineExampleRow(scenario)) {
      examples.add(`${file}:${scenario.lineNumber}`);
    }
  }
  return { features: files.size, scenarios: declarations.size, examples: examples.size };
}
