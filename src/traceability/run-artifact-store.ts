import { EventEmitter, type Event, type Memento } from "vscode";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ScenarioResult,
  isAbsolutePathKey,
  normalizePathKey,
  relocateScenarioResult,
} from "../utils/playwright-json-parser";
import { readFileVersion } from "./file-version";
import { Logger } from "../utils/logger";
import { EXECUTION_LIMITS } from "../core/execution-limits";
import { impactArtifactVersions, impactReviewForArtifact } from "../impact-analysis/run-review";
import type { RuntimeObservations } from "../webview/impact-protocol";
import { TEST_OUTCOME_SEVERITY, worstTestOutcome } from "../core/test-result-status";
import { sameCheckout, sourceLocation, validSourceEvidence, type ExecutionSourceEvidence } from "../core/execution-source";
import { refIdentity, reportIdentity, scenarioRefFromResult, type ScenarioRef } from "./scenario-ref";
import { isPossibleStoredRecord, openStoredHistory, storedRunIdentity } from "./stored-history";
import {
  BatchSelection,
  PreflightDecision,
  RunArtifact,
  RunArtifactIteration,
  RunArtifactOutcome,
  RunArtifactResult,
  RunArtifactState,
  RunStep,
  RunArtifactStore as RunArtifactStoreContract,
  ShardInfo,
} from "./contracts";

// Resolves a ran scenario to the remote test key it maps to, from the same traceability snapshot
// preflight classifies against. Absent (or returning undefined) leaves a result unmapped.
export type ArtifactKeyResolver = (
  scenario: ScenarioRef,
  invocation?: ScenarioRef
) => { scenario: ScenarioRef; testKey: string } | undefined;

// Produces a resolver frozen over the snapshot as it stands NOW. `beginBatch` calls this once, so a
// sync landing mid-batch cannot split an artifact's test keys across shards.
export type ArtifactKeyResolverFactory = () => ArtifactKeyResolver;
type ArtifactSourceResolver = (report: ScenarioRef) => ExecutionSourceEvidence | undefined;

// The mapped unit that owns one traceability-command invocation. Outline-shaped runs can execute
// more rows than that unit owns, so `resultLines` narrows only the artifact capture, not the run UI.
export interface ArtifactCaptureTarget {
  readonly scenario: ScenarioRef;
  readonly resultLines?: readonly number[] | undefined;
}

export function scopeArtifactDetails(
  details: readonly ScenarioResult[],
  target: ArtifactCaptureTarget | readonly ArtifactCaptureTarget[] | undefined,
  workingDir?: string
): ScenarioResult[] {
  const cwd = workingDir ? normalizePathKey(workingDir) : undefined;
  const normalized = details.map((detail) => {
    const featurePath = normalizePathKey(detail.featurePath);
    const absolute = cwd !== undefined && !isAbsolutePathKey(featurePath)
      ? path.posix.join(cwd, featurePath)
      : featurePath;
    return relocateScenarioResult(detail, absolute);
  });
  if (target === undefined) {return normalized;}
  const targets: readonly ArtifactCaptureTarget[] = Array.isArray(target)
    ? target
    : [target];
  if (targets.length === 1 && targets[0]?.resultLines === undefined) {return normalized;}
  return normalized.filter((detail) => targets.some((candidate) => {
    const lines = candidate.resultLines;
    if (lines === undefined || detail.lineNumber === undefined || !lines.includes(detail.lineNumber)) {
      return false;
    }
    const normalizedTarget = normalizePathKey(candidate.scenario.filePath);
    const file = cwd !== undefined && !isAbsolutePathKey(normalizedTarget)
      ? path.posix.join(cwd, normalizedTarget)
      : normalizedTarget;
    return detail.featurePath === file;
  }));
}

// What one TestExecutor invocation hands the open builder at a capture seam. `details` are the same
// parsed scenarios that feed RunResultStore.ingest; the report they came from is already unlinked.
export interface ShardCapture {
  readonly workingDir: string;
  readonly command: string;
  readonly success: boolean;
  readonly exitCode: number;
  readonly details: readonly ScenarioResult[];
  readonly workspaceRoot?: string | undefined;
  readonly fileVersions?: ReadonlyMap<string, string> | undefined;
  readonly invocation?: ScenarioRef | undefined;
}

