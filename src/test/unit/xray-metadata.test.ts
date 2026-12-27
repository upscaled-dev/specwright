import { describe, it, expect, vi } from "vitest";
import * as vscode from "vscode";
import { Logger, LogLevel } from "../../utils/logger";
import { ExtensionConfig } from "../../core/extension-config";
import { XrayFetchOutcome, XrayPageProgress, XrayTestRecord, XrayClient, XrayAbortError } from "../../xray/xray-client";
import { CachedMetadata, CACHE_SCHEMA_VERSION, XrayMetadataCache } from "../../xray/xray-metadata-cache";
import { XrayMetadataCapability } from "../../xray/xray-metadata";
import { validatedAdapter } from "../../traceability/validated-adapter";
import { JiraProjectSearchResult } from "../../xray/jira-project-search";
import { SyncProgressEvent, TestCaseMetadata } from "../../traceability/contracts";

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakeMemento(): vscode.Memento {
  const store = new Map<string, unknown>();
  return {
    get: <T>(key: string, dflt?: T): T | undefined => (store.has(key) ? (store.get(key) as T) : dflt),
    update: (key: string, value: unknown): Promise<void> => {
      store.set(key, value);
      return Promise.resolve();
    },
    keys: (): readonly string[] => [...store.keys()],
  } as unknown as vscode.Memento;
}

function cacheFor(memento: vscode.Memento, account = "account-a"): XrayMetadataCache {
  return new XrayMetadataCache(memento, {
    endpoint: "xray.cloud.getxray.app",
    account: () => Promise.resolve(account),
    workspaceId: "ws",
  });
}

function fakeConfig(ttlMinutes = 15, projectKeys?: string[]): ExtensionConfig {
  return {
    get xrayCacheTtlMinutes(): number { return ttlMinutes; },
    get xraySyncProjectKeys(): string[] | undefined { return projectKeys; },
  } as unknown as ExtensionConfig;
}

function silentLogger(): Logger {
  return Logger.create(undefined, LogLevel.ERROR);
}

function outcome(
  tests: XrayTestRecord[],
  opts: { complete?: boolean; truncated?: boolean; errors?: string[] } = {}
): XrayFetchOutcome {
  return {
    tests,
    pages: [],
    complete: opts.complete ?? true,
    truncated: opts.truncated ?? false,
    errors: opts.errors ?? [],
  };
}

interface FakeClient {
  fetchProjectCatalogue?: (
    projectKey: string,
    signal?: AbortSignal,
    onPage?: XrayPageProgress
  ) => Promise<XrayFetchOutcome>;
  fetchTestsByKeys?: (keys: readonly string[], signal?: AbortSignal) => Promise<XrayFetchOutcome>;
  searchTests?: (jql: string, signal?: AbortSignal) => Promise<XrayFetchOutcome>;
  invalidateAuth?: () => void;
}

function fakeClient(impl: FakeClient): XrayClient {
  return {
    fetchProjectCatalogue: impl.fetchProjectCatalogue ?? (() => Promise.resolve(outcome([]))),
    fetchTestsByKeys: impl.fetchTestsByKeys ?? (() => Promise.resolve(outcome([]))),
    searchTests: impl.searchTests ?? (() => Promise.resolve(outcome([]))),
    invalidateAuth: impl.invalidateAuth ?? (() => { /* no-op */ }),
  } as unknown as XrayClient;
}

interface CapabilityOptions {
  client: XrayClient;
  cache?: XrayMetadataCache;
  memento?: vscode.Memento;
  config?: ExtensionConfig;
  logger?: Logger;
  account?: () => Promise<string | undefined>;
  onCredentialsChange?: vscode.Event<void>;
  listProjects?: (signal?: AbortSignal) => Promise<JiraProjectSearchResult | undefined>;
  now?: () => number;
}

// A connection with no Jira access: the project directory stays empty without failing.
const noProjects = (): Promise<JiraProjectSearchResult | undefined> => Promise.resolve(undefined);

function makeCapability(options: CapabilityOptions): XrayMetadataCapability {
  return new XrayMetadataCapability({
    client: options.client,
    cache: options.cache ?? cacheFor(options.memento ?? fakeMemento()),
    config: options.config ?? fakeConfig(),
    logger: options.logger ?? silentLogger(),
    account: options.account ?? (() => Promise.resolve("account-a")),
    onCredentialsChange: options.onCredentialsChange ?? new vscode.EventEmitter<void>().event,
    listProjects: options.listProjects ?? noProjects,
    now: options.now ?? ((): number => 10_000),
  });
}

