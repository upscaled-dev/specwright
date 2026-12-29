import { describe, it, expect, vi } from "vitest";
import type { Memento } from "vscode";
import { Logger } from "../../utils/logger";
import {
  ArtifactBuilder,
  type ArtifactKeyResolver,
  RunArtifactStore,
  ShardCapture,
  buildArtifactResults,
  scopeArtifactDetails,
} from "../../traceability/run-artifact-store";
import { BatchSelection, PreflightDecision, RunArtifact, RunArtifactResult } from "../../traceability/contracts";
import { ScenarioResult } from "../../utils/playwright-json-parser";
import { EXECUTION_LIMITS } from "../../core/execution-limits";
import { displayImpactRows, retainImpactAnalysis, type ImpactRunReview } from "../../impact-analysis/run-review";
import { FeatureParser } from "../../parsers/feature-parser";
import { storyCatalog } from "../../stories/story-catalog";
import { canonicalizeXrayKey, JIRA_KEY_SHAPE } from "../../xray/xray-adapter";

const logger = Logger.create();

const SEL: BatchSelection = { kind: "all-mapped" };
const FEATURE_SEL: BatchSelection = { kind: "feature", filePath: "/ws/a.feature" };

// Mirror workspaceState: JSON-serialize on write so a round-trip catches anything non-JSON-safe.
function fakeMemento(initial: Record<string, unknown> = {}): Memento {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    keys: () => [...store.keys()],
    get: (key: string, def?: unknown) => (store.has(key) ? store.get(key) : def),
    update: (key: string, value: unknown) => {
      if (value === undefined) { store.delete(key); }
      else { store.set(key, JSON.parse(JSON.stringify(value))); }
      return Promise.resolve();
    },
  } as unknown as Memento;
}

function scenario(over: Partial<ScenarioResult> = {}): ScenarioResult {
  return { scenarioName: "S", status: "passed", featurePath: "/ws/a.feature", lineNumber: 3, ...over };
}

function shard(over: Partial<ShardCapture> = {}): ShardCapture {
  return { workingDir: "/ws", command: "npx playwright test", success: true, exitCode: 0, details: [], ...over };
}

function result(over: Partial<RunArtifactResult> = {}): RunArtifactResult {
  return {
    scenario: { filePath: "/ws/a.feature", line: 3, name: "S", kind: "scenario" },
    outcome: "passed",
    durationMs: 1,
    attempts: 1,
    flaky: false,
    evidenceRefs: [],
    ...over,
  };
}

function artifact(over: Partial<RunArtifact> = {}): RunArtifact {
  return { id: "id", createdAt: 1, results: [], shards: [], selection: SEL, preflight: [], state: "complete", ...over };
}

describe("buildArtifactResults", () => {
  it("fails closed when a mapped invocation owns no result lines", () => {
    expect(scopeArtifactDetails(
      [scenario()],
      {
        scenario: { filePath: "/ws/a.feature", line: 3, name: "S", kind: "scenario" },
        resultLines: [],
      },
      "/ws"
    )).toEqual([]);
  });

  it("retains unscoped details and scopes a selected batch to its exact source rows", () => {
    const details = [scenario(), scenario({ featurePath: "/ws/b.feature", lineNumber: 7, scenarioName: "B" })];
    expect(scopeArtifactDetails(details, { scenario: result().scenario }, "/ws")).toHaveLength(2);
    expect(scopeArtifactDetails(details, [
      { scenario: result().scenario, resultLines: [3] },
      { scenario: { filePath: "/ws/b.feature", line: 7, name: "B", kind: "scenario" }, resultLines: [7] },
    ], "/ws").map((detail) => detail.featurePath)).toEqual(["/ws/a.feature", "/ws/b.feature"]);
  });

  it("emits one result per plain scenario, defaulting attempts and flaky", () => {
    const results = buildArtifactResults([scenario({ durationMs: 40 })], "/ws");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      scenario: { filePath: "/ws/a.feature", line: 3, name: "S", kind: "scenario" },
      outcome: "passed",
      durationMs: 40,
      attempts: 1,
      flaky: false,
      evidenceRefs: [],
    });
    expect(results[0]?.iterations).toBeUndefined();
  });

  it("carries through parsed attempts and flaky", () => {
    const [r] = buildArtifactResults([scenario({ attempts: 3, flaky: true })], "/ws");
    expect(r?.attempts).toBe(3);
    expect(r?.flaky).toBe(true);
  });

  it("keeps timed-out and interrupted distinct from failed", () => {
    expect(buildArtifactResults([scenario({ outcome: "timed-out", status: "failed" })], "/ws")[0]?.outcome).toBe("timed-out");
    expect(buildArtifactResults([scenario({ outcome: "interrupted", status: "failed" })], "/ws")[0]?.outcome).toBe("interrupted");
  });

  it("collapses multi-project entries of one scenario, worst outcome winning", () => {
    const results = buildArtifactResults(
      [
        scenario({ scenarioName: "A", status: "passed", durationMs: 100 }),
        scenario({ scenarioName: "A", status: "failed", durationMs: 120 }),
      ],
      "/ws"
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.outcome).toBe("failed");
    expect(results[0]?.durationMs).toBe(120);
  });

  it("groups outline example rows into one result with per-iteration data", () => {
    const owner = {
      scenario: { filePath: "/ws/a.feature", line: 4, name: "Pay by <method>", kind: "outline" as const },
      testKey: "CALC-1",
    };
    const results = buildArtifactResults(
      [
        scenario({ scenarioName: "Pay by card", outlineName: "Pay by <method>", lineNumber: 10, status: "passed", durationMs: 50 }),
        scenario({ scenarioName: "Pay by card", outlineName: "Pay by <method>", lineNumber: 10, status: "passed", durationMs: 100 }),
        scenario({ scenarioName: "Pay by card", outlineName: "Pay by <method>", lineNumber: 11, status: "failed",
          durationMs: 200, attachmentPaths: ["/ws/failure.png"],
          steps: [{ title: "Given ready", status: "passed" }, { title: "When paying", status: "failed" }] }),
      ],
      "/ws",
      () => owner
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.scenario.kind).toBe("outline");
    expect(results[0]?.scenario.name).toBe("Pay by <method>");
    expect(results[0]?.outcome).toBe("failed");
    expect(results[0]?.durationMs).toBe(300);
    expect(results[0]?.iterations).toEqual([
      { name: "Pay by card", sourceLine: 10, outcome: "passed", durationMs: 100, attempts: 1 },
      { name: "Pay by card", sourceLine: 11, outcome: "failed", durationMs: 200, attempts: 1,
        evidenceRefs: ["failure.png"], steps: [{ status: "passed" }, { status: "failed" }] },
    ]);
  });

  it("relativizes evidence paths against the workspace root with forward slashes", () => {
    const [r] = buildArtifactResults([scenario({ attachmentPaths: ["/ws/test-results/a/trace.zip"] })], "/ws");
    expect(r?.evidenceRefs).toEqual(["test-results/a/trace.zip"]);
  });

  it("drops evidence outside the workspace rather than leak an absolute path", () => {
    const [r] = buildArtifactResults([scenario({ attachmentPaths: ["C:\\other\\trace.zip"] })], "C:\\ws");
    expect(r?.evidenceRefs).toEqual([]);
  });

  it("drops evidence when the workspace root is unknown", () => {
    const [r] = buildArtifactResults([scenario({ attachmentPaths: ["/anywhere/trace.zip"] })], undefined);
    expect(r?.evidenceRefs).toEqual([]);
  });
});

