import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { EventEmitter, type Memento } from "vscode";
import type { FeatureParser } from "../parsers/feature-parser";
import { hasOutlinePlaceholder, substituteOutlineValues } from "../parsers/outline-values";
import type { RunArtifact } from "../traceability/contracts";
import { runCaptureTitle, type ShardCapture } from "../traceability/run-artifact-store";
import type { ParsedFeature } from "../types";
import { normalizePathKey, type ScenarioResult } from "../utils/playwright-json-parser";
import { replaceBounded } from "../utils/text";
import { DEFECT_ATTACHMENT_LIMIT, DEFECT_SUMMARY_LIMIT, DEFECT_TEXT_LIMIT, isId, type DefectCase, type DefectField, type DefectRunRow } from "../webview/defects-protocol";
import { captureDefectFile, inFolder, readDefectFile, type DefectFile } from "./defect-evidence";
import type { DefectCases } from "./defect-cases";

const STORAGE_KEY = "specwright.defects.v1";
const MAX_RUNS = 30;
const MAX_PINNED_RUNS = 8;
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const MAX_RUN_BYTES = 256 * 1024;
const SOURCE_BYTES = 256 * 1024;
const SOURCES_PER_SHARD = 100;
const TEMPLATE_TOKENS = /^ {0,3}(?<fence>(?<mark>`|~)\k<mark>{2,})(?<info>[^\r\n`~]*)\r?\n[ \t]*\{\{actual\}\}[ \t]*\r?\n {0,3}\k<fence>\k<mark>*[ \t]*(?=\r?$)|\{\{(?<field>\w+)\}\}/gm;

export const DEFAULT_DEFECT_TEMPLATE = [
  "## Steps to reproduce", "{{steps}}", "",
  "## Expected result", "{{expected}}", "",
  "## Actual result", "```text", "{{actual}}", "```", "",
  "## Run context", "{{context}}",
].join("\n");

export interface DefectDraft {
  readonly summary?: string | undefined;
  readonly description?: string | undefined;
  readonly project?: string | undefined;
  readonly priority?: string | undefined;
  readonly issue?: string | undefined;
  readonly mode?: "create" | "link" | undefined;
  readonly skipped?: readonly string[] | undefined;
  readonly added?: readonly DefectFile[] | undefined;
}

export interface DefectReport {
  readonly site: string;
  readonly id?: string | undefined;
  readonly key?: string | undefined;
  readonly kind: "creating" | "created" | "linked";
  readonly tracking?: { readonly suite: string; readonly pending: boolean } | undefined;
  readonly attached?: readonly string[] | undefined;
  readonly attachmentInFlight?: string | undefined;
  readonly uncertainAttachments?: readonly string[] | undefined;
}

export interface CapturedFailure {
  readonly id: string;
  readonly name: string;
  readonly project?: string | undefined;
  readonly environment?: string | undefined;
  readonly attempt: number;
  readonly outcome: "failed" | "timed-out";
  readonly error: string;
  readonly failedStep?: string | undefined;
  readonly source: string;
  readonly sourceRoot?: string | undefined;
  readonly sourceLine?: number | undefined;
  readonly sourceColumn?: number;
  readonly sourceFingerprint?: string;
  readonly steps: readonly string[];
  readonly teamCase?: { readonly suite: string; readonly identity: DefectCase } | undefined;
  readonly evidence: readonly DefectFile[];
  readonly draft?: DefectDraft | undefined;
  readonly report?: DefectReport | undefined;
}

export interface DefectRun {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly count: number;
  readonly omitted: number;
  readonly failures: readonly CapturedFailure[];
  readonly pinned: boolean;
  readonly status: DefectRunRow["status"];
  readonly playwrightCaseId?: string;
  readonly playwrightSource?: string;
  readonly playwrightSuperseded?: boolean;
}

type History = {
  readonly runs: readonly DefectRun[];
  readonly unreadable: readonly unknown[];
  readonly template?: string | undefined;
  readonly retentionNotice?: "full" | "draft-cleaned" | undefined;
};

interface DraftEdit {
  readonly runId: string;
  readonly failureId: string;
  readonly field: DefectField;
  readonly value: string;
}

