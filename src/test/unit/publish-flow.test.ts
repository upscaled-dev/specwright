import { describe, it, expect, vi } from "vitest";
import {
  PublishAttachmentsModel,
  PublishDialogModel,
  PublishDialogResult,
  PublishFlowDeps,
  publishRunOptions,
  runPublishFlow,
} from "../../traceability/publish-flow";
import { LedgerEntry, PublishLedger } from "../../traceability/publish-ledger";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import {
  BatchSelection,
  PublishOutcome,
  PublishRequest,
  ResultPublishingCapability,
  RunArtifact,
  RunArtifactOutcome,
  RunArtifactResult,
  RunArtifactState,
  TraceabilityAdapter,
} from "../../traceability/contracts";
import { ScenarioRef } from "../../traceability/scenario-ref";
import { UNKNOWN_EXECUTION } from "../../traceability/publish-core";
import { projectFromKey } from "../../xray/xray-adapter";
import { RemoteOutcomeUnknownError } from "../../core/workspace-trust";
import { ExtensionConfig } from "../../core/extension-config";
import { currentAdapterVersions } from "../../traceability/adapter-contract";
import { TraceabilityAdapterRegistry } from "../../traceability/adapter-registry";
import { InMemoryTraceabilityAdapter } from "../../traceability/in-memory-adapter";
import { Logger } from "../../utils/logger";
import { fakeMemento } from "./helpers/test-provider-fixture";

const CREATED_AT = Date.UTC(2026, 6, 22, 9, 0, 0);

function scenario(name: string): ScenarioRef {
  return { filePath: "/ws/a.feature", line: 3, name, kind: "scenario" };
}

function result(name: string, over: Partial<RunArtifactResult> = {}): RunArtifactResult {
  return { scenario: scenario(name), outcome: "passed", durationMs: 10, attempts: 1, flaky: false, evidenceRefs: [], ...over };
}

function mapped(name: string, testKey: string, outcome: RunArtifactOutcome = "passed"): RunArtifactResult {
  return { ...result(name, { outcome }), testKey };
}

interface ArtifactOptions {
  id?: string;
  createdAt?: number;
  state?: RunArtifactState;
  results?: RunArtifactResult[];
  selection?: BatchSelection;
}

function artifact(opts: ArtifactOptions = {}): RunArtifact {
  return {
    id: opts.id ?? "run-1",
    createdAt: opts.createdAt ?? CREATED_AT,
    results: opts.results ?? [mapped("a", "CALC-1")],
    shards: [],
    selection: opts.selection ?? { kind: "all-mapped" },
    preflight: [],
    state: opts.state ?? "complete",
  };
}

const OUTCOME: PublishOutcome = { ref: { kind: "execution", key: "XNP-100" }, imported: 1, warnings: [] };

function spyPublishing(outcome: PublishOutcome = OUTCOME): {
  capability: ResultPublishingCapability;
  publish: ReturnType<typeof vi.fn>;
  searchTargets: ReturnType<typeof vi.fn>;
} {
  const publish = vi.fn<(a: RunArtifact, r: PublishRequest) => Promise<PublishOutcome>>(() => Promise.resolve(outcome));
  const searchTargets = vi.fn(() => Promise.resolve([]));
  return { capability: { publish, searchTargets }, publish, searchTargets };
}

async function registeredAdapter(source: InMemoryTraceabilityAdapter): Promise<TraceabilityAdapter> {
  const registry = new TraceabilityAdapterRegistry();
  registry.register({
    id: source.id,
    ...currentAdapterVersions("connection", "metadata", "resultPublishing"),
    create: () => source,
  });
  return (await registry.activate(source.id, { config: ExtensionConfig.create(), logger: Logger.create() }))!;
}

async function registeredPublishing(publish: ResultPublishingCapability["publish"]): Promise<ResultPublishingCapability> {
  const source = new InMemoryTraceabilityAdapter({ connected: true });
  vi.spyOn(source.resultPublishing, "publish").mockImplementation(publish);
  return (await registeredAdapter(source)).resultPublishing!;
}

const CREATE_REQUEST: PublishRequest = { mode: "create-new", project: "CALC", summary: "s" };
const APPEND_REQUEST: PublishRequest = { mode: "append", executionKey: "CALC-100" };

const ATTACHMENTS_MODEL: PublishAttachmentsModel = {
  available: true,
  suggestions: [],
  uploadLimitBytes: 5 * 1024 * 1024,
  evidenceStream: "evidence",
};

// What the attach routine hands back: uploaded is implied by whatever is in neither list.
function uploadResult(failed: string[] = [], cancelled: string[] = []): { failed: never[]; cancelled: never[] } {
  return { failed: failed as never[], cancelled: cancelled as never[] };
}

// Wrap a bare request as the dialog's confirmed result (no run-level attachments picked by default,
// and the single-run "run-1" selected).
function dialogResult(request: PublishRequest, attachments: readonly string[] = [], runId = "run-1"): PublishDialogResult {
  return { runId, request, attachments };
}

// A refused publish takes back the exact record it saved before the import.
function expectWithdrawn(d: PublishFlowDeps): void {
  const [attempt] = vi.mocked(d.beginPublish).mock.calls[0]!;
  expect(d.beginPublish).toHaveBeenCalledOnce();
  expect(d.recordPublish).not.toHaveBeenCalled();
  expect(d.withdrawPublish).toHaveBeenCalledExactlyOnceWith(attempt);
}

function deps(runs: readonly RunArtifact[], over: Partial<PublishFlowDeps> = {}): PublishFlowDeps {
  const publishing = over.publishing ?? spyPublishing().capability;
  return {
    publishing,
    runs: () => runs,
    projectOf: projectFromKey,
    changedSinceRun: () => 0,
    defaultProjectKey: "",
    jiraSearchAvailable: false,
    knownProjectKeys: [],
    attachments: () => Promise.resolve(ATTACHMENTS_MODEL),
    priorEntryFor: () => undefined,
    presentDialog: vi.fn<(m: PublishDialogModel) => Promise<PublishDialogResult | undefined>>(() =>
      Promise.resolve(undefined)
    ),
    presentRetry: vi.fn<(selectedRunId: string) => Promise<PublishDialogResult | undefined>>(() =>
      Promise.resolve(undefined)
    ),
    attachFiles: vi.fn(() => Promise.resolve(uploadResult())),
    sealAttachments: (files) => files as never,
    beginPublish: vi.fn(),
    recordPublish: vi.fn(),
    withdrawPublish: vi.fn(),
    reportNoRuns: vi.fn(),
    reportSuccess: vi.fn(),
    reportPartialAttachments: vi.fn(),
    reportFailure: vi.fn(),
    reportCancelled: vi.fn(),
    site: "acme.atlassian.net",
    account: "client-1",
    now: () => 1_700_000_000_000,
    ...over,
  };
}

// Capture the single model the dialog was shown.
function captureModel(over: Partial<PublishFlowDeps> = {}): { models: PublishDialogModel[]; over: Partial<PublishFlowDeps> } {
  const models: PublishDialogModel[] = [];
  return {
    models,
    over: {
      ...over,
      presentDialog: vi.fn((m: PublishDialogModel) => {
        models.push(m);
        return Promise.resolve(undefined);
      }),
    },
  };
}

