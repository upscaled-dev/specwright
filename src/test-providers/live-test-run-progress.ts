import * as vscode from "vscode";
import { scenarioTitleKey } from "../core/test-result-status";
import { ScenarioSources } from "../core/scenario-evidence";
import { SELECTED_SOURCE_CHANGED_MESSAGE, type RunOutputResult } from "../core/test-executor";
import { formatRunProgress, type RunProgress, type RunProgressSession } from "../core/run-progress";
import {
  normalizePathKey,
  type ScenarioResult,
  type ScenarioStatus,
} from "../utils/playwright-json-parser";

export interface LiveTestScenario {
  readonly source: {
    readonly filePath: string;
    readonly lineNumber: number;
  };
  readonly name?: string | undefined;
  readonly outlineName?: string | undefined;
  readonly substitutedName?: string | undefined;
}

type ScenarioSource = LiveTestScenario["source"];
type ProgressStatus = ScenarioStatus | "interrupted";

function progressStatus(result: ScenarioResult): ProgressStatus {
  return result.outcome === "interrupted" ? "interrupted" : result.status;
}

export interface LiveTestRunProgressOptions {
  readonly run: vscode.TestRun;
  readonly roots: readonly vscode.TestItem[];
  readonly scenarioFor: (testItemId: string) => LiveTestScenario | undefined;
  /** Used only when no source-matched leaf exists. Intended for a single-scenario external run. */
  readonly fallbackTarget?: vscode.TestItem | undefined;
  readonly onStatus?: ((item: vscode.TestItem, status: ScenarioStatus) => void) | undefined;
}

interface ExternalTestRunOptions {
  readonly controller: vscode.TestController;
  readonly filePath: string;
  readonly lineNumber?: number | undefined;
  readonly lineFor: (item: vscode.TestItem) => number | undefined;
  readonly createProgress: (
    run: vscode.TestRun,
    roots: readonly vscode.TestItem[],
    fallbackTarget?: vscode.TestItem
  ) => LiveTestRunProgress;
  readonly applyFinal: (
    run: vscode.TestRun,
    result: RunOutputResult,
    live: LiveTestRunProgress,
    roots: readonly vscode.TestItem[]
  ) => void;
  /** Captured before the run opened, so a tree refresh cannot make an old result look current. */
  readonly isSourceCurrent?: (() => boolean) | undefined;
}

interface TrackedItem {
  readonly item: vscode.TestItem;
  readonly source?: ScenarioSource | undefined;
  readonly name: string;
  readonly outlineName?: string | undefined;
  readonly substitutedName?: string | undefined;
}

/**
 * Applies Playwright scenario results to an already-open VS Code TestRun as they arrive.
 *
 * Only leaf items receive terminal states. A final report can still roll up parents after the
 * process exits. Failed attempts stay in output until completion because VS Code cannot change a
 * failed TestRun item to passed when a retry succeeds.
 */
