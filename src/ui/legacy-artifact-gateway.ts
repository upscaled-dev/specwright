import {
  ExecutionFailure,
  LegacyDirectExecutionGateway,
} from "../core/execution-gateway";
import type {
  ExecutionDiagnostic,
  ExecutionCaseResult,
  ExecutionDiscovery,
  ExecutionEvent,
  ExecutionGateway,
  ExecutionOptions,
  PreparedExecution,
  RunCompletion,
  RunIntent,
} from "../core/run-contracts";
import { scenarioSelectionRefs, separatelyOwnedBlockLines } from "../traceability/batch-selection";
import type { RunArtifact, RunArtifactState } from "../traceability/contracts";
import { normalizePath, refIdentity, reportIdentity, type ScenarioRef } from "../traceability/scenario-ref";
import type { RunArtifactStore } from "../traceability/run-artifact-store";
import { errorMessage } from "../utils/text";
import type { Logger } from "../utils/logger";
import type { TestExecutor } from "../core/test-executor";
import type { ExecutionSourceEvidence } from "../core/execution-source";
import { RuntimeObservationCapture } from "../core/runtime-observation-capture";
import { matchesImpactResults, matchesImpactTargets } from "../impact-analysis/run-review";
import type { RuntimeObservations } from "../webview/impact-protocol";
import {
  executionClientContext,
  executionClientContextForCapture,
  type ArtifactOwnershipResolver,
  type ClientRunIntent,
  type ExecutionClientContext,
  type ImpactExecutionCapture,
} from "./execution-client-context";
import { randomUUID } from "node:crypto";


function captureCoverage(intent: RunIntent, capture: ExecutionClientContext): RunArtifact["coverage"] {
  const refs: ScenarioRef[] = [];
  const paths = new Set<string>();
  for (const target of intent.targets) {
    if (target.kind === "scenario") {refs.push(target.scenario);}
    else if (target.kind === "scenarios") {for (const scenario of target.scenarios) {refs.push(scenario);}}
    else if (target.kind === "path") {paths.add(normalizePath(target.path));}
    else {return undefined;}
  }
  const selection = scenarioSelectionRefs(capture.selection);
  const changed = paths.size === 0 && (selection ? selection.length !== refs.length || selection.some((ref, index) => {
    const actual = refs[index];
    return actual === undefined || refIdentity(ref) !== refIdentity(actual);
  }) : refs.length > 0 || capture.decisions?.some(decision => decision.outcome === "exclude"));
  const outlineFiles = new Set<string>();
  // In mixed Testing selections path targets are whole features.
  for (const ref of refs) {
    if (ref.kind !== "outline") {continue;}
    const file = normalizePath(ref.filePath);
    if (!paths.has(file)) {outlineFiles.add(file);}
  }
  const blocks = separatelyOwnedBlockLines(capture.artifactOwnership ?? [], outlineFiles);
  const splitBlocks = blocks.size ? Object.fromEntries([...blocks].map(([file, lines]) => [file, [...lines]])) : undefined;
  return changed || splitBlocks ? { ...(changed ? { scenarios: refs } : {}), ...(splitBlocks ? { splitBlocks } : {}) } : undefined;
}

export class LegacyArtifactGateway implements ExecutionGateway {
  private captures = new WeakMap<PreparedExecution, ReturnType<typeof executionClientContextForCapture>>();
  private readonly listeners = new Set<(event: ExecutionEvent) => void>();

  constructor(
    private readonly engine: LegacyDirectExecutionGateway,
    private readonly artifacts: RunArtifactStore,
    private readonly logger: Logger,
    private readonly executor: Pick<TestExecutor, "registerArtifactSink">,
    private readonly artifactOwnership?: ArtifactOwnershipResolver
  ) {}

  public get running(): boolean {return this.engine.running;}

  public execute(intent: ClientRunIntent, options?: ExecutionOptions): Promise<RunCompletion>;
  public execute(intent: RunIntent, options?: ExecutionOptions): Promise<RunCompletion>;
  public async execute(intent: RunIntent, options?: ExecutionOptions): Promise<RunCompletion> {
    const startedAt = Date.now();
    const prepared = await this.prepare(intent, startedAt);
    return this.executeCaptured(prepared, options, intent.mode, startedAt);
  }

