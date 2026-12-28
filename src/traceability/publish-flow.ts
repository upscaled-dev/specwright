import {
  PublishOutcome,
  PublishRequest,
  ResultPublishingCapability,
  RunArtifact,
} from "./contracts";
import {
  type AttachmentReservation,
  type PublishLedger,
  isOutcomeUnknownEntry,
  LedgerEntry,
  PublishLedgerPersistenceError,
  publicationIdentity,
  publishAttempt,
  type OutcomeUnknownLedgerEntry,
  type PendingAttachment,
} from "./publish-ledger";
import { normalizeProjectKeys } from "./project-scope";
import { IntegrationAdapterError } from "./adapter-contract";
import { rateLimitRefusal, remoteOutcomeUnknown, RemoteOutcomeUnknownError } from "../core/workspace-trust";
import { errMsg, plural, scrubJwtLike } from "../utils/text";
import { isJiraAttachmentFilenameAllowed } from "../webview/jira-attachment-policy";
import {
  defaultPublishSummary,
  derivePublishProject,
  executionLabel,
  hasExecutionRef,
  isPublishable,
  PublishableResult,
  PublishProjectPrefill,
  publishableResults,
  publishDialogSubtitle,
  publishRunLabel,
  summarizePublishable,
} from "./publish-core";

// One discovered/picked run-level report bundle (an HTML report folder zip, a trace zip). `size` lets
// the dialog pre-check against the Jira upload limit before the file is ever read.
export interface AttachmentSuggestion {
  readonly path: string;
  readonly name: string;
  readonly size: number;
}

// The Publish dialog's run-level attachments section. `available` is false without Jira credentials;
// the section renders disabled with the honest `reason`. `evidenceStream` mirrors `xray.attachTo` so
// the wording can distinguish the always-to-issue run-level picks from the per-result evidence stream.
export interface PublishAttachmentsModel {
  readonly available: boolean;
  readonly reason?: string | undefined;
  readonly suggestions: readonly AttachmentSuggestion[];
  readonly uploadLimitBytes: number;
  readonly evidenceStream: "evidence" | "issue" | "both";
}

// The already-published banner (§ point 3): the run carries a publish-ledger entry, so the dialog
// states when it was published, the target, and the mode BEFORE submit. There is no re-confirm
// modal anymore; the banner is the whole notice and submit proceeds directly. `target` is the reference
// AS PRINTED (the phrase, for an entry the import response never named), so the webview only paints it.
export interface RepublishNotice {
  readonly target: string;
  readonly publishedAt: number;
  readonly mode?: "create-new" | "append" | undefined;
  readonly outcomeUnknown?: boolean | undefined;
  readonly operationId?: string | undefined;
  readonly attachmentWarning?: string | undefined;
}

// The pending-attachments banner (§ point 4): the run's prior publish left files that failed to
// upload. The banner's action attaches them WITHOUT a reimport (the panel's `attachPending` delegate).
export interface PendingAttachmentsNotice {
  readonly target: string;
  readonly count: number;
  readonly publicationId?: string | undefined;
}

// One selectable run in the dialog's newest-first dropdown, carrying everything that re-derives when it
// becomes the selection: subtitle, project prefill, default summary, plan prefill, and both banners.
export interface PublishRunOption {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly project: PublishProjectPrefill;
  readonly defaultSummary: string;
  readonly prefillPlanKey?: string | undefined;
  readonly republish?: RepublishNotice | undefined;
  readonly pendingAttachments?: PendingAttachmentsNotice | undefined;
}

// The View 3 dialog's data. `runs` is newest-first; the dialog opens on `selectedRunId` and re-derives
// its project prefill and banners from whichever run the dropdown selects. `attachments` is workspace-
// level (report globs), not per-run, so it lives once at the top.
export interface PublishDialogModel {
  readonly title: string;
  readonly runs: readonly PublishRunOption[];
  readonly selectedRunId: string;
  readonly jiraSearchAvailable: boolean;
  readonly knownProjectKeys: readonly string[];
  readonly attachments: PublishAttachmentsModel;
}

