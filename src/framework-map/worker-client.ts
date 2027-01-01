import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import type { Scenario } from "../types";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import type { FrameworkStepDefinition } from "./matching";
import type { SetupSourceMatches } from "./graph";
import { MAX_DEFINITIONS, MAX_NODES } from "./presentation";
import type { HookSite } from "./setup";

export interface GraphJob {
  root: string;
  scenarios: readonly Scenario[];
  definitions: readonly FrameworkStepDefinition[];
  matchKeywords?: boolean;
  live?: boolean;
  hooks?: readonly HookSite[];
  setupOnly?: true;
}

// Structured clone preserves object references, but repeats primitive strings across edges.
type MatchedGraph = { graph: Omit<MapGraph, "edges">; links: { from: MapNode; to: MapNode }[]; incomplete: boolean };
type MatchingResult = MatchedGraph | { setupSources: SetupSourceMatches };
export type GraphResult = MatchingResult | { error: string };

const MAX_MATCHING_INPUT = 16 * 1024 * 1024;

export function matchingDefinitionSize(definitions: readonly FrameworkStepDefinition[]): number {
  if (definitions.length > MAX_DEFINITIONS) {throw new Error("Framework Map exceeds the step definition limit.");}
  let size = 0;
  for (const { filePath, pattern, flags, tags, defaultTags } of definitions) {
    size += filePath.length + pattern.length + (flags?.length ?? 0) + (tags?.length ?? 0) + (defaultTags?.length ?? 0);
    if (size > MAX_MATCHING_INPUT) {throw new Error("Framework Map exceeds the matching input limit.");}
  }
  return size;
}

// Structured clone shares arrays, but repeats each primitive string. In particular, never
// send the whole outline (including its Examples table) once per row.
export function matchingInput(job: GraphJob): GraphJob {
  let remaining = MAX_MATCHING_INPUT - matchingDefinitionSize(job.definitions);
  const backgrounds = new Set<string[]>();
  const scenarioTagLists = new Set<string[]>();
  const charge = (length: number) => {
    remaining -= length;
    if (remaining < 0) {throw new Error("Framework Map exceeds the matching input limit.");}
  };
  if (job.hooks && job.hooks.length > MAX_NODES) {throw new Error("Framework Map exceeds the node limit.");}
  for (const { node, tags, defaultTags } of job.hooks ?? []) {
    charge(node.id.length + node.file.length + node.title.length + (tags?.length ?? 0) + (defaultTags?.length ?? 0));
  }
  const chargeTags = (tags: string[]) => {
    charge(tags.length * 8);
    for (const tag of tags) {charge(tag.length);}
  };
  const scenarios = job.scenarios.map((scenario): Scenario => {
    const { name, filePath, line, lineNumber, range, steps, stepLines, tags, scenarioTags, backgroundSteps, backgroundStepLines } = scenario;
    charge(filePath.length);
    if (tags) {chargeTags(tags);}
    if (scenarioTags && !scenarioTagLists.has(scenarioTags)) {
      scenarioTagLists.add(scenarioTags);
      chargeTags(scenarioTags);
    }
    if (backgroundSteps && !backgrounds.has(backgroundSteps)) {
      backgrounds.add(backgroundSteps);
      for (const step of backgroundSteps) {charge(step.length);}
    }
    const fields = { name, filePath, line, lineNumber, range, steps, stepLines, tags, scenarioTags, backgroundSteps, backgroundStepLines };
    if (!scenario.isScenarioOutline) {return { ...fields, isScenarioOutline: false };}
    const { outlineLineNumber, outlineName } = scenario;
    const outline = { ...fields, isScenarioOutline: true as const, outlineLineNumber, outlineName };
    return isOutlineExampleRow(scenario)
      ? { ...outline, examplesBlockLineNumber: scenario.examplesBlockLineNumber, exampleValues: scenario.exampleValues }
      : outline;
  });
  return { ...job, scenarios };
}

export async function graphInWorker(
  job: GraphJob,
  signal: AbortSignal,
  file = path.join(__dirname, "framework-map-worker.js"),
  timeoutMs = 10_000,
) {
  const result = await matchInWorker(job, signal, file, timeoutMs);
  if (!("graph" in result)) {throw new Error("Invalid framework map.");}
  const graph: MapGraph = { ...result.graph, edges: result.links.map(({ from, to }) => ({ from: from.id, to: to.id })) };
  return { graph, incomplete: result.incomplete };
}

export async function setupSourcesInWorker(job: GraphJob, signal: AbortSignal, file?: string): Promise<SetupSourceMatches> {
  const result = await matchInWorker({ ...job, setupOnly: true }, signal, file);
  if (!("setupSources" in result)) {throw new Error("Invalid framework map setup.");}
  return result.setupSources;
}

async function matchInWorker(
  job: GraphJob,
  signal: AbortSignal,
  file = path.join(__dirname, "framework-map-worker.js"),
  timeoutMs = 10_000,
): Promise<MatchingResult> {
  signal.throwIfAborted();
  const worker = new Worker(file, {
    workerData: matchingInput(job),
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (result: GraphResult | { failure: unknown }): void => {
      if (settled) {return;}
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      worker.terminate().then(() => {
        if ("failure" in result) {reject(result.failure);}
        else if ("error" in result) {reject(new Error(result.error));}
        else {resolve(result);}
      }, reject);
    };
    const onAbort = () => settle({ failure: signal.reason });
    const timer = setTimeout(() => settle({ error: "Framework Map exceeds the matching time limit." }), timeoutMs);
    worker.once("message", (result: GraphResult) => settle(result));
    worker.once("error", (failure: Error) => settle({ failure }));
    worker.once("exit", () => settle({ error: "Framework Map matching worker exited before returning a result." }));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {onAbort();}
  });
}
