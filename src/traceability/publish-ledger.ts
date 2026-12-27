import { randomUUID } from "node:crypto";
import type { Memento } from "vscode";
import { Logger } from "../utils/logger";
import { isBareSiteHost, normalizeSiteUrl } from "../utils/site-url";
import { isAttachmentSnapshot, type AttachmentSnapshot } from "./attachment-spool";
import { isPossibleStoredRecord, openStoredHistory, storedRunIdentity } from "./stored-history";

export type PendingAttachment = AttachmentSnapshot;

export interface AttachmentReservation {
  restore(): Promise<void>;
  confirm(): Promise<void>;
  unrecoverable(): Promise<void>;
  uncertain(): Promise<void>;
}

// One recorded publish. `account` is the non-secret clientId (§7, never derived from a secret);
// `site` scopes the entry so a stale-site key never confuses the current connection. `executionRef`
// is the created/appended execution KEY (the browse-link identity). `pendingAttachments` are opaque
// sealed snapshot records; the resume/retry routine replays them WITHOUT re-importing or rereading a
// mutable user path, and clears the ones that then succeed.
//
// `summary`, `mode`, the passed/failed/skipped counts, and `total` back the Executions board (what
// this workspace has published). They are optional because entries written before the ledger recorded
// them have none; readers render a dash rather than migrating the store. `total` is the whole
// publishable count: it can exceed passed+failed+skipped when a result timed out or was interrupted,
// so the board reads it for Imported and dashes the pass rate when the three counts do not add up.
export interface LedgerEntry {
  readonly artifactId: string;
  readonly kind?: "published" | "outcome-unknown" | undefined;
  readonly executionRef?: string | undefined;
  readonly site: string;
  readonly account: string;
  readonly publishedAt: number;
  readonly pendingAttachments: readonly PendingAttachment[];
  // A publish operation is distinct from its run: a later republish of the same run must never let an
  // old Retry action select its attachments. New entries persist this identity; older records derive a
  // stable identity from their immutable fields below.
  readonly publicationId?: string | undefined;
  // Count only. Never persist absolute evidence paths as instructions to read on restart.
  readonly unpreparedEvidence?: number | undefined;
  // After dispatch, keep uncertain copies for inspection and never retry them automatically.
  readonly inFlightAttachments?: readonly PendingAttachment[] | undefined;
  readonly operationId?: string | undefined;
  readonly summary?: string | undefined;
  // `created-empty` is a standalone execution create: no run behind it, no results, nothing attached.
  readonly mode?: "create-new" | "append" | "created-empty" | undefined;
  readonly passed?: number | undefined;
  readonly failed?: number | undefined;
  readonly skipped?: number | undefined;
  readonly total?: number | undefined;
}

export interface OutcomeUnknownLedgerEntry extends LedgerEntry {
  readonly kind: "outcome-unknown";
  readonly executionRef?: undefined;
  readonly operationId: string;
  readonly mode: "create-new" | "append";
  readonly pendingAttachments: readonly PendingAttachment[];
}

export function isOutcomeUnknownEntry(entry: LedgerEntry): entry is OutcomeUnknownLedgerEntry {
  return entry.kind === "outcome-unknown";
}

// The record of a publish before its answer. Its own ID stands in as the operation ID until the provider
// names one, so a record left by a closed window carries an ID that only this extension's log knows.
export function publishAttempt(
  publish: Pick<OutcomeUnknownLedgerEntry, "artifactId" | "site" | "account" | "publishedAt" | "mode">
): OutcomeUnknownLedgerEntry {
  const id = randomUUID();
  return { ...publish, kind: "outcome-unknown", pendingAttachments: [], publicationId: id, operationId: id };
}

// Applied whenever an entry is recorded. An import in flight is held out of the trim and adds one entry on
// top; one whose window closed before it settled counts as an ordinary entry at the next record.
const MAX_ENTRIES = 50;

