import * as vscode from "vscode";
import type { ExtensionConfig } from "../core/extension-config";
import type { ExecutionGateway } from "../core/run-contracts";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { trackedExecutionCases, type DefectCase, type DefectVerification, type DefectsClientMessage, type DefectsHostMessage,
  type TrackedDefect } from "../webview/defects-protocol";
import type { CapturedFailure, DefectHistory } from "./defect-history";
import type { DefectCases } from "./defect-cases";
import { DefectTracking } from "./defect-tracking";
import { caseLabel, matchesDefectCase, trackingScope, type DefectTrackingScope } from "./defect-tracking-scope";
import { DefectJiraAccessError, jiraIssueId, type DefectJiraConnection } from "./jira-defects";
import { originalFailure, verifyDefectCase } from "./defect-verification";
import {
  applyDefectTransition, DefectOutsideScopeError, mergeTrackedDefects, reviewDefectTransitions,
  readTrackedDefect, searchTrackedDefects, trackedDefectDetail, type TrackedDefectSearch,
} from "./jira-defect-tracking";

const TAB = "specwright.defects.tab";
const RECEIPTS = "specwright.defects.transitions.v1";
const MAX_TRANSITIONS = 30;
const CREATE_CHECK_MS = 8_000;
const MATCH_CACHE_LIMIT = 8;
type Target = { readonly runId: string; readonly failureId: string };
type MatchSnapshot = { readonly identity: DefectCase; readonly issues: readonly TrackedDefect[] };
type TransitionReceipt = { readonly version: string; readonly destination: string; readonly resolution?: string | undefined };
type IssueMessage = Extract<DefectsClientMessage, { id: string; epoch: number }>;
type VerificationSupport = {
  readonly gateway: ExecutionGateway;
  readonly trust: WorkspaceTrust;
  readonly environment: (file: string) => string | undefined;
};
type VerificationMessage = Extract<DefectsHostMessage, { type: "verification" }>;

function matchingCase(failure: CapturedFailure, scope: DefectTrackingScope): DefectCase | undefined {
  return failure.teamCase?.suite === scope.suite ? failure.teamCase.identity : undefined;
}

function sameTarget(left: Target | undefined, right: Target): boolean {
  return left?.runId === right.runId && left.failureId === right.failureId;
}

export class DefectsTeamPanel {
  private readonly tracking: DefectTracking;
  private connection: DefectJiraConnection | undefined;
  private selected: (Target & { readonly identity?: DefectCase | undefined }) | undefined;
  private checked: { readonly target: Target; readonly known: Set<string> } | undefined;
  private associatedIssues: readonly TrackedDefect[] = [];
  private readonly matched = new Map<string, MatchSnapshot>();
  private lookupRead: AbortController | undefined;
  private explainedScan: string | undefined;
  private detailRead: { readonly id: string; readonly controller: AbortController } | undefined;
  private detailId: string | undefined;
  private refreshing: Promise<void> | undefined;
  private tab: "failed" | "tracked" = "failed";
  private verification: VerificationMessage | undefined;
  private verificationRun: AbortController | undefined;

  constructor(
    private readonly state: vscode.Memento,
    private readonly config: ExtensionConfig,
    private readonly history: DefectHistory,
    private readonly post: (message: DefectsHostMessage) => void,
    private readonly readCases: (signal: AbortSignal) => Promise<DefectCases | undefined>,
    private readonly verificationSupport?: VerificationSupport,
  ) {
    this.tracking = new DefectTracking(state, () => this.postState(), readCases);
  }

  public get scope(): DefectTrackingScope | undefined {
    return trackingScope(this.config.defectsSuiteId, this.config.defectsProjects);
  }

  public get signal(): AbortSignal {return this.tracking.signal;}

  public reset(purge: boolean): Promise<void> {
    this.connection = undefined;
    this.selected = undefined;
    this.clearReads();
    this.detailId = undefined;
    this.refreshing = undefined;
    this.verificationRun?.abort();
    this.verificationRun = undefined;
    this.verification = undefined;
    return this.tracking.reset(purge);
  }

  public settled(): Promise<void> {return this.tracking.settled();}

  public bind(): void {
    this.selected = undefined;
    this.tab = this.state.get(TAB) === "tracked" ? "tracked" : "failed";
    this.reset(false).catch(() => undefined);
  }