describe("ArtifactBuilder", () => {
  it("seals complete when every invocation produced results", () => {
    const builder = new ArtifactBuilder(SEL);
    builder.addShard(shard({ details: [scenario()] }));
    expect(builder.seal("complete").state).toBe("complete");
  });

  it("seals partial when an invocation failed without producing results", () => {
    const builder = new ArtifactBuilder(SEL);
    builder.addShard(shard({ success: false, exitCode: 1, details: [] }));
    expect(builder.seal("complete").state).toBe("partial");
  });

  it("stays complete when tests failed but the invocation produced results", () => {
    const builder = new ArtifactBuilder(SEL);
    builder.addShard(shard({ success: false, exitCode: 1, details: [scenario({ status: "failed" })] }));
    expect(builder.seal("complete").state).toBe("complete");
  });

  it("seals cancelled regardless of shard success", () => {
    const builder = new ArtifactBuilder(SEL);
    builder.addShard(shard({ success: false, exitCode: 1, details: [] }));
    expect(builder.seal("cancelled").state).toBe("cancelled");
  });

  it("accepts explicit gateway lifecycle states", () => {
    expect(new ArtifactBuilder(SEL).seal("complete").state).toBe("complete");
    expect(new ArtifactBuilder(SEL).seal("partial").state).toBe("partial");
    expect(new ArtifactBuilder(SEL).seal("cancelled").state).toBe("cancelled");
  });

  it("forward-slashes the shard working dir and records its exit state", () => {
    const builder = new ArtifactBuilder(SEL);
    builder.addShard(shard({ workingDir: "C:\\repo\\pkg", command: "cmd", success: false, exitCode: 2 }));
    expect(builder.seal("complete").shards[0]).toEqual({ workingDir: "C:/repo/pkg", command: "cmd", exitCode: 2, success: false });
  });

  it("aggregates shards and results across invocations under one selection", () => {
    const builder = new ArtifactBuilder(FEATURE_SEL);
    builder.addShard(shard({ command: "cmd1", details: [scenario({ scenarioName: "A", lineNumber: 3 })] }));
    builder.addShard(shard({ command: "cmd2", details: [scenario({ scenarioName: "B", lineNumber: 5 })] }));
    const art = builder.seal("complete");
    expect(art.shards.map((s) => s.command)).toEqual(["cmd1", "cmd2"]);
    expect(art.results.map((r) => r.scenario.name)).toEqual(["A", "B"]);
    expect(art.selection).toEqual(FEATURE_SEL);
    expect(typeof art.id).toBe("string");
    expect(typeof art.createdAt).toBe("number");
  });

  it("seals Test Set identity with only the exact mapped scenario refs", () => {
    const selection: BatchSelection = {
      kind: "test-set",
      testSetKey: "SHOP-301",
      scenarios: [{ filePath: "/ws/a.feature", line: 3, name: "S", kind: "scenario" }],
    };
    const artifact = new ArtifactBuilder(selection).seal("complete");

    expect(artifact.selection).toEqual(selection);
    expect(artifact.selection).not.toHaveProperty("memberKeys");
  });
});

