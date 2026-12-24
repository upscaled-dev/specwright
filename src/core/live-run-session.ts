import * as fs from "node:fs";
import { LIVE_REPORT_FILE_ENV } from "./live-reporter-protocol";
import { LiveRunStream } from "./live-run-stream";
import { reportRunProgress, type RunProgressObserver } from "./run-progress";
import { DetailBudget } from "./execution-limits";
import { refIdentity, scenarioRefFromResult } from "../traceability/scenario-ref";
import type { ScenarioResult, ScenarioStatus } from "../utils/playwright-json-parser";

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

interface ScenarioStatusState {
  readonly byProject: Map<string, ScenarioStatus>;
  readonly counts: Record<ScenarioStatus, number>;
  status: ScenarioStatus;
}

interface RetainedResult {
  readonly result: ScenarioResult;
  readonly detailBytes: number;
}

function resolvedStatus(counts: Readonly<Record<ScenarioStatus, number>>): ScenarioStatus {
  if (counts.failed > 0) {return "failed";}
  if (counts.skipped > 0) {return "skipped";}
  return "passed";
}

function scenarioKey(result: ScenarioResult): string {
  return refIdentity(scenarioRefFromResult(result));
}

function executionKey(result: ScenarioResult): string {
  return `${scenarioKey(result)}\0${result.projectName ?? ""}`;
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
    const running = (): void => reportRunProgress(options.progress, { phase: "running", completed, total, retrying });
    const budget = options.detailBudget ?? new DetailBudget();
    const resultByExecution = new Map<string, RetainedResult>();
    const statusByScenario = new Map<string, ScenarioStatusState>();
    const adjustRunCount = (status: ScenarioStatus, by: 1 | -1): void => {
      if (status === "passed") {passed += by;}
      else if (status === "failed") {failed += by;}
    };
    const updateStatus = (result: ScenarioResult): void => {
      const logical = scenarioKey(result);
      const project = result.projectName ?? "";
      const state = statusByScenario.get(logical);
      if (state === undefined) {
        const counts: Record<ScenarioStatus, number> = { passed: 0, failed: 0, skipped: 0 };
        counts[result.status] = 1;
        statusByScenario.set(logical, {
          byProject: new Map([[project, result.status]]),
          counts,
          status: result.status,
        });
        adjustRunCount(result.status, 1);
        return;
      }
      adjustRunCount(state.status, -1);
      const previous = state.byProject.get(project);
      if (previous !== undefined) {state.counts[previous] -= 1;}
      state.byProject.set(project, result.status);
      state.counts[result.status] += 1;
      state.status = resolvedStatus(state.counts);
      adjustRunCount(state.status, 1);
    };
    const retain = (result: ScenarioResult): ScenarioResult => {
      const key = executionKey(result);
      const previous = resultByExecution.get(key);
      if (previous !== undefined) {
        budget.release(
          previous.detailBytes,
          previous.detailBytes > 0 ? previous.result : undefined
        );
      }
      const retained = budget.retain(result);
      resultByExecution.set(key, retained);
      updateStatus(result);
      return retained.result;
    };
    const stream = LiveRunStream.watch(options.liveReportPath, {
      onBegin: (record) => {
        if (options.signal?.aborted) {return;}
        total = record.total;
        completed = 0;
        retrying = 0;
        running();
        options.onStatus?.({ passed, failed, completed: 0, total: record.total });
        options.progress.onBegin?.(record.total);
      },
      onTestEnd: (result, record) => {
        const observed = retain({ ...result, projectName: record.projectName });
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
        // The final report now owns these executions. Refund each live copy exactly once.
        for (const result of finalResults) {
          const key = executionKey(result);
          const live = resultByExecution.get(key);
          if (!live) {continue;}
          budget.release(live.detailBytes, live.result);
          resultByExecution.delete(key);
        }
        return [...resultByExecution.values()].map(({ result }) => result).concat(finalResults);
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
