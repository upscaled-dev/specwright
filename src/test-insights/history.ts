import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EventEmitter } from "vscode";
import { playwrightRunCase, summarizeInsightRun, type InsightRunTotals } from "../webview/test-insights-model";
import { DAY_MS, IMPORT_HISTORY_LIMITS, INSIGHTS_RESULT_LIMIT, RESULT_LABELS, periodError, utcDay,
  type InsightCatalogRun, type InsightPeriod, type InsightReportRun, type InsightRun, type InsightState,
} from "../webview/test-insights-protocol";

type HistoryOperation = "capture" | "import" | "scan" | "prune" | "temporary";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_RUNS = 2_000;
const STALE_WRITE_MS = 60 * 60 * 1000;
const RUN_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const STATES = new Set<InsightState>(["complete", "partial", "cancelled", "missing"]);
const CAPACITY = "Test Insights reached its storage limit before recording a run. Use Clean up history to make room.";
const FINGERPRINT = /^[\da-f]{64}$/;

interface OwnedFile {
  readonly name: string;
  readonly fingerprint: string;
}

interface StoredRun {
  readonly summary: InsightRun;
  readonly totals: InsightRunTotals;
  readonly file: OwnedFile;
  readonly playwrightCase?: { readonly id: string; readonly source: string };
}

function fileId(name: string): string | undefined {
  if (name.endsWith(".json")) {
    const id = name.slice(0, -5);
    if (RUN_ID.test(id)) {return id;}
  }
  return undefined;
}

function isTemporary(name: string): boolean {
  return name.startsWith(".") && name.endsWith(".tmp") && RUN_ID.test(name.slice(1, -4));
}

function fileFingerprint(info: Stats): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function catalogEntry(file: OwnedFile, run: InsightReportRun): StoredRun {
  const { results, ...summary } = run;
  const test = playwrightRunCase(run);
  return { file, summary, totals: summarizeInsightRun({ results }),
    ...(test ? { playwrightCase: { id: test.id, source: test.source } } : {}) };
}