export interface RunCaptureObserver {
  begin(handle: number): void;
  addShard(handle: number, capture: ShardCapture): Promise<void>;
  seal(handle: number, artifact: RunArtifact, discardResults?: true): Promise<void>;
}

export function observeRunCaptures(logger: Logger, observers: Readonly<Record<string, RunCaptureObserver>>): RunCaptureObserver {
  const each = <T>(phase: string, notify: (observer: RunCaptureObserver, name: string) => T): T[] => {
    const results: T[] = [];
    for (const [name, observer] of Object.entries(observers)) {
      try {results.push(notify(observer, name));}
      catch (error) {logger.warn(`Could not ${phase} run capture for ${name}: ${String(error)}`);}
    }
    return results;
  };
  const notifyAsync = async (phase: string, notify: (observer: RunCaptureObserver) => Promise<void>): Promise<void> => {
    await Promise.all(each(phase, (observer, name) => notify(observer).catch((error: unknown) => {
      logger.warn(`Could not ${phase} run capture for ${name}: ${String(error)}`);
    })));
  };
  return {
    begin: (handle) => {each("begin", (observer) => observer.begin(handle));},
    addShard: (handle, capture) => notifyAsync("record", (observer) => observer.addShard(handle, capture)),
    seal: (...args) => notifyAsync("seal", (observer) => observer.seal(...args)),
  };
}

export function runCaptureTitle(artifact: RunArtifact): string {
  const selection = artifact.selection;
  switch (selection.kind) {
    case "scenario": return selection.scenario.name;
    case "feature": return path.basename(selection.filePath);
    case "folder": return path.basename(selection.folderPath);
    case "tag-expression": return selection.expression;
    case "multi-select": return "Selected tests";
    case "all-mapped": return "Mapped tests";
    case "suite": return "Test suite";
    case "repository-folder": return selection.folderPath;
    case "test-set": return selection.testSetKey;
    case "test-plan-derived": return selection.planKey;
  }
}

function detailOutcome(detail: ScenarioResult): RunArtifactOutcome {
  return detail.outcome ?? detail.status;
}

// Playwright writes absolute evidence paths; the contract is workspace-relative, forward-slashed
// refs only (the regex-path gotcha demands forward slashes on every emitted path). An attachment
// outside the workspace, or one we can't relativize, is dropped rather than leak an absolute
// directory tree into the (future) publish payload.
function evidenceRef(absPath: string, workspaceRoot: string | undefined): string | undefined {
  if (workspaceRoot === undefined) {return undefined;}
  const rel = path.posix.relative(normalizePathKey(workspaceRoot), normalizePathKey(absPath));
  return rel !== "" && !rel.startsWith("..") ? rel : undefined;
}

// Capture only metadata here. The report paths can be reused by the next run.
export async function captureFileVersions(
  details: readonly ScenarioResult[], root: string | undefined, signal?: AbortSignal
): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  // A path can play both roles. Capture its source version first; evidence reads still use lstat.
  for (const { featurePath } of details) {
    if (signal?.aborted) {return versions;}
    const key = normalizePathKey(featurePath);
    if (versions.has(key) || evidenceRef(key, root) === undefined) {continue;}
    versions.set(key, await readFileVersion(featurePath, "source") ?? "missing");
  }
  for (const detail of details) {
    for (const file of detail.attachmentPaths ?? []) {
      if (signal?.aborted) {return versions;}
      const key = normalizePathKey(file);
      if (versions.has(key) || evidenceRef(key, root) === undefined) {continue;}
      versions.set(key, await readFileVersion(file) ?? "missing");
    }
  }
  return versions;
}

type OutcomeSummary = {
  steps?: RunStep[];
  outcome: RunArtifactOutcome;
  durationMs: number;
  attempts: number;
};