// The dialog's confirmed output: which run was selected, the publish request, and the run-level
// attachment paths the user kept. The request drives the import, the attachments the post-import upload.
export interface PublishDialogResult {
  readonly runId: string;
  readonly request: PublishRequest;
  readonly attachments: readonly string[];
}

// Everything one row of the dialog's run dropdown is derived from. Split out because the dropdown outlives
// the moment the flow builds it: the Publish surface re-derives the list in place whenever the local run
// history changes under an open dialog, and it has no business holding the rest of the flow's seams.
export interface PublishRunSources {
  // Candidate runs, newest-first (the run-artifact store's `list()`). Only the publishable ones with
  // something left after reconciliation become the dropdown. Read fresh on every call, never snapshotted:
  // the dialog outlives the moment it opened, and a run recorded while it sat there is publishable too.
  runs(): readonly RunArtifact[];
  // The grammar's project-of-key (Xray: `projectFromKey`); absent when the provider can't derive one.
  projectOf?: ((key: string) => string) | undefined;
  // Publishable results whose source can no longer be resolved (create mode drops them). The command
  // wires this to the FeatureParser step resolver; a test passes a fixed count.
  changedSinceRun(results: readonly PublishableResult[]): number;
  defaultProjectKey: string;
  // The board's persisted project scope, when one is picked. It fills old artifacts that carry no
  // historical project provenance; a scoped artifact always keeps the project it actually ran.
  selectedProjectKey?: string | undefined;
  // A prior publish of the given artifact on the current site (or undefined); the ledger idempotency
  // read, per run, feeding the republish and pending-attachments banners.
  priorEntryFor(artifactId: string): LedgerEntry | undefined;
}

export interface AttachmentUploadResult {
  readonly uploaded?: readonly PendingAttachment[] | undefined;
  readonly failed: readonly PendingAttachment[];
  readonly cancelled: readonly PendingAttachment[];
  // A sealed snapshot was deleted or failed its integrity check. It has no bytes a retry could send.
  readonly unrecoverable?: readonly { readonly file: PendingAttachment; readonly reason: string }[] | undefined;
  readonly blocked?: readonly { readonly file: PendingAttachment; readonly reason: string }[] | undefined;
  readonly unknown?: {
    readonly file: PendingAttachment;
    readonly operationId: string;
    readonly undispatched: readonly PendingAttachment[];
  } | undefined;
  // A rate-limited batch stops at the refused file, which is the last one in `failed`.
  readonly rateLimited?: {
    readonly reason: string;
    readonly undispatched: readonly PendingAttachment[];
  } | undefined;
}

export function pendingAttachmentRetry(result: AttachmentUploadResult): PendingAttachment[] {
  return [...result.failed, ...result.cancelled, ...(result.unknown?.undispatched ?? []), ...(result.rateLimited?.undispatched ?? [])];
}

export function pendingAttachmentsFor(result: AttachmentUploadResult): PendingAttachment[] {
  return [...pendingAttachmentRetry(result), ...(result.blocked?.map(({ file }) => file) ?? [])];
}

export function attachmentUploadNotes(result: AttachmentUploadResult): string[] {
  const notes = result.blocked?.map(({ file, reason }) => `${file.name}. ${reason}`) ?? [];
  notes.push(...(result.unrecoverable?.map(({ file, reason }) => `${file.name}. ${reason}`) ?? []));
  if (result.unknown !== undefined) {
    const { file, operationId } = result.unknown;
    notes.push(`${file.name} upload outcome unknown. Check the Jira issue for this file. Reference ${operationId}.`);
  }
  if (result.rateLimited !== undefined) {
    const { reason, undispatched: { length } } = result.rateLimited;
    notes.push(`${reason} ${length > 0 ? `The refused file and ${length} unsent ${plural(length, "file")} stay` : "The refused file stays"} pending.`);
  }
  return notes;
}

