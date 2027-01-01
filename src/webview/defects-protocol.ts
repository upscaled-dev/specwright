import { jiraIssueId } from "./jira-issue-id";
import { boundedText } from "./protocol-validation";

export const DEFECT_TEXT_LIMIT = 24_000;
export const DEFECT_DESCRIPTION_EXAMPLE = "## Impact\nExample: Customers cannot complete checkout with a saved card.";
export const DEFECT_DESCRIPTION_LIMIT = DEFECT_TEXT_LIMIT + DEFECT_DESCRIPTION_EXAMPLE.length + 2;
export const DEFECT_SUMMARY_LIMIT = 255;
export const DEFECT_ATTACHMENT_LIMIT = 16;

export interface DefectCase {
  readonly id: string;
  readonly example?: string | undefined;
}

export interface TrackedDefect {
  readonly id: string;
  readonly key: string;
  readonly project: string;
  readonly title: string;
  readonly status: string;
  readonly done: boolean;
  readonly reporter: string;
  readonly assignee: string;
  readonly priority: string;
  readonly resolution: string;
  readonly updated: string;
  readonly cases: readonly DefectCase[];
}

export function trackedExecutionCases(issue: Pick<TrackedDefect, "cases">): readonly DefectCase[] {
  const outlines = new Set(issue.cases.filter(({ example }) => example !== undefined).map(({ id }) => id));
  return issue.cases.filter(({ id, example }) => example !== undefined || !outlines.has(id));
}

export interface TrackedDefectActivity {
  readonly text: string;
  readonly author: string;
  readonly at: string;
}

export type TrackingHealth = "disconnected" | "loading" | "ready" | "offline" | "denied" | "unavailable";

export interface TrackingState {
  readonly epoch: number;
  readonly suite: string;
  readonly projects: readonly string[];
  readonly issues: readonly TrackedDefect[];
  readonly health: TrackingHealth;
  readonly syncedAt?: number | undefined;
  readonly incomplete?: boolean | undefined;
  readonly caseNames?: readonly { readonly identity: DefectCase; readonly name: string }[] | undefined;
}

export interface FailureRow {
  readonly id: string;
  readonly name: string;
  readonly project?: string | undefined;
  readonly environment?: string | undefined;
  readonly status: "Unreported" | "Draft" | "Created" | "Linked" | "Check Jira";
  readonly key?: string | undefined;
}

export interface DefectRunRow {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly count: number;
  readonly omitted: number;
  readonly pinned: boolean;
  readonly status: "failed" | "passed" | "partial" | "cancelled";
  readonly failures: readonly FailureRow[];
}

export interface DefectEvidenceRow {
  readonly id: string;
  readonly name: string;
  readonly size?: number | undefined;
  readonly selected: boolean;
  readonly unavailable?: boolean | undefined;
  readonly submitted?: boolean | undefined;
  readonly uncertain?: boolean | undefined;
}

export interface DefectDetail {
  readonly runId: string;
  readonly failureId: string;
  readonly editRevision: number;
  readonly summary: string;
  readonly description: string;
  readonly offerDescriptionExample: boolean;
  readonly fields: {
    readonly project: string;
    readonly priority: string;
    readonly issue: string;
    readonly mode: "create" | "link";
  };
  readonly name: string;
  readonly project?: string | undefined;
  readonly environment?: string | undefined;
  readonly attempt: number;
  readonly error: string;
  readonly failedStep?: string | undefined;
  readonly playwright?: true;
  readonly source: string;
  readonly evidence: readonly DefectEvidenceRow[];
  readonly report?: {
    readonly site: string;
    readonly key?: string | undefined;
    readonly kind: "creating" | "created" | "linked";
    readonly tracking?: { readonly suite: string; readonly pending: boolean } | undefined;
  } | undefined;
}

interface VerificationContext {
  readonly project?: string | undefined;
  readonly environment?: string | undefined;
}