function addOutcome(summary: OutcomeSummary, detail: ScenarioResult): void {
  const outcome = worstTestOutcome(summary.outcome, detailOutcome(detail));
  if (outcome === detailOutcome(detail) && detail.steps?.length) {
    summary.steps = detail.steps.map(({ status, durationMs }) => ({ status, durationMs }));
  } else if (outcome !== summary.outcome) {
    delete summary.steps;
  }
  summary.outcome = outcome;
  summary.durationMs = Math.max(summary.durationMs, detail.durationMs ?? 0);
  summary.attempts = Math.max(summary.attempts, detail.attempts ?? 1);
}

interface ResultGroup extends OutcomeSummary {
  readonly scenario: ScenarioRef;
  readonly testKey: string | undefined;
  readonly evidence: Set<string>;
  readonly versions: Map<string, string>;
  readonly sourceVersion: string | undefined;
  readonly root: string | undefined;
  readonly report: ScenarioRef;
  multipleSources: boolean;
  readonly iterations: Map<string, OutcomeSummary & { report: ScenarioRef; refs: Set<string> }> | undefined;
  flaky: boolean;
}

// Group report rows by their mapped owner before folding attempts and evidence. Keeping the groups
// open across invocations lets an Examples block collected one row at a time publish as one test.
class ArtifactResults {
  private readonly groups = new Map<string, ResultGroup>();

  public add(
    details: readonly ScenarioResult[],
    workspaceRoot: string | undefined,
    resolveKey?: ArtifactKeyResolver,
    invocation?: ScenarioRef,
    versions?: ReadonlyMap<string, string>
  ): void {
    for (const detail of details) {
      const report = scenarioRefFromResult(detail);
      const mapped = resolveKey?.(report, invocation);
      const scenario = mapped?.scenario ?? invocation ?? { ...report, name: report.outlineName ?? report.name };
      const id = `${refIdentity(scenario)}\u0000${mapped?.testKey ?? ""}`;
      let group = this.groups.get(id);
      if (group === undefined) {
        group = {
          scenario,
          testKey: mapped?.testKey,
          outcome: "passed",
          durationMs: 0,
          attempts: 1,
          flaky: false,
          evidence: new Set(),
          versions: new Map(),
          root: workspaceRoot,
          report,
          multipleSources: false,
          sourceVersion: versions?.get(normalizePathKey(scenario.filePath)),
          iterations: scenario.kind === "scenario" ? undefined : new Map(),
        };
        this.groups.set(id, group);
      }
      group.multipleSources ||= reportIdentity(group.report) !== reportIdentity(report);
      addOutcome(group, detail);
      group.flaky ||= detail.flaky ?? false;
      const refs: string[] = [];
      for (const file of detail.attachmentPaths ?? []) {
        const ref = evidenceRef(file, workspaceRoot);
        if (ref === undefined || group.root !== workspaceRoot) {continue;}
        refs.push(ref);
        group.evidence.add(ref);
        const version = versions?.get(normalizePathKey(file));
        if (version && !group.versions.has(ref)) {group.versions.set(ref, version);}
      }

      if (group.iterations !== undefined) {
        // Source lines distinguish rows even when a substituted outline title is identical.
        const row = report.line > 0 ? reportIdentity(report) : report.name;
        let iteration = group.iterations.get(row);
        if (iteration === undefined) {
          iteration = { report, refs: new Set(), outcome: "passed", durationMs: 0, attempts: 1 };
          group.iterations.set(row, iteration);
        }
        addOutcome(iteration, detail);
        for (const ref of refs) {iteration.refs.add(ref);}
      }
    }
  }

