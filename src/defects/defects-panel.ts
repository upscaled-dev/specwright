import * as path from "node:path";
import * as vscode from "vscode";
import type { PrivilegedOperation, WorkspaceTrust } from "../core/workspace-trust";
import type { ExtensionConfig } from "../core/extension-config";
import { EVIDENCE_MAX_FILE_BYTES, EVIDENCE_MAX_TOTAL_BYTES } from "../traceability/evidence-resolution";
import type { Logger } from "../utils/logger";
import { createNonce } from "../utils/webview";
import { DEFECT_ATTACHMENT_LIMIT, defectSubmissionId, parseDefectsClientMessage, type DefectsClientMessage, type DefectsHostMessage } from "../webview/defects-protocol";
import type { XrayCredentialStore } from "../xray/xray-credential-store";
import { captureDefectFile, exportDefectDraft, readDefectFile, screenshotType, usableDefectFile } from "./defect-evidence";
import { defectRunRows, defectSourceLabel, defectText, type CapturedFailure, type DefectHistory } from "./defect-history";
import { DefectReports, failureFiles, selectedFiles } from "./defect-reports";
import { renderDefectsDocument } from "./defects-document";
import { jiraCloudSite, type DefectJiraConnection } from "./jira-defects";
import { DefectsTeamPanel } from "./defects-team-panel";
import { jiraConnectionSite, noRedirect, onDidSaveJiraConnection, setupJiraConnection } from "./jira-connection-setup";
import type { ExecutionGateway } from "../core/run-contracts";
import type { DefectCases } from "./defect-cases";
import { locateDefectFailure, openDefectSource, type FailureTarget } from "./defect-navigation";

const VIEW_TYPE = "playwrightBddRunner.defects";
const DRAFT_QUIET_MS = 250;
const UNSAVED_DRAFT = "Could not save Defects draft changes. The edits are still in this window. Retry the action to save them.";
const RUN_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
type DraftEdit = Extract<DefectsClientMessage, { type: "edit" }>;
type DraftEdits = Map<string, DraftEdit>;