describe("XrayMetadataCapability sync", () => {
  it("keeps the middle page of a server-limited catalogue and withholds absence on truncation", async () => {
    const starts: number[] = [];
    let truncate = false;
    const client = new XrayClient({
      region: "global", logger: silentLogger(), credentials: async () => ({ clientId: "id", clientSecret: "secret" }),
      fetchImpl: async (url, init) => {
        if (url.endsWith("/authenticate")) {return Response.json("test.jwt.token");}
        const start = Number(/start: (\d+)/.exec(String(init.body))?.[1]);
        starts.push(start);
        const results = Array.from({ length: 50 }, (_, index) => ({ jira: { key: `CALC-${start + index + 1}` } }));
        return Response.json({ data: { getTests: { total: truncate ? undefined : 150, results } } });
      },
    });
    const capability = makeCapability({ client });
    try {
      await capability.sync({ projectKeys: ["CALC"] });
      expect(starts).toEqual([0, 50, 100]);
      expect(capability.snapshot().tests.has("CALC-75")).toBe(true);
      expect(capability.snapshot().completeProjects).toEqual(["CALC"]);
      truncate = true;
      await capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-75"] });
      expect(capability.snapshot().completeProjects).toEqual([]);
      expect(capability.snapshot().verifiedAbsentKeys).toEqual([]);
    } finally {await capability.dispose();}
  });

  it("preserves first occurrence order in a large batch of duplicate canonical keys", async () => {
    const fetchTestsByKeys = vi.fn(async () => outcome([]));
    const capability = makeCapability({ client: fakeClient({ fetchTestsByKeys }) });
    const keys = Array.from({ length: 10_000 }, (_, index) => `CALC-${10_000 - index}`);
    await capability.mergeKeys(keys.flatMap(key => [key.toLowerCase(), key]));
    expect(fetchTestsByKeys).toHaveBeenCalledWith(keys, expect.any(AbortSignal));
    await capability.dispose();
  });

  it("does not fetch empty merge keys and batches duplicate canonical identities once", async () => {
    const fetchTestsByKeys = vi.fn(async () => outcome([{ key: "CALC-1", summary: "Checkout" }]));
    const capability = makeCapability({ client: fakeClient({ fetchTestsByKeys }) });
    await capability.mergeKeys(["", ""]);
    expect(fetchTestsByKeys).not.toHaveBeenCalled();
    await capability.mergeKeys(["calc-1", "CALC-1"]);
    expect(fetchTestsByKeys).toHaveBeenCalledWith(["CALC-1"], expect.any(AbortSignal));
    expect(capability.snapshot().tests.get("CALC-1")?.summary).toBe("Checkout");
    await capability.dispose();
  });

  it.each(["sync", "merge"])("leaves cached metadata unchanged after an aborted %s", async (operation) => {
    const fetchTestsByKeys = vi.fn(async () => outcome([{ key: "CALC-1", summary: "Known checkout" }]));
    const capability = makeCapability({ client: fakeClient({ fetchTestsByKeys }) });
    await capability.sync({ testKeys: ["CALC-1"] });
    const before = capability.snapshot();
    const changed = vi.fn(); capability.onDidChange(changed);
    fetchTestsByKeys.mockRejectedValue(new XrayAbortError());
    if (operation === "sync") { await capability.sync({ testKeys: ["CALC-2"] }); }
    else { await capability.mergeKeys(["CALC-2"]); }
    expect(capability.snapshot()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
    await capability.dispose();
  });

  it.each(["sync", "merge"])("does not commit or retry a %s whose caller aborts during transport failure", async (operation) => {
    const controller = new AbortController();
    const fetchTestsByKeys = vi.fn(async () => { controller.abort(); throw new Error("transport aborted"); });
    const cache = cacheFor(fakeMemento());
    const save = vi.spyOn(cache, "saveForAccount");
    const capability = makeCapability({ cache, client: fakeClient({ fetchTestsByKeys }) });
    if (operation === "sync") { await capability.sync({ testKeys: ["CALC-1"] }, controller.signal); }
    else { await capability.mergeKeys(["CALC-1"], controller.signal); }
    expect(capability.snapshot().tests.size).toBe(0);
    expect(fetchTestsByKeys).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    await capability.dispose();
  });

  it("retains all complete catalogues beyond the organization display limit", async () => {
    const testsFor = (project: string, count: number): XrayTestRecord[] =>
      Array.from({ length: count }, (_, index) => ({ key: `${project}-${index + 1}` }));
    const catalogues = new Map([
      ["CALC", testsFor("CALC", 10_000)],
      ["MATH", testsFor("MATH", 10_000)],
      ["SHOP", testsFor("SHOP", 2)],
    ]);
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: (project) => Promise.resolve(outcome(catalogues.get(project) ?? [])),
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "SHOP-2" }])),
      }),
    });

    await capability.sync({ projectKeys: ["CALC", "MATH", "SHOP"], testKeys: ["SHOP-2", "MISSING-1"] });

    const snapshot = capability.snapshot();
    expect(snapshot.tests.size).toBe(20_002);
    expect(snapshot.completeProjects).toEqual(["CALC", "MATH", "SHOP"]);
    expect(snapshot.catalogueProjects).toEqual(["CALC", "MATH", "SHOP"]);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.verifiedAbsentKeys).toEqual(["MISSING-1"]);
    expect(snapshot.tests.has("SHOP-2")).toBe(true);
    await capability.dispose();
  });

  it("reloads a cached catalogue beyond the organization display limit", async () => {
    const memento = fakeMemento();
    const cache = cacheFor(memento);
    await cache.saveForAccount("account-a", {
      schemaVersion: CACHE_SCHEMA_VERSION,
      syncedAt: 1,
      tests: Array.from({ length: 20_001 }, (_, index) => ({ key: `CALC-${index + 1}` })),
      fetchedScopes: ["CALC"], catalogueProjects: ["CALC"], completeProjects: ["CALC"],
      verifiedAbsentKeys: [], truncated: false, errors: [], pages: [],
    });
    const capability = makeCapability({ client: fakeClient({}), cache });
    await new Promise<void>((resolve) => {capability.onDidChange(() => resolve());});

    const snapshot = capability.snapshot();
    expect(snapshot.tests.size).toBe(20_001);
    expect(snapshot.tests.has("CALC-20001")).toBe(true);
    expect(snapshot.completeProjects).toEqual(["CALC"]);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.errors).toEqual([]);
    await capability.dispose();
  });

  it("marks a full project-catalogue fetch complete and merges the tests", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () =>
          Promise.resolve(outcome([{ key: "CALC-1", summary: "one" }, { key: "CALC-2", summary: "two" }])),
      }),
    });
    let fired = 0;
    capability.onDidChange(() => { fired += 1; });

    await capability.sync({ projectKeys: ["CALC"] });

    const snap = capability.snapshot();
    expect(snap.completeProjects).toEqual(["CALC"]);
    expect(snap.syncedAt).toBe(10_000);
    expect([...snap.tests.keys()].sort()).toEqual(["CALC-1", "CALC-2"]);
    expect(snap.catalogueProjects).toEqual(["CALC"]);
    expect(snap.errors).toEqual([]);
    expect(fired).toBeGreaterThan(0);
  });

  it("completes no project for a test-key-only fetch so orphans are never authoritative", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1" }])),
      }),
    });

    await capability.sync({ testKeys: ["CALC-1"] });
    expect(capability.snapshot().completeProjects).toEqual([]);
  });

  it("leaves out a project whose catalogue fetch reports it is incomplete", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }], { complete: false })),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"] });
    expect(capability.snapshot().completeProjects).toEqual([]);
  });

  it("reaches complete on the production combined scope (project catalogue + tag-derived key batch)", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "one" }])),
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "one" }])),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-1"] });
    expect(capability.snapshot().completeProjects).toEqual(["CALC"]);
  });

  it("stays complete when the supplemental key batch errors, surfacing the error without demoting", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "one" }])),
        fetchTestsByKeys: () => Promise.resolve(outcome([], { errors: ["key batch failed"] })),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-9"] });
    const snap = capability.snapshot();
    expect(snap.completeProjects).toEqual(["CALC"]);
    expect(snap.errors).toEqual(["key batch failed"]);
  });

  it("completes no project for a test-key-only fetch that returns no data", async () => {
    const capability = makeCapability({
      client: fakeClient({ fetchTestsByKeys: () => Promise.resolve(outcome([])) }),
    });

    await capability.sync({ testKeys: ["CALC-1"] });
    expect(capability.snapshot().completeProjects).toEqual([]);
  });

  it("leaves out a project whose catalogue page errored even with a key batch present", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }], { errors: ["page 2 failed"] })),
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1" }])),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-1"] });
    expect(capability.snapshot().completeProjects).toEqual([]);
  });

  it("carries the item-cap flag from the fetch into the snapshot and the cache", async () => {
    const memento = fakeMemento();
    const capability = makeCapability({
      memento,
      client: fakeClient({
        fetchProjectCatalogue: () =>
          Promise.resolve(outcome([{ key: "CALC-1" }], {
            complete: false,
            truncated: true,
            errors: ["project = \"CALC\": reached the 10000-item pagination cap"],
          })),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"] });
    expect(capability.snapshot().truncated).toBe(true);

    const reloaded = makeCapability({ memento, client: fakeClient({}) });
    await flush();
    expect(reloaded.snapshot().truncated).toBe(true);
  });

  it("keeps the cap flag through a later sync that learns nothing, since the tests are still partial", async () => {
    let capped = true;
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () =>
          Promise.resolve(capped
            ? outcome([{ key: "CALC-1" }], { complete: false, truncated: true, errors: ["cap"] })
            : outcome([], { complete: false, errors: ["transport failure"] })),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"] });
    capped = false;
    await capability.sync({ projectKeys: ["CALC"] });

    const snap = capability.snapshot();
    expect(snap.errors).toEqual(["transport failure"]);
    expect([...snap.tests.keys()]).toEqual(["CALC-1"]);
    expect(snap.truncated).toBe(true);
  });

  it("leaves the snapshot untruncated for an incomplete fetch that never hit the cap", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () =>
          Promise.resolve(outcome([{ key: "CALC-1" }], { complete: false, errors: ["page 2 failed"] })),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"] });

    expect(capability.snapshot().truncated).toBe(false);
  });

  it("completes only the project whose catalogue landed when a sibling project errors", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: (projectKey) =>
          Promise.resolve(
            projectKey === "PAY"
              ? outcome([], { complete: false, errors: ["PAY unreadable"] })
              : outcome([{ key: "CALC-1", summary: "one" }])
          ),
      }),
    });

    await capability.sync({ projectKeys: ["CALC", "PAY"] });

    const snap = capability.snapshot();
    expect(snap.catalogueProjects).toEqual(["CALC", "PAY"]);
    expect(snap.completeProjects).toEqual(["CALC"]);
    expect(snap.errors).toEqual(["PAY unreadable"]);
  });

  it("completes an error-free catalogue that legitimately holds no tests, and stamps it", async () => {
    const capability = makeCapability({
      client: fakeClient({ fetchProjectCatalogue: () => Promise.resolve(outcome([])) }),
    });

    await capability.sync({ projectKeys: ["CALC"] });

    const snap = capability.snapshot();
    expect(snap.completeProjects).toEqual(["CALC"]);
    expect(snap.syncedAt).toBe(10_000);
    expect(snap.errors).toEqual([]);
  });

  // The empty-but-complete project is the case a whole-run "learned nothing" test gets wrong: it fetched
  // no tests, so only its own landed catalogue proves the run is worth committing.
  it("keeps an empty project's completed catalogue and the stamp when a sibling project errors", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: (projectKey) =>
          Promise.resolve(
            projectKey === "PAY" ? outcome([], { complete: false, errors: ["PAY unreadable"] }) : outcome([])
          ),
      }),
    });

    await capability.sync({ projectKeys: ["CALC", "PAY"] });

    const snap = capability.snapshot();
    expect(snap.completeProjects).toEqual(["CALC"]);
    expect(snap.syncedAt).toBe(10_000);
    expect(snap.errors).toEqual(["PAY unreadable"]);
  });

  // A clean key batch proves absence even when the catalogue half of the run errored; discarding the
  // whole run would silently drop that evidence.
  it("commits a clean key batch's verified-absence when the catalogue errored", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([], { complete: false, errors: ["CALC unreadable"] })),
        fetchTestsByKeys: () => Promise.resolve(outcome([])),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-404"] });

    const snap = capability.snapshot();
    expect(snap.verifiedAbsentKeys).toEqual(["CALC-404"]);
    expect(snap.completeProjects).toEqual([]);
    expect(snap.syncedAt).toBe(10_000);
    expect(snap.errors).toEqual(["CALC unreadable"]);
  });

  it("leaves a wholly failed first sync unsynced rather than stamping an unknown catalogue", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([], { complete: false, errors: ["transport failure"] })),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"] });

    const snap = capability.snapshot();
    expect(snap.syncedAt).toBeUndefined();
    expect(snap.completeProjects).toEqual([]);
    expect(snap.errors).toEqual(["transport failure"]);
  });

  it("records a queried key the successful batch did not return as verified-absent", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "one" }])),
      }),
    });

    await capability.sync({ testKeys: ["CALC-1", "demo-9"] });
    const snap = capability.snapshot();
    expect(snap.verifiedAbsentKeys).toEqual(["DEMO-9"]);
    expect(snap.verifiedAbsentKeys).not.toContain("CALC-1");
  });

  it("records nothing when the key batch reported errors", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1" }], { errors: ["boom"] })),
      }),
    });

    await capability.sync({ testKeys: ["CALC-1", "DEMO-9"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual([]);
  });

  it("records nothing when the key batch was incomplete", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1" }], { complete: false })),
      }),
    });

    await capability.sync({ testKeys: ["CALC-1", "DEMO-9"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual([]);
  });

  it("wholly replaces the verified-absent set when a later sync returns a previously-absent key", async () => {
    let returnDemo = false;
    const capability = makeCapability({
      client: fakeClient({
        fetchTestsByKeys: () =>
          Promise.resolve(outcome(returnDemo ? [{ key: "DEMO-9", summary: "now exists" }] : [])),
      }),
    });

    await capability.sync({ testKeys: ["DEMO-9"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual(["DEMO-9"]);

    returnDemo = true;
    await capability.sync({ testKeys: ["DEMO-9"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual([]);
    expect(capability.snapshot().tests.has("DEMO-9")).toBe(true);
  });

  it("wipes a prior verified-absent set when a later committing sync has an untrustworthy batch", async () => {
    let batchFails = false;
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "one" }])),
        fetchTestsByKeys: () =>
          Promise.resolve(batchFails ? outcome([], { errors: ["boom"] }) : outcome([])),
      }),
    });

    await capability.sync({ projectKeys: ["CALC"], testKeys: ["DEMO-9"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual(["DEMO-9"]);

    // The catalogue still returns data so this sync commits, but its key batch can no longer vouch
    // for the prior absence claim, so the set is wiped, not carried.
    batchFails = true;
    await capability.sync({ projectKeys: ["CALC"], testKeys: ["DEMO-9"] });
    const snap = capability.snapshot();
    expect(snap.verifiedAbsentKeys).toEqual([]);
    expect(snap.errors).toEqual(["boom"]);
  });

  it("keeps previous data and catalogue on a total fetch failure, surfacing only the errors", async () => {
    const memento = fakeMemento();
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "kept" }])),
      }),
      memento,
    });
    await capability.sync({ projectKeys: ["CALC"] });
    expect(capability.snapshot().completeProjects).toEqual(["CALC"]);

    // Re-sync with a client that returns no data plus an error: the previous complete snapshot stands.
    const failing = new XrayMetadataCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([], { complete: false, errors: ["transport failure"] })),
      }),
      cache: cacheFor(memento),
      config: fakeConfig(),
      logger: silentLogger(),
      account: () => Promise.resolve("account-a"),
      onCredentialsChange: new vscode.EventEmitter<void>().event,
      listProjects: noProjects,
      now: () => 20_000,
    });
    await flush(); // let the constructor's cache load settle first
    await failing.sync({ projectKeys: ["CALC"] });

    const snap = failing.snapshot();
    expect(snap.completeProjects).toEqual(["CALC"]);
    expect(snap.syncedAt).toBe(10_000);
    expect(snap.tests.get("CALC-1")?.summary).toBe("kept");
    expect(snap.errors).toContain("transport failure");
  });

  it("stamps each catalogue's pages with its project key on the way to the progress sink", async () => {
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: (projectKey, _signal, onPage) => {
          onPage?.(50, 120);
          onPage?.(120, 120);
          return Promise.resolve(outcome([{ key: `${projectKey}-1` }]));
        },
      }),
    });
    const events: SyncProgressEvent[] = [];

    await capability.sync({ projectKeys: ["CALC", "PAY"] }, undefined, (event) => events.push(event));

    expect(events).toEqual([
      { projectKey: "CALC", fetched: 50, total: 120 },
      { projectKey: "CALC", fetched: 120, total: 120 },
      { projectKey: "PAY", fetched: 50, total: 120 },
      { projectKey: "PAY", fetched: 120, total: 120 },
    ]);
  });

  it("does not touch the snapshot when the sync is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchSpy = vi.fn(() => Promise.resolve(outcome([{ key: "CALC-1" }])));
    const capability = makeCapability({ client: fakeClient({ fetchProjectCatalogue: fetchSpy }) });

    await capability.sync({ projectKeys: ["CALC"] }, controller.signal);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(capability.snapshot().tests.size).toBe(0);
  });
});

