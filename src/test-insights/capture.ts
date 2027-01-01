import { createHash } from "node:crypto";
import * as path from "node:path";
import type { CapturedFailure, DefectRun } from "../defects/defect-history";
import { defectIssueKey } from "../defects/jira-defects";
import { hasOutlinePlaceholder } from "../parsers/outline-values";
import type { RunArtifact } from "../traceability/contracts";
import { runCaptureTitle, type RunCaptureObserver, type ShardCapture } from "../traceability/run-artifact-store";
import { isAbsolutePathKey, normalizePathKey, scenarioReportContext, type ScenarioResult } from "../utils/playwright-json-parser";
import { INSIGHTS_RESULT_LIMIT, type InsightReportRun, type InsightResult, type InsightStatus } from "../webview/test-insights-protocol";
import type { TestInsightsHistory } from "./history";

export const INSIGHTS_SUMMARY_BYTES_LIMIT = 32 * 1024 * 1024;

type Capture = {
  readonly handle: number;
  readonly startedAt: number;
  readonly monotonicStart: number;
  readonly rows: StoredResult[];
  bytes: number;
  overflow: boolean;
  incomplete: boolean;
};

function relative(root: string, file: string): string | undefined {
  const local = path.posix.relative(root, file);
  return local === ".." || local.startsWith("../") || isAbsolutePathKey(local) ? undefined : local;
}

