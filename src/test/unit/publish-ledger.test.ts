import { describe, it, expect, vi } from "vitest";
import type { Memento } from "vscode";
import * as vscode from "vscode";
import {
  findLedgerEntry,
  LedgerEntry,
  PublishLedger,
  PublishLedgerPersistenceError,
  publishAttempt,
  STANDALONE_ARTIFACT_PREFIX,
  withLedgerEntry,
  withUpdatedPending,
} from "../../traceability/publish-ledger";
import { buildExecutionRows } from "../../traceability/board-data";
import type { RunArtifact } from "../../traceability/contracts";
import { runPublishFlow } from "../../traceability/publish-flow";
import { Logger, LogLevel } from "../../utils/logger";

const RUN_UUID = "abcd1234-1234-4020-8020-abcdef123456";

function entry(over: Omit<Partial<LedgerEntry>, "pendingAttachments"> & { pendingAttachments?: readonly unknown[] } = {}): LedgerEntry {
  return {
    artifactId: "run-1",
    executionRef: "XNP-1",
    site: "acme.atlassian.net",
    account: "client-1",
    publishedAt: 1000,
    pendingAttachments: [],
    ...over,
  } as LedgerEntry;
}

function fakeMemento(seed: unknown = undefined): Memento & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  if (seed !== undefined) {
    store.set("specwright.publishLedger", seed);
  }
  return {
    store,
    keys: () => [...store.keys()],
    get: <T>(key: string, dflt?: T): T | undefined => (store.has(key) ? (store.get(key) as T) : dflt),
    update: (key: string, value: unknown): Promise<void> => {
      store.set(key, value);
      return Promise.resolve();
    },
  } as unknown as Memento & { store: Map<string, unknown> };
}

const logger = Logger.create(undefined, LogLevel.ERROR);

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const channel = {
    name: "test",
    append: () => undefined,
    appendLine: (line: string): void => {lines.push(line);},
    replace: () => undefined,
    clear: () => undefined,
    show: () => undefined,
    hide: () => undefined,
    dispose: () => undefined,
  } as unknown as vscode.OutputChannel;
  return { logger: Logger.create(channel, LogLevel.DEBUG), lines };
}