describe("runPublishFlow: no publishable runs", () => {
  it("reports no runs and opens no dialog for a cancelled-only list", async () => {
    const publishing = spyPublishing();
    const presentDialog = vi.fn(() => Promise.resolve(undefined));
    const d = deps([artifact({ state: "cancelled" })], { publishing: publishing.capability, presentDialog });

    await runPublishFlow(d);

    expect(d.reportNoRuns).toHaveBeenCalledTimes(1);
    expect(presentDialog).not.toHaveBeenCalled();
    expect(publishing.publish).not.toHaveBeenCalled();
  });

  it("filters out a partial run", async () => {
    const publishing = spyPublishing();
    const d = deps([artifact({ state: "partial" })], { publishing: publishing.capability });
    await runPublishFlow(d);
    expect(d.reportNoRuns).toHaveBeenCalledTimes(1);
    expect(publishing.publish).not.toHaveBeenCalled();
  });

  it("filters out a complete run with nothing left after reconciliation (all unmapped)", async () => {
    const publishing = spyPublishing();
    const presentDialog = vi.fn(() => Promise.resolve(undefined));
    const d = deps([artifact({ results: [result("a"), result("b")] })], {
      publishing: publishing.capability,
      presentDialog,
    });
    await runPublishFlow(d);
    expect(d.reportNoRuns).toHaveBeenCalledTimes(1);
    expect(presentDialog).not.toHaveBeenCalled();
    expect(publishing.publish).not.toHaveBeenCalled();
  });

  it("never builds the attachments model (nor its probe) when no run is publishable", async () => {
    const attachmentsSpy = vi.fn(() => Promise.resolve(ATTACHMENTS_MODEL));
    const presentDialog = vi.fn(() => Promise.resolve(undefined));
    await runPublishFlow(
      deps([artifact({ state: "cancelled" }), artifact({ results: [result("a")] })], {
        attachments: attachmentsSpy,
        presentDialog,
      })
    );
    expect(attachmentsSpy).not.toHaveBeenCalled();
    expect(presentDialog).not.toHaveBeenCalled();
  });

  it("builds the attachments model exactly once, only when the dialog opens", async () => {
    const attachmentsSpy = vi.fn(() => Promise.resolve(ATTACHMENTS_MODEL));
    const presentDialog = vi.fn(() => Promise.resolve(undefined));
    await runPublishFlow(deps([artifact()], { attachments: attachmentsSpy, presentDialog }));
    expect(attachmentsSpy).toHaveBeenCalledTimes(1);
    expect(presentDialog).toHaveBeenCalledTimes(1);
  });

  it("opens no stale form when the last publishable run disappears during attachment preparation", async () => {
    let runs = [artifact()];
    let release!: (model: PublishAttachmentsModel) => void;
    const attachments = new Promise<PublishAttachmentsModel>((resolve) => {release = resolve;});
    const d = deps(runs, { runs: () => runs, attachments: () => attachments });
    const operation = runPublishFlow(d);
    runs = [];
    release(ATTACHMENTS_MODEL);
    await operation;

    expect(d.reportNoRuns).toHaveBeenCalledOnce();
    expect(d.presentDialog).not.toHaveBeenCalled();
  });
});

describe("runPublishFlow: dropdown ordering and preselection", () => {
  it.each(["old", "evicted"])("reconciles preselection %s against runs available after attachment preparation", async (preselectId) => {
    let runs = [artifact({ id: preselectId })];
    let release!: (model: PublishAttachmentsModel) => void;
    const attachments = new Promise<PublishAttachmentsModel>((resolve) => {release = resolve;});
    const cap = captureModel({ preselectId, runs: () => runs, attachments: () => attachments });
    const operation = runPublishFlow(deps(runs, cap.over));
    runs = [artifact({ id: "new" }), ...(preselectId === "old" ? runs : [])];
    release(ATTACHMENTS_MODEL);
    await operation;

    expect(cap.models[0]?.runs.map((run) => run.id)).toEqual(runs.map((run) => run.id));
    expect(cap.models[0]?.selectedRunId).toBe(preselectId === "old" ? "old" : "new");
  });

  it("keeps the runs newest-first as passed and defaults the selection to the newest", async () => {
    const cap = captureModel();
    const runs = [artifact({ id: "new", createdAt: CREATED_AT + 1000 }), artifact({ id: "old", createdAt: CREATED_AT })];
    await runPublishFlow(deps(runs, cap.over));
    const model = cap.models[0]!;
    expect(model.runs.map((r) => r.id)).toEqual(["new", "old"]);
    expect(model.selectedRunId).toBe("new");
  });

  it("preselects the requested run (Run Locally and Publish hand-off)", async () => {
    const cap = captureModel({ preselectId: "old" });
    const runs = [artifact({ id: "new", createdAt: CREATED_AT + 1000 }), artifact({ id: "old", createdAt: CREATED_AT })];
    await runPublishFlow(deps(runs, cap.over));
    expect(cap.models[0]!.selectedRunId).toBe("old");
  });

  it("falls back to the newest run when the preselected id is not publishable", async () => {
    const cap = captureModel({ preselectId: "gone" });
    await runPublishFlow(deps([artifact({ id: "new" })], cap.over));
    expect(cap.models[0]!.selectedRunId).toBe("new");
  });

  it("drops non-publishable runs from the dropdown", async () => {
    const cap = captureModel();
    const runs = [artifact({ id: "good" }), artifact({ id: "bad", state: "cancelled" })];
    await runPublishFlow(deps(runs, cap.over));
    expect(cap.models[0]!.runs.map((r) => r.id)).toEqual(["good"]);
  });
});

// The same derivation the flow presents with, exported because the dropdown outlives that moment: the
// Publish surface re-derives it whenever the run history changes under an open dialog.
describe("publishRunOptions", () => {
  it("offers the publishable runs in the order given, with their prefills and banners", () => {
    const prior: LedgerEntry = {
      artifactId: "old",
      executionRef: "XNP-9",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1_699_000_000_000,
      pendingAttachments: [],
    };
    const runs = [
      artifact({ id: "new", createdAt: CREATED_AT + 1000 }),
      artifact({ id: "old" }),
      artifact({ id: "bad", state: "cancelled" }),
    ];

    const options = publishRunOptions({
      ...deps(runs),
      priorEntryFor: (id) => (id === "old" ? prior : undefined),
    });

    expect(options.map((option) => option.id)).toEqual(["new", "old"]);
    expect(options[0]!.project).toEqual({ value: "CALC", fromDerivation: true });
    expect(options[1]!.republish?.target).toBe("XNP-9");
  });

  it("hands back nothing when no run is publishable", () => {
    expect(publishRunOptions(deps([artifact({ state: "cancelled" })]))).toEqual([]);
  });

  it("uses the live board scope for an old artifact without historical scope", () => {
    const options = publishRunOptions({ ...deps([artifact()]), selectedProjectKey: "shop" });
    expect(options[0]!.project).toEqual({ value: "SHOP", fromDerivation: false, fromScope: true });
  });
});

