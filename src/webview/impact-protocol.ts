import { exact, exactOrOptional, nonEmptyText, record, WEBVIEW_SESSION_LIMIT } from "./protocol-validation";
import type { BenchmarkAction, BenchmarkView } from "./impact-benchmark-protocol";
import { isKnowledgeAction, validKnowledgeScope, type KnowledgeAction, type KnowledgeScope, type KnowledgeView } from "./impact-knowledge-protocol";
import { isObservationAction, type ObservationAction, type ObservationLibrary } from "./impact-observation-protocol";
import { isCapabilityAction, type CapabilityAction, type CapabilityPaths, type CapabilityPin,
  type CapabilityPreview, type CapabilitySnapshot } from "./impact-capability-protocol";

export type CommittedImpactSelection = {
  mode: "criterion" | "branch" | "pull-request";
  baseline: string;
  target: string;
  wording?: string;
  knowledge?: KnowledgeScope;
};

export const impactEvidenceSections = {
  direct: "Direct criterion links",
  inferred: "Inferred change paths",
  wording: "Optional wording candidates",
} as const;

export type ImpactEvidenceKind = keyof typeof impactEvidenceSections;
export type ImpactApprovalRow = { readonly file: string; readonly line: number; readonly label: string; readonly reason: string };
export type ImpactEvidenceRow = ImpactApprovalRow & { readonly kind: ImpactEvidenceKind };
export type ImpactAnalysisSnapshot = {
  readonly rows: readonly ImpactEvidenceRow[];
  readonly unresolved: readonly string[];
  readonly omittedRows: number;
  readonly omittedWarnings: number;
};

export type RuntimeLocation = {
  readonly file: string;
  readonly line: number;
} & (
  | { readonly kind: "step" | "bdd-step" }
  | { readonly kind: "assertion"; readonly outcome: "passed" | "failed" | "unknown" }
);

export type RuntimeAttempt = {
  readonly file: string;
  readonly line: number;
  readonly project: string;
  readonly projectId: string;
  readonly environment?: string;
  readonly invocation: number;
  readonly repetition: number;
  readonly attempt: number;
  readonly status: "passed" | "failed" | "timedOut" | "skipped" | "interrupted";
  readonly truncated: boolean;
  readonly locations: readonly RuntimeLocation[];
};

export type RuntimeObservations = {
  readonly environment: string;
  readonly incomplete: boolean;
  readonly attempts: readonly RuntimeAttempt[];
};

export type ImpactAction =
  | BenchmarkAction | KnowledgeAction | ObservationAction | CapabilityAction
  | { type: "ready"; instance: string }
  | { type: "analyze"; instance: string; folder: number; text: string; knowledge?: KnowledgeScope }
  | ({ type: "analyze-change"; instance: string; folder: number } & CommittedImpactSelection)
  | { type: "open"; instance: string; revision: number; index: number; target: "test" | "change" }
  | { type: "saved-runs"; instance: string }
  | { type: "close-saved-runs"; instance: string }
  | { type: "saved-run"; instance: string; id: string }
  | { type: "review"; instance: string; revision: number; indexes: number[]; traceEnvironment?: string };

type SavedRunSummary = { id: string; createdAt: number; branch: string | null; selected: number };
type SavedRunDetail = SavedRunSummary & {
  state: string;
  base: string;
  head: string;
  repositoryId: string;
  graphFingerprint: string;
  rows: readonly (ImpactApprovalRow & { kind?: ImpactEvidenceKind; selected?: boolean; outcome?: string })[];
  analysis?: Omit<ImpactAnalysisSnapshot, "rows">;
  runtime?: RuntimeObservations;
  criterion?: string;
};