export type ReserveAttachmentRetry = (file: PendingAttachment) => Promise<AttachmentReservation>;

export async function retryPendingAttachments(deps: {
  ledger: PublishLedger;
  entry: LedgerEntry;
  upload: (files: readonly PendingAttachment[], reserveRetry: ReserveAttachmentRetry) => Promise<AttachmentUploadResult>;
  discard: (files: readonly PendingAttachment[]) => void;
}): Promise<{ remaining: number; uploaded: number; retryable: number; notes: string[] }> {
  const { entry, ledger } = deps;
  const { artifactId, site, pendingAttachments } = entry;
  const identity = publicationIdentity(entry);
  const reserve: ReserveAttachmentRetry = (file) => ledger.reservePendingAttachment(artifactId, site, identity, file.ref);
  const notes: string[] = [];
  const files: PendingAttachment[] = [];
  let uploaded = 0;
  let retryable = 0;
  try {
    for (const file of pendingAttachments) {
      if (isJiraAttachmentFilenameAllowed(file.name)) {
        files.push(file);
        continue;
      }
      const reservation = await reserve(file);
      await reservation.unrecoverable();
      deps.discard([file]);
      notes.push(`${file.name} has characters Jira rejects. Rename the original file and attach it directly in Jira.`);
    }
    if (files.length) {
      const upload = await deps.upload(files, reserve);
      notes.push(...attachmentUploadNotes(upload));
      uploaded = upload.uploaded?.length ?? 0;
      retryable = pendingAttachmentRetry(upload).length;
    }
  } catch (error) {
    if (!(error instanceof PublishLedgerPersistenceError)) {throw error;}
    notes.push("Check Jira before retrying. Specwright could not update pending attachment recovery.", scrubJwtLike(error.message));
  }
  const remaining = ledger.findPublication(artifactId, site, identity)?.pendingAttachments.length ?? 0;
  return { remaining, uploaded, retryable, notes };
}

function attachmentWarning(entry: LedgerEntry): string | undefined {
  const notes: string[] = [];
  if (entry.inFlightAttachments?.length) {
    const names = entry.inFlightAttachments.map((file) => file.name).join(", ");
    notes.push(`Check Jira for ${names} before retrying.`);
  }
  if (entry.unpreparedEvidence) {
    notes.push(`Evidence files left unprepared: ${entry.unpreparedEvidence}. Attach the originals directly in Jira.`);
  }
  return notes.length ? notes.join(" ") : undefined;
}