describe("runPublishFlow: project prefill derivation", () => {
  it("derives the single distinct project from the run's own keys and marks it a derivation", async () => {
    const cap = captureModel({ defaultProjectKey: "PAY" });
    const run = artifact({ results: [mapped("a", "CALC-1"), mapped("b", "CALC-2")] });
    await runPublishFlow(deps([run], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({ value: "CALC", fromDerivation: true });
  });

  it("falls back to xray.defaultProjectKey (no hint) when the run spans multiple projects", async () => {
    const cap = captureModel({ defaultProjectKey: "PAY" });
    const run = artifact({ results: [mapped("a", "CALC-1"), mapped("b", "SHOP-2")] });
    await runPublishFlow(deps([run], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({ value: "PAY", fromDerivation: false });
  });

  it("leaves the project empty (no hint) when multiple projects and no default setting", async () => {
    const cap = captureModel({ defaultProjectKey: "" });
    const run = artifact({ results: [mapped("a", "CALC-1"), mapped("b", "SHOP-2")] });
    await runPublishFlow(deps([run], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({ value: "", fromDerivation: false });
  });

  it("uses the board's project selection for an old artifact without historical scope", async () => {
    const cap = captureModel({ selectedProjectKey: "SHOP", defaultProjectKey: "PAY" });
    const run = artifact({ results: [mapped("a", "CALC-1"), mapped("b", "CALC-2")] });
    await runPublishFlow(deps([run], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({ value: "SHOP", fromDerivation: false, fromScope: true });
  });

  it("prefills from the project scope stored on an all-mapped run", async () => {
    const cap = captureModel({ defaultProjectKey: "PAY" });
    const run = artifact({
      selection: { kind: "all-mapped", project: "CALC" },
      results: [mapped("a", "PAY-1")],
    });
    await runPublishFlow(deps([run], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({
      value: "CALC",
      fromDerivation: false,
      fromScope: true,
    });
  });

  it("keeps a CALC run's historical scope after the live board moves to SHOP", async () => {
    const cap = captureModel({ selectedProjectKey: "SHOP", defaultProjectKey: "PAY" });
    const run = artifact({
      selection: { kind: "all-mapped", project: "CALC" },
      results: [mapped("a", "CALC-1")],
    });

    await runPublishFlow(deps([run], cap.over));

    expect(cap.models[0]!.runs[0]!.project).toEqual({
      value: "CALC",
      fromDerivation: false,
      fromScope: true,
    });
  });

  it("normalizes the selection the way the dropdown does before it becomes the prefill", async () => {
    const cap = captureModel({ selectedProjectKey: " shop " });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({ value: "SHOP", fromDerivation: false, fromScope: true });
  });

  it("treats a selection that normalizes to nothing as no selection at all", async () => {
    const cap = captureModel({ selectedProjectKey: "  ", defaultProjectKey: "PAY" });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.project).toEqual({ value: "CALC", fromDerivation: true });
    expect(cap.models[0]!.knownProjectKeys).toEqual([]);
  });

  it("keeps the derived key in the dropdown when the selection took the prefill", async () => {
    const cap = captureModel({ selectedProjectKey: "SHOP", knownProjectKeys: ["SHOP"] });
    const runs = [artifact({ id: "one", results: [mapped("a", "CALC-1")] }), artifact({ id: "two", results: [mapped("b", "MATH-1")] })];
    await runPublishFlow(deps(runs, cap.over));
    expect(cap.models[0]!.knownProjectKeys).toEqual(["CALC", "MATH", "SHOP"]);
  });
});

describe("runPublishFlow: known project keys", () => {
  it("drops empties, dedupes and sorts the seeded keys onto the model, leaving casing to the caller", async () => {
    const cap = captureModel({ knownProjectKeys: ["SHOP", "CALC", "CALC", "", "PAY"] });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.knownProjectKeys).toEqual(["CALC", "PAY", "SHOP"]);
  });

  it("passes an empty list through when nothing is known locally", async () => {
    const cap = captureModel({ knownProjectKeys: [] });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.knownProjectKeys).toEqual([]);
  });
});

describe("runPublishFlow: banners", () => {
  const priorEntry: LedgerEntry = {
    artifactId: "run-1",
    executionRef: "XNP-9",
    site: "acme.atlassian.net",
    account: "client-1",
    publishedAt: 1_699_000_000_000,
    pendingAttachments: [],
    mode: "append",
  };

  it("names uncertain files after a confirmed import and offers only unsent files", async () => {
    const cap = captureModel({ priorEntryFor: () => ({
      ...priorEntry, publicationId: "first", unpreparedEvidence: 2,
      inFlightAttachments: [{ name: "uncertain.zip", size: 3, createdAt: 1, sha256: "a".repeat(64), ref: "one" }],
      pendingAttachments: [{ name: "next.zip", size: 3, createdAt: 1, sha256: "b".repeat(64), ref: "two" }],
    }) });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.republish?.attachmentWarning).toContain("left unprepared: 2");
    expect(cap.models[0]!.runs[0]).toMatchObject({
      republish: { target: "XNP-9", attachmentWarning: expect.stringContaining("uncertain.zip") },
      pendingAttachments: { count: 1, publicationId: "first" },
    });
  });

  it("surfaces the republish banner (target, time, mode) when the run is on the ledger", async () => {
    const cap = captureModel({ priorEntryFor: () => priorEntry });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.republish).toEqual({ target: "XNP-9", publishedAt: 1_699_000_000_000, mode: "append" });
  });

  it("surfaces an ambiguous prior publish with its durable correlation and no pending replay", async () => {
    const cap = captureModel({
      priorEntryFor: () => ({
        kind: "outcome-unknown",
        artifactId: "run-1",
        site: "acme.atlassian.net",
        account: "client-1",
        publishedAt: 1_699_000_000_000,
        pendingAttachments: [],
        operationId: "publish-unknown",
        mode: "create-new",
      }),
    });

    await runPublishFlow(deps([artifact()], cap.over));

    expect(cap.models[0]!.runs[0]!.republish).toEqual({
      target: "possibly succeeded",
      publishedAt: 1_699_000_000_000,
      mode: "create-new",
      outcomeUnknown: true,
      operationId: "publish-unknown",
    });
    expect(cap.models[0]!.runs[0]!.pendingAttachments).toBeUndefined();
  });

  it("surfaces the pending-attachments banner only when files are pending", async () => {
    const cap = captureModel({ priorEntryFor: () => ({ ...priorEntry, pendingAttachments: ["/ws/a.zip", "/ws/b.zip"] as never }) });
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.pendingAttachments).toEqual(expect.objectContaining({ target: "XNP-9", count: 2 }));
  });

  // Both banners speak for a ledger entry, so an entry the import response never named prints the one
  // phrase for a missing reference rather than an empty target.
  it("names a missing reference on both banners of an entry the response never named", async () => {
    const blank = { ...priorEntry, executionRef: "", pendingAttachments: ["/ws/a.zip"] as never };
    const cap = captureModel({ priorEntryFor: () => blank });

    await runPublishFlow(deps([artifact()], cap.over));

    expect(cap.models[0]!.runs[0]!.republish?.target).toBe(UNKNOWN_EXECUTION);
    expect(cap.models[0]!.runs[0]!.pendingAttachments?.target).toBe(UNKNOWN_EXECUTION);
  });

  it("shows no banners for a run that was never published", async () => {
    const cap = captureModel();
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.republish).toBeUndefined();
    expect(cap.models[0]!.runs[0]!.pendingAttachments).toBeUndefined();
  });
});

describe("runPublishFlow: dialog model", () => {
  it("builds the subtitle, summary default, and plan prefill per run", async () => {
    const cap = captureModel({ defaultProjectKey: "CALC", changedSinceRun: () => 1 });
    const run = artifact({
      results: [mapped("a", "CALC-1", "passed"), mapped("b", "CALC-2", "failed"), result("c")],
      selection: { kind: "test-plan-derived", planKey: "CALC-500" },
    });
    await runPublishFlow(deps([run], cap.over));
    const option = cap.models[0]!.runs[0]!;
    expect(option.subtitle).toBe(
      "2 scenarios · 1 passed · 1 failed · 1 unmapped not publishable · 1 changed or unverified (rerun before creating an execution)"
    );
    expect(option.defaultSummary).toBe("Specwright run 2026-07-22 (2 scenarios)");
    expect(option.prefillPlanKey).toBe("CALC-500");
  });

  it("omits the plan prefill when the selection is not test-plan-derived", async () => {
    const cap = captureModel();
    await runPublishFlow(deps([artifact()], cap.over));
    expect(cap.models[0]!.runs[0]!.prefillPlanKey).toBeUndefined();
  });
});

describe("runPublishFlow: cancelled/closed dialog", () => {
  it("makes provably zero transport calls when the dialog is dismissed", async () => {
    const publishing = spyPublishing();
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(undefined)),
    });

    await runPublishFlow(d);

    expect(publishing.publish).not.toHaveBeenCalled();
    expect(publishing.searchTargets).not.toHaveBeenCalled();
    expect(d.recordPublish).not.toHaveBeenCalled();
    expect(d.reportSuccess).not.toHaveBeenCalled();
  });
});