export class DefectsPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private connectedSite: string | undefined;
  private connectionRefresh = 0;
  private readonly reports: DefectReports;
  private readonly team: DefectsTeamPanel;
  private teamSession: PrivilegedOperation | undefined;
  private closedTracking = Promise.resolve();
  private changingJira = false;
  private readonly assets: vscode.Uri;
  private readonly disposables: vscode.Disposable[] = [];
  private pending = Promise.resolve();
  private writing = Promise.resolve();
  private disposing: Promise<void> | undefined;
  private lifetime = new AbortController();
  private selected: { runId: string; failureId: string } | undefined;
  private requested: FailureTarget | string | undefined;
  private stagedEdits: DraftEdits = new Map();
  private failedEdits: DraftEdits = new Map();
  private readonly unsavedEdits: DraftEdits = new Map();
  private editTimer: ReturnType<typeof setTimeout> | undefined;
  private editRevision = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly history: DefectHistory,
    private readonly credentials: XrayCredentialStore,
    private readonly trust: WorkspaceTrust,
    private readonly config: ExtensionConfig,
    private readonly logger: Logger,
    readCases: (signal: AbortSignal) => Promise<DefectCases | undefined> = () => Promise.resolve(undefined),
    verification?: { readonly gateway: ExecutionGateway; readonly environment: (file: string) => string | undefined },
  ) {
    this.assets = vscode.Uri.joinPath(context.extensionUri, "dist");
    this.reports = new DefectReports(history);
    this.team = new DefectsTeamPanel(context.workspaceState, config, history, (message) => this.post(message), readCases,
      verification && { ...verification, trust });
    this.disposables.push(
      history.onDidChange((change) => {
        this.postState();
        if (change === "recorded" && this.ready) {this.enqueue(() => this.refreshSelected(), this.lifetime.signal);}
      }),
      credentials.onDidChange(() => {
        if (!this.changingJira) {this.refreshConnection(true).catch((error: unknown) => this.connectionError(error));}
      }),
      onDidSaveJiraConnection(() => {
        if (!this.changingJira) {this.refreshConnection(true).catch((error: unknown) => this.connectionError(error));}
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.refreshConnection().then(() => this.refreshSelected()).catch(() => undefined);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("playwrightBddRunner.xray.siteUrl") ||
          event.affectsConfiguration("playwrightBddRunner.defects.suiteId") ||
          event.affectsConfiguration("playwrightBddRunner.defects.projects")) {
          this.refreshConnection(true).catch((error: unknown) => this.connectionError(error));
        }
      }),
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: (panel) => {
          if (this.panel) {panel.dispose();}
          else {this.bind(panel);}
          return Promise.resolve();
        },
      }),
    );
  }

  public dispose(): Promise<void> {
    if (this.disposing) {return this.disposing;}
    this.lifetime.abort();
    this.panel?.dispose();
    this.stopEditTimer();
    for (const disposable of this.disposables) {disposable.dispose();}
    const drafts = this.flushClosed().catch(() => {
      this.logger.warn("Could not save pending Defects drafts during shutdown.");
    });
    this.disposing = Promise.all([drafts, this.closedTracking]).then(() => undefined);
    return this.disposing;
  }

  public open(item?: unknown): void {
    if (item !== undefined) {this.requested = locateDefectFailure(this.history.list(), item);}
    if (this.panel) {this.panel.reveal(); this.team.refresh();}
    else {
      this.bind(vscode.window.createWebviewPanel(VIEW_TYPE, "Defects", vscode.ViewColumn.Active, {
        enableScripts: true, localResourceRoots: [this.assets], retainContextWhenHidden: true,
      }));
    }
    this.focusRequested();
  }

  private focusRequested(): void {
    if (!this.ready || this.requested === undefined) {return;}
    if (typeof this.requested === "string") {this.post({ type: "status", text: this.requested, busy: false });}
    else {this.post({ type: "focus", ...this.requested });}
    this.requested = undefined;
  }

  private bind(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    this.lifetime = new AbortController();
    this.ready = false;
    this.selected = undefined;
    this.team.bind();
    this.editRevision = 0;
    panel.webview.options = { enableScripts: true, localResourceRoots: [this.assets] };
    panel.iconPath = new vscode.ThemeIcon("bug");
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      if (this.panel !== panel) {return;}
      const message = parseDefectsClientMessage(raw);
      if (!message) {
        const submissionId = defectSubmissionId(raw);
        if (submissionId) {
          this.post({ type: "status", text: "Review the defect details and try again.", busy: false });
          this.post({ type: "settled", submissionId });
        }
        return;
      }
      const signal = this.lifetime.signal;
      if (message.type === "edit") {this.queueEdit(message, signal);}
      else if (message.type === "releaseCreate" && this.reports.isCreating(message.failureId)) {
        // Queued, this would wait for the Create and then ask about an outcome the user has not seen yet.
        this.post({ type: "status", text: "Create is still running for this failure. Wait for it to finish before releasing it.", busy: false });
      } else {
        const edits = this.takeEdits();
        this.enqueue(async () => {
          try {
            let saveFailed = false;
            try {
              await this.writeEdits(edits);
            } catch (error) {
              if (message.type !== "ready" && message.type !== "select" && message.type !== "remove" &&
                message.type !== "removeRuns" && message.type !== "removeUnreadable") {
                throw error;
              }
              saveFailed = true;
            }
            if (!signal.aborted) {await this.receive(message, signal);}
            if (saveFailed && !signal.aborted) {this.post({ type: "status", text: UNSAVED_DRAFT, busy: false });}
          } finally {
            if ("submissionId" in message && !signal.aborted) {
              this.post({ type: "settled", submissionId: message.submissionId });
            }
          }
        }, signal);
      }
    });
    panel.onDidDispose(() => {
      this.lifetime.abort();
      subscription.dispose();
      this.panel = undefined;
      this.ready = false;
      this.closedTracking = this.team.reset(false).then(() => this.team.settled()).catch((error: unknown) => {
        this.logger.warn(error instanceof Error ? error.message : "Could not save the Jira tracking cache.");
        Promise.resolve(vscode.window.showWarningMessage("Could not finish saving or clearing the Jira tracking cache.")).catch(() => undefined);
      });
      this.teamSession?.dispose();
      this.teamSession = undefined;
      this.stopEditTimer();
      this.flushClosed().catch(() => {Promise.resolve(vscode.window.showWarningMessage(UNSAVED_DRAFT)).catch(() => undefined);});
    });
    const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.assets, "defects.js"));
    panel.webview.html = renderDefectsDocument(script.toString(), createNonce());
  }

  private queueEdit(message: DraftEdit, signal: AbortSignal): void {
    if (!this.ready) {return;}
    const key = `${message.runId}/${message.failureId}/${message.field}`;
    this.editRevision = Math.max(this.editRevision, message.revision);
    this.stagedEdits.set(key, message);
    this.unsavedEdits.set(key, message);
    this.protectDrafts();
    this.stopEditTimer();
    this.editTimer = setTimeout(() => {
      const edits = this.takeEdits();
      this.enqueue(() => this.writeEdits(edits), signal);
    }, DRAFT_QUIET_MS);
  }

  private stopEditTimer(): void {
    clearTimeout(this.editTimer);
    this.editTimer = undefined;
  }

  private takeEdits(): DraftEdits {
    this.stopEditTimer();
    const edits = this.stagedEdits;
    this.stagedEdits = new Map();
    return edits;
  }

  private flushClosed(): Promise<void> {
    this.takeEdits();
    return this.writeEdits(new Map(this.unsavedEdits), true);
  }

  private writeEdits(edits: DraftEdits, closing = false): Promise<void> {
    const write = this.writing.then(async () => {
      const batch = new Map([...this.failedEdits, ...edits]);
      if (closing) {
        for (const [key, edit] of batch) {
          if (this.unsavedEdits.get(key) !== edit) {batch.delete(key);}
        }
      }
      if (!batch.size) {return;}
      try {
        await this.history.editFields([...batch.values()]);
      } catch {
        this.failedEdits = batch;
        throw new Error(UNSAVED_DRAFT);
      }
      this.failedEdits.clear();
      for (const [key, edit] of batch) {
        if (this.unsavedEdits.get(key) === edit) {this.unsavedEdits.delete(key);}
      }
      this.protectDrafts();
    });
    this.writing = write.catch(() => undefined);
    return write;
  }

  private protectDrafts(): void {
    this.history.protectUnsavedDrafts([...this.unsavedEdits.values()].map(({ runId }) => runId));
  }

  private enqueue(action: () => Promise<void>, signal: AbortSignal): void {
    this.pending = this.pending.then(async () => {
      if (!signal.aborted) {await action();}
    }).catch((error: unknown) => {
      if (!signal.aborted) {this.post({ type: "status", text: error instanceof Error ? error.message : "Defects could not finish the action.", busy: false });}
    });
  }

  private post(message: DefectsHostMessage): void {
    if (this.ready) {Promise.resolve(this.panel?.webview.postMessage(message)).catch(() => undefined);}
  }

  private postState(): void {
    if (!this.ready) {return;}
    this.post({
      type: "state", runs: defectRunRows(this.history.list()),
      hasUnreadableRuns: this.history.hasUnreadableRuns,
      site: this.connectedSite, trusted: this.trust.available, retentionNotice: this.history.retentionNotice,
    });
  }

  private async refreshConnection(reset = false): Promise<void> {
    const revision = ++this.connectionRefresh;
    if (reset) {await this.resetTeamConnection();}
    if (!this.ready) {return;}
    const signal = this.lifetime.signal;
    const connection = await this.readConnection().catch(() => undefined);
    if (revision !== this.connectionRefresh || signal.aborted) {return;}
    this.connectedSite = connection?.site;
    this.postState();
    if (connection && this.team.scope && !this.teamSession) {
      this.teamSession = this.trust.begin(signal);
      this.team.connect({ ...connection, logger: this.logger, signal: this.teamSession.signal, fetchImpl: noRedirect });
      const selected = this.selected;
      const failure = selected && this.failure(selected.runId, selected.failureId);
      if (selected && failure) {this.team.select(selected, failure);}
    }
  }

  private resetTeamConnection(): Promise<void> {
    if (this.team.scope || this.teamSession) {this.connectedSite = undefined;}
    const reset = this.team.reset(true);
    this.teamSession?.dispose();
    this.teamSession = undefined;
    this.postState();
    return reset;
  }

  private connectionError(error: unknown): void {
    this.post({ type: "status", text: error instanceof Error ? error.message : "Could not refresh the Jira connection.", busy: false });
  }

  private async readConnection(): Promise<Pick<DefectJiraConnection, "site" | "credentials"> | undefined> {
    if (!this.trust.available) {return undefined;}
    const site = jiraConnectionSite(this.context.workspaceState, this.config.xraySiteUrl);
    if (!site) {return undefined;}
    const credentials = await this.credentials.getJiraCredentials(site);
    return credentials ? { site, credentials } : undefined;
  }

  private async setup(signal: AbortSignal): Promise<void> {
    this.changingJira = true;
    try {
      const site = await setupJiraConnection(
        this.context.workspaceState, this.config.xraySiteUrl, this.credentials, this.logger, signal
      );
      if (site) {await this.refreshConnection(true);}
    } finally {
      this.changingJira = false;
    }
  }

  private failure(runId: string, failureId: string): CapturedFailure | undefined {
    return this.history.list().find(({ id }) => id === runId)?.failures.find(({ id }) => id === failureId);
  }

  private async showDetail(runId: string, failure: CapturedFailure): Promise<void> {
    const report = failure.report;
    const evidence = await Promise.all(failureFiles(failure).map(async (file) => {
      const unavailable = !this.trust.available || !await usableDefectFile(file);
      const submitted = report?.attached?.includes(file.id) ?? false;
      const uncertain = report?.attachmentInFlight === file.id || report?.uncertainAttachments?.includes(file.id) === true;
      return { id: file.id, name: path.basename(file.file), size: file.size, submitted, unavailable, uncertain,
        selected: !unavailable && !(failure.draft?.skipped?.includes(file.id) ?? false) };
    }));
    const current = this.failure(runId, failure.id) ?? failure;
    const draft = { ...current.draft };
    for (const edit of this.unsavedEdits.values()) {
      if (edit.runId === runId && edit.failureId === failure.id) {Object.assign(draft, { [edit.field]: edit.value });}
    }
    this.post({ type: "detail", detail: {
      ...defectText({ ...current, draft }, this.history.template),
      offerDescriptionExample: draft.description === undefined && current.report === undefined,
      runId, failureId: failure.id, editRevision: this.editRevision, fields: { mode: draft.mode ?? "create",
        project: draft.project ?? this.defaultProject(), priority: draft.priority ?? "", issue: draft.issue ?? "" },
      name: failure.name, project: failure.project, environment: failure.environment, attempt: failure.attempt,
      error: failure.error, failedStep: failure.failedStep,
      ...(failure.sourceColumn === undefined ? {} : { playwright: true }),
      source: defectSourceLabel(failure),
      evidence, report,
    } });
  }

  private async receive(message: Exclude<DefectsClientMessage, DraftEdit>, signal: AbortSignal): Promise<void> {
    if (message.type === "ready") {
      this.ready = true;
      this.team.ready();
      this.postState();
      this.focusRequested();
      await this.refreshConnection();
      return;
    }
    if (!this.ready) {return;}
    if (await this.team.receive(message, signal)) {return;}
    if (message.type === "disconnect") {
      this.trust.require();
      const site = this.connectedSite;
      if (!site) {return;}
      this.connectedSite = undefined;
      this.connectionRefresh += 1;
      this.changingJira = true;
      try {
        const results = await Promise.allSettled([this.resetTeamConnection(), this.credentials.clearJiraCredentials(site)]);
        const failed = results.find((result) => result.status === "rejected");
        if (failed) {
          if (!signal.aborted) {await this.refreshConnection().catch(() => undefined);}
          throw failed.reason;
        }
      } finally {
        this.changingJira = false;
      }
      if (!signal.aborted) {this.post({ type: "status", text: "Disconnected from Jira.", busy: false });}
      return;
    }
    if (message.type === "setup") {
      await this.runStatus(signal, "Connecting to Jira Cloud…", async () => {
        await this.trust.run((trustedSignal) => this.setup(trustedSignal), signal);
        return this.connectedSite ? `Connected to ${this.connectedSite}.` : "";
      });
      return;
    }
    if (message.type === "template") {this.post({ type: "template", text: this.history.template }); return;}
    if (message.type === "saveTemplate") {
      await this.history.setTemplate(message.text);
      await this.refreshSelected();
      return;
    }
    if (message.type === "pin") {await this.history.pin(message.runId); return;}
    if (message.type === "removeUnreadable") {
      if (!this.history.hasUnreadableRuns) {return;}
      const confirmation = await vscode.window.showWarningMessage(
        "Remove all unreadable runs from Defects?",
        { modal: true, detail: "These local records may include drafts or pending Jira actions. Check Jira first. Readable runs, files, and Jira issues stay in place." },
        "Remove"
      );
      if (confirmation === "Remove" && !signal.aborted) {
        await this.history.removeUnreadable();
        this.post({ type: "status", text: "Removed unreadable runs.", busy: false });
      }
      return;
    }
    if (message.type === "remove" || message.type === "removeRuns") {
      const ids = message.type === "removeRuns" ? message.runIds : [message.runId];
      const runs = defectRunRows(this.history.list().filter(({ id }) => ids.includes(id)));
      const [first] = runs;
      if (!first) {return;}
      const confirmation = await vscode.window.showWarningMessage(
        runs.length === 1 ? `Remove “${first.name}” from Defects?` : `Remove ${runs.length} runs from Defects?`,
        { modal: true, detail: `This removes the selected local review records and drafts. Test results, files, and Jira issues stay in place. Check Jira first if any remote action is still pending.\n\n${runs.map(({ name, createdAt }) => `${name} · ${RUN_TIME.format(createdAt)}`).join("\n")}` },
        "Remove"
      );
      if (confirmation === "Remove" && !signal.aborted) {await this.history.remove(runs.map(({ id }) => id));}
      return;
    }
    if (!("runId" in message && "failureId" in message)) {return;}
    const failure = this.failure(message.runId, message.failureId);
    if (!failure) {return;}
    if (message.type === "select") {
      this.selected = message;
      await this.showDetail(message.runId, failure);
      this.team.select(message, failure);
    } else if (message.type === "toggle") {
      await this.toggleEvidence(message.runId, failure, message.evidenceId, message.selected);
    } else if (message.type === "preview") {
      await this.trust.run((trustedSignal) => this.preview(failure, message.evidenceId, trustedSignal), signal);
    } else if (message.type === "add") {
      await this.trust.run((trustedSignal) => this.addFiles(message.runId, failure, trustedSignal), signal);
    } else if (message.type === "copy") {
      await vscode.env.clipboard.writeText(this.markdown(failure));
      this.post({ type: "status", text: "Copied the defect draft.", busy: false });
    } else if (message.type === "export") {
      await this.runStatus(signal, "Exporting the defect draft…", () =>
        this.trust.run((trustedSignal) => this.export(failure, message.evidenceIds, trustedSignal), signal));
    } else if (message.type === "source") {
      await openDefectSource(failure, this.trust);
    } else if (message.type === "openIssue") {
      await this.openIssue(failure);
    } else if (message.type === "keepLocal") {
      await this.history.editFailure(message.runId, failure.id, (current) => {
        if (!current.report?.tracking?.pending) {return current;}
        return { ...current, report: { ...current.report, tracking: undefined } };
      });
      await this.refreshSelected();
    } else if (message.type === "releaseCreate") {
      await this.releaseCreate(message.runId, failure, signal);
    } else if ("site" in message) {
      await this.runStatus(signal, "Working with Jira Cloud…", () => this.trust.run(async (trustedSignal) => {
        this.team.admit(message.epoch);
        const trackingSignal = this.team.scope ? AbortSignal.any([trustedSignal, this.team.signal]) : trustedSignal;
        const connection = await this.readConnection();
        trackingSignal.throwIfAborted();
        if (!connection) {throw new Error("Connect Jira Cloud first.");}
        if (connection.site !== message.site) {
          await this.refreshConnection();
          throw new Error("The Jira site changed. Review the connection and try again.");
        }
        const defaultProject = this.defaultProject();
        if (message.type === "create" && message.project !== (failure.draft?.project ?? defaultProject)) {
          throw new Error("The Jira project changed. Review the project and try again.");
        }
        if (message.type === "link" && message.issue !== (failure.draft?.issue ?? "")) {
          throw new Error("The Jira issue key changed. Review the issue key and try again.");
        }
        if (message.type === "create" && !await this.team.beforeCreate(message, failure)) {return "Review associated defects before creating a separate bug.";}
        this.team.admit(message.epoch);
        const scope = this.team.scope;
        if ((message.type === "share" || message.type === "contribute") && !scope) {
          throw new Error("Configure the Defects suite and Jira projects first.");
        }
        const status = await this.reports.submit(
          { ...connection, logger: this.logger, signal: trackingSignal, fetchImpl: noRedirect },
          { runId: message.runId, failure, evidenceIds: message.evidenceIds,
            ...(message.type === "contribute" ? { issue: message.issue, issueId: this.team.contribution(message) } : {}) },
          message.type, defaultProject, scope,
        );
        if (!trackingSignal.aborted && message.type !== "attach") {this.team.refresh();}
        return status;
      }, signal));
    }
  }

  private async releaseCreate(runId: string, failure: CapturedFailure, signal: AbortSignal): Promise<void> {
    const report = failure.report;
    if (report?.kind !== "creating") {return;}
    const checked = await vscode.window.showWarningMessage(
      `Release “${failure.name}” for another Create?`,
      { modal: true, detail: `Check the original Jira site, ${report.site}, for the bug. ` +
        "If you find it, cancel and use Link existing on that site to save its issue key. Creating it again would add a duplicate." },
      "I checked Jira",
    );
    if (checked !== "I checked Jira" || signal.aborted) {return;}
    const released = await this.reports.releaseCreate(runId, failure.id);
    await this.refreshSelected();
    if (released) {this.post({ type: "status", text: "Previous Create reviewed. You can create this bug again.", busy: false });}
  }

  private defaultProject(): string {
    const configured = this.config.xrayDefaultProjectKey;
    const scope = this.team.scope;
    return scope?.projects.includes(configured) ? configured : scope?.projects[0] ?? configured;
  }

  private async runStatus(signal: AbortSignal, text: string, action: () => Promise<string>): Promise<void> {
    this.post({ type: "status", text, busy: true });
    try {
      const result = await action();
      if (!signal.aborted) {this.post({ type: "status", text: result, busy: false });}
    } finally {
      if (!signal.aborted) {await this.refreshSelected();}
    }
  }

  private async refreshSelected(): Promise<void> {
    const selected = this.selected;
    if (!selected) {return;}
    const failure = this.failure(selected.runId, selected.failureId);
    if (failure) {await this.showDetail(selected.runId, failure);}
  }

  private async toggleEvidence(runId: string, failure: CapturedFailure, evidenceId: string, selected: boolean): Promise<void> {
    if (!failureFiles(failure).some(({ id }) => id === evidenceId)) {return;}
    await this.history.editFailure(runId, failure.id, (current) => {
      const skipped = new Set(current.draft?.skipped);
      if (selected) {skipped.delete(evidenceId);}
      else {skipped.add(evidenceId);}
      return { ...current, draft: { ...current.draft, skipped: [...skipped] } };
    });
    await this.refreshSelected();
  }

  private async preview(failure: CapturedFailure, evidenceId: string, signal: AbortSignal): Promise<void> {
    const file = failureFiles(failure).find(({ id }) => id === evidenceId);
    const extension = path.extname(file?.file ?? "").toLowerCase();
    const textual = [".txt", ".log", ".json", ".md", ".csv"].includes(extension);
    const previewable = textual || [".png", ".jpg", ".jpeg", ".webm"].includes(extension);
    const data = file && previewable
      ? await readDefectFile(file, EVIDENCE_MAX_FILE_BYTES, signal).catch(() => undefined) : undefined;
    const mime = file && data ? screenshotType(file.file, data) : undefined;
    const image = data && mime ? `data:${mime};base64,${data.toString("base64")}` : undefined;
    const video = extension === ".webm" && data?.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))
      ? `data:video/webm;base64,${data.toString("base64")}` : undefined;
    const text = textual ? data?.subarray(0, 20_000).toString("utf8") : undefined;
    this.post({ type: "preview", failureId: failure.id, evidenceId, image, video, text });
  }

  private async addFiles(runId: string, failure: CapturedFailure, signal: AbortSignal): Promise<void> {
    const existing = failureFiles(failure);
    const available = DEFECT_ATTACHMENT_LIMIT - existing.length;
    if (available <= 0) {throw new Error(`A defect can hold up to ${DEFECT_ATTACHMENT_LIMIT} files.`);}
    const chosen = await vscode.window.showOpenDialog({ title: "Add files to the defect", canSelectMany: true, canSelectFiles: true });
    if (!chosen) {return;}
    signal.throwIfAborted();
    const files = [...new Set(chosen.filter((uri) => uri.scheme === "file").map((uri) => uri.fsPath))];
    const added = await Promise.all(files.filter((file) => !existing.some((entry) => entry.file === file)).slice(0, available)
      .map((file) => captureDefectFile(file)));
    signal.throwIfAborted();
    const valid = added.filter((entry) => entry !== undefined);
    if (valid.length) {
      await this.history.editFailure(runId, failure.id, (current) => ({
        ...current, draft: { ...current.draft, added: [...current.draft?.added ?? [], ...valid] },
      }));
      await this.refreshSelected();
    }
    if (valid.length < chosen.length) {
      this.post({ type: "status", text: "Some files were already selected, unavailable, or exceeded the file limits.", busy: false });
    }
  }

  private markdown(failure: CapturedFailure): string {
    const { summary, description } = defectText(failure, this.history.template);
    return `# ${summary}\n\n${description}\n`;
  }

  private async export(failure: CapturedFailure, evidenceIds: readonly string[], signal: AbortSignal): Promise<string> {
    const files = selectedFiles(failure, evidenceIds);
    if (files.reduce((total, file) => total + file.size, 0) > EVIDENCE_MAX_TOTAL_BYTES) {
      throw new Error("Select up to 25 MB of files to export.");
    }
    const [destination] = await vscode.window.showOpenDialog({
      title: "Choose a folder for the defect export", canSelectFolders: true, canSelectFiles: false, openLabel: "Export here",
    }) ?? [];
    if (destination?.scheme !== "file") {return "";}
    return exportDefectDraft(destination.fsPath, this.markdown(failure), files, signal, this.logger);
  }

  private async openIssue(failure: CapturedFailure): Promise<void> {
    const report = failure.report;
    if (!report?.key || jiraCloudSite(report.site) !== report.site) {return;}
    await vscode.env.openExternal(vscode.Uri.parse(`https://${report.site}/browse/${encodeURIComponent(report.key)}`));
  }
}