export interface PublishFlowDeps extends PublishRunSources {
  publishing: Pick<ResultPublishingCapability, "publish">;
  // The run to open on: Run Locally and Publish passes the run it just sealed; Publish Last Run omits it
  // and the newest publishable run wins.
  preselectId?: string | undefined;
  jiraSearchAvailable: boolean;
  // The resolved project universe seeding the dialog's project dropdown. The flow normalizes it through
  // the same `normalizeProjectKeys` the board's scope selector reads.
  knownProjectKeys: readonly string[];
  // Built lazily, only when the dialog is actually about to open (after the no-runs gate), so an
  // empty run list never fires the one allowed pre-confirm call (the `attachment/meta` probe).
  attachments(): Promise<PublishAttachmentsModel>;
  // Renders the dialog and returns the user's selected run + request + attachments, or undefined on
  // cancel/close (→ zero transport).
  presentDialog(model: PublishDialogModel): Promise<PublishDialogResult | undefined>;
  // The same wait after a failed publish, over the form the user already filled in: the surface clears the
  // busy state on the model it is CURRENTLY showing (amendments and all), so this only names the run they
  // picked. Undefined on cancel/close/supersede/closed board, exactly like `presentDialog`.
  presentRetry(selectedRunId: string): Promise<PublishDialogResult | undefined>;
  // Uploads run-level picks + issue-routed evidence to the execution issue AFTER a successful import,
  // returning which failed and which the signal stopped. The same routine backs toast-retry and the
  // pending-attachments banner.
  attachFiles(
    executionKey: string,
    files: readonly PendingAttachment[],
    signal: AbortSignal | undefined,
    operationId: string | undefined,
    attachmentPolicy: Pick<PublishAttachmentsModel, "available" | "uploadLimitBytes">,
    reserveRetry?: ReserveAttachmentRetry | undefined,
  ): Promise<AttachmentUploadResult>;
  sealAttachments(files: readonly string[], uploadLimitBytes: number, signal?: AbortSignal,
    evidence?: { version?: string | undefined; index: number; total: number }): Promise<readonly PendingAttachment[]> | readonly PendingAttachment[];
  reportStatus?(text: string): void;
  discardAttachments?(files: readonly PendingAttachment[]): void;
  // One publish on the ledger: begun before the import, then recorded once it settles or withdrawn once it is
  // refused. A withdrawal that cannot be saved is the caller's to report; it never rejects.
  beginPublish(attempt: OutcomeUnknownLedgerEntry): Promise<void> | void;
  recordPublish(entry: LedgerEntry): Promise<void> | void;
  withdrawPublish(attempt: OutcomeUnknownLedgerEntry): Promise<void> | void;
  // Present only at the production boundary. It makes the initial post-import upload use the same
  // exact-entry reservation as a later Retry action.
  reserveAttachments?(entry: LedgerEntry): ReserveAttachmentRetry;
  persistPreparedAttachment?(entry: LedgerEntry, file: PendingAttachment): Promise<void> | void;
  // No publishable run exists; the message/toast the caller shows instead of an empty dialog.
  reportNoRuns(): void;
  reportSuccess(outcome: PublishOutcome, request: PublishRequest, attachedCount: number): void;
  // Import succeeded but some attachments failed, a resumable partial (§8-P3): the toast reports the
  // count and offers Retry off the ledgered pending files (keyed by `artifactId`). An import is never
  // rolled back for this.
  reportPartialAttachments(
    outcome: PublishOutcome,
    request: PublishRequest,
    attachedCount: number,
    upload: AttachmentUploadResult,
    artifactId: string,
    publicationId: string,
  ): void;
  reportFailure(error: unknown): void;
  // `landed` is present once the import has succeeded: the execution exists on the server whatever the
  // cancel did next, and `pending` is what the upload never got to (on the ledger, replayable from the
  // banner).
  reportCancelled(landed?: { outcome: PublishOutcome; request: PublishRequest; pending: readonly PendingAttachment[] }): void;
  site: string;
  account: string;
  now(): number;
  // Cancels the transport: the import POST and the attachment uploads. The dialog wait is not driven by it.
  signal?: AbortSignal | undefined;
}

// A run's dialog option plus the project its own test keys derived to. The derived key outlives a
// selection that took over the prefill, so the dropdown can still offer it.
interface BuiltRunOption {
  readonly option: PublishRunOption;
  readonly derivedProject: string;
}