function caseKey(value: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function statusOf(detail: ScenarioResult, hasResults: boolean | undefined): InsightStatus {
  if (hasResults === false) {return "U";}
  if (detail.finalAttempt === false || detail.outcome === "interrupted") {return "I";}
  if (detail.status === "failed") {return detail.outcome === "timed-out" ? "T" : "F";}
  if (detail.status === "skipped") {return "S";}
  return detail.flaky ? "R" : "P";
}

interface StoredResult extends InsightResult {
  readonly defectMatch?: string;
}

function rowFor(shard: ShardCapture, detail: ScenarioResult, fallbackEnvironment: string): StoredResult {
  const cwd = normalizePathKey(shard.workingDir);
  const root = normalizePathKey(shard.workspaceRoot ?? cwd);
  const file = normalizePathKey(detail.featurePath);
  const source = detail.lineNumber && (relative(root, file) ?? "");
  const metadata = scenarioReportContext(detail);
  const config = metadata?.configFile && normalizePathKey(metadata.configFile);
  const project = detail.multipleProjects ? "Multiple projects" : detail.projectName?.slice(0, 160) ?? "";
  const environment = detail.environment ?? fallbackEnvironment;
  const name = detail.outlineName && detail.outlineName !== detail.scenarioName
    && !hasOutlinePlaceholder(detail.outlineName)
    ? `${detail.outlineName} / ${detail.scenarioName}` : detail.scenarioName;
  const context = [path.posix.basename(root), relative(root, cwd), config && (relative(root, config) ?? path.posix.basename(config))]
    .filter(Boolean).join(" / ");
  const status = statusOf(detail, metadata?.hasResults);
  const id = caseKey([cwd, file, detail.lineNumber, detail.outlineName, detail.scenarioName,
    metadata?.configFile, metadata?.projectId, detail.projectName, environment,
    source ? undefined : metadata?.generatedFile, source ? undefined : metadata?.generatedLine]);
  return {
    id,
    name: name.slice(0, 1_024),
    source: source ? `${source.slice(0, 1_024)}:${detail.lineNumber}` : path.posix.basename(file).slice(0, 256),
    context: context.slice(0, 512),
    project,
    environment: environment.slice(0, 160),
    status,
    ...(source && shard.workspaceRoot && !detail.multipleProjects
      ? { defectMatch: caseKey([root, source, detail.lineNumber, project, environment]) } : {}),
    durationMs: metadata ? metadata.durationWithRetriesMs ?? null : detail.durationMs ?? null,
    attempts: metadata?.attemptsStarted ?? detail.attempts ?? (status === "S" ? 0 : 1),
  };
}

class TestInsightsCapture implements RunCaptureObserver {
  private open: Capture | undefined;

  constructor(
    private readonly history: TestInsightsHistory,
    private readonly environment: (root: string | undefined) => string,
    private readonly now: () => number,
    private readonly monotonicNow: () => number,
  ) {}

  public begin(handle: number): void {
    this.open = { handle, startedAt: this.now(), monotonicStart: this.monotonicNow(), rows: [],
      bytes: 0, overflow: false, incomplete: false };
  }

  public addShard(handle: number, shard: ShardCapture): Promise<void> {
    const open = this.open;
    if (open?.handle !== handle || open.overflow) {return Promise.resolve();}
    open.incomplete ||= !shard.details.length;
    const environment = this.environment(shard.workspaceRoot).trim().slice(0, 160);
    for (const detail of shard.details) {
      const row = rowFor(shard, detail, environment);
      open.incomplete ||= row.status === "I" || row.status === "U";
      open.bytes += Buffer.byteLength(JSON.stringify(row));
      if (open.rows.length === INSIGHTS_RESULT_LIMIT || open.bytes > INSIGHTS_SUMMARY_BYTES_LIMIT) {
        open.overflow = true;
        open.rows.length = 0;
        break;
      }
      open.rows.push(row);
    }
    return Promise.resolve();
  }

  public seal(handle: number, artifact: RunArtifact, discardResults?: true): Promise<void> {
    const open = this.open;
    if (open?.handle !== handle) {return Promise.resolve();}
    this.open = undefined;
    const elapsedMs = Math.max(0, Math.round(this.monotonicNow() - open.monotonicStart));
    if (open.overflow && !discardResults) {
      return this.history.noteCaptureFailure("Test Insights could not save this run because it exceeds the capture limit.");
    }
    const duplicates = new Set<string>();
    const seen = new Set<string>();
    const rows = discardResults ? [] : open.rows;
    for (const row of rows) {
      if (seen.has(row.id)) {duplicates.add(row.id);}
      seen.add(row.id);
    }
    const results = rows.map((row, index) => (duplicates.has(row.id) || row.project === "Multiple projects"
      ? { ...row, id: caseKey([artifact.id, index]) } : row));
    const state = artifact.state === "cancelled" ? "cancelled" : !results.length ? "missing"
      : open.incomplete || artifact.state === "partial" ? "partial" : "complete";
    return this.history.record({ id: artifact.id, startedAt: open.startedAt, title: runCaptureTitle(artifact).slice(0, 255),
      elapsedMs, state, count: results.length, results }).then(() => undefined);
  }
}

export function captureTestInsights(
  history: TestInsightsHistory,
  environment: (root: string | undefined) => string,
  now = Date.now,
  monotonicNow = (): number => performance.now(),
): RunCaptureObserver {
  return new TestInsightsCapture(history, environment, now, monotonicNow);
}

function bugFor(failure: CapturedFailure): string | undefined {
  const report = failure.report;
  const key = report?.key;
  return failure.sourceRoot && failure.sourceLine && typeof key === "string" && defectIssueKey(key) === key
    && (report?.kind === "created" || report?.kind === "linked") ? key : undefined;
}

export function attachKnownBugs(
  runs: readonly InsightReportRun[], defects: readonly DefectRun[],
): readonly InsightReportRun[] {
  const byRun = new Map(defects.map((run) => [run.id, run]));
  return runs.map((run) => {
    const defectRun = byRun.get(run.id);
    if (run.runner === "playwright" || defectRun?.playwrightCaseId) {
      const row = run.results.length === 1 ? run.results[0] : undefined;
      const failure = defectRun?.failures.length === 1 ? defectRun.failures[0] : undefined;
      const bug = failure && bugFor(failure);
      return row && bug && run.runner === "playwright" && row.id === defectRun?.playwrightCaseId
        && (row.status === "F" || row.status === "T") ? { ...run, results: [{ ...row, bug }] } : run;
    }
    const bugs = new Map<string, string | undefined>();
    const owners = new Map<string, number>();
    const recorded = run.results as readonly StoredResult[];
    for (const { defectMatch } of recorded) {
      if (defectMatch) {owners.set(defectMatch, (owners.get(defectMatch) ?? 0) + 1);}
    }
    for (const failure of defectRun?.failures ?? []) {
      const key = caseKey([normalizePathKey(failure.sourceRoot ?? ""), normalizePathKey(failure.source),
        failure.sourceLine, failure.project ?? "", failure.environment ?? ""]);
      bugs.set(key, bugs.has(key) ? undefined : bugFor(failure));
    }
    const results = recorded.map(({ defectMatch, ...row }) => {
      const bug = defectMatch && owners.get(defectMatch) === 1 ? bugs.get(defectMatch) : undefined;
      return bug && (row.status === "F" || row.status === "T") ? { ...row, bug } : row;
    });
    return { ...run, results };
  });
}