// A standalone execution create has no run artifact, so it borrows the `artifactId` slot under this
// namespace: `standalone:<KEY>`. Run artifacts are `randomUUID` values, which can never start with it, so
// every artifactId reader here and on the board (`findLedgerEntry`, `withUpdatedPending`, and by
// extension the republish banner and the pending-attachment replay) is looking up an id a real run gave
// it and can never resolve to a standalone entry.
export const STANDALONE_ARTIFACT_PREFIX = "standalone:";

// Prepend the newest entry and cap the list. An entry of the same publication is replaced: a publish
// records its unknown outcome before the import and settles that same record afterwards. At 50 the ledger
// is both the idempotency source (the re-publish banner reads the matching entry) and the Executions
// board's local publish history.
export function withLedgerEntry(entries: readonly LedgerEntry[], entry: LedgerEntry): LedgerEntry[] {
  return [entry, ...withoutPublication(entries, entry)].slice(0, MAX_ENTRIES);
}

function withoutPublication(entries: readonly LedgerEntry[], entry: LedgerEntry): LedgerEntry[] {
  const settled = findLedgerPublication(entries, entry.artifactId, entry.site, publicationIdentity(entry));
  return entries.filter((existing) => existing !== settled);
}

function matchesRun(entry: LedgerEntry, artifactId: string, site: string): boolean {
  return entry.site === site && storedRunIdentity(entry.artifactId) === storedRunIdentity(artifactId);
}

// The most recent entry for this artifact ON THE CURRENT SITE; the idempotency banner reads it.
// Site-scoping is deliberate: a key published under a different site says nothing about this one.
export function findLedgerEntry(
  entries: readonly LedgerEntry[],
  artifactId: string,
  site: string
): LedgerEntry | undefined {
  return entries.find((entry) => matchesRun(entry, artifactId, site));
}

export function publicationIdentity(entry: LedgerEntry): string {
  return entry.publicationId
    ?? entry.operationId
    ?? `${entry.artifactId}\u0000${entry.site}\u0000${entry.publishedAt}\u0000${entry.executionRef ?? ""}`;
}

export function findLedgerPublication(
  entries: readonly LedgerEntry[],
  artifactId: string,
  site: string,
  publicationId: string,
): LedgerEntry | undefined {
  return entries.find((entry) =>
    matchesRun(entry, artifactId, site) && publicationIdentity(entry) === publicationId
  );
}

// Replaces the pending list of the NEWEST matching entry only (order preserved); the resume/retry
// routine records which files are still pending after a replay. A republished run has one entry per
// publish (recordPublish prepends), so touching only the first match keeps an earlier publish's
// pending record intact. A no-op when nothing matches.
export function withUpdatedPending(
  entries: readonly LedgerEntry[],
  artifactId: string,
  site: string,
  pendingAttachments: readonly AttachmentSnapshot[]
): LedgerEntry[] {
  const newest = entries.findIndex((entry) => matchesRun(entry, artifactId, site));
  return entries.map((entry, index) => (index === newest ? { ...entry, pendingAttachments } : entry));
}

function isOptional(value: unknown, guard: (value: unknown) => boolean): boolean {
  return value === undefined || guard(value);
}

function scopedSite(value: unknown): string | undefined {
  if (typeof value !== "string") {return undefined;}
  const host = normalizeSiteUrl(value);
  if (host.endsWith(".")) {return undefined;}
  try {
    return isBareSiteHost(host) ? host : undefined;
  } catch {return undefined;}
}

function validArtifactId(value: unknown): value is string {
  return typeof value === "string" && /^\S+$/.test(value);
}

interface StoredPublishedLedgerEntry extends Omit<LedgerEntry, "pendingAttachments" | "inFlightAttachments"> {
  readonly pendingAttachments: readonly (AttachmentSnapshot | string)[];
  // Count only. Never persist absolute evidence paths as instructions to read on restart.
  readonly unpreparedEvidence?: number | undefined;
  readonly inFlightAttachments?: readonly (AttachmentSnapshot | string)[] | undefined;
}