function buildRunOption(
  artifact: RunArtifact,
  deps: PublishRunSources,
  scopedProject: string | undefined
): BuiltRunOption {
  const reconciled = publishableResults(artifact);
  const summary = summarizePublishable(reconciled);
  const planKey = artifact.selection.kind === "test-plan-derived" ? artifact.selection.planKey : undefined;
  const runScope = artifact.selection.kind === "all-mapped"
    ? artifact.selection.project
    : undefined;
  const effectiveScope = runScope ?? scopedProject;
  const prior = deps.priorEntryFor(artifact.id);
  const derived = derivePublishProject(reconciled.publishable, deps.defaultProjectKey, deps.projectOf);
  return {
    derivedProject: derived.value,
    option: {
      id: artifact.id,
      label: publishRunLabel(artifact.createdAt, artifact.selection.kind),
      subtitle: publishDialogSubtitle(summary, deps.changedSinceRun(reconciled.publishable)),
      project:
        effectiveScope === undefined ? derived : { value: effectiveScope, fromDerivation: false, fromScope: true },
      defaultSummary: defaultPublishSummary(artifact.createdAt, reconciled.publishable.length),
      ...(planKey !== undefined && planKey !== "" ? { prefillPlanKey: planKey } : {}),
      ...(prior
        ? {
            republish: isOutcomeUnknownEntry(prior) ? {
              target: "possibly succeeded",
              publishedAt: prior.publishedAt,
              mode: prior.mode,
              outcomeUnknown: true,
              operationId: prior.operationId,
            } : {
              target: executionLabel(prior.executionRef ?? ""),
              publishedAt: prior.publishedAt,
              attachmentWarning: attachmentWarning(prior),
              // The banner describes a prior PUBLISH, and `prior` is looked up by a run's artifact id,
              // which a standalone execution create can never carry (its id is namespaced), so the two
              // publish modes stay exhaustive here.
              ...(prior.mode === "create-new" || prior.mode === "append" ? { mode: prior.mode } : {}),
            },
          }
        : {}),
      ...(prior && !isOutcomeUnknownEntry(prior) && prior.pendingAttachments.length > 0
        ? { pendingAttachments: {
            target: executionLabel(prior.executionRef ?? ""), count: prior.pendingAttachments.length,
            publicationId: publicationIdentity(prior),
          } }
        : {}),
    },
  };
}

// The runs the dialog can offer: publishable, and with something left after reconciliation. Exported so
// the command layer's pre-open gate asks exactly what the dropdown will answer.
export function runnableRuns(runs: readonly RunArtifact[]): readonly RunArtifact[] {
  return runs.filter((artifact) => isPublishable(artifact) && publishableResults(artifact).publishable.length > 0);
}

// Folded through the same normalizer as the dropdown, so a blank or lowercase scope cannot reach the
// prefill: whatever normalizes to nothing is no selection at all.
function scopedProjectOf(deps: PublishRunSources): string | undefined {
  return normalizeProjectKeys([deps.selectedProjectKey ?? ""])[0];
}

/**
 * The dialog's run dropdown, newest-first. The flow builds it once when it presents; the Publish surface
 * calls this again whenever the local run history changes under an open dialog, so a run recorded while
 * the user was away lands in the list without a reopen.
 */
export function publishRunOptions(deps: PublishRunSources): readonly PublishRunOption[] {
  const scopedProject = scopedProjectOf(deps);
  return runnableRuns(deps.runs()).map((artifact) => buildRunOption(artifact, deps, scopedProject).option);
}

// The run the user confirmed, together with what publishing it returned.
interface ConfirmedPublish {
  readonly artifact: RunArtifact;
  readonly dialog: PublishDialogResult;
  readonly outcome: PublishOutcome;
  readonly attachments: readonly PendingAttachment[];
  readonly publicationId: string;
}

function ledgerEntryFor(
  deps: PublishFlowDeps,
  artifact: RunArtifact,
  request: PublishRequest,
  outcome: PublishOutcome,
  pendingAttachments: readonly PendingAttachment[],
  publicationId: string
): LedgerEntry {
  const summary = outcome.counts ?? summarizePublishable(publishableResults(artifact));
  return {
    artifactId: artifact.id,
    executionRef: outcome.ref.key,
    site: deps.site,
    account: deps.account,
    publishedAt: deps.now(),
    pendingAttachments,
    publicationId,
    ...(outcome.operationId !== undefined ? { operationId: outcome.operationId } : {}),
    ...(request.mode === "create-new" ? { summary: request.summary } : {}),
    mode: request.mode,
    passed: summary.passed,
    failed: summary.failed,
    skipped: summary.skipped,
    total: summary.total,
  };
}