describe("XrayMetadataCapability staleness", () => {
  it("marks the snapshot stale once the TTL elapses since the last sync", async () => {
    let now = 0;
    const capability = makeCapability({
      client: fakeClient({ fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])) }),
      config: fakeConfig(15, []),
      now: () => now,
    });

    now = 1_000;
    await capability.sync({ projectKeys: ["CALC"] });
    expect(capability.snapshot().stale).toBe(false);

    now = 1_000 + 16 * 60_000;
    expect(capability.snapshot().stale).toBe(true);
  });
});

describe("XrayMetadataCapability offline cache load", () => {
  it("renders last-known state from the cache and fires onDidChange on load", async () => {
    const memento = fakeMemento();
    const seeded = makeCapability({
      client: fakeClient({ fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "cached" }])) }),
      memento,
    });
    await seeded.sync({ projectKeys: ["CALC"] });

    // A fresh capability over the same memento, with a client that would never be reached offline.
    const offline = new XrayMetadataCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.reject(new Error("network down")),
        fetchTestsByKeys: () => Promise.reject(new Error("network down")),
      }),
      cache: cacheFor(memento),
      config: fakeConfig(),
      logger: silentLogger(),
      account: () => Promise.resolve("account-a"),
      onCredentialsChange: new vscode.EventEmitter<void>().event,
      listProjects: noProjects,
    });
    let fired = 0;
    offline.onDidChange(() => { fired += 1; });
    await flush();

    expect(fired).toBe(1);
    expect(offline.snapshot().tests.get("CALC-1")?.summary).toBe("cached");
    expect(offline.snapshot().completeProjects).toEqual(["CALC"]);
  });
});