  public build(sourceFor?: ArtifactSourceResolver): RunArtifactResult[] {
    return [...this.groups.values()].map((group) => {
      const iterations: RunArtifactIteration[] | undefined = group.iterations && [...group.iterations.values()].map(({ report, refs, ...row }) => ({
        ...row,
        ...sourceFor?.(report),
        name: report.name,
        ...(report.line > 0 ? { sourceLine: report.line } : {}),
        ...(refs.size ? { evidenceRefs: [...refs] } : {}),
      }));
      const { filePath, line, name, kind, outlineName, examplesBlockName } = group.scenario;
      const scenario = {
        filePath, line, name, kind,
        ...(outlineName !== undefined ? { outlineName } : {}),
        ...(examplesBlockName !== undefined ? { examplesBlockName } : {}),
      };
      const exact = !group.multipleSources && line > 0 &&
        sourceLocation(filePath, line) === sourceLocation(group.report.filePath, group.report.line);
      const first = iterations?.[0];
      const binding = first?.sourceBinding;
      const sharedBinding = binding && iterations?.every((row) => row.sourceBinding &&
        row.sourceVersion === first?.sourceVersion && row.sourceBinding.sourceState === binding.sourceState && sameCheckout(row.sourceBinding, binding))
        ? { sourceBinding: binding } : undefined;
      return {
        scenario,
        ...(group.steps && !iterations ? { steps: group.steps } : {}),
        ...(group.sourceVersion ? { sourceVersion: group.sourceVersion } : {}),
        ...(exact ? sourceFor?.(group.report) : sharedBinding),
        ...(group.evidence.size && group.root ? { evidenceRoot: group.root } : {}),
        ...(group.versions.size ? { evidenceVersions: Object.fromEntries(group.versions) } : {}),
        ...(group.testKey !== undefined ? { testKey: group.testKey } : {}),
        outcome: group.outcome,
        attempts: group.attempts,
        flaky: group.flaky,
        durationMs: iterations ? iterations.reduce((sum, row) => sum + row.durationMs, 0) : group.durationMs,
        ...(iterations ? { iterations } : {}),
        evidenceRefs: [...group.evidence],
      };
    });
  }
}

export function buildArtifactResults(
  details: readonly ScenarioResult[],
  workspaceRoot: string | undefined,
  resolveKey?: ArtifactKeyResolver
): RunArtifactResult[] {
  const results = new ArtifactResults();
  results.add(details, workspaceRoot, resolveKey);
  return results.build();
}

// Accumulates one batch: shards contribute at the capture seams, `seal` produces the immutable
// artifact. A shard that failed without producing any results marks the batch partial; an explicit
// cancel wins over that.
export class ArtifactBuilder {
  private readonly startedAt = Date.now();
  private readonly shards: ShardInfo[] = [];
  private readonly results = new ArtifactResults();
  private invocationFailed = false;

  constructor(
    private readonly selection: BatchSelection,
    private readonly resolveKey?: ArtifactKeyResolver,
    private readonly decisions: readonly PreflightDecision[] = [],
    private readonly coverage?: RunArtifact["coverage"],
  ) {}

  public addShard(capture: ShardCapture): void {
    this.shards.push({
      workingDir: normalizePathKey(capture.workingDir),
      command: capture.command,
      exitCode: capture.exitCode,
      success: capture.success,
    });
    const details = scopeArtifactDetails(capture.details, undefined, capture.workingDir);
    const invocation = capture.invocation
      ? { ...capture.invocation, filePath: normalizePathKey(capture.invocation.filePath) }
      : undefined;
    this.results.add(details, capture.workspaceRoot, this.resolveKey, invocation, capture.fileVersions);
    if (details.length === 0 && (!capture.success || capture.invocation !== undefined)) {
      this.invocationFailed = true;
    }
  }

  public seal(requestedState: RunArtifactState, sourceFor?: ArtifactSourceResolver, discardResults = false): RunArtifact {
    let state: RunArtifactState = requestedState;
    if (requestedState === "complete" && this.invocationFailed) {state = "partial";}
    return {
      id: randomUUID(),
      startedAt: this.startedAt,
      createdAt: Date.now(),
      results: discardResults ? [] : this.results.build(sourceFor),
      shards: this.shards,
      selection: this.selection,
      preflight: [...this.decisions],
      ...(this.coverage ? { coverage: this.coverage } : {}),
      state,
    };
  }
}