export class LiveTestRunProgress {
  private readonly run: vscode.TestRun;
  private readonly roots: readonly vscode.TestItem[];
  private readonly fallbackTarget: vscode.TestItem | undefined;
  private readonly onStatus: ((item: vscode.TestItem, status: ScenarioStatus) => void) | undefined;
  private readonly items: readonly TrackedItem[];
  private readonly sources = new ScenarioSources(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
  private readonly bySource = new Map<string, TrackedItem[]>();
  private readonly fallbackItem: TrackedItem | undefined;
  private readonly statusByItem = new Map<vscode.TestItem, ScenarioStatus>();
  private readonly resultByItem = new Map<vscode.TestItem, ScenarioResult>();
  private readonly provisionalProgress = new Map<vscode.TestItem, { status: ProgressStatus; attempts: number }>();
  private readonly publishedByItem = new Map<vscode.TestItem, ScenarioStatus>();
  private readonly startedItems = new Set<vscode.TestItem>();
  private readonly pendingCarriageReturn = { stdout: false, stderr: false };
  private lastProgress: string | undefined;

  public static create(options: LiveTestRunProgressOptions): LiveTestRunProgress {
    return new LiveTestRunProgress(options);
  }

  private constructor(options: LiveTestRunProgressOptions) {
    this.run = options.run;
    this.roots = options.roots;
    this.fallbackTarget = options.fallbackTarget;
    this.onStatus = options.onStatus;
    this.items = this.collectTrackedItems(options.roots, options.scenarioFor, options.fallbackTarget);
    for (const tracked of this.items) {
      if (tracked.item === this.fallbackTarget) {this.fallbackItem = tracked;}
      if (!tracked.source) {continue;}
      const key = this.sources.add(tracked.source.filePath, tracked.source.lineNumber, tracked.name,
        tracked.substitutedName, tracked.outlineName);
      const placements = this.bySource.get(key) ?? [];
      placements.push(tracked);
      this.bySource.set(key, placements);
    }
  }

  public get completed(): number {
    return this.statusByItem.size;
  }

  public get total(): number {
    return this.items.length;
  }

  /** Mark the supplied run roots started. Safe to call when roots overlap or more than once. */
  public start(): void {
    const mark = (item: vscode.TestItem): void => {
      if (!this.startedItems.has(item)) {
        this.startedItems.add(item);
        this.run.started(item);
      }
    };
    for (const root of this.roots) {mark(root);}
    if (this.fallbackTarget && !this.startedItems.has(this.fallbackTarget)) {
      mark(this.fallbackTarget);
    }
  }

  /** Append the case's progress and apply its verdict once confirmed. */
  public apply(result: ScenarioResult, completed?: number, total?: number, provisional?: true): boolean {
    const key = this.sources.location(result.featurePath, result.lineNumber, result.scenarioName);
    const identity = scenarioTitleKey(result.scenarioName, result.outlineName);
    const matched = key && this.sources.matches(key, identity) ? this.bySource.get(key) : undefined;
    const fallback = this.fallbackItem;
    const targets = matched ?? (fallback && !fallback.source && scenarioTitleKey(fallback.name, fallback.outlineName) === identity
      ? [fallback] : []);
    const label = progressStatus(result);
    let changed = false;

    for (const tracked of targets) {
      const logged = this.provisionalProgress.get(tracked.item);
      if (provisional) {
        const progress = { status: label, attempts: result.attempts ?? 1 };
        if (logged?.status !== progress.status || logged.attempts !== progress.attempts) {
          this.appendProgress(tracked, progress.status, completed ?? this.completed, total ?? this.total);
          this.provisionalProgress.set(tracked.item, progress);
        }
        continue;
      }
      this.provisionalProgress.delete(tracked.item);
      const previous = this.statusByItem.get(tracked.item);
      const previousResult = this.resultByItem.get(tracked.item);
      if (previous === result.status && previousResult?.outcome === result.outcome && !hasChangedFailure(result, previousResult)) {
        if (logged?.status !== label && completed !== undefined && total !== undefined) {
          this.appendProgress(tracked, label, completed, total);
        }
        continue;
      }

      this.statusByItem.set(tracked.item, result.status);
      this.resultByItem.set(tracked.item, result);
      if (result.status !== "failed") {
        this.mark(tracked, result);
        this.publishedByItem.set(tracked.item, result.status);
        this.onStatus?.(tracked.item, result.status);
      }
      if (logged?.status !== label) {
        this.appendProgress(tracked, label, completed ?? this.completed, total ?? this.total);
      }
      changed = true;
    }

    return changed;
  }

  /** Settle the selected roots when their run is cancelled without touching filtered siblings. */
  public cancel(details: readonly ScenarioResult[] = []): void {
    for (const detail of details) {this.apply(detail);}
    this.publishPendingFailures();
    for (const tracked of this.items) {
      if (!this.statusByItem.has(tracked.item)) {
        this.run.skipped(tracked.item);
      }
    }
    const settledParents = new Set<vscode.TestItem>();
    const settleParents = (item: vscode.TestItem): void => {
      item.children.forEach(settleParents);
      if (item.children.size > 0 && !settledParents.has(item)) {
        settledParents.add(item);
        this.run.skipped(item);
      }
    };
    for (const root of this.roots) {
      settleParents(root);
    }
  }

  public hasResult(item: vscode.TestItem): boolean {
    return this.statusByItem.has(item);
  }

  /** Keep a failed row visible when its run is cancelled before final reconciliation. */
  public publishPendingFailures(): void {
    for (const tracked of this.items) {
      const result = this.resultByItem.get(tracked.item);
      if (result?.status !== "failed" || this.publishedByItem.get(tracked.item) === "failed") {
        continue;
      }
      this.mark(tracked, result);
      this.publishedByItem.set(tracked.item, "failed");
      this.onStatus?.(tracked.item, "failed");
    }
  }

  public statusFor(item: vscode.TestItem): ScenarioStatus | undefined {
    return this.statusByItem.get(item);
  }

  /** Stream process output into the open Test Results run while the process is active. */
  public appendOutput(stream: "stdout" | "stderr", text: string): void {
    const joined = `${this.pendingCarriageReturn[stream] ? "\r" : ""}${text}`;
    this.pendingCarriageReturn[stream] = joined.endsWith("\r");
    const complete = this.pendingCarriageReturn[stream] ? joined.slice(0, -1) : joined;
    if (complete !== "") {this.run.appendOutput(complete.replace(/\r\n|\n/g, "\r\n"));}
  }

  public reportProgress(progress: RunProgress): void {
    const text = formatRunProgress(progress);
    if (text !== this.lastProgress) {this.run.appendOutput(`${text}\r\n`);}
    this.lastProgress = text;
    if (progress.phase === "running" && progress.retry) {
      const { title, attempt, projectName } = progress.retry;
      this.run.appendOutput(`Retrying ${title}${projectName ? ` [${projectName}]` : ""}, attempt ${attempt}\r\n`);
    }
  }

  public finishOutput(): void {
    for (const stream of ["stdout", "stderr"] as const) {
      if (this.pendingCarriageReturn[stream]) {this.run.appendOutput("\r");}
      this.pendingCarriageReturn[stream] = false;
    }
  }

  /** Reapply a final result only when it changes state or visible result detail. */
  public shouldApplyFinal(
    item: vscode.TestItem,
    status: ScenarioStatus,
    detail?: ScenarioResult
  ): boolean {
    const live = this.resultByItem.get(item);
    if (this.publishedByItem.get(item) !== status) {return true;}
    if (status === "passed" && detail?.durationMs !== undefined) {
      return detail.durationMs !== live?.durationMs;
    }
    if (status !== "failed" || !detail) {return false;}
    return hasNewText(detail.errorMessage, live?.errorMessage) ||
      hasNewText(detail.errorStack, live?.errorStack);
  }

  private collectTrackedItems(
    roots: readonly vscode.TestItem[],
    scenarioFor: LiveTestRunProgressOptions["scenarioFor"],
    fallbackTarget: vscode.TestItem | undefined
  ): readonly TrackedItem[] {
    const items = new Map<vscode.TestItem, TrackedItem>();
    const visit = (item: vscode.TestItem): void => {
      if (item.children.size > 0) {
        item.children.forEach(visit);
        return;
      }
      const metadata = scenarioFor(item.id);
      const source = metadata?.source ?? this.sourceFromItem(item);
      if (source) {
        items.set(item, { ...metadata, item, source, name: metadata?.name ?? item.label });
      }
    };
    for (const root of roots) {visit(root);}

    if (fallbackTarget?.children.size === 0 && !items.has(fallbackTarget)) {
      const metadata = scenarioFor(fallbackTarget.id);
      items.set(fallbackTarget, {
        item: fallbackTarget,
        ...metadata,
        source: metadata?.source ?? this.sourceFromItem(fallbackTarget),
        name: metadata?.name ?? fallbackTarget.label,
      });
    }
    return [...items.values()];
  }

  private sourceFromItem(item: vscode.TestItem): ScenarioSource | undefined {
    if (!item.uri || !item.range) {return undefined;}
    return { filePath: item.uri.fsPath, lineNumber: item.range.start.line + 1 };
  }

  private appendProgress(
    tracked: TrackedItem,
    status: ProgressStatus,
    completed: number,
    total: number
  ): void {
    this.run.appendOutput(
      `[${completed} / ${total}] ${tracked.item.label}: ${status}\r\n`,
      undefined,
      tracked.item
    );
  }

  private mark(tracked: TrackedItem, result: ScenarioResult): void {
    if (result.status === "passed") {
      this.run.passed(tracked.item, result.durationMs);
      return;
    }
    if (result.status === "skipped") {
      this.run.skipped(tracked.item);
      return;
    }
    this.run.failed(tracked.item, this.failureMessage(tracked, result), result.durationMs);
  }

  private failureMessage(tracked: TrackedItem, result: ScenarioResult): vscode.TestMessage {
    const errorMessage = result.errorMessage?.trim();
    const base = errorMessage === undefined || errorMessage === "" ? "Test failed" : errorMessage;
    const text = result.errorStack?.trim() ? `${base}\n\n${result.errorStack}` : base;
    const message = new vscode.TestMessage(text);
    const source = tracked.source;

    if (source && source.lineNumber > 0) {
      message.location = new vscode.Location(
        vscode.Uri.file(source.filePath),
        new vscode.Range(source.lineNumber - 1, 0, source.lineNumber - 1, 0)
      );
    } else if (tracked.item.uri && tracked.item.range) {
      message.location = new vscode.Location(tracked.item.uri, tracked.item.range);
    }
    return message;
  }
}

function hasNewText(finalText: string | undefined, liveText: string | undefined): boolean {
  const finalValue = finalText?.trim();
  return finalValue !== undefined && finalValue !== "" && finalValue !== liveText?.trim();
}

function hasChangedFailure(
  current: ScenarioResult,
  previous: ScenarioResult | undefined
): boolean {
  if (current.status !== "failed" || !previous) {return false;}
  return current.errorMessage?.trim() !== previous.errorMessage?.trim() ||
    current.errorStack?.trim() !== previous.errorStack?.trim() ||
    current.durationMs !== previous.durationMs ||
    current.attempts !== previous.attempts;
}

/** Open one TestRun before an editor-triggered process starts and close it after reconciliation. */
export function beginExternalTestRun(options: ExternalTestRunOptions): RunProgressSession {
  const roots = externalRunRoots(options);
  const request = new vscode.TestRunRequest([...roots]);
  const run = options.controller.createTestRun(request);
  const onlyRoot = roots.length === 1 ? roots[0] : undefined;
  const fallbackTarget = onlyRoot?.children.size === 0 ? onlyRoot : undefined;
  const live = options.createProgress(run, roots, fallbackTarget);
  live.start();
  const cancellation = new AbortController();
  const stop = run.token.onCancellationRequested(() => cancellation.abort());
  if (run.token.isCancellationRequested) {cancellation.abort();}
  let ended = false;
  const close = (): void => {
    if (ended) {return;}
    ended = true;
    try {stop.dispose();} finally {run.end();}
  };

  return {
    signal: cancellation.signal,
    progress: {
      onProgress: (progress) => live.reportProgress(progress),
      onTestEnd: (result, completed, total, provisional) => {
        live.apply(result, completed, total, provisional);
      },
      onOutput: (stream, output) => live.appendOutput(stream, output),
    },
    complete: (result) => {
      if (ended) {return;}
      try {
        live.finishOutput();
        if (options.isSourceCurrent?.() === false) {
          options.applyFinal(run, {
            ...result,
            success: false,
            error: SELECTED_SOURCE_CHANGED_MESSAGE,
            infrastructureFailure: SELECTED_SOURCE_CHANGED_MESSAGE,
          }, live, roots);
        } else if (result.error === "Cancelled") {live.cancel(result.scenarioDetails);}
        else {options.applyFinal(run, result, live, roots);}
      } finally {
        close();
      }
    },
    end: () => {
      live.finishOutput();
      live.cancel();
      close();
    },
  };
}

function externalRunRoots(options: ExternalTestRunOptions): vscode.TestItem[] {
  const roots: vscode.TestItem[] = [];
  const fileKey = normalizePathKey(options.filePath);
  const visit = (item: vscode.TestItem): void => {
    const inFile = item.uri && normalizePathKey(item.uri.fsPath) === fileKey;
    if (inFile && options.lineNumber !== undefined && item.children.size > 0 &&
      item.range?.start.line === options.lineNumber - 1) {
      roots.push(item);
      return;
    }
    if (inFile && options.lineNumber === undefined && item.children.size > 0) {
      roots.push(item);
      return;
    }
    if (inFile && item.children.size === 0) {
      const lineNumber = options.lineFor(item) ?? (item.range ? item.range.start.line + 1 : undefined);
      if (options.lineNumber === undefined || lineNumber === options.lineNumber) {
        roots.push(item);
        return;
      }
    }
    item.children.forEach(visit);
  };
  options.controller.items.forEach(visit);
  return roots;
}