describe("XrayMetadataCapability sync logging", () => {
  it("logs nothing per test, however many tests a sync stores", async () => {
    const lines: string[] = [];
    const channel = {
      name: "t",
      append: () => { /* no-op */ },
      appendLine: (line: string): void => { lines.push(line); },
      replace: () => { /* no-op */ },
      clear: () => { /* no-op */ },
      show: () => { /* no-op */ },
      hide: () => { /* no-op */ },
      dispose: () => { /* no-op */ },
    } as unknown as vscode.OutputChannel;

    const gherkin = "@TEST_CALC-1\nScenario: secret business rule\n  Given a confidential precondition";
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", gherkin }, { key: "CALC-2", gherkin }])),
      }),
      logger: Logger.create(channel, LogLevel.DEBUG),
    });

    await capability.sync({ projectKeys: ["CALC"] });

    expect(capability.snapshot().tests.size).toBe(2);
    expect(lines).toEqual([]);
  });
});

describe("XrayMetadataCapability empty scope", () => {
  it("leaves a previously-good snapshot untouched when there is nothing to fetch", async () => {
    const capability = makeCapability({
      client: fakeClient({ fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])) }),
    });
    await capability.sync({ projectKeys: ["CALC"] });
    const before = capability.snapshot();
    let fired = 0;
    capability.onDidChange(() => { fired += 1; });

    await capability.sync({ projectKeys: [], testKeys: [] });

    const after = capability.snapshot();
    expect(after.completeProjects).toEqual(before.completeProjects);
    expect(after.syncedAt).toBe(before.syncedAt);
    expect([...after.tests.keys()]).toEqual([...before.tests.keys()]);
    expect(fired).toBe(0);
  });
});

