import type { RunIntent } from "../core/run-contracts";
import {
  withExecutionClientContext,
  type ClientRunIntent,
  type RunInitiator,
} from "../ui/execution-client-context";
import { outlineRef, scenarioRefFromScenario, type ScenarioRef } from "../traceability/scenario-ref";
import type { ParsedFeature, SourceSnapshot } from "../types";

// A named target can still be grepped when the file no longer parses, but a nameless one would
// become `--grep "scenario"` and run everything. That widening is refused, loudly.
function commandScenario(
  parsed: ParsedFeature | undefined,
  filePath: string,
  lineNumber: number | undefined,
  scenarioName: string | undefined,
  outlineName: string | undefined
): ScenarioRef {
  // A scenario or example row owns exactly one line, so a matching line names it precisely. Anything
  // that only names the outline (its declaration line, or a title with no line) runs the whole outline.
  const outline = parsed?.scenarios.find((scenario) =>
    scenario.isScenarioOutline &&
    scenario.outlineLineNumber === lineNumber
  );
  if (outline?.isScenarioOutline) {
    return {
      ...outlineRef(filePath, outline.outlineName),
      // The declaration line proves which same-titled outline the editor selected. The gateway
      // expands only this outline's parsed rows into exact generated-test targets.
      line: outline.outlineLineNumber,
    };
  }
  const onLine = lineNumber === undefined
    ? undefined
    : parsed?.scenarios.find((scenario) => scenario.lineNumber === lineNumber);
  if (onLine) {return scenarioRefFromScenario({ ...onLine, filePath });}
  if (outlineName) {return outlineRef(filePath, outlineName);}
  // The parse missed, so the caller's line is unverified: keeping it would scope artifact capture to
  // a line no result can carry and silently drop the run's evidence. The title still greps.
  if (scenarioName) {return { filePath, line: 0, name: scenarioName, kind: "scenario" };}
  throw new Error(
    `No scenario was found at ${filePath}:${lineNumber}. Save the feature file and run the scenario again.`
  );
}

export function scenarioRunIntent(
  parsed: ParsedFeature | undefined,
  filePath: string,
  lineNumber: number | undefined,
  scenarioName: string | undefined,
  outlineName: string | undefined,
  mode: RunIntent["mode"],
  initiatedBy: RunInitiator,
  tagExpression?: string,
  sourceSnapshots?: readonly SourceSnapshot[]
): ClientRunIntent {
  if (lineNumber === undefined && outlineName === undefined) {
    return pathRunIntent(filePath, "feature", mode, initiatedBy, tagExpression);
  }
  const scenario = commandScenario(parsed, filePath, lineNumber, scenarioName, outlineName);
  return withExecutionClientContext({
    mode,
    targets: [{ kind: "scenario", scenario, ...(tagExpression ? { tagExpression } : {}) }],
    ...(sourceSnapshots ? { sourceSnapshots } : {}),
  }, {
    selection: { kind: "scenario", scenario, ...(tagExpression ? { tagExpression } : {}) },
    initiatedBy,
  });
}

export function pathRunIntent(
  target: string,
  selectionKind: "feature" | "folder",
  mode: RunIntent["mode"],
  initiatedBy: RunInitiator,
  tagExpression?: string
): ClientRunIntent {
  const selection = selectionKind === "feature"
    ? { kind: "feature" as const, filePath: target, ...(tagExpression ? { tagExpression } : {}) }
    : { kind: "folder" as const, folderPath: target };
  return withExecutionClientContext({
    mode,
    targets: [{ kind: "path", path: target, ...(tagExpression ? { tagExpression } : {}) }],
  }, { selection, initiatedBy });
}

export function suiteRunIntent(
  mode: RunIntent["mode"],
  initiatedBy: RunInitiator,
  maxWorkers?: number
): ClientRunIntent {
  return withExecutionClientContext({
    mode,
    targets: [{ kind: "suite" }],
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
  }, { selection: { kind: "suite" }, initiatedBy });
}
