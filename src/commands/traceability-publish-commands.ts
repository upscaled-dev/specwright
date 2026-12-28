import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { ExtensionConfig } from "../core/extension-config";
import type { ExecutionGateway } from "../core/run-contracts";
import type { RunInitiator } from "../ui/execution-client-context";
import { FeatureParser } from "../parsers/feature-parser";
import {
  BatchInvocation,
  resolveBatchSelection,
} from "../traceability/batch-selection";
import { IntegrationAdapterError } from "../traceability/adapter-contract";
import { BoardPanel } from "../traceability/board-panel";
import {
  BatchSelection,
  PreflightDecision,
  PreflightItem,
  PreflightState,
  PublishOutcome,
  PublishRequest,
  RunArtifact,
  TraceabilityAdapter,
} from "../traceability/contracts";
import type { TraceabilitySnapshot } from "../traceability/traceability-model";
import { matchesPreflight, PreflightChoice, runPreflightFlow } from "../traceability/preflight-flow";
import {
  hasExecutionRef,
  isPublishable,
  publishableResults,
  publishOutcomeLead,
  UNKNOWN_EXECUTION,
} from "../traceability/publish-core";
import { PendingAttachmentsResult, PublishDialogDelegate } from "../traceability/publish-dialog-panel";
import {
  AttachmentSuggestion,
  retryPendingAttachments,
  type AttachmentUploadResult,
  pendingAttachmentRetry,
  type ReserveAttachmentRetry,
  PublishAttachmentsModel,
  PublishRunSources,
  publishRunOptions,
  runnableRuns,
  runPublishFlow,
} from "../traceability/publish-flow";
import {
  isOutcomeUnknownEntry,
  publicationIdentity,
  PublishLedger,
  PublishLedgerPersistenceError,
  type PendingAttachment,
} from "../traceability/publish-ledger";
import { AttachmentSpool, isAttachmentSnapshot, pruneAttachmentSpool } from "../traceability/attachment-spool";
import type { ExecutionArtifactCatalog } from "../ui/execution-artifacts";
import type { ScenarioRef } from "../traceability/scenario-ref";
import type { TraceabilitySubsystem } from "../traceability/traceability-subsystem";
import { Logger } from "../utils/logger";
import { errMsg, plural, scrubJwtLike } from "../utils/text";
import { makeFeatureStepResolver } from "../xray/feature-step-resolver";
import { XrayImportError } from "../xray/execution-importers";
import { fetchJiraAttachmentMeta, type JiraAttachmentUploadProgress } from "../xray/jira-attachments";
import { attachmentProgressText, throttledAttachmentPreparation, uploadJiraAttachmentsWithProgress } from "./attachment-progress";
import { buildAttachmentsModel } from "../xray/publish-attachment-support";
import type { XrayCredentials, XrayJiraCredentials } from "../xray/xray-credential-store";
import { treeBatchSelection } from "./run-publish-selection";
import { runPublishBatch } from "./run-publish-execution";
import { logCapturedRunOutput } from "./captured-run-progress";
import { remoteOutcomeUnknown, type WorkspaceTrust } from "../core/workspace-trust";
import { explainWorkspaceTrust } from "../ui/workspace-trust";

const PREFLIGHT_STATE_LABEL: Record<PreflightState, string> = {
  "ready": "ready",
  "unmapped": "no @TEST_ tag",
  "invalid-key": "broken test tag",
  "duplicate-mapping": "duplicate mapping",
  "incompatible-test-type": "not a Gherkin test",
  "automation-binding-required": "automation binding required",
  "not-in-target-plan": "not in the target plan",
};

const NO_ATTACHMENT_STORAGE = "Workspace attachment storage is unavailable. Attach the original files in Jira.";

const NO_PUBLISHABLE_RUNS_MESSAGE = "No local runs to publish yet. Run mapped scenarios first.";

class PublishSiteChangedError extends Error {
  constructor() {super("The Jira site changed. Reopen Publish for the current connection.");}
}

function clearedHistoryMessage(runs: number, entries: number): string {
  const parts: string[] = [];
  if (runs > 0) {parts.push(`${runs} local ${plural(runs, "run")}`);}
  if (entries > 0) {parts.push(`${entries} ledger ${plural(entries, "entry", "entries")}`);}
  return parts.length === 0 ? "Local run history is already empty." : `Cleared ${parts.join(" and ")}.`;
}