type StoredLedgerEntry = StoredPublishedLedgerEntry | OutcomeUnknownLedgerEntry;

function isValidEntry(value: unknown): value is StoredLedgerEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  const isNumber = (v: unknown): boolean => typeof v === "number";
  const common = (
    validArtifactId(entry["artifactId"]) &&
    typeof entry["site"] === "string" &&
    typeof entry["account"] === "string" &&
    typeof entry["publishedAt"] === "number" &&
    Array.isArray(entry["pendingAttachments"]) &&
    entry["pendingAttachments"].every((item) => typeof item === "string" || isAttachmentSnapshot(item)) &&
    (entry["inFlightAttachments"] === undefined ||
      (Array.isArray(entry["inFlightAttachments"]) && entry["inFlightAttachments"].every(isAttachmentSnapshot))) &&
    isOptional(entry["unpreparedEvidence"], (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0) &&
    isOptional(entry["publicationId"], (v) => typeof v === "string") &&
    isOptional(entry["operationId"], (v) => typeof v === "string")
  );
  if (!common) {return false;}
  if (entry["kind"] === "outcome-unknown") {
    return entry["executionRef"] === undefined
      && typeof entry["operationId"] === "string"
      && (entry["mode"] === "create-new" || entry["mode"] === "append")
      && (entry["pendingAttachments"] as unknown[]).length === 0;
  }
  return typeof entry["executionRef"] === "string" &&
    (entry["kind"] === undefined || entry["kind"] === "published") &&
    isOptional(entry["summary"], (v) => typeof v === "string") &&
    isOptional(entry["mode"], (v) => v === "create-new" || v === "append" || v === "created-empty") &&
    isOptional(entry["passed"], isNumber) &&
    isOptional(entry["failed"], isNumber) &&
    isOptional(entry["skipped"], isNumber) &&
    isOptional(entry["total"], isNumber);
}

// The Memento-backed publish ledger (mirrors RunArtifactStore): the last few publishes, newest
// first, persisted so the idempotency banner survives a reload. Logic lives in the pure functions
// above; this thin adapter only reads/writes the store.
export class PublishLedger {
  private static readonly STORAGE_KEY = "specwright.publishLedger";

  private readonly history: ReturnType<typeof openStoredHistory<LedgerEntry>>["history"];
  private entries: LedgerEntry[];
  // Memory only, so a reload mid-import shows the attempt for what it then is: an unknown outcome.
  // One slot is enough because `TraceabilityPublishCommands.runPublish` allows one publish at a time.
  private importing: string | undefined;
  private mutation: Promise<void> = Promise.resolve();
  private readonly initialization: Promise<void>;
  private initialized = false;

  constructor(
    private readonly memento: Memento,
    private readonly logger: Logger
  ) {
    const stored = memento.get<unknown>(PublishLedger.STORAGE_KEY);
    let legacyCount = 0;
    const { slots, history } = openStoredHistory<LedgerEntry>(stored, (entry) => {
      if (!isValidEntry(entry)) {return undefined;}
      const site = entry.site === "" ? "" : scopedSite(entry.site);
      if (site === undefined) {return undefined;}
      legacyCount += entry.pendingAttachments.filter((item) => typeof item === "string").length;
      return entry.kind === "outcome-unknown"
        ? { ...entry, site } as OutcomeUnknownLedgerEntry
        : {
            ...entry,
            site,
            pendingAttachments: entry.pendingAttachments.filter(isAttachmentSnapshot),
            ...(entry.inFlightAttachments === undefined
              ? {}
              : { inFlightAttachments: entry.inFlightAttachments.filter(isAttachmentSnapshot) }),
          } as LedgerEntry;
    }, (entry) => JSON.stringify([entry.artifactId, entry.site, publicationIdentity(entry)]));
    this.history = history;
    this.entries = slots.flatMap(({ known }) => (known === undefined ? [] : [known]));
    if (!this.history.writable) {
      this.initialization = Promise.reject(new PublishLedgerPersistenceError("This version cannot read the saved publish ledger."));
    } else if (legacyCount > 0) {
      this.logger.warn("Discarded legacy pending attachment paths; select the files again", { discarded: legacyCount });
      this.initialization = this.persist(this.entries).then(
        () => {this.initialized = true;},
        () => {throw new PublishLedgerPersistenceError("Reload the window to retry ledger recovery.");}
      );
    } else {
      this.initialized = true;
      this.initialization = Promise.resolve();
    }
    // Construction cannot await Memento. Keep the rejection observable through `ready` and mutations.
    this.initialization.catch(() => undefined);
  }