describe("XrayMetadataCapability account isolation", () => {
  const ENDPOINT = "xray.cloud.getxray.app";

  function harness(clientImpl: FakeClient) {
    const memento = fakeMemento();
    let account: string | undefined = "acct-A";
    const accountProvider = (): Promise<string | undefined> => Promise.resolve(account);
    const creds = new vscode.EventEmitter<void>();
    const invalidateAuth = vi.fn();
    const client = fakeClient({ ...clientImpl, invalidateAuth });
    const cache = new XrayMetadataCache(memento, { endpoint: ENDPOINT, account: accountProvider, workspaceId: "ws" });
    const capability = new XrayMetadataCapability({
      client,
      cache,
      config: fakeConfig(),
      logger: silentLogger(),
      account: accountProvider,
      onCredentialsChange: creds.event,
      listProjects: noProjects,
      now: () => 10_000,
    });
    return {
      capability,
      memento,
      invalidateAuth,
      setAccount: (next: string | undefined): void => { account = next; },
      fireCreds: (): void => creds.fire(),
    };
  }

  async function seedCache(memento: vscode.Memento, account: string, tests: TestCaseMetadata[]): Promise<void> {
    const cached: CachedMetadata = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      syncedAt: 5,
      fetchedScopes: [],
      catalogueProjects: [],
      completeProjects: [],
      verifiedAbsentKeys: [],
      errors: [],
      tests,
      pages: [],
    };
    await new XrayMetadataCache(memento, { endpoint: ENDPOINT, account: () => Promise.resolve(account), workspaceId: "ws" }).save(cached);
  }

  function loadCacheFor(memento: vscode.Memento, account: string): Promise<CachedMetadata | undefined> {
    return new XrayMetadataCache(memento, { endpoint: ENDPOINT, account: () => Promise.resolve(account), workspaceId: "ws" }).load();
  }

  it("reads a cache entry written before the flag existed as not truncated", async () => {
    const h = harness({});
    await seedCache(h.memento, "acct-A", [{ key: "CALC-1" }]);

    h.fireCreds();
    await flush();

    expect([...h.capability.snapshot().tests.keys()]).toEqual(["CALC-1"]);
    expect(h.capability.snapshot().truncated).toBe(false);
  });

  it("resets in-memory state, drops the JWT, and reloads the new account's cache on a same-site switch", async () => {
    const h = harness({ fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1", summary: "A only" }])) });
    await seedCache(h.memento, "acct-B", [{ key: "MATH-9", summary: "B only" }]);

    await h.capability.sync({ projectKeys: ["CALC"] });
    expect([...h.capability.snapshot().tests.keys()]).toEqual(["CALC-1"]);

    h.setAccount("acct-B");
    h.fireCreds();
    await flush();

    expect(h.invalidateAuth).toHaveBeenCalled();
    const snap = h.capability.snapshot();
    expect(snap.tests.has("CALC-1")).toBe(false);
    expect(snap.tests.get("MATH-9")?.summary).toBe("B only");
  });

  it("never serves the prior account's data after switching to an account with no cache", async () => {
    const h = harness({ fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])) });
    await h.capability.sync({ projectKeys: ["CALC"] });
    expect(h.capability.snapshot().tests.size).toBe(1);

    h.setAccount("acct-C");
    h.fireCreds();
    await flush();

    expect(h.capability.snapshot().tests.size).toBe(0);
  });

  it("discards a sync that straddles an account switch: nothing committed or persisted for the new account", async () => {
    let resolveFetch!: (value: XrayFetchOutcome) => void;
    const h = harness({
      fetchProjectCatalogue: () => new Promise<XrayFetchOutcome>((resolve) => { resolveFetch = resolve; }),
    });

    const syncPromise = h.capability.sync({ projectKeys: ["CALC"] });
    await flush();

    h.setAccount("acct-B");
    h.fireCreds();
    await flush();

    resolveFetch(outcome([{ key: "CALC-1", summary: "A straddled" }]));
    await syncPromise;

    expect(h.capability.snapshot().tests.size).toBe(0);
    expect(await loadCacheFor(h.memento, "acct-B")).toBeUndefined();
  });

  it("keeps in-memory state on a same-account secret rotation while still dropping the JWT", async () => {
    const h = harness({ fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])) });
    await h.capability.sync({ projectKeys: ["CALC"] });

    h.fireCreds();
    await flush();

    expect(h.invalidateAuth).toHaveBeenCalled();
    expect(h.capability.snapshot().tests.size).toBe(1);
  });

  it("persists under the account captured at sync entry, not a live read at write time (TOCTOU)", async () => {
    let resolveFetch!: (value: XrayFetchOutcome) => void;
    const h = harness({
      fetchProjectCatalogue: () => new Promise<XrayFetchOutcome>((resolve) => { resolveFetch = resolve; }),
    });
    await flush(); // loadFromCache stamps the account as "acct-A"

    const syncPromise = h.capability.sync({ projectKeys: ["CALC"] });
    await flush(); // sync has captured "acct-A" and is parked on the fetch

    // Cross-window rotation: account() now returns B, but no onDidChange fired (epoch unchanged), so
    // the sync legitimately passes its epoch guard and reaches persist.
    h.setAccount("acct-B");
    resolveFetch(outcome([{ key: "CALC-1", summary: "A data" }]));
    await syncPromise;

    // The data lands under the captured account (A); nothing is ever written under the live one (B).
    expect(await loadCacheFor(h.memento, "acct-B")).toBeUndefined();
    expect((await loadCacheFor(h.memento, "acct-A"))?.tests[0]?.key).toBe("CALC-1");
  });

  it("discards a sync that entered after the epoch bump but captured the pre-restamp account", async () => {
    const memento = fakeMemento();
    let accountValue: string | undefined = "acct-A";
    let deferNext = false;
    let releaseAccount: (() => void) | undefined;
    const accountProvider = (): Promise<string | undefined> => {
      if (deferNext) {
        deferNext = false;
        return new Promise<string | undefined>((resolve) => { releaseAccount = () => resolve(accountValue); });
      }
      return Promise.resolve(accountValue);
    };

    let resolveFetch!: (value: XrayFetchOutcome) => void;
    const client = fakeClient({
      fetchProjectCatalogue: () => new Promise<XrayFetchOutcome>((resolve) => { resolveFetch = resolve; }),
    });
    const cache = new XrayMetadataCache(memento, { endpoint: ENDPOINT, account: accountProvider, workspaceId: "ws" });
    const capability = new XrayMetadataCapability({
      client,
      cache,
      config: fakeConfig(),
      logger: silentLogger(),
      account: accountProvider,
      onCredentialsChange: new vscode.EventEmitter<void>().event,
      listProjects: noProjects,
      now: () => 10_000,
    });
    await flush(); // loadFromCache stamps "acct-A"

    // The switch target, with reconcile's account() read deferred so it parks before restamping.
    accountValue = "acct-B";
    deferNext = true;
    capability.onCredentialsChanged(); // epoch bump now; reconcile parks on the deferred account()

    // Sync enters IN THE GAP: it captures the post-bump epoch and the still-old stamp ("acct-A"),
    // then parks on its own fetch.
    const syncPromise = capability.sync({ projectKeys: ["CALC"] });
    await flush();

    releaseAccount?.(); // let reconcile restamp to "acct-B"
    await flush();

    let fired = 0;
    capability.onDidChange(() => { fired += 1; });
    resolveFetch(outcome([{ key: "MATH-1", summary: "B data" }]));
    await syncPromise;

    // Full discard: no state commit, no persist under either key, no fire from the sync.
    expect(capability.snapshot().tests.size).toBe(0);
    expect(await loadCacheFor(memento, "acct-A")).toBeUndefined();
    expect(await loadCacheFor(memento, "acct-B")).toBeUndefined();
    expect(fired).toBe(0);
  });

  it("discards a merge that entered after the epoch bump but captured the pre-restamp account", async () => {
    const memento = fakeMemento();
    let accountValue: string | undefined = "acct-A";
    let deferNext = false;
    let releaseAccount: (() => void) | undefined;
    const accountProvider = (): Promise<string | undefined> => {
      if (deferNext) {
        deferNext = false;
        return new Promise<string | undefined>((resolve) => { releaseAccount = () => resolve(accountValue); });
      }
      return Promise.resolve(accountValue);
    };

    let resolveFetch!: (value: XrayFetchOutcome) => void;
    const client = fakeClient({
      fetchTestsByKeys: () => new Promise<XrayFetchOutcome>((resolve) => { resolveFetch = resolve; }),
    });
    const cache = new XrayMetadataCache(memento, { endpoint: ENDPOINT, account: accountProvider, workspaceId: "ws" });
    const capability = new XrayMetadataCapability({
      client,
      cache,
      config: fakeConfig(),
      logger: silentLogger(),
      account: accountProvider,
      onCredentialsChange: new vscode.EventEmitter<void>().event,
      listProjects: noProjects,
      now: () => 10_000,
    });
    await flush(); // loadFromCache stamps "acct-A"

    // Switch target, with reconcile's account() read deferred so it parks before restamping.
    accountValue = "acct-B";
    deferNext = true;
    capability.onCredentialsChanged(); // epoch bump now; reconcile parks on the deferred account()

    // Merge enters IN THE GAP: post-bump epoch, still-old stamp ("acct-A"), then parks on its fetch.
    const mergePromise = capability.mergeKeys(["CALC-1"]);
    await flush();

    releaseAccount?.(); // let reconcile restamp to "acct-B"
    await flush();

    let fired = 0;
    capability.onDidChange(() => { fired += 1; });
    resolveFetch(outcome([{ key: "CALC-1", summary: "B data fetched with B creds" }]));
    await mergePromise;

    // The stamp drifted from the captured account, so the merge is discarded; nothing under either
    // key, no fire. Without the captured-account guard this would persist B's data under "acct-A".
    expect(capability.snapshot().tests.size).toBe(0);
    expect(await loadCacheFor(memento, "acct-A")).toBeUndefined();
    expect(await loadCacheFor(memento, "acct-B")).toBeUndefined();
    expect(fired).toBe(0);
  });

  it("resurrects a merged key: a found key is dropped from verifiedAbsentKeys", async () => {
    const fetchTestsByKeys = vi
      .fn<(keys: readonly string[]) => Promise<XrayFetchOutcome>>()
      .mockResolvedValueOnce(outcome([])) // sync key-batch: CALC-1 queried, not returned → absent
      .mockResolvedValueOnce(outcome([{ key: "CALC-1", summary: "found now" }])); // merge finds it
    const h = harness({ fetchProjectCatalogue: () => Promise.resolve(outcome([])), fetchTestsByKeys });
    await flush();

    await h.capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-1"] });
    expect(h.capability.snapshot().verifiedAbsentKeys).toContain("CALC-1");

    await h.capability.mergeKeys(["CALC-1"]);
    const snap = h.capability.snapshot();
    expect(snap.verifiedAbsentKeys).not.toContain("CALC-1");
    expect(snap.tests.get("CALC-1")?.summary).toBe("found now");
  });
});