export interface TraceabilityPublishCommandDeps {
  readonly config: ExtensionConfig;
  readonly fallbackAdapter: () => TraceabilityAdapter;
  readonly subsystem: () => TraceabilitySubsystem | undefined;
  readonly board: () => BoardPanel;
  readonly projectUniverse: (adapter: TraceabilityAdapter | undefined) => string[];
  readonly rebuild: (what: string) => Promise<boolean>;
  readonly linkScenarioForRef: (scenario: ScenarioRef) => Promise<void>;
  readonly credentials: (site: string) => Promise<XrayCredentials | undefined>;
  readonly jiraCredentials: (site: string) => Promise<XrayJiraCredentials | undefined>;
  readonly hasJiraCredentials: (site: string) => Promise<boolean>;
  readonly publishLedger: () => PublishLedger | undefined;
  readonly siteUrl: () => string;
  readonly idleEvent: vscode.Event<void>;
  readonly runArtifactStore: ExecutionArtifactCatalog | undefined;
  readonly executionGateway: ExecutionGateway;
  readonly featureParser: FeatureParser;
  readonly workspaceTrust: WorkspaceTrust;
  readonly attachmentSpoolRoot: () => string | undefined;
  readonly mutation: <T>(run: () => Promise<T>) => Promise<T>;
}

export class TraceabilityPublishCommands {
  private readonly attachmentSpool: AttachmentSpool | undefined;
  private readonly retries = new Map<string, Promise<PendingAttachmentsResult>>();
  private publishInFlight: Promise<void> | undefined;
  // The open form is waiting on the user, so its publish has nothing sealed, sent, or recorded yet.
  private formWaiting = false;

  constructor(private readonly logger: Logger, private readonly deps: TraceabilityPublishCommandDeps) {
    const root = deps.attachmentSpoolRoot();
    this.attachmentSpool = root === undefined ? undefined : new AttachmentSpool(root, logger);
  }

  public async runAndPublish(...args: unknown[]): Promise<void> {
    await this.runAndPublishTrusted(undefined, ...args);
  }

  public async runAndPublishTrusted(signal: AbortSignal | undefined, ...args: unknown[]): Promise<void> {
    const subsystem = this.deps.subsystem();
    const snapshot = subsystem?.getSnapshot();
    if (!subsystem || !snapshot) {
      vscode.window.showInformationMessage("Enable and sync the Traceability panel before running a batch.");
      return;
    }
    const resolved = treeBatchSelection(args, snapshot);
    if (resolved.skipped > 0) {
      vscode.window.showInformationMessage(
        `${resolved.skipped} untraced ${plural(resolved.skipped, "scenario was", "scenarios were")} skipped.`
      );
    }
    const selection = resolved.selection;
    if (selection.kind === "multi-select" && selection.scenarios.length === 0) {
      vscode.window.showInformationMessage("No mapped scenarios were selected. Nothing was run.");
      return;
    }
    // A sealed Repository folder or Test Set carries the refs it saw; the mappings they name can be
    // gone by the time the user confirms, and an empty batch would still seal a run artifact.
    if ((selection.kind === "repository-folder" || selection.kind === "test-set")
      && resolveBatchSelection(selection, snapshot).scenarios.length === 0) {
      vscode.window.showInformationMessage("This selection has no scenarios mapped in this workspace. Nothing was run.");
      return;
    }
    await this.runAndPublishSelection(selection, "traceability-tree", signal);
  }

  public async runAndPublishSelection(
    selection: BatchSelection,
    initiatedBy: RunInitiator = "traceability-tree",
    signal?: AbortSignal
  ): Promise<void> {
    const subsystem = this.deps.subsystem();
    const snapshot = subsystem?.getSnapshot();
    if (!subsystem || !snapshot) {
      vscode.window.showInformationMessage("Enable and sync the Traceability panel before running a batch.");
      return;
    }
    const binding = subsystem.getActiveAdapter()?.automationBinding;
    const projectOf = subsystem.getActiveAdapter()?.keyGrammar.projectOf;

    let sealed: RunArtifact | undefined;
    const ran = await runPreflightFlow(selection, {
      resolve: (selected, current) => resolveBatchSelection(selected, current, { projectOf }),
      snapshot: () => this.deps.subsystem()?.getSnapshot(),
      classifyBinding: binding ? (meta) => binding.classify(meta) : undefined,
      ui: {
        choose: (items) => this.choosePreflight(items),
        repair: async (ref) => {
          await this.deps.linkScenarioForRef(ref);
          await subsystem.rebuildNow();
        },
      },
      runner: {
        run: async (selected, invocations, decisions, reviewed) => {
          sealed = await this.runResolvedBatch(selected, invocations, decisions, reviewed, initiatedBy);
        },
      },
    });
    if (!ran) {
      vscode.window.showInformationMessage("Preflight cancelled. Nothing was run.");
      return;
    }
    if (!sealed) {return;}
    if (!isPublishable(sealed)) {
      vscode.window.showWarningMessage(`This run is ${sealed.state}. Only a complete run can be published.`);
    } else if (publishableResults(sealed).publishable.length === 0) {
      vscode.window.showWarningMessage("Nothing to publish. Every result was excluded by preflight or is unmapped.");
    } else {
      await this.runPublish(sealed.id, signal);
    }
  }

