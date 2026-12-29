import * as vscode from "vscode";
import type { RunOutputResult } from "../core/test-executor";
import {
  isAbsolutePathKey,
  normalizePathKey,
  type ScenarioResult,
  type ScenarioStatus,
} from "../utils/playwright-json-parser";
import type { LiveTestRunProgress } from "./live-test-run-progress";

/** Invariants of one applyMappedStatus recursion; skippedLeaves accumulates across the walk. */
interface MappedStatusContext {
  readonly run: vscode.TestRun;
  readonly result: RunOutputResult;
  readonly filePath: string;
  readonly skippedLeaves: vscode.TestItem[];
  readonly live?: LiveTestRunProgress | undefined;
}

function failureFallback(result: RunOutputResult): string {
  return result.error?.trim() ? result.error : "Test failed: see the Test Results output panel.";
}

export class TestRunProjection {
  constructor(
    private readonly testStatusCache: Map<string, "started" | "passed" | "failed">,
    private readonly evidenceForItem: (item: vscode.TestItem, result: RunOutputResult, filePath?: string) =>
      { status: ScenarioStatus; detail?: ScenarioResult } | undefined,
    private readonly appendSkipReasons: (run: vscode.TestRun, items: readonly vscode.TestItem[]) => void
  ) {}

  public applyResultsToChildren(
    parent: vscode.TestItem,
    run: vscode.TestRun,
    result: RunOutputResult,
    singleTarget: boolean,
    fallbackFeaturePath?: string,
    live?: LiveTestRunProgress
  ): void {
    let anyFailed = false;
    let anyPassed = false;
    let anyInterrupted = false;
    const skippedLeaves: vscode.TestItem[] = [];

    const walk = (item: vscode.TestItem): void => {
      if (item.children.size === 0) {
        const evidence = this.evidenceForItem(item, result, fallbackFeaturePath);
        const status = evidence?.status ?? live?.statusFor(item) ?? "skipped";
        this.applyLeafVerdict(item, run, status, { detail: evidence?.detail, live });
        if (status === "failed") {anyFailed = true;}
        else if (status === "passed") {anyPassed = true;}
        else {
          anyInterrupted ||= evidence?.detail?.outcome === "interrupted";
          skippedLeaves.push(item);
        }
        return;
      }
      run.started(item);
      item.children.forEach((child) => walk(child));
    };

    parent.children.forEach((child) => walk(child));
    this.appendSkipReasons(run, skippedLeaves);

    if (anyFailed) {
      run.failed(parent, new vscode.TestMessage("One or more scenarios failed"));
      this.testStatusCache.set(parent.id, "failed");
    } else if (anyPassed && !anyInterrupted) {
      run.passed(parent);
      this.testStatusCache.set(parent.id, "passed");
    } else if (this.failedWithoutEvidence(result, singleTarget)) {
      // No child resolved a status yet the run failed with nothing to show for it: a bddgen/compile
      // error produced no per-scenario results anywhere, so blanket-skipping the subtree would hide
      // the failure entirely. Fail the parent (children stay skipped), but not for the deliberate
      // "no tests found" out-of-scope case, which outOfScopeWarning already explains as skipped.
      run.failed(parent, new vscode.TestMessage(failureFallback(result)));
      this.testStatusCache.set(parent.id, "failed");
    } else {
      run.skipped(parent);
      this.testStatusCache.delete(parent.id);
    }
  }

  public applyStatusToItem(
    item: vscode.TestItem,
    run: vscode.TestRun,
    result: RunOutputResult,
    singleTarget: boolean,
    featurePath: string,
    live?: LiveTestRunProgress
  ): void {
    const evidence = this.evidenceForItem(item, result, featurePath);
    const status = evidence?.status ?? live?.statusFor(item) ?? this.statusWithoutEvidence(result, singleTarget);
    this.applyLeafVerdict(item, run, status, { detail: evidence?.detail, live, fallback: failureFallback(result) });
    if (status === "skipped" && evidence) {this.appendSkipReasons(run, [item]);}
  }