export type DefectVerification =
  | { readonly state: "running" | "cancelled" | "unavailable"; readonly notice: string }
  | { readonly state: "complete"; readonly caseName: string; readonly runId: string;
      readonly original?: (VerificationContext & {
        readonly name: string; readonly outcome: "failed" | "timed-out"; readonly error: string;
        readonly failedStep?: string | undefined; readonly evidence: readonly { readonly name: string; readonly unavailable: boolean }[];
      }) | undefined;
      readonly result: VerificationContext & {
        readonly outcome: "passed" | "failed" | "skipped" | "timed-out"; readonly error?: string | undefined;
        readonly failedStep?: string | undefined; readonly multipleProjects?: boolean | undefined;
        readonly mixedEnvironments?: boolean | undefined; readonly flaky: boolean;
      } };

export type DefectsHostMessage =
  | { readonly type: "state"; readonly runs: readonly DefectRunRow[]; readonly site?: string | undefined;
      readonly trusted: boolean; readonly hasUnreadableRuns?: boolean; readonly retentionNotice?: "full" | "draft-cleaned" | undefined }
  | ({ readonly type: "focus" } & Target)
  | { readonly type: "detail"; readonly detail: DefectDetail }
  | { readonly type: "tracking"; readonly tracking: TrackingState | undefined; readonly configError?: boolean }
  | { readonly type: "trackingTab"; readonly tab: "failed" | "tracked" }
  | { readonly type: "trackedDetail"; readonly epoch: number; readonly id: string; readonly issue?: TrackedDefect;
      readonly activity?: readonly TrackedDefectActivity[]; readonly notice?: string;
      readonly local?: { readonly runId: string; readonly failureId: string; readonly name: string } }
  | { readonly type: "verification"; readonly epoch: number; readonly id: string; readonly verification: DefectVerification }
  | ({ readonly type: "associated"; readonly epoch: number; readonly issues: readonly TrackedDefect[];
      readonly notice: string } & Target)
  | { readonly type: "template"; readonly text: string }
  | { readonly type: "settled"; readonly submissionId: number }
  | { readonly type: "preview"; readonly failureId: string; readonly evidenceId: string;
      readonly image?: string | undefined; readonly video?: string | undefined; readonly text?: string | undefined }
  | { readonly type: "status"; readonly text: string; readonly busy: boolean };

export type DefectField = "summary" | "description" | "project" | "priority" | "issue" | "mode";

type Target = { readonly runId: string; readonly failureId: string };
type EvidenceSelection = { readonly evidenceIds: readonly string[]; readonly submissionId: number; readonly epoch?: number | undefined };
export type DefectsClientMessage =
  | { readonly type: "ready" | "setup" | "disconnect" | "template" | "removeUnreadable" }
  | { readonly type: "trackingRefresh" }
  | { readonly type: "trackingTab"; readonly tab: "failed" | "tracked" }
  | { readonly type: "trackedIssue" | "openTrackedIssue" | "transitionIssue" | "verifyFix" | "cancelVerification";
      readonly id: string; readonly epoch: number }
  | { readonly type: "saveTemplate"; readonly text: string }
  | { readonly type: "removeRuns"; readonly runIds: readonly string[] }
  | { readonly type: "pin" | "remove"; readonly runId: string }
  | ({ readonly type: "select" | "add" | "copy" | "source" | "openIssue" | "keepLocal" | "releaseCreate" } & Target)
  | ({ readonly type: "export" } & Target & EvidenceSelection)
  | ({ readonly type: "attach"; readonly site: string } & Target & EvidenceSelection)
  | ({ readonly type: "link"; readonly site: string; readonly issue: string } & Target & EvidenceSelection)
  | ({ readonly type: "contribute"; readonly site: string; readonly issue: string; readonly issueId: string;
      readonly epoch: number } & Target & EvidenceSelection)
  | ({ readonly type: "share"; readonly site: string } & Target & EvidenceSelection)
  | ({ readonly type: "create"; readonly site: string; readonly project: string } & Target & EvidenceSelection)
  | ({ readonly type: "edit"; readonly field: DefectField; readonly value: string; readonly revision: number } & Target)
  | ({ readonly type: "preview"; readonly evidenceId: string } & Target)
  | ({ readonly type: "toggle"; readonly evidenceId: string; readonly selected: boolean } & Target);