type CapturedRun = {
  handle: number;
  failures: CapturedFailure[];
  count: number;
  omitted: number;
  bytes: number;
  unfinished: boolean;
  suite?: string | undefined;
  cases?: Promise<DefectCases | undefined> | undefined;
  sourceScan?: AbortController | undefined;
};

function expectation(steps: readonly string[]): string {
  let then = false;
  return steps.flatMap((step) => {
    if (/^(Given|When)\s/i.test(step)) {then = false;}
    if (/^Then\s/i.test(step)) {then = true;}
    return then && /^(Then|And|But|\*)\s/i.test(step) ? [step.replace(/^\S+\s+/, "")] : [];
  }).join("\n");
}

export function defectSourceLabel({ source, sourceLine, sourceColumn }: CapturedFailure): string {
  return source && sourceLine ? `${source}:${sourceLine}${sourceColumn ? `:${sourceColumn}` : ""}` : source;
}

export function defectText(failure: CapturedFailure, template: string): { summary: string; description: string } {
  const noSteps = failure.sourceColumn ? "Open the Playwright test and run this case from Testing." : "No Gherkin steps were recorded.";
  const values = new Map(Object.entries({
    scenario: failure.name,
    steps: failure.steps.map((step, index) => `${index + 1}. ${step}`).join("\n") || noSteps,
    expected: expectation(failure.steps) || "Describe the expected result.",
    actual: failure.error,
    project: failure.project ?? "",
    environment: failure.environment ?? "",
    context: [
      failure.project && `Project: ${failure.project}`,
      failure.environment && `Environment: ${failure.environment}`,
      `Attempt: ${failure.attempt}`,
      failure.source && `Source: ${defectSourceLabel(failure)}`,
    ].filter(Boolean).join("\n"),
  }));
  return {
    summary: failure.draft?.summary ?? failure.name.replace(/[\r\n]+/g, " ").slice(0, DEFECT_SUMMARY_LIMIT),
    description: failure.draft?.description ?? replaceBounded(template, TEMPLATE_TOKENS, DEFECT_TEXT_LIMIT, (token) => {
      const groups = token.groups ?? {};
      const fence = groups["fence"];
      if (!fence) {return values.get(groups["field"] ?? "") ?? token[0];}
      let length = fence.length;
      for (const [run] of failure.error.matchAll(fence.startsWith("`") ? /`{3,}/g : /~{3,}/g)) {
        length = Math.max(length, run.length + 1);
      }
      const delimiter = fence.charAt(0).repeat(length);
      return `${delimiter}${groups["info"]?.trim() ?? ""}\n${failure.error}\n${delimiter}`;
    }),
  };
}

export function defectRunRows(runs: readonly DefectRun[]): DefectRunRow[] {
  return runs.map((run) => {
    const { id, name, createdAt, count, omitted, pinned, status, failures, playwrightCaseId, playwrightSource } = run;
    const source = failures[0] ? defectSourceLabel(failures[0]) : playwrightSource;
    return {
      id, name: playwrightCaseId ? `${name} · ${source ?? `#${id.slice(0, 8)}`}` : name, createdAt, count, omitted, pinned, status,
      failures: failures.map((failure) => ({
        id: failure.id, name: failure.name, project: failure.project, environment: failure.environment, key: failure.report?.key,
        status: failure.report?.kind === "created" ? "Created"
          : failure.report?.kind === "linked" ? "Linked"
            : failure.report?.kind === "creating" ? "Check Jira"
              : failure.draft ? "Draft" : "Unreported",
      })),
    };
  });
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalIds(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isId));
}

function readableFiles(files: readonly DefectFile[]): boolean {
  return Array.isArray(files) && files.length <= DEFECT_ATTACHMENT_LIMIT && files.every((entry: DefectFile) =>
    isId(entry?.id) && typeof entry.file === "string" && optionalString(entry.root) &&
    typeof entry.version === "string" && Number.isSafeInteger(entry.size) && entry.size >= 0);
}

function readableDraft(draft: DefectDraft): boolean {
  return !!draft && typeof draft === "object" && !Array.isArray(draft)
    && [draft.summary, draft.description, draft.project, draft.priority, draft.issue].every(optionalString)
    && (draft.mode === undefined || draft.mode === "create" || draft.mode === "link")
    && optionalIds(draft.skipped) && (draft.added === undefined || readableFiles(draft.added));
}

function readableReport(report: DefectReport): boolean {
  return typeof report?.site === "string" && optionalString(report.id) && optionalString(report.key)
    && (report.kind === "creating" || report.kind === "created" || report.kind === "linked")
    && (report.tracking === undefined || (typeof report.tracking?.suite === "string" && typeof report.tracking.pending === "boolean"))
    && (report.attachmentInFlight === undefined || isId(report.attachmentInFlight))
    && optionalIds(report.attached) && optionalIds(report.uncertainAttachments);
}

function readableFailure(failure: CapturedFailure): boolean {
  return isId(failure?.id) && typeof failure.name === "string" && Number.isSafeInteger(failure.attempt)
    && typeof failure.error === "string" && typeof failure.source === "string"
    && [failure.sourceRoot, failure.project, failure.environment, failure.failedStep, failure.sourceFingerprint].every(optionalString)
    && (failure.sourceLine === undefined || (Number.isSafeInteger(failure.sourceLine) && failure.sourceLine > 0))
    && (failure.sourceColumn === undefined || (Number.isSafeInteger(failure.sourceColumn) && failure.sourceColumn > 0))
    && (failure.outcome === "failed" || failure.outcome === "timed-out")
    && Array.isArray(failure.steps) && failure.steps.every((step) => typeof step === "string")
    && readableFiles(failure.evidence) && (failure.draft === undefined || readableDraft(failure.draft))
    && (failure.report === undefined || readableReport(failure.report))
    && (failure.teamCase === undefined || (typeof failure.teamCase?.suite === "string"
      && typeof failure.teamCase.identity?.id === "string" && optionalString(failure.teamCase.identity.example)));
}

/** Restored rows cross an untyped storage boundary before both the panel and its links use them. */
function readableRun(run: DefectRun): boolean {
  return isId(run?.id) && typeof run.name === "string" && Number.isFinite(run.createdAt)
    && Number.isFinite(new Date(run.createdAt).getTime()) && typeof run.pinned === "boolean"
    && Number.isSafeInteger(run.count) && Number.isSafeInteger(run.omitted)
    && (run.playwrightCaseId === undefined || (typeof run.playwrightCaseId === "string" && /^[a-f0-9]{64}$/u.test(run.playwrightCaseId)))
    && optionalString(run.playwrightSource)
    && (run.playwrightSuperseded === undefined || typeof run.playwrightSuperseded === "boolean")
    && ["failed", "passed", "partial", "cancelled"].includes(run.status)
    && Array.isArray(run.failures) && run.failures.every((failure) => readableFailure(failure)
      && (run.playwrightCaseId === undefined || (failure.sourceRoot && failure.sourceLine && failure.sourceColumn
        && typeof failure.sourceFingerprint === "string" && /^[a-f0-9]{64}$/u.test(failure.sourceFingerprint))));
}

function protectedRun(run: DefectRun): boolean {
  return run.pinned || run.failures.some(({ report }) =>
    report?.kind === "creating" || report?.tracking?.pending === true || report?.attachmentInFlight !== undefined ||
    (report?.uncertainAttachments?.length ?? 0) > 0);
}

function hasDraft(run: DefectRun): boolean {
  return run.failures.some(({ draft }) => draft !== undefined);
}

function historyBytes(runs: readonly unknown[]): number {
  return Buffer.byteLength(JSON.stringify(runs));
}

function retain(runs: DefectRun[], keep: ReadonlySet<string>, unreadable: readonly unknown[]): { runs: DefectRun[]; removedDraft: boolean } {
  let removedDraft = false;
  while (runs.length + unreadable.length > MAX_RUNS || historyBytes(unreadable.length ? [...runs, ...unreadable] : runs) > MAX_HISTORY_BYTES) {
    const evictable = [...runs].reverse().filter((run) => !keep.has(run.id) && !protectedRun(run));
    const oldest = evictable.find((run) => !hasDraft(run)) ?? evictable[0];
    if (!oldest) {throw new Error("Defects history is full. Unpin or clean up a saved run.");}
    removedDraft ||= hasDraft(oldest);
    runs.splice(runs.indexOf(oldest), 1);
  }
  return { runs, removedDraft };
}

function runEvidenceChanged(previous: readonly DefectRun[], next: readonly DefectRun[]): boolean {
  if (previous === next) {return false;}
  return previous.length !== next.length || next.some((run, index) => {
    const before = previous[index];
    if (run.id !== before?.id) {return true;}
    if (run.failures === before.failures) {return false;}
    return run.failures.length !== before.failures.length || run.failures.some(({ id, report }, failureIndex) => {
      const prior = before.failures[failureIndex];
      return id !== prior?.id || report?.key !== prior.report?.key || (report?.key !== undefined &&
        (report.kind === "creating") !== (prior.report?.kind === "creating"));
    });
  });
}

export class DefectHistory {
  private readonly emitter = new EventEmitter<"recorded" | "changed">();
  public readonly onDidChange = this.emitter.event;
  private readonly runEvidence = new EventEmitter<void>();
  public readonly onDidChangeRunEvidence = this.runEvidence.event;
  private current: History;
  private capture: CapturedRun | undefined;
  private pending: Promise<unknown> = Promise.resolve();
  private draftRunIds = new Set<string>();

  constructor(
    private readonly state: Pick<Memento, "get" | "update">,
    private readonly parser: Pick<FeatureParser, "parseFeatureContent">,
    private readonly environment: (root: string | undefined) => string | undefined = () => undefined,
    private readonly team?: { suite(): string | undefined; cases(signal: AbortSignal): Promise<DefectCases | undefined> },
  ) {
    const restored = state.get<Omit<History, "unreadable">>(STORAGE_KEY);
    const runs: DefectRun[] = [];
    const unreadable: unknown[] = [];
    if (Array.isArray(restored?.runs)) {
      for (const run of restored.runs) {
        if (readableRun(run)) {runs.push(run);}
        else {unreadable.push(run);}
      }
    }
    this.current = { ...restored, runs, unreadable };
  }

  public get hasUnreadableRuns(): boolean {return this.current.unreadable.length > 0;}
  public list(): readonly DefectRun[] {return this.current.runs;}
  public get template(): string {return typeof this.current.template === "string" ? this.current.template : DEFAULT_DEFECT_TEMPLATE;}
  public get retentionNotice(): History["retentionNotice"] {return this.current.retentionNotice;}
  public ready(): Promise<unknown> {return this.pending;}
  public dispose(): void {this.capture?.sourceScan?.abort(); this.emitter.dispose(); this.runEvidence.dispose();}
  public protectUnsavedDrafts(runIds: Iterable<string>): void {this.draftRunIds = new Set(runIds);}

  public begin(handle: number): void {
    this.capture?.sourceScan?.abort();
    const suite = this.team?.suite();
    const sourceScan = suite ? new AbortController() : undefined;
    const cases = sourceScan ? this.team?.cases(sourceScan.signal).catch(() => undefined) : undefined;
    this.capture = { handle, count: 0, omitted: 0, bytes: 0, failures: [], unfinished: false, suite, sourceScan, cases };
  }

  public async addShard(handle: number, shard: ShardCapture): Promise<void> {
    const capture = this.capture;
    if (handle !== capture?.handle) {return;}
    capture.count += shard.details.length;
    const parsed = new Map<string, Promise<ParsedFeature | null>>();
    const environment = this.environment(shard.workspaceRoot)?.trim().slice(0, 160);
    const { suite } = capture;
    const cases = shard.details.some(({ status }) => status === "failed") ? await capture.cases : undefined;
    if (this.capture !== capture) {return;}
    for (const result of shard.details) {
      if (result.outcome === "interrupted" || result.finalAttempt === false) {
        capture.unfinished = true;
        continue;
      }
      if (result.status !== "failed") {continue;}
      if (capture.bytes >= MAX_RUN_BYTES) {capture.omitted += 1; continue;}
      const failure = await this.captureFailure(result, shard, parsed, environment, suite, cases);
      if (this.capture !== capture) {return;}
      const bytes = Buffer.byteLength(JSON.stringify(failure));
      if (capture.bytes + bytes > MAX_RUN_BYTES) {
        capture.bytes = MAX_RUN_BYTES;
        capture.omitted += 1;
        continue;
      }
      capture.bytes += bytes;
      capture.failures.push(failure);
    }
  }

  public async seal(handle: number, artifact: RunArtifact, discardResults?: true): Promise<void> {
    const capture = this.capture;
    if (handle !== capture?.handle) {return;}
    this.capture = undefined;
    capture.sourceScan?.abort();
    const cancelled = artifact.state === "cancelled";
    const failures = cancelled || discardResults ? [] : capture.failures;
    const omitted = cancelled || discardResults ? 0 : capture.omitted;
    const status = cancelled ? "cancelled" : failures.length || omitted ? "failed"
      : artifact.state === "partial" || (!discardResults && capture.unfinished) ? "partial" : "passed";
    await this.record({
      id: artifact.id, name: runCaptureTitle(artifact).slice(0, 255), createdAt: artifact.createdAt,
      count: discardResults ? 0 : capture.count, omitted, failures, pinned: false, status,
    });
  }

  public record(run: DefectRun): Promise<void> {
    return this.update((history) => {
      const previous = run.playwrightCaseId === undefined ? history.runs : history.runs.map((entry) =>
        (entry.playwrightCaseId === run.playwrightCaseId && entry.failures.length && !entry.playwrightSuperseded
          ? { ...entry, playwrightSuperseded: true } : entry));
      try {
        const { runs, removedDraft } = retain([run, ...previous], new Set([run.id, ...this.draftRunIds]), history.unreadable);
        return { ...history, runs, retentionNotice: removedDraft ? "draft-cleaned" : undefined };
      } catch {
        return { ...history, runs: previous, retentionNotice: "full" };
      }
    }, "recorded");
  }

  public pin(runId: string): Promise<void> {
    return this.editRun(runId, (run, history) => {
      if (!run.pinned && history.runs.filter(({ pinned }) => pinned).length >= MAX_PINNED_RUNS) {
        throw new Error(`Unpin a run before pinning another. Defects can pin up to ${MAX_PINNED_RUNS} runs.`);
      }
      return { ...run, pinned: !run.pinned };
    });
  }

  public remove(runIds: readonly string[]): Promise<void> {
    const ids = new Set(runIds);
    return this.update((history) => ({ ...history, runs: history.runs.filter((run) => !ids.has(run.id)), retentionNotice: undefined }));
  }

  public removeUnreadable(): Promise<void> {
    return this.update((history) => ({ ...history, unreadable: [], retentionNotice: undefined }));
  }

  public setTemplate(template: string): Promise<void> {
    return this.update((history) => ({ ...history, template: template.trim() ? template : undefined }));
  }

  public editFields(changes: readonly DraftEdit[]): Promise<void> {
    const drafts = new Map<string, Map<string, DefectDraft>>();
    for (const { runId, failureId, field, value } of changes) {
      const byFailure = drafts.get(runId) ?? new Map<string, DefectDraft>();
      byFailure.set(failureId, { ...byFailure.get(failureId), [field]: value });
      drafts.set(runId, byFailure);
    }
    return this.update((history) => {
      const revised = history.runs.map((run) => {
        const edits = drafts.get(run.id);
        if (!edits) {return run;}
        return { ...run, failures: run.failures.map((failure) => {
          const draft = edits.get(failure.id);
          return draft ? { ...failure, draft: { ...failure.draft, ...draft } } : failure;
        }) };
      });
      const { runs, removedDraft } = retain(revised, new Set([...drafts.keys(), ...this.draftRunIds]), history.unreadable);
      return { ...history, runs, ...(removedDraft ? { retentionNotice: "draft-cleaned" } : {}) };
    });
  }

  public editFailure(runId: string, failureId: string, edit: (failure: CapturedFailure) => CapturedFailure): Promise<void> {
    return this.editRun(runId, (run) => {
      if (!run.failures.some(({ id }) => id === failureId)) {throw new Error("This failure is no longer in Defects.");}
      return { ...run, failures: run.failures.map((failure) => (failure.id === failureId ? edit(failure) : failure)) };
    });
  }

  private editRun(runId: string, edit: (run: DefectRun, history: History) => DefectRun): Promise<void> {
    return this.update((history) => {
      const run = history.runs.find(({ id }) => id === runId);
      if (!run) {throw new Error("This run is no longer in Defects.");}
      const edited = edit(run, history);
      const { runs, removedDraft } = retain(history.runs.map((entry) => (entry === run ? edited : entry)), new Set([runId, ...this.draftRunIds]), history.unreadable);
      return { ...history, runs, ...(removedDraft ? { retentionNotice: "draft-cleaned" } : {}) };
    });
  }

  private update(change: (history: History) => History, notification: "recorded" | "changed" = "changed"): Promise<void> {
    const save = this.pending.catch(() => undefined).then(async () => {
      const previous = this.current;
      const next = change(previous);
      // Preserve unreadable records within the same retention budget on subsequent edits.
      const { unreadable, ...stored } = next;
      await this.state.update(STORAGE_KEY, unreadable.length ? { ...stored, runs: [...stored.runs, ...unreadable] } : stored);
      this.current = next;
      this.emitter.fire(notification);
      if (runEvidenceChanged(previous.runs, next.runs)) {this.runEvidence.fire();}
    });
    this.pending = save;
    return save;
  }

  private async captureFailure(
    result: ScenarioResult, shard: ShardCapture, parsed: Map<string, Promise<ParsedFeature | null>>, environment?: string,
    suite?: string, cases?: DefectCases,
  ): Promise<CapturedFailure> {
    const root = shard.workspaceRoot;
    const file = result.featurePath;
    const sourceRoot = root && inFolder(root, file) ? root : undefined;
    const line = result.lineNumber;
    const reportSteps = result.steps?.map(({ title }) => title) ?? [];
    const parsedFeature = await this.readSource(file, sourceRoot, shard.fileVersions?.get(normalizePathKey(file)), parsed);
    const scenario = parsedFeature?.scenarios.find((entry) => entry.lineNumber === line);
    const identity = scenario ? cases?.at(file, scenario) : undefined;
    const example = scenario && "exampleValues" in scenario ? scenario.exampleValues : undefined;
    const sourceSteps = scenario ? [...scenario.backgroundSteps ?? [], ...scenario.steps] : [];
    const steps = (sourceSteps.length ? sourceSteps : reportSteps).slice(0, 50).map((step) =>
      (example ? substituteOutlineValues(step, example.headers, example.values, 350) : step.slice(0, 350)));
    const evidence = await Promise.all((result.finalAttachmentPaths ?? []).slice(0, DEFECT_ATTACHMENT_LIMIT).map(async (attachment) => {
      const version = shard.fileVersions?.get(normalizePathKey(attachment));
      return root && version ? captureDefectFile(attachment, root, version) : undefined;
    }));
    const name = result.outlineName && scenario?.isScenarioOutline
      ? example && hasOutlinePlaceholder(scenario.outlineName)
        ? substituteOutlineValues(scenario.outlineName, example.headers, example.values, DEFECT_SUMMARY_LIMIT)
        : scenario.name
      : result.outlineName ? `${result.outlineName} (${result.scenarioName})` : result.scenarioName;
    const outcome = result.outcome === "timed-out" ? "timed-out" : "failed";
    const error = result.unexpectedPass ? "Expected to fail but passed." :
      [result.errorMessage?.trim(), result.errorStack?.trim()].find(Boolean)
        ?? (outcome === "timed-out" ? "The test timed out." : "No error message was recorded.");
    return {
      id: randomUUID(), name: name.slice(0, 255), project: result.projectName?.slice(0, 160),
      environment: result.environment ?? environment,
      attempt: result.attempts ?? 1, outcome, sourceRoot, sourceLine: line,
      source: sourceRoot ? path.relative(sourceRoot, file).slice(0, 1024) : path.basename(file),
      steps,
      ...(suite && identity ? { teamCase: { suite, identity } } : {}),
      error: error.slice(0, 6_000),
      failedStep: result.steps?.find(({ status }) => status === "failed")?.title.slice(0, 350),
      evidence: evidence.filter((entry) => entry !== undefined),
    };
  }

  private readSource(
    file: string, root: string | undefined, version: string | undefined,
    parsed: Map<string, Promise<ParsedFeature | null>>
  ): Promise<ParsedFeature | null> | undefined {
    if (!root || !version || path.extname(file).toLowerCase() !== ".feature") {return undefined;}
    const cached = parsed.get(file);
    if (cached) {return cached;}
    if (parsed.size >= SOURCES_PER_SHARD) {return undefined;}
    const analysis = readDefectFile({ id: "", file, root, version, size: 0 }, SOURCE_BYTES)
      .then((data) => (data ? this.parser.parseFeatureContent(data.toString("utf8"), { deferExampleSubstitution: true }) : null))
      .catch(() => null);
    parsed.set(file, analysis);
    return analysis;
  }
}