describe("XrayMetadataCapability.search", () => {
  it("builds project-scoped JQL and returns the matched tests", async () => {
    const seen: string[] = [];
    const capability = makeCapability({
      config: fakeConfig(15, ["CALC"]),
      client: fakeClient({
        searchTests: (jql) => {
          seen.push(jql);
          return Promise.resolve(outcome([{ key: "CALC-9", summary: "login flow" }]));
        },
      }),
    });

    const result = await capability.search("login");

    expect(seen).toEqual(['project = "CALC" AND summary ~ "login*"']);
    expect(result.complete).toBe(true);
    expect(result.tests.map((t) => t.key)).toEqual(["CALC-9"]);
  });

  it("returns an honest empty result (no transport hit) when there is nothing searchable", async () => {
    const searchTests = vi.fn(() => Promise.resolve(outcome([])));
    const capability = makeCapability({
      config: fakeConfig(15),
      client: fakeClient({ searchTests }),
    });

    const result = await capability.search("login"); // free text, no configured project

    expect(searchTests).not.toHaveBeenCalled();
    expect(result).toEqual({ tests: [], complete: true });
  });

  it("reports incomplete when the fetch carried errors, so the caller words it honestly", async () => {
    const capability = makeCapability({
      config: fakeConfig(15, ["CALC"]),
      client: fakeClient({
        searchTests: () => Promise.resolve(outcome([], { complete: false, errors: ["boom"] })),
      }),
    });

    const result = await capability.search("login");
    expect(result.complete).toBe(false);
  });

  // A project that reached the sync scope through the tag ladder is only in the setting-free catalogue,
  // so an unset setting must leave the catalogue searchable.
  it("scopes the JQL to the synced catalogue while the setting is empty", async () => {
    const seen: string[] = [];
    const capability = makeCapability({
      config: fakeConfig(15),
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])),
        searchTests: (jql) => {
          seen.push(jql);
          return Promise.resolve(outcome([]));
        },
      }),
    });
    await capability.sync({ projectKeys: ["CALC"] });

    await capability.search("login");

    expect(seen).toEqual(['project = "CALC" AND summary ~ "login*"']);
  });

  // The chosen scope is exclusive everywhere, so an earlier sync's catalogue cannot widen it back.
  it("keeps a set sync setting as the whole search scope, catalogue included", async () => {
    const seen: string[] = [];
    const capability = makeCapability({
      config: fakeConfig(15, ["SHOP"]),
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])),
        searchTests: (jql) => {
          seen.push(jql);
          return Promise.resolve(outcome([]));
        },
      }),
    });
    await capability.sync({ projectKeys: ["CALC"] });
    expect(capability.snapshot().catalogueProjects).toContain("CALC");

    await capability.search("login");

    expect(seen).toEqual(['project = "SHOP" AND summary ~ "login*"']);
  });
});

describe("XrayMetadataCapability project directory", () => {
  const acme: JiraProjectSearchResult = { projects: [{ key: "OPS", name: "Operations" }], truncated: false };

  it("answers from the last known list and refreshes it when requested", async () => {
    const listProjects = vi.fn(() => Promise.resolve(acme));
    const capability = makeCapability({ client: fakeClient({}), listProjects });

    // Nothing fetched yet: the cache read is pure and synchronous.
    expect(capability.cached()).toEqual({ projects: [], truncated: false });
    let fired = 0;
    capability.onDidChange(() => { fired += 1; });
    await capability.list();

    expect(fired).toBe(1);
    expect(capability.cached()).toEqual({ projects: [{ key: "OPS", name: "Operations" }], truncated: false });
    expect(listProjects).toHaveBeenCalledTimes(1);
  });

  it("serves the cached list without re-listing until the TTL expires", async () => {
    let clock = 10_000;
    const listProjects = vi.fn(() => Promise.resolve(acme));
    const capability = makeCapability({
      client: fakeClient({}),
      config: fakeConfig(15),
      listProjects,
      now: () => clock,
    });
    await capability.list();

    await capability.list();
    expect(listProjects).toHaveBeenCalledTimes(1);

    clock += 16 * 60_000;
    await capability.list();
    expect(listProjects).toHaveBeenCalledTimes(2);
  });

  it("keeps the list empty, without failing, when the connection has no Jira access", async () => {
    const capability = makeCapability({ client: fakeClient({}), listProjects: noProjects });

    await capability.list();

    expect(capability.cached()).toEqual({ projects: [], truncated: false });
  });

  it("holds the last list after a failed refresh, and does not retry it until the TTL is up", async () => {
    let clock = 10_000;
    let fail = false;
    const listProjects = vi.fn(() => (fail ? Promise.reject(new Error("Jira denied access")) : Promise.resolve(acme)));
    const capability = makeCapability({ client: fakeClient({}), listProjects, now: () => clock });
    await capability.list();

    clock += 16 * 60_000;
    fail = true;
    await capability.list();
    expect(listProjects).toHaveBeenCalledTimes(2);

    // The failure stamped the clock like a success, so a repaint inside the TTL reads the held list
    // rather than hammering a connection that just refused.
    await capability.list();

    expect(listProjects).toHaveBeenCalledTimes(2);
    expect(capability.cached().projects).toEqual([{ key: "OPS", name: "Operations" }]);
  });

  it("drops the list when the credentials change, so the next read lists the new connection", async () => {
    const creds = new vscode.EventEmitter<void>();
    const listProjects = vi.fn(() => Promise.resolve(acme));
    const capability = makeCapability({
      client: fakeClient({}),
      onCredentialsChange: creds.event,
      listProjects,
    });
    await capability.list();

    creds.fire();

    expect(capability.cached()).toEqual({ projects: [], truncated: false });
    await capability.list();
    expect(listProjects).toHaveBeenCalledTimes(2);
  });

  it("discards a list that resolves after the credentials changed, since it belongs to the old connection", async () => {
    const creds = new vscode.EventEmitter<void>();
    let resolveList!: (result: JiraProjectSearchResult) => void;
    const capability = makeCapability({
      client: fakeClient({}),
      onCredentialsChange: creds.event,
      listProjects: () => new Promise<JiraProjectSearchResult>((resolve) => { resolveList = resolve; }),
    });
    const pending = capability.list();
    await flush();

    creds.fire();
    resolveList(acme);
    await pending;

    expect(capability.cached().projects).toEqual([]);
  });

  it("aborts and drains an in-flight directory refresh on dispose", async () => {
    let signal: AbortSignal | undefined;
    const capability = makeCapability({
      client: fakeClient({}),
      listProjects: (nextSignal) => {
        signal = nextSignal;
        return new Promise((resolve) => {
          nextSignal?.addEventListener("abort", () => resolve(undefined), { once: true });
        });
      },
    });
    const listing = capability.list();
    await flush();

    await capability.dispose();

    expect(signal?.aborted).toBe(true);
    await expect(listing).resolves.toEqual({ projects: [], truncated: false });
  });
});