export type ImpactView =
  | { type: "results"; revision: number; rows: { label: string; description: string; detail: string; available: boolean;
      testSource?: true; changedSource?: string; kind?: ImpactEvidenceKind; file?: string }[]; warnings: string[];
      change?: { base: string; head: string; criterion?: string; unresolved?: string[] }; capability?: CapabilityPin }
  | { type: "notice"; message: string }
  | { type: "saved-runs"; runs: SavedRunSummary[]; story?: string }
  | { type: "saved-run"; run: SavedRunDetail | undefined }
  | { type: "benchmark"; revision: number; result: BenchmarkView }
  | { type: "knowledge"; folder: number; view: KnowledgeView }
  | { type: "observation-library"; folder: number; library?: ObservationLibrary; message?: string; clear?: true }
  | { type: "observation-exported"; message: string }
  | { type: "capability-path"; revision: number; index: number; path: CapabilityPaths | undefined; message?: string }
  | { type: "capability-preview"; revision: number; preview?: CapabilityPreview; message?: string }
  | { type: "capability-exported"; revision: number; message: string }
  | { type: "capability-reopened"; folder: number; snapshot?: CapabilitySnapshot; message?: string }
  | { type: "idle" };

export const impactTextLimit = 2048;
export const impactRefLimit = 256;
export const runtimeEnvironmentLimit = 80;

export function validTraceEnvironment(value: unknown): value is string {
  return nonEmptyText(value, runtimeEnvironmentLimit) && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
}

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isImpactAction(value: unknown): value is ImpactAction {
  if (!record(value) || !nonEmptyText(value["instance"], WEBVIEW_SESSION_LIMIT)) {return false;}
  if (typeof value["type"] === "string" && value["type"].startsWith("knowledge-")) {return isKnowledgeAction(value);}
  if (typeof value["type"] === "string" && value["type"].startsWith("observation-")) {return isObservationAction(value);}
  if (typeof value["type"] === "string" && value["type"].startsWith("capability-")) {return isCapabilityAction(value, validKnowledgeScope);}
  if (value["type"] === "ready" || value["type"] === "saved-runs" || value["type"] === "close-saved-runs") {
    return exact(value, ["type", "instance"]);
  }
  if (value["type"] === "saved-run") {return exact(value, ["type", "instance", "id"]) && nonEmptyText(value["id"], WEBVIEW_SESSION_LIMIT);}
  if (value["type"] === "analyze") {
    return exactOrOptional(value, ["type", "instance", "folder", "text"], ["knowledge"]) && index(value["folder"]) &&
      nonEmptyText(value["text"], impactTextLimit) && !!value["text"].trim() &&
      (value["knowledge"] === undefined || validKnowledgeScope(value["knowledge"]));
  }
  if (value["type"] === "analyze-change") {
    const { mode, baseline, target, wording, knowledge } = value;
    return exactOrOptional(value, ["type", "instance", "folder", "mode", "baseline", "target"], ["wording", "knowledge"]) && index(value["folder"]) &&
      (mode === "criterion" || mode === "branch" || mode === "pull-request") &&
      nonEmptyText(baseline, impactRefLimit) && baseline === baseline.trim() &&
      nonEmptyText(target, impactRefLimit) && target === target.trim() &&
      (wording === undefined || (mode === "criterion" && nonEmptyText(wording, impactTextLimit) && !!wording.trim())) &&
      (knowledge === undefined || (mode === "criterion" && validKnowledgeScope(knowledge)));
  }
  if (value["type"] === "open") {
    return exact(value, ["type", "instance", "revision", "index", "target"]) && index(value["revision"]) && index(value["index"]) &&
      (value["target"] === "test" || value["target"] === "change");
  }
  if (value["type"] === "benchmark") {
    return exactOrOptional(value, ["type", "instance", "revision", "environment"], ["history"]) && index(value["revision"]) &&
      validTraceEnvironment(value["environment"]) &&
      (value["history"] === undefined || nonEmptyText(value["history"], 512));
  }
  const indexes = value["indexes"];
  return value["type"] === "review" && exactOrOptional(value, ["type", "instance", "revision", "indexes"], ["traceEnvironment"]) &&
    (value["traceEnvironment"] === undefined || validTraceEnvironment(value["traceEnvironment"])) &&
    index(value["revision"]) && Array.isArray(indexes) && indexes.length > 0 && indexes.length <= 50_000 &&
    indexes.every(index) && new Set(indexes).size === indexes.length;
}