describe("RunArtifactStore", () => {
  const paymentCase = { filePath: "/ws/a.feature", line: 8, name: "Check <card>", kind: "outline" as const, outlineName: "Check <card>" };
  const impactSource = { repositoryId: "a".repeat(64), revision: "b".repeat(40), graphFingerprint: "c".repeat(64) };
  const paymentBinding = { repositoryId: impactSource.repositoryId, revision: impactSource.revision, sourceState: "committed" as const };

  function approvedPayment(reason = "Mapped to SHOP-142 AC-1"): ImpactRunReview {
    return { root: "/ws", branch: "payments", source: impactSource, revision: { base: "d".repeat(40), head: impactSource.revision },
      selection: { mode: "criterion", target: "@AC_SHOP-142_1" }, rows: [{ file: "a.feature", line: 8, label: "Check Visa", reason }] };
  }

  function sealPayment(store: RunArtifactStore, approval: ImpactRunReview,
    observations: readonly { name: string; status: "passed" | "failed" }[] = [{ name: "Check Visa", status: "passed" }]) {
    const handle = store.beginBatch({ kind: "scenario", scenario: paymentCase });
    store.contributeShard(handle, shard({ invocation: paymentCase, details: observations.map(({ name, status }) => scenario({
      scenarioName: name, status, lineNumber: 8, outlineName: paymentCase.outlineName,
    })) }));
    return store.sealBatch(handle, "complete", () => ({ sourceBinding: paymentBinding, sourceVersion: "committed-feature-version" }), false, approval);
  }

  it.each([false, true])("uses the worst retained iteration at one approved row with reversed report order %s", reverse => {
    const state = fakeMemento();
    const store = new RunArtifactStore(state, logger);
    const approval = approvedPayment();
    const direct = { ...approval.rows[0]!, kind: "direct" as const };
    const analysis = retainImpactAnalysis(approval, [direct], []);
    expect(analysis).toBeDefined();
    const observations = [{ name: "Visa in project A", status: "failed" }, { name: "Visa in project B", status: "passed" }] as const;
    const sealed = sealPayment(store, { ...approval, analysis: analysis! }, reverse ? [...observations].reverse() : observations);
    const restored = new RunArtifactStore(state, logger).list().find(run => run.id === sealed?.id)!;
    expect(restored.results[0]?.outcome).toBe("failed");
    expect(restored.results[0]?.iterations).toHaveLength(2);
    expect(restored.results[0]?.iterations?.every(row => row.sourceLine === 8)).toBe(true);
    expect(displayImpactRows(restored, restored.impact!)).toMatchObject([{ line: 8, selected: true, outcome: "failed" }]);
  });

  it("retains the approved artifact and honest omissions within the budget reserved for opaque history", () => {
    const key = "specwright.runArtifacts";
    const future = { version: 2, id: "future-version", record: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace - 130_000) };
    const state = fakeMemento({ [key]: [future, artifact({ id: "before-future" })] });
    const store = new RunArtifactStore(state, logger);
    const approval = approvedPayment();
    const candidates = Array.from({ length: 999 }, (_, index) => ({ file: "a.feature", line: index + 9,
      label: `Candidate ${index}`, reason: "Change path " + "x".repeat(160), kind: "inferred" as const }));
    const analysis = retainImpactAnalysis(approval, [{ ...approval.rows[0]!, kind: "direct" }, ...candidates], ["Unmapped payment source"]);
    expect(Buffer.byteLength(JSON.stringify(analysis))).toBeGreaterThan(130_000);
    const sealed = sealPayment(store, { ...approval, analysis: analysis! });
    expect(sealed?.impact?.analysis).toMatchObject({ approvedKinds: ["direct"], rows: [], unresolved: [], omittedRows: 999, omittedWarnings: 1 });
    const persisted = state.get<unknown[]>(key)!;
    expect(persisted.map(run => (run as { id: string }).id)).toEqual([sealed?.id, future.id, "before-future"]);
    expect(persisted[1]).toEqual(future);
    expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(EXECUTION_LIMITS.artifactBytesPerWorkspace);
    const restored = new RunArtifactStore(state, logger).list().find(run => run.id === sealed?.id)!;
    expect(restored.impact).toEqual(sealed?.impact);
    expect(restored.impact?.rows).toEqual(approval.rows);
    expect(displayImpactRows(restored, restored.impact!)).toMatchObject([{ label: "Check Visa", kind: "direct", selected: true, outcome: "passed" }]);
  });

  it("keeps the primary run when even its approval exceeds the remaining history budget", () => {
    const key = "specwright.runArtifacts";
    const future = { version: 2, id: "future-version", record: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace - 3000) };
    const state = fakeMemento({ [key]: [future] });
    const store = new RunArtifactStore(state, logger);
    const sealed = sealPayment(store, approvedPayment("x".repeat(4096)));
    expect(sealed?.impact).toBeUndefined();
    expect(sealed?.results[0]?.iterations?.[0]).toMatchObject({ name: "Check Visa", sourceLine: 8, outcome: "passed" });
    expect(state.get<unknown[]>(key)?.[1]).toEqual(future);
    expect(new RunArtifactStore(state, logger).latest()?.id).toBe(sealed?.id);
  });

  it("keeps artifacts newest first", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    store.append(artifact({ id: "a" }));
    store.append(artifact({ id: "b" }));
    expect(store.latest()?.id).toBe("b");
    expect(store.list().map((a) => a.id)).toEqual(["b", "a"]);
  });

  it("evicts past the last 10, dropping the oldest silently", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    for (let i = 0; i < 13; i += 1) { store.append(artifact({ id: `run-${i}` })); }
    expect(store.list()).toHaveLength(10);
    expect(store.list()[0]?.id).toBe("run-12");
    expect(store.list()[9]?.id).toBe("run-3");
  });

  it("prunes oldest artifacts until persisted workspace data fits the byte budget", () => {
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    const command = "x".repeat(Math.floor(EXECUTION_LIMITS.artifactBytesPerWorkspace * 0.55));
    const largeArtifact = (id: string): RunArtifact => artifact({
      id,
      shards: [{ workingDir: "/ws", command, exitCode: 0, success: true }],
    });

    store.append(largeArtifact("old"));
    store.append(largeArtifact("new"));

    expect(store.list().map((item) => item.id)).toEqual(["new"]);
    const persisted = memento.get<RunArtifact[]>("specwright.runArtifacts") ?? [];
    expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(
      EXECUTION_LIMITS.artifactBytesPerWorkspace
    );
  });

  it("drops an artifact that cannot fit in the workspace byte budget by itself", () => {
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    store.append(artifact({
      id: "too-large",
      shards: [{
        workingDir: "/ws",
        command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace),
        exitCode: 0,
        success: true,
      }],
    }));

    expect(store.list()).toEqual([]);
    expect(memento.get("specwright.runArtifacts", [])).toEqual([]);
  });

  it("keeps exact-fit history immutable and records an oversized drop without cloning it", () => {
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    const saved = artifact({ id: "saved", shards: [shard({ command: "" })] });
    const overhead = Buffer.byteLength(JSON.stringify([{ ...saved, version: 1 }]));
    const full = { ...saved, shards: [shard({ command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace - overhead) })] };
    store.append(full);
    const latest = store.latest();
    expect(latest?.id).toBe("saved");
    const clone = vi.spyOn(globalThis, "structuredClone");
    const update = vi.spyOn(memento, "update");
    try {
      store.append({ ...full, id: "too-large" });
      expect(clone).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledOnce();
      expect(store.latest()).toBe(latest);
      expect(store.list()[0]).toBe(latest);
      expect(store.coverageGapAfter()).toBe("saved");
      const reloaded = new RunArtifactStore(memento, logger);
      expect(reloaded.coverageGapAfter()).toBe("saved");
      expect(reloaded.latest()).toEqual(latest);
      expect(Buffer.byteLength(JSON.stringify(memento.get("specwright.runArtifacts")))).toBe(EXECUTION_LIMITS.artifactBytesPerWorkspace);
    } finally {
      clone.mockRestore();
      update.mockRestore();
    }
  });

  it.each(["clear", "prune"])("retires the gap boundary on %s", action => {
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    store.append(artifact({ id: "older" }));
    store.append(artifact({ id: "oversized", shards: [shard({ command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace) })] }));
    expect(store.coverageGapAfter()).toBe("older");
    const update = vi.spyOn(memento, "update");
    try {
      store.append(artifact({ id: "fresh" }));
      expect(update).toHaveBeenCalledOnce();
      expect(store.coverageGapAfter()).toBe("older");
      if (action === "clear") {store.clear();}
      else {
        for (let i = 1; i < 10; i++) {store.append(artifact({ id: `fresh-${i}` }));}
      }
      expect(store.coverageGapAfter()).toBeUndefined();
      expect(new RunArtifactStore(memento, logger).coverageGapAfter()).toBeUndefined();
    } finally {
      update.mockRestore();
    }
  });

  it.each(["corrupt", "missing"])("keeps older history hidden after reloading a %s gap anchor", kind => {
    const saved = fakeMemento();
    const newer = artifact({ id: "later" });
    const anchor = { ...artifact({ id: "anchor" }), results: [null] };
    const older = artifact({ id: "earlier" });
    const key = "specwright.runArtifacts";
    void saved.update(key, kind === "corrupt" ? [newer, anchor, older] : [newer, older]);
    void saved.update(`${key}.coverageGapAfter`, "anchor");
    const store = new RunArtifactStore(saved, logger);
    expect(store.list().map(run => run.id)).toEqual(["later", "earlier"]);
    expect(store.coverageGapAfter()).toBe(kind === "corrupt" ? "earlier" : "later");
    expect(new RunArtifactStore(saved, logger).coverageGapAfter()).toBe(store.coverageGapAfter());
  });

  it("retries a rejected gap write when another oversized run is dropped at the same boundary", async () => {
    const saved = fakeMemento();
    const store = new RunArtifactStore(saved, logger);
    store.append(artifact({ id: "retained" }));
    const oversized = artifact({ id: "too-large", shards: [shard({ command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace) })] });
    const update = vi.spyOn(saved, "update")
      .mockRejectedValueOnce(new Error("first write failed")).mockRejectedValueOnce(new Error("retry failed"));
    const warn = vi.spyOn(logger, "warn");
    try {
      store.append(oversized);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("Failed to persist run artifacts", { error: "Error: retry failed" }));
      expect(store.coverageGapAfter()).toBe("retained");
      expect(saved.get("specwright.runArtifacts.coverageGapAfter")).toBeUndefined();
      store.append(oversized);
      expect(update).toHaveBeenCalledTimes(3);
      expect(new RunArtifactStore(saved, logger).coverageGapAfter()).toBe("retained");
    } finally {
      update.mockRestore();
      warn.mockRestore();
    }
  });

  it.each([
    { action: "retain a newer run", gap: "retained", retries: 1 },
    { action: "clear history", gap: undefined, retries: 0 },
    { action: "replace the gap", gap: "fresh", retries: 0 },
  ])("guards a delayed marker retry when asked to $action", async ({ action, gap, retries }) => {
    const saved = fakeMemento();
    const store = new RunArtifactStore(saved, logger);
    store.append(artifact({ id: "retained" }));
    const oversized = artifact({ id: "too-large", shards: [shard({ command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace) })] });
    let rejectMarker!: (reason: Error) => void;
    const update = vi.spyOn(saved, "update").mockImplementationOnce(() => new Promise<void>((_, reject) => {rejectMarker = reject;}));
    const warn = vi.spyOn(logger, "warn");
    try {
      store.append(oversized);
      if (action === "clear history") {store.clear();}
      else {store.append(artifact({ id: "fresh" }));}
      if (action === "replace the gap") {store.append(oversized);}
      const writes = update.mock.calls.length;
      rejectMarker(new Error("delayed rejection"));
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("Failed to persist run artifacts", { error: "Error: delayed rejection" }));
      expect(update).toHaveBeenCalledTimes(writes + retries);
      expect(new RunArtifactStore(saved, logger).coverageGapAfter()).toBe(gap);
    } finally {
      update.mockRestore();
      warn.mockRestore();
    }
  });

  it("does not return an older artifact when an oversized sealed batch is dropped", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    store.append(artifact({ id: "older" }));
    const batch = store.beginBatch(SEL);
    store.contributeShard(batch, shard({
      command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace),
      details: [scenario()],
    }));

    expect(store.sealBatch(batch, "complete")).toBeUndefined();
    expect(store.latest()?.id).toBe("older");
  });

  it("rewrites oversized hydrated workspace state within the byte budget", () => {
    const command = "x".repeat(Math.floor(EXECUTION_LIMITS.artifactBytesPerWorkspace * 0.55));
    const memento = fakeMemento({
      "specwright.runArtifacts": [
        artifact({ id: "new", shards: [{ workingDir: "/ws", command, exitCode: 0, success: true }] }),
        artifact({ id: "old", shards: [{ workingDir: "/ws", command, exitCode: 0, success: true }] }),
      ],
    });

    const store = new RunArtifactStore(memento, logger);

    expect(store.list().map((item) => item.id)).toEqual(["new"]);
    const persisted = memento.get<RunArtifact[]>("specwright.runArtifacts") ?? [];
    expect(persisted.map((item) => item.id)).toEqual(["new"]);
    expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(
      EXECUTION_LIMITS.artifactBytesPerWorkspace
    );
  });

  it("opens, contributes to, and seals a batch into one stored artifact", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch, shard({ details: [scenario()] }));
    const sealed = store.sealBatch(batch, "complete");
    expect(sealed?.state).toBe("complete");
    expect(sealed?.selection).toEqual(FEATURE_SEL);
    expect(store.latest()).toEqual(sealed);
  });

  it("seals partial when an invocation-scoped run captures no owned result", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const batch = store.beginBatch({
      kind: "scenario",
      scenario: { filePath: "/ws/a.feature", line: 3, name: "S", kind: "scenario" },
    });
    store.contributeShard(batch, shard({
      invocation: { filePath: "/ws/a.feature", line: 3, name: "S", kind: "scenario" },
    }));

    expect(store.sealBatch(batch, "complete")?.state).toBe("partial");
  });

  it("rejects a shard or seal carrying a foreign or stale batch handle", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch + 1, shard({ details: [scenario({ scenarioName: "foreign" })] }));
    expect(store.sealBatch(batch + 1, "complete")).toBeUndefined();
    const sealed = store.sealBatch(batch, "complete");
    expect(sealed?.results).toEqual([]);
    expect(store.list()).toHaveLength(1);
  });

  it("ignores a contributed shard when no batch is open", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    store.contributeShard(1, shard({ details: [scenario()] }));
    expect(store.sealBatch(1, "complete")).toBeUndefined();
    expect(store.latest()).toBeUndefined();
  });

  it("survives a reload via workspaceState", () => {
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch, shard({ command: "npx playwright test a.feature",
      fileVersions: new Map([["/ws/a.feature", "captured"]]),
      details: [scenario({ scenarioName: "Logs in", durationMs: 42 })] }));
    const sealed = store.sealBatch(batch, "complete");

    const reloaded = new RunArtifactStore(memento, logger);
    expect(reloaded.list()).toEqual(store.list());
    expect(reloaded.latest()).toEqual(sealed);
  });

  it("keeps unfamiliar runs in order and reloads the known run sealed by capture", () => {
    const key = "specwright.runArtifacts";
    const gapKey = `${key}.coverageGapAfter`;
    const future = { version: 99, id: "newer", kind: "future-run", payload: { rows: 42 } };
    const recognizable = { ...artifact({ id: "newer-valid" }), version: 99, payload: { history: ["original"] } };
    const older = artifact({ id: "older" });
    const memento = fakeMemento({ [key]: [future, recognizable, older], [gapKey]: future.id });
    const store = new RunArtifactStore(memento, logger);
    expect(store.list()).toEqual([older]);
    expect(memento.get(key)).toEqual([future, recognizable, older]);
    expect(store.coverageGapAfter()).toBe(older.id);

    const handle = store.beginBatch(FEATURE_SEL);
    store.contributeShard(handle, shard({ details: [scenario({ scenarioName: "Approve payment" })] }));
    const sealed = store.sealBatch(handle, "complete")!;
    expect(memento.get(key)).toEqual([{ ...sealed, version: 1 }, future, recognizable, older]);

    const reloaded = new RunArtifactStore(memento, logger);
    expect(reloaded.list().map((run) => run.id)).toEqual([sealed.id, older.id]);
    expect(reloaded.latest()?.results[0]?.scenario.name).toBe("Approve payment");
    expect(reloaded.coverageGapAfter()).toBe(older.id);
    expect(memento.get(gapKey)).toBe(future.id);
    expect(reloaded.clear()).toBe(2);
    expect(memento.get(key)).toEqual([future, recognizable]);
    expect(memento.get(gapKey)).toBe(future.id);
  });

  it("preserves the gap for older unfamiliar runs when the readable anchor expires", () => {
    const key = "specwright.runArtifacts";
    const gapKey = `${key}.coverageGapAfter`;
    const newer = { version: 99, id: "newer", rows: [] };
    const anchor = artifact({ id: "anchor" });
    const older = { version: 99, id: "older", rows: [] };
    const memento = fakeMemento({ [key]: [newer, anchor, older], [gapKey]: anchor.id });
    const store = new RunArtifactStore(memento, logger);
    for (let index = 0; index < 10; index++) {store.append(artifact({ id: `current-${index}` }));}
    expect(store.coverageGapAfter()).toBeUndefined();
    expect(memento.get<RunArtifact[]>(key)?.slice(-2)).toEqual([newer, older]);
    expect(memento.get(gapKey)).toBe(older.id);
    expect(new RunArtifactStore(memento, logger).coverageGapAfter()).toBeUndefined();
  });

  it.each([
    { marker: "newest", boundary: "newest" },
    { marker: "oldest", boundary: "after-unreadable" },
  ])("uses the first coverage boundary without rewriting the explicit $marker marker", ({ marker, boundary }) => {
    const key = "specwright.runArtifacts";
    const gapKey = `${key}.coverageGapAfter`;
    const memento = fakeMemento({
      [key]: [
        artifact({ id: "newest" }), { version: 2, payload: { result: "unknown" } },
        artifact({ id: "after-unreadable" }), artifact({ id: "oldest" }),
      ],
      [gapKey]: marker,
    });
    const store = new RunArtifactStore(memento, logger);
    expect(store.coverageGapAfter()).toBe(boundary);
    store.append(artifact({ id: "fresh" }));
    expect(store.coverageGapAfter()).toBe(boundary);
    expect(new RunArtifactStore(memento, logger).coverageGapAfter()).toBe(boundary);
    expect(memento.get(gapKey)).toBe(marker);
  });

  it.each([
    { kind: "unknown container", unfamiliar: { version: 99, artifacts: [{ id: "hidden", rows: 3 }] } },
    { kind: "oversized record", unfamiliar: [{ version: 99, id: "full", payload: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace) }] },
  ])("keeps a run available in the session with an $kind", ({ unfamiliar }) => {
    const key = "specwright.runArtifacts";
    const gapKey = `${key}.coverageGapAfter`;
    const memento = fakeMemento({ [key]: unfamiliar, [gapKey]: "hidden" });
    const update = vi.spyOn(memento, "update");
    const store = new RunArtifactStore(memento, logger);
    store.append(artifact({ id: "current" }));
    expect(store.latest()?.id).toBe("current");
    expect(store.clear()).toBe(1);
    expect(update).not.toHaveBeenCalled();
    expect(memento.get(key)).toBe(unfamiliar);
    expect(memento.get(gapKey)).toBe("hidden");
  });

  it.each(["array", "serialized", "oversized"] as const)("withholds legacy passes behind a saved %s record", (kind) => {
    const key = "specwright.runArtifacts";
    const content = "Feature: Checkout\n  @REQ_SHOP-142\n  Scenario: S\n    Given a valid card";
    const parsed = FeatureParser.create(logger).parseFeatureContent(content)!.scenarios[0]!;
    const filePath = "/ws/a.feature";
    const version = "1/2/3/4/5";
    const grammar = { testPrefix: "TEST_", reqPrefix: "REQ_", keyShape: JIRA_KEY_SHAPE, canonicalizeKey: canonicalizeXrayKey };
    const targets = [{ scenario: { ...parsed, filePath }, source: `${filePath}:${parsed.lineNumber}`, version }];
    const passed = result({ sourceVersion: version });
    const prior = artifact({ id: "last-pass", startedAt: 1, results: [passed] });
    const failed = { ...prior, id: "unknown", results: [{ ...passed, outcome: "failed" }] };
    const unknown = kind === "array" ? [2, failed] : kind === "serialized" ? JSON.stringify({ ...failed, version: 2 })
      : { version: 2, id: "unknown", opaque: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace) };
    const records = kind === "oversized" ? [prior, unknown] : [unknown, prior];
    const saved = fakeMemento({ [key]: records });
    const update = vi.spyOn(saved, "update");
    const view = (store: RunArtifactStore) =>
      storyCatalog(targets, grammar, undefined, new Map(), store.list(), [], store.coverageGapAfter());
    const showStatus = (store: RunArtifactStore) => view(store).stories.get("SHOP-142")?.rows[0]?.status;
    expect(showStatus(new RunArtifactStore(fakeMemento({ [key]: [null, 42, "  ", prior] }), logger))).toBe("Passed");

    const store = new RunArtifactStore(saved, logger);
    expect(store.list()).toEqual([prior]);
    expect(showStatus(store)).toBe("No result");
    expect(view(store).evidenceGap).toBe(true);
    expect(update).not.toHaveBeenCalled();
    store.append(artifact({ id: "fresh-failure", startedAt: 2, results: [{ ...passed, outcome: "failed" }] }));
    expect(showStatus(store)).toBe("Failed");

    const reloaded = new RunArtifactStore(saved, logger);
    expect(reloaded.list().at(-1)).toEqual(prior);
    expect(showStatus(reloaded)).toBe(kind === "oversized" ? "No result" : "Failed");
    if (kind === "oversized") {
      expect(update).not.toHaveBeenCalled();
      expect(saved.get(key)).toBe(records);
    } else {
      expect(saved.get(key)).toContainEqual(unknown);
    }
  });

  it("matches a saved UUID gap anchor without rewriting its spelling", () => {
    const key = "specwright.runArtifacts";
    const anchor = artifact({ id: "abcd1234-1234-4020-8020-abcdef123456" });
    const saved = fakeMemento({
      [key]: [artifact({ id: "fresh" }), anchor],
      [`${key}.coverageGapAfter`]: anchor.id.toUpperCase(),
    });
    const update = vi.spyOn(saved, "update");
    const store = new RunArtifactStore(saved, logger);
    expect(store.coverageGapAfter()).toBe(anchor.id);
    expect(update).not.toHaveBeenCalled();
  });

  it("freezes stored artifacts and clones on append so later input mutation can't leak in", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const input = artifact({ id: "a", results: [result({ testKey: "T-1" })] });
    store.append(input);
    (input.results as RunArtifactResult[]).push(result({ testKey: "T-2" }));
    expect(store.latest()?.results).toHaveLength(1);
    expect(Object.isFrozen(store.latest())).toBe(true);
    expect(() => (store.latest()?.results as RunArtifactResult[]).push(result())).toThrow();
  });

  it("keeps usable runs when nested persisted data is malformed", () => {
    const scenario = result().scenario;
    const row = { name: "example", outcome: "failed", attempts: 1, durationMs: 3,
      steps: [{ status: "passed" }, { status: "failed", durationMs: 2 }], evidenceRefs: ["shot.png"] };
    const valid = { ...result(), iterations: [row], evidenceVersions: { "shot.png": "1" } };
    const selections = [
      { kind: "suite" }, { kind: "scenario", scenario }, FEATURE_SEL,
      { kind: "folder", folderPath: "/ws" }, { kind: "tag-expression", expression: "@smoke" },
      { kind: "test-plan-derived", planKey: "P-1" }, { kind: "multi-select", scenarios: [scenario] },
      { kind: "test-set", scenarios: [scenario], testSetKey: "P-2" },
      { kind: "repository-folder", scenarios: [scenario], projectKey: "P", folderPath: "/" },
    ];
    const good = selections.map((selection) => ({ ...artifact(), id: selection.kind, selection,
      results: [valid], shards: [shard()], preflight: [{ scenario, state: "invalid-key", outcome: "local-only" }] }));
    const invalid = [
      { selection: { kind: "unknown" } }, { selection: { kind: "multi-select", scenarios: [null] } },
      { results: [null] }, { results: [{ ...valid, iterations: [null] }] },
      { results: [{ ...valid, iterations: [{ ...row, evidenceRefs: [12] }] }] },
      { results: [{ ...valid, steps: [{ status: "invalid" }] }] },
      { results: [{ ...valid, steps: [{ status: "passed", durationMs: "oops" }] }] },
      { results: [{ ...valid, evidenceVersions: [false] }] }, { results: [{ ...valid, scenario: {} }] },
      { shards: [null] }, { preflight: [{ scenario, state: "invalid-key", outcome: "pending" }] },
    ].map((bad) => ({ ...artifact(), ...bad }));
    const store = new RunArtifactStore(fakeMemento({ "specwright.runArtifacts": [...invalid, ...good] }), logger);
    expect(store.list().map((item) => item.id)).toEqual(good.map((item) => item.id));
  });

  it("drops structurally invalid artifacts on hydration without throwing", () => {
    const stored = [
      artifact({ id: "good" }),
      { id: 7, results: [] },
      { id: "no-state", createdAt: 1, selection: SEL, results: [], shards: [], preflight: [] },
      artifact({ id: "also-good", results: [result({ testKey: "T-9", outcome: "failed" })] }),
    ];
    const store = new RunArtifactStore(fakeMemento({ "specwright.runArtifacts": stored }), logger);
    expect(store.list().map((a) => a.id)).toEqual(["good", "also-good"]);
    expect(store.list()[1]?.results).toEqual([expect.objectContaining({ testKey: "T-9", outcome: "failed" })]);
  });

  it("hydrates old and new selection shapes without rewriting their meaning", () => {
    const stored = [
      artifact({ id: "old", selection: { kind: "all-mapped" } }),
      artifact({ id: "project", selection: { kind: "all-mapped", project: "CALC" } }),
      artifact({ id: "suite", selection: { kind: "suite" } }),
      artifact({
        id: "tagged-feature",
        selection: { kind: "feature", filePath: "/ws/a.feature", tagExpression: "@smoke" },
      }),
    ];
    const store = new RunArtifactStore(fakeMemento({ "specwright.runArtifacts": stored }), logger);

    expect(store.list().map((item) => item.selection)).toEqual(stored.map((item) => item.selection));
  });

  it("loads at most the cap from workspaceState", () => {
    const many = Array.from({ length: 15 }, (_, i) => artifact({ id: `run-${i}` }));
    const store = new RunArtifactStore(fakeMemento({ "specwright.runArtifacts": many }), logger);
    expect(store.list()).toHaveLength(10);
    expect(store.latest()?.id).toBe("run-0");
  });

  it("clear empties the buffer, persists the empty list, and reports how many went", () => {
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    store.append(artifact({ id: "a" }));
    store.append(artifact({ id: "b" }));

    expect(store.clear()).toBe(2);
    expect(store.list()).toEqual([]);
    expect(store.latest()).toBeUndefined();
    expect(memento.get("specwright.runArtifacts")).toEqual([]);
    expect(new RunArtifactStore(memento, logger).list()).toEqual([]);
  });

  it("clear on an empty store reports nothing removed", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    expect(store.clear()).toBe(0);
    expect(store.list()).toEqual([]);
  });

  it("clear leaves an open batch alone, so it seals and appends afterwards", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const batch = store.beginBatch(FEATURE_SEL);
    store.clear();
    store.contributeShard(batch, shard({ details: [scenario()] }));

    expect(store.sealBatch(batch, "complete")?.results).toHaveLength(1);
    expect(store.list()).toHaveLength(1);
  });

  // What an open Publish dialog listens to so a run recorded while it sits there reaches its dropdown.
  it("announces every change to the buffer, with the new list already readable", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const seen: number[] = [];
    store.onDidChange(() => seen.push(store.list().length));

    store.append(artifact({ id: "a" }));
    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch, shard({ details: [scenario()] }));
    store.sealBatch(batch, "complete");
    store.clear();

    expect(seen).toEqual([1, 2, 0]);
  });

  it("still announces a batch whose artifact was too large to retain", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    let fired = 0;
    store.onDidChange(() => (fired += 1));

    store.append(artifact({
      id: "oversized",
      results: [result({ evidenceRefs: ["x".repeat(9 * 1024 * 1024)] })],
    }));

    expect(store.list()).toHaveLength(0);
    expect(fired).toBe(1);
  });

  it("says nothing while a batch is merely open, since the buffer has not changed", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    let fired = 0;
    store.onDidChange(() => (fired += 1));

    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch, shard({ details: [scenario()] }));

    expect(fired).toBe(0);
  });
});

