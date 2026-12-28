import { createHash } from "node:crypto";
import * as path from "node:path";
import { RemoteOutcomeUnknownError } from "../core/workspace-trust";
import { EVIDENCE_MAX_TOTAL_BYTES } from "../traceability/evidence-resolution";
import type { AttachmentSnapshot } from "../traceability/attachment-spool";
import { attachmentUploadNotes } from "../traceability/publish-flow";
import { attachmentUploadLimit, fetchJiraAttachmentMeta, uploadJiraAttachments } from "../xray/jira-attachments";
import { JiraAccessError } from "../xray/jira-project-search";
import { defectText, type CapturedFailure, type DefectHistory, type DefectReport } from "./defect-history";
import { readDefectFile, type DefectFile } from "./defect-evidence";
import { createJiraBug, defectIssueKey, jiraIssueId, normalizeJiraBugDraft, verifyDefectIssue, type DefectJiraConnection } from "./jira-defects";
import { registerTrackedDefect } from "./jira-defect-tracking";
import type { DefectTrackingScope } from "./defect-tracking-scope";
import { projectFromKey } from "../xray/xray-adapter";

export function failureFiles(failure: CapturedFailure): readonly DefectFile[] {
  return [...failure.evidence, ...failure.draft?.added ?? []];
}

export function selectedFiles(failure: CapturedFailure, evidenceIds?: readonly string[]): DefectFile[] {
  return failureFiles(failure).filter(({ id }) =>
    (evidenceIds ? evidenceIds.includes(id) : !failure.draft?.skipped?.includes(id)));
}

interface ReportTarget {
  readonly runId: string;
  readonly failure: CapturedFailure;
  readonly evidenceIds?: readonly string[] | undefined;
  readonly issue?: string | undefined;
  readonly issueId?: string | undefined;
}

export class DefectReports {
  private readonly creating = new Set<string>();

  constructor(private readonly history: DefectHistory) {}

  public isCreating(failureId: string): boolean {return this.creating.has(failureId);}

  public async submit(
    connection: DefectJiraConnection,
    target: ReportTarget,
    action: "create" | "link" | "attach" | "share" | "contribute",
    defaultProject: string,
    scope?: DefectTrackingScope,
  ): Promise<string> {
    const { failure } = target;
    const { site } = connection;
    let report = failure.report;
    if (report && report.site !== site) {throw new Error(`Connect to ${report.site} to update this defect.`);}
    if (report?.id !== undefined && !jiraIssueId(report.id)) {
      throw new Error("The saved Jira issue ID is invalid. Open the saved issue in Jira to update it.");
    }
    if (action === "create") {
      if (report) {throw new Error("Check the existing Jira association for this failure.");}
      const draft = normalizeJiraBugDraft({
        ...defectText(failure, this.history.template),
        project: failure.draft?.project ?? defaultProject,
        priority: failure.draft?.priority ?? "",
      });
      connection.signal.throwIfAborted();
      await this.reserveCreate(target, site);
      if (connection.signal.aborted) {
        await this.setReport(target, undefined);
        connection.signal.throwIfAborted();
      }
      let receipt: Awaited<ReturnType<typeof createJiraBug>>;
      this.creating.add(failure.id);
      try {
        receipt = await createJiraBug(connection, draft);
      } catch (error) {
        if (error instanceof JiraAccessError) {await this.setReport(target, undefined);}
        if (error instanceof RemoteOutcomeUnknownError) {
          throw new Error("Jira may have created this bug. Check Jira and use Link existing to recover the association. " +
            "If Jira shows no bug, release this failure to create it again.");
        }
        throw error;
      } finally {
        this.creating.delete(failure.id);
      }
      const tracking = scope?.projects.includes(draft.project) ? { suite: scope.suite, pending: true } : undefined;
      report = { site, ...receipt, kind: "created", tracking };
      await this.setReport(target, report);
    } else if (action === "link" || action === "contribute") {
      if ((action === "contribute" || target.issueId !== undefined) && !jiraIssueId(target.issueId)) {
        throw new Error("Jira could not confirm the selected issue.");
      }
      if (report?.key && report.key !== target.issue) {throw new Error("This failure already has a Jira issue.");}
      const key = defectIssueKey(target.issue ?? failure.draft?.issue ?? "");
      if (!key) {throw new Error("Enter an existing Jira issue key.");}
      const receipt = await verifyDefectIssue(connection, target.issueId ?? report?.id ?? key);
      if (target.issueId && receipt.id !== target.issueId) {throw new Error("Jira did not confirm the selected issue.");}
      if (action === "contribute" && !scope?.projects.includes(projectFromKey(receipt.key))) {
        throw new Error("This issue is outside the configured tracking projects.");
      }
      if (action === "contribute" && receipt.key !== target.issue) {
        throw new Error("Jira did not confirm the selected issue.");
      }
      report = { ...report, site, ...receipt, kind: report?.kind === "created" ? "created" : "linked",
        tracking: action === "contribute" && scope ? { suite: scope.suite, pending: true } : report?.tracking };
      await this.setReport(target, report);
    }
    if (!report?.key) {throw new Error("Create or link a Jira issue first.");}
    if (scope && (action === "share" || action === "contribute" || (action === "create" && report.tracking?.pending))) {
      if (action === "share") {
        if (!report.id && !scope.projects.includes(projectFromKey(report.key))) {
          throw new Error("This issue is outside the configured tracking projects.");
        }
        report = { ...report, tracking: { suite: scope.suite, pending: true } };
        await this.setReport(target, report);
      }
      const shared = await this.share(connection, target, scope, report);
      if (typeof shared === "string") {return shared;}
      report = shared;
      if (action === "share") {return `Tracking confirmed for ${report.key}.`;}
    }
    const key = report.key;
    if (!key) {throw new Error("Jira did not confirm the issue key.");}
    return this.attach(connection, target, report, key);
  }