// The dropdown refreshes itself while the dialog sits open, so the confirmed id is resolved against the
// runs as they stand. Resolving against the list the dialog opened on would refuse exactly the run that
// arrived while the user was away.
describe("runPublishFlow: a confirm against a moved run list", () => {
  it("publishes a run that arrived after the dialog opened", async () => {
    const publishing = spyPublishing();
    const opened = artifact({ id: "old" });
    const arrived = artifact({ id: "new", createdAt: CREATED_AT + 1000 });
    let current = [opened];
    const d = deps([opened], {
      publishing: publishing.capability,
      runs: () => current,
      presentDialog: vi.fn(() => {
        current = [arrived, opened];
        return Promise.resolve(dialogResult(CREATE_REQUEST, [], "new"));
      }),
    });

    await runPublishFlow(d);

    expect(publishing.publish).toHaveBeenCalledTimes(1);
    expect((publishing.publish.mock.calls[0]![0] as RunArtifact).id).toBe("new");
    expect(d.reportSuccess).toHaveBeenCalledTimes(1);
    expect(d.reportFailure).not.toHaveBeenCalled();
  });

  // Pressing Publish is owed an answer, so a run the history lost meanwhile is reported rather than
  // dropped on the floor with the tab flipping to idle.
  it("reports when the confirmed run is in neither the opening list nor the current one", async () => {
    const publishing = spyPublishing();
    const run = artifact({ id: "run-1" });
    let current = [run];
    const d = deps([run], {
      publishing: publishing.capability,
      runs: () => current,
      presentDialog: vi.fn(() => {
        current = [];
        return Promise.resolve(dialogResult(CREATE_REQUEST, [], "run-1"));
      }),
    });

    await runPublishFlow(d);

    expect(publishing.publish).not.toHaveBeenCalled();
    expect(d.recordPublish).not.toHaveBeenCalled();
    expect(d.reportSuccess).not.toHaveBeenCalled();
    expect(d.reportFailure).toHaveBeenCalledTimes(1);
    expect(String((d.reportFailure as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toContain("no longer");
  });
});

describe("runPublishFlow: publish", () => {
  it.each([CREATE_REQUEST, APPEND_REQUEST])("sends only eligible results to the registered provider in $mode", async (request) => {
    const source = new InMemoryTraceabilityAdapter({ connected: true });
    const publish = vi.spyOn(source.resultPublishing, "publish");
    const publishing = (await registeredAdapter(source)).resultPublishing!;
    const kept = mapped("Approve card", "CALC-1");
    const scenario = { ...result("Decline card").scenario, line: 9 };
    const excluded = { ...mapped("Decline card", "CALC-2", "failed"), scenario, evidenceRefs: ["declined.png"] };
    const unmapped = result("Review card");
    const decision = { scenario, testKey: "CALC-2", state: "duplicate-mapping", outcome: "exclude" } as const;
    const run = Object.freeze({ ...artifact({ results: [kept, excluded, unmapped] }), preflight: [decision] });
    const d = deps([run], { publishing, presentDialog: () => Promise.resolve(dialogResult(request)) });

    await runPublishFlow(d);

    const projected = { ...run, results: [kept], preflight: [] };
    expect(publish).toHaveBeenCalledExactlyOnceWith(projected, request, expect.any(AbortSignal));
    expect(source.publications).toEqual([{
      artifact: projected, executionKey: request.mode === "append" ? request.executionKey : "CALC-1",
    }]);
    expect(d.recordPublish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ passed: 1, failed: 0, total: 1 }));
    expect(run.results).toEqual([kept, excluded, unmapped]);
    expect(run.preflight).toEqual([decision]);
  });

  it.each([CREATE_REQUEST, APPEND_REQUEST])("never imports an empty reconciled run in $mode", async (request) => {
    const source = new InMemoryTraceabilityAdapter({ connected: true });
    const publishing = (await registeredAdapter(source)).resultPublishing!;
    const run = artifact({ results: [mapped("Decline card", "CALC-2", "failed")] });
    const excluded: RunArtifact = {
      ...run, preflight: [{ scenario: run.results[0]!.scenario, testKey: "CALC-2", state: "duplicate-mapping", outcome: "exclude" }],
    };
    const empty = deps([excluded], { publishing });
    await runPublishFlow(empty);
    expect(empty.reportNoRuns).toHaveBeenCalledOnce();
    expect(empty.presentDialog).not.toHaveBeenCalled();
    expect(empty.beginPublish).not.toHaveBeenCalled();

    let current = run;
    const changed = deps([run], {
      publishing, runs: () => [current], presentDialog: () => {
        current = excluded;
        return Promise.resolve(dialogResult(request));
      },
    });
    await runPublishFlow(changed);
    expect(changed.reportFailure).toHaveBeenCalledOnce();
    expect(changed.beginPublish).not.toHaveBeenCalled();
    expect(source.publications).toEqual([]);
  });

  it("keeps the frozen run and ledger counts intact when a registered adapter consumes its input", async () => {
    const logger = Logger.create();
    const memento = fakeMemento();
    const store = new RunArtifactStore(memento, logger);
    const ledger = new PublishLedger(memento, logger);
    const original = artifact({ results: [mapped("Approve card", "CALC-1")] });
    store.append(original);
    expect(Object.isFrozen(store.latest())).toBe(true);
    const seen: string[] = [];
    const publishing = await registeredPublishing(async (batch) => {
      const row = Array.prototype.shift.call(batch.results) as { testKey: string };
      seen.push(row.testKey);
      row.testKey = "CHANGED-1";
      return OUTCOME;
    });
    const d = deps([original], {
      publishing, runs: () => store.list(), presentDialog: () => Promise.resolve(dialogResult(APPEND_REQUEST)),
      beginPublish: (attempt) => ledger.begin(attempt),
      recordPublish: async (entry) => {await ledger.record(entry);},
      priorEntryFor: (id) => ledger.find(id, "acme.atlassian.net"),
    });

    for (const occurrence of [1, 2]) {
      await runPublishFlow(d);
      expect(d.reportSuccess).toHaveBeenCalledTimes(occurrence);
      expect(ledger.find(original.id, d.site)).toMatchObject({ passed: 1, failed: 0, total: 1 });
      expect(store.latest()).toEqual(original);
    }
    expect(seen).toEqual(["CALC-1", "CALC-1"]);
  });

  it("publishes the selected run and records + reports success (no re-confirm modal)", async () => {
    const publishing = spyPublishing();
    const run = artifact();
    const d = deps([run], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    // The single import POST is the ONLY remote call; the flow has no runner and never triggers one.
    expect(publishing.publish).toHaveBeenCalledTimes(1);
    expect(publishing.publish.mock.calls[0]).toEqual([run, CREATE_REQUEST, undefined]);
    expect(d.recordPublish).toHaveBeenCalledTimes(1);
    const attempt = vi.mocked(d.beginPublish).mock.calls[0]![0];
    expect(attempt).toMatchObject({ kind: "outcome-unknown", artifactId: "run-1", mode: "create-new" });
    expect(d.withdrawPublish).not.toHaveBeenCalled();
    expect(d.recordPublish).toHaveBeenLastCalledWith({
      publicationId: attempt.publicationId,
      artifactId: "run-1",
      executionRef: "XNP-100",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1_700_000_000_000,
      pendingAttachments: [],
      summary: "s",
      mode: "create-new",
      passed: 1,
      failed: 0,
      skipped: 0,
      total: 1,
    });
    expect(d.attachFiles).not.toHaveBeenCalled();
    expect(d.reportSuccess).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 0);
  });

  it("publishes the run the dropdown selected, not merely the newest", async () => {
    const publishing = spyPublishing();
    const newer = artifact({ id: "new", createdAt: CREATED_AT + 1000, results: [mapped("a", "NEW-1")] });
    const older = artifact({ id: "old", createdAt: CREATED_AT, results: [mapped("b", "OLD-1")] });
    const d = deps([newer, older], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, [], "old"))),
    });

    await runPublishFlow(d);

    expect(publishing.publish.mock.calls[0]![0]).toEqual(older);
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ artifactId: "old" }));
  });

  it("threads the publishable pass/fail/skip counts and total to the ledger append", async () => {
    const run = artifact({
      results: [
        mapped("a", "CALC-1", "passed"),
        mapped("b", "CALC-2", "failed"),
        mapped("c", "CALC-3", "skipped"),
        mapped("d", "CALC-4", "passed"),
      ],
    });
    const d = deps([run], { presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))) });

    await runPublishFlow(d);

    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ passed: 2, failed: 1, skipped: 1, total: 4 }));
  });

  it("records a total that exceeds pass/fail/skip when a result timed out", async () => {
    const run = artifact({ results: [mapped("a", "CALC-1", "passed"), mapped("b", "CALC-2", "timed-out")] });
    const d = deps([run], { presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))) });

    await runPublishFlow(d);

    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ passed: 1, failed: 0, skipped: 0, total: 2 }));
  });

  it("records the append mode without a summary when appending to an existing execution", async () => {
    const append: PublishRequest = { mode: "append", executionKey: "XNP-9" };
    const d = deps([artifact()], { presentDialog: vi.fn(() => Promise.resolve(dialogResult(append))) });

    await runPublishFlow(d);

    const entry = (d.recordPublish as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as LedgerEntry;
    expect(entry.mode).toBe("append");
    expect(entry.summary).toBeUndefined();
  });

  it("publishes directly for an already-published run, no re-confirm gate", async () => {
    const publishing = spyPublishing();
    const priorEntry: LedgerEntry = {
      artifactId: "run-1",
      executionRef: "XNP-9",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1_699_000_000_000,
      pendingAttachments: [],
    };
    const d = deps([artifact()], {
      publishing: publishing.capability,
      priorEntryFor: () => priorEntry,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    expect(publishing.publish).toHaveBeenCalledTimes(1);
    expect(d.recordPublish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executionRef: "XNP-100" }));
  });

  it("reports failure and leaves nothing recorded when the import rejects", async () => {
    const publish = vi.fn(() => Promise.reject(new Error("HTTP 400: no results")));
    const d = deps([artifact()], {
      publishing: { publish },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    expect(d.reportFailure).toHaveBeenCalledTimes(1);
    expectWithdrawn(d);
    expect(d.reportSuccess).not.toHaveBeenCalled();
  });

  // A failed import leaves the dialog unfinished: the retry comes back on the run the user picked, so
  // they never re-pick it, and the confirm it sends publishes that same run.
  it("comes back to the picked run after a definite adapter rejection and publishes it on the retry", async () => {
    const rejection = new Error("HTTP 400");
    const publish = vi
      .fn<(a: RunArtifact, r: PublishRequest) => Promise<PublishOutcome>>()
      .mockRejectedValueOnce(rejection)
      .mockResolvedValueOnce(OUTCOME);
    const retryRunIds: string[] = [];
    const d = deps([artifact({ id: "run-2", createdAt: CREATED_AT + 1000 }), artifact({ id: "run-1" })], {
      publishing: await registeredPublishing(publish),
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, [], "run-1"))),
      presentRetry: vi.fn((selectedRunId: string) => {
        retryRunIds.push(selectedRunId);
        return Promise.resolve(dialogResult(CREATE_REQUEST, [], "run-1"));
      }),
    });

    await runPublishFlow(d);

    expect(d.reportFailure).toHaveBeenCalledTimes(1);
    expect(d.reportFailure).toHaveBeenCalledWith(expect.objectContaining({
      name: "IntegrationAdapterError", code: "provider-failed", cause: rejection,
    }));
    expect(retryRunIds).toEqual(["run-1"]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]![0].id).toBe("run-1");
    expect(d.reportSuccess).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 0);
    const [refused, second] = vi.mocked(d.beginPublish).mock.calls.map(([attempt]) => attempt);
    expect(d.withdrawPublish).toHaveBeenCalledExactlyOnceWith(refused);
    expect(second!.publicationId).not.toBe(refused!.publicationId);
    expect(d.recordPublish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executionRef: "XNP-100", publicationId: second!.publicationId })
    );
  });

  it("ends the flow when the retry is cancelled, leaving nothing recorded", async () => {
    const publish = vi.fn(() => Promise.reject(new Error("HTTP 500")));
    const d = deps([artifact()], {
      publishing: { publish },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      presentRetry: vi.fn(() => Promise.resolve(undefined)),
    });

    await runPublishFlow(d);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(d.presentRetry).toHaveBeenCalledTimes(1);
    expectWithdrawn(d);
  });
});

