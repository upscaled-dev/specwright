import { normalizePath, type ScenarioRef } from "../traceability/scenario-ref";
import type { ScenarioResult } from "../utils/playwright-json-parser";

export interface SelectedSourceTarget {
  readonly filePath: string;
  readonly lines: readonly number[];
}

export const MAX_SELECTED_BATCH_TARGETS = 64;
export const MAX_SELECTED_BATCH_SOURCE_BYTES = 8 * 1024;
export const MAX_SELECTED_BATCH_COMMAND_BYTES = 24 * 1024;

export function exceedsSelectedBatchSourceLimit(
  targetCount: number,
  sourceBytes: number,
  next: SelectedSourceTarget
): boolean {
  return targetCount + next.lines.length > MAX_SELECTED_BATCH_TARGETS ||
    sourceBytes + Buffer.byteLength(next.filePath) > MAX_SELECTED_BATCH_SOURCE_BYTES;
}

export function selectedBatchCommandTooLarge(command: string): boolean {
  return Buffer.byteLength(command) > MAX_SELECTED_BATCH_COMMAND_BYTES;
}

export function groupSelectedSources(
  sources: readonly SelectedSourceTarget[]
): SelectedSourceTarget[] {
  const grouped = new Map<string, { filePath: string; lines: number[] }>();
  for (const source of sources) {
    const existing = grouped.get(source.filePath);
    if (existing === undefined) {
      grouped.set(source.filePath, { filePath: source.filePath, lines: [...source.lines] });
    } else {
      existing.lines.push(...source.lines);
    }
  }
  return [...grouped.values()];
}

export function reportsSelectedScenario(detail: ScenarioResult, scenario: ScenarioRef): boolean {
  if (normalizePath(detail.featurePath) !== normalizePath(scenario.filePath) || detail.lineNumber !== scenario.line) {
    return false;
  }
  if (scenario.kind === "outline") {
    return detail.outlineName === (scenario.outlineName ?? scenario.name);
  }
  return detail.outlineName === undefined && detail.scenarioName === scenario.name;
}