  private async share(
    connection: DefectJiraConnection, target: ReportTarget, scope: DefectTrackingScope, report: DefectReport,
  ): Promise<DefectReport | string> {
    const identity = target.failure.teamCase?.suite === scope.suite ? target.failure.teamCase.identity : undefined;
    try {
      const issue = await registerTrackedDefect(connection, scope, report.id ?? report.key ?? "", identity,
        target.issueId ? target.issue : undefined);
      const confirmed = { ...report, id: issue.id, key: issue.key, tracking: { suite: scope.suite, pending: false } };
      await this.setReport(target, confirmed);
      return confirmed;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Check access to the Jira Labels field.";
      return `${report.kind === "created" ? "Created" : "Linked"} ${report.key} · Tracking pending. ${reason}`;
    }
  }

  private reserveCreate(target: ReportTarget, site: string): Promise<void> {
    return this.history.editFailure(target.runId, target.failure.id, (current) => {
      if (current.report) {throw new Error("This failure already has a Jira association or a create request to check.");}
      return { ...current, report: { site, kind: "creating" } };
    });
  }

  /** Resolves to whether a Create was still unconfirmed and is now cleared. */
  public async releaseCreate(runId: string, failureId: string): Promise<boolean> {
    let released = false;
    await this.history.editFailure(runId, failureId, (current) => {
      if (current.report?.kind !== "creating") {return current;}
      released = true;
      return { ...current, report: undefined };
    });
    return released;
  }

  private setReport(target: ReportTarget, report: DefectReport | undefined): Promise<void> {
    return this.history.editFailure(target.runId, target.failure.id, (current) => ({ ...current, report }));
  }

  private async attach(
    connection: DefectJiraConnection, target: ReportTarget, report: DefectReport, issueKey: string
  ): Promise<string> {
    const heading = `${report.kind === "created" ? "Created" : "Linked"} ${issueKey}.`;
    if (report.attachmentInFlight) {
      report = {
        ...report, attachmentInFlight: undefined,
        uncertainAttachments: [...report.uncertainAttachments ?? [], report.attachmentInFlight],
      };
      await this.setReport(target, report);
    }
    const files = selectedFiles(target.failure, target.evidenceIds).filter(({ id }) =>
      !report.attached?.includes(id) && !report.uncertainAttachments?.includes(id));
    const pending = report.uncertainAttachments?.length ? " Check Jira for files with unknown upload outcomes." : "";
    if (!files.length) {return heading + pending;}
    if (files.reduce((total, file) => total + file.size, 0) > EVIDENCE_MAX_TOTAL_BYTES) {
      return `${heading} Select up to 25 MB of files, then choose Attach selected.`;
    }
    const { signal } = connection;
    const meta = await fetchJiraAttachmentMeta(connection);
    const uploadLimit = attachmentUploadLimit(meta);
    const snapshots: AttachmentSnapshot[] = [];
    const buffers = new Map<string, Buffer<ArrayBuffer>>();
    const notes: string[] = [];
    for (const file of files) {
      signal.throwIfAborted();
      const data = await readDefectFile(file, uploadLimit, signal).catch(() => undefined);
      if (!data) {notes.push("A selected file was unavailable or exceeds the Jira upload limit."); continue;}
      const snapshot = {
        ref: file.id, name: path.basename(file.file), size: data.length,
        sha256: createHash("sha256").update(data).digest("hex"), createdAt: Date.now(),
      };
      snapshots.push(snapshot);
      buffers.set(snapshot.ref, Buffer.from(data));
    }
    if (!snapshots.length) {return [heading + pending, ...new Set(notes)].join(" ");}
    const result = await uploadJiraAttachments({
      ...connection, issueKey: report.tracking && report.id ? report.id : issueKey, files: snapshots, meta,
      spool: {
        openSnapshot: ({ ref }) => {
          const bytes = buffers.get(ref);
          if (!bytes) {return Promise.reject(new Error("This attachment is no longer available."));}
          return Promise.resolve({ async *chunks() {yield Promise.resolve(bytes);}, close: () => Promise.resolve() });
        },
        discard: (entries) => entries.filter(({ ref }) => buffers.delete(ref)).length,
      },
      reserveRetry: async ({ ref }) => {
        report = { ...report, attachmentInFlight: ref };
        await this.setReport(target, report);
        const settle = async (outcome: "confirmed" | "failed" | "unknown"): Promise<void> => {
          const updated = { ...report, attachmentInFlight: undefined };
          if (outcome === "confirmed") {updated.attached = [...report.attached ?? [], ref];}
          if (outcome === "unknown") {updated.uncertainAttachments = [...report.uncertainAttachments ?? [], ref];}
          await this.setReport(target, updated);
          report = updated;
        };
        return { restore: () => settle("failed"), unrecoverable: () => settle("failed"),
          confirm: () => settle("confirmed"), uncertain: () => settle("unknown") };
      },
    });
    notes.push(...attachmentUploadNotes(result));
    if (result.failed.length || result.cancelled.length) {notes.push("Retry remaining files with Attach selected.");}
    return [heading + pending, result.uploaded.length ? `Uploaded ${result.uploaded.length} selected file(s).` : "", ...new Set(notes)]
      .filter(Boolean).join(" ");
  }
}