// The import must never start without its record on disk, or a reload mid-request would forget it happened.
async function recordAttempt(deps: PublishFlowDeps, attempt: OutcomeUnknownLedgerEntry): Promise<void> {
  try {
    await deps.beginPublish(attempt);
  } catch (error) {
    throw new Error(`Nothing was published because its recovery record could not be saved. ${scrubJwtLike(errMsg(error))}`);
  }
}

// The boundary judges a response only once the provider has answered, so an answer it cannot read says
// nothing about whether the import landed.
function unknownOutcome(error: unknown, operationId: string): RemoteOutcomeUnknownError | undefined {
  return remoteOutcomeUnknown(error)
    ?? (error instanceof IntegrationAdapterError && error.code === "malformed-response"
      ? new RemoteOutcomeUnknownError("The publish", operationId, error.message)
      : undefined);
}

// Present, publish, and on a definite failure come back to the same dialog instead of dropping the user on an idle
// tab: the retry keeps the run they picked and the form they filled in, so a bad key or a transient 500 is
// one more click rather than a re-pick. Undefined once they cancel, or once the run they picked is gone.
//
// The confirmed id is resolved against the runs AS THEY STAND, not against the list the dialog opened on:
// the dropdown refreshes itself while it sits there, so the newest run is exactly the one the opening
// snapshot would refuse. A pick that is in neither is a run the history lost meanwhile, and it is reported
// rather than dropped, since the user pressed Publish and is owed an answer.
async function confirmAndPublish(
  deps: PublishFlowDeps,
  model: PublishDialogModel
): Promise<ConfirmedPublish | undefined> {
  let answer = await deps.presentDialog(model);
  while (answer !== undefined) {
    const dialog = answer;
    if (deps.signal?.aborted) {
      deps.reportCancelled();
      return undefined;
    }
    const artifact = runnableRuns(deps.runs()).find((candidate) => candidate.id === dialog.runId);
    if (artifact === undefined) {
      deps.reportFailure(new Error("That run is no longer in this workspace's run history, so it cannot be published."));
      return undefined;
    }
    // Providers can consume their batch. The dialog and ledger still need the cached results.
    const results = publishableResults(artifact).publishable.map((result) => ({ ...result }));
    const attempt = publishAttempt({
      artifactId: artifact.id, site: deps.site, account: deps.account, publishedAt: deps.now(), mode: dialog.request.mode,
    });
    let attachments: readonly PendingAttachment[] | undefined;
    let recorded = false;
    try {
      attachments = await deps.sealAttachments(dialog.attachments, model.attachments.uploadLimitBytes, deps.signal);
      await recordAttempt(deps, attempt);
      recorded = true;
      try {deps.reportStatus?.("Importing results…");} catch { /* optional status */ }
      return {
        artifact,
        dialog,
        attachments,
        publicationId: publicationIdentity(attempt),
        outcome: await deps.publishing.publish({ ...artifact, results, preflight: [] }, dialog.request, deps.signal),
      };
    } catch (error) {
      if (attachments !== undefined) {deps.discardAttachments?.(attachments);}
      const ambiguity = unknownOutcome(error, publicationIdentity(attempt));
      if (ambiguity) {
        try {
          await deps.recordPublish({ ...attempt, operationId: ambiguity.operationId });
        } catch { /* the record saved before the import still marks this publish as unknown */ }
        deps.reportFailure(ambiguity);
        return undefined;
      }
      if (recorded) {await deps.withdrawPublish(attempt);}
      const cancelled = deps.signal?.aborted === true;
      if (cancelled && rateLimitRefusal(error) === undefined) {
        deps.reportCancelled();
      } else {
        deps.reportFailure(error);
      }
      if (cancelled) {return undefined;}
      answer = await deps.presentRetry(dialog.runId);
    }
  }
  return undefined;
}