  public ready(): Promise<void> {
    return this.initialization;
  }

  public get recovered(): boolean {
    return this.initialized;
  }

  public get allowsSnapshotCleanup(): boolean {
    return this.history.writable && !this.history.unfamiliar.some(isPossibleStoredRecord);
  }

  private requireReadablePublication(artifactId: string, site: string): void {
    const currentSite = scopedSite(site);
    const currentId = storedRunIdentity(artifactId);
    const mayMatch = this.history.unfamiliar.some((value) => {
      if (!isPossibleStoredRecord(value)) {return false;}
      if (typeof value === "string") {return true;}
      const entry = value as Record<string, unknown>;
      const savedId = entry["artifactId"];
      if (validArtifactId(savedId) && storedRunIdentity(savedId) !== currentId) {return false;}
      const savedSite = scopedSite(entry["site"]);
      return savedSite === undefined || currentSite === undefined || savedSite === currentSite;
    });
    if (mayMatch || (site !== "" && this.entries.some((entry) => matchesRun(entry, artifactId, "")))) {
      throw new PublishLedgerPersistenceError("A saved publication may concern this run and requires a newer version of Specwright.");
    }
  }

  public find(artifactId: string, site: string): LedgerEntry | undefined {
    return findLedgerEntry(this.settled(), artifactId, site);
  }

  public findPublication(artifactId: string, site: string, publicationId: string): LedgerEntry | undefined {
    return findLedgerPublication(this.entries, artifactId, site, publicationId);
  }

  // Entries for the current site only; the tree/board never renders another site's keys.
  public entriesForSite(site: string): LedgerEntry[] {
    return this.settled().filter((entry) => entry.site === site);
  }

  private settled(): LedgerEntry[] {
    return this.entries.filter((entry) => publicationIdentity(entry) !== this.importing);
  }

  // Saves an import's record before it is sent. It evicts nothing, since the import may yet be refused, and
  // stays out of every reader's sight until `record` settles it.
  public begin(attempt: OutcomeUnknownLedgerEntry): Promise<void> {
    return this.update((current) => {
      this.requireReadablePublication(attempt.artifactId, attempt.site);
      this.importing = publicationIdentity(attempt);
      return { next: [attempt, ...current], result: undefined };
    });
  }

  public record(entry: LedgerEntry): Promise<AttachmentSnapshot[]> {
    const saved = this.update((current) => {
      const inFlight = current.filter((item) =>
        publicationIdentity(item) === this.importing && this.importing !== publicationIdentity(entry));
      const next = [...inFlight, ...withLedgerEntry(this.settled(), entry)];
      const retained = new Set(next.flatMap((item) => [
        ...item.pendingAttachments.map((snapshot) => snapshot.ref),
        ...(item.inFlightAttachments ?? []).map((snapshot) => snapshot.ref),
      ]));
      const evicted = current.flatMap((item) => [
        ...item.pendingAttachments,
        ...(item.inFlightAttachments ?? []),
      ]).filter((snapshot) => !retained.has(snapshot.ref));
      return { next, result: this.allowsSnapshotCleanup ? evicted : [] };
    });
    // Even when the save fails: the attempt must then warn before a republish.
    return saved.finally(() => {
      if (this.importing === publicationIdentity(entry)) {this.importing = undefined;}
    });
  }

