import type { Scenario } from "../types";
import { normalizePathKey } from "../utils/path-keys";
import type { ScenarioResult } from "../utils/playwright-json-parser";
import type { ExecutionSourceEvidence } from "../core/execution-source";

export { normalizePathKey as normalizePath } from "../utils/path-keys";

// A location-and-identity handle for a scenario/outline, independent of any remote metadata. Kept in
// its own vscode-free module so the preflight classifier and scope resolution stay pure; importing
// them must never transitively load the `vscode` runtime (the model does, for its tree/event plumbing).
export interface ScenarioRef extends ExecutionSourceEvidence {
  filePath: string;
  line: number;
  name: string;
  kind: "scenario" | "outline" | "examplesBlock";
  outlineName?: string | undefined;
  examplesBlockName?: string | undefined;
}

export function underFolder(filePath: string, folderPath: string): boolean {
  const folder = normalizePathKey(folderPath).replace(/\/+$/, "");
  return normalizePathKey(filePath).startsWith(`${folder}/`);
}

// A strict, order-stable identity string for a ref (path + line + title + kind). Used wherever refs
// must be grouped/compared by exact identity (duplicate-mapping detection and scope enumeration),
// as opposed to the fuzzy `sameScenario` used to reconcile an input ref against the snapshot.
export function refIdentity(ref: ScenarioRef): string {
  return `${normalizePathKey(ref.filePath)}|${ref.line}|${ref.name}|${ref.kind}`;
}

/** Reported example titles can repeat under different outlines at the same mapped location. */
export function reportIdentity(ref: ScenarioRef): string {
  return `${normalizePathKey(ref.filePath)}\0${ref.line}\0${ref.kind}\0${ref.outlineName ?? ""}\0${ref.name}`;
}

// Two refs name the same executable unit when they share a file and either the same 1-based line or
// the same title. A plain scenario never matches an outline-shaped unit. Outline rows reported by
// Playwright carry an example-row line, so the title fallback reunites outlines and Examples blocks.
export function sameScenario(a: ScenarioRef, b: ScenarioRef): boolean {
  if (normalizePathKey(a.filePath) !== normalizePathKey(b.filePath)) {return false;}
  if ((a.kind === "scenario") !== (b.kind === "scenario")) {return false;}
  if (a.line > 0 && a.line === b.line) {return true;}
  return a.name === b.name;
}

// The ScenarioRef for the executable unit a parsed scenario is. An example row keeps its own line:
// that is the only line resolving to a generated test, and it stays stable across retries and
// projects. An outline that is not a row names the whole outline, so it gets `outlineRef`.
export function scenarioRefFromScenario(scenario: Scenario): ScenarioRef {
  if (scenario.isScenarioOutline) {
    return "examplesBlockLineNumber" in scenario
      ? {
          filePath: scenario.filePath,
          line: scenario.lineNumber,
          name: scenario.outlineName,
          kind: "outline",
          outlineName: scenario.outlineName,
        }
      : outlineRef(scenario.filePath, scenario.outlineName);
  }
  return { filePath: scenario.filePath, line: scenario.lineNumber, name: scenario.name, kind: "scenario" };
}

// "Run this whole outline": no line, because an outline declaration line has no generated test behind
// it. The runner greps the outline title instead, which runs every example row.
export function outlineRef(filePath: string, outlineName: string): ScenarioRef {
  return { filePath, line: 0, name: outlineName, kind: "outline", outlineName };
}

// The ScenarioRef one reported row denotes. The live reporter and the JSON report both produce
// ScenarioResults, so keying both on this ref gives every layer one scenario identity.
export function scenarioRefFromResult(result: ScenarioResult): ScenarioRef {
  const line = result.lineNumber ?? 0;
  const filePath = normalizePathKey(result.featurePath);
  return result.outlineName === undefined
    ? { filePath, line, name: result.scenarioName, kind: "scenario" }
    : {
        filePath,
        line,
        name: result.scenarioName,
        kind: "outline",
        outlineName: result.outlineName,
      };
}
