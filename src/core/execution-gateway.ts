import { randomUUID } from "node:crypto";
import { DetailBudget } from "./execution-limits";
import { liveScenarioGroup } from "./live-reporter-protocol";
import { liveResultGroup } from "./live-run-session";
import {
  MAX_PARALLEL_PROCESSES_MAX,
  MAX_PARALLEL_PROCESSES_MIN,
} from "./extension-config";
import {
  LEGACY_SCHEMA_PROFILE,
  snapshotRunIntent,
  type ExecutionCaseResult,
  type ExecutionDiagnostic,
  type ExecutionDefinition,
  type ExecutionDiscovery,
  type ExecutionEvent,
  type ExecutionIdentity,
  type ExecutionOptions,
  type ExecutionServiceGateway,
  type PreparedExecution,
  type RunCompletion,
  type RunIntent,
  type RunTarget,
} from "./run-contracts";
import type { RunProgressObserver } from "./run-progress";
import type { RuntimeObservationCapture } from "./runtime-observation-capture";
import type { SuiteBenchmarkTrial } from "./suite-benchmark-trial";
import { requireSourceSnapshots, selectedSourceChangedFailure, type RunOutputResult, type TestExecutor } from "./test-executor";
import { isOutlineExampleRow, type FeatureParser } from "../parsers/feature-parser";
import { artifactCaptureTarget } from "../traceability/batch-selection";
import type { ArtifactCaptureTarget } from "../traceability/run-artifact-store";
import type { RunArtifactState } from "../traceability/contracts";
import type { OutlineExampleRow } from "../types";
import { normalizePath, reportIdentity, scenarioRefFromResult, type ScenarioRef } from "../traceability/scenario-ref";
import { errorMessage } from "../utils/text";
import type { ScenarioResult } from "../utils/playwright-json-parser";
import { BoundedCommandOutput } from "./bounded-command-runner";
import { ExecutionAdmission } from "./execution-admission";
import type { WorkspaceTrust } from "./workspace-trust";
import type { LegacyDiscoveryPort } from "./legacy-discovery";
import { bindRunIntent, discoverySources, RunSourceEvidence, runSourceSnapshots, SELECTED_CHECKOUT_CHANGED_MESSAGE } from "./execution-sources";
import {
  exceedsSelectedBatchSourceLimit,
  groupSelectedSources,
  reportedScenarios,
  type SelectedSourceTarget,
} from "./selected-test-batch";

type EventListener = (event: ExecutionEvent) => void;

interface ExecuteOptions {
  readonly signal?: AbortSignal | undefined;
  readonly onEvent?: EventListener | undefined;
  readonly verifyCheckout?: (signal: AbortSignal) => Promise<void>;
  readonly verifyResults?: (results: readonly ExecutionCaseResult[]) => void;
  readonly runtimeObservations?: RuntimeObservationCapture;
  readonly suiteBenchmark?: SuiteBenchmarkTrial;
}

interface SelectedScenarioTarget {
  readonly scenario: ScenarioRef;
  readonly capture: ArtifactCaptureTarget;
  readonly source: SelectedSourceTarget;
  readonly workingDir: string;
}

function sourceSnapshotsFor(
  snapshots: RunIntent["sourceSnapshots"],
  filePaths: readonly string[]
): RunIntent["sourceSnapshots"] {
  if (snapshots === undefined) {return undefined;}
  const files = new Set(filePaths.map(normalizePath));
  const relevant = snapshots.filter(({ filePath }) => files.has(normalizePath(filePath)));
  return relevant.length === 0 ? undefined : relevant;
}

export const EXECUTION_ALREADY_RUNNING = "A test run is already in progress.";

export class ExecutionAlreadyRunningError extends Error {
  constructor() {
    super(EXECUTION_ALREADY_RUNNING);
    this.name = "ExecutionAlreadyRunningError";
  }
}

export class ExecutionFailure extends Error {
  constructor(readonly completion: RunCompletion) {
    super(completion.failure ?? "Test execution failed before a complete report was available.");
    this.name = "ExecutionFailure";
  }
}

interface RetainedCase {
  readonly result: ExecutionCaseResult;
  // What this copy charged, so replacing it gives back exactly its own share.
  readonly detailBytes: number;
  // The share key this copy charged under, when it was the owner that paid; releasing the copy
  // must retire the key with the refund.
  readonly paidShare?: object | undefined;
}

function retainCase(
  source: ScenarioResult,
  scenario: ScenarioRef,
  budget: DetailBudget
): RetainedCase {
  const { result: detail, detailBytes } = budget.retain(source);
  return {
    detailBytes,
    ...(detailBytes ? { paidShare: detail } : {}),
    result: Object.freeze({
      scenario,
      outcome: detail.outcome ?? detail.status,
      durationMs: detail.durationMs ?? 0,
      attempts: detail.attempts ?? 1,
      flaky: detail.flaky ?? false,
      ...(detail.multipleProjects ? { multipleProjects: true } : {}),
      ...(detail.projectName ? { project: detail.projectName.slice(0, 160) } : {}),
      ...(detail.environment ? { environment: detail.environment.slice(0, 160) } : {}),
      ...(detail.errorMessage ? { errorMessage: detail.errorMessage } : {}),
      ...(detail.errorStack ? { errorStack: detail.errorStack } : {}),
      ...(detail.steps ? { steps: Object.freeze([...detail.steps]) } : {}),
    }),
  };
}