describe("XrayMetadataCapability lifecycle", () => {
  it("drains an in-flight cache load before disposal completes", async () => {
    let finishLoad!: () => void;
    const load = new Promise<undefined>((resolve) => {finishLoad = () => resolve(undefined);});
    const cache = {
      load: vi.fn(() => load),
      saveForAccount: vi.fn(() => Promise.resolve()),
    } as unknown as XrayMetadataCache;
    const capability = makeCapability({ client: fakeClient({}), cache });
    await flush();

    let disposed = false;
    const disposal = capability.dispose().then(() => {disposed = true;});
    await flush();
    expect(disposed).toBe(false);

    finishLoad();
    await disposal;
    expect(disposed).toBe(true);
  });

  it("passes lifecycle cancellation into a sync and drains it on dispose", async () => {
    let signal: AbortSignal | undefined;
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: (_project, nextSignal) => {
          signal = nextSignal;
          return new Promise((resolve) => {
            nextSignal?.addEventListener("abort", () => resolve(outcome([])), { once: true });
          });
        },
      }),
    });
    const syncing = capability.sync({ projectKeys: ["CALC"] });
    await flush();

    await capability.dispose();

    expect(signal?.aborted).toBe(true);
    await expect(syncing).resolves.toBeUndefined();
  });
});

describe("XrayMetadataCapability merges during a sync", () => {
  // The catalogue read is held open, so the merge lands while the sync is in flight.
  function heldSync(fetchTestsByKeys: NonNullable<FakeClient["fetchTestsByKeys"]>) {
    let release!: () => void;
    const catalogue = new Promise<XrayFetchOutcome>((resolve) => {
      release = () => resolve(outcome([{ key: "CALC-1" }]));
    });
    const memento = fakeMemento();
    const capability = makeCapability({
      client: fakeClient({ fetchProjectCatalogue: () => catalogue, fetchTestsByKeys }),
      memento,
    });
    return { capability, memento, release };
  }

  it("keeps a key merged while the catalogue was being read, in the snapshot and in the cache", async () => {
    const { capability, memento, release } = heldSync((keys) => Promise.resolve(outcome(keys.map((key) => ({ key })))));
    const syncing = capability.sync({ projectKeys: ["CALC"], testKeys: [] });
    await capability.mergeKeys(["CALC-9"]);
    release();
    await syncing;

    expect([...capability.snapshot().tests.keys()].sort()).toEqual(["CALC-1", "CALC-9"]);
    expect((await cacheFor(memento).load())?.tests.map((test) => test.key).sort()).toEqual(["CALC-1", "CALC-9"]);
  });

  it("lets a record the sync asked for after the merge win, and keeps the merge over earlier reads", async () => {
    let release!: () => void;
    const merged = new Promise<void>((resolve) => {release = resolve;});
    let keyReads = 0;
    const capability = makeCapability({
      client: fakeClient({
        // One test per page; the merge lands while page two is in flight.
        fetchProjectCatalogue: async (_project, _signal, onPage) => {
          onPage?.(1, 3);
          await merged;
          onPage?.(2, 3);
          onPage?.(3, 3);
          return outcome(["CALC-1", "CALC-2", "CALC-3"].map((key) => ({ key, summary: "catalogue" })));
        },
        fetchTestsByKeys: (keys) => {
          const summary = ++keyReads === 1 ? "merge" : "key batch";
          return Promise.resolve(outcome(keys.map((key) => ({ key, summary }))));
        },
      }),
    });
    const syncing = capability.sync({ projectKeys: ["CALC"], testKeys: ["PAY-1"] });
    await capability.mergeKeys(["CALC-1", "CALC-2", "CALC-3", "PAY-1"]);
    release();
    await syncing;

    expect([...capability.snapshot().tests.values()].map(({ key, summary }) => `${key} ${summary}`).sort())
      .toEqual(["CALC-1 merge", "CALC-2 merge", "CALC-3 catalogue", "PAY-1 key batch"]);
  });

  it("does not carry a merge from one sync into the next", async () => {
    const { capability, release } = heldSync((keys) => Promise.resolve(outcome(keys.map((key) => ({ key })))));
    const syncing = capability.sync({ projectKeys: ["CALC"], testKeys: [] });
    await capability.mergeKeys(["CALC-9"]);
    release();
    await syncing;
    await capability.sync({ projectKeys: ["CALC"], testKeys: [] });

    expect([...capability.snapshot().tests.keys()]).toEqual(["CALC-1"]);
  });

  it("reports a key absent when the sync verified that after the merge", async () => {
    let reads = 0;
    const { capability, release } = heldSync((keys) =>
      Promise.resolve(outcome(++reads === 1 ? keys.map((key) => ({ key })) : [])));
    const syncing = capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-9", "CALC-404"] });
    await capability.mergeKeys(["CALC-9"]);
    release();
    await syncing;

    expect([...capability.snapshot().tests.keys()]).toEqual(["CALC-1"]);
    expect(capability.snapshot().verifiedAbsentKeys).toEqual(["CALC-9", "CALC-404"]);
  });

  it("keeps a merged key beside another key the sync verified absent", async () => {
    let releaseSecond!: () => void;
    const second = new Promise<XrayFetchOutcome>((resolve) => {releaseSecond = () => resolve(outcome([]));});
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-1" }])),
        fetchTestsByKeys: (keys) => keys.includes("CALC-404") ? second : Promise.resolve(outcome(keys.map((key) => ({ key })))),
      }),
    });
    const syncing = capability.sync({ projectKeys: ["CALC"], testKeys: ["CALC-404"] });
    await capability.mergeKeys(["CALC-9"]);
    releaseSecond();
    await syncing;

    expect(capability.snapshot().tests.has("CALC-9")).toBe(true);
    expect(capability.snapshot().verifiedAbsentKeys).toEqual(["CALC-404"]);
  });
});