  public applyExternalResult(
    items: vscode.TestItemCollection,
    run: vscode.TestRun,
    filePath: string,
    result: RunOutputResult,
    target?: { lineNumber?: number },
    live?: LiveTestRunProgress
  ): void {
    const results = result.scenarioResults ?? {};
    if (Object.keys(results).length === 0) {
      // The report had no parseable scenarios (e.g. bddgen/compile failure before any test
      // ran). Fall back to a blanket status on the targeted item so the icon isn't left stale.
      this.applyBlanketStatus(items, filePath, run, result, target?.lineNumber, live);
      return;
    }
    const context: MappedStatusContext = {
      run,
      result,
      filePath,
      skippedLeaves: [],
      live,
    };
    items.forEach((item) => this.applyMappedStatus(item, context));
    this.appendSkipReasons(run, context.skippedLeaves);
  }

  /** Recursively apply mapped statuses to a subtree; returns the rolled-up status of file items. */
  private applyMappedStatus(
    item: vscode.TestItem,
    context: MappedStatusContext
  ): ScenarioStatus | "interrupted" | undefined {
    const { run, result, filePath, live } = context;
    if (item.children.size === 0) {
      if (item.uri?.fsPath !== filePath) {return undefined;}
      const evidence = this.evidenceForItem(item, result, filePath);
      const status = evidence?.status ?? live?.statusFor(item);
      if (status !== undefined) {
        this.applyLeafVerdict(item, run, status, { detail: evidence?.detail, live });
        if (status === "skipped") {context.skippedLeaves.push(item);}
      }
      return evidence?.detail?.outcome === "interrupted" ? "interrupted" : status;
    }

    let anyFailed = false;
    let anyPassed = false;
    let anySkipped = false;
    let anyInterrupted = false;
    item.children.forEach((child) => {
      const childStatus = this.applyMappedStatus(child, context);
      if (childStatus === "failed") {anyFailed = true;}
      else if (childStatus === "passed") {anyPassed = true;}
      else if (childStatus === "skipped") {anySkipped = true;}
      else if (childStatus === "interrupted") {anyInterrupted = true;}
    });

    // Only roll up parents that belong to this feature file (the feature node, outline nodes).
    // Group/tag nodes (no uri) may span files, so leave their aggregate to a full Explorer run.
    if (item.uri?.fsPath !== filePath || !(anyFailed || anyPassed || anySkipped || anyInterrupted)) {return undefined;}
    if (anyFailed) {
      run.failed(item, new vscode.TestMessage("One or more scenarios failed"));
      this.testStatusCache.set(item.id, "failed");
      return "failed";
    }
    if (anyPassed && !anyInterrupted) {
      run.passed(item);
      this.testStatusCache.set(item.id, "passed");
      return "passed";
    }
    run.skipped(item);
    this.testStatusCache.delete(item.id);
    return anyInterrupted ? "interrupted" : "skipped";
  }

  /** Blanket pass/fail for the targeted item when no per-scenario results could be parsed. */
  private applyBlanketStatus(
    items: vscode.TestItemCollection,
    filePath: string,
    run: vscode.TestRun,
    result: RunOutputResult,
    lineNumber?: number,
    live?: LiveTestRunProgress
  ): void {
    const parentStatus = (statuses: readonly ScenarioStatus[]): ScenarioStatus => {
      if (!result.success || statuses.includes("failed")) {return "failed";}
      if (statuses.includes("passed")) {return "passed";}
      return "skipped";
    };
    const mark = (item: vscode.TestItem): ScenarioStatus => {
      const childStatuses: ScenarioStatus[] = [];
      item.children.forEach((child) => childStatuses.push(mark(child)));
      const status = item.children.size === 0
        ? live?.statusFor(item) ?? (result.success ? "passed" : "failed")
        : parentStatus(childStatuses);
      this.applyLeafVerdict(item, run, status, {
        detail: this.evidenceForItem(item, result, filePath)?.detail,
        live: item.children.size === 0 ? live : undefined,
        fallback: failureFallback(result),
        includeDuration: false,
      });
      return status;
    };

    const visit = (item: vscode.TestItem): boolean => {
      const isTarget = item.uri?.fsPath === filePath &&
        (lineNumber === undefined || item.range?.start.line === lineNumber - 1);
      if (isTarget) {
        mark(item);
        return true;
      }
      let handled = false;
      item.children.forEach((child) => { handled = visit(child) || handled; });
      return handled;
    };
    items.forEach((item) => visit(item));
  }