const KNOWN_STATES: readonly RunArtifactState[] = ["complete", "partial", "cancelled"];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function optionalText(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function validScenario(value: unknown): boolean {
  return record(value) && typeof value["filePath"] === "string" && typeof value["name"] === "string" &&
    Number.isSafeInteger(value["line"]) && typeof value["kind"] === "string" && ["scenario", "outline", "examplesBlock"].includes(value["kind"]) &&
    optionalText(value["outlineName"]) && optionalText(value["examplesBlockName"]);
}

function validSelection(value: unknown): boolean {
  if (!record(value) || !optionalText(value["tagExpression"])) {return false;}
  const scenarios = value["scenarios"];
  switch (value["kind"]) {
    case "all-mapped": return optionalText(value["project"]);
    case "suite": return true;
    case "scenario": return validScenario(value["scenario"]);
    case "feature": return typeof value["filePath"] === "string";
    case "folder": return typeof value["folderPath"] === "string";
    case "tag-expression": return typeof value["expression"] === "string";
    case "test-plan-derived": return typeof value["planKey"] === "string";
    case "repository-folder":
    case "test-set":
    case "multi-select":
      return Array.isArray(scenarios) && scenarios.every(validScenario) &&
        (value["kind"] !== "test-set" || typeof value["testSetKey"] === "string") &&
        (value["kind"] !== "repository-folder" || (typeof value["projectKey"] === "string" && typeof value["folderPath"] === "string"));
    default: return false;
  }
}

function validOutcome(value: Record<string, unknown>): boolean {
  const steps = value["steps"];
  return typeof value["outcome"] === "string" && Object.hasOwn(TEST_OUTCOME_SEVERITY, value["outcome"]) &&
    Number.isFinite(value["durationMs"]) && Number.isSafeInteger(value["attempts"]) &&
    (steps === undefined || (Array.isArray(steps) && steps.every((step: unknown) => record(step) &&
      (step["status"] === "passed" || step["status"] === "failed") &&
      (step["durationMs"] === undefined || Number.isFinite(step["durationMs"])))));
}

function validResult(value: unknown): boolean {
  if (!record(value) || !validScenario(value["scenario"]) || !validOutcome(value)) {return false;}
  const versions = value["evidenceVersions"];
  const rows = value["iterations"];
  return optionalText(value["testKey"]) && typeof value["flaky"] === "boolean" && strings(value["evidenceRefs"]) &&
    validSourceEvidence(value) && optionalText(value["evidenceRoot"]) &&
    (versions === undefined || (record(versions) && strings(Object.values(versions)))) &&
    (rows === undefined || (Array.isArray(rows) && rows.every((row: unknown) => record(row) &&
      (row["sourceLine"] === undefined || (Number.isSafeInteger(row["sourceLine"]) && Number(row["sourceLine"]) > 0)) &&
      typeof row["name"] === "string" && validOutcome(row) && validSourceEvidence(row) && (row["evidenceRefs"] === undefined || strings(row["evidenceRefs"])))));
}

function validCoverage(value: unknown): boolean {
  if (!record(value)) {return value === undefined;}
  const scenarios = value["scenarios"];
  const splitBlocks = value["splitBlocks"];
  return (scenarios === undefined || (Array.isArray(scenarios) && scenarios.every(validScenario))) &&
    (splitBlocks === undefined || (record(splitBlocks) && Object.values(splitBlocks).every(lines => Array.isArray(lines) &&
      lines.every(line => Number.isSafeInteger(line) && line > 0))));
}

// A malformed persisted run must not prevent opening the other runs.
function isValidArtifact(value: unknown): value is RunArtifact {
  if (!record(value) || !validSelection(value["selection"])) {return false;}
  const { id, createdAt, results, shards, preflight, state } = value;
  return typeof id === "string" && validCoverage(value["coverage"]) &&
    (value["startedAt"] === undefined || Number.isSafeInteger(value["startedAt"])) &&
    Number.isFinite(createdAt) && KNOWN_STATES.includes(state as RunArtifactState) &&
    Array.isArray(results) && results.every(validResult) &&
    Array.isArray(shards) && shards.every((shard: unknown) => record(shard) && typeof shard["workingDir"] === "string"
      && typeof shard["command"] === "string" && Number.isInteger(shard["exitCode"]) && typeof shard["success"] === "boolean") &&
    Array.isArray(preflight) && preflight.every((decision: unknown) => record(decision) &&
      validScenario(decision["scenario"]) && optionalText(decision["testKey"]) && typeof decision["state"] === "string" &&
      (decision["outcome"] === "exclude" || decision["outcome"] === "local-only"));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) {deepFreeze(nested);}
  }
  return value;
}