  // Takes back the record of a publish the remote service definitely refused.
  public withdraw(attempt: OutcomeUnknownLedgerEntry): Promise<void> {
    return this.update((current) => {
      const next = withoutPublication(current, attempt);
      // The refusal stands even when this save fails, and the next save then clears the stored record.
      this.entries = next;
      return { next, result: undefined };
    });
  }

  // Replay result for the resume/retry routine: the still-pending files replace the entry's list, so a
  // fully-cleared upload leaves an empty `pendingAttachments` and a reload shows no outstanding work.
  public setPendingAttachments(
    artifactId: string,
    site: string,
    pendingAttachments: readonly AttachmentSnapshot[]
  ): Promise<AttachmentSnapshot[]> {
    return this.update((current) => {
      const before = findLedgerEntry(current, artifactId, site)?.pendingAttachments ?? [];
      const next = withUpdatedPending(current, artifactId, site, pendingAttachments);
      const retained = new Set(pendingAttachments.map((snapshot) => snapshot.ref));
      return { next, result: this.allowsSnapshotCleanup ? before.filter((snapshot) => !retained.has(snapshot.ref)) : [] };
    });
  }

  /**
   * Reserves one exact pending reference in the same persisted mutation that marks it in flight. A
   * competing retry therefore sees it absent and cannot send duplicate bytes. The returned transitions
   * only ever touch that same entry/reference, so a newer publication cannot be overwritten by a stale
   * notification.
   */
  public reservePendingAttachment(
    artifactId: string,
    site: string,
    publicationId: string,
    ref: string,
  ): Promise<AttachmentReservation> {
    return this.update((current) => {
      this.requireReadablePublication(artifactId, site);
      const index = current.findIndex((entry) =>
        matchesRun(entry, artifactId, site) && publicationIdentity(entry) === publicationId
      );
      const entry = current[index];
      const pendingIndex = entry?.pendingAttachments.findIndex((item) => item.ref === ref) ?? -1;
      const file = entry?.pendingAttachments[pendingIndex];
      if (index < 0 || file === undefined) {
        throw new PublishLedgerPersistenceError("The attachment is no longer pending for this publication.");
      }
      const next = current.map((candidate, candidateIndex) => {
        if (candidateIndex !== index) {return candidate;}
        return {
          ...candidate,
          pendingAttachments: candidate.pendingAttachments.filter((item) => item.ref !== ref),
          inFlightAttachments: [...(candidate.inFlightAttachments ?? []), file],
        };
      });
      return {
        next,
        result: this.reservation(artifactId, site, publicationId, file, pendingIndex),
      };
    });
  }

  public addPendingAttachment(
    artifactId: string,
    site: string,
    publicationId: string,
    file: AttachmentSnapshot,
  ): Promise<void> {
    return this.update((current) => {
      const index = current.findIndex((entry) =>
        matchesRun(entry, artifactId, site) && publicationIdentity(entry) === publicationId
      );
      const entry = current[index];
      if (index < 0 || entry === undefined) {
        throw new PublishLedgerPersistenceError("The publication is no longer available for attachment recovery.");
      }
      const alreadyTracked = [...entry.pendingAttachments, ...(entry.inFlightAttachments ?? [])]
        .some((item) => item.ref === file.ref);
      const next = alreadyTracked
        ? [...current]
        : current.map((candidate, candidateIndex) => {
            if (candidateIndex !== index) {return candidate;}
            return {
              ...candidate,
              pendingAttachments: [...candidate.pendingAttachments, file],
              unpreparedEvidence: Math.max(0, (candidate.unpreparedEvidence ?? 0) - 1),
            };
          });
      return { next, result: undefined };
    });
  }