  private applyLeafVerdict(
    item: vscode.TestItem,
    run: vscode.TestRun,
    status: ScenarioStatus,
    { detail, live, fallback = "Test failed", includeDuration = true }: {
      detail: ScenarioResult | undefined;
      live: LiveTestRunProgress | undefined;
      fallback?: string;
      includeDuration?: boolean;
    }
  ): void {
    if (!live || live.shouldApplyFinal(item, status, detail)) {
      const duration: [durationMs?: number | undefined] = includeDuration ? [detail?.durationMs] : [];
      if (status === "passed") {run.passed(item, ...duration);}
      else if (status === "failed") {run.failed(item, this.failureMessage(item, detail, fallback), ...duration);}
      else {run.skipped(item);}
    }

    // An authoritative skip retires an older cached verdict even if live progress already showed it.
    if (status === "skipped") {this.testStatusCache.delete(item.id);}
    else {this.testStatusCache.set(item.id, status);}
  }

  // A run that stopped early leaves later targets untouched: their items ran nothing, so their own
  // outcome is unknown. Only a failure that produced no results anywhere is attributable to them.
  private failedWithoutEvidence(result: RunOutputResult, singleTarget: boolean): boolean {
    if (result.success !== false || (result.scenarioDetails?.length ?? 0) > 0) {return false;}
    // "no tests found" excuses an out-of-scope feature, but the output belongs to the whole run: in a
    // multi-target run it may be another target's, and it must not mask this one's failure.
    const outOfScope = singleTarget &&
      /no tests found/i.test(`${result.output ?? ""}\n${result.error ?? ""}`);
    return !outOfScope;
  }

  private statusWithoutEvidence(result: RunOutputResult, singleTarget: boolean): ScenarioStatus {
    if (result.success && !result.scenarioDetails?.length && !result.scenarioResults) {return "passed";}
    return this.failedWithoutEvidence(result, singleTarget) ? "failed" : "skipped";
  }

  /**
   * Build a failure TestMessage carrying the parsed Playwright error (ANSI already stripped) and
   * a source location so VS Code can decorate the failing scenario inline. Falls back to a
   * generic message when no matching scenario result was parsed.
   */
  private failureMessage(
    item: vscode.TestItem,
    detail: ScenarioResult | undefined,
    fallback: string
  ): vscode.TestMessage {
    const base = detail?.errorMessage?.trim() ? detail.errorMessage : fallback;
    // Append the stack so the failure peek shows clickable frames into the step-definition code.
    const text = detail?.errorStack?.trim() ? `${base}\n\n${detail.errorStack}` : base;
    const message = new vscode.TestMessage(text);

    if (detail?.featurePath && detail.lineNumber) {
      const uri = isAbsolutePathKey(normalizePathKey(detail.featurePath))
        ? vscode.Uri.file(detail.featurePath)
        : item.uri?.scheme === "file" ? item.uri : undefined;
      if (uri) {
        message.location = new vscode.Location(uri, new vscode.Position(detail.lineNumber - 1, 0));
        return message;
      }
    }
    if (item.uri && item.range) {
      message.location = new vscode.Location(item.uri, item.range);
    }
    return message;
  }
}
