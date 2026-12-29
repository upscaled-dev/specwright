import { posix } from "node:path";
import { sameCheckout, sourceLocation, type ExecutionSourceBinding } from "../core/execution-source";
import { worstTestOutcome } from "../core/test-result-status";
import { portablePath } from "../framework-map/storage";
import { criterionTag } from "../stories/criterion-id";
import { scenarioSelectionRefs } from "../traceability/batch-selection";
import type { RunArtifact, RunArtifactOutcome } from "../traceability/contracts";
import { sourceTextFingerprint } from "../traceability/file-version";
import { normalizePath } from "../traceability/scenario-ref";
import { isAbsolutePathKey } from "../utils/playwright-json-parser";
import { samePath } from "../utils/path-keys";
import { impactEvidenceSections, type CommittedImpactSelection, type ImpactAnalysisSnapshot, type ImpactApprovalRow,
  type ImpactEvidenceKind, type ImpactEvidenceRow, type RuntimeObservations } from "../webview/impact-protocol";
import { exact, exactOrOptional, nonEmptyText, record } from "../webview/protocol-validation";
import { isFullCommitId, isImpactSource, type ImpactRevision, type ImpactSource } from "./snapshot";
import { runtimeForArtifact } from "./runtime-observations";

export interface ImpactRunReview {
  readonly root: string;
  readonly branch: string | null;
  readonly selection: Readonly<Pick<CommittedImpactSelection, "mode" | "target">>;
  readonly revision: Readonly<ImpactRevision>;
  readonly source: Readonly<ImpactSource>;
  readonly rows: readonly ImpactApprovalRow[];
  readonly analysis?: StoredImpactAnalysis;
}

type ImpactAnalysisContent = ImpactAnalysisSnapshot & { readonly approvedKinds: readonly ImpactEvidenceKind[] };
type StoredImpactAnalysis = ImpactAnalysisContent & { readonly fingerprint: string };

export type ImpactStoryScope = { key: string; criterion?: string };

const maxRows = 1000;
const maxWarnings = 100;
const maxSavedBytes = 1024 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const rowLocation = ({ file, line }: ImpactApprovalRow) => `${file}:${line}`;

export function matchesImpactStory(review: ImpactRunReview, scope: ImpactStoryScope, roots: readonly string[]): boolean {
  const criterion = review.selection.mode === "criterion" ? criterionTag(review.selection.target) : undefined;
  return criterion?.key === scope.key && (!scope.criterion || criterion.id === scope.criterion) &&
    roots.some(root => samePath(root, review.root));
}

type Location = { readonly filePath: string; readonly line: number };
type ObservedLocation = Location & { readonly sourceBinding?: ExecutionSourceBinding | undefined };

function approvedLocations(review: ImpactRunReview): Set<string> {
  return new Set(review.rows.map(row => sourceLocation(posix.join(normalizePath(review.root), row.file), row.line)));
}

export function matchesImpactTargets(review: ImpactRunReview, targets: readonly Location[]): boolean {
  const expected = approvedLocations(review);
  const actual = new Set(targets.map(({ filePath, line }) => sourceLocation(filePath, line)));
  return actual.size === expected.size && targets.length === expected.size && [...actual].every(key => expected.has(key));
}

function committedTo(review: ImpactRunReview, binding: ExecutionSourceBinding | undefined): boolean {
  return binding?.sourceState === "committed" && sameCheckout(binding, review.source);
}

export function matchesImpactResults(review: ImpactRunReview, results: readonly ObservedLocation[]): boolean {
  const expected = approvedLocations(review);
  return results.length > 0 && results.every(({ filePath, line, sourceBinding }) => expected.has(sourceLocation(filePath, line)) &&
    committedTo(review, sourceBinding));
}

function isEvidenceLocation(row: Record<string, unknown>): boolean {
  return typeof row["file"] === "string" && portablePath(row["file"]) && typeof row["line"] === "number" &&
    Number.isSafeInteger(row["line"]) && row["line"] > 0 && nonEmptyText(row["label"], 300) && nonEmptyText(row["reason"], 4096);
}

function analysisFingerprint(review: ImpactRunReview, analysis: ImpactAnalysisContent): string {
  const { root, branch, selection, revision, source, rows } = review;
  const fields = ({ file, line, label, reason }: ImpactApprovalRow) => [file, line, label, reason];
  return sourceTextFingerprint(JSON.stringify([
    root, branch, selection.mode, selection.target, revision.base, revision.head, source.repositoryId, source.graphFingerprint,
    rows.map(fields), analysis.approvedKinds, analysis.rows.map(row => [...fields(row), row.kind]), analysis.unresolved,
    analysis.omittedRows, analysis.omittedWarnings,
  ]));
}