  public publishLastRun(signal?: AbortSignal): Promise<void> {return this.runPublish(undefined, signal);}

  public async reopenRun(preselectId: string | undefined, signal: AbortSignal, canStart: () => boolean): Promise<void> {
    // The previous form can settle before its command finishes rebuilding the board. Its caller owns
    // error reporting; the next form waits for admission to retire even if that command failed.
    await this.publishInFlight?.catch(() => undefined);
    if (!signal.aborted && canStart()) {await this.runPublish(preselectId, signal);}
  }

  public runPublish(preselectId?: string, signal?: AbortSignal): Promise<void> {
    if (this.publishInFlight !== undefined) {
      if (preselectId) {
        vscode.window.showInformationMessage("Another publish is open. This run is saved locally. Select it in Publish when the current publish finishes.");
        return Promise.resolve();
      }
      return this.publishInFlight;
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const operation = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Install ownership before opening the board: restoring a persisted Publish tab can synchronously
    // re-enter this command through its activation callback.
    this.publishInFlight = operation;
    this.runPublishOnce(preselectId, signal).then(resolve, reject);
    operation.then(
      () => this.retirePublish(operation),
      () => this.retirePublish(operation)
    );
    return operation;
  }

  private retirePublish(operation: Promise<void>): void {
    if (this.publishInFlight === operation) {
      this.publishInFlight = undefined;
    }
  }

  private async runPublishOnce(preselectId?: string, signal?: AbortSignal): Promise<void> {
    const site = this.deps.siteUrl();
    const subsystem = this.deps.subsystem();
    const adapter = subsystem?.getActiveAdapter();
    const publishing = adapter?.resultPublishing;
    if (!subsystem || !adapter || !publishing) {
      vscode.window.showInformationMessage("Connect to your test tracker before publishing.");
      return;
    }
    if (runnableRuns(this.deps.runArtifactStore?.list() ?? []).length === 0) {
      vscode.window.showInformationMessage(NO_PUBLISHABLE_RUNS_MESSAGE);
      return;
    }

    if (this.deps.publishLedger()?.recovered === false) {
      vscode.window.showErrorMessage("Publishing is unavailable until the publish ledger recovers. Reload the window to retry.");
      return;
    }

    const board = this.deps.board();
    const controller = new AbortController();
    const flow = board.publish.beginFlow(() => controller.abort());
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {onAbort();}
    const cancelOnClose = board.onDidDispose(() => controller.abort());
    const requireLedger = (): PublishLedger => {
      const ledger = this.deps.publishLedger();
      if (!ledger) {throw new PublishLedgerPersistenceError("The publish ledger is unavailable.");}
      return ledger;
    };
    const reserved = new Map<string, number>();
    let cleanup: Promise<void> | undefined;
    const reportCopy = throttledAttachmentPreparation((text) => flow.setBusyText(text));
    let published = false;
    let succeeded = false;
    try {
      const credentials = await this.deps.credentials(site);
      const jiraSearchAvailable = await this.deps.hasJiraCredentials(site);
      this.requireSite(site);
      await runPublishFlow({
        ...this.publishRunSources(),
        publishing: {
          publish: (artifact, request, signal) => this.deps.mutation(() => publishing.publish(artifact, request, signal)),
        },
        ...(preselectId !== undefined ? { preselectId } : {}),
        jiraSearchAvailable,
        knownProjectKeys: this.deps.projectUniverse(adapter),
        attachments: () => this.buildPublishAttachments(controller.signal, site),
        presentDialog: (model) => this.awaitForm(flow.present(model)),
        presentRetry: (selectedRunId) => this.awaitForm(flow.presentRetry(selectedRunId)),
        attachFiles: (executionKey, files, flowSignal, operationId, policy, reserveRetry) =>
          this.deps.mutation(() => this.attachFiles(site, executionKey, files, {
            signal: flowSignal, operationId, policy, reserveRetry,
            onProgress: (progress) => flow.setBusyText(attachmentProgressText(progress)),
          })),
        sealAttachments: async (files, limit, signal, evidence) => {
          if (!files.length) {return [];}
          if (this.attachmentSpool === undefined) {throw new Error(NO_ATTACHMENT_STORAGE);}
          cleanup ??= this.cleanupAttachmentSpool();
          await cleanup;
          return this.attachmentSpool.seal(files, limit, signal, (progress) => {
            reportCopy(evidence ? { ...progress, index: evidence.index, total: evidence.total } : progress);
          }, evidence?.version, reserved);
        },
        reportStatus: (text) => flow.setBusyText(text),
        discardAttachments: (files) =>
          this.attachmentSpool?.discard(files.filter(isAttachmentSnapshot)),
        beginPublish: async (attempt) => {
          await requireLedger().begin(attempt);
          // Until the provider answers, this ID is all an interrupted publish has; tie it to the log.
          this.logger.info("Publish started", { operationId: attempt.operationId, artifactId: attempt.artifactId });
        },
        recordPublish: async (entry) => {
          const evicted = await requireLedger().record(entry);
          this.attachmentSpool?.discard(evicted);
          published = true;
        },
        withdrawPublish: async (attempt) => {
          try {
            await requireLedger().withdraw(attempt);
          } catch (error) {
            this.logger.error("Failed to clear the record of a refused publish", {
              artifactId: attempt.artifactId, message: scrubJwtLike(errMsg(error)),
            });
            vscode.window.showWarningMessage(
              "Nothing was published, but the recovery record could not be cleared. After a reload this run may show as possibly succeeded."
            );
          }
        },
        reserveAttachments: (entry) => (file) =>
          requireLedger().reservePendingAttachment(entry.artifactId, entry.site, publicationIdentity(entry), file.ref),
        persistPreparedAttachment: (entry, file) =>
          requireLedger().addPendingAttachment(entry.artifactId, entry.site, publicationIdentity(entry), file),
        reportNoRuns: () => {
          vscode.window.showInformationMessage(NO_PUBLISHABLE_RUNS_MESSAGE);
        },
        reportSuccess: (outcome, request, attachedCount) => {
          succeeded = true;
          this.reportPublishSuccess(outcome, request, attachedCount, site);
        },
        reportPartialAttachments: (outcome, request, attachedCount, upload, artifactId, publicationId) =>
          this.reportPartialAttachments(
            artifactId,
            site,
            publicationId,
            outcome,
            request,
            attachedCount,
            upload
          ),
        reportFailure: (error) => this.reportPublishFailure(error),
        reportCancelled: (landed) => {
          if (landed === undefined) {
            vscode.window.showInformationMessage("Publish cancelled.");
            return;
          }
          const note = `Publish cancelled · ${landed.pending.length} ${plural(
            landed.pending.length,
            "attachment"
          )} pending`;
          this.showBrowseToast(
            [publishOutcomeLead(landed.outcome, landed.request), note, ...landed.outcome.warnings].join(" · "),
            landed.outcome,
            "info",
            site
          );
        },
        site,
        account: credentials?.clientId ?? "",
        now: () => Date.now(),
        signal: controller.signal,
      });
    } catch (error) {
      if (!(error instanceof PublishSiteChangedError)) {throw error;}
      vscode.window.showWarningMessage(error.message);
    } finally {
      cancelOnClose.dispose();
      signal?.removeEventListener("abort", onAbort);
      const settled = flow.markSettled();
      const refreshed = published && (await this.deps.rebuild("publishing"));
      if (succeeded && settled && refreshed && flow.isLatest() && site === this.deps.siteUrl()) {
        board.showExecutions();
      }
    }
  }

  private async awaitForm<T>(answer: Promise<T>): Promise<T> {
    this.formWaiting = true;
    try {
      return await answer;
    } finally {
      this.formWaiting = false;
    }
  }

  public async clearLocalRunHistory(): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      "Clear this workspace's local run history?",
      {
        modal: true,
        detail:
          "Local runs feed the Publish tab. The publish ledger drives the Executions tab and warns you before republishing a run. Clearing the ledger forfeits those warnings for past executions.",
      },
      "Clear runs",
      "Clear runs and ledger"
    );
    if (choice !== "Clear runs" && choice !== "Clear runs and ledger") {return;}
    // Uploads read the files and the ledger entry this would delete, and a retry needs both.
    if ((this.publishInFlight !== undefined && !this.formWaiting) || this.retries.size > 0) {
      vscode.window.showInformationMessage("Wait for the current board operation to finish before clearing local run history.");
      return;
    }