function storedRun(value: unknown): value is InsightReportRun {
  if (!value || typeof value !== "object") {return false;}
  const run = value as InsightReportRun;
  return typeof run.id === "string" && RUN_ID.test(run.id) && typeof run.title === "string"
    && Number.isFinite(run.startedAt) && run.startedAt >= 0 && run.startedAt <= 253_402_300_799_999
    && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0 && STATES.has(run.state)
    && (run.origin === undefined || run.origin === "specwright" || run.origin === "imported")
    && (run.runner === undefined || (run.runner === "playwright" && run.origin === "specwright" && run.count === 1))
    && (run.importFingerprint === undefined || FINGERPRINT.test(run.importFingerprint))
    && (run.importIdentityVersion === undefined || run.importIdentityVersion === 2)
    && (run.possibleEarlierImport === undefined || run.possibleEarlierImport === true)
    && Array.isArray(run.results) && run.results.length <= INSIGHTS_RESULT_LIMIT && run.count === run.results.length
    && run.results.every((row) => row && typeof row.id === "string" && typeof row.name === "string"
      && typeof row.source === "string" && typeof row.context === "string" && typeof row.project === "string"
      && typeof row.environment === "string" && typeof row.status === "string" && Object.hasOwn(RESULT_LABELS, row.status)
      && (row.configuration === undefined || typeof row.configuration === "string")
      && (row.historyLimit === undefined || Object.hasOwn(IMPORT_HISTORY_LIMITS, row.historyLimit))
      && (row.durationMs === null || (Number.isFinite(row.durationMs) && row.durationMs >= 0))
      && (row.attempts === null || (Number.isSafeInteger(row.attempts) && row.attempts >= 0)));
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isExisting(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

export class TestInsightsHistory {
  private readonly changed = new EventEmitter<void>();
  public readonly onDidChange = this.changed.event;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly index = new Map<string, StoredRun>();
  private readonly failures = new Map<HistoryOperation, string>();
  private scanFailure = "";
  private capacityReported = false;
  private disposed = false;

  constructor(
    private readonly directory: string | undefined,
    private readonly retentionDays: () => number,
    private readonly reportFailure: (message: string, error?: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {}

  public get notice(): string {return [...this.failures.values(), this.scanFailure].filter(Boolean).join(" ");}

  public noteCaptureFailure(message: string): Promise<void> {
    return this.serial(() => {
      this.noteFailure("capture", message);
      this.changed.fire();
    });
  }

  private noteFailure(operation: HistoryOperation, message: string, error?: unknown, quiet = operation === "scan"): void {
    this.failures.set(operation, message);
    if (!quiet) {this.reportFailure(message, error);}
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.pending;
    this.changed.dispose();
  }

  public async prune(): Promise<void> {
    try {
      await this.serial(async () => {await this.scan(); this.failures.delete("prune");});
    } catch (error) {
      this.noteFailure("prune", "Test Insights could not clean up expired history.", error);
    }
    this.changed.fire();
  }

  public expired(run: Pick<InsightReportRun, "startedAt" | "elapsedMs">): boolean {
    const days = this.retentionDays();
    return days > 0 && run.startedAt + run.elapsedMs < this.now() - days * DAY_MS;
  }

  public async record(run: InsightReportRun, scanSignal?: AbortSignal, legacy?: {
    readonly fingerprint: () => string | undefined;
    readonly keepSeparate?: boolean;
  }) {
    const operation = scanSignal ? "scan" : run.origin === "imported" ? "import" : "capture";
    let outcome: "recorded" | "legacy-match" | "duplicate" | "rejected" = "rejected";
    try {
      outcome = await this.serial(async () => {
        scanSignal?.throwIfAborted();
        if (!this.directory) {throw new Error("Workspace storage is unavailable.");}
        const { bytes, files, entries } = await this.scan();
        scanSignal?.throwIfAborted();
        if (run.importFingerprint && entries.some(({ summary }) => summary.importFingerprint === run.importFingerprint)) {
          return "duplicate";
        }
        const matchingId = run.importFingerprint && entries.find(({ summary }) => summary.id === run.id);
        if (matchingId) {
          if (matchingId.summary.importFingerprint === run.importFingerprint) {return "duplicate";}
          throw new Error("An imported report ID conflicts with existing history.");
        }
        const earlier = legacy && entries.filter(({ summary }) => summary.origin === "imported"
          && summary.importIdentityVersion === undefined && summary.startedAt === run.startedAt
          && summary.elapsedMs === run.elapsedMs && summary.count === run.count);
        const legacyIdentity = earlier?.length ? legacy?.fingerprint() : undefined;
        const possibleEarlierImport = legacyIdentity && earlier?.some(({ summary }) => summary.importFingerprint === legacyIdentity);
        if (possibleEarlierImport && !legacy?.keepSeparate) {return "legacy-match";}
        const payload = JSON.stringify(possibleEarlierImport ? { ...run, possibleEarlierImport: true } : run);
        if (files >= MAX_RUNS || bytes + Buffer.byteLength(payload) > MAX_BYTES) {
          if (operation !== "capture") {this.noteFailure(operation, `Import failed. ${CAPACITY}`);}
          else if (this.capacityReported) {this.failures.set(operation, CAPACITY);}
          else {
            this.capacityReported = true;
            this.noteFailure(operation, CAPACITY);
          }
          return "rejected";
        }
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temporary = path.join(this.directory, `.${randomUUID()}.tmp`);
        let committed = false;
        try {
          scanSignal?.throwIfAborted();
          await fs.writeFile(temporary, payload, { flag: "wx", mode: 0o600 });
          scanSignal?.throwIfAborted();
          if (run.importFingerprint) {
            try {
              await fs.link(temporary, path.join(this.directory, `${run.id}.json`));
            } catch (error) {
              if (isExisting(error)) {
                const existing = await this.read(this.directory, run.id);
                if (existing.importFingerprint === run.importFingerprint) {return "duplicate";}
                throw new Error("An imported report ID conflicts with existing history.");
              }
              throw error;
            }
          } else {
            await fs.rename(temporary, path.join(this.directory, `${run.id}.json`));
          }
          committed = true;
        } finally {
          try {
            await fs.rm(temporary, { force: true });
          } catch (error) {
            if (!committed) {throw error;}
            this.noteFailure("temporary", "Test Insights saved a run but could not remove a temporary file.", error, !!scanSignal);
          }
        }
        return "recorded";
      });
    } catch (error) {
      if (scanSignal?.aborted) {return "rejected";}
      this.noteFailure(operation, operation !== "capture" ? "Test Insights could not save the imported report."
        : "Test Insights could not save this run.", error);
    }
    if (outcome !== "rejected") {this.failures.delete(operation);}
    this.changed.fire();
    return outcome;
  }

  public async catalog(): Promise<readonly InsightCatalogRun[]> {
    const { entries } = await this.serial(() => this.scan());
    return entries.map(({ summary, playwrightCase }) =>
      (playwrightCase?.source ? { ...summary, playwrightSource: playwrightCase.source } : summary));
  }

  public latestPlaywrightFailure(caseId: string): Promise<{ id: string; status: "F" | "T" } | undefined> {
    return this.serial(async () => {
      const { entries, unavailable } = await this.scan();
      if (!this.directory || unavailable.some(({ name }) => fileId(name))) {return undefined;}
      const latest = entries.reduce<StoredRun | undefined>((match, entry) =>
        (entry.playwrightCase?.id === caseId ? entry : match), undefined);
      if (!latest) {return undefined;}
      const run = await this.read(this.directory, latest.summary.id);
      if (run.startedAt !== latest.summary.startedAt || run.state !== "complete") {return undefined;}
      const test = playwrightRunCase(run);
      return test?.id === caseId && (test.status === "F" || test.status === "T")
        ? { id: run.id, status: test.status } : undefined;
    });
  }

  /** Recheck file fingerprints, keeping only compact totals with each validated summary. */
  public overview(limit: number) {
    return this.serial(async () => {
      const { entries, unavailable } = await this.scan();
      const recent = entries.slice(-limit).reverse().map(({ summary }) => summary);
      const incomplete = this.failures.has("capture") || unavailable.some(({ name }) => fileId(name));
      const totals = incomplete ? undefined : entries.at(-1)?.totals;
      return { recent, totals, notice: this.notice };
    });
  }

  public async report(period: InsightPeriod): Promise<readonly InsightReportRun[]> {
    const invalid = periodError(period);
    if (invalid) {throw new Error(invalid);}
    return this.serial(async () => {
      const { entries } = await this.scan();
      const directory = this.directory;
      if (!directory) {return [];}
      const matching = entries.filter(({ summary }) => {
        const day = utcDay(summary.startedAt);
        return day >= period.from && day <= period.through && (!period.runId || period.runId === summary.id);
      });
      const count = matching.reduce((total, { summary }) => total + summary.count, 0);
      if (count > INSIGHTS_RESULT_LIMIT) {
        throw new Error(`${count.toLocaleString()} results exceed the ${INSIGHTS_RESULT_LIMIT.toLocaleString()} limit. Choose a shorter period.`);
      }
      const runs: InsightReportRun[] = [];
      for (const { summary } of matching) {
        try {
          const run = await this.read(directory, summary.id);
          if (run.count !== summary.count) {throw new Error("Run count changed.");}
          runs.push(run);
        } catch {
          this.scanFailure = "Some Test Insights history could not be read.";
          throw new Error(this.scanFailure);
        }
      }
      return runs;
    });
  }

  private async read(directory: string, id: string): Promise<InsightReportRun> {
    const file = await fs.open(path.join(directory, `${id}.json`), "r");
    try {
      const size = (await file.stat()).size;
      if (size > MAX_BYTES) {throw new Error("Run summary is too large.");}
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await file.read(buffer, 0, size, 0);
      if (bytesRead !== size) {throw new Error("Run summary changed while it was read.");}
      const run: unknown = JSON.parse(buffer.toString("utf8"));
      if (!storedRun(run) || run.id !== id) {throw new Error("Invalid run summary.");}
      return run;
    } finally {
      await file.close();
    }
  }

  public async cleanupSnapshot(): Promise<{ entries: readonly StoredRun[]; unavailable: readonly OwnedFile[] }> {
    return this.serial(() => this.scan());
  }

  public async remove(targets: readonly OwnedFile[]): Promise<void> {
    let changed = false;
    try {
      await this.serial(async () => {
        const directory = this.directory;
        if (!directory) {throw new Error("Workspace storage is unavailable.");}
        for (const { name, fingerprint } of targets) {
          const id = fileId(name);
          const temporary = isTemporary(name);
          if (!id && !temporary) {continue;}
          const target = path.join(directory, name);
          try {
            const info = await fs.lstat(target);
            if (!info.isFile() || fileFingerprint(info) !== fingerprint
              || (temporary && this.now() - info.mtimeMs < STALE_WRITE_MS)) {continue;}
            await fs.rm(target, { force: true });
            if (id) {this.index.delete(id);}
            changed = true;
          } catch (error) {
            if (!isMissing(error)) {throw error;}
          }
        }
      });
    } finally {
      if (changed) {this.changed.fire();}
    }
  }

  private serial<T>(operation: () => Promise<T> | T): Promise<T> {
    if (this.disposed) {return Promise.reject(new Error("Test Insights history is closed."));}
    const next = this.pending.then(operation);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async scan(): Promise<{ entries: StoredRun[]; unavailable: OwnedFile[]; bytes: number; files: number }> {
    const entries: StoredRun[] = [];
    const unavailable: OwnedFile[] = [];
    let bytes = 0;
    let files = 0;
    this.scanFailure = "";
    const directory = this.directory;
    if (!directory) {
      this.scanFailure = "Test Insights history requires an open workspace.";
      return { entries, unavailable, bytes, files };
    }
    let children;
    try {
      children = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) {throw error;}
      return { entries, unavailable, bytes, files };
    }

    if (!children.some(({ name }) => isTemporary(name))) {this.failures.delete("temporary");}
    const seen = new Set<string>();
    for (const child of children) {
      const id = fileId(child.name);
      if (!child.isFile() || (!id && !isTemporary(child.name))) {continue;}
      const target = path.join(directory, child.name);
      let info: Stats;
      try {
        info = await fs.lstat(target);
      } catch (error) {
        if (!isMissing(error)) {throw error;}
        continue;
      }
      if (!info.isFile()) {continue;}
      const file = { name: child.name, fingerprint: fileFingerprint(info) };
      if (id) {
        try {
          if (bytes + info.size > MAX_BYTES || files >= MAX_RUNS) {
            throw new Error("Test Insights history exceeds the storage limit.");
          }
          const cached = this.index.get(id);
          const record = cached?.file.fingerprint === file.fingerprint
            ? cached : catalogEntry(file, await this.read(directory, id));
          if (this.expired(record.summary)) {
            await fs.rm(target, { force: true });
            continue;
          }
          this.index.set(id, record);
          seen.add(id);
          entries.push(record);
        } catch (error) {
          if (isMissing(error)) {continue;}
          this.scanFailure = "Some Test Insights history could not be read or cleaned up.";
          unavailable.push(file);
        }
      } else if (this.now() - info.mtimeMs >= STALE_WRITE_MS) {
        this.scanFailure = "Some Test Insights history could not be saved. Use Clean up history to remove incomplete files.";
        unavailable.push(file);
      }
      bytes += info.size;
      files += 1;
    }
    for (const id of this.index.keys()) {
      if (!seen.has(id)) {this.index.delete(id);}
    }
    entries.sort((a, b) => a.summary.startedAt - b.summary.startedAt || a.summary.id.localeCompare(b.summary.id));
    return { entries, unavailable, bytes, files };
  }
}