/** Only the final child of every dispatch scope can finish the enclosing run. */
function progressForChild(progress: RunProgressObserver, isLast: boolean): RunProgressObserver {
  if (isLast) {return progress;}
  return {
    ...progress,
    onProgress: (stage) => {
      if (stage.phase !== "finishing") {progress.onProgress?.(stage);}
    },
  };
}

function resultKey(result: ExecutionCaseResult): string {
  return reportIdentity(result.scenario);
}

function mappedLiveGroup(scenario: ScenarioRef): string | undefined {
  return scenario.line > 0 ? liveScenarioGroup(scenario.filePath, scenario.line) : undefined;
}

function resultSignature(result: ExecutionCaseResult): string {
  return [
    reportIdentity(result.scenario), result.outcome, result.durationMs, result.project ?? "",
    result.errorMessage ?? "", result.errorStack ?? "",
  ].join("\0");
}

const OUTCOME_SEVERITY: Record<ExecutionCaseResult["outcome"], number> = {
  passed: 0,
  skipped: 1,
  interrupted: 2,
  "timed-out": 3,
  failed: 4,
};

function resolveAggregate(results: Iterable<RetainedCase>): ExecutionCaseResult {
  let aggregate: ExecutionCaseResult | undefined;
  for (const { result } of results) {
    if (aggregate === undefined) {
      aggregate = result;
      continue;
    }
    const worst = OUTCOME_SEVERITY[result.outcome] > OUTCOME_SEVERITY[aggregate.outcome]
      ? result
      : aggregate;
    const mixedEnvironments = aggregate.mixedEnvironments === true || aggregate.environment !== result.environment;
    aggregate = Object.freeze({
      ...worst,
      durationMs: Math.max(aggregate.durationMs, result.durationMs),
      attempts: Math.max(aggregate.attempts, result.attempts),
      flaky: aggregate.flaky || result.flaky,
      multipleProjects: true,
      project: undefined,
      environment: mixedEnvironments ? undefined : result.environment,
      ...(mixedEnvironments ? { mixedEnvironments: true } : {}),
    });
  }
  if (aggregate === undefined) {throw new Error("Cannot aggregate an empty result set.");}
  return aggregate;
}

interface ScenarioResultState {
  readonly byExecution: Map<string, RetainedCase>;
  aggregate: ExecutionCaseResult;
}

const LIVE_GROUP_PREFIX = "live\0";

function projectKey(detail: ScenarioResult): string {
  return `project\0${detail.projectName ?? ""}`;
}

class RunResultAccumulator {
  private readonly byScenario = new Map<string, ScenarioResultState>();
  private readonly scenarioByLiveGroup = new Map<string, string>();

  constructor(private readonly budget: DetailBudget) {}

  /** Fold each project's repetitions after Playwright has resolved retries within each entry. */
  public *finalize(details: readonly ScenarioResult[]): Iterable<ExecutionCaseResult> {
    const repetitions = new Map<string, { scenario: ScenarioRef; detail: ScenarioResult }>();
    const reported = new Set<string>();
    for (const detail of details) {
      const liveGroup = liveResultGroup(detail);
      const scenario = liveGroup?.reportedScenario ?? Object.freeze(scenarioRefFromResult(detail));
      const identity = reportIdentity(scenario);
      if (liveGroup) {this.discardLiveGroup(liveGroup.key, identity);}
      const project = projectKey(detail);
      const key = `${identity}\0${project}`;
      const prior = repetitions.get(key)?.detail;
      if (!prior) {
        if (!reported.has(identity)) {this.discardCoveredLiveGroups(scenario, identity);}
        const executions = this.byScenario.get(identity)?.byExecution;
        reported.add(identity);
        this.release(executions?.get(project));
        repetitions.set(key, { scenario, detail });
      } else if (prior !== detail) {
        const worst = OUTCOME_SEVERITY[detail.outcome ?? detail.status] > OUTCOME_SEVERITY[prior.outcome ?? prior.status]
          ? detail : prior;
        repetitions.set(key, { scenario, detail: {
          ...worst,
          durationMs: Math.max(prior.durationMs ?? 0, detail.durationMs ?? 0),
          attempts: Math.max(prior.attempts ?? 1, detail.attempts ?? 1),
          flaky: prior.flaky === true || detail.flaky === true,
        } });
      }
    }
    // Reserve failure diagnostics first, then publish in report order.
    const failures = new Map<string, RetainedCase>();
    for (const [key, { scenario, detail }] of repetitions) {
      if (detail.status === "failed") {failures.set(key, retainCase(detail, scenario, this.budget));}
    }
    for (const [key, { scenario, detail }] of repetitions) {
      this.record(projectKey(detail), failures.get(key) ?? retainCase(detail, scenario, this.budget));
    }
    for (const identity of reported) {
      const aggregate = this.byScenario.get(identity)?.aggregate;
      if (aggregate) {yield aggregate;}
    }
  }

