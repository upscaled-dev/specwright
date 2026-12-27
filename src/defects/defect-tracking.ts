import { createHash } from "node:crypto";
import type { Memento } from "vscode";
import { RetryableRemoteError } from "../xray/remote-operation";
import type { DefectCase, TrackedDefect, TrackingState } from "../webview/defects-protocol";
import type { DefectCases } from "./defect-cases";
import { matchesDefectCase, type DefectTrackingScope } from "./defect-tracking-scope";
import { DefectJiraAccessError, type DefectJiraConnection } from "./jira-defects";
import { mergeTrackedDefects, searchTrackedDefects, TRACKED_DEFECT_LIMIT, type TrackedDefectSearch } from "./jira-defect-tracking";

const CACHE_KEY = "specwright.defects.tracking.v1";
const CACHE_AGE = 7 * 24 * 60 * 60 * 1000;
const CACHE_BYTES = 512 * 1024;

type Snapshot = TrackedDefectSearch & { readonly syncedAt: number };
type StoredSnapshot = { readonly key: string; readonly snapshot: Snapshot };

export class DefectTracking {
  private session = new AbortController();
  private epoch = 0;
  private key: string | undefined;
  private snapshot: Snapshot | undefined;
  private health: TrackingState["health"] = "disconnected";
  private reading: Promise<TrackedDefectSearch | undefined> | undefined;
  private indexing: AbortController | undefined;
  private pendingSave = Promise.resolve();
  private names: DefectCases | undefined;
  private restore = true;

  constructor(
    private readonly storage: Pick<Memento, "get" | "update">,
    private readonly changed: () => void,
    private readonly readCases: (signal: AbortSignal) => Promise<DefectCases | undefined>,
  ) {}

  public get signal(): AbortSignal {return this.session.signal;}
  public get revision(): number {return this.epoch;}
  public get writable(): boolean {return this.health === "ready";}
  /** Why the last checkout scan could not confirm unique case IDs. */
  public get blockedScan(): string | undefined {return this.names?.incomplete;}

  public reset(purge: boolean): Promise<void> {
    this.session.abort();
    this.session = new AbortController();
    this.epoch += 1;
    this.key = undefined;
    this.snapshot = undefined;
    this.health = "disconnected";
    this.reading = undefined;
    this.cancelIndex();
    this.names = undefined;
    this.changed();
    return purge ? this.purge() : Promise.resolve();
  }

  public settled(): Promise<void> {return this.pendingSave;}

  public connect(connection: DefectJiraConnection, scope: DefectTrackingScope): void {
    const key = createHash("sha256").update(JSON.stringify([
      connection.site, connection.credentials.email.trim().toLowerCase(), scope.suite, [...scope.projects].sort(),
    ])).digest("hex");
    if (this.key === key) {return;}
    const cached = this.restore ? this.storage.get<StoredSnapshot>(CACHE_KEY) : undefined;
    const current = cached?.snapshot;
    this.key = key;
    this.snapshot = cached?.key === key && current && Date.now() - current.syncedAt < CACHE_AGE &&
      current.issues.length <= TRACKED_DEFECT_LIMIT ? current : undefined;
    this.health = "loading";
    this.changed();
  }

  public state(scope: DefectTrackingScope): TrackingState {
    const issues = this.snapshot?.issues ?? [];
    return {
      epoch: this.epoch, suite: scope.suite, projects: scope.projects, issues,
      health: this.health, syncedAt: this.snapshot?.syncedAt, incomplete: this.snapshot?.incomplete,
      caseNames: this.names?.named(issues.flatMap(({ cases }) => cases)),
    };
  }

  public refresh(connection: DefectJiraConnection, scope: DefectTrackingScope): Promise<TrackedDefectSearch | undefined> {
    if (this.reading) {return this.reading;}
    const { signal } = connection;
    const epoch = this.epoch;
    const reading = searchTrackedDefects(connection, scope).then((result) => {
      if (signal.aborted || epoch !== this.epoch) {return;}
      this.health = "ready";
      this.store(mergeTrackedDefects(result, this.snapshot?.issues ?? []));
      this.changed();
      return result;
    }).catch(async (error: unknown): Promise<undefined> => {
      if (signal.aborted || epoch !== this.epoch) {return undefined;}
      if (await this.denied(error)) {return undefined;}
      if (signal.aborted || epoch !== this.epoch) {return undefined;}
      this.health = error instanceof RetryableRemoteError ? "offline" : "unavailable";
      this.changed();
      return undefined;
    }).finally(() => {
      if (epoch === this.epoch) {this.reading = undefined;}
    });
    this.reading = reading;
    this.indexCases(signal, epoch);
    return reading;
  }

  private indexCases(signal: AbortSignal, epoch: number): void {
    if (this.indexing) {return;}
    const scan = new AbortController();
    this.indexing = scan;
    const readSignal = AbortSignal.any([signal, scan.signal]);
    this.readCases(readSignal).then((names) => {
      if (readSignal.aborted || epoch !== this.epoch) {return;}
      this.names = names;
      this.changed();
    }).catch(() => undefined).finally(() => {
      if (this.indexing === scan) {this.indexing = undefined;}
    });
  }

  private cancelIndex(): void {
    this.indexing?.abort();
    this.indexing = undefined;
  }

  public matches(identity: DefectCase): readonly TrackedDefect[] {
    return (this.snapshot?.issues ?? []).filter((issue) => matchesDefectCase(issue, identity));
  }

  public confirm(issue: TrackedDefect): void {
    if (!this.snapshot) {return;}
    this.store({ ...this.snapshot, issues: this.snapshot.issues.map((row) => (row.id === issue.id ? issue : row)) }, this.snapshot.syncedAt);
    this.changed();
  }

  public async denied(error: unknown): Promise<boolean> {
    if (!(error instanceof DefectJiraAccessError) || ![401, 403].includes(error.status)) {return false;}
    this.epoch += 1;
    this.reading = undefined;
    this.cancelIndex();
    this.health = "denied";
    this.snapshot = undefined;
    this.changed();
    await this.purge();
    return true;
  }

  public forget(id: string): void {
    if (!this.snapshot) {return;}
    this.store({ ...this.snapshot, issues: this.snapshot.issues.filter((issue) => issue.id !== id) }, this.snapshot.syncedAt);
    this.changed();
  }

  private store(result: TrackedDefectSearch, syncedAt = Date.now()): void {
    this.snapshot = { ...result, syncedAt };
    if (!this.key) {return;}
    const value = { key: this.key, snapshot: this.snapshot };
    const epoch = this.epoch;
    const bounded = Buffer.byteLength(JSON.stringify(value)) <= CACHE_BYTES;
    this.save(bounded ? value : undefined).then(() => {
      if (this.epoch === epoch) {this.restore = bounded;}
    }).catch(() => undefined);
  }

  private async purge(): Promise<void> {
    this.restore = false;
    try {
      await this.save(undefined);
    } catch {
      throw new Error("Could not clear the saved Jira tracking cache.");
    }
  }

  private save(value: StoredSnapshot | undefined): Promise<void> {
    this.pendingSave = this.pendingSave.catch(() => undefined).then(() => this.storage.update(CACHE_KEY, value));
    return this.pendingSave;
  }
}