const snapshot = (name: string) => ({
  ref: `${name.charCodeAt(0).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
  name: `${name}.zip`,
  size: 1,
  sha256: "a".repeat(64),
  createdAt: 1,
});

describe("withLedgerEntry", () => {
  it("prepends the newest entry", () => {
    const list = withLedgerEntry([entry({ artifactId: "old" })], entry({ artifactId: "new" }));
    expect(list.map((e) => e.artifactId)).toEqual(["new", "old"]);
  });

  it("replaces the entry of the same publication and keeps the run's earlier publishes", () => {
    const earlier = entry({ publicationId: "first" });
    const attempt = entry({ publicationId: "second", kind: "outcome-unknown", operationId: "second" });
    const landed = entry({ publicationId: "second", executionRef: "XNP-2" });
    expect(withLedgerEntry([attempt, earlier], landed)).toEqual([landed, earlier]);
  });

  it("caps the ledger at fifty entries", () => {
    let list: LedgerEntry[] = [];
    for (let i = 0; i < 55; i++) {
      list = withLedgerEntry(list, entry({ artifactId: `run-${i}` }));
    }
    expect(list).toHaveLength(50);
    expect(list[0]!.artifactId).toBe("run-54");
    expect(list[49]!.artifactId).toBe("run-5");
  });

  it("carries the recorded summary, mode, counts, and total through", () => {
    const [recorded] = withLedgerEntry([], entry({ summary: "Nightly", mode: "create-new", passed: 3, failed: 1, skipped: 2, total: 6 }));
    expect(recorded).toMatchObject({ summary: "Nightly", mode: "create-new", passed: 3, failed: 1, skipped: 2, total: 6 });
  });
});

describe("findLedgerEntry", () => {
  const entries = [
    entry({ artifactId: "run-1", executionRef: "XNP-1", site: "acme.atlassian.net" }),
    entry({ artifactId: "run-1", executionRef: "OTHER-9", site: "other.atlassian.net" }),
  ];

  it("returns the entry matching the artifact on the current site", () => {
    expect(findLedgerEntry(entries, "run-1", "acme.atlassian.net")?.executionRef).toBe("XNP-1");
  });

  it("is site-scoped: an entry from another site is not a match", () => {
    expect(findLedgerEntry(entries, "run-1", "third.atlassian.net")).toBeUndefined();
  });

  it("returns undefined for an unknown artifact", () => {
    expect(findLedgerEntry(entries, "run-99", "acme.atlassian.net")).toBeUndefined();
  });
});

describe("withUpdatedPending", () => {
  const entries = [
    entry({ artifactId: "run-1", site: "acme.atlassian.net", pendingAttachments: ["/a", "/b"] }),
    entry({ artifactId: "run-1", site: "other.atlassian.net", pendingAttachments: ["/c"] }),
  ];

  it("replaces the matching entry's pending list, leaving other-site entries untouched", () => {
    const updated = withUpdatedPending(entries, "run-1", "acme.atlassian.net", ["/b"] as never);
    expect(updated[0]!.pendingAttachments).toEqual(["/b"]);
    expect(updated[1]!.pendingAttachments).toEqual(["/c"]);
  });

  it("is a no-op when nothing matches", () => {
    expect(withUpdatedPending(entries, "run-9", "acme.atlassian.net", [])).toEqual(entries);
  });

  it("touches only the newest entry when the same run was published more than once", () => {
    // recordPublish prepends, so index 0 is the newest publish of run-1 and index 1 the earlier one.
    const republished = [
      entry({ artifactId: "run-1", executionRef: "XNP-2", pendingAttachments: ["/new-a", "/new-b"] }),
      entry({ artifactId: "run-1", executionRef: "XNP-1", pendingAttachments: ["/old-a"] }),
    ];
    const updated = withUpdatedPending(republished, "run-1", "acme.atlassian.net", ["/new-b"] as never);
    expect(updated[0]!.pendingAttachments).toEqual(["/new-b"]);
    expect(updated[1]!.pendingAttachments).toEqual(["/old-a"]);
  });
});

// A standalone execution create: no run behind it, so it borrows the artifactId slot under the
// namespace and carries no counts and nothing pending.
function standalone(key = "XNP-7"): LedgerEntry {
  return entry({
    artifactId: `${STANDALONE_ARTIFACT_PREFIX}${key}`,
    executionRef: key,
    summary: "CALC Test Execution (2026-07-26)",
    mode: "created-empty",
    publishedAt: 2000,
  });
}

describe("standalone execution entries", () => {
  it("survives the store's validation and reads back whole, counts absent", async () => {
    const memento = fakeMemento();
    await new PublishLedger(memento, logger).record(standalone());

    const reloaded = new PublishLedger(memento, logger).entriesForSite("acme.atlassian.net");

    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({
      artifactId: "standalone:XNP-7",
      executionRef: "XNP-7",
      mode: "created-empty",
      summary: "CALC Test Execution (2026-07-26)",
      pendingAttachments: [],
    });
    expect(reloaded[0]!.total).toBeUndefined();
    expect(reloaded[0]!.passed).toBeUndefined();
  });

  it("is never what a run's republish lookup finds, and never eats its pending update", () => {
    const entries = [standalone(), entry({ artifactId: "run-1", executionRef: "XNP-1", pendingAttachments: ["/a"] })];

    // The republish banner looks up a run's randomUUID, which can never carry the namespace.
    expect(findLedgerEntry(entries, "run-1", "acme.atlassian.net")?.executionRef).toBe("XNP-1");
    expect(findLedgerEntry(entries, "standalone:XNP-7", "acme.atlassian.net")?.mode).toBe("created-empty");

    const updated = withUpdatedPending(entries, "run-1", "acme.atlassian.net", ["/b"] as never);

    expect(updated[0]).toEqual(standalone());
    expect(updated[1]!.pendingAttachments).toEqual(["/b"]);
  });

  // The parent history includes the empty creation and every publish that later named the same key.
  it("groups itself alongside the publishes that later landed on the same key", () => {
    const rows = buildExecutionRows([
      standalone("XNP-7"),
      entry({ artifactId: "run-1", executionRef: "XNP-7", mode: "create-new", publishedAt: 3000 }),
      entry({ artifactId: "run-2", executionRef: "XNP-7", mode: "append", publishedAt: 4000 }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "group",
      key: "XNP-7",
      activityCount: 3,
      activities: [{ action: "Appended" }, { action: "Created" }, { action: "Created (empty)" }],
    });
  });

  it("keeps another key's activity history separate", () => {
    const rows = buildExecutionRows([
      standalone("XNP-7"),
      entry({ artifactId: "run-1", executionRef: "XNP-1", mode: "create-new", publishedAt: 1500 }),
      entry({ artifactId: "run-2", executionRef: "XNP-1", mode: "append", publishedAt: 1000 }),
    ]);

    expect(rows.map((row) => [row.key, row.activityCount])).toEqual([
      ["XNP-7", 1],
      ["XNP-1", 2],
    ]);
    expect(rows[0]).toMatchObject({ activities: [{ action: "Created (empty)" }] });
    expect(rows[1]).toMatchObject({ activities: [{ action: "Created" }, { action: "Appended" }] });
  });
});

describe("PublishLedger", () => {
  it("rejects corrupt persisted records while keeping a readable published entry", async () => {
    const valid = entry({ kind: "published" });
    const ledger = new PublishLedger(fakeMemento([null, { ...entry(), kind: "unrecognized" }, valid]), logger);
    await ledger.ready();
    expect(ledger.entriesForSite("acme.atlassian.net")).toEqual([valid]);
    await expect(ledger.setPendingAttachments("absent-run", "acme.atlassian.net", [])).resolves.toEqual([]);
    expect(ledger.entriesForSite("acme.atlassian.net")).toEqual([valid]);
  });

  it("keeps a non-Error persistence failure visible to the caller without landing memory state", async () => {
    const memento = fakeMemento();
    memento.update = () => Promise.reject("workspace storage unavailable");
    const ledger = new PublishLedger(memento, logger);
    await expect(ledger.record(entry())).rejects.toThrow("Publish recovery state could not be saved: workspace storage unavailable");
    expect(ledger.entriesForSite("acme.atlassian.net")).toEqual([]);
  });
  it("records, persists, and finds an entry", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    await ledger.record(entry({ artifactId: "run-1", executionRef: "XNP-5" }));

    expect(ledger.find("run-1", "acme.atlassian.net")?.executionRef).toBe("XNP-5");
    expect(Array.isArray(memento.store.get("specwright.publishLedger"))).toBe(true);
  });

  it("round-trips unfamiliar publications through legacy migration and a known publication", async () => {
    const site = "acme.atlassian.net";
    const attachment = snapshot("b");
    const future = { artifactId: "future", kind: "future-outcome", version: 99, recovery: { state: "unresolved" } };
    const recognizable = { ...entry({ artifactId: "future-valid", pendingAttachments: ["/keep/literal"] }), version: 99 };
    const unresolved = publishAttempt({ artifactId: "unresolved", site, account: "client-1", publishedAt: 8, mode: "append" });
    const legacy = entry({ artifactId: "legacy", pendingAttachments: ["/ws/report.zip", attachment] });
    const migrated = { ...legacy, pendingAttachments: [attachment] };
    const memento = fakeMemento([legacy, future, recognizable, unresolved]);
    const ledger = new PublishLedger(memento, logger);
    await ledger.ready();
    expect(memento.get("specwright.publishLedger")).toEqual([migrated, future, recognizable, unresolved]);

    const published = entry({ artifactId: "current", executionRef: "PAY-42" });
    await ledger.record(published);
    expect(memento.get("specwright.publishLedger")).toEqual([
      { ...published, version: 1 }, migrated, future, recognizable, unresolved,
    ]);
    const reloaded = new PublishLedger(memento, logger);
    expect(reloaded.entriesForSite(site)).toEqual([published, migrated, unresolved]);
    expect(reloaded.find("unresolved", site)).toMatchObject({ kind: "outcome-unknown", operationId: unresolved.operationId });
    await expect(reloaded.discardSnapshotRefs([attachment.ref])).rejects.toThrow(/newer version/i);
    await expect(reloaded.clear()).resolves.toEqual({ removed: 3, snapshots: [] });
    expect(memento.get("specwright.publishLedger")).toEqual([future, recognizable]);
  });

  it("keeps a future ledger container intact and blocks writes through recovery", async () => {
    const stored = { version: 99, entries: [entry()] };
    const memento = fakeMemento(stored);
    const ledger = new PublishLedger(memento, logger);
    const attempt = publishAttempt({ artifactId: "run-1", site: "acme.atlassian.net", account: "client-1", publishedAt: 2000, mode: "append" });
    await expect(ledger.ready()).rejects.toThrow(/cannot read the saved publish ledger/i);
    expect(ledger.recovered).toBe(false);
    await expect(ledger.begin(attempt)).rejects.toBeInstanceOf(PublishLedgerPersistenceError);
    await expect(ledger.clear()).rejects.toBeInstanceOf(PublishLedgerPersistenceError);
    expect(memento.get("specwright.publishLedger")).toBe(stored);
  });

  it.each([
    { form: "scoped", savedSite: "pay.example.invalid" },
    { form: "wrapped", savedSite: "pay.example.invalid" },
    { form: "URL", savedSite: "https://pay.example.invalid/" },
    { form: "mixed case", savedSite: "Pay.Example.Invalid" },
    { form: "padded", savedSite: "  pay.example.invalid  " },
    { form: "unscopable", savedSite: "https://other.example.invalid/project" },
    { form: "another host", savedSite: "https://Other.Example.Invalid/", unrelated: true },
    { form: "another run", savedSite: "pay.example.invalid", savedRun: "run-2", unrelated: true },
    { form: "unversioned with null run", savedSite: "pay.example.invalid", savedRun: null, unversioned: true },
    { form: "version 1 with blank run", savedSite: "pay.example.invalid", savedRun: " ", version: 1 },
    { form: "unusable site on another run", savedSite: "pay.example.invalid.", savedRun: "run-2", version: 1, unrelated: true },
    { form: "unusable site", savedSite: "pay.example.invalid.", version: 1 },
    { form: "unknown run on another host", savedSite: "https://other.example.invalid/", savedRun: null, unrelated: true },
    { form: "future tuple", savedSite: "pay.example.invalid" },
    { form: "opaque", savedSite: "pay.example.invalid" },
    { form: "serialized attempt", savedSite: "pay.example.invalid", serialized: true },
    { form: "serialized attempt claiming another host and run", savedSite: "other.example.invalid", savedRun: "run-2", serialized: true },
    { form: "same UUID in uppercase", savedSite: "https://Pay.Example.Invalid/", savedRun: RUN_UUID.toUpperCase(), runId: RUN_UUID },
    { form: "different UUID in uppercase", savedSite: "pay.example.invalid", savedRun: "ABCDEF12-1234-4020-8020-ABCD12345678",
      runId: RUN_UUID, unrelated: true },
    { form: "case-sensitive opaque ID", savedSite: "pay.example.invalid", savedRun: "RUN-1", unrelated: true },
  ])("scopes an unfamiliar publication before dispatching an import ($form)", async ({
    form, savedSite, savedRun, unrelated, unversioned, version, serialized, runId,
  }) => {
    const site = "pay.example.invalid";
    const earlier = entry({ site, executionRef: "PAY-11", artifactId: runId ?? "run-1" });
    const unresolved = {
      ...publishAttempt({ artifactId: earlier.artifactId, site: savedSite, account: "client-1", publishedAt: 1500, mode: "append" }),
      ...(savedRun !== undefined ? { artifactId: savedRun } : {}),
    };
    const record = form === "wrapped" ? { version: 2, entry: unresolved }
      : form === "future tuple" ? [2, unresolved]
        : form === "opaque" ? { state: { recovery: "uncertain" } }
          : unversioned ? unresolved : { ...unresolved, version: version ?? 2 };
    const future = serialized ? JSON.stringify(record) : record;
    const memento = fakeMemento([future, earlier]);
    const ledger = new PublishLedger(memento, logger);
    const run: RunArtifact = {
      id: earlier.artifactId, createdAt: 123, state: "complete", shards: [], preflight: [], selection: { kind: "suite" },
      results: [{
        scenario: { filePath: "/ws/pay.feature", name: "Approve payment", line: 2, kind: "scenario" },
        testKey: "PAY-1", outcome: "passed", durationMs: 15, attempts: 1, flaky: false, evidenceRefs: [],
      }],
    };
    const publish = vi.fn(async () => ({ ref: { kind: "execution" as const, key: "PAY-12" }, imported: 1, warnings: [] }));
    const reportFailure = vi.fn();
    await runPublishFlow({
      site, account: "client-1", now: () => 2000, runs: () => [run],
      defaultProjectKey: "PAY", knownProjectKeys: ["PAY"], jiraSearchAvailable: false,
      changedSinceRun: () => 0, priorEntryFor: (id) => ledger.find(id, site),
      publishing: { publish },
      attachments: async () => ({ available: false, uploadLimitBytes: 0, suggestions: [], evidenceStream: "evidence" }),
      presentDialog: async () => ({
        runId: run.id, request: { mode: "append", executionKey: "PAY-11" }, attachments: [],
      }),
      presentRetry: async () => undefined,
      sealAttachments: () => [],
      attachFiles: async () => ({ failed: [], cancelled: [] }),
      beginPublish: (attempt) => ledger.begin(attempt),
      recordPublish: async (published) => {await ledger.record(published);},
      withdrawPublish: (attempt) => ledger.withdraw(attempt),
      reportNoRuns: vi.fn(), reportCancelled: vi.fn(), reportSuccess: vi.fn(), reportPartialAttachments: vi.fn(),
      reportFailure,
    });

    if (unrelated) {
      expect(reportFailure).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: run.id }),
        { mode: "append", executionKey: "PAY-11" }, undefined);
      expect(new PublishLedger(memento, logger).find(run.id, site)?.executionRef).toBe("PAY-12");
      expect(memento.get("specwright.publishLedger")).toContainEqual(future);
    } else {
      expect(reportFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        message: expect.stringMatching(/Nothing was published.*newer version of Specwright/),
      }));
      expect(publish).not.toHaveBeenCalled();
      expect(memento.get("specwright.publishLedger")).toEqual([future, earlier]);
    }
  });

  it("reads the newest recognized outcome across equivalent Jira site forms", () => {
    const site = "shop.example.invalid";
    const earlier = entry({ site, executionRef: "SHOP-111", artifactId: RUN_UUID });
    const attempt = publishAttempt({
      artifactId: RUN_UUID.toUpperCase(), account: earlier.account, publishedAt: 1500,
      mode: "append", site: "http://Shop.Example.Invalid/",
    });
    const snapshot = [{ ...attempt, version: 1 }, earlier];
    const saved = fakeMemento(snapshot);
    const ledger = new PublishLedger(saved, logger);
    expect(ledger.find(earlier.artifactId, site)).toEqual({ ...attempt, site });
    expect(ledger.entriesForSite(site).map(({ executionRef }) => executionRef)).toEqual([undefined, "SHOP-111"]);
    expect(saved.get("specwright.publishLedger")).toBe(snapshot);
  });

  it("ignores blank and numeric slots while preserving them", async () => {
    const prior = entry();
    const saved = fakeMemento([null, 42, "  ", prior]);
    const ledger = new PublishLedger(saved, logger);
    expect(ledger.allowsSnapshotCleanup).toBe(true);
    const attempt = publishAttempt({
      artifactId: prior.artifactId, site: prior.site, account: prior.account, mode: "append", publishedAt: 1500,
    });
    await expect(ledger.begin(attempt)).resolves.toBeUndefined();
    expect(saved.get("specwright.publishLedger")).toEqual([{ ...attempt, version: 1 }, null, 42, "  ", prior]);
  });

  it("atomically reserves one exact publication reference across concurrent retries and survives reload", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    const first = snapshot("first");
    const old = snapshot("old");
    await ledger.record(entry({
      artifactId: "run-1", executionRef: "XNP-2", publicationId: "publish-new", pendingAttachments: [first],
    }));
    await ledger.record(entry({
      artifactId: "run-1", executionRef: "XNP-1", publicationId: "publish-old", pendingAttachments: [old],
    }));

    const [winner, duplicate] = await Promise.allSettled([
      ledger.reservePendingAttachment("run-1", "acme.atlassian.net", "publish-new", first.ref),
      ledger.reservePendingAttachment("run-1", "acme.atlassian.net", "publish-new", first.ref),
    ]);
    expect(winner.status).toBe("fulfilled");
    expect(duplicate.status).toBe("rejected");
    expect(ledger.findPublication("run-1", "acme.atlassian.net", "publish-new")).toMatchObject({
      pendingAttachments: [], inFlightAttachments: [first],
    });
    expect(ledger.findPublication("run-1", "acme.atlassian.net", "publish-old")?.pendingAttachments).toEqual([old]);

    await (winner as PromiseFulfilledResult<import("../../traceability/publish-ledger").AttachmentReservation>).value.confirm();
    const reloaded = new PublishLedger(memento, logger);
    expect(reloaded.findPublication("run-1", "acme.atlassian.net", "publish-new")).toMatchObject({
      pendingAttachments: [], inFlightAttachments: [],
    });
    expect(reloaded.findPublication("run-1", "acme.atlassian.net", "publish-old")?.pendingAttachments).toEqual([old]);
  });

  it("keeps in-flight snapshots through cleanup and restores the original pending order after refusal", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    const first = snapshot("first");
    const second = snapshot("second");
    await ledger.record(entry({ publicationId: "publish-1", pendingAttachments: [first, second] }));

    const reservation = await ledger.reservePendingAttachment("run-1", "acme.atlassian.net", "publish-1", first.ref);
    expect(ledger.pendingSnapshots()).toEqual([second, first]);
    await reservation.restore();
    expect(ledger.findPublication("run-1", "acme.atlassian.net", "publish-1")?.pendingAttachments).toEqual([first, second]);
    await ledger.discardSnapshotRefs([second.ref]);
    expect(ledger.pendingSnapshots()).toEqual([first]);
  });

  it("refuses stale publication reservations and does not append duplicate prepared files", async () => {
    const ledger = new PublishLedger(fakeMemento(), logger);
    const file = snapshot("once");
    await ledger.record(entry({ publicationId: "publish-1" }));
    await ledger.addPendingAttachment("run-1", "acme.atlassian.net", "publish-1", file);
    await ledger.addPendingAttachment("run-1", "acme.atlassian.net", "publish-1", file);
    expect(ledger.findPublication("run-1", "acme.atlassian.net", "publish-1")?.pendingAttachments).toEqual([file]);
    await expect(ledger.addPendingAttachment("run-1", "acme.atlassian.net", "stale", file))
      .rejects.toBeInstanceOf(PublishLedgerPersistenceError);
    await expect(ledger.reservePendingAttachment("run-1", "acme.atlassian.net", "stale", file.ref))
      .rejects.toBeInstanceOf(PublishLedgerPersistenceError);
  });

  it("reloads a truthful outcome-unknown entry without inventing an execution key", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    await ledger.record({
      kind: "outcome-unknown",
      artifactId: "run-unknown",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1000,
      pendingAttachments: [],
      operationId: "publish-unknown",
      mode: "append",
    });

    const reloaded = new PublishLedger(memento, logger).find("run-unknown", "acme.atlassian.net");

    expect(reloaded).toMatchObject({
      kind: "outcome-unknown",
      operationId: "publish-unknown",
      mode: "append",
    });
    expect(reloaded).not.toHaveProperty("executionRef");
  });

  it("does not expose or reload a record until durable persistence resolves", async () => {
    const memento = fakeMemento();
    let release: (() => void) | undefined;
    memento.update = (key: string, value: unknown): Promise<void> => new Promise((resolve) => {
      release = () => {
        memento.store.set(key, value);
        resolve();
      };
    });
    const ledger = new PublishLedger(memento, logger);
    const recording = ledger.record(entry({ artifactId: "deferred", operationId: "operation-7" }));
    while (release === undefined) {await Promise.resolve();}

    expect(ledger.find("deferred", "acme.atlassian.net")).toBeUndefined();
    expect(new PublishLedger(memento, logger).find("deferred", "acme.atlassian.net")).toBeUndefined();
    release?.();
    await recording;

    expect(ledger.find("deferred", "acme.atlassian.net")?.operationId).toBe("operation-7");
    expect(new PublishLedger(memento, logger).find("deferred", "acme.atlassian.net")?.operationId).toBe("operation-7");
  });

  it("fails closed when persistence rejects and leaves memory and reload unchanged", async () => {
    const memento = fakeMemento();
    memento.update = (): Promise<void> => Promise.reject(new Error("disk full"));
    const ledger = new PublishLedger(memento, logger);

    await expect(ledger.record(entry({ artifactId: "lost" }))).rejects.toBeInstanceOf(PublishLedgerPersistenceError);

    expect(ledger.find("lost", "acme.atlassian.net")).toBeUndefined();
    expect(new PublishLedger(memento, logger).find("lost", "acme.atlassian.net")).toBeUndefined();
  });

  it("returns snapshots evicted by the fifty-entry cap for physical cleanup", async () => {
    const safeNames = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const seeded = Array.from({ length: 50 }, (_, index) =>
      entry({ artifactId: `run-${index}`, pendingAttachments: [snapshot(safeNames[index]!)] })
    );
    const memento = fakeMemento(seeded);
    const ledger = new PublishLedger(memento, logger);

    const evicted = await ledger.record(entry({ artifactId: "newest" }));

    expect(evicted).toEqual(seeded[49]!.pendingAttachments);
    expect(ledger.entriesForSite("acme.atlassian.net")).toHaveLength(50);
  });

  it("keeps a full history through an import whose window closed, evicting only once the next publish settles", async () => {
    const oldest = snapshot("a");
    const memento = fakeMemento(Array.from({ length: 50 }, (_, index) =>
      entry({ artifactId: `run-${index}`, pendingAttachments: index === 49 ? [oldest] : [] })));
    const site = "acme.atlassian.net";
    const attempt = publishAttempt({ artifactId: "run-new", site, account: "client-1", publishedAt: 2000, mode: "append" });
    const ledger = new PublishLedger(memento, logger);
    await ledger.begin(attempt);
    expect(ledger.find("run-new", site)).toBeUndefined();
    expect(ledger.entriesForSite(site)).toHaveLength(50);

    const reloaded = new PublishLedger(memento, logger);
    expect(reloaded.find("run-new", site)).toMatchObject({ kind: "outcome-unknown" });
    expect(reloaded.entriesForSite(site)).toHaveLength(51);

    await expect(reloaded.record(entry({ artifactId: "run-new", publicationId: attempt.publicationId }))).resolves.toEqual([oldest]);
    expect(reloaded.entriesForSite(site)).toHaveLength(50);
  });

  it.each(["refused", "settled"] as const)("holds an import in flight out of the cap while another entry is recorded (%s)", async (ending) => {
    const [oldest, secondOldest] = [snapshot("a"), snapshot("b")];
    const pendingAt = new Map([[49, [oldest]], [48, [secondOldest]]]);
    const memento = fakeMemento(Array.from({ length: 50 }, (_, index) =>
      entry({ artifactId: `run-${index}`, pendingAttachments: pendingAt.get(index) ?? [] })));
    const site = "acme.atlassian.net";
    const stored = (): LedgerEntry[] => new PublishLedger(memento, logger).entriesForSite(site);
    const attempt = publishAttempt({ artifactId: "run-new", site, account: "client-1", publishedAt: 2000, mode: "append" });
    const ledger = new PublishLedger(memento, logger);
    await ledger.begin(attempt);

    await expect(ledger.record(entry({ artifactId: "standalone:XNP-9", executionRef: "XNP-9" }))).resolves.toEqual([oldest]);
    expect(stored()).toHaveLength(51);
    expect(ledger.find("run-new", site)).toBeUndefined();

    if (ending === "refused") {
      await ledger.withdraw(attempt);
      expect(stored().at(-1)).toMatchObject({ artifactId: "run-48", pendingAttachments: [secondOldest] });
    } else {
      await expect(ledger.record(entry({ artifactId: "run-new", publicationId: attempt.publicationId })))
        .resolves.toEqual([secondOldest]);
      expect(stored()[0]).toMatchObject({ artifactId: "run-new", executionRef: "XNP-1" });
    }
    expect(stored()).toHaveLength(50);
  });

  it("loads existing entries from the memento, dropping malformed ones", () => {
    const memento = fakeMemento([
      entry({ artifactId: "good" }),
      { artifactId: "bad" }, // missing required fields
    ]);
    const ledger = new PublishLedger(memento, logger);
    expect(ledger.find("good", "acme.atlassian.net")).toBeDefined();
    expect(ledger.find("bad", "acme.atlassian.net")).toBeUndefined();
  });

  it("durably removes legacy absolute paths before migration is complete", async () => {
    const retained = snapshot("retained");
    const memento = fakeMemento([
      entry({ artifactId: "legacy", pendingAttachments: ["/ws/report.zip", retained] }),
    ]);
    const captured = capturingLogger();
    const ledger = new PublishLedger(memento, captured.logger);

    await ledger.ready();

    const stored = memento.store.get("specwright.publishLedger") as LedgerEntry[];
    expect(stored[0]!.pendingAttachments).toEqual([retained]);
    expect(stored[0]!.pendingAttachments.every((item) => typeof item !== "string")).toBe(true);
    expect(captured.lines.filter((line) => line.includes("Discarded legacy pending attachment paths"))).toHaveLength(1);

    const reloaded = new PublishLedger(memento, captured.logger);
    await reloaded.ready();
    expect(reloaded.find("legacy", "acme.atlassian.net")?.pendingAttachments).toEqual([retained]);
    expect(captured.lines.filter((line) => line.includes("Discarded legacy pending attachment paths"))).toHaveLength(1);
  });

  it("reads back a v1 entry that predates the counts, leaving them absent", () => {
    // A v1 entry carries only the original required fields, no summary/mode/counts.
    const v1 = {
      artifactId: "v1",
      executionRef: "XNP-1",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1000,
      pendingAttachments: [],
    };
    const ledger = new PublishLedger(fakeMemento([v1]), logger);
    const loaded = ledger.find("v1", "acme.atlassian.net");
    expect(loaded).toBeDefined();
    expect(loaded?.passed).toBeUndefined();
    expect(loaded?.mode).toBeUndefined();
    expect(loaded?.summary).toBeUndefined();
  });

  it("records and reads back the counts, summary, mode, and total", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    await ledger.record(entry({ artifactId: "run-1", summary: "Nightly", mode: "append", passed: 4, failed: 0, skipped: 1, total: 5 }));

    expect(ledger.find("run-1", "acme.atlassian.net")).toMatchObject({
      summary: "Nightly",
      mode: "append",
      passed: 4,
      failed: 0,
      skipped: 1,
      total: 5,
    });
  });

  it("drops an entry whose optional fields are the wrong type (corrupt store)", () => {
    const memento = fakeMemento([
      { ...entry({ artifactId: "bad-summary" }), summary: 7 },
      { ...entry({ artifactId: "bad-mode" }), mode: "sideways" },
      { ...entry({ artifactId: "bad-count" }), passed: "3" },
      entry({ artifactId: "good", mode: "create-new", passed: 1, failed: 0, skipped: 0, total: 1 }),
    ]);
    const ledger = new PublishLedger(memento, logger);
    expect(ledger.find("bad-summary", "acme.atlassian.net")).toBeUndefined();
    expect(ledger.find("bad-mode", "acme.atlassian.net")).toBeUndefined();
    expect(ledger.find("bad-count", "acme.atlassian.net")).toBeUndefined();
    expect(ledger.find("good", "acme.atlassian.net")).toBeDefined();
  });

  it("renders entries for the current site only", () => {
    const memento = fakeMemento([
      entry({ artifactId: "a", site: "acme.atlassian.net" }),
      entry({ artifactId: "b", site: "other.atlassian.net" }),
    ]);
    const ledger = new PublishLedger(memento, logger);
    expect(ledger.entriesForSite("acme.atlassian.net").map((e) => e.artifactId)).toEqual(["a"]);
  });

  it("updates pending attachments and persists (resume/retry clears cleared files)", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    const a = snapshot("a");
    const b = snapshot("b");
    await ledger.record(entry({ artifactId: "run-1", pendingAttachments: [a, b] }));

    await ledger.setPendingAttachments("run-1", "acme.atlassian.net", [b]);
    expect(ledger.find("run-1", "acme.atlassian.net")?.pendingAttachments).toEqual([b]);

    await ledger.setPendingAttachments("run-1", "acme.atlassian.net", []);
    expect(ledger.find("run-1", "acme.atlassian.net")?.pendingAttachments).toEqual([]);
    const persisted = memento.store.get("specwright.publishLedger") as LedgerEntry[];
    expect(persisted[0]!.pendingAttachments).toEqual([]);
  });

  it("clear drops every site's entries, persists the empty list, and reports how many went", async () => {
    const memento = fakeMemento([
      entry({ artifactId: "a", site: "acme.atlassian.net" }),
      entry({ artifactId: "b", site: "other.atlassian.net" }),
    ]);
    const ledger = new PublishLedger(memento, logger);

    expect(await ledger.clear()).toMatchObject({ removed: 2 });
    expect(ledger.entriesForSite("acme.atlassian.net")).toEqual([]);
    expect(ledger.entriesForSite("other.atlassian.net")).toEqual([]);
    expect(memento.store.get("specwright.publishLedger")).toEqual([]);
    expect(new PublishLedger(memento, logger).find("a", "acme.atlassian.net")).toBeUndefined();
  });

  it("clear on an empty ledger reports nothing removed", async () => {
    const ledger = new PublishLedger(fakeMemento(), logger);
    expect(await ledger.clear()).toMatchObject({ removed: 0 });
    expect(ledger.entriesForSite("acme.atlassian.net")).toEqual([]);
  });

  it("attach-pending on a republished run leaves the earlier publish's pending record intact", async () => {
    const memento = fakeMemento();
    const ledger = new PublishLedger(memento, logger);
    // Publish the same run twice: two entries, newest first, each with its own pending files.
    const oldA = snapshot("old-a");
    const newA = snapshot("new-a");
    const newB = snapshot("new-b");
    await ledger.record(entry({ artifactId: "run-1", executionRef: "XNP-1", publishedAt: 1000, pendingAttachments: [oldA] }));
    await ledger.record(entry({ artifactId: "run-1", executionRef: "XNP-2", publishedAt: 2000, pendingAttachments: [newA, newB] }));

    // The banner's attach-pending action replays the newest publish's files.
    await ledger.setPendingAttachments("run-1", "acme.atlassian.net", [newB]);

    const bySite = ledger.entriesForSite("acme.atlassian.net");
    expect(bySite[0]!.executionRef).toBe("XNP-2");
    expect(bySite[0]!.pendingAttachments).toEqual([newB]);
    expect(bySite[1]!.executionRef).toBe("XNP-1");
    expect(bySite[1]!.pendingAttachments).toEqual([oldA]);
  });
});
