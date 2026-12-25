import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { ParsedStepDefWithFile } from "../providers/step-resolver";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import type { Scenario } from "../types";
import type { MapGraph } from "../webview/framework-map-protocol";

export interface GraphJob {
  root: string;
  scenarios: readonly Scenario[];
  definitions: readonly ParsedStepDefWithFile[];
}

export type GraphResult = { graph: MapGraph } | { error: string };

// Structured clone shares arrays, but repeats each primitive string. In particular, never
// send the whole outline (including its Examples table) once per row.
export function matchingInput(job: GraphJob): GraphJob {
  let remaining = 16 * 1024 * 1024;
  const backgrounds = new Set<string[]>();
  const charge = (length: number) => {
    remaining -= length;
    if (remaining < 0) {throw new Error("Framework Map exceeds the matching input limit.");}
  };
  if (job.definitions.length > 50_000) {throw new Error("Framework Map exceeds the step definition limit.");}
  for (const definition of job.definitions) {charge(definition.filePath.length);}
  const scenarios = job.scenarios.map((scenario): Scenario => {
    const { name, filePath, line, lineNumber, range, steps, stepLines, backgroundSteps, backgroundStepLines } = scenario;
    charge(filePath.length);
    if (backgroundSteps && !backgrounds.has(backgroundSteps)) {
      backgrounds.add(backgroundSteps);
      for (const step of backgroundSteps) {charge(step.length);}
    }
    const fields = { name, filePath, line, lineNumber, range, steps, stepLines, backgroundSteps, backgroundStepLines };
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
): Promise<MapGraph> {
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
        if ("graph" in result) {resolve(result.graph);}
        else {reject("failure" in result ? result.failure : new Error(result.error));}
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
