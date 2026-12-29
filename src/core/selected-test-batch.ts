import { scenarioTitleKey } from "./test-result-status";
import { normalizePath, type ScenarioRef } from "../traceability/scenario-ref";
import type { ScenarioResult } from "../utils/playwright-json-parser";
import { tokenizeExecutableCommand } from "../utils/shell";

/** The default command may carry one literal project name alongside the selected spec lines. */
export function selectedPlaywrightCommand(command: string): string | undefined {
  const base = "npx playwright test";
  const trimmed = command.trim();
  if (trimmed === base) {return base;}
  if (!trimmed.startsWith(`${base} `)) {return undefined;}
  try {
    const [option, value, ...rest] = tokenizeExecutableCommand(trimmed.slice(base.length)).map(({ value }) => value);
    if (rest.length > 0) {return undefined;}
    const project = option === "--project" ? value
      : value === undefined && option?.startsWith("--project=") ? option.slice("--project=".length) : undefined;
    if (project !== undefined && /^[a-z\d_][a-z\d_.-]*$/i.test(project)) {
      // The equals form keeps the positional spec filters out of Playwright's variadic option.
      return `${base} --project=${project}`;
    }
  } catch { /* an unparseable command is ineligible for batching */ }
  return undefined;
}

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

/** An outline row's source title is stable even when Playwright substitutes its values. */
export function reportedScenarios(details: readonly ScenarioResult[]): (scenario: ScenarioRef) => boolean {
  const reported = new Set(details.map((detail) =>
    `${normalizePath(detail.featurePath)}:${detail.lineNumber}\0${scenarioTitleKey(detail.scenarioName, detail.outlineName)}`));
  return (scenario) => {
    const outline = scenario.kind === "outline" ? scenario.outlineName ?? scenario.name : undefined;
    return reported.has(`${normalizePath(scenario.filePath)}:${scenario.line}\0${scenarioTitleKey(scenario.name, outline)}`);
  };
}
