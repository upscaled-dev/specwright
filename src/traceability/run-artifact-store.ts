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
import { refIdentity, scenarioRefFromResult, type ScenarioRef } from "./scenario-ref";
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
  seal(handle: number, artifact: RunArtifact): Promise<void>;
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
    seal: (handle, artifact) => notifyAsync("seal", (observer) => observer.seal(handle, artifact)),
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

const OUTCOME_SEVERITY: Record<RunArtifactOutcome, number> = {
  passed: 0,
  skipped: 1,
  "timed-out": 2,
  interrupted: 3,
  failed: 4,
};

function detailOutcome(detail: ScenarioResult): RunArtifactOutcome {
  return detail.outcome ?? detail.status;
}

function worst(a: RunArtifactOutcome, b: RunArtifactOutcome): RunArtifactOutcome {
  return OUTCOME_SEVERITY[b] > OUTCOME_SEVERITY[a] ? b : a;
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
  details: readonly ScenarioResult[], root: string | undefined
): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  for (const detail of details) {
    for (const file of [detail.featurePath, ...detail.attachmentPaths ?? []]) {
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
  const outcome = worst(summary.outcome, detailOutcome(detail));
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
  readonly iterations: Map<number | string, OutcomeSummary & { name: string; refs: Set<string> }> | undefined;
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
          sourceVersion: versions?.get(normalizePathKey(scenario.filePath)),
          iterations: scenario.kind === "scenario" ? undefined : new Map(),
        };
        this.groups.set(id, group);
      }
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
        const row = report.line > 0 ? report.line : report.name;
        let iteration = group.iterations.get(row);
        if (iteration === undefined) {
          iteration = { name: report.name, refs: new Set(), outcome: "passed", durationMs: 0, attempts: 1 };
          group.iterations.set(row, iteration);
        }
        addOutcome(iteration, detail);
        for (const ref of refs) {iteration.refs.add(ref);}
      }
    }
  }

  public build(): RunArtifactResult[] {
    return [...this.groups.values()].map((group) => {
      const iterations: RunArtifactIteration[] | undefined = group.iterations && [...group.iterations.values()].map(({ refs, ...row }) =>
        (refs.size ? { ...row, evidenceRefs: [...refs] } : row)
      );
      return {
        scenario: group.scenario,
        ...(group.steps && !iterations ? { steps: group.steps } : {}),
        ...(group.sourceVersion ? { sourceVersion: group.sourceVersion } : {}),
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
  private readonly shards: ShardInfo[] = [];
  private readonly results = new ArtifactResults();
  private invocationFailed = false;

  constructor(
    private readonly selection: BatchSelection,
    private readonly resolveKey?: ArtifactKeyResolver,
    private readonly decisions: readonly PreflightDecision[] = []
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

  public seal(requestedState: RunArtifactState): RunArtifact {
    let state: RunArtifactState = requestedState;
    if (requestedState === "complete" && this.invocationFailed) {state = "partial";}
    return {
      id: randomUUID(),
      createdAt: Date.now(),
      results: this.results.build(),
      shards: this.shards,
      selection: this.selection,
      preflight: [...this.decisions],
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
  return typeof value["outcome"] === "string" && Object.hasOwn(OUTCOME_SEVERITY, value["outcome"]) &&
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
    optionalText(value["sourceVersion"]) && optionalText(value["evidenceRoot"]) &&
    (versions === undefined || (record(versions) && strings(Object.values(versions)))) &&
    (rows === undefined || (Array.isArray(rows) && rows.every((row: unknown) => record(row) &&
      typeof row["name"] === "string" && validOutcome(row) && (row["evidenceRefs"] === undefined || strings(row["evidenceRefs"])))));
}

// A malformed persisted run must not prevent opening the other runs.
function isValidArtifact(value: unknown): value is RunArtifact {
  if (!record(value) || !validSelection(value["selection"])) {return false;}
  const { id, createdAt, results, shards, preflight, state } = value;
  return typeof id === "string" && Number.isFinite(createdAt) && KNOWN_STATES.includes(state as RunArtifactState) &&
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

function serializedBytes(artifacts: readonly RunArtifact[]): number {
  return Buffer.byteLength(JSON.stringify(artifacts));
}

function pruneArtifacts(artifacts: RunArtifact[], maxArtifacts: number): boolean {
  let changed = false;
  while (
    artifacts.length > maxArtifacts ||
    serializedBytes(artifacts) > EXECUTION_LIMITS.artifactBytesPerWorkspace
  ) {
    artifacts.pop();
    changed = true;
  }
  return changed;
}

// The last few sealed run artifacts, newest first, mirrored into workspaceState so they survive a
// reload. A publish buffer, not a history feature: older artifacts drop silently past the cap.
export class RunArtifactStore implements RunArtifactStoreContract {
  private static readonly STORAGE_KEY = "specwright.runArtifacts";
  private static readonly MAX = 10;

  private readonly artifacts: RunArtifact[];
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
    const candidates = Array.isArray(stored) ? stored : [];
    this.artifacts = candidates
      .filter(isValidArtifact)
      .slice(0, RunArtifactStore.MAX)
      .map((artifact) => deepFreeze({
        ...artifact,
        // Old runs retain their status and key for append. They cannot certify today's Gherkin or files.
        results: artifact.results.map((result) => (result.sourceVersion ? result : {
          ...result, sourceVersion: "unverified",
          evidenceVersions: Object.fromEntries(result.evidenceRefs.map((ref) => [ref, "unverified"])),
        })),
      }));
    const pruned = pruneArtifacts(this.artifacts, RunArtifactStore.MAX);
    if (pruned || this.artifacts.length !== candidates.length) {this.save();}
  }

  // Installed once at wiring time (the traceability model outlives batches and provider swaps). The
  // factory is invoked at `beginBatch` to freeze one resolver per artifact, so a sync landing between
  // shards can't split a batch's testKeys.
  public setKeyResolver(factory: ArtifactKeyResolverFactory): void {
    this.keyResolverFactory = factory;
  }

  // The handle keys every shard/seal to its batch so a command-driven run firing at the shared
  // executor seam mid-batch can't inject a foreign shard into the open Test Explorer artifact.
  public beginBatch(selection: BatchSelection, decisions: readonly PreflightDecision[] = []): number {
    this.openBuilder = new ArtifactBuilder(selection, this.keyResolverFactory?.(), decisions);
    this.openHandle = this.nextHandle;
    this.nextHandle += 1;
    this.captureObserver?.begin(this.openHandle);
    return this.openHandle;
  }

  public contributeShard(handle: number, capture: ShardCapture): void | Promise<void> {
    if (handle !== this.openHandle) {return;}
    this.openBuilder?.addShard(capture);
    return this.captureObserver?.addShard(handle, capture).catch(() => {
      this.logger.warn("Could not capture run details.");
    });
  }

  public sealBatch(handle: number, state: RunArtifactState): RunArtifact | undefined {
    const builder = this.openBuilder;
    if (handle !== this.openHandle || builder === undefined) {return undefined;}
    this.openBuilder = undefined;
    this.openHandle = undefined;
    const sealed = builder.seal(state);
    this.captureObserver?.seal(handle, sealed).catch(() => {
      this.logger.warn("Could not seal run details.");
    });
    this.append(sealed);
    return this.artifacts.find((artifact) => artifact.id === sealed.id);
  }

  public append(artifact: RunArtifact): void {
    const stored = deepFreeze(structuredClone(artifact));
    if (serializedBytes([stored]) > EXECUTION_LIMITS.artifactBytesPerWorkspace) {
      this.logger.warn("Run artifact exceeds the workspace storage budget and was not retained", {
        artifactId: stored.id,
        maxBytes: EXECUTION_LIMITS.artifactBytesPerWorkspace,
      });
      // The batch still closed; announce it so listeners refresh even though the
      // buffer kept its previous contents.
      this.persist();
      return;
    }
    this.artifacts.unshift(stored);
    pruneArtifacts(this.artifacts, RunArtifactStore.MAX);
    this.persist();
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

  public latestOutcome(testKey: string): RunArtifactOutcome | undefined {
    for (const artifact of this.artifacts) {
      for (const result of artifact.results) {
        if (result.testKey === testKey) {return result.outcome;}
      }
    }
    return undefined;
  }

  // Every mutation of the buffer lands here, so this is where the change is announced. Subscribers read
  // the in-memory list, which is already current, so the announcement does not wait on the write.
  private persist(): void {
    this.changeEmitter.fire();
    this.save();
  }

  private save(): void {
    Promise.resolve(this.memento.update(RunArtifactStore.STORAGE_KEY, this.artifacts)).catch(
      (error: unknown) => {
        this.logger.warn("Failed to persist run artifacts", { error: String(error) });
      }
    );
  }
}