function verifiedAnalysis(review: ImpactRunReview, analysis: ImpactAnalysisContent): StoredImpactAnalysis {
  return { ...analysis, fingerprint: analysisFingerprint(review, analysis) };
}

function validEvidenceKind(kind: unknown, criterion: boolean): kind is ImpactEvidenceKind {
  return typeof kind === "string" && Object.hasOwn(impactEvidenceSections, kind) && (criterion || kind === "inferred");
}

function validImpactAnalysis(value: unknown, review: ImpactRunReview): value is StoredImpactAnalysis {
  if (!record(value) || !exact(value, ["rows", "approvedKinds", "unresolved", "omittedRows", "omittedWarnings", "fingerprint"])) {return false;}
  const { rows, approvedKinds, unresolved, omittedRows, omittedWarnings, fingerprint } = value;
  const criterion = review.selection.mode === "criterion";
  const count = (amount: unknown): boolean => typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0 && amount <= 50_000;
  if (!Array.isArray(approvedKinds) || approvedKinds.length !== review.rows.length ||
    !approvedKinds.every(kind => validEvidenceKind(kind, criterion)) || !Array.isArray(rows) || rows.length + review.rows.length > maxRows ||
    !Array.isArray(unresolved) || unresolved.length > maxWarnings || !unresolved.every(warning => nonEmptyText(warning, 4096)) ||
    !count(omittedRows) || !count(omittedWarnings) || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) {return false;}
  const locations = new Set(review.rows.map(rowLocation));
  for (const row of rows) {
    if (!record(row) || !exact(row, ["file", "line", "label", "reason", "kind"]) || !isEvidenceLocation(row) ||
      !validEvidenceKind(row["kind"], criterion)) {return false;}
    const location = `${row["file"]}:${row["line"]}`;
    if (locations.has(location)) {return false;}
    locations.add(location);
  }
  return fingerprint === analysisFingerprint(review, value as unknown as ImpactAnalysisContent);
}

export function retainImpactAnalysis(approval: ImpactRunReview, rows: readonly ImpactEvidenceRow[], unresolved: readonly string[]):
StoredImpactAnalysis | undefined {
  const selected = new Set(approval.rows.map(rowLocation));
  const evidence = new Map(rows.map(row => [rowLocation(row), row]));
  if (evidence.size !== rows.length) {return undefined;}
  const approvedKinds: ImpactEvidenceKind[] = [];
  for (const row of approval.rows) {
    const match = evidence.get(rowLocation(row));
    if (match?.label !== row.label || match.reason !== row.reason) {return undefined;}
    approvedKinds.push(match.kind);
  }
  const optionalRows: ImpactEvidenceRow[] = [];
  const warnings: string[] = [];
  const maxOmittedRows = rows.length - selected.size;
  const shell = { rows: optionalRows, approvedKinds, unresolved: warnings, omittedRows: maxOmittedRows, omittedWarnings: unresolved.length };
  let remaining = maxSavedBytes - bytes({ ...approval, analysis: { ...shell, fingerprint: "0".repeat(64) } });
  if (remaining < 0) {return undefined;}
  for (const warning of unresolved) {
    const size = bytes(warning) + 1;
    if (warnings.length < maxWarnings && warning.length <= 4096 && size <= remaining) {
      warnings.push(warning);
      remaining -= size;
    }
  }
  for (const row of rows) {
    if (optionalRows.length + selected.size >= maxRows) {break;}
    if (selected.has(rowLocation(row))) {continue;}
    const size = bytes(row) + 1;
    if (size > remaining) {continue;}
    optionalRows.push(row);
    remaining -= size;
  }
  return verifiedAnalysis(approval, { ...shell, omittedRows: maxOmittedRows - optionalRows.length, omittedWarnings: unresolved.length - warnings.length });
}