  public ready(): void {
    this.postState();
    if (this.scope) {this.post({ type: "trackingTab", tab: this.tab });}
  }

  public connect(connection: DefectJiraConnection): void {
    const scope = this.scope;
    if (!scope) {return;}
    this.connection = { ...connection, signal: AbortSignal.any([connection.signal, this.signal]) };
    this.tracking.connect(this.connection, scope);
    this.refresh();
  }

  public refresh(): void {
    const scope = this.scope;
    const connection = this.connection;
    if (scope && connection && !this.refreshing) {
      this.cancelDetail();
      this.cancelLookup();
      this.refreshing = this.tracking.refresh(connection, scope).then((result) => {
        if (connection.signal.aborted || this.connection !== connection) {return;}
        if (result) {
          this.reconcileMatches(result);
          const selected = this.selected;
          if (selected?.identity) {
            this.associated(selected, this.cachedMatches(scope, selected.identity),
              this.lookupRead ? "Checking Jira for associated defects…"
                : result.incomplete ? "Jira returned an incomplete list of associated defects." : "");
          }
        }
        if (this.tab === "tracked" && this.detailId) {
          this.cancelDetail();
          this.showIssue(this.detailId);
        }
      }).catch((error: unknown) => this.reportReadFailure(error, connection.signal)).finally(() => {
        if (this.connection === connection) {this.refreshing = undefined;}
      });
    }
  }

  public select(target: Target, failure: CapturedFailure): void {
    this.cancelLookup();
    const scope = this.scope;
    if (!scope) {return;}
    const selected = { ...target, identity: matchingCase(failure, scope) };
    if (!sameTarget(this.selected, target)) {
      this.checked = undefined;
      this.associatedIssues = [];
    }
    this.selected = selected;
    this.lookup(selected);
  }

  public admit(epoch: number | undefined): void {
    if (this.scope && (epoch !== this.tracking.revision || !this.tracking.writable)) {
      throw new Error("Refresh the Jira connection before sending changes.");
    }
  }

  public contribution(target: Target & { readonly issue: string; readonly issueId: string; readonly epoch: number }): string {
    this.admit(target.epoch);
    const scope = this.scope;
    const matches = this.associatedIssues.filter(({ key }) => key === target.issue);
    const [issue] = matches;
    if (!scope || !this.connection || !sameTarget(this.selected, target) || matches.length !== 1 ||
      !jiraIssueId(target.issueId) || issue?.id !== target.issueId || !scope.projects.includes(issue.project)) {
      throw new Error("Select an associated issue before linking this failure.");
    }
    return issue.id;
  }