describe("XrayMetadataCapability.mergeKeys", () => {
  it("keeps a remotely found key when merging beyond the organization display limit", async () => {
    let keyFetches = 0;
    const capability = makeCapability({
      client: fakeClient({
        fetchProjectCatalogue: (project) => Promise.resolve(outcome(
          Array.from({ length: 10_000 }, (_, index) => ({ key: `${project}-${index + 1}` }))
        )),
        fetchTestsByKeys: () => Promise.resolve(outcome(++keyFetches === 1 ? [] : [{ key: "SHOP-1" }])),
      }),
    });
    await capability.sync({ projectKeys: ["CALC", "MATH"], testKeys: ["SHOP-1"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual(["SHOP-1"]);

    await capability.mergeKeys(["SHOP-1"]);
    await capability.mergeKeys(["SHOP-1"]);

    const snapshot = capability.snapshot();
    expect(snapshot.tests.size).toBe(20_001);
    expect(snapshot.tests.has("SHOP-1")).toBe(true);
    expect(snapshot.verifiedAbsentKeys).toEqual([]);
    expect(snapshot.completeProjects).toEqual(["CALC", "MATH"]);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.errors).toEqual([]);
    const boundary = validatedAdapter({
      id: "xray", label: "Xray",
      keyGrammar: { testPrefix: "TEST_", reqPrefix: "REQ_", keyShape: /^[A-Z]+-\d+$/u, canonicalizeKey: (key) => key.toUpperCase() },
      browseUrl: () => undefined,
      metadata: capability,
    }, () => Promise.resolve(), () => undefined);
    expect(boundary.metadata!.snapshot().tests.get("SHOP-1")?.key).toBe("SHOP-1");
    await capability.dispose();
  });

  it("additively folds a fetched test into the snapshot and fires onDidChange", async () => {
    const memento = fakeMemento();
    const capability = makeCapability({
      memento,
      client: fakeClient({
        fetchProjectCatalogue: () => Promise.resolve(outcome([{ key: "CALC-2", summary: "two" }])),
        fetchTestsByKeys: (keys) =>
          Promise.resolve(outcome(keys.map((key) => ({ key: key.toUpperCase(), summary: `merged ${key}` })))),
      }),
    });
    await capability.sync({ projectKeys: ["CALC"] });

    let fired = 0;
    capability.onDidChange(() => { fired += 1; });
    await capability.mergeKeys(["calc-1"]);

    const tests = capability.snapshot().tests;
    expect([...tests.keys()].sort()).toEqual(["CALC-1", "CALC-2"]);
    expect(tests.get("CALC-1")?.summary).toBe("merged CALC-1");
    expect(fired).toBe(1);
  });

  it("no-ops (no fire) when the remote returns nothing for the keys", async () => {
    const capability = makeCapability({
      client: fakeClient({ fetchTestsByKeys: () => Promise.resolve(outcome([])) }),
    });
    let fired = 0;
    capability.onDidChange(() => { fired += 1; });
    await capability.mergeKeys(["CALC-1"]);
    expect(capability.snapshot().tests.size).toBe(0);
    expect(fired).toBe(0);
  });
});

describe("metadata lifecycle boundaries", () => {
  it("ignores credential notifications after disposal and reuses the disposal promise", async () => {
    const invalidateAuth = vi.fn();
    const capability = makeCapability({ client: fakeClient({ invalidateAuth }) });
    const disposal = capability.dispose();
    expect(capability.dispose()).toBe(disposal);
    await disposal;
    capability.onCredentialsChanged();
    expect(invalidateAuth).not.toHaveBeenCalled();
  });

  it("clears cached tests when stored credentials are removed", async () => {
    let account: string | undefined = "account-a";
    const capability = makeCapability({ account: () => Promise.resolve(account),
      client: fakeClient({ fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1" }])) }) });
    await capability.mergeKeys(["CALC-1"]);
    expect(capability.snapshot().tests.has("CALC-1")).toBe(true);
    account = undefined;
    capability.onCredentialsChanged();
    await vi.waitFor(() => expect(capability.snapshot().tests.size).toBe(0));
    await capability.dispose();
  });

  it("does not commit an account lookup superseded by a second credential change", async () => {
    const account = vi.fn<() => Promise<string | undefined>>().mockResolvedValue("account-a");
    const capability = makeCapability({ account, client: fakeClient({ fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1" }])) }) });
    await capability.mergeKeys(["CALC-1"]);
    let release!: (value: string) => void;
    account.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    capability.onCredentialsChanged();
    account.mockResolvedValue(undefined);
    capability.onCredentialsChanged();
    await vi.waitFor(() => expect(capability.snapshot().tests.size).toBe(0));
    release("account-a");
    await capability.dispose();
    expect(capability.snapshot().tests.size).toBe(0);
  });

  it("retains the directory when its cancelled request rejects", async () => {
    const controller = new AbortController();
    const capability = makeCapability({ client: fakeClient({}), listProjects: () => {
      controller.abort(); return Promise.reject(new Error("cancelled"));
    } });
    await expect(capability.list(controller.signal)).resolves.toMatchObject({ projects: [] });
    await capability.dispose();
  });

  it("keeps a remote test with blank Gherkin", async () => {
    const capability = makeCapability({ client: fakeClient({ fetchTestsByKeys: () => Promise.resolve(outcome([{ key: "CALC-1", gherkin: " \n\t" }])) }) });
    await capability.sync({ testKeys: ["CALC-1"] });
    expect(capability.snapshot().tests.get("CALC-1")?.gherkin).toBe(" \n\t");
    await capability.dispose();
  });
});


describe("metadata account and request cancellation boundaries", () => {
  it("discards cached metadata when disposal wins the credential reload", async () => {
    const cache = cacheFor(fakeMemento());
    const cached: CachedMetadata = { schemaVersion: CACHE_SCHEMA_VERSION, syncedAt: 10_000,
      fetchedScopes: [], catalogueProjects: [], completeProjects: [], verifiedAbsentKeys: [],
      errors: [], pages: [], tests: [{ key: "CALC-1", summary: "cached result" }] };
    await cache.saveForAccount("account-a", cached);
    let accountName = "account-a";
    const capability = makeCapability({ client: fakeClient({}), cache, account: () => Promise.resolve(accountName) });
    await new Promise<void>((resolve) => { const sub = capability.onDidChange(() => { sub.dispose(); resolve(); }); });
    expect(capability.snapshot().tests.has("CALC-1")).toBe(true);
    let started!: () => void;
    const loading = new Promise<void>((resolve) => { started = resolve; });
    let release!: (value: CachedMetadata) => void;
    vi.spyOn(cache, "load").mockImplementation(() => {
      started();
      return new Promise((resolve) => { release = resolve; });
    });
    accountName = "account-b";
    capability.onCredentialsChanged();
    await loading;
    const disposal = capability.dispose();
    release(cached);
    await disposal;
    expect(capability.snapshot().tests.size).toBe(0);
  });


  it("does not warn about an account lookup rejected during shutdown", async () => {
    let reject!: (error: Error) => void;
    const account = () => new Promise<string>((_resolve, rejectPromise) => { reject = rejectPromise; });
    const logger = silentLogger();
    const warn = vi.spyOn(logger, "warn");
    const capability = makeCapability({ client: fakeClient({}), account, logger });
    const disposal = capability.dispose();
    reject(new Error("credentials store closed"));
    await disposal;
    expect(warn).not.toHaveBeenCalled();
  });
});


it.each([
  [200, "null"],
  [200, JSON.stringify({ data: { getTests: { total: 0 } } })],
  [403, "Forbidden"],
  [200, JSON.stringify({ data: { getTests: { total: 1, results: [null] } } })],
  [200, JSON.stringify({ data: { getTests: { total: 1, results: [{ jira: { key: "   " } }] } } })],
  [200, JSON.stringify({ data: { getTests: { total: 1, results: [{ jira: { key: "CALC-invalid" } }] } } })],
] as const)("preserves known metadata and never verifies absence after an invalid remote response %s %s", async (status, body) => {
  let failed = false;
  const client = new XrayClient({
    region: "global", logger: silentLogger(),
    credentials: async () => ({ clientId: "id", clientSecret: "secret" }),
    fetchImpl: async (url) => {
      const auth = url.endsWith("/authenticate");
      const code = auth || !failed ? 200 : status;
      const text = auth ? JSON.stringify("test.jwt.token") : failed ? body : JSON.stringify({ data: { getTests: {
        total: 1, results: [{ issueId: "1", jira: { key: "CALC-1", summary: "Known checkout" } }],
      } } });
      return new Response(text, { status: code });
    },
  });
  const capability = makeCapability({ client });
  try {
    await capability.sync({ testKeys: ["CALC-1"] });
    expect(capability.snapshot().tests.get("CALC-1")?.summary).toBe("Known checkout");
    failed = true;
    await capability.mergeKeys(["CALC-1", "CALC-2"]);
    const snapshot = capability.snapshot();
    expect(snapshot.tests.get("CALC-1")?.summary).toBe("Known checkout");
    expect(snapshot.verifiedAbsentKeys).toEqual([]);
    await capability.sync({ testKeys: ["CALC-1", "CALC-2"] });
    expect(capability.snapshot().verifiedAbsentKeys).toEqual([]);
    expect(capability.snapshot().errors).not.toEqual([]);
  } finally {
    await capability.dispose();
  }
});