    if (choice === "Clear runs and ledger" && this.deps.publishLedger()?.recovered === false) {
      vscode.window.showErrorMessage("Clearing the publish ledger requires recovery. Reload the window to retry.");
      return;
    }
    const runs = this.deps.runArtifactStore?.clear() ?? 0;
    const cleared = choice === "Clear runs and ledger"
      ? await this.deps.publishLedger()?.clear()
      : undefined;
    const entries = cleared?.removed ?? 0;
    if (cleared !== undefined) {this.attachmentSpool?.discard(cleared.snapshots);}
    vscode.window.showInformationMessage(clearedHistoryMessage(runs, entries));
    if (runs === 0 && entries === 0) {return;}
    await this.deps.rebuild("clearing run history");
  }

  private retryOnce(artifactId: string, site: string, publicationId?: string, offerRetry = false): Promise<PendingAttachmentsResult> {
    const key = JSON.stringify([site, artifactId, publicationId]);
    const active = this.retries.get(key);
    if (active) {return active;}
    const request = this.attachPendingForRun(artifactId, site, publicationId, offerRetry)
      .finally(() => this.retries.delete(key));
    this.retries.set(key, request);
    return request;
  }

  private async attachPendingForRun(
    artifactId: string,
    site: string,
    publicationId?: string,
    offerRetry = false,
  ): Promise<PendingAttachmentsResult> {
    await this.cleanupAttachmentSpool();
    const ledger = this.deps.publishLedger();
    const entry = ledger?.find(artifactId, site);
    if (entry && publicationId !== undefined && publicationIdentity(entry) !== publicationId) {
      vscode.window.showWarningMessage("This publish has been superseded. Check the current execution before attaching files.");
      return { remaining: 0 };
    }
    if (ledger === undefined || entry === undefined || entry.pendingAttachments.length === 0) {
      return { remaining: 0 };
    }
    if (isOutcomeUnknownEntry(entry) || entry.executionRef === undefined) {return { remaining: 0 };}
    if (!this.canReplayAttachments(entry.executionRef)) {
      return { remaining: entry.pendingAttachments.length };
    }

    const execution = entry.executionRef;
    const identity = publicationIdentity(entry);
    const { remaining, uploaded, retryable, notes } = await retryPendingAttachments({
      entry, ledger,
      discard: (files) => {
        if (ledger.allowsSnapshotCleanup) {this.attachmentSpool?.discard(files);}
      },
      upload: (files, reserveRetry) => this.attachFiles(site, execution, files, {
        operationId: entry.operationId, reserveRetry, retainSnapshots: !ledger.allowsSnapshotCleanup,
      }),
    });
    const siteCurrent = site === this.deps.siteUrl();
    if (!siteCurrent) {notes.unshift("The Jira site changed. Check attachments on the original site.");}
    if (remaining === 0 && notes.length === 0) {
      vscode.window.showInformationMessage(`${execution}: ${uploaded} pending attachment(s) uploaded.`);
    } else {
      const buttons = siteCurrent && offerRetry && retryable > 0 ? ["Retry"] : [];
      const messages = retryable > 0
        ? [`${execution}: ${retryable} attachment(s) still pending.`, ...notes]
        : [execution, ...notes];
      const current = this.retries.get(JSON.stringify([site, artifactId, publicationId]));
      Promise.resolve(vscode.window.showWarningMessage(messages.join(" · "), ...buttons)).then(async (choice) => {
        if (choice === "Retry") {
          await current;
          await this.retryAttachments(artifactId, site, identity);
        }
      }).catch(() => undefined);
    }
    return { remaining };
  }

  private async cleanupAttachmentSpool(): Promise<void> {
    if (this.attachmentSpool === undefined) {return;}
    const ledger = this.deps.publishLedger();
    if (ledger?.allowsSnapshotCleanup === false) {return;}
    await pruneAttachmentSpool(
      this.attachmentSpool,
      (candidates) => ledger?.discardSnapshotRefs(candidates) ?? Promise.resolve()
    );
  }

  private requireSite(site: string): void {
    if (site !== this.deps.siteUrl()) {throw new PublishSiteChangedError();}
  }

  private async buildPublishAttachments(signal: AbortSignal, site: string): Promise<PublishAttachmentsModel> {
    this.requireSite(site);
    const credentials = await this.deps.jiraCredentials(site);
    this.requireSite(site);
    const model = await buildAttachmentsModel({
      reportGlobs: this.deps.config.xrayReportGlob,
      attachTo: this.deps.config.xrayAttachTo,
      jiraAvailable: credentials !== undefined,
      sealingAvailable: this.attachmentSpool?.supported === true,
      ...(this.attachmentSpool === undefined ? { sealingUnavailableReason: NO_ATTACHMENT_STORAGE } : {}),
      findFiles: async (glob) =>
        (await vscode.workspace.findFiles(glob, undefined, 50)).map((uri) => uri.fsPath),
      fileSize: (filePath) => this.fileSizeOrUndefined(filePath),
      baseName: (filePath) => path.basename(filePath),
      attachmentMeta: () =>
        (credentials === undefined
          ? Promise.resolve({ enabled: true })
          : fetchJiraAttachmentMeta({
              site,
              credentials,
              logger: this.logger,
              signal,
            })),
    });
    this.requireSite(site);
    return model;
  }

  private fileSizeOrUndefined(filePath: string): number | undefined {
    try {
      return fs.statSync(filePath).size;
    } catch {
      return undefined;
    }
  }

  private async browsePublishFiles(): Promise<readonly AttachmentSuggestion[]> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: "Attach",
    });
    if (!picked) {return [];}
    return picked.map((uri) => ({
      path: uri.fsPath,
      name: path.basename(uri.fsPath),
      size: this.fileSizeOrUndefined(uri.fsPath) ?? 0,
    }));
  }

  private async attachFiles(
    site: string,
    executionKey: string,
    files: readonly PendingAttachment[],
    { signal, operationId, policy, reserveRetry, retainSnapshots, onProgress }: {
      signal?: AbortSignal | undefined;
      operationId?: string | undefined;
      policy?: Pick<PublishAttachmentsModel, "available" | "uploadLimitBytes"> | undefined;
      reserveRetry?: ReserveAttachmentRetry | undefined;
      retainSnapshots?: boolean | undefined;
      onProgress?: ((progress: JiraAttachmentUploadProgress) => void) | undefined;
    },
  ): Promise<AttachmentUploadResult> {
    return this.deps.workspaceTrust.run(async (trustedSignal) => {
      const isSiteCurrent = (): boolean => site === this.deps.siteUrl();
      const blocked = (reason = "Connect Jira access for the original site to upload these files."): AttachmentUploadResult => ({
        failed: [], cancelled: [],
        blocked: files.map((file) => ({ file, reason })),
      });
      if (!isSiteCurrent()) {return blocked();}
      const spool = this.attachmentSpool;
      if (spool === undefined) {return blocked(NO_ATTACHMENT_STORAGE);}
      const credentials = await this.deps.jiraCredentials(site);
      if (credentials === undefined || !isSiteCurrent()) {
        return blocked();
      }
      const meta = policy === undefined
        ? await fetchJiraAttachmentMeta({ site, credentials, logger: this.logger, signal: trustedSignal })
        : { enabled: policy.available, uploadLimit: policy.uploadLimitBytes };
      if (!isSiteCurrent()) {return blocked();}
      return uploadJiraAttachmentsWithProgress({
        site,
        meta,
        credentials,
        issueKey: executionKey,
        files,
        logger: this.logger,
        signal: trustedSignal,
        isSiteCurrent,
        spool: retainSnapshots ? { openSnapshot: spool.openSnapshot.bind(spool), discard: () => 0 } : spool,
        operationId,
        reserveRetry,
        ...(onProgress === undefined ? {} : { onProgress }),
      });
    }, signal);
  }

  private canReplayAttachments(executionRef: string): boolean {
    if (hasExecutionRef(executionRef)) {return true;}
    this.logger.warn(
      "Pending attachments cannot be replayed: the ledger entry names no execution"
    );
    vscode.window.showWarningMessage(
      `Cannot upload the pending files: they were published to ${UNKNOWN_EXECUTION}.`
    );
    return false;
  }

  private retryAttachments(artifactId: string, site: string, publicationId?: string): Promise<PendingAttachmentsResult> {
    return this.deps.mutation(() => this.retryOnce(artifactId, site, publicationId, true));
  }

  private reportPublishSuccess(
    outcome: PublishOutcome,
    request: PublishRequest,
    attachedCount: number,
    site: string
  ): void {
    const base = publishOutcomeLead(outcome, request);
    const notes = [...outcome.warnings];
    if (attachedCount > 0) {
      notes.unshift(`${attachedCount} ${plural(attachedCount, "file")} attached`);
    }
    this.showBrowseToast(
      notes.length > 0 ? `${base} · ${notes.join(" · ")}` : base,
      outcome,
      "info",
      site
    );
  }

  private reportPartialAttachments(
    artifactId: string,
    site: string,
    publicationId: string,
    outcome: PublishOutcome,
    request: PublishRequest,
    attachedCount: number,
    upload: AttachmentUploadResult
  ): void {
    const base = publishOutcomeLead(outcome, request);
    const notes = [base];
    if (attachedCount > 0) {notes.push(`${attachedCount} ${plural(attachedCount, "file")} attached`);}
    if (upload.failed.length > 0) {
      notes.push(`${upload.failed.length} ${plural(upload.failed.length, "attachment")} failed`);
    }
    const undispatched = upload.unknown?.undispatched.length ?? 0;
    if (undispatched > 0) {notes.push(`${undispatched} ${plural(undispatched, "attachment")} still pending`);}
    const message = [...notes, ...outcome.warnings].join(" · ");
    const url = this.executionUrl(outcome, site);
    const buttons = pendingAttachmentRetry(upload).length > 0 ? ["Retry"] : [];
    if (url) {buttons.push("Open in Jira");}
    Promise.resolve(vscode.window.showWarningMessage(message, ...buttons))
      .then(async (choice) => {
        if (choice === "Retry") {
          await this.retryAttachments(artifactId, site, publicationId);
        } else if (choice === "Open in Jira" && url) {
          await vscode.env.openExternal(vscode.Uri.parse(url));
        }
      })
      .catch(() => undefined);
  }

  private showBrowseToast(
    message: string,
    outcome: PublishOutcome,
    level: "info" | "warn",
    site: string
  ): void {
    const url = this.executionUrl(outcome, site);
    const buttons = url ? ["Open in Jira"] : [];
    const show =
      level === "info"
        ? vscode.window.showInformationMessage
        : vscode.window.showWarningMessage;
    Promise.resolve(show(message, ...buttons))
      .then((choice) =>
        (choice === "Open in Jira" && url
          ? vscode.env.openExternal(vscode.Uri.parse(url))
          : undefined)
      )
      .catch(() => undefined);
  }

  private executionUrl(outcome: PublishOutcome, site: string): string | undefined {
    if (site !== this.deps.siteUrl()) {return undefined;}
    const adapter = this.deps.subsystem()?.getActiveAdapter() ?? this.deps.fallbackAdapter();
    return adapter.browseUrl(outcome.ref);
  }

  private reportPublishFailure(error: unknown): void {
    const ambiguity = remoteOutcomeUnknown(error);
    if (ambiguity) {
      this.logger.warn("Publish outcome unknown; the remote operation possibly succeeded", {
        operationId: ambiguity.operationId,
        message: ambiguity.message,
      });
      vscode.window.showWarningMessage(`Publish outcome unknown: ${ambiguity.recoveryMessage}`);
      return;
    }
    if (error instanceof PublishLedgerPersistenceError) {
      this.logger.error("Published-result recovery state was not saved", { message: error.message });
      vscode.window.showErrorMessage(
        `Results may have been published, but recovery state was not saved. ${error.message}`
      );
      return;
    }
    // The adapter boundary wraps what the provider threw; the user needs the provider's words.
    const reason = error instanceof IntegrationAdapterError && error.code === "provider-failed"
      ? error.cause ?? error
      : error;
    if (reason instanceof XrayImportError) {
      this.logger.error("Publish failed", {
        status: reason.status,
        message: reason.serverMessage ?? reason.message,
      });
      vscode.window.showErrorMessage(
        `Publish failed: ${reason.serverMessage ?? `HTTP ${reason.status}`}`
      );
      return;
    }
    const message = scrubJwtLike(errMsg(reason));
    this.logger.error("Publish failed", { message });
    vscode.window.showErrorMessage(`Publish failed: ${message}`);
  }

  private async choosePreflight(items: readonly PreflightItem[]): Promise<PreflightChoice> {
    const flagged = items.filter((item) => item.state !== "ready");
    const readyCount = items.length - flagged.length;
    interface Row extends vscode.QuickPickItem {
      choice?: PreflightChoice | undefined;
    }
    const rows: Row[] = [
      {
        label: "$(play) Run all locally",
        description: `${readyCount} ready · ${flagged.length} flagged`,
        choice: { kind: "run", outcome: "local-only" },
      },
    ];
    if (flagged.length > 0) {
      rows.push({
        label: "$(circle-slash) Exclude flagged and run the rest",
        description: `${flagged.length} excluded`,
        choice: { kind: "run", outcome: "exclude" },
      });
      rows.push({ label: "Repair", kind: vscode.QuickPickItemKind.Separator });
      for (const item of flagged) {
        rows.push({
          label: `$(tools) ${item.scenario.name}`,
          description: PREFLIGHT_STATE_LABEL[item.state],
          ...(item.detail ? { detail: item.detail } : {}),
          choice: { kind: "repair", scenario: item.scenario },
        });
      }
    }
    const picked = await vscode.window.showQuickPick(rows, {
      placeHolder: "Preflight: resolve flagged scenarios before the batch runs",
      ignoreFocusOut: true,
    });
    return picked?.choice ?? { kind: "cancel" };
  }

  private async runResolvedBatch(
    selection: BatchSelection,
    invocations: readonly BatchInvocation[],
    decisions: readonly PreflightDecision[],
    snapshot: TraceabilitySnapshot,
    initiatedBy: RunInitiator
  ): Promise<RunArtifact | undefined> {
    const artifactId = await runPublishBatch(
      this.deps.executionGateway,
      selection,
      invocations,
      decisions,
      initiatedBy,
      snapshot.links.map((link) => link.scenario),
      () => matchesPreflight(snapshot, this.deps.subsystem()?.getSnapshot()),
      (output, failure) => logCapturedRunOutput(this.logger, "Traceability batch", output, failure),
      this.logger
    );
    return artifactId === undefined
      ? undefined
      : this.deps.runArtifactStore?.list().find((artifact) => artifact.id === artifactId);
  }

  public publishDelegate(): PublishDialogDelegate {
    return {
      searchTargets: (kind, query, signal) => {
        const publishing = this.deps.subsystem()?.getActiveAdapter()?.resultPublishing;
        return publishing
          ? publishing.searchTargets(kind, query, signal)
          : Promise.reject(new Error("Connect to your test tracker to search."));
      },
      browseFiles: () => this.browsePublishFiles(),
      attachPending: (runId: string, publicationId?: string) => this.deps.mutation(async () => {
        const site = this.deps.siteUrl();
        try {
          return await this.retryOnce(runId, site, publicationId);
        } catch (error) {
          if (!(await explainWorkspaceTrust(error))) {throw error;}
          const ledger = this.deps.publishLedger();
          const entry = publicationId === undefined
            ? ledger?.find(runId, site)
            : ledger?.findPublication(runId, site, publicationId);
          const remaining = entry?.pendingAttachments.length ?? 0;
          return { remaining };
        }
      }),
      onDidChangeRuns: this.deps.runArtifactStore?.onDidChange ?? this.deps.idleEvent,
      runOptions: () => publishRunOptions(this.publishRunSources()),
    };
  }

  private publishRunSources(): PublishRunSources {
    const subsystem = this.deps.subsystem();
    const adapter = subsystem?.getActiveAdapter();
    const site = this.deps.siteUrl();
    const resolveSteps = makeFeatureStepResolver(this.deps.featureParser);
    return {
      runs: () => this.deps.runArtifactStore?.list() ?? [],
      projectOf: adapter?.keyGrammar.projectOf,
      changedSinceRun: (results) =>
        results.filter((result) => resolveSteps(result.scenario, result.sourceVersion) === undefined).length,
      defaultProjectKey: this.deps.config.xrayDefaultProjectKey,
      selectedProjectKey: subsystem
        ?.projectScope()
        .get(this.deps.projectUniverse(adapter)),
      priorEntryFor: (artifactId) => this.deps.publishLedger()?.find(artifactId, site),
    };
  }
}