/**
 * The publish flow (vscode-free): filter the runs to the publishable ones with something left after
 * reconciliation, build the multi-run View 3 dialog (newest-first dropdown, per-run project prefill and
 * banners), present it, and, on an explicit confirm, hand the SELECTED run + request to the publishing
 * capability. The capability's single import POST creates the execution WITH results; nothing runs
 * remotely. Only AFTER a successful import are run-level attachments and issue-routed evidence uploaded;
 * a failed upload records the pending files on the ledger and offers Retry, never rolling back the import.
 * A run already on the ledger shows an inline republish banner (no modal); submit proceeds directly.
 * The ledger holds an unknown outcome from before the import until its answer. A definite import failure
 * withdraws it and keeps the dialog on the picked run for a retry; an outcome that stays unknown keeps the
 * record, with the provider's operation ID, and settles the tab.
 * No publishable run, or cancel/close, makes ZERO transport calls.
 * An aborted `signal` stops the transport at the next boundary; that is reported as cancelled, and never
 * re-offers the dialog.
 */
export async function runPublishFlow(deps: PublishFlowDeps): Promise<void> {
  if (runnableRuns(deps.runs()).length === 0) {
    deps.reportNoRuns();
    return;
  }

  // The runs gate passed → the dialog will open, so this is the moment (and only moment) the attachments
  // model + its `attachment/meta` probe are built.
  const attachments = await deps.attachments();
  const runnable = runnableRuns(deps.runs());
  const newest = runnable[0];
  if (newest === undefined) {
    deps.reportNoRuns();
    return;
  }
  const scopedProject = scopedProjectOf(deps);
  const built = runnable.map((artifact) => buildRunOption(artifact, deps, scopedProject));
  const selectedRunId =
    deps.preselectId !== undefined && runnable.some((artifact) => artifact.id === deps.preselectId)
      ? deps.preselectId
      : newest.id;

  const confirmed = await confirmAndPublish(
    deps,
    {
      title: "Publish run results",
      runs: built.map((run) => run.option),
      selectedRunId,
      jiraSearchAvailable: deps.jiraSearchAvailable,
      // Under a selection the run-derived keys are no longer the prefill, so they join the dropdown
      // to stay one pick away.
      knownProjectKeys: normalizeProjectKeys([
        ...deps.knownProjectKeys,
        ...(scopedProject === undefined ? [] : built.map((run) => run.derivedProject)),
      ]),
      attachments,
    }
  );
  if (confirmed === undefined) {
    return;
  }
  const { artifact, dialog } = confirmed;
  const warnings = [...confirmed.outcome.warnings];
  const uploadable = hasExecutionRef(confirmed.outcome.ref.key);
  const evidencePaths = new Set(confirmed.outcome.issueEvidenceFiles ?? []);
  for (const selected of dialog.attachments) {evidencePaths.delete(selected);}
  const files = [...confirmed.attachments];
  // The confirmed Xray execution is durable before optional evidence preparation begins. Each automatic
  // evidence snapshot joins this exact record immediately after sealing, never in a final bulk replace.
  const checkpoint = {
    ...ledgerEntryFor(deps, artifact, dialog.request, confirmed.outcome, files, confirmed.publicationId),
    ...(evidencePaths.size ? { unpreparedEvidence: evidencePaths.size } : {}),
  };
  const reserveRetry = uploadable ? deps.reserveAttachments?.(checkpoint) : undefined;
  if (reserveRetry !== undefined) {
    try {
      await deps.recordPublish(checkpoint);
    } catch (error) {
      deps.reportFailure(new Error(
        `Results may have been published, but recovery state was not saved. Confirm ${confirmed.outcome.ref.key} in Xray and Jira before retrying attachments. ${scrubJwtLike(errMsg(error))}`
      ));
      return;
    }
  }
  let skipped = 0;
  let handled = 0;
  let firstSkip: string | undefined;
  if (uploadable && attachments.available) {
    for (const evidencePath of evidencePaths) {
      if (deps.signal?.aborted) {break;}
      try {
        const sealed = await deps.sealAttachments([evidencePath], attachments.uploadLimitBytes, deps.signal, {
          version: confirmed.outcome.issueEvidenceVersions?.get(evidencePath), index: handled + 1, total: evidencePaths.size,
        });
        if (reserveRetry !== undefined) {
          for (const file of sealed) {await deps.persistPreparedAttachment?.(checkpoint, file);}
        }
        files.push(...sealed);
      } catch (error) {
        if (error instanceof PublishLedgerPersistenceError) {
          deps.reportFailure(new Error(
            `Results may have been published, but recovery state was not saved. Confirm ${confirmed.outcome.ref.key} in Xray and Jira before retrying attachments. ${scrubJwtLike(errMsg(error))}`
          ));
          return;
        }
        if (deps.signal?.aborted) {break;}
        skipped += 1;
        firstSkip ??= scrubJwtLike(errMsg(error));
      }
      handled += 1;
    }
    const unsealed = evidencePaths.size - handled;
    if (unsealed > 0 && deps.signal?.aborted) {
      warnings.push(`Skipped ${unsealed} Jira evidence ${unsealed === 1 ? "file" : "files"} because attachment preparation was cancelled.`);
    }
  } else if (evidencePaths.size > 0 || (!uploadable && files.length > 0)) {
    const reason = uploadable ? attachments.reason ?? "Jira attachments are unavailable" : "there is no issue to attach them to";
    warnings.push(`attachments not uploaded: ${reason}`);
  }
  if (firstSkip !== undefined) {
    warnings.push(skipped === 1 ? `Skipped Jira evidence: ${firstSkip}` : `Skipped ${skipped} Jira evidence files. First failure: ${firstSkip}`);
  }
  let upload: AttachmentUploadResult = { failed: [], cancelled: [] };
  if (uploadable && files.length > 0) {
    try {
      upload = reserveRetry === undefined
        ? await deps.attachFiles(confirmed.outcome.ref.key, files, deps.signal, confirmed.outcome.operationId, attachments)
        : await deps.attachFiles(confirmed.outcome.ref.key, files, deps.signal, confirmed.outcome.operationId, attachments, reserveRetry);
    } catch {
      // No attachment was dispatched when preparation of the upload itself failed.
      upload = deps.signal?.aborted ? { failed: [], cancelled: files } : { failed: files, cancelled: [] };
    }
  }
  warnings.push(...attachmentUploadNotes(upload));
  const outcome = warnings.length === confirmed.outcome.warnings.length
    ? confirmed.outcome
    : { ...confirmed.outcome, warnings };
  const pending = pendingAttachmentsFor(upload);

  if (reserveRetry === undefined) {
    try {
      await deps.recordPublish(ledgerEntryFor(deps, artifact, dialog.request, outcome, pending, confirmed.publicationId));
    } catch (error) {
      deps.discardAttachments?.(files);
      deps.reportFailure(error);
      return;
    }
  }

  const attachedCount = uploadable ? upload.uploaded?.length ??
    (files.length - pending.length - Number(upload.unknown !== undefined) - (upload.unrecoverable?.length ?? 0)) : 0;
  // A cancel that also left a failure behind is still one interrupted upload, so it reports once, over
  // the whole pending set the ledger took.
  if (upload.cancelled.length > 0 || deps.signal?.aborted) {
    if (!uploadable) {deps.discardAttachments?.(files);}
    deps.reportCancelled({ outcome, request: dialog.request, pending });
    return;
  }
  if (pending.length > 0 || upload.unknown !== undefined || upload.unrecoverable?.length) {
    deps.reportPartialAttachments(outcome, dialog.request, attachedCount, upload, artifact.id, publicationIdentity(checkpoint));
    return;
  }
  deps.discardAttachments?.(files);
  deps.reportSuccess(outcome, dialog.request, attachedCount);
}
