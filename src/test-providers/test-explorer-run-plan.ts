import * as vscode from "vscode";
import type { RunIntent, RunTarget } from "../core/run-contracts";
import type { SuiteBenchmarkTrial } from "../core/suite-benchmark-trial";
import { batchSelectionFromScenarios } from "../traceability/batch-selection";
import {
  normalizePath,
  outlineRef,
  refIdentity,
  scenarioRefFromScenario,
  type ScenarioRef,
} from "../traceability/scenario-ref";
import type { Scenario, SourceSnapshot } from "../types";
import {
  withExecutionClientContext,
  type ClientRunIntent,
  type ImpactExecutionCapture,
} from "../ui/execution-client-context";
import { OUTLINE_ID_SEPARATOR } from "./constants";

const impactRequests = new WeakMap<vscode.TestRunRequest, ImpactExecutionCapture>();
const benchmarkRequests = new WeakMap<vscode.TestRunRequest, SuiteBenchmarkTrial>();

export function bindImpactRunRequest(request: vscode.TestRunRequest, capture: ImpactExecutionCapture): void {
  impactRequests.set(request, capture);
}

export function bindSuiteBenchmarkRequest(request: vscode.TestRunRequest, trial: SuiteBenchmarkTrial): void {
  benchmarkRequests.set(request, trial);
}

function hasExcludedDescendant(
  item: vscode.TestItem,
  excluded: ReadonlySet<vscode.TestItem>
): boolean {
  let found = false;
  item.children.forEach((child) => {
    if (!found && (excluded.has(child) || hasExcludedDescendant(child, excluded))) {
      found = true;
    }
  });
  return found;
}

export function requestedTestItems(
  request: vscode.TestRunRequest,
  controller: vscode.TestController
): vscode.TestItem[] {
  const roots: vscode.TestItem[] = [];
  if (request.include) {roots.push(...request.include);}
  else {controller.items.forEach((item) => roots.push(item));}
  const excluded = new Set(request.exclude ?? []);
  if (excluded.size === 0) {return roots;}

  const expanded: vscode.TestItem[] = [];
  const visit = (item: vscode.TestItem): void => {
    if (excluded.has(item)) {return;}
    if (hasExcludedDescendant(item, excluded)) {item.children.forEach(visit);}
    else {expanded.push(item);}
  };
  roots.forEach(visit);
  return expanded;
}

export function describeTestSelection(
  roots: readonly vscode.TestItem[],
  scenarioFor: (id: string) => Scenario | undefined
) {
  return batchSelectionFromScenarios(scenarioRefsUnder(roots, scenarioFor));
}

// The outline node is backed by its first example row. Its id shape distinguishes the whole
// outline from one row, while the declaration line distinguishes same-titled outlines.
function itemRunRef(item: vscode.TestItem, scenario: Scenario): ScenarioRef {
  return item.id.includes(OUTLINE_ID_SEPARATOR) && scenario.isScenarioOutline
    ? { ...outlineRef(scenario.filePath, scenario.outlineName), line: scenario.outlineLineNumber }
    : scenarioRefFromScenario(scenario);
}

function outlineKey(filePath: string, declarationLine: number): string {
  return `${normalizePath(filePath)}\0${declarationLine}`;
}

function scenarioRefsUnder(
  roots: readonly vscode.TestItem[],
  scenarioFor: (id: string) => Scenario | undefined
): ScenarioRef[] {
  const seen = new Set<string>();
  const refs: ScenarioRef[] = [];
  const wholeOutlines = new Set<string>();
  const rowOwners = new Map<string, string>();
  const visit = (item: vscode.TestItem): void => {
    const scenario = scenarioFor(item.id);
    if (scenario) {
      const ref = itemRunRef(item, scenario);
      const identity = refIdentity(ref);
      if (scenario.isScenarioOutline) {
        const key = outlineKey(scenario.filePath, scenario.outlineLineNumber);
        if (item.id.includes(OUTLINE_ID_SEPARATOR)) {wholeOutlines.add(key);}
        else {rowOwners.set(identity, key);}
      }
      if (!seen.has(identity)) {
        seen.add(identity);
        refs.push(ref);
      }
    }
    item.children.forEach(visit);
  };
  roots.forEach(visit);
  // A selected outline already runs its own rows; retain rows of another same-titled outline.
  return refs.filter(
    (ref) => !wholeOutlines.has(rowOwners.get(refIdentity(ref)) ?? "")
  );
}

function targetKey(target: RunTarget): string {
  if (target.kind === "scenario") {
    return `scenario:${refIdentity(target.scenario)}:tags:${target.tagExpression ?? ""}`;
  }
  if (target.kind === "path") {
    return [
      "path",
      normalizePath(target.path),
      `tags:${target.tagExpression ?? ""}`,
      `titles:${(target.titles ?? []).join("\0")}`,
    ].join(":");
  }
  if (target.kind === "tag-expression") {return `tags:${target.expression}`;}
  if (target.kind === "scenarios") {
    return `scenarios:${target.scenarios.map(refIdentity).join("\0")}`;
  }
  return "suite";
}