describe("runPublishFlow: attachments", () => {
  it("reports a local sealing failure before remote publication without discarding an unsealed file", async () => {
    const publishing = spyPublishing();
    const discardAttachments = vi.fn();
    const fault = new Error("report file no longer exists");
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: () => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"])),
      sealAttachments: () => {throw fault;},
      discardAttachments,
    });
    await runPublishFlow(d);
    expect(publishing.publish).not.toHaveBeenCalled();
    expect(discardAttachments).not.toHaveBeenCalled();
    expect(d.recordPublish).not.toHaveBeenCalled();
    expect(d.reportFailure).toHaveBeenCalledWith(fault);
  });
  it("seals confirmed files before import and carries the operation id through upload and ledger", async () => {
    const events: string[] = [];
    const sealed = {
      ref: "00000001-0000-4000-8000-000000000000",
      name: "report.zip",
      size: 5,
      sha256: "a".repeat(64),
      createdAt: 1,
    };
    const outcome = { ...OUTCOME, operationId: "publish-1" };
    const publish = vi.fn(() => {events.push("publish"); return Promise.resolve(outcome);});
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: { publish },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      sealAttachments: vi.fn(() => {events.push("seal"); return [sealed];}),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(events).toEqual(["seal", "publish"]);
    expect(attachFiles).toHaveBeenCalledWith("XNP-100", [sealed], undefined, "publish-1", ATTACHMENTS_MODEL);
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ operationId: "publish-1" }));
  });

  it.each([new Error("evidence changed"), "evidence changed"])("uploads the confirmed file and reports skipped evidence when sealing throws %s", async (fault) => {
    const confirmed = {
      ref: "00000001-0000-4000-8000-000000000000",
      name: "report.zip",
      size: 5,
      sha256: "a".repeat(64),
      createdAt: 1,
    };
    const outcome: PublishOutcome = {
      ...OUTCOME,
      operationId: "publish-1",
      issueEvidenceFiles: ["/ws/evidence.png"],
    };
    const sealAttachments = vi.fn()
      .mockReturnValueOnce([confirmed])
      .mockImplementationOnce(() => {throw fault;});
    const discardAttachments = vi.fn();
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      sealAttachments,
      discardAttachments,
    });

    await runPublishFlow(d);

    expect(d.attachFiles).toHaveBeenCalledWith("XNP-100", [confirmed], undefined, "publish-1", ATTACHMENTS_MODEL);
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({
      executionRef: "XNP-100",
      operationId: "publish-1",
      pendingAttachments: [],
    }));
    expect(discardAttachments).toHaveBeenCalledWith([confirmed]);
    expect(d.reportFailure).not.toHaveBeenCalled();
    expect(d.reportSuccess).toHaveBeenCalledWith(expect.objectContaining({
      warnings: ["Skipped Jira evidence: evidence changed"],
    }), CREATE_REQUEST, 1);
    expect(d.presentRetry).not.toHaveBeenCalled();
  });

  it("discards confirmed snapshots if landed recovery state cannot be persisted", async () => {
    const confirmed = {
      ref: "00000001-0000-4000-8000-000000000000",
      name: "report.zip",
      size: 5,
      sha256: "a".repeat(64),
      createdAt: 1,
    };
    const persistenceError = new Error("disk full");
    const discardAttachments = vi.fn();
    const d = deps([artifact()], {
      publishing: spyPublishing({ ...OUTCOME, issueEvidenceFiles: ["/ws/evidence.png"] }).capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      sealAttachments: vi.fn()
        .mockReturnValueOnce([confirmed])
        .mockImplementationOnce(() => {throw new Error("evidence changed");}),
      recordPublish: vi.fn(() => Promise.reject(persistenceError)),
      discardAttachments,
    });

    await runPublishFlow(d);

    expect(discardAttachments).toHaveBeenCalledWith([confirmed]);
    expect(d.reportFailure).toHaveBeenCalledWith(persistenceError);
  });

  it("uploads run-level picks after a successful import and reports the attached count", async () => {
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(publishing.publish).toHaveBeenCalledTimes(1);
    expect(attachFiles).toHaveBeenCalledWith("XNP-100", ["/ws/report.zip"], undefined, undefined, ATTACHMENTS_MODEL);
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ pendingAttachments: [] }));
    expect(d.reportSuccess).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 1);
    expect(d.reportPartialAttachments).not.toHaveBeenCalled();
  });

  it("merges issue-routed evidence files from the outcome with the dialog's run-level picks", async () => {
    const outcome: PublishOutcome = { ...OUTCOME, issueEvidenceFiles: ["/ws/test-results/shot.png"] };
    const publishing = spyPublishing(outcome);
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(attachFiles).toHaveBeenCalledWith("XNP-100", ["/ws/report.zip", "/ws/test-results/shot.png"], undefined, undefined, ATTACHMENTS_MODEL);
  });

  it("dedupes an overlapping run-level pick and issue-routed evidence file (uploads once)", async () => {
    const shared = "/ws/test-results/shot.png";
    const outcome: PublishOutcome = { ...OUTCOME, issueEvidenceFiles: [shared] };
    const publishing = spyPublishing(outcome);
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip", shared]))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(attachFiles).toHaveBeenCalledWith("XNP-100", ["/ws/report.zip", shared], undefined, undefined, ATTACHMENTS_MODEL);
    expect(d.reportSuccess).toHaveBeenCalledWith(outcome, CREATE_REQUEST, 2);
  });

  it("keeps import warnings and blocks every attachment when Jira attachments are unavailable", async () => {
    const outcome: PublishOutcome = {
      ...OUTCOME,
      warnings: ["One result was imported with a warning."],
      issueEvidenceFiles: ["/ws/one.png", "/ws/two.png"],
    };
    const unavailable: PublishAttachmentsModel = {
      ...ATTACHMENTS_MODEL,
      available: false,
      reason: "Attachments are disabled for this Jira site.",
    };
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      attachments: () => Promise.resolve(unavailable),
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(attachFiles).not.toHaveBeenCalled();
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ pendingAttachments: [] }));
    expect(d.reportSuccess).toHaveBeenCalledWith({
      ...outcome,
      warnings: ["One result was imported with a warning.", "attachments not uploaded: Attachments are disabled for this Jira site."],
    }, CREATE_REQUEST, 0);
  });

  it("uses the fallback warning when the unavailable attachment policy has no reason", async () => {
    const outcome: PublishOutcome = { ...OUTCOME, issueEvidenceFiles: ["/ws/one.png"] };
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      attachments: () => Promise.resolve({ ...ATTACHMENTS_MODEL, available: false }),
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    expect(d.reportSuccess).toHaveBeenCalledWith({
      ...outcome,
      warnings: ["attachments not uploaded: Jira attachments are unavailable"],
    }, CREATE_REQUEST, 0);
  });

  it("names the first of multiple evidence sealing failures", async () => {
    const outcome: PublishOutcome = { ...OUTCOME, issueEvidenceFiles: ["/ws/one.png", "/ws/two.png"] };
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      sealAttachments: vi.fn((files) => {
        if (files.length === 0) {return [];}
        throw new Error("evidence unavailable");
      }),
    });

    await runPublishFlow(d);

    expect(d.reportSuccess).toHaveBeenCalledWith({
      ...outcome,
      warnings: ["Skipped 2 Jira evidence files. First failure: evidence unavailable"],
    }, CREATE_REQUEST, 0);
  });

  it("reports one unsealed evidence file when cancellation arrives before preparation", async () => {
    const controller = new AbortController();
    const outcome: PublishOutcome = { ...OUTCOME, issueEvidenceFiles: ["/ws/one.png"] };
    const sealAttachments = vi.fn(() => []);
    const d = deps([artifact()], {
      publishing: { publish: vi.fn(() => {
        controller.abort();
        return Promise.resolve(outcome);
      }) },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      sealAttachments,
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(sealAttachments).toHaveBeenCalledWith([], ATTACHMENTS_MODEL.uploadLimitBytes, controller.signal);
    expect(d.reportCancelled).toHaveBeenCalledWith({
      outcome: { ...outcome, warnings: ["Skipped 1 Jira evidence file because attachment preparation was cancelled."] },
      request: CREATE_REQUEST,
      pending: [],
    });
  });

  // With no reference there is no issue to POST to, and pending files recorded against a blank one could
  // never be replayed, so the upload is skipped whole and the toast carries the reason.
  it("uploads nothing, ledgers nothing pending, and says so when the outcome names no execution", async () => {
    const outcome: PublishOutcome = { ref: { kind: "execution", key: "" }, imported: 1, warnings: [] };
    const publishing = spyPublishing(outcome);
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(attachFiles).not.toHaveBeenCalled();
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ executionRef: "", pendingAttachments: [] }));
    expect(d.reportPartialAttachments).not.toHaveBeenCalled();
    expect(d.reportSuccess).toHaveBeenCalledWith(
      { ...outcome, warnings: ["attachments not uploaded: there is no issue to attach them to"] },
      CREATE_REQUEST,
      0
    );
  });

  it("still reports a clean success with no attachments to lose when the outcome names no execution", async () => {
    const outcome: PublishOutcome = { ref: { kind: "execution", key: "" }, imported: 1, warnings: [] };
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(attachFiles).not.toHaveBeenCalled();
    expect(d.reportSuccess).toHaveBeenCalledWith(outcome, CREATE_REQUEST, 0);
  });

  it("discards an attachment and reports cancellation when no execution was created", async () => {
    const controller = new AbortController();
    const outcome: PublishOutcome = { ref: { kind: "execution", key: "" }, imported: 1, warnings: [] };
    const discardAttachments = vi.fn();
    const d = deps([artifact()], {
      publishing: { publish: vi.fn(() => {
        controller.abort();
        return Promise.resolve(outcome);
      }) },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      signal: controller.signal,
      discardAttachments,
    });

    await runPublishFlow(d);

    expect(discardAttachments).toHaveBeenCalledWith(["/ws/report.zip"]);
    expect(d.reportCancelled).toHaveBeenCalledWith({
      outcome: { ...outcome, warnings: ["attachments not uploaded: there is no issue to attach them to"] },
      request: CREATE_REQUEST,
      pending: [],
    });
  });

  it("discards every sealed file when an unnamed execution cannot be persisted", async () => {
    const sealed = {
      ref: "00000001-0000-4000-8000-000000000000",
      name: "report.zip",
      size: 5,
      sha256: "a".repeat(64),
      createdAt: 1,
    };
    const outcome: PublishOutcome = { ref: { kind: "execution", key: "" }, imported: 1, warnings: [] };
    const persistenceError = new Error("disk full");
    const discardAttachments = vi.fn();
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      sealAttachments: vi.fn(() => [sealed]),
      recordPublish: vi.fn(() => Promise.reject(persistenceError)),
      discardAttachments,
    });

    await runPublishFlow(d);

    expect(discardAttachments).toHaveBeenCalledWith([sealed]);
    expect(d.reportFailure).toHaveBeenCalledWith(persistenceError);
  });

  it("records failed uploads as pendingAttachments and reports a partial (never rolls back the import)", async () => {
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult(["/ws/report.zip"])));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip", "/ws/trace.zip"]))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ pendingAttachments: ["/ws/report.zip"] }));
    expect(d.reportPartialAttachments).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 1, uploadResult(["/ws/report.zip"]), "run-1", expect.any(String));
    expect(d.reportSuccess).not.toHaveBeenCalled();
  });

  it("does not count a lost snapshot as an upload or offer a blind retry", async () => {
    const lost = { ref: "lost", name: "report.zip", size: 1, sha256: "a".repeat(64), createdAt: 1 };
    const upload = { failed: [], cancelled: [], unrecoverable: [{ file: lost, reason: "Missing copy" }] };
    const d = deps([artifact()], {
      presentDialog: () => Promise.resolve(dialogResult(CREATE_REQUEST, ["report.zip"])),
      sealAttachments: () => Promise.resolve([lost]),
      attachFiles: () => Promise.resolve(upload),
    });
    await runPublishFlow(d);
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ pendingAttachments: [] }));
    expect(d.reportSuccess).not.toHaveBeenCalled();
    expect(d.reportPartialAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ warnings: ["report.zip. Missing copy"] }), CREATE_REQUEST, 0, upload, "run-1", expect.any(String)
    );
  });

  it("treats a thrown attach routine as every file pending (import already landed)", async () => {
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => Promise.reject(new Error("Jira down")));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/a.zip", "/ws/b.zip"]))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ pendingAttachments: ["/ws/a.zip", "/ws/b.zip"] }));
    expect(d.reportPartialAttachments).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 0, uploadResult(["/ws/a.zip", "/ws/b.zip"]), "run-1", expect.any(String));
  });

  it("skips the upload entirely when there are no files (no attach call)", async () => {
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      attachFiles,
    });

    await runPublishFlow(d);

    expect(attachFiles).not.toHaveBeenCalled();
    expect(d.reportSuccess).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 0);
  });
});