  public update(detail: ScenarioResult): ExecutionCaseResult {
    const scenario = Object.freeze(scenarioRefFromResult(detail));
    const identity = reportIdentity(scenario);
    const liveGroup = liveResultGroup(detail)?.key;
    const execution = liveGroup === undefined ? projectKey(detail) : LIVE_GROUP_PREFIX + liveGroup;
    if (liveGroup !== undefined) {
      if (this.scenarioByLiveGroup.get(liveGroup) !== identity) {this.discardLiveGroup(liveGroup, identity);}
      this.scenarioByLiveGroup.set(liveGroup, identity);
    }
    this.release(this.byScenario.get(identity)?.byExecution.get(execution));
    return this.record(execution, retainCase(detail, scenario, this.budget));
  }

  private discardCoveredLiveGroups(scenario: ScenarioRef, identity: string): void {
    // The executor has already reconciled the report with live recovery. A project-specific
    // title in the report can differ from the title last streamed for the same feature row.
    const mapped = mappedLiveGroup(scenario);
    if (mapped !== undefined) {this.discardLiveGroup(mapped, identity);}
    const executions = this.byScenario.get(identity)?.byExecution;
    for (const group of executions?.keys() ?? []) {
      if (group.startsWith(LIVE_GROUP_PREFIX)) {
        this.discardLiveGroup(group.slice(LIVE_GROUP_PREFIX.length), identity);
      }
    }
  }

  private discardLiveGroup(group: string, nextIdentity: string): void {
    const previousIdentity = this.scenarioByLiveGroup.get(group);
    if (previousIdentity === undefined) {return;}
    this.scenarioByLiveGroup.delete(group);
    const state = this.byScenario.get(previousIdentity);
    if (!state) {return;}
    const execution = LIVE_GROUP_PREFIX + group;
    this.release(state.byExecution.get(execution));
    state.byExecution.delete(execution);
    // The next record will recompute its own aggregate after cleanup.
    if (previousIdentity === nextIdentity) {return;}
    if (state.byExecution.size === 0) {
      this.byScenario.delete(previousIdentity);
    } else {
      state.aggregate = resolveAggregate(state.byExecution.values());
    }
  }

  private release(retained: RetainedCase | undefined): void {
    if (retained) {this.budget.release(retained.detailBytes, retained.paidShare);}
  }

  private record(execution: string, retained: RetainedCase): ExecutionCaseResult {
    const key = resultKey(retained.result);
    const state = this.byScenario.get(key);
    if (state === undefined) {
      this.byScenario.set(key, {
        byExecution: new Map([[execution, retained]]),
        aggregate: retained.result,
      });
      return retained.result;
    }
    state.byExecution.set(execution, retained);
    state.aggregate = resolveAggregate(state.byExecution.values());
    return state.aggregate;
  }

  public get scenarioCount(): number {
    return this.byScenario.size;
  }

  public results(): ExecutionCaseResult[] {
    return [...this.byScenario.values()].map(({ aggregate }) => aggregate);
  }
}

function tally(results: readonly ExecutionCaseResult[]): { passed: number; failed: number } {
  let passed = 0;
  let failed = 0;
  for (const { outcome } of results) {
    if (outcome === "passed") {passed += 1;}
    else if (outcome === "failed" || outcome === "timed-out") {failed += 1;}
  }
  return { passed, failed };
}

// Only an example-row line names a generated test. An outline declaration or Examples-block line
// has none; its owned rows must be resolved separately before Playwright starts.
function targetLine(scenario: ScenarioRef, rows: readonly OutlineExampleRow[]): number {
  if (scenario.kind === "scenario") {return scenario.line;}
  return rows.some((row) => row.lineNumber === scenario.line) ? scenario.line : 0;
}

function scenarioOptions(
  scenario: ScenarioRef,
  rows: readonly OutlineExampleRow[],
  signal: AbortSignal | undefined,
  artifactBatch: number | undefined,
  progress: RunProgressObserver,
  tagExpression?: string
) {
  const line = targetLine(scenario, rows);
  return {
    filePath: scenario.filePath,
    ...(line > 0 ? { lineNumber: line } : {}),
    ...(scenario.kind === "scenario"
      ? { scenarioName: scenario.name }
      : { outlineName: scenario.outlineName ?? scenario.name }),
    ...(signal ? { signal } : {}),
    ...(artifactBatch !== undefined ? { artifactBatch } : {}),
    ...(tagExpression ? { tags: tagExpression } : {}),
    progress,
  };
}

export class LegacyDirectExecutionGateway implements ExecutionServiceGateway {
  private active = false;
  private readonly listeners = new Set<EventListener>();
  private operationAbort: AbortController | undefined;
  private operationDone: Promise<void> | undefined;
  private discoveredSources: ReadonlyMap<string, ExecutionDefinition> = new Map();
  private discoveryGeneration = 0;