interface RunPlanOptions {
  readonly request: vscode.TestRunRequest;
  readonly roots: readonly vscode.TestItem[];
  readonly mode: RunIntent["mode"];
  readonly scenarioFor: (id: string) => Scenario | undefined;
  readonly sourceSnapshotFor?: ((item: vscode.TestItem) => SourceSnapshot | undefined) | undefined;
  readonly isFeatureFile: (id: string) => boolean;
  readonly maxWorkers?: number | undefined;
}

function sourceSnapshotsUnder(options: RunPlanOptions): SourceSnapshot[] {
  const snapshots = new Map<string, SourceSnapshot>();
  const visit = (item: vscode.TestItem): void => {
    // A selected feature owns a broad path target. Its descendants are not exact selections.
    if (item.uri && options.isFeatureFile(item.id)) {return;}
    const scenario = options.scenarioFor(item.id);
    if (item.uri && (scenario !== undefined || item.children.size === 0)) {
      const snapshot = options.sourceSnapshotFor?.(item);
      // A stale and a refreshed TestItem can coexist briefly while the Testing tree updates.
      // Keep each version, so one naturally rejects instead of silently making the old item current.
      if (snapshot && (options.mode === "run" || snapshot.sourceBinding || scenario?.caseIdentity)) {
        const binding = snapshot.sourceBinding;
        snapshots.set(`${normalizePath(snapshot.filePath)}\0${snapshot.version}\0${binding?.repositoryId ?? ""}\0${binding?.revision ?? ""}`, snapshot);
      }
    }
    item.children.forEach(visit);
  };
  options.roots.forEach(visit);
  return [...snapshots.values()];
}

function selectionFor(options: RunPlanOptions, wholeSuite: boolean, only?: vscode.TestItem) {
  if (wholeSuite) {return { kind: "suite" as const };}
  if (only?.uri && options.isFeatureFile(only.id)) {
    return { kind: "feature" as const, filePath: only.uri.fsPath };
  }
  return describeTestSelection(options.roots, options.scenarioFor);
}

// One debug session covers the whole selection, so its scenarios travel as a single target.
function debugTargets(options: RunPlanOptions, only?: vscode.TestItem): RunTarget[] {
  if (only?.uri && options.isFeatureFile(only.id)) {
    return [{ kind: "path", path: only.uri.fsPath }];
  }
  const scenarios = scenarioRefsUnder(options.roots, options.scenarioFor);
  return scenarios.length === 0 ? [] : [{ kind: "scenarios", scenarios }];
}

// A file target already runs every scenario in it and a whole-outline ref already runs every row, so
// scenario roots go through the same containment reduction the selection uses and then drop whatever
// a file target covers. Running the same test twice is never the intent, and neither is running a
// test the user did not select: a group (a tag or organization node) expands to the scenarios under
// it, never to the whole file each of those scenarios happens to live in.
function runTargets(options: RunPlanOptions): RunTarget[] {
  const files = new Set<string>();
  const scenarioRoots: vscode.TestItem[] = [];
  for (const item of options.roots) {
    if (item.uri && options.isFeatureFile(item.id)) {files.add(item.uri.fsPath);}
    else {scenarioRoots.push(item);}
  }
  const covered = new Set([...files].map(normalizePath));
  return [
    ...[...files].map((path): RunTarget => ({ kind: "path", path })),
    ...scenarioRefsUnder(scenarioRoots, options.scenarioFor)
      .filter((scenario) => !covered.has(normalizePath(scenario.filePath)))
      .map((scenario): RunTarget => ({ kind: "scenario", scenario })),
  ];
}

export function testExplorerRunIntent(options: RunPlanOptions): ClientRunIntent {
  const wholeSuite = options.mode === "run" &&
    options.request.include === undefined &&
    (options.request.exclude?.length ?? 0) === 0;
  const only = options.roots.length === 1 ? options.roots[0] : undefined;
  const targets = wholeSuite
    ? [{ kind: "suite" as const }]
    : options.mode === "debug"
      ? debugTargets(options, only)
      : runTargets(options);
  const seen = new Set<string>();
  const selection = selectionFor(options, wholeSuite, only);
  const sourceSnapshots = wholeSuite ? [] : sourceSnapshotsUnder(options);
  const impact = impactRequests.get(options.request);
  impactRequests.delete(options.request);
  const suiteBenchmark = benchmarkRequests.get(options.request);
  benchmarkRequests.delete(options.request);
  return withExecutionClientContext({
    mode: options.mode,
    targets: targets.filter((target) => {
      const key = targetKey(target);
      if (seen.has(key)) {return false;}
      seen.add(key);
      return true;
    }),
    ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}),
    ...(options.mode === "run" && !wholeSuite ? { batchSelectedTests: true } : {}),
    ...(sourceSnapshots.length > 0 ? { sourceSnapshots } : {}),
  }, { selection, initiatedBy: "test-explorer", ...(impact && { impact }), ...(suiteBenchmark && { suiteBenchmark }) });
}