describe("testKey threading and preflight decisions", () => {
  it("buildArtifactResults resolves a mapped scenario's key and leaves an unmapped one bare", () => {
    const resolve: ArtifactKeyResolver = (scenario) => scenario.name === "Mapped" ? { scenario, testKey: "CALC-1" } : undefined;
    const [mapped] = buildArtifactResults([scenario({ scenarioName: "Mapped", lineNumber: 3 })], "/ws", resolve);
    const [unmapped] = buildArtifactResults([scenario({ scenarioName: "Other", lineNumber: 9 })], "/ws", resolve);
    expect(mapped?.testKey).toBe("CALC-1");
    expect(unmapped?.testKey).toBeUndefined();
  });

  it("keeps the resolved test key and outcome on the latest captured artifact", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const factory = vi.fn((): ArtifactKeyResolver =>
      (scenario) => scenario.name === "Logs in" ? { scenario, testKey: "CALC-7" } : undefined
    );
    store.setKeyResolver(factory);
    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch, shard({ details: [scenario({ scenarioName: "Logs in", status: "failed" })] }));
    const sealed = store.sealBatch(batch, "complete");
    expect(factory).toHaveBeenCalledWith();
    expect(sealed?.results[0]?.testKey).toBe("CALC-7");
    expect(store.latest()?.results).toEqual([expect.objectContaining({ testKey: "CALC-7", outcome: "failed" })]);
  });

  it("normalizes a relative report path before resolving its mapped key", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    store.setKeyResolver(() => (scenario) =>
      scenario.filePath === "/ws/a.feature" ? { scenario, testKey: "CALC-8" } : undefined
    );
    const batch = store.beginBatch(SEL);

    store.contributeShard(batch, shard({
      workingDir: "/ws",
      details: [scenario({ featurePath: "a.feature" })],
    }));

    expect(store.sealBatch(batch, "complete")?.results[0]).toMatchObject({
      testKey: "CALC-8",
      scenario: { filePath: "/ws/a.feature" },
    });
  });

  it("freezes the resolver at beginBatch so a sync mid-batch can't split one artifact's keys", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    let currentKey = "K1";
    // The factory snapshots currentKey's value when called (at beginBatch), mirroring how the
    // subsystem snapshots the links array; later mutation of currentKey must not leak in.
    store.setKeyResolver(() => {
      const frozen = currentKey;
      return (scenario) => scenario.name === "S" ? { scenario, testKey: frozen } : undefined;
    });
    const batch = store.beginBatch(FEATURE_SEL);
    store.contributeShard(batch, shard({ details: [scenario({ scenarioName: "S", lineNumber: 3 })] }));
    currentKey = "K2"; // a sync landed between shards
    store.contributeShard(batch, shard({ details: [scenario({ scenarioName: "S", lineNumber: 8 })] }));
    const sealed = store.sealBatch(batch, "complete");
    expect(sealed?.results.map((r) => r.testKey)).toEqual(["K1", "K1"]);
  });

  it("resolves each outline shard against the invocation that produced it", () => {
    const outline = { filePath: "/ws/a.feature", line: 3, name: "Divide", kind: "outline" as const };
    const block = {
      filePath: "/ws/a.feature",
      line: 8,
      name: "Divide · edge cases",
      kind: "examplesBlock" as const,
      outlineName: "Divide",
      examplesBlockName: "edge cases",
    };
    const store = new RunArtifactStore(fakeMemento(), logger);
    store.setKeyResolver(() => (_scenario, invocation) => invocation
      ? { scenario: invocation, testKey: invocation.kind === "examplesBlock" ? "CALC-2" : "CALC-1" }
      : undefined);
    const batch = store.beginBatch({ kind: "multi-select", scenarios: [outline, block] });
    store.contributeShard(batch, shard({
      details: [scenario({ scenarioName: "common", outlineName: "Divide", lineNumber: 9 })],
      invocation: outline,
    }));
    store.contributeShard(batch, shard({
      details: [
        scenario({ scenarioName: "zero", outlineName: "Divide", lineNumber: 14 }),
        scenario({ scenarioName: "negative", outlineName: "Divide", lineNumber: 15 }),
      ],
      invocation: block,
    }));

    expect(store.sealBatch(batch, "complete")?.results).toMatchObject([
      { testKey: "CALC-1", scenario: outline, iterations: [{ name: "common" }] },
      {
        testKey: "CALC-2",
        scenario: block,
        iterations: [{ name: "zero" }, { name: "negative" }],
      },
    ]);
  });

  it("seals the preflight decisions the batch opened with onto the artifact", () => {
    const store = new RunArtifactStore(fakeMemento(), logger);
    const decisions: PreflightDecision[] = [
      { scenario: { filePath: "/ws/a.feature", line: 7, name: "Untagged", kind: "scenario" }, state: "unmapped", outcome: "exclude" },
    ];
    const batch = store.beginBatch(SEL, decisions);
    store.contributeShard(batch, shard({ details: [scenario()] }));
    const sealed = store.sealBatch(batch, "complete");
    expect(sealed?.preflight).toEqual(decisions);
  });
});