function hydrateArtifact(value: RunArtifact): RunArtifact {
  const { impact: stored, ...artifact } = value;
  const impact = impactReviewForArtifact(artifact, stored);
  return {
    ...artifact,
    ...(impact ? { impact } : {}),
    // Old runs retain their status and key for append. They cannot certify today's Gherkin or files.
    results: value.results.map((result) => (result.sourceVersion ? result : {
      ...result, sourceVersion: "unverified",
      evidenceVersions: Object.fromEntries(result.evidenceRefs.map((ref) => [ref, "unverified"])),
    })),
  };
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function persistedArtifactId(value: unknown): string | undefined {
  return record(value) && typeof value["id"] === "string" ? value["id"] : undefined;
}

// The last few sealed run artifacts, newest first, mirrored into workspaceState so they survive a
// reload. A publish buffer, not a history feature: older artifacts drop silently past the cap.
export class RunArtifactStore implements RunArtifactStoreContract {
  private static readonly STORAGE_KEY = "specwright.runArtifacts";
  private static readonly COVERAGE_GAP_KEY = `${RunArtifactStore.STORAGE_KEY}.coverageGapAfter`;
  private static readonly MAX = 10;

  private readonly history: ReturnType<typeof openStoredHistory<RunArtifact>>["history"];
  private readonly preservedBytes: number;
  private readonly writable: boolean;
  private readonly gapWritable: boolean;
  private readonly artifacts: RunArtifact[];
  private readonly firstRunBeforeUnreadable: string | undefined;
  private gapAfter: string | null | undefined;
  private persistedGap: string | undefined;
  private opaqueGapAfter: string | undefined;
  private openBuilder: ArtifactBuilder | undefined;
  private openHandle: number | undefined;
  private nextHandle = 1;
  private keyResolverFactory: ArtifactKeyResolverFactory | undefined;
  private readonly changeEmitter = new EventEmitter<void>();

  // The buffer changed. A Publish dialog left open across a run re-derives its dropdown from this rather
  // than showing the list the store held when it opened.
  public readonly onDidChange: Event<void> = this.changeEmitter.event;

  constructor(
    private readonly memento: Memento,
    private readonly logger: Logger,
    private readonly captureObserver?: RunCaptureObserver
  ) {
    const stored = memento.get<unknown>(RunArtifactStore.STORAGE_KEY);
    const { slots, history } = openStoredHistory(stored,
      (candidate) => (isValidArtifact(candidate) ? candidate : undefined), (artifact) => artifact.id);
    const unreadableIndex = slots.findIndex(({ known, raw }) => known === undefined && isPossibleStoredRecord(raw));
    this.history = history;
    const { unfamiliar } = history;
    const preservedBytes = unfamiliar.length === 0 ? 2 : serializedBytes(unfamiliar) + 1;
    this.writable = this.history.writable && preservedBytes <= EXECUTION_LIMITS.artifactBytesPerWorkspace;
    this.preservedBytes = this.writable ? preservedBytes : 2;
    this.firstRunBeforeUnreadable = this.writable && unreadableIndex < 0 ? undefined :
      slots.slice(this.writable ? unreadableIndex + 1 : 0).find(({ known }) => known !== undefined)?.known?.id;
    if (!this.writable) {this.logger.warn("Saved run history could not be safely updated. New runs are available for this session.");}

    const gap = memento.get<unknown>(RunArtifactStore.COVERAGE_GAP_KEY);
    this.gapWritable = this.writable && (gap === undefined || gap === null || typeof gap === "string");
    const gapIndex = typeof gap === "string" ? slots.findIndex(({ raw }) => {
      const id = persistedArtifactId(raw);
      return id !== undefined && storedRunIdentity(id) === storedRunIdentity(gap);
    }) : -1;
    const opaqueAnchor = gapIndex >= 0 && slots[gapIndex]?.known === undefined;
    if (typeof gap === "string") {
      const firstOpaque = slots.slice(Math.max(0, gapIndex))
        .find(({ known, raw }) => known === undefined && persistedArtifactId(raw) !== undefined)?.raw;
      this.opaqueGapAfter = persistedArtifactId(firstOpaque);
    }
    const newerRuns = gapIndex < 0 ? 0 : slots.slice(0, gapIndex).filter(({ known }) => known !== undefined).length;
    const known = slots.flatMap(({ known }) => (known === undefined ? [] : [known]));
    this.artifacts = known.slice(0, RunArtifactStore.MAX).map(hydrateArtifact);
    this.prune();
    this.artifacts.forEach(deepFreeze);
    if (this.artifacts.length !== known.length) {this.saveHistory();}
    // An unfamiliar anchor still separates newer evidence from older history. For a marker with no
    // readable position, start the boundary at the newest retained run.
    this.gapAfter = gap === undefined || gap === null ? undefined : this.artifacts[newerRuns]?.id;
    this.persistedGap = typeof gap === "string" ? gap : undefined;
    const retainedGap = opaqueAnchor ? this.persistedGap : this.gapAfter ?? this.opaqueGapAfter;
    const sameGap = typeof gap === "string" && retainedGap !== undefined &&
      storedRunIdentity(gap) === storedRunIdentity(retainedGap);
    if (!sameGap && gap !== retainedGap) {this.saveGap(retainedGap);}
  }

  // Installed once at wiring time (the traceability model outlives batches and provider swaps). The
  // factory is invoked at `beginBatch` to freeze one resolver per artifact, so a sync landing between
  // shards can't split a batch's testKeys.
  public setKeyResolver(factory: ArtifactKeyResolverFactory): void {
    this.keyResolverFactory = factory;
  }

  // The handle keys every shard/seal to its batch so a command-driven run firing at the shared
  // executor seam mid-batch can't inject a foreign shard into the open Test Explorer artifact.
  public beginBatch(selection: BatchSelection, decisions: readonly PreflightDecision[] = [], coverage?: RunArtifact["coverage"]): number {
    this.openBuilder = new ArtifactBuilder(selection, this.keyResolverFactory?.(), decisions, coverage);
    this.openHandle = this.nextHandle;
    this.nextHandle += 1;
    this.captureObserver?.begin(this.openHandle);
    return this.openHandle;
  }

  public contributeShard(handle: number, capture: ShardCapture, skipObservers?: true): void | Promise<void> {
    if (handle !== this.openHandle) {return;}
    this.openBuilder?.addShard(capture);
    if (skipObservers) {return;}
    return this.captureObserver?.addShard(handle, capture).catch(() => {
      this.logger.warn("Could not capture run details.");
    });
  }

  public sealBatch(handle: number, state: RunArtifactState, sourceFor?: ArtifactSourceResolver, discardResults = false,
    impact?: RunArtifact["impact"], runtime?: RuntimeObservations): RunArtifact | undefined {
    const builder = this.openBuilder;
    if (handle !== this.openHandle || builder === undefined) {return undefined;}
    this.openBuilder = undefined;
    this.openHandle = undefined;
    const base = builder.seal(state, sourceFor, discardResults);
    const review = impactReviewForArtifact(base, impact, runtime);
    const sealed = review ? { ...base, impact: review } : base;
    const capture = discardResults
      ? this.captureObserver?.seal(handle, sealed, true)
      : this.captureObserver?.seal(handle, sealed);
    capture?.catch(() => {
      this.logger.warn("Could not seal run details.");
    });
    this.append(sealed);
    return this.artifacts.find((artifact) => artifact.id === sealed.id);
  }

  public append(artifact: RunArtifact): void {
    for (const retained of impactArtifactVersions(artifact)) {
      const bytes = serializedBytes(this.history.serialize(retained));
      if (bytes + this.preservedBytes > EXECUTION_LIMITS.artifactBytesPerWorkspace) {continue;}
      if (artifact.impact && !retained.impact) {
        this.logger.warn("Run was retained without its impact approval because of the workspace storage budget", { artifactId: artifact.id });
      }
      this.artifacts.unshift(deepFreeze(structuredClone(retained)));
      this.prune(bytes);
      this.persist();
      return;
    }
    this.logger.warn("Run artifact exceeds the workspace storage budget and was not retained", {
      artifactId: artifact.id,
      maxBytes: EXECUTION_LIMITS.artifactBytesPerWorkspace,
    });
    const after = this.latest()?.id;
    this.gapAfter = after ?? null;
    let retainedGap = after;
    if (this.history.unfamiliar.length > 0) {
      const records = this.history.merge(this.artifacts);
      const unfamiliarAnchor = records.find((raw) => {
        const id = persistedArtifactId(raw);
        return id !== undefined && !this.artifacts.some(artifact => storedRunIdentity(artifact.id) === storedRunIdentity(id));
      });
      this.opaqueGapAfter = persistedArtifactId(unfamiliarAnchor);
      retainedGap = persistedArtifactId(records.find(raw => persistedArtifactId(raw) !== undefined));
    }
    if (retainedGap !== undefined) {this.saveGap(retainedGap);}
    this.changeEmitter.fire();
  }

  public latest(): RunArtifact | undefined {
    return this.artifacts[0];
  }

  // Empties the buffer and returns how many artifacts went. An open builder is left alone: a batch
  // running through a clear seals and appends afterwards, which is the record the user just asked for.
  public clear(): number {
    const removed = this.artifacts.length;
    this.artifacts.length = 0;
    this.persist();
    return removed;
  }

  public list(): RunArtifact[] {
    return [...this.artifacts];
  }

  // Use the newest boundary from omitted and unreadable runs. The unreadable run itself remains in
  // storage, so only omissions need a separate marker.
  public coverageGapAfter(): string | null | undefined {
    if (this.gapAfter === null) {return null;}
    return this.artifacts.find(({ id }) => id === this.gapAfter || id === this.firstRunBeforeUnreadable)?.id;
  }

  // Preserve the boundary as newer artifacts arrive, until the old history drops out of the buffer.
  private persist(): void {
    this.saveHistory();
    const gap = this.gapAfter;
    if (gap !== undefined && (gap === null ? !this.artifacts.length || this.latest()?.state === "complete" :
      !this.artifacts.some(artifact => artifact.id === gap))) {
      this.gapAfter = undefined;
      if (gap !== null && this.persistedGap !== this.opaqueGapAfter) {this.saveGap(this.opaqueGapAfter);}
    }
    this.changeEmitter.fire();
  }

  private prune(newestBytes?: number): void {
    let bytes = this.preservedBytes;
    let kept = 0;
    for (const artifact of this.artifacts) {
      if (kept === RunArtifactStore.MAX) {break;}
      bytes += kept === 0 ? newestBytes ?? serializedBytes(this.history.serialize(artifact))
        : 1 + serializedBytes(this.history.serialize(artifact));
      if (bytes > EXECUTION_LIMITS.artifactBytesPerWorkspace) {break;}
      kept++;
    }
    this.artifacts.length = kept;
  }

  private saveHistory(): void {
    if (this.writable) {this.save(RunArtifactStore.STORAGE_KEY, this.history.merge(this.artifacts));}
  }

  private saveGap(gap: string | undefined): void {
    if (!this.gapWritable) {return;}
    this.persistedGap = gap;
    this.save(RunArtifactStore.COVERAGE_GAP_KEY, gap, () => this.persistedGap === gap);
  }

  private save(key: string, value: unknown, retry?: () => boolean): void {
    Promise.resolve(this.memento.update(key, value)).catch(
      (error: unknown) => {
        this.logger.warn("Failed to persist run artifacts", { error: String(error) });
        if (retry?.()) {this.save(key, value);}
      }
    );
  }
}