const fieldLimits: Readonly<Record<DefectField, number>> = {
  summary: DEFECT_SUMMARY_LIMIT, description: DEFECT_DESCRIPTION_LIMIT, project: 64, priority: 100, issue: 90, mode: 6,
};

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9-]{1,60}$/.test(value);
}

export function defectSubmissionId(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) {return undefined;}
  const { type, submissionId } = value as Record<string, unknown>;
  if (type !== "create" && type !== "link" && type !== "attach" && type !== "export" && type !== "share" && type !== "contribute") {return undefined;}
  return positiveInt(submissionId) ? submissionId : undefined;
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseDefectsClientMessage(value: unknown): DefectsClientMessage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {return undefined;}
  const { type, runId, failureId, field, value: input, evidenceId, epoch, id, tab } = value as Record<string, unknown>;
  if (type === "ready" || type === "setup" || type === "disconnect" || type === "template" || type === "trackingRefresh" ||
    type === "removeUnreadable") {return { type };}
  if (type === "trackingTab") {return tab === "failed" || tab === "tracked" ? { type, tab } : undefined;}
  if (type === "trackedIssue" || type === "openTrackedIssue" || type === "transitionIssue" ||
    type === "verifyFix" || type === "cancelVerification") {
    const issueId = jiraIssueId(id);
    return issueId && positiveInt(epoch) ? { type, id: issueId, epoch } : undefined;
  }
  if (type === "saveTemplate") {
    const { text } = value as { text?: unknown };
    return boundedText(text, DEFECT_TEXT_LIMIT) ? { type, text } : undefined;
  }
  if (type === "removeRuns") {
    const { runIds } = value as { runIds?: unknown };
    return Array.isArray(runIds) && runIds.length > 0 && runIds.length <= 30 && runIds.every(isId)
      ? { type, runIds: [...new Set(runIds)] } : undefined;
  }
  if (!isId(runId)) {return undefined;}
  if (type === "pin" || type === "remove") {return { type, runId };}
  if (!isId(failureId)) {return undefined;}
  switch (type) {
    case "select": case "add": case "copy": case "source": case "openIssue": case "keepLocal": case "releaseCreate":
      return { type, runId, failureId };
    case "create": case "link": case "attach": case "export": case "share": case "contribute": {
      const { site, project, issue, issueId, evidenceIds } = value as Record<string, unknown>;
      const submissionId = defectSubmissionId(value);
      if (!submissionId || !Array.isArray(evidenceIds) || evidenceIds.length > DEFECT_ATTACHMENT_LIMIT || !evidenceIds.every(isId)) {
        return undefined;
      }
      const selection = { submissionId, evidenceIds: [...new Set(evidenceIds)], epoch: positiveInt(epoch) ? epoch : undefined };
      if (type === "export") {return { type, runId, failureId, ...selection };}
      if (!boundedText(site, 100)) {return undefined;}
      if (type === "attach" || type === "share") {return { type, runId, failureId, site, ...selection };}
      if (type === "contribute") {
        const id = jiraIssueId(issueId);
        return id && positiveInt(epoch) && boundedText(issue, fieldLimits.issue)
          ? { type, runId, failureId, site, issue, issueId: id, ...selection, epoch } : undefined;
      }
      if (type === "link") {
        return boundedText(issue, fieldLimits.issue)
          ? { type, runId, failureId, site, issue, ...selection } : undefined;
      }
      return boundedText(project, fieldLimits.project)
        ? { type, runId, failureId, site, project, ...selection } : undefined;
    }
    case "toggle": {
      const { selected } = value as Record<string, unknown>;
      return isId(evidenceId) && typeof selected === "boolean" ? { type, runId, failureId, evidenceId, selected } : undefined;
    }
    case "preview":
      return isId(evidenceId) ? { type, runId, failureId, evidenceId } : undefined;
    case "edit": {
      const { revision } = value as Record<string, unknown>;
      if (typeof field !== "string" || !Object.hasOwn(fieldLimits, field)) {return undefined;}
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) {return undefined;}
      const editable = field as DefectField;
      return boundedText(input, fieldLimits[editable]) && (editable !== "mode" || input === "create" || input === "link")
        ? { type, runId, failureId, field: editable, value: input, revision } : undefined;
    }
    default: return undefined;
  }
}