describe("artifact identity fallbacks", () => {
  it("scopes relative targets against a working directory and leaves them relative without one", () => {
    const details = [scenario({ featurePath: "a.feature" }), scenario({ featurePath: "b.feature" })];
    const target = { scenario: { filePath: "a.feature", line: 3, name: "S", kind: "scenario" as const }, resultLines: [3] };
    expect(scopeArtifactDetails(details, target, "/ws").map(detail => detail.featurePath)).toEqual(["/ws/a.feature"]);
    expect(scopeArtifactDetails(details, target).map(detail => detail.featurePath)).toEqual(["a.feature"]);
  });

  it("keeps a named scenario without source coordinates and merges repeated outline rows across projects", () => {
    const [plain] = buildArtifactResults([scenario({ lineNumber: undefined })], "/ws");
    expect(plain?.scenario).toMatchObject({ name: "S", line: 0 });
    const results = buildArtifactResults([
      scenario({ scenarioName: "Example #1", outlineName: "Outline", lineNumber: undefined, status: "passed", durationMs: 3 }),
      scenario({ scenarioName: "Example #1", outlineName: "Outline", lineNumber: undefined, status: "failed", durationMs: 5 }),
    ], "/ws");
    expect(results).toHaveLength(1);
    expect(results[0]?.scenario.line).toBe(0);
    expect(results[0]?.iterations).toEqual([{ name: "Example #1", outcome: "failed", durationMs: 5, attempts: 1 }]);
  });

  it("keeps known artifacts available alongside unfamiliar primitive slots", () => {
    const store = new RunArtifactStore(fakeMemento({ "specwright.runArtifacts": [null, "stale", 7, artifact({ id: "valid" })] }), logger);
    expect(store.list().map(value => value.id)).toEqual(["valid"]);
  });
});