describe("runPublishFlow: cancellation", () => {
  it("records an unknown remote outcome through the adapter registry and makes no second import", async () => {
    const unknown = new RemoteOutcomeUnknownError("Publishing results", "publish-unknown", "Response was interrupted.");
    const rejection = new Error("The provider could not read the import response", { cause: unknown });
    const publish = vi.fn<ResultPublishingCapability["publish"]>()
      .mockRejectedValueOnce(rejection)
      .mockResolvedValueOnce(OUTCOME);
    const run = artifact({ results: [mapped("checkout", "42")] });
    const d = deps([run], {
      publishing: await registeredPublishing(publish),
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      presentRetry: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    const attempt = vi.mocked(d.beginPublish).mock.calls[0]![0];
    expect(d.withdrawPublish).not.toHaveBeenCalled();
    expect(d.recordPublish).toHaveBeenCalledExactlyOnceWith({
      publicationId: attempt.publicationId,
      kind: "outcome-unknown",
      artifactId: "run-1",
      site: "acme.atlassian.net",
      account: "client-1",
      publishedAt: 1_700_000_000_000,
      pendingAttachments: [],
      operationId: "publish-unknown",
      mode: "create-new",
    });
    expect(publish).toHaveBeenCalledExactlyOnceWith(run, CREATE_REQUEST, expect.any(AbortSignal));
    expect(d.presentRetry).not.toHaveBeenCalled();
    expect(d.reportSuccess).not.toHaveBeenCalled();
    expect(d.reportFailure).toHaveBeenCalledExactlyOnceWith(unknown);
  });

  it("treats an import whose response the boundary cannot read as unknown and offers no retry", async () => {
    const d = deps([artifact()], {
      publishing: await registeredPublishing(() => Promise.resolve({ ...OUTCOME, imported: -1 })),
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    expect(d.presentRetry).not.toHaveBeenCalled();
    const recorded = vi.mocked(d.recordPublish).mock.calls.at(-1)![0];
    expect(recorded.kind).toBe("outcome-unknown");
    expect(d.reportFailure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "RemoteOutcomeUnknownError", operationId: recorded.operationId })
    );
  });

  it("records an import that lands after its adapter was disposed", async () => {
    const source = new InMemoryTraceabilityAdapter({ connected: true });
    vi.spyOn(source.resultPublishing, "publish").mockImplementation(async () => {
      await adapter.dispose?.();
      return OUTCOME;
    });
    const adapter = await registeredAdapter(source);
    const d = deps([artifact()], {
      publishing: adapter.resultPublishing!,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
    });

    await runPublishFlow(d);

    expect(d.reportSuccess).toHaveBeenCalledWith(OUTCOME, CREATE_REQUEST, 0);
    expect(d.recordPublish).toHaveBeenLastCalledWith(expect.objectContaining({ executionRef: "XNP-100" }));
    expect(d.reportFailure).not.toHaveBeenCalled();
    expect(d.presentRetry).not.toHaveBeenCalled();
  });

  it("still reports an unknown outcome without a retry when its operation id cannot be saved", async () => {
    const unknown = new RemoteOutcomeUnknownError("Publishing results", "publish-unknown");
    const sealed = {
      ref: "00000001-0000-4000-8000-000000000000", name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1,
    };
    const discardAttachments = vi.fn();
    const d = deps([artifact()], {
      publishing: { publish: vi.fn(() => Promise.reject(unknown)) },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      sealAttachments: vi.fn(() => [sealed]),
      recordPublish: vi.fn().mockRejectedValue(new Error("disk full")),
      discardAttachments,
    });

    await runPublishFlow(d);

    expect(discardAttachments).toHaveBeenCalledWith([sealed]);
    expect(d.reportFailure).toHaveBeenCalledExactlyOnceWith(unknown);
    expect(d.withdrawPublish).not.toHaveBeenCalled();
    expect(d.presentRetry).not.toHaveBeenCalled();
  });

  it("masks token text when the record before the import cannot be saved", async () => {
    const secret = `${"a".repeat(40)}.${"b".repeat(40)}.${"c".repeat(40)}`;
    const publishing = spyPublishing();
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      beginPublish: vi.fn(() => Promise.reject(new Error(`disk full ${secret}`))),
    });

    await runPublishFlow(d);

    expect(publishing.publish).not.toHaveBeenCalled();
    const message = String(vi.mocked(d.reportFailure).mock.calls[0]![0]);
    expect(message).toContain("Nothing was published");
    expect(message).toContain("disk full");
    expect(message).not.toContain(secret);
  });

  it("ledgers only recoverable files and names the ambiguous attachment after a confirmed import", async () => {
    const refused = { name: "refused.zip" } as never;
    const unknown = { name: "unknown.zip" } as never;
    const tail = { name: "tail.zip" } as never;
    const upload = {
      failed: [refused], cancelled: [],
      unknown: { file: unknown, operationId: "upload-unknown", undispatched: [tail] },
    };
    const d = deps([artifact()], {
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/refused.zip", "/ws/unknown.zip", "/ws/tail.zip"]))),
      sealAttachments: vi.fn(() => [refused, unknown, tail]),
      attachFiles: vi.fn(() => Promise.resolve(upload)),
    });

    await runPublishFlow(d);

    expect(d.reportFailure).not.toHaveBeenCalled();
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ executionRef: "XNP-100", pendingAttachments: [refused, tail] }));
    expect(d.reportPartialAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ warnings: [expect.stringContaining("unknown.zip upload outcome unknown")] }),
      CREATE_REQUEST, 0, upload, "run-1", expect.any(String),
    );
  });

  it("reports both unsealed Jira evidence files after cancellation during preparation of the first", async () => {
    const controller = new AbortController();
    const outcome = { ...OUTCOME, issueEvidenceFiles: ["/ws/first.zip", "/ws/second.zip"] };
    const sealAttachments = vi.fn()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(new Error("Cancelled"));
      });
    const d = deps([artifact()], {
      publishing: spyPublishing(outcome).capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      sealAttachments,
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(sealAttachments.mock.calls.map(([files]) => files)).toEqual([[], ["/ws/first.zip"]]);
    expect(d.attachFiles).not.toHaveBeenCalled();
    expect(d.recordPublish).toHaveBeenCalledWith(expect.objectContaining({ executionRef: "XNP-100", pendingAttachments: [] }));
    expect(d.reportCancelled).toHaveBeenCalledWith({
      outcome: { ...outcome, warnings: ["Skipped 2 Jira evidence files because attachment preparation was cancelled."] },
      request: CREATE_REQUEST, pending: [],
    });
  });

  it("hands the caller's signal to both the import and the attachment upload", async () => {
    const controller = new AbortController();
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult()));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]))),
      attachFiles,
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(publishing.publish.mock.calls[0]![2]).toBe(controller.signal);
    expect(attachFiles).toHaveBeenCalledWith("XNP-100", ["/ws/report.zip"], controller.signal, undefined, ATTACHMENTS_MODEL);
  });

  // Closing the board aborts the signal AND drops the dialog, and a user who just closed the surface is
  // owed no toast about it, so this path is deliberately silent.
  it("stays silent and makes no transport call when the abort arrived with the dialog's dismissal", async () => {
    const controller = new AbortController();
    controller.abort();
    const publishing = spyPublishing();
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(undefined)),
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(publishing.publish).not.toHaveBeenCalled();
    expect(d.attachFiles).not.toHaveBeenCalled();
    expect(d.recordPublish).not.toHaveBeenCalled();
    expect(d.reportCancelled).not.toHaveBeenCalled();
    expect(d.reportFailure).not.toHaveBeenCalled();
  });

  it("imports nothing and reports cancellation when the abort lands between the confirm and the import", async () => {
    const controller = new AbortController();
    const publishing = spyPublishing();
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => {
        controller.abort();
        return Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/report.zip"]));
      }),
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(publishing.publish).not.toHaveBeenCalled();
    expect(d.attachFiles).not.toHaveBeenCalled();
    expect(d.recordPublish).not.toHaveBeenCalled();
    expect(d.reportCancelled).toHaveBeenCalledWith();
    expect(d.reportFailure).not.toHaveBeenCalled();
  });

  it("reports an import that rejected under an abort as cancelled, with no retry offered", async () => {
    const controller = new AbortController();
    const publish = vi.fn(() => {
      controller.abort();
      return Promise.reject(new Error("Aborted"));
    });
    const d = deps([artifact()], {
      publishing: { publish },
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST))),
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(d.presentRetry).not.toHaveBeenCalled();
    expect(d.reportFailure).not.toHaveBeenCalled();
    expect(d.reportCancelled).toHaveBeenCalledWith();
    expectWithdrawn(d);
  });

  // The toast speaks for the whole pending set the ledger took, not just the cancelled slice: a file that
  // failed before the abort must not lose its replay along with its report.
  it("reports the import and the whole pending set when an upload is cancelled part-way", async () => {
    const controller = new AbortController();
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => Promise.resolve(uploadResult(["/ws/a.zip"], ["/ws/b.zip"])));
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/a.zip", "/ws/b.zip"]))),
      attachFiles,
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(d.recordPublish).toHaveBeenCalledWith(
      expect.objectContaining({ pendingAttachments: ["/ws/a.zip", "/ws/b.zip"] })
    );
    expect(d.reportCancelled).toHaveBeenCalledWith({
      outcome: OUTCOME,
      request: CREATE_REQUEST,
      pending: ["/ws/a.zip", "/ws/b.zip"],
    });
    expect(d.reportPartialAttachments).not.toHaveBeenCalled();
    expect(d.reportSuccess).not.toHaveBeenCalled();
  });

  it("treats an attach routine that threw under an abort as cancelled, not as a fault", async () => {
    const controller = new AbortController();
    const publishing = spyPublishing();
    const attachFiles = vi.fn(() => {
      controller.abort();
      return Promise.reject(new Error("The operation was aborted"));
    });
    const d = deps([artifact()], {
      publishing: publishing.capability,
      presentDialog: vi.fn(() => Promise.resolve(dialogResult(CREATE_REQUEST, ["/ws/a.zip", "/ws/b.zip"]))),
      attachFiles,
      signal: controller.signal,
    });

    await runPublishFlow(d);

    expect(d.recordPublish).toHaveBeenCalledWith(
      expect.objectContaining({ pendingAttachments: ["/ws/a.zip", "/ws/b.zip"] })
    );
    expect(d.reportCancelled).toHaveBeenCalledWith({
      outcome: OUTCOME,
      request: CREATE_REQUEST,
      pending: ["/ws/a.zip", "/ws/b.zip"],
    });
    expect(d.reportPartialAttachments).not.toHaveBeenCalled();
  });
});