export function validImpactRunReview(value: unknown): value is ImpactRunReview {
  if (!record(value) || !exactOrOptional(value, ["root", "branch", "selection", "revision", "source", "rows"], ["analysis"])) {return false;}
  const { root, branch, selection, revision, source, rows, analysis } = value;
  if (!nonEmptyText(root, 4096) || !isAbsolutePathKey(normalizePath(root)) || /[\x00-\x1f]/.test(root) ||
    (branch !== null && (!nonEmptyText(branch, 1024) || /[\s\x00-\x1f]/.test(branch))) ||
    !record(selection) || !exact(selection, ["mode", "target"]) ||
    !["criterion", "branch", "pull-request"].some(mode => mode === selection["mode"]) || !nonEmptyText(selection["target"], 256) ||
    (selection["mode"] === "branch" && selection["target"] !== branch) ||
    !record(revision) || !exact(revision, ["base", "head"]) || !isFullCommitId(revision["base"]) ||
    !isImpactSource(source) || revision["head"] !== source.revision ||
    !Array.isArray(rows) || rows.length < 1 || rows.length > maxRows) {return false;}
  const locations = new Set<string>();
  for (const row of rows) {
    if (!record(row) || !exact(row, ["file", "line", "label", "reason"]) || !isEvidenceLocation(row)) {return false;}
    locations.add(`${row["file"]}:${row["line"]}`);
  }
  return locations.size === rows.length && (analysis === undefined || validImpactAnalysis(analysis, value as unknown as ImpactRunReview)) &&
    bytes(value) <= maxSavedBytes;
}

function observedResults(artifact: RunArtifact) {
  return artifact.results.flatMap(({ scenario, iterations, sourceBinding, outcome, attempts }) => (iterations?.length
    ? iterations.map(row => ({ filePath: scenario.filePath, line: row.sourceLine ?? 0, sourceBinding: row.sourceBinding,
      outcome: row.outcome, attempts: row.attempts }))
    : [{ ...scenario, sourceBinding, outcome, attempts }]));
}

export function impactReviewForArtifact(artifact: RunArtifact, value: unknown, freshRuntime?: RuntimeObservations): RunArtifact["impact"] {
  if (!record(value)) {return undefined;}
  const { analysis, runtime, ...review } = value;
  if (!validImpactRunReview(review)) {return undefined;}
  const selected = scenarioSelectionRefs(artifact.selection);
  if (!selected || !matchesImpactTargets(review, selected) ||
    artifact.results.some(result => !committedTo(review, result.sourceBinding))) {return undefined;}
  const observed = observedResults(artifact);
  if (!matchesImpactResults(review, observed)) {return undefined;}
  const retain = validImpactAnalysis(analysis, review) ? { ...review, analysis } : review;
  const approval = bytes(retain) <= maxSavedBytes ? retain : review;
  if (runtime === undefined && freshRuntime === undefined) {return approval;}
  const attempts = new Map<string, number>();
  for (const row of observed) {
    const key = sourceLocation(row.filePath, row.line);
    attempts.set(key, Math.max(attempts.get(key) ?? 0, row.attempts));
  }
  const bound = runtimeForArtifact(artifact.id, approval, (file, line) =>
    attempts.get(sourceLocation(posix.join(normalizePath(review.root), file), line)) ?? 0, runtime, freshRuntime);
  return bound ? { ...approval, runtime: bound } : approval;
}

type DisplayImpactRow = ImpactApprovalRow & { kind?: ImpactEvidenceKind; selected: boolean; outcome: RunArtifactOutcome | "no result" };

export function displayImpactRows(artifact: RunArtifact, review: ImpactRunReview): DisplayImpactRow[] {
  const selected = new Set(review.rows.map(rowLocation));
  const outcomes = new Map<string, RunArtifactOutcome>();
  for (const { filePath, line, outcome } of observedResults(artifact)) {
    const key = sourceLocation(filePath, line);
    const previous = outcomes.get(key);
    outcomes.set(key, previous ? worstTestOutcome(previous, outcome) : outcome);
  }
  const analysis = review.analysis;
  const rows = analysis ? [...review.rows.map((row, index) => {
    const kind = analysis.approvedKinds[index];
    return { ...row, ...(kind && { kind }) };
  }), ...analysis.rows] : review.rows;
  return rows.map(row => ({ ...row, selected: selected.has(rowLocation(row)),
    outcome: outcomes.get(sourceLocation(posix.join(normalizePath(review.root), row.file), row.line)) ?? "no result" }));
}

export function* impactArtifactVersions(artifact: RunArtifact): Iterable<RunArtifact> {
  yield artifact;
  if (!artifact.impact) {return;}
  const { impact, ...base } = artifact;
  const { runtime, ...review } = impact;
  if (runtime) {yield { ...base, impact: review };}
  const { analysis, ...approval } = review;
  if (analysis) {
    if (analysis.rows.length || analysis.unresolved.length) {
      const reduced = verifiedAnalysis(approval, { rows: [], approvedKinds: analysis.approvedKinds, unresolved: [],
        omittedRows: analysis.omittedRows + analysis.rows.length, omittedWarnings: analysis.omittedWarnings + analysis.unresolved.length });
      yield { ...base, impact: { ...approval, analysis: reduced } };
    }
    yield { ...base, impact: approval };
  }
  yield base;
}
