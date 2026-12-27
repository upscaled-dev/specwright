import * as fs from "node:fs";
import * as path from "node:path";
import { LIVE_REPORT_FILE_ENV } from "./live-reporter-protocol";
import { LiveRunStream } from "./live-run-stream";
import { reportRunProgress, type RunProgressObserver } from "./run-progress";
import { DetailBudget } from "./execution-limits";
import { refIdentity, scenarioRefFromResult } from "../traceability/scenario-ref";
import { scenarioReportContext, type ScenarioResult, type ScenarioStatus } from "../utils/playwright-json-parser";

export interface LiveRunHandle {
  readonly stream: LiveRunStream;
  readonly env: NodeJS.ProcessEnv;
  recoverResults(finalResults: readonly ScenarioResult[]): ScenarioResult[];
}

export interface LiveRunStatus {
  readonly passed: number;
  readonly failed: number;
  readonly completed: number;
  readonly total: number;
}

interface LiveRunSessionOptions {
  readonly liveReportPath: string;
  readonly reporterPath: string;
  readonly progress: RunProgressObserver;
  readonly signal?: AbortSignal | undefined;
  // Shared by every invocation of one run; absent means this session is the whole run.
  readonly detailBudget?: DetailBudget | undefined;
  readonly onStatus?: ((status: LiveRunStatus) => void) | undefined;
  readonly onError: (error: Error) => void;
}

interface RetainedResult {
  readonly result: ScenarioResult;
  readonly detailBytes: number;
}

/** As fine as the reporter's grouping: without a feature line, only the generated location separates tests. */
function groupKey(result: ScenarioResult, generatedFile: string, generatedLine: number | undefined): string {
  return result.lineNumber === undefined
    ? `${generatedFile}\0${generatedLine}\0${result.scenarioName}`
    : refIdentity(scenarioRefFromResult(result));
}

/** Create one extension-owned reporter side channel. Failure leaves the test run usable. */
export function openLiveRunSession(options: LiveRunSessionOptions): LiveRunHandle | undefined {
  try {
    fs.writeFileSync(options.liveReportPath, "", "utf8");
    let passed = 0;
    let failed = 0;
    let completed = 0;
    let total = 0;
    let retrying = 0;
    let rootDir = "";
    const running = (): void => reportRunProgress(options.progress, { phase: "running", completed, total, retrying });
    const budget = options.detailBudget ?? new DetailBudget();
    // Each record is the reporter's aggregate across projects, so it replaces the previous one
    // even when a different project is now the worst.
    const resultByGroup = new Map<string, RetainedResult>();
    const adjustRunCount = (status: ScenarioStatus, by: 1 | -1): void => {
      if (status === "passed") {passed += by;}
      else if (status === "failed") {failed += by;}
    };
    const retain = (key: string, result: ScenarioResult): ScenarioResult => {
      const previous = resultByGroup.get(key);
      if (previous !== undefined) {
        adjustRunCount(previous.result.status, -1);
        budget.release(
          previous.detailBytes,
          previous.detailBytes > 0 ? previous.result : undefined
        );
      }
      const retained = budget.retain(result);
      resultByGroup.set(key, retained);
      adjustRunCount(result.status, 1);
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
        options.onStatus?.({ passed, failed, completed: 0, total: record.total });
        options.progress.onBegin?.(record.total);
      },
      onTestEnd: (result, record) => {
        const observed = retain(
          groupKey(result, record.file, record.line),
          { ...result, projectName: record.projectName }
        );
        if (options.signal?.aborted) {return;}
        completed = record.completed;
        total = record.total;
        running();
        options.onStatus?.({ passed, failed, completed: record.completed, total: record.total });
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
      recoverResults: (finalResults) => {
        // The final report now owns these executions. Refund each live copy exactly once. A report
        // that lacks the live copy's project has not replaced it.
        for (const result of finalResults) {
          const reported = scenarioReportContext(result);
          const key = groupKey(result, path.resolve(rootDir, reported?.generatedFile ?? ""), reported?.generatedLine);
          const live = resultByGroup.get(key);
          if (live?.result.projectName !== (result.projectName ?? "")) {continue;}
          budget.release(live.detailBytes, live.result);
          resultByGroup.delete(key);
        }
        return [...resultByGroup.values()].map(({ result }) => result).concat(finalResults);
      },
      env: {
        [LIVE_REPORT_FILE_ENV]: options.liveReportPath,
        PW_TEST_REPORTER: options.reporterPath,
      },
    };
  } catch (error) {
    const resolved = error instanceof Error ? error : new Error(String(error));
    try {options.onError(resolved);} catch { /* live reporting must not fail the run */ }
    return undefined;
  }
}
