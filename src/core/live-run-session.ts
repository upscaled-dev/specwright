import * as fs from "node:fs";
import * as path from "node:path";
import { LIVE_REPORT_FILE_ENV, liveScenarioGroup } from "./live-reporter-protocol";
import { LiveRunStream } from "./live-run-stream";
import { reportRunProgress, type RunProgressObserver } from "./run-progress";
import { DetailBudget } from "./execution-limits";
import { RUNTIME_REPORT_ENV } from "./runtime-report-protocol";
import { reportIdentity, scenarioRefFromResult, type ScenarioRef } from "../traceability/scenario-ref";
import { scenarioReportContext, type ScenarioResult } from "../utils/playwright-json-parser";

export interface LiveRunHandle {
  readonly stream: LiveRunStream;
  readonly env: NodeJS.ProcessEnv;
  readonly runtimePath: string | undefined;
  recoverResults(finalResults: readonly ScenarioResult[]): ScenarioResult[];
}

interface LiveRunSessionOptions {
  readonly liveReportPath: string;
  readonly reporterPath: string;
  readonly progress: RunProgressObserver;
  readonly signal?: AbortSignal | undefined;
  // Shared by every invocation of one run; absent means this session is the whole run.
  readonly detailBudget?: DetailBudget | undefined;
  readonly onError: (error: Error) => void;
}

interface RetainedResult {
  readonly result: ScenarioResult;
  readonly detailBytes: number;
}

interface LiveResultGroup {
  readonly key: string;
  readonly reportedScenario?: ScenarioRef | undefined;
}

const groupsByResult = new WeakMap<ScenarioResult, LiveResultGroup>();

/** The reporter group that produced a live aggregate or matches a final report entry. */
export function liveResultGroup(result: ScenarioResult): LiveResultGroup | undefined {
  return groupsByResult.get(result);
}

/** As fine as the reporter's grouping: without a feature line, only the generated location separates tests. */
function groupKey(result: ScenarioResult, generatedFile: string, generatedLine: number | undefined): string {
  return result.lineNumber === undefined
    ? liveScenarioGroup(generatedFile, generatedLine, result.scenarioName)
    : liveScenarioGroup(result.featurePath, result.lineNumber);
}

/** Create one extension-owned reporter side channel. Failure leaves the test run usable. */
export function openLiveRunSession(options: LiveRunSessionOptions): LiveRunHandle | undefined {
  try {
    fs.writeFileSync(options.liveReportPath, "", "utf8");
    const runtimePath = options.progress.runtimeObservations?.accepting ? `${options.liveReportPath}.runtime` : undefined;
    let completed = 0;
    let total = 0;
    let retrying = 0;
    let rootDir = "";
    const running = (): void => reportRunProgress(options.progress, { phase: "running", completed, total, retrying });
    const budget = options.detailBudget ?? new DetailBudget();
    // Each record is the reporter's aggregate across projects, so it replaces the previous one
    // even when a different project is now the worst.
    const resultByGroup = new Map<string, RetainedResult>();
    const retain = (key: string, result: ScenarioResult): ScenarioResult => {
      const previous = resultByGroup.get(key);
      if (previous !== undefined) {
        budget.release(
          previous.detailBytes,
          previous.detailBytes > 0 ? previous.result : undefined
        );
      }
      const retained = budget.retain(result);
      resultByGroup.set(key, retained);
      return retained.result;
    };
    const stream = LiveRunStream.watch(options.liveReportPath, {
      onBegin: (record) => {
        rootDir = record.rootDir;
        if (options.signal?.aborted) {return;}
        total = record.total;
        completed = 0;
        retrying = 0;
        running();
        options.progress.onBegin?.(record.total);
      },
      onTestEnd: (result, record) => {
        const key = groupKey(result, path.resolve(rootDir, record.file), record.line);
        const observed = retain(key, { ...result, projectName: record.projectName });
        groupsByResult.set(observed, { key });
        if (options.signal?.aborted) {return;}
        completed = record.completed;
        total = record.total;
        running();
        options.progress.onTestEnd?.(observed, record.completed, record.total);
      },
      onProgress: (record) => {
        if (options.signal?.aborted) {return;}
        retrying = record.retrying;
        reportRunProgress(options.progress, { phase: "running", completed, total, retrying, ...(record.retry ? { retry: record.retry } : {}) });
      },
      onEnd: () => {
        if (total > 0 && !options.signal?.aborted) {reportRunProgress(options.progress, { phase: "finishing" });}
      },
      onError: options.onError,
    });
    return {
      stream,
      runtimePath,
      recoverResults: (finalResults) => {
        // The final report now owns these executions. Refund each live copy exactly once. A report
        // that lacks the live copy's project has not replaced it.
        const reportedScenarios = new Map<string, ScenarioRef | null>();
        for (const result of finalResults) {
          const reported = scenarioReportContext(result);
          const key = groupKey(result, path.resolve(rootDir, reported?.generatedFile ?? ""), reported?.generatedLine);
          const live = resultByGroup.get(key);
          if (!live) {continue;}
          groupsByResult.set(result, { key });
          if (live.result.projectName === (result.projectName ?? "")) {
            budget.release(live.detailBytes, live.result);
            resultByGroup.delete(key);
          } else if (result.lineNumber !== undefined) {
            const scenario = Object.freeze(scenarioRefFromResult(result));
            const previous = reportedScenarios.get(key);
            if (previous === undefined) {
              reportedScenarios.set(key, scenario);
            } else if (previous !== null && reportIdentity(scenario) !== reportIdentity(previous)) {
              reportedScenarios.set(key, null);
            }
          }
        }
        const recovered: ScenarioResult[] = [];
        for (const [key, { result }] of resultByGroup) {
          // A unique mapped row can supply the display identity for the unreported aggregate.
          // Keep the budgeted result itself, including the project that supplied its verdict.
          groupsByResult.set(result, { key, reportedScenario: reportedScenarios.get(key) ?? undefined });
          recovered.push(result);
        }
        return recovered.concat(finalResults);
      },
      env: {
        [LIVE_REPORT_FILE_ENV]: options.liveReportPath,
        [RUNTIME_REPORT_ENV]: runtimePath ?? "",
        PW_TEST_REPORTER: options.reporterPath,
      },
    };
  } catch (error) {
    const resolved = error instanceof Error ? error : new Error(String(error));
    try {options.onError(resolved);} catch { /* live reporting must not fail the run */ }
    return undefined;
  }
}