  public onEvent(listener: (event: ExecutionEvent) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  public diagnose(): Promise<readonly ExecutionDiagnostic[]> {return this.engine.diagnose();}

  public discover(options?: { readonly refresh?: boolean | undefined }): Promise<ExecutionDiscovery> {
    return this.engine.discover(options);
  }

  public async prepare(intent: RunIntent, startedAt = Date.now()): Promise<PreparedExecution> {
    const initiatedBy = executionClientContext(intent)?.initiatedBy ?? "unknown";
    try {
      const captures = this.captures;
      const capture = executionClientContextForCapture(intent, this.artifactOwnership);
      const prepared = await this.engine.prepare(intent);
      captures.set(prepared, capture);
      return prepared;
    } catch (error) {
      this.logLifecycle(
        { operationId: randomUUID(), identity: { engine: "legacy-direct", schemaProfile: "unknown" }, intent },
        intent.mode,
        startedAt,
        "prepare-rejected",
        "missing",
        "failed",
        undefined,
        undefined,
        undefined,
        initiatedBy
      );
      throw error;
    }
  }

  public run(prepared: PreparedExecution, options?: ExecutionOptions): Promise<RunCompletion> {
    return this.executeCaptured(prepared, options, "run", Date.now());
  }

  public debug(prepared: PreparedExecution, options?: ExecutionOptions): Promise<RunCompletion> {
    return this.executeCaptured(prepared, options, "debug", Date.now());
  }

  public cancel(prepared?: PreparedExecution): Promise<void> {return this.engine.cancel(prepared);}

  public async dispose(): Promise<void> {
    this.captures = new WeakMap();
    this.listeners.clear();
    await this.engine.dispose();
  }

  private async executeCaptured(
    prepared: PreparedExecution,
    options: ExecutionOptions,
    mode: "run" | "debug",
    startedAt: number
  ): Promise<RunCompletion> {
    const capture = this.captures.get(prepared);
    this.captures.delete(prepared);
    const forwarded = {
      ...options,
      onEvent: (event: ExecutionEvent) => {
        if (event.kind === "finished") {return;}
        this.emit(event, options?.onEvent);
      },
    };
    if (!capture) {
      try {
        const completion = await this.engine[mode](prepared, forwarded);
        this.logLifecycle(prepared, mode, startedAt, completion.state, "missing", "confirmed", completion);
        this.emit({ kind: "finished", completion }, options?.onEvent);
        return completion;
      } catch (error) {
        if (error instanceof ExecutionFailure) {
          this.logLifecycle(prepared, mode, startedAt, error.completion.state, "missing", "failed", error.completion);
          this.emit({ kind: "finished", completion: error.completion }, options?.onEvent);
        }
        if (!(error instanceof ExecutionFailure)) { this.logLifecycle(prepared, mode, startedAt, "unexpected-rejection", "missing", "failed"); }
        throw error;
      }
    }
    let handle: number;
    const impactSignal = options?.signal ?? new AbortController().signal;
    const suiteBenchmark = capture.suiteBenchmark;
    try {
      if (capture.preflightCurrent && !capture.preflightCurrent()) {
        throw new Error("Traceability changed during preflight. Review the selection and run again.");
      }
      if (capture.impact) {
        const targets = prepared.intent.targets.flatMap(target => (target.kind === "scenario" ? [target.scenario] : []));
        if (targets.length !== prepared.intent.targets.length || !matchesImpactTargets(capture.impact.review, targets)) {
          throw new Error("The approved impact tests changed. Review the selection and run again.");
        }
        if (!matchesImpactResults(capture.impact.review, targets)) {
          throw new Error("The approved tests have no verified source at the reviewed commit. Refresh Testing and review the change again.");
        }
        if (!impactSignal.aborted) {
          await capture.impact.verify(impactSignal).catch(error => {if (!impactSignal.aborted) {throw error;}});
        }
      }
      if (suiteBenchmark) {
        if (mode !== "run" || prepared.intent.targets.length !== 1 || prepared.intent.targets[0]?.kind !== "suite") {
          throw new Error("The benchmark requires the complete suite.");
        }
        if (!impactSignal.aborted) {await suiteBenchmark.verify(impactSignal);}
      }
      const decisions = capture.decisions ?? [];
      const coverage = captureCoverage(prepared.intent, capture);
      handle = coverage ? this.artifacts.beginBatch(capture.selection, decisions, coverage)
        : this.artifacts.beginBatch(capture.selection, decisions);
    }
    catch (error) { this.logLifecycle(prepared, mode, startedAt, "batch-rejected", "captured", "failed", undefined, capture); throw error; }
    let sink: { dispose(): void } | undefined;
    try { sink = this.executor.registerArtifactSink(handle, this.artifacts); }
    catch (error) {
      const artifactId = this.seal(handle, "partial");
      this.logLifecycle(prepared, mode, startedAt, "sink-rejected", "captured", "failed", undefined, capture, artifactId);
      throw error;
    }
    const impact = capture.impact;
    const runtime = impact?.runtime && new RuntimeObservationCapture(impact.runtime, impact.review.root, impact.review.rows);
    try {
      const completion = await this.engine.executeWithArtifactBatch(
        { ...prepared.intent, mode },
        impact ? { ...forwarded, ...(runtime && { runtimeObservations: runtime }),
          verifyCheckout: impact.verify, verifyResults: (results: readonly ExecutionCaseResult[]) => {
          if (!matchesImpactResults(impact.review, results.map(({ scenario, sourceBinding }) => ({ ...scenario, sourceBinding })))) {
            throw new Error("The run evidence did not verify the approved impact tests and commit. Review the selection and run again.");
          }
        } } : suiteBenchmark ? { ...forwarded, suiteBenchmark, verifyCheckout: suiteBenchmark.verify,
          ...(suiteBenchmark.runtime && { runtimeObservations: suiteBenchmark.runtime }) } : forwarded,
        handle,
        capture.artifactOwnership
      );
      if (suiteBenchmark && (completion.state !== "complete" || completion.sourceInvalidated)) {suiteBenchmark.sample = undefined;}
      const sealed = this.withArtifact(completion, handle, impact, runtime);
      this.logLifecycle(prepared, mode, startedAt, sealed.state, "captured", "confirmed", sealed, capture);
      this.emit({ kind: "finished", completion: sealed }, options?.onEvent);
      return sealed;
    } catch (error) {
      if (suiteBenchmark) {suiteBenchmark.sample = undefined;}
      if (error instanceof ExecutionFailure) {
        const sealed = this.withArtifact(error.completion, handle, impact, runtime);
        this.logLifecycle(prepared, mode, startedAt, sealed.state, "captured", "failed", sealed, capture);
        this.emit({ kind: "finished", completion: sealed }, options?.onEvent);
        throw new ExecutionFailure(sealed);
      }
      const artifactId = this.seal(handle, "partial");
      this.logLifecycle(prepared, mode, startedAt, "unexpected-rejection", "captured", "failed", undefined, capture, artifactId);
      throw error;
    } finally {
      try { sink.dispose(); } catch { /* a sink cannot affect execution */ }
    }
  }

  private logLifecycle(
    prepared: PreparedExecution,
    mode: "run" | "debug",
    startedAt: number,
    state: string,
    captureState: "captured" | "missing",
    outcomeCertainty: "confirmed" | "failed",
    completion?: RunCompletion,
    capture?: ReturnType<typeof executionClientContextForCapture>,
    artifactId?: string,
    initiatedBy?: string
  ): void {
    try {
      this.logger.info("Legacy execution lifecycle", {
        operationId: prepared.operationId,
        mode,
        engine: "legacy-direct",
        schemaProfile: prepared.identity.schemaProfile ?? "unknown",
        initiatedBy: capture?.initiatedBy ?? initiatedBy ?? "unknown",
        durationMs: Date.now() - startedAt,
        state,
        outcomeCertainty,
        cancelled: completion?.state === "cancelled",
        captureState,
        ...(artifactId ?? completion?.artifactId ? { artifactId: artifactId ?? completion?.artifactId } : {}),
      });
    } catch { /* lifecycle diagnostics cannot affect execution */ }
  }

  private emit(
    event: ExecutionEvent,
    operationListener?: ((event: ExecutionEvent) => void) | undefined
  ): void {
    for (const listener of [operationListener, ...this.listeners]) {
      try {listener?.(event);} catch { /* a consumer cannot affect execution */ }
    }
  }

  private withArtifact(completion: RunCompletion, handle: number, capture: ImpactExecutionCapture | undefined,
    runtime: RuntimeObservationCapture | undefined): RunCompletion {
    const impact = completion.state !== "cancelled" && !completion.sourceInvalidated ? capture?.review : undefined;
    const sources = new Map<string, ExecutionSourceEvidence>();
    for (const { scenario, caseIdentity, sourceBinding, sourceVersion } of completion.results) {
      if (!sourceVersion) {continue;}
      sources.set(reportIdentity(scenario), {
        sourceVersion,
        ...(caseIdentity ? { caseIdentity } : {}),
        ...(sourceBinding ? { sourceBinding } : {}),
      });
    }
    const observations = impact && runtime?.snapshot(completion.state === "complete");
    const artifactId = this.seal(handle, completion.state, sources, completion.sourceInvalidated, impact, observations);
    return Object.freeze({ ...completion, ...(artifactId ? { artifactId } : {}) });
  }

  private seal(handle: number, state: RunArtifactState, sources?: ReadonlyMap<string, ExecutionSourceEvidence>, discardResults?: true,
    impact?: RunArtifact["impact"], runtime?: RuntimeObservations): string | undefined {
    try {
      const sourceFor = sources?.size ? (ref: ScenarioRef) => sources.get(reportIdentity(ref)) : undefined;
      const artifact = discardResults
        ? this.artifacts.sealBatch(handle, state, undefined, true)
        : impact ? this.artifacts.sealBatch(handle, state, sourceFor, false, impact, runtime)
        : sourceFor
          ? this.artifacts.sealBatch(handle, state, sourceFor)
        : this.artifacts.sealBatch(handle, state);
      if (artifact === undefined) {return undefined;}
      if (artifact.state !== state) {
        this.logger.warn("The sealed run artifact disagrees with the run outcome", {
          run: state,
          artifact: artifact.state,
        });
      }
      return artifact.id;
    } catch (error) {
      this.logger.warn(`Failed to seal the run artifact: ${errorMessage(error)}`);
      return undefined;
    }
  }
}