  public pendingSnapshots(): AttachmentSnapshot[] {
    return this.entries.flatMap((entry) => [
      ...entry.pendingAttachments.filter(isAttachmentSnapshot),
      ...(entry.inFlightAttachments ?? []).filter(isAttachmentSnapshot),
    ]);
  }

  public async discardSnapshotRefs(refs: readonly string[]): Promise<void> {
    if (refs.length === 0) {return;}
    if (!this.allowsSnapshotCleanup) {
      throw new PublishLedgerPersistenceError("Saved publications require a newer version of Specwright to clean up attachments.");
    }
    const removed = new Set(refs);
    await this.update((current) => ({
      next: current.map((entry) => ({
        ...entry,
        pendingAttachments: entry.pendingAttachments.filter((item) => !removed.has(item.ref)),
        inFlightAttachments: entry.inFlightAttachments?.filter((item) => !removed.has(item.ref)),
      })),
      result: undefined,
    }));
    this.logger.warn("Expired pending attachment snapshots were discarded", { discarded: refs.length });
  }

  // Drops every site's entries and returns how many went. Site-wide on purpose: this is machine-local
  // history, and the command that calls it asks for the whole ledger explicitly.
  public clear(): Promise<{ readonly removed: number; readonly snapshots: readonly AttachmentSnapshot[] }> {
    return this.update((current) => ({
      next: [],
      result: { removed: current.length, snapshots: this.allowsSnapshotCleanup ? current.flatMap((entry) => [
        ...entry.pendingAttachments,
        ...(entry.inFlightAttachments ?? []),
      ]) : [] },
    }));
  }

  private update<T>(
    transform: (current: readonly LedgerEntry[]) => { readonly next: LedgerEntry[]; readonly result: T }
  ): Promise<T> {
    const task = Promise.all([this.initialization, this.mutation]).then(async () => {
      const { next, result } = transform(this.entries);
      await this.persist(next);
      this.entries = next;
      return result;
    });
    this.mutation = task.then(() => undefined, () => undefined);
    return task;
  }

  private reservation(
    artifactId: string,
    site: string,
    publicationId: string,
    file: AttachmentSnapshot,
    pendingIndex: number,
  ): AttachmentReservation {
    const transition = (to: "pending" | "discard" | "uncertain"): Promise<void> => this.update((current) => {
      const index = current.findIndex((entry) =>
        matchesRun(entry, artifactId, site) && publicationIdentity(entry) === publicationId
      );
      const entry = current[index];
      if (index < 0 || entry === undefined || !(entry.inFlightAttachments ?? []).some((item) => item.ref === file.ref)) {
        throw new PublishLedgerPersistenceError("The attachment reservation is no longer active for this publication.");
      }
      const next = current.map((candidate, candidateIndex) => {
        if (candidateIndex !== index) {return candidate;}
        return {
          ...candidate,
          inFlightAttachments: candidate.inFlightAttachments?.filter((item) => item.ref !== file.ref),
          ...(to === "pending" ? {
            pendingAttachments: [
              ...candidate.pendingAttachments.slice(0, pendingIndex), file, ...candidate.pendingAttachments.slice(pendingIndex),
            ],
          } : {}),
        };
      });
      return { next, result: undefined };
    });
    return {
      restore: () => transition("pending"),
      confirm: () => transition("discard"),
      unrecoverable: () => transition("discard"),
      // The in-flight durable record is intentionally retained after an uncertain response.
      uncertain: () => Promise.resolve(),
    };
  }

  private async persist(entries: readonly LedgerEntry[]): Promise<void> {
    try {
      await Promise.resolve(this.memento.update(PublishLedger.STORAGE_KEY, this.history.merge(entries)));
    } catch (error) {
      this.logger.error("Failed to persist the publish ledger");
      throw new PublishLedgerPersistenceError(error);
    }
  }
}

export class PublishLedgerPersistenceError extends Error {
  constructor(cause: unknown) {
    super(`Publish recovery state could not be saved: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "PublishLedgerPersistenceError";
  }
}