  public async beforeCreate(target: Target, failure: CapturedFailure): Promise<boolean> {
    const connection = this.connection;
    const scope = this.scope;
    if (!scope || !connection) {return true;}
    const identity = matchingCase(failure, scope);
    if (!identity) {return true;}
    this.cancelLookup();
    const revision = this.tracking.revision;
    const known = new Set(sameTarget(this.checked?.target, target) ? this.checked?.known : []);
    try {
      const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(CREATE_CHECK_MS)]);
      const result = await searchTrackedDefects({ ...connection, signal }, scope, identity);
      connection.signal.throwIfAborted();
      this.admit(revision);
      const newlyFound = result.issues.some(({ id }) => !known.has(id));
      const confirmed = this.rememberMatches(scope, identity, result);
      this.associated(target, confirmed.issues, newlyFound
        ? "A new associated bug appeared. Choose it to share evidence, or select Create bug again for a different problem."
        : result.incomplete ? "Jira returned an incomplete list of associated defects." : "");
      return !newlyFound;
    } catch (error) {
      connection.signal.throwIfAborted();
      if (await this.tracking.denied(error)) {throw error;}
      this.admit(revision);
      this.associated(target, this.cachedMatches(scope, identity), "The associated defect check is unavailable.");
      return true;
    }
  }

  public async receive(message: DefectsClientMessage, panelSignal: AbortSignal): Promise<boolean> {
    if (message.type === "trackingRefresh") {this.refresh(); return true;}
    if (message.type === "trackingTab") {
      this.tab = message.tab;
      if (this.tab === "failed") {
        this.cancelDetail();
        if (this.selected && !this.lookupRead) {this.lookup(this.selected);}
      }
      else if (this.detailId) {this.showIssue(this.detailId);}
      await this.state.update(TAB, this.tab);
      return true;
    }
    if (!("id" in message) || !("epoch" in message)) {return false;}
    await this.issueAction(message, panelSignal);
    return true;
  }

  private async issueAction(
    message: IssueMessage, panelSignal: AbortSignal,
  ): Promise<void> {
    const scope = this.scope;
    const connection = this.connection;
    if (!scope || !connection || message.epoch !== this.tracking.revision || !jiraIssueId(message.id)) {return;}
    const issue = this.tracking.state(scope).issues.find(({ id }) => id === message.id);
    if (!issue) {return;}
    if (message.type === "trackedIssue") {this.showIssue(issue.id); return;}
    if (message.type === "openTrackedIssue") {await this.openInJira(connection.site, issue.key); return;}
    if (message.type === "verifyFix" || message.type === "cancelVerification") {
      if (this.tab !== "tracked" || this.detailId !== issue.id) {return;}
      if (message.type === "cancelVerification") {
        if (this.verification?.id === issue.id) {this.verificationRun?.abort();}
      } else {
        this.admit(message.epoch);
        this.startVerification(connection, scope, issue.id, message.epoch, panelSignal);
      }
      return;
    }
    this.admit(message.epoch);
    this.cancelDetail();
    this.post({ type: "status", text: "Reviewing Jira transitions…", busy: true });
    let status = "";
    try {
      status = await this.transition(connection, scope, issue.id);
    } catch (error) {
      if (connection.signal.aborted) {return;}
      await this.tracking.denied(error);
      this.refresh();
      throw error;
    } finally {
      if (!panelSignal.aborted) {this.post({ type: "status", text: status, busy: false });}
    }
  }

  private startVerification(
    connection: DefectJiraConnection, scope: DefectTrackingScope, id: string, epoch: number, panelSignal: AbortSignal,
  ): void {
    const support = this.verificationSupport;
    if (!support) {return;}
    const post = (verification: DefectVerification): VerificationMessage => {
      const message = { type: "verification", id, epoch, verification } satisfies VerificationMessage;
      this.post(message);
      return message;
    };
    if (this.verificationRun) {
      if (this.verification?.id !== id) {
        post({ state: "unavailable", notice: "A verification is already running." });
      }
      return;
    }
    const operation = new AbortController();
    this.verificationRun = operation;
    this.verification = post({ state: "running", notice: "Verifying fix…" });
    const callerSignal = AbortSignal.any([operation.signal, panelSignal, connection.signal]);
    support.trust.run(async (signal): Promise<DefectVerification> => {
      const issue = await readTrackedDefect({ ...connection, signal }, scope, id);
      const saved = trackedExecutionCases(issue);
      const [first] = saved;
      if (!first) {throw new Error("This issue has no exact saved case. Link a failure from the current case before verifying.");}
      const identity = saved.length === 1 ? first : (await vscode.window.showQuickPick(
        saved.map((entry) => ({ label: [entry.id, entry.example].filter(Boolean).join(" / "), entry })),
        { title: `Verify fix for ${issue.key}`, placeHolder: "Choose a saved case or example" },
      ))?.entry;
      signal.throwIfAborted();
      if (!identity || this.detailId !== id || this.tab !== "tracked") {
        return { state: "cancelled", notice: "Verification was cancelled." };
      }
      const cases = await this.readCases(signal);
      signal.throwIfAborted();
      this.admit(epoch);
      if (this.detailId !== id || this.tab !== "tracked") {return { state: "cancelled", notice: "Verification was cancelled." };}
      if (!cases || cases.incomplete) {
        throw new Error(`The current checkout could not be scanned for exact cases${cases ? ` because ${cases.incomplete}` : ""}.`);
      }
      const exact = cases.exact(identity);
      if (!exact?.sourceVersion) {
        throw new Error(`The saved case ${[identity.id, identity.example].filter(Boolean).join(" / ")} is missing or ambiguous in this checkout. Restore a unique case and example ID or link a failure from the intended case.`);
      }
      const original = originalFailure(this.history.list(), connection.site, issue, scope.suite, identity);
      return verifyDefectCase(support.gateway, { scenario: exact.scenario, sourceVersion: exact.sourceVersion },
        original, support.environment(exact.scenario.filePath), signal);
    }, callerSignal).catch(async (error: unknown): Promise<DefectVerification> => {
      if (callerSignal.aborted) {return { state: "cancelled", notice: "Verification was cancelled." };}
      await this.tracking.denied(error);
      if (error instanceof DefectOutsideScopeError || (error instanceof DefectJiraAccessError && error.status === 404)) {
        this.tracking.forget(id);
      }
      return { state: "unavailable", notice: error instanceof Error ? error.message.slice(0, 6_000) : "Could not verify the fix." };
    }).then((verification) => {
      if (this.verificationRun !== operation) {return;}
      this.verificationRun = undefined;
      if (connection.signal.aborted || panelSignal.aborted || epoch !== this.tracking.revision) {return;}
      this.verification = post(operation.signal.aborted ? { state: "cancelled", notice: "Verification was cancelled." } : verification);
    }).catch((error: unknown) => {
      if (this.verificationRun === operation) {
        this.verificationRun = undefined;
        this.verification = post({ state: "unavailable", notice: "Could not verify the fix." });
      }
      this.reportReadFailure(error, callerSignal);
    });
  }

  private postState(): void {
    const scope = this.scope;
    const tracking = scope ? this.tracking.state(scope) : undefined;
    if (tracking?.health === "denied") {this.clearReads();}
    this.post({ type: "tracking", tracking,
      configError: !scope && Boolean(this.config.defectsSuiteId || this.config.defectsProjects.length) });
    if (this.selected && !this.selected.identity && this.explainedScan !== this.tracking.blockedScan) {this.lookup(this.selected);}
  }

  private lookup(target: Target & { readonly identity?: DefectCase | undefined }): void {
    const scope = this.scope;
    if (!scope) {return;}
    const identity = target.identity;
    const connection = this.connection;
    if (!identity) {
      const reason = this.tracking.blockedScan;
      this.explainedScan = reason;
      this.associated(target, [], reason
        ? `This run has no saved case and example ID. The current checkout cannot be checked for unique IDs because ${reason}. You can link an issue by key.`
        : "This run has no unique case and example ID. You can link an issue by key.");
    } else {
      const cached = this.cachedMatches(scope, identity);
      this.associated(target, cached, connection ? "Checking Jira for associated defects…" : "Connect Jira Cloud to check for associated defects.");
      if (!connection) {return;}
      const read = new AbortController();
      this.lookupRead = read;
      const signal = AbortSignal.any([connection.signal, read.signal]);
      searchTrackedDefects({ ...connection, signal }, scope, identity).then((result) => {
        if (signal.aborted) {return;}
        const confirmed = this.rememberMatches(scope, identity, result);
        this.associated(target, confirmed.issues, result.incomplete
          ? "Jira returned an incomplete list of associated defects."
          : result.issues.length ? "" : "Jira returned no associated defects for this case.");
      }).catch(async (error: unknown) => {
        if (signal.aborted) {return;}
        const denied = await this.tracking.denied(error);
        if (connection.signal.aborted || (!denied && signal.aborted)) {return;}
        this.associated(target, denied ? [] : this.cachedMatches(scope, identity), denied
          ? "Jira denied access to associated defects." : "The associated defect check is unavailable.");
      }).catch((error: unknown) => this.reportReadFailure(error, connection.signal)).finally(() => {
        if (this.lookupRead === read) {this.lookupRead = undefined;}
      });
    }
  }

  private associated(target: Target, issues: readonly TrackedDefect[], notice: string): void {
    if (!sameTarget(this.selected, target)) {return;}
    const known = (sameTarget(this.checked?.target, target) ? this.checked?.known : undefined) ?? new Set<string>();
    for (const { id } of issues) {known.add(id);}
    this.checked = { target, known };
    this.associatedIssues = issues;
    this.post({ type: "associated", runId: target.runId, failureId: target.failureId, epoch: this.tracking.revision, issues, notice });
  }

  private showIssue(id: string): void {
    const scope = this.scope;
    const connection = this.connection;
    if (!scope || !connection) {return;}
    if (this.detailRead?.id === id) {return;}
    this.cancelDetail();
    this.detailId = id;
    const issue = this.tracking.state(scope).issues.find((entry) => entry.id === id);
    if (!issue) {return;}
    this.detail(issue);
    if (!this.tracking.writable) {return;}
    const read = { id, controller: new AbortController() };
    this.detailRead = read;
    const signal = AbortSignal.any([connection.signal, read.controller.signal]);
    trackedDefectDetail({ ...connection, signal }, scope, id).then((result) => {
      if (!signal.aborted) {
        this.detail(result.issue, result.activity, result.notice);
      }
    }).catch(async (error: unknown) => {
      if (signal.aborted) {return;}
      const denied = await this.tracking.denied(error);
      if (denied || signal.aborted) {return;}
      if (error instanceof DefectOutsideScopeError || (error instanceof DefectJiraAccessError && error.status === 404)) {
        this.tracking.forget(id);
        this.post({ type: "status", text: "The issue is outside the tracking scope or Jira denied access to it.", busy: false });
        return;
      }
      this.detail(issue, undefined, "Jira activity could not be loaded.");
    }).catch((error: unknown) => this.reportReadFailure(error, connection.signal)).finally(() => {
      if (this.detailRead === read) {this.detailRead = undefined;}
    });
  }

  private cachedMatches(scope: DefectTrackingScope, identity: DefectCase): readonly TrackedDefect[] {
    return this.matched.get(caseLabel(scope, identity))?.issues ?? this.tracking.matches(identity);
  }

  private rememberMatches(
    scope: DefectTrackingScope, identity: DefectCase, result: TrackedDefectSearch,
  ): TrackedDefectSearch {
    const key = caseLabel(scope, identity);
    const previous = this.cachedMatches(scope, identity);
    const known = new Map(previous.map((issue) => [issue.id, issue]));
    const latest = result.issues.map((issue) => {
      const earlier = known.get(issue.id);
      return earlier?.key === issue.key && Date.parse(earlier.updated) > Date.parse(issue.updated) ? earlier : issue;
    });
    const snapshot = mergeTrackedDefects({ ...result, issues: latest }, previous);
    this.matched.delete(key);
    if (this.matched.size >= MATCH_CACHE_LIMIT) {
      const oldest = this.matched.keys().next().value;
      if (oldest !== undefined) {this.matched.delete(oldest);}
    }
    this.matched.set(key, { identity, issues: snapshot.issues });
    return snapshot;
  }

  private reconcileMatches(result: TrackedDefectSearch): void {
    const returned = new Set(result.issues.map(({ id }) => id));
    const returnedKeys = new Set(result.issues.map(({ key }) => key));
    for (const [key, entry] of this.matched) {
      const fresh = result.issues.filter((issue) => matchesDefectCase(issue, entry.identity));
      const previous = entry.issues.filter((issue) => !returned.has(issue.id) && !returnedKeys.has(issue.key));
      const { issues } = mergeTrackedDefects({ ...result, issues: fresh }, previous);
      this.matched.set(key, { identity: entry.identity, issues });
    }
  }

  private cancelLookup(): void {
    this.lookupRead?.abort();
    this.lookupRead = undefined;
  }

  private cancelDetail(): void {
    this.detailRead?.controller.abort();
    this.detailRead = undefined;
  }

  private clearReads(): void {
    this.cancelLookup();
    this.cancelDetail();
    this.matched.clear();
    this.checked = undefined;
    this.associatedIssues = [];
  }

  private reportReadFailure(error: unknown, signal: AbortSignal): void {
    if (signal.aborted) {return;}
    this.post({ type: "status", text: error instanceof Error ? error.message : "Could not refresh tracked defects.", busy: false });
  }

  private detail(issue: TrackedDefect, activity?: Extract<DefectsHostMessage, { type: "trackedDetail" }>["activity"], notice?: string): void {
    const scope = this.scope;
    const local = scope ? this.history.list().flatMap((run) => run.failures.flatMap((failure) => {
      const identity = matchingCase(failure, scope);
      const matches = identity && matchesDefectCase(issue, identity);
      return matches ? [{ runId: run.id, failureId: failure.id, name: run.name }] : [];
    }))[0] : undefined;
    this.post({ type: "trackedDetail", epoch: this.tracking.revision, id: issue.id, issue,
      ...(activity ? { activity } : {}), ...(notice ? { notice } : {}), ...(local ? { local } : {}) });
    if (this.verification?.id === issue.id && this.verification.epoch === this.tracking.revision) {this.post(this.verification);}
  }

  private async transition(connection: DefectJiraConnection, scope: DefectTrackingScope, id: string): Promise<string> {
    const revision = this.tracking.revision;
    const review = await reviewDefectTransitions(connection, scope, id);
    const prefix = `${connection.site}/`;
    const key = `${prefix}${id}`;
    const pending = this.state.get<Record<string, TransitionReceipt>>(RECEIPTS, {});
    const legacyKey = Object.keys(pending).find((receiptKey) => {
      if (!receiptKey.startsWith(prefix)) {return false;}
      const savedId = receiptKey.slice(prefix.length);
      return /^0[0-9]{1,23}$/.test(savedId) && savedId.replace(/^0+/, "") === id;
    });
    const receiptKey = legacyKey ?? key;
    const previous = pending[receiptKey];
    if (previous) {
      const applied = !legacyKey && previous.version !== review.version && previous.destination === review.statusId &&
        (!previous.resolution || previous.resolution === review.issue.resolution);
      if (!applied) {
        const checked = await vscode.window.showWarningMessage(
          `Check the previous status change for ${review.issue.key} in Jira.`,
          { modal: true, detail: "Jira has not confirmed the previous action. Review the issue activity before allowing another transition." },
          "Open in Jira", "I checked Jira",
        );
        connection.signal.throwIfAborted();
        if (checked === "Open in Jira") {await this.openInJira(connection.site, review.issue.key);}
        if (checked === "I checked Jira") {await this.saveReceipt(pending, receiptKey, undefined);}
        return checked === "I checked Jira" ? "Previous action reviewed. Choose Update status to review current transitions." : "";
      }
      await this.saveReceipt(pending, key, undefined);
    }
    if (!review.transitions.length) {return "Jira returned no available transitions for this issue.";}
    const choice = await vscode.window.showQuickPick(
      review.transitions.map((value) => ({ label: value.name, ...(!value.supported ? { description: "Complete in Jira" } : {}), value })),
      { title: `Update ${review.issue.key} · ${review.issue.status}`, placeHolder: "Choose a Jira transition" },
    );
    connection.signal.throwIfAborted();
    if (!choice) {return "";}
    if (!choice.value.supported) {await this.openInJira(connection.site, review.issue.key); return "";}
    const resolution = choice.value.resolutions.length ? await vscode.window.showQuickPick(
      choice.value.resolutions.map((value) => ({ label: value.name, value })), { title: "Select Jira resolution" },
    ) : undefined;
    if (choice.value.resolutions.length && !resolution) {return "";}
    const confirmed = await vscode.window.showWarningMessage(
      `Apply “${choice.label}” to ${review.issue.key}?`,
      { modal: true, detail: `Current status: ${review.issue.status}.${resolution ? ` Resolution: ${resolution.label}.` : ""}` }, "Update status",
    );
    connection.signal.throwIfAborted();
    if (confirmed !== "Update status") {return "";}
    this.admit(revision);
    const issue = await applyDefectTransition(connection, scope, review, choice.value, resolution?.value, async () => {
      this.admit(revision);
      await this.saveReceipt(pending, key, {
        version: review.version, destination: choice.value.to, resolution: resolution?.label,
      });
      return async () => this.saveReceipt(pending, key, undefined);
    });
    if (connection.signal.aborted || revision !== this.tracking.revision) {return "";}
    this.tracking.confirm(issue);
    this.reconcileMatches({ issues: [issue], incomplete: true });
    this.showIssue(issue.id);
    return `${issue.key} · ${issue.status}`;
  }

  private saveReceipt(pending: Record<string, TransitionReceipt>, key: string, receipt: TransitionReceipt | undefined): Thenable<void> {
    if (receipt && !pending[key] && Object.keys(pending).length >= MAX_TRANSITIONS) {
      throw new Error("Check outstanding transition outcomes in Jira before making another change here.");
    }
    const next = { ...pending };
    if (receipt) {next[key] = receipt;}
    else {delete next[key];}
    return this.state.update(RECEIPTS, next);
  }

  private openInJira(site: string, key: string): Thenable<void> {
    return vscode.env.openExternal(vscode.Uri.parse(`https://${site}/browse/${encodeURIComponent(key)}`)).then(() => undefined);
  }
}