  constructor(
    private readonly executor: TestExecutor,
    private readonly featureParser: FeatureParser,
    private readonly workspaceTrust: WorkspaceTrust,
    private readonly admission: ExecutionAdmission = new ExecutionAdmission(),
    private readonly identity: ExecutionIdentity = Object.freeze({
      engine: "legacy-direct",
      schemaProfile: LEGACY_SCHEMA_PROFILE,
    }),
    private readonly discovery?: LegacyDiscoveryPort
  ) {}

  public onEvent(listener: EventListener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** True while a run holds the single execution slot, so a caller can decline before opening UI. */
  public get running(): boolean {
    return this.active;
  }

  public async diagnose(): Promise<readonly ExecutionDiagnostic[]> {
    this.workspaceTrust.require();
    await this.admission.ensureAvailable();
    return [];
  }

  public discover(options?: { readonly refresh?: boolean | undefined }): Promise<ExecutionDiscovery> {
    const discovery = this.discovery;
    if (!discovery) {throw new Error("Legacy execution discovery is not configured.");}
    const generation = ++this.discoveryGeneration;
    return this.workspaceTrust.run(async (signal) => {
      const result = await discovery.discover(options, signal);
      signal.throwIfAborted();
      if (generation === this.discoveryGeneration) {this.discoveredSources = discoverySources(result.cases);}
      return result;
    });
  }

  public prepare(intent: RunIntent): Promise<PreparedExecution> {
    this.validate(intent);
    return Promise.resolve(Object.freeze({
      operationId: randomUUID(),
      identity: this.identity,
      intent: snapshotRunIntent(bindRunIntent(intent, this.discoveredSources)),
    }));
  }

  public run(prepared: PreparedExecution, options?: ExecutionOptions): Promise<RunCompletion> {
    return this.execute({ ...prepared.intent, mode: "run" }, options);
  }

  public debug(prepared: PreparedExecution, options?: ExecutionOptions): Promise<RunCompletion> {
    return this.execute({ ...prepared.intent, mode: "debug" }, options);
  }

  public async cancel(_prepared?: PreparedExecution): Promise<void> {
    this.operationAbort?.abort();
    await this.operationDone;
  }

  public async dispose(): Promise<void> {
    await this.cancel();
    this.listeners.clear();
  }

  /**
   * Admission for the single execution slot. Everything the run touches lives in `runIntent`, so
   * however that ends, including a dependency that throws before the first target is dispatched,
   * the slot is released.
   */
  public async execute(intent: RunIntent, options: ExecuteOptions = {}): Promise<RunCompletion> {
    return this.executeWithArtifactBatch(intent, options);
  }

  public async executeWithArtifactBatch(
    intent: RunIntent,
    options: ExecuteOptions = {},
    artifactBatch?: number,
    artifactOwnership?: readonly ScenarioRef[]
  ): Promise<RunCompletion> {
    this.validate(intent);
    this.workspaceTrust.require();
    if (this.active) {throw new ExecutionAlreadyRunningError();}
    this.active = true;
    const operationAbort = new AbortController();
    const forwardAbort = () => operationAbort.abort();
    options.signal?.addEventListener("abort", forwardAbort, { once: true });
    if (options.signal?.aborted) {operationAbort.abort();}
    this.operationAbort = operationAbort;
    let finishOperation: (() => void) | undefined;
    this.operationDone = new Promise<void>((resolve) => {finishOperation = resolve;});
    let trusted: ReturnType<WorkspaceTrust["begin"]> | undefined;
    try {
      await this.admission.ensureAvailable();
      if (operationAbort.signal.aborted) {
        return await this.runIntent(
          intent,
          { ...options, signal: operationAbort.signal },
          artifactBatch,
          artifactOwnership
        );
      }
      trusted = this.workspaceTrust.begin(operationAbort.signal);
      return await this.runIntent(intent, {
        ...options,
        signal: trusted.signal,
      }, artifactBatch, artifactOwnership);
    } finally {
      trusted?.dispose();
      options.signal?.removeEventListener("abort", forwardAbort);
      if (this.operationAbort === operationAbort) {this.operationAbort = undefined;}
      this.active = false;
      finishOperation?.();
      this.operationDone = undefined;
    }
  }

  private async runIntent(
    intent: RunIntent,
    options: ExecuteOptions,
    artifactBatch?: number,
    artifactOwnership?: readonly ScenarioRef[]
  ): Promise<RunCompletion> {
    const start = Date.now();
    const detailBudget = new DetailBudget();
    const runResults = new RunResultAccumulator(detailBudget);
    const sources = new RunSourceEvidence(intent, this.discoveredSources);
    const sourceSnapshots = runSourceSnapshots(intent);
    const verifyCheckout = options.verifyCheckout;
    const guardedSelection = !!sourceSnapshots?.length || sources.hasBoundSelection() || verifyCheckout !== undefined;
    const deferredBadges: Array<() => void> = [];
    const provisionalCases = new Set<string>();
    const withSource = (result: ExecutionCaseResult): ExecutionCaseResult => {
      if (options.signal?.aborted) {return result;}
      const evidence = sources.at(result.scenario, this.discoveredSources);
      return evidence ? Object.freeze({ ...result, ...evidence }) : result;
    };
    const liveSignatures = new Map<string, string>();
    const signal = options.signal;
    let finished = false;
    let failure: string | undefined;
    let sourceInvalidated = false;
    let state: RunArtifactState = "complete";
    const emit = (event: ExecutionEvent): void => {
      if (finished && event.kind !== "finished") {return;}
      if (event.kind === "finished") {
        if (finished) {return;}
        finished = true;
      }
      for (const listener of [options.onEvent, ...this.listeners]) {
        if (!listener) {continue;}
        try {listener(event);} catch { /* a UI listener cannot affect execution */ }
      }
    };
    const outputCapture = new BoundedCommandOutput((stream, text) => {
      if (finished) {return;}
      emit({ kind: "output", stream, text });
    });
    const emitOutput = outputCapture.onOutput;
    const emitObservedCase = (aggregate: ExecutionCaseResult, completed: number, total: number): void => {
      const result = guardedSelection ? aggregate : withSource(aggregate);
      const provisional = guardedSelection || result.caseIdentity !== undefined || result.sourceBinding !== undefined;
      if (provisional) {provisionalCases.add(resultKey(aggregate));}
      emit({ kind: "case-finished", result: provisional ? aggregate : result, completed, total,
        ...(provisional ? { provisional: true } : {}),
      });
    };
    const verifySelection = async (signal: AbortSignal): Promise<void> => {
      try {await verifyCheckout?.(signal);}
      catch {
        signal.throwIfAborted();
        throw new Error(SELECTED_CHECKOUT_CHANGED_MESSAGE);
      }
      signal.throwIfAborted();
    };
    const progress: RunProgressObserver = {
      detailBudget,
      ...(options.runtimeObservations && { runtimeObservations: options.runtimeObservations }),
      ...(options.suiteBenchmark && { suiteBenchmark: options.suiteBenchmark }),
      ...(signal && (sources.hasBoundSelection() || verifyCheckout) ? {
        requireCurrentCheckout: async (files?: readonly string[]) => {
          if (sources.hasBoundSelection()) {await sources.check(signal, files);}
          if (verifyCheckout) {await verifySelection(signal);}
        },
      } : {}),
      ...(guardedSelection ? {
        deferBadgeIngest: (publish: () => void) => {deferredBadges.push(publish);},
      } : {}),
      onProgress: (progress) => emit({ kind: "progress", progress }),
      onBegin: (total) => emit({ kind: "begin", total }),
      // An abort stops the process and the remaining targets, never the bookkeeping: a case that
      // lands while the runner tears down still belongs to this run.
      onTestEnd: (detail, completed, total) => {
        if (finished) {return;}
        const aggregate = runResults.update(detail);
        const key = mappedLiveGroup(aggregate.scenario) ?? resultKey(aggregate);
        liveSignatures.set(key, resultSignature(aggregate));
        emitObservedCase(aggregate, completed, total);
      },
      onOutput: emitOutput,
    };
    const consumeOutput = async (output: RunOutputResult): Promise<boolean> => {
      if (!output.outputStreamed) {
        if (output.output !== "") {emitOutput("stdout", output.output);}
        if (output.error && output.error !== "Cancelled") {emitOutput("stderr", output.error);}
      }
      const finalDetails = output.scenarioDetails ?? [];
      const sourceFailure = selectedSourceChangedFailure(output.infrastructureFailure) ? output.infrastructureFailure : undefined;
      sourceInvalidated ||= sourceFailure !== undefined;
      for (const aggregate of runResults.finalize(sourceFailure ? [] : finalDetails)) {
        const key = mappedLiveGroup(aggregate.scenario) ?? resultKey(aggregate);
        if (liveSignatures.get(key) !== resultSignature(aggregate)) {
          liveSignatures.set(key, resultSignature(aggregate));
          emitObservedCase(aggregate, runResults.scenarioCount, runResults.scenarioCount);
        }
      }
      // A teardown that could not be confirmed must be recorded before releasing the run slot.
      if (output.terminationLease !== undefined) {
        const unsafeFailure = output.infrastructureFailure
          ?? "The previous process tree could not be confirmed stopped.";
        try {
          await this.admission.block(output.terminationLease);
          failure = unsafeFailure;
        } catch (error) {
          failure = `${unsafeFailure} ${errorMessage(error)}`;
        }
        state = "partial";
        return false;
      }
      if (signal?.aborted) {
        state = "cancelled";
        return false;
      }
      if (sourceFailure) {
        failure = sourceFailure;
        state = "partial";
        return false;
      }
      const interrupted = finalDetails.some(({ outcome }) => outcome === "interrupted");
      if (output.infrastructureFailure || interrupted || (!output.success && finalDetails.length === 0)) {
        failure = output.infrastructureFailure
          ?? (interrupted ? "Playwright interrupted one or more tests."
            : output.error ?? "The test process failed without a complete report.");
        state = "partial";
        return false;
      }
      return true;
    };

    emit({ kind: "started", targetCount: intent.targets.length });
    emit({ kind: "progress", progress: { phase: "preparing" } });
    try {
      requireSourceSnapshots(sourceSnapshots);
      if (signal && sources.hasBindings()) {await sources.verifySelection(intent, signal);}
      const scenarioScopes = artifactOwnership ?? intent.targets.flatMap((target): readonly ScenarioRef[] => {
        if (target.kind === "scenario") {return [target.scenario];}
        if (target.kind === "scenarios") {return target.scenarios;}
        return [];
      });
      const multiSelectedBatch = intent.batchSelectedTests && intent.mode === "run" &&
        intent.targets.filter((target) => target.kind === "scenario" &&
          target.tagExpression === undefined && target.sourceVersion === undefined).length > 1;
      if (intent.maxWorkers !== undefined) {
        this.executor.setForceParallel(true, intent.maxWorkers);
      }
      for (let index = 0; index < intent.targets.length; index++) {
        const target = intent.targets[index];
        if (target === undefined) {break;}
        if (signal?.aborted) {
          state = "cancelled";
          break;
        }
        const selected = multiSelectedBatch &&
          target.kind === "scenario" && this.executor.canBatchSelectedTests()
          ? this.selectedScenarioTargets(intent.targets, index, scenarioScopes)
          : [];
        if (selected.length > 0) {
          const shouldContinue = await this.runSelectedScenarioBatch(
            selected,
            signal,
            artifactBatch,
            progressForChild(progress, index + selected.length === intent.targets.length),
            consumeOutput,
            sourceSnapshots
          );
          index += selected.length - 1;
          if (!shouldContinue || state !== "complete") {break;}
          continue;
        }
        await this.dispatch(
          intent.mode,
          target,
          signal,
          artifactBatch,
          progressForChild(progress, index === intent.targets.length - 1),
          scenarioScopes,
          consumeOutput,
          sourceSnapshots
        );
        if (state !== "complete") {break;}
      }
    } catch (error) {
      sourceInvalidated ||= selectedSourceChangedFailure(errorMessage(error));
      if (signal?.aborted) {
        state = "cancelled";
      } else {
        state = "partial";
        failure = errorMessage(error);
      }
    }

    if (intent.maxWorkers !== undefined) {
      try {
        this.executor.setForceParallel(false);
      } catch (error) {
        if (!signal?.aborted) {
          state = "partial";
          failure ??= errorMessage(error);
        }
      }
    }
    if (signal?.aborted && !this.admission.blocked) {state = "cancelled";}
    const reported = runResults.results();
    let checkoutVerified = !verifyCheckout || reported.length === 0;
    try {
      if (signal && !signal.aborted && !sourceInvalidated && reported.length) {
        if (sources.hasBindings()) {await sources.verifyResults(signal, reported.map(({ scenario }) => scenario.filePath));}
        if (verifyCheckout) {
          await verifySelection(signal);
          checkoutVerified = true;
        }
      }
      requireSourceSnapshots(sourceSnapshots);
    } catch (error) {
      sourceInvalidated ||= selectedSourceChangedFailure(errorMessage(error));
      state = signal?.aborted ? "cancelled" : "partial";
      if (!signal?.aborted) {failure ??= errorMessage(error);}
    }
    sourceInvalidated ||= !checkoutVerified;
    let results = sourceInvalidated ? [] : reported.filter(({ scenario }) => sources.isCurrent(scenario.filePath)).map(withSource);
    if (!signal?.aborted && results.length && options.verifyResults) {
      try {options.verifyResults(results);}
      catch (error) {
        sourceInvalidated = true;
        state = "partial";
        failure ??= errorMessage(error);
        results = [];
      }
    }
    if (!sourceInvalidated && !signal?.aborted) {
      for (const publish of deferredBadges) {publish();}
      for (const result of results) {
        if (provisionalCases.has(resultKey(result)) || result.caseIdentity || result.sourceBinding) {
          emit({ kind: "case-finished", result, completed: results.length, total: results.length });
        }
      }
    }
    const counts = tally(results);
    const completion: RunCompletion = Object.freeze({
      identity: this.identity,
      state,
      results: Object.freeze([...results]),
      output: outputCapture.format(),
      ...counts,
      durationMs: Math.max(1, Date.now() - start),
      ...(failure ? { failure } : {}),
      ...(sourceInvalidated ? { sourceInvalidated: true } : {}),
    });
    // What was discarded is part of the transcript, so it rides the same stream every other line
    // does. A consumer that streamed the run learns of the loss without re-reading the completion,
    // which is how the same text used to reach some surfaces twice and others not at all.
    for (const notice of outputCapture.truncationNotices()) {
      emit({ kind: "output", stream: notice.stream, text: `${notice.text}\n` });
    }
    emit({ kind: "finished", completion });
    if (state === "partial") {throw new ExecutionFailure(completion);}
    return completion;
  }

  private validate(intent: RunIntent): void {
    const workers = intent.maxWorkers;
    if (
      workers !== undefined &&
      (!Number.isInteger(workers) ||
        workers < MAX_PARALLEL_PROCESSES_MIN ||
        workers > MAX_PARALLEL_PROCESSES_MAX)
    ) {
      throw new Error(
        `maxWorkers must be an integer between ${MAX_PARALLEL_PROCESSES_MIN} and ${MAX_PARALLEL_PROCESSES_MAX}.`
      );
    }
  }

  private async dispatch(
    mode: RunIntent["mode"],
    target: RunTarget,
    signal: AbortSignal | undefined,
    artifactBatch: number | undefined,
    progress: RunProgressObserver,
    scenarioScopes: readonly ScenarioRef[],
    consume: (output: RunOutputResult) => Promise<boolean>,
    sourceSnapshots?: RunIntent["sourceSnapshots"]
  ): Promise<void> {
    if (target.kind === "scenario") {
      await this.runScenarioTarget(
        mode,
        target.scenario,
        signal,
        artifactBatch,
        progress,
        target.tagExpression,
        scenarioScopes,
        consume,
        target.sourceVersion,
        sourceSnapshots
      );
      return;
    }
    if (target.kind === "scenarios") {
      for (const [index, scenario] of target.scenarios.entries()) {
        if (signal?.aborted) {break;}
        const shouldContinue = await this.runScenarioTarget(
          mode,
          scenario,
          signal,
          artifactBatch,
          progressForChild(progress, index === target.scenarios.length - 1),
          undefined,
          scenarioScopes,
          consume,
          undefined,
          sourceSnapshots
        );
        if (!shouldContinue) {break;}
      }
      return;
    }
    if (target.kind === "path") {
      if (mode === "debug") {
        await consume(await this.executor.debugScenarioWithOutput({
          filePath: target.path,
          ...(signal ? { signal } : {}),
          ...(artifactBatch !== undefined ? { artifactBatch } : {}),
          progress,
        }));
        return;
      }
      await consume(await this.executor.runPathFilterWithOutput(
        target.path,
        signal,
        artifactBatch,
        progress,
        target.tagExpression,
        target.titles
      ));
      return;
    }
    if (mode === "debug") {
      throw new Error(`Debug mode does not support the ${target.kind} target.`);
    }
    if (target.kind === "tag-expression") {
      await consume(await this.executor.runAllTestsWithTagsOutput(
        target.expression,
        signal,
        artifactBatch,
        progress
      ));
      return;
    }
    await consume(await this.executor.runSuiteWithOutput(signal, artifactBatch, progress));
  }

  private async runScenarioTarget(
    mode: RunIntent["mode"],
    scenario: ScenarioRef,
    signal: AbortSignal | undefined,
    artifactBatch: number | undefined,
    progress: RunProgressObserver,
    tagExpression: string | undefined,
    scenarioScopes: readonly ScenarioRef[],
    consume: (output: RunOutputResult) => Promise<boolean>,
    sourceVersion?: string,
    sourceSnapshots?: RunIntent["sourceSnapshots"]
  ): Promise<boolean> {
    const relevantSnapshots = sourceSnapshotsFor(sourceSnapshots, [scenario.filePath]);
    if (sourceVersion !== undefined) {
      if (scenario.line <= 0 || scenario.kind === "examplesBlock") {
        throw new Error("Verification requires an exact scenario or example row.");
      }
      const options = {
        ...scenarioOptions(scenario, [], signal, artifactBatch, progress, tagExpression),
        sourceLineTargets: [scenario.line],
        sourceVersion,
      };
      const capture = { scenario, resultLines: [scenario.line] };
      return consume(mode === "debug"
        ? await this.executor.debugScenarioWithOutput(options, capture)
        : await this.executor.runScenarioWithOutput(options, capture));
    }
    const rows = this.outlineRows(scenario.filePath);
    const capture = artifactCaptureTarget(scenario, rows, scenarioScopes);
    const exactLines = scenario.kind === "examplesBlock" ? capture.resultLines : undefined;
    if (exactLines === undefined) {
      const options = {
        ...scenarioOptions(scenario, rows, signal, artifactBatch, progress, tagExpression),
        ...(scenario.kind === "outline" && scenario.line > 0 && targetLine(scenario, rows) === 0
          ? { sourceLineTargets: capture.resultLines ?? [] }
          : {}),
        ...(relevantSnapshots ? { sourceSnapshots: relevantSnapshots } : {}),
      };
      return consume(mode === "debug"
        ? await this.executor.debugScenarioWithOutput(options, capture)
        : await this.executor.runScenarioWithOutput(options, capture));
    }
    for (const [index, line] of exactLines.entries()) {
      if (signal?.aborted) {return false;}
      const row = rows.find((candidate) => candidate.lineNumber === line);
      if (!row) {
        throw new Error(
          `Could not recover the exact example row ${scenario.filePath}:${line}. ` +
            "No broader outline target was executed."
        );
      }
      const rowRef: ScenarioRef = {
        filePath: scenario.filePath,
        line,
        name: row.outlineName,
        kind: "outline",
        outlineName: row.outlineName,
      };
      const options = {
        ...scenarioOptions(
          rowRef,
          rows,
          signal,
          artifactBatch,
          progressForChild(progress, index === exactLines.length - 1),
          tagExpression
        ),
        ...(relevantSnapshots ? { sourceSnapshots: relevantSnapshots } : {}),
      };
      const target = { scenario, resultLines: [line] };
      const shouldContinue = await consume(mode === "debug"
        ? await this.executor.debugScenarioWithOutput(options, target)
        : await this.executor.runScenarioWithOutput(options, target));
      if (!shouldContinue) {return false;}
    }
    return true;
  }

  /** Adjacent exact Test Explorer leaves share a process only when their owning config is identical. */
  private selectedScenarioTargets(
    targets: readonly RunTarget[],
    start: number,
    scenarioScopes: readonly ScenarioRef[]
  ): SelectedScenarioTarget[] {
    const selected: SelectedScenarioTarget[] = [];
    const rowsByFile = new Map<string, readonly OutlineExampleRow[]>();
    let sourceCount = 0;
    let sourceBytes = 0;
    for (let index = start; index < targets.length; index++) {
      const target = targets[index];
      if (target?.kind !== "scenario" || target.tagExpression !== undefined || target.sourceVersion !== undefined) {
        break;
      }
      const candidate = this.selectedScenarioTarget(target.scenario, scenarioScopes, rowsByFile);
      if (candidate === undefined) {break;}
      const first = selected[0];
      if (first !== undefined && candidate.workingDir !== first.workingDir) {break;}
      if (exceedsSelectedBatchSourceLimit(sourceCount, sourceBytes, candidate.source)) {
        break;
      }
      selected.push(candidate);
      sourceCount += candidate.source.lines.length;
      sourceBytes += Buffer.byteLength(candidate.source.filePath);
    }
    return selected;
  }

  private selectedScenarioTarget(
    scenario: ScenarioRef,
    scenarioScopes: readonly ScenarioRef[],
    rowsByFile: Map<string, readonly OutlineExampleRow[]>
  ): SelectedScenarioTarget | undefined {
    // A row is an outline ref whose own source line appears in parsed rows. Whole outlines and
    // Examples blocks deliberately remain their existing dispatches because they own many rows.
    if (scenario.line <= 0 || scenario.kind === "examplesBlock") {return undefined;}
    const rows = scenario.kind === "scenario"
      ? []
      : rowsByFile.get(scenario.filePath) ?? this.cacheOutlineRows(scenario.filePath, rowsByFile);
    if (scenario.kind === "outline" && !rows.some((row) => row.lineNumber === scenario.line)) {
      return undefined;
    }
    const capture = artifactCaptureTarget(scenario, rows, scenarioScopes);
    const lines = capture.resultLines;
    if (lines?.length !== 1) {return undefined;}
    return {
      scenario,
      capture,
      source: { filePath: scenario.filePath, lines },
      workingDir: this.executor.workingDirectoryFor(scenario.filePath),
    };
  }

  private async runSelectedScenarioBatch(
    selected: readonly SelectedScenarioTarget[],
    signal: AbortSignal | undefined,
    artifactBatch: number | undefined,
    progress: RunProgressObserver,
    consume: (output: RunOutputResult) => Promise<boolean>,
    sourceSnapshots?: RunIntent["sourceSnapshots"]
  ): Promise<boolean> {
    const first = selected[0];
    if (first === undefined) {return true;}
    const relevantSnapshots = sourceSnapshotsFor(
      sourceSnapshots,
      selected.map(({ source }) => source.filePath)
    );
    const output = await this.executor.runScenarioWithOutput({
      filePath: first.scenario.filePath,
      sourceTargets: groupSelectedSources(selected.map(({ source }) => source)),
      ...(signal ? { signal } : {}),
      ...(artifactBatch !== undefined ? { artifactBatch } : {}),
      progress,
      ...(relevantSnapshots ? { sourceSnapshots: relevantSnapshots } : {}),
    }, selected.map(({ capture }) => capture));
    if (output.selectedBatchTooLarge && selected.length > 1) {
      const split = Math.ceil(selected.length / 2);
      const left = selected.slice(0, split);
      const right = selected.slice(split);
      if (!await this.runSelectedScenarioBatch(
        left, signal, artifactBatch, progressForChild(progress, false), consume, sourceSnapshots
      ) || signal?.aborted) {
        return false;
      }
      return this.runSelectedScenarioBatch(right, signal, artifactBatch, progress, consume, sourceSnapshots);
    }
    if (selectedSourceChangedFailure(output.infrastructureFailure)) {return consume(output);}
    const reported = reportedScenarios(output.scenarioDetails ?? []);
    const missing = selected.filter(({ scenario }) => !reported(scenario));
    return consume(missing.length === 0 ? output : {
      ...output,
      success: false,
      infrastructureFailure: [
        output.infrastructureFailure,
        `Playwright did not report ${missing.map(({ scenario }) =>
          `${scenario.filePath}:${scenario.line}`).join(", ")}. No missing target was marked passed.`,
      ].filter((message): message is string => message !== undefined).join("\n"),
    });
  }

  private cacheOutlineRows(
    filePath: string,
    rowsByFile: Map<string, readonly OutlineExampleRow[]>
  ): readonly OutlineExampleRow[] {
    const rows = this.outlineRows(filePath);
    rowsByFile.set(filePath, rows);
    return rows;
  }

  private outlineRows(filePath: string): OutlineExampleRow[] {
    return this.featureParser.parseFeatureFile(filePath)?.scenarios.filter(isOutlineExampleRow) ?? [];
  }

}
