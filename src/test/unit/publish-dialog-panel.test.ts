import { describe, it, expect, vi } from "vitest";
import * as vscode from "vscode";
import { PendingAttachmentsResult, PublishDialogDelegate, PublishSurface } from "../../traceability/publish-dialog-panel";
import {
  AttachmentSuggestion,
  PublishAttachmentsModel,
  PublishDialogModel,
  PublishRunOption,
} from "../../traceability/publish-flow";
import { PublishRequest, PublishTarget } from "../../traceability/contracts";
import { SurfaceHost, SurfaceName } from "../../traceability/webview-host";
import type { PublishClientMessage } from "../../webview/protocol";

// A fake SurfaceHost driving PublishSurface in isolation: `receive` delivers an inbound (webview)
// message to the surface's handler, `posted` records outbound ones, `activations` records `activate`
// targets, and `dispose` fires the onDidDispose seam. No real webview or extension host is involved.
interface FakeHost {
  host: SurfaceHost<"publish">;
  posted: Array<{ type: string; [key: string]: unknown }>;
  activations: Array<SurfaceName | undefined>;
  receive: (message: PublishClientMessage) => void;
  dispose: () => void;
}

function fakeHost(): FakeHost {
  let messageHandler: ((message: PublishClientMessage) => void) | undefined;
  let disposeHandler: (() => void) | undefined;
  let disposed = false;
  const posted: Array<{ type: string; [key: string]: unknown }> = [];
  const activations: Array<SurfaceName | undefined> = [];
  const host: SurfaceHost<"publish"> = {
    post: (message) => posted.push(message as { type: string }),
    onMessage: (handler) => {
      messageHandler = handler;
    },
    activate: (surface) => activations.push(surface),
    onDidDispose: (handler) => {
      disposeHandler = handler;
    },
    isDisposed: () => disposed,
    setTabVisible: () => undefined,
  };
  return {
    host,
    posted,
    activations,
    receive: (message) => messageHandler?.(message),
    dispose: () => {
      disposed = true;
      disposeHandler?.();
    },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function attachmentsModel(over: Partial<PublishAttachmentsModel> = {}): PublishAttachmentsModel {
  return { available: true, suggestions: [], uploadLimitBytes: 5 * 1024 * 1024, evidenceStream: "evidence", ...over };
}

function runOption(over: Partial<PublishRunOption> = {}): PublishRunOption {
  return {
    id: "run-1",
    label: "2026-07-22 3:00 PM · all-mapped",
    subtitle: "3 mapped results",
    project: { value: "CALC", fromDerivation: true },
    defaultSummary: "Specwright run 2026-07-22 (3 scenarios)",
    ...over,
  };
}

function makeModel(over: Partial<PublishDialogModel> = {}): PublishDialogModel {
  return {
    title: "Publish run results",
    runs: [runOption()],
    selectedRunId: "run-1",
    jiraSearchAvailable: true,
    knownProjectKeys: [],
    attachments: attachmentsModel(),
    ...over,
  };
}

interface DeferredCall {
  kind: "execution" | "test-plan" | "project";
  query: string;
  signal: AbortSignal | undefined;
  resolve: (targets: readonly PublishTarget[]) => void;
  reject: (error: unknown) => void;
}

// A delegate whose searchTargets never settles on its own; the test drives each call's resolution,
// letting it exercise superseded/aborted responses. `calls` is also the transport-call ledger.
function deferredDelegate(): {
  delegate: PublishDialogDelegate;
  calls: DeferredCall[];
  attachPending: ReturnType<typeof vi.fn>;
  browseResult: AttachmentSuggestion[];
  pendingResult: PendingAttachmentsResult;
  // Drives the delegate's run-history event: replaces what `runOptions` answers, fires, and settles the
  // hop the surface puts between the store's announcement and the rebuild.
  recordRuns: (runs: readonly PublishRunOption[]) => Promise<void>;
} {
  const calls: DeferredCall[] = [];
  const state = {
    browseResult: [] as AttachmentSuggestion[],
    pendingResult: { remaining: 0 } as PendingAttachmentsResult,
    runs: [] as readonly PublishRunOption[],
  };
  const attachPending = vi.fn((_runId: string) => Promise.resolve(state.pendingResult));
  const runsChanged = new vscode.EventEmitter<void>();
  const delegate: PublishDialogDelegate = {
    searchTargets: (kind, query, signal) =>
      new Promise<readonly PublishTarget[]>((resolve, reject) => {
        calls.push({ kind, query, signal, resolve, reject });
      }),
    browseFiles: () => Promise.resolve(state.browseResult),
    attachPending,
    onDidChangeRuns: runsChanged.event,
    runOptions: () => state.runs,
  };
  return {
    delegate,
    calls,
    attachPending,
    recordRuns: (runs) => {
      state.runs = runs;
      runsChanged.fire();
      return Promise.resolve();
    },
    get browseResult() {
      return state.browseResult;
    },
    set browseResult(files: AttachmentSuggestion[]) {
      state.browseResult = files;
    },
    get pendingResult() {
      return state.pendingResult;
    },
    set pendingResult(value: PendingAttachmentsResult) {
      state.pendingResult = value;
    },
  };
}

function target(key: string, label: string): PublishTarget {
  return { id: key, label, ref: { key } };
}

function surface(delegate: PublishDialogDelegate, startPublish: () => void = () => undefined, isActive = () => false): { rig: FakeHost; publish: PublishSurface } {
  const rig = fakeHost();
  const publish = new PublishSurface(rig.host, delegate, startPublish, isActive);
  return { rig, publish };
}

describe("PublishSurface: lifecycle", () => {
  it("retains a replacement flow when an older preparation finishes late", async () => {
    const { delegate } = deferredDelegate();
    const start = vi.fn();
    const { rig, publish } = surface(delegate, start);
    const retired = publish.beginFlow();
    const replacement = publish.beginFlow();
    publish.onManualActivate();
    expect(start).not.toHaveBeenCalled();
    await expect(retired.present(makeModel())).resolves.toBeUndefined();
    expect(rig.posted).toEqual([]);
    expect(retired.markSettled()).toBe(false);
    const pending = replacement.present(makeModel());
    expect(replacement.markSettled()).toBe(false);
    rig.receive({ type: "cancel" });
    await pending;
    expect(replacement.markSettled()).toBe(true);
    expect(rig.posted.at(-1)).toEqual({ type: "settled" });
  });

  it("requests cancellation and keeps publishing busy until acknowledged and reports settled after completion", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const cancel = vi.fn();
    const flow = publish.beginFlow(cancel);
    const pending = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "CALC-42" }, attachments: [] });
    await pending;
    rig.receive({ type: "cancel" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(rig.posted.at(-1)).toEqual({ type: "publish-busy", busy: true });
    expect(flow.markSettled()).toBe(true);
    rig.receive({ type: "cancel" });
    expect(rig.posted.at(-1)).toEqual({ type: "settled" });
  });
  it.each([
    { mode: "append", executionKey: " " },
    { mode: "create-new", project: " ", summary: "Nightly" },
    { mode: "create-new", project: "CALC", summary: " " },
  ] satisfies PublishRequest[])("keeps the form open for an incomplete request %j", async (request) => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const pending = publish.beginFlow().present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request, attachments: [] });
    expect(rig.posted.some((message) => message.type === "publish-busy" && message["busy"] === true)).toBe(false);
    const valid: PublishRequest = { mode: "append", executionKey: "CALC-42" };
    rig.receive({ type: "confirm", runId: "run-1", request: valid, attachments: [] });
    await expect(pending).resolves.toEqual({ runId: "run-1", request: valid, attachments: [] });
  });

  it("ignores an evicted selection while preserving the offered run for confirmation", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const pending = publish.beginFlow().present(makeModel());
    rig.receive({ type: "selectRun", runId: "evicted-run" });
    const request: PublishRequest = { mode: "append", executionKey: "CALC-42" };
    rig.receive({ type: "confirm", runId: "run-1", request, attachments: [] });
    await expect(pending).resolves.toEqual({ runId: "run-1", request, attachments: [] });
  });
  it("resolves undefined when the panel is disposed without confirming (the flow's zero-transport signal)", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const promise = publish.beginFlow().present(makeModel());

    rig.dispose();

    await expect(promise).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("resolves undefined, returns to the board, and makes zero delegate calls when the user cancels", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const promise = publish.beginFlow().present(makeModel());

    rig.receive({ type: "cancel" });

    await expect(promise).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(rig.activations).toContain("board");
    expect(rig.posted).toContainEqual({ type: "settled" });
  });

  it("resolves the confirmed run id, request, and picked attachments untouched", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const request: PublishRequest = {
      mode: "create-new",
      project: "CALC",
      summary: "Nightly",
      testPlanKey: "CALC-100",
      environments: ["staging"],
    };
    const file = { path: "/ws/playwright-report/index.html", name: "index.html", size: 100 };
    const promise = publish.beginFlow().present(makeModel({ attachments: attachmentsModel({ suggestions: [file] }) }));

    rig.receive({ type: "confirm", runId: "run-1", request, attachments: ["/ws/playwright-report/index.html"] });

    await expect(promise).resolves.toEqual({ runId: "run-1", request, attachments: ["/ws/playwright-report/index.html"] });
    expect(rig.posted).toContainEqual({ type: "publish-busy", busy: true });
  });

  it("guards double resolution: a dispose after a confirm neither re-resolves nor throws", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const request: PublishRequest = { mode: "append", executionKey: "XNP-9" };
    const promise = publish.beginFlow().present(makeModel());

    rig.receive({ type: "confirm", runId: "run-1", request, attachments: [] });
    expect(await promise).toEqual({ runId: "run-1", request, attachments: [] });

    expect(() => rig.dispose()).not.toThrow();
    await expect(promise).resolves.toEqual({ runId: "run-1", request, attachments: [] });
  });

  it("guards double resolution: a message arriving after the surface settled is dropped", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const promise = publish.beginFlow().present(makeModel());

    rig.dispose();
    await expect(promise).resolves.toBeUndefined();

    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "LATE-1" }, attachments: [] });
    await expect(promise).resolves.toBeUndefined();
  });

  it("keeps a confirmed publish busy across repeated activation and starts one new flow after settlement", async () => {
    const { delegate } = deferredDelegate();
    const startPublish = vi.fn();
    const { rig, publish } = surface(delegate, startPublish);
    const first = publish.beginFlow();
    const confirmed = first.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await confirmed;

    publish.onManualActivate();
    publish.onManualActivate();
    publish.onManualActivate();

    expect(startPublish).not.toHaveBeenCalled();
    expect(rig.posted.filter((message) => message.type === "settled")).toHaveLength(0);
    expect(rig.posted.filter((message) => message.type === "publish-busy").at(-1)).toEqual({
      type: "publish-busy",
      busy: true,
    });

    expect(first.markSettled()).toBe(true);
    startPublish.mockImplementation(() => {
      const next = publish.beginFlow();
      void next.present(makeModel());
    });
    publish.onManualActivate();
    publish.onManualActivate();

    expect(startPublish).toHaveBeenCalledOnce();
  });

  it("prevents an older flow's late settlement from clearing a newer confirmed flow", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const older = publish.beginFlow();
    const first = older.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;

    const newer = publish.beginFlow();
    const second = newer.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-2" }, attachments: [] });
    await second;
    const beforeLateFinally = [...rig.posted];

    expect(older.markSettled()).toBe(false);
    expect(rig.posted).toEqual(beforeLateFinally);
    expect(rig.posted.filter((message) => message.type === "publish-busy").at(-1)).toEqual({
      type: "publish-busy",
      busy: true,
    });

    expect(newer.markSettled()).toBe(true);
  });
});

describe("PublishSurface: hydrate on present", () => {
  it("paints the run model onto the tab and activates the Publish tab", () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);

    void publish.beginFlow().present(makeModel({ runs: [runOption({ id: "new", label: "newest run" })], selectedRunId: "new" }));

    const model = rig.posted.find((m) => m.type === "model");
    expect(model).toBeDefined();
    expect((model as unknown as { model: PublishDialogModel }).model.runs.map((r) => r.id)).toEqual(["new"]);
    expect(rig.activations).toContain(undefined);
  });

  it("resolves the prior present as undefined when a second one supersedes it, then re-hydrates", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);

    const first = publish.beginFlow().present(makeModel({ selectedRunId: "run-1" }));
    void publish.beginFlow().present(makeModel({ runs: [runOption({ id: "run-2", label: "second" })], selectedRunId: "run-2" }));

    await expect(first).resolves.toBeUndefined();
    expect(rig.posted.filter((m) => m.type === "model")).toHaveLength(2);
  });

  it("markSettled clears the busy state to idle after a confirm, staying on the Publish tab", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const flow = publish.beginFlow();
    const promise = flow.present(makeModel());

    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await promise;

    expect(flow.markSettled()).toBe(true);
    expect(rig.posted.filter((m) => m.type === "settled")).toHaveLength(1);
    expect(rig.activations).not.toContain("board");
  });

  it("markSettled is a no-op once a newer present has superseded the settled one", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);

    const older = publish.beginFlow();
    const first = older.present(makeModel());
    void publish.beginFlow().present(makeModel({ runs: [runOption({ id: "run-2" })], selectedRunId: "run-2" }));
    await first;

    expect(older.markSettled()).toBe(false);
    expect(rig.posted.filter((m) => m.type === "settled")).toHaveLength(0);
  });

  // A rebuilt webview comes back on the idle hint, so the tab is dead for a present still waiting.
  it("re-posts the live run model on a re-hydration", () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    void publish.beginFlow().present(makeModel({ runs: [runOption({ id: "run-2", label: "second" })], selectedRunId: "run-2" }));

    publish.rehydrate();

    const models = rig.posted.filter((m) => m.type === "model");
    expect(models).toHaveLength(2);
    expect((models[1] as unknown as { model: PublishDialogModel }).model.selectedRunId).toBe("run-2");
  });

  // The retry is the same wait over the form the user already filled in, so nothing is repainted: a fresh
  // model would clear exactly the fields the retry needs.
  it("presentRetry clears the busy state without repainting, and takes the next confirm", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;

    const retry = flow.presentRetry("run-1");
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-2" }, attachments: [] });

    expect(rig.posted.filter((m) => m.type === "retry")).toHaveLength(1);
    expect(rig.posted.filter((m) => m.type === "model")).toHaveLength(1);
    await expect(retry).resolves.toMatchObject({ request: { mode: "append", executionKey: "XNP-2" } });
  });

  it("presentRetry resolves undefined at once when a newer present already owns the tab", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const older = publish.beginFlow();
    const first = older.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;
    void publish.beginFlow().present(makeModel({ runs: [runOption({ id: "run-2" })], selectedRunId: "run-2" }));

    await expect(older.presentRetry("run-1")).resolves.toBeUndefined();
    expect(rig.posted.filter((m) => m.type === "retry")).toHaveLength(0);
  });

  // A settle retires the dialog, so a publish still in flight from an earlier flow cannot fail later and
  // re-arm itself over the model a newer flow left on the tab.
  it("presentRetry resolves undefined once a settled flow has retired the dialog", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const older = publish.beginFlow();
    const first = older.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;
    // A second flow presents, is cancelled, and settles the tab it still owned.
    const newer = publish.beginFlow();
    const second = newer.present(makeModel({ runs: [runOption({ id: "run-2" })], selectedRunId: "run-2" }));
    rig.receive({ type: "cancel" });
    await second;
    expect(newer.markSettled()).toBe(true);

    await expect(older.presentRetry("run-1")).resolves.toBeUndefined();
    expect(rig.posted.filter((m) => m.type === "retry")).toHaveLength(0);
    expect(rig.posted.filter((m) => m.type === "model")).toHaveLength(2);
  });

  // A board closed while the publish was in flight has nothing left to come back to, so the retry resolves
  // rather than arming a present nothing can ever answer.
  it("presentRetry resolves undefined on a disposed host instead of hanging the flow", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;
    rig.dispose();

    await expect(flow.presentRetry("run-1")).resolves.toBeUndefined();
    expect(rig.posted.filter((m) => m.type === "retry")).toHaveLength(0);
  });

  it("re-posts the model a retry is waiting on, with the picked run, when the webview comes back", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel({ runs: [runOption(), runOption({ id: "run-2" })] }));
    rig.receive({ type: "selectRun", runId: "run-2" });
    rig.receive({ type: "confirm", runId: "run-2", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;
    void flow.presentRetry("run-2");

    publish.rehydrate();

    const models = rig.posted.filter((m) => m.type === "model");
    expect(models).toHaveLength(2);
    expect((models[1] as unknown as { model: PublishDialogModel }).model.selectedRunId).toBe("run-2");
  });

  // The retry re-arms over the model the tab is CURRENTLY showing, so files the user browsed to before the
  // failed publish are still on it when a rebuilt webview asks for a repaint.
  it("keeps an amendment made before the failure across a retry and a re-hydration", async () => {
    const rig0 = deferredDelegate();
    rig0.browseResult = [{ path: "/ws/report.zip", name: "report.zip", size: 10 }];
    const { rig, publish } = surface(rig0.delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "browse" });
    await flush();
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;
    void flow.presentRetry("run-1");

    publish.rehydrate();

    const models = rig.posted.filter((m) => m.type === "model");
    const replayed = (models.at(-1) as unknown as { model: PublishDialogModel }).model;
    expect(replayed.attachments.suggestions.map((s) => s.path)).toEqual(["/ws/report.zip"]);
  });

  // A rebuild during transport replays the model under its authoritative busy acknowledgement; the
  // later retry clears busy without relying on client-only state.
  it("replays authoritative busy state across a rebuild and clears it on retry", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;
    publish.rehydrate();

    void flow.presentRetry("run-1");

    expect(rig.posted.filter((m) => m.type === "retry")).toHaveLength(1);
    expect(rig.posted.filter((m) => m.type === "model")).toHaveLength(2);
    expect(rig.posted.filter((m) => m.type === "publish-busy")).toEqual([
      { type: "publish-busy", busy: false },
      { type: "publish-busy", busy: true },
      { type: "publish-busy", busy: true },
      { type: "publish-busy", busy: false },
    ]);
  });

  it("posts nothing on a re-hydration with no publish underway, leaving the idle hint alone", async () => {
    const { delegate } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const promise = publish.beginFlow().present(makeModel());
    rig.receive({ type: "cancel" });
    await promise;

    publish.rehydrate();

    expect(rig.posted.filter((m) => m.type === "model")).toHaveLength(1);
  });
});

// The dialog outlives the moment its list was built: the user runs tests and comes back to it.
describe("PublishSurface: runs recorded under an open dialog", () => {
  const twoRuns = [runOption(), runOption({ id: "run-2", label: "newer run" })];

  it("amends the live model in place and posts only the dropdown, keeping the user's pick", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    void publish.beginFlow().present(makeModel());

    await rig0.recordRuns(twoRuns);

    const update = rig.posted.filter((m) => m.type === "runs");
    expect(update).toHaveLength(1);
    expect((update[0] as unknown as { runs: PublishRunOption[] }).runs.map((r) => r.id)).toEqual(["run-1", "run-2"]);
    expect((update[0] as unknown as { selectedRunId: string }).selectedRunId).toBe("run-1");
    // The whole form is never repainted, so nothing the user typed is touched.
    expect(rig.posted.filter((m) => m.type === "model")).toHaveLength(1);
  });

  it("moves the selection to the newest offered run when the picked one is gone", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    void publish.beginFlow().present(makeModel());

    await rig0.recordRuns([runOption({ id: "run-9", label: "only survivor" })]);

    expect(rig.posted.filter((m) => m.type === "runs").at(-1)).toMatchObject({ selectedRunId: "run-9" });
  });

  // A cleared history leaves a form describing a run that no longer exists, over a Publish button with
  // nothing behind it.
  it("degrades to an honest empty state when the run history empties underneath it", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    void publish.beginFlow().present(makeModel());

    await rig0.recordRuns([]);

    expect(rig.posted.filter((m) => m.type === "runs").at(-1)).toMatchObject({ runs: [], selectedRunId: "" });
  });

  // The busy pane is the flow's screen and the pick it went out with is the one the retry restores, so a
  // refresh must touch neither; the fresh list rides the model until the next reveal.
  it("moves neither the screen nor the selection while a publish is in flight", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    const first = publish.beginFlow().present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;

    await rig0.recordRuns([runOption({ id: "run-9", label: "everything else evicted" })]);

    expect(rig.posted.filter((m) => m.type === "runs")).toEqual([]);
    publish.rehydrate();
    const replayed = rig.posted.filter((m) => m.type === "model").at(-1) as unknown as { model: PublishDialogModel };
    expect(replayed.model.selectedRunId).toBe("run-1");
  });

  // The busy window is exactly when a run seals, so the reveal that ends it has to carry the list; a
  // dropdown still showing the old one would send the retry at a run that is gone.
  it("carries the list refreshed mid-publish on the retry's own reveal", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;

    await rig0.recordRuns(twoRuns);
    void flow.presentRetry("run-1");

    const retry = rig.posted.filter((m) => m.type === "retry");
    expect(retry).toHaveLength(1);
    expect((retry[0] as unknown as { runs: PublishRunOption[] }).runs.map((r) => r.id)).toEqual(["run-1", "run-2"]);
    expect(retry[0]).toMatchObject({ selectedRunId: "run-1" });
  });

  // The run the retry was asked for aged out while the publish was in flight, so the reveal offers the
  // newest run there is rather than a pick the dropdown cannot show.
  it("moves the retry's pick to the newest run when the one it was asked for is gone", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;

    await rig0.recordRuns([runOption({ id: "run-9", label: "everything else evicted" })]);
    void flow.presentRetry("run-1");

    expect(rig.posted.filter((m) => m.type === "retry").at(-1)).toMatchObject({ selectedRunId: "run-9" });
  });

  it("carries the list refreshed mid-publish into a retry that has to repaint a rebuilt document", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel());
    rig.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    await first;

    await rig0.recordRuns(twoRuns);
    publish.rehydrate();
    void flow.presentRetry("run-1");

    expect(rig.posted.filter((m) => m.type === "retry")).toHaveLength(1);
    const replayed = rig.posted.filter((m) => m.type === "model").at(-1) as unknown as { model: PublishDialogModel };
    expect(replayed.model.runs.map((r) => r.id)).toEqual(["run-1", "run-2"]);
  });

  it("ignores a recorded run while the idle tab is inactive, and stops listening once the board is gone", async () => {
    const rig0 = deferredDelegate();
    const { rig, publish } = surface(rig0.delegate);

    await rig0.recordRuns(twoRuns);
    expect(rig.posted.filter((m) => m.type === "runs")).toEqual([]);

    void publish.beginFlow().present(makeModel());
    rig.dispose();
    await rig0.recordRuns([runOption({ id: "run-3" })]);

    expect(rig.posted.filter((m) => m.type === "runs")).toEqual([]);
  });

  // Re-deriving the options re-reads every publishable run's source, so it must not happen for a tab with
  // nowhere to put them.
  it("builds no options at all when no dialog is live", async () => {
    const rig0 = deferredDelegate();
    const runOptionsSpy = vi.spyOn(rig0.delegate, "runOptions");
    surface(rig0.delegate);

    await rig0.recordRuns(twoRuns);

    expect(runOptionsSpy).not.toHaveBeenCalled();
  });

  it("starts the selected idle tab only when a publishable run exists", async () => {
    const rig0 = deferredDelegate();
    const startPublish = vi.fn();
    const { publish } = surface(rig0.delegate, startPublish, () => true);

    await rig0.recordRuns([]);
    expect(startPublish).not.toHaveBeenCalled();
    await rig0.recordRuns(twoRuns);
    expect(startPublish).toHaveBeenCalledOnce();
    expect(startPublish.mock.calls[0]?.[0]?.()).toBe(true);

    publish.beginFlow();
    expect(startPublish.mock.calls[0]?.[0]?.()).toBe(false);
    await rig0.recordRuns(twoRuns);
    publish.refreshRuns();
    expect(startPublish).toHaveBeenCalledOnce();
  });
});

describe("PublishSurface: manual activation", () => {
  it("reopens only an offered idle run, preserving active flow ownership", async () => {
    const rig0 = deferredDelegate();
    const startPublish = vi.fn();
    const { rig, publish } = surface(rig0.delegate, startPublish, () => true);
    await rig0.recordRuns([runOption(), runOption({ id: "run-2" })]);
    startPublish.mockClear();

    rig.receive({ type: "selectRun", runId: "evicted" });
    expect(startPublish).not.toHaveBeenCalled();
    rig.receive({ type: "selectRun", runId: "run-2" });
    expect(startPublish).toHaveBeenCalledWith(expect.any(Function), "run-2");
    startPublish.mockClear();
    publish.beginFlow();
    rig.receive({ type: "selectRun", runId: "run-2" });
    expect(startPublish).not.toHaveBeenCalled();
  });

  it("starts a fresh publish when the tab is activated with none underway", () => {
    const { delegate } = deferredDelegate();
    const startPublish = vi.fn();
    const { publish } = surface(delegate, startPublish);

    publish.onManualActivate();

    expect(startPublish).toHaveBeenCalledOnce();
  });

  it("does not start another publish while one is already being presented", () => {
    const { delegate } = deferredDelegate();
    const startPublish = vi.fn();
    const { publish } = surface(delegate, startPublish);

    void publish.beginFlow().present(makeModel());
    publish.onManualActivate();

    expect(startPublish).not.toHaveBeenCalled();
  });
});

describe("PublishSurface: search", () => {
  it("does not search when Jira is unavailable", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const pending = publish.beginFlow().present(makeModel({ jiraSearchAvailable: false }));
    rig.receive({ type: "search", token: 1, kind: "execution", query: "CALC" });
    rig.receive({ type: "cancel" });
    await expect(pending).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    expect(rig.posted.some((message) => message.type === "search-result")).toBe(false);
  });

  it("drops a rejected superseded search and displays the replacement result", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const pending = publish.beginFlow().present(makeModel());
    rig.receive({ type: "search", token: 1, kind: "execution", query: "old" });
    rig.receive({ type: "search", token: 2, kind: "execution", query: "CALC" });
    calls[0]!.reject(new Error("retired search failure"));
    calls[1]!.resolve([target("CALC-42", "Nightly checkout")]);
    await vi.waitFor(() => expect(rig.posted.filter((message) => message.type === "search-result")).toEqual([
      { type: "search-result", token: 2, kind: "execution", items: [{ key: "CALC-42", label: "Nightly checkout" }] },
    ]));
    rig.receive({ type: "cancel" });
    await pending;
  });
  it("does not call the search delegate until the webview asks for a search", () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    void publish.beginFlow().present(makeModel());

    expect(calls).toHaveLength(0);

    rig.receive({ type: "search", token: 1, kind: "execution", query: "CALC" });
    expect(calls).toHaveLength(1);
  });

  it("does not post a superseded search response (the aborted token is dropped, the fresh one posts)", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    void publish.beginFlow().present(makeModel());

    rig.receive({ type: "search", token: 1, kind: "execution", query: "A" });
    rig.receive({ type: "search", token: 2, kind: "execution", query: "AB" });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls[1]!.signal?.aborted).toBe(false);

    calls[0]!.resolve([target("XNP-1", "Stale exec")]);
    await flush();
    calls[1]!.resolve([target("XNP-2", "Fresh exec")]);
    await flush();

    const results = rig.posted.filter((m) => m.type === "search-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ token: 2 });
  });

  it("does not post a search response that resolves after the surface is confirmed", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const request: PublishRequest = { mode: "append", executionKey: "XNP-3" };
    const promise = publish.beginFlow().present(makeModel());

    rig.receive({ type: "search", token: 1, kind: "test-plan", query: "CALC" });
    expect(calls).toHaveLength(1);

    rig.receive({ type: "confirm", runId: "run-1", request, attachments: [] });
    await expect(promise).resolves.toEqual({ runId: "run-1", request, attachments: [] });

    calls[0]!.resolve([target("PLAN-1", "Some plan")]);
    await flush();

    expect(rig.posted.filter((m) => m.type === "search-result")).toHaveLength(0);
  });

  it("aborts an admitted search on cancel and never posts its late result", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    const pending = publish.beginFlow().present(makeModel());

    rig.receive({ type: "search", token: 1, kind: "execution", query: "CALC" });
    rig.receive({ type: "cancel" });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(true);
    await expect(pending).resolves.toBeUndefined();
    calls[0]!.resolve([target("CALC-1", "Late")]);
    await flush();
    expect(rig.posted.filter((message) => message.type === "search-result")).toHaveLength(0);
  });

  it("scrubs a JWT-shaped thrown value out of the search-result error", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    void publish.beginFlow().present(makeModel());

    rig.receive({ type: "search", token: 3, kind: "execution", query: "CALC" });
    // A non-Error throw reaches the sink verbatim through errMsg's String() fallback.
    calls[0]!.reject("search failed for eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzcGVjd3JpZ2h0In0.c2lnbmF0dXJlLWJ5dGVz");
    await flush();

    const result = rig.posted.filter((m) => m.type === "search-result")[0];
    expect(result).toMatchObject({ token: 3, error: "search failed for [jwt-like-token]" });
  });

  it("carries the project kind through to the delegate and back on the response", async () => {
    const { delegate, calls } = deferredDelegate();
    const { rig, publish } = surface(delegate);
    void publish.beginFlow().present(makeModel());

    rig.receive({ type: "search", token: 7, kind: "project", query: "ca" });
    expect(calls[0]).toMatchObject({ kind: "project", query: "ca" });

    calls[0]!.resolve([target("CALC", "CALC · Calculator")]);
    await flush();

    expect(rig.posted.filter((m) => m.type === "search-result")[0]).toMatchObject({
      token: 7,
      kind: "project",
      items: [{ key: "CALC", label: "CALC · Calculator" }],
    });
  });
});

describe("PublishSurface: attachments", () => {
  it("does not open the file chooser when attachments are unavailable", async () => {
    const { delegate } = deferredDelegate();
    const browse = vi.spyOn(delegate, "browseFiles");
    const { rig, publish } = surface(delegate);
    const pending = publish.beginFlow().present(makeModel({ attachments: attachmentsModel({ available: false }) }));
    rig.receive({ type: "browse" });
    rig.receive({ type: "cancel" });
    await pending;
    expect(browse).not.toHaveBeenCalled();
  });

  it("does not carry a cancelled chooser result into a replacement form", async () => {
    const { delegate } = deferredDelegate();
    let resolve!: (files: AttachmentSuggestion[]) => void;
    vi.spyOn(delegate, "browseFiles").mockReturnValue(new Promise((done) => {resolve = done;}));
    const { rig, publish } = surface(delegate);
    const old = publish.beginFlow().present(makeModel());
    rig.receive({ type: "browse" });
    rig.receive({ type: "cancel" });
    await old;
    const next = publish.beginFlow().present(makeModel({ runs: [runOption({ id: "run-2" })], selectedRunId: "run-2" }));
    const files = [{ path: "/ws/old.zip", name: "old.zip", size: 10 }];
    resolve(files);
    // The delegate promise settles before this continuation; its queued result must be retired.
    await Promise.resolve();
    expect(rig.posted.some((message) => message.type === "browse-result")).toBe(false);
    rig.receive({ type: "confirm", runId: "run-2", request: { mode: "append", executionKey: "CALC-42" }, attachments: ["/ws/old.zip"] });
    expect(rig.posted.at(-1)).toEqual({ type: "attachment-error", text: "Choose attachments from the files currently offered." });
    rig.receive({ type: "cancel" });
    await expect(next).resolves.toBeUndefined();
  });
  const files = (count: number): AttachmentSuggestion[] => Array.from({ length: count }, (_, index) => ({
    path: `/ws/file-${index}.zip`, name: `file-${index}.zip`, size: 100,
  }));
  const pendingRuns = (): PublishRunOption[] => [
    runOption({ id: "run-a", pendingAttachments: { target: "CALC-1", count: 2 } }),
    runOption({ id: "run-b", pendingAttachments: { target: "CALC-2", count: 3 } }),
  ];

  it("rejects stale runs and attachment paths that are not in the current model", async () => {
    const rig = deferredDelegate();
    const { rig: host, publish } = surface(rig.delegate);
    const pending = publish.beginFlow().present(makeModel({
      runs: [runOption(), runOption({ id: "run-2" })],
      attachments: attachmentsModel({ suggestions: files(1) }),
    }));

    host.receive({ type: "confirm", runId: "run-2", request: { mode: "append", executionKey: "XNP-1" }, attachments: [] });
    host.receive({ type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" }, attachments: ["/forged.zip"] });
    host.receive({
      type: "confirm", runId: "run-1", request: { mode: "append", executionKey: "XNP-1" },
      attachments: Array(65).fill("/ws/file-0.zip"),
    });
    host.receive({ type: "attachPending", runId: "run-2" });

    expect(host.posted.filter((message) => message.type === "attachment-error")).toHaveLength(2);
    expect(rig.attachPending).not.toHaveBeenCalled();
    expect(host.posted).toContainEqual({ type: "pending-busy", runId: "run-2", busy: false });
    host.receive({ type: "cancel" });
    await expect(pending).resolves.toBeUndefined();
  });

  it("caps model and browse suggestions at the shared attachment limit with visible feedback", async () => {
    const rig = deferredDelegate();
    rig.browseResult = files(65);
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({ attachments: attachmentsModel({ suggestions: files(65) }) }));

    const model = host.posted.find((message) => message.type === "model") as unknown as { model: PublishDialogModel };
    expect(model.model.attachments.suggestions).toHaveLength(64);
    expect(host.posted).toContainEqual({ type: "attachment-error", text: "Choose at most 64 attachments." });

    host.receive({ type: "browse" });
    await flush();
    expect(host.posted.filter((message) => message.type === "browse-result")).toHaveLength(0);
    expect(host.posted.filter((message) => message.type === "attachment-error").at(-1)).toEqual({
      type: "attachment-error", text: "Choose at most 64 attachments.",
    });
  });

  it("calls the browse seam on a browse message and posts the picked files back", async () => {
    const rig = deferredDelegate();
    rig.browseResult = [{ path: "/ws/trace.zip", name: "trace.zip", size: 2048 }];
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel());

    host.receive({ type: "browse" });
    await flush();

    const results = host.posted.filter((m) => m.type === "browse-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      type: "browse-result",
      items: [{ path: "/ws/trace.zip", name: "trace.zip", size: 2048 }],
    });
  });

  it("rejects a retry from an older publication of the same run", async () => {
    const rig = deferredDelegate();
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({
      runs: [runOption({ pendingAttachments: { target: "XNP-9", count: 1, publicationId: "new" } })],
    }));
    host.receive({ type: "attachPending", runId: "run-1", publicationId: "old" });
    expect(rig.attachPending).not.toHaveBeenCalled();
    host.receive({ type: "attachPending", runId: "run-1", publicationId: "new" });
    await flush();
    expect(rig.attachPending).toHaveBeenCalledWith("run-1", "new");
  });

  it("runs the attach-pending action and posts the remaining count back", async () => {
    const rig = deferredDelegate();
    rig.pendingResult = { remaining: 1 };
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({ runs: [runOption({ pendingAttachments: { target: "XNP-9", count: 2 } })] }));

    host.receive({ type: "attachPending", runId: "run-1" });
    await flush();

    expect(rig.attachPending).toHaveBeenCalledWith("run-1", undefined);
    expect(host.posted.filter((m) => m.type === "pending-result")).toEqual([{ type: "pending-result", runId: "run-1", remaining: 1 }]);
  });

  it("admits one attach-pending upload at a time and clears the busy state when it settles", async () => {
    const rig = deferredDelegate();
    let resolveUpload: (value: PendingAttachmentsResult) => void = () => undefined;
    rig.attachPending.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({ runs: [runOption({ pendingAttachments: { target: "XNP-9", count: 2 } })] }));

    host.receive({ type: "attachPending", runId: "run-1" });
    host.receive({ type: "attachPending", runId: "run-1" });
    expect(rig.attachPending).toHaveBeenCalledOnce();
    expect(host.posted).toContainEqual({ type: "pending-busy", runId: "run-1", busy: true });

    resolveUpload({ remaining: 1 });
    await flush();
    expect(host.posted).toContainEqual({ type: "pending-result", runId: "run-1", remaining: 1 });
    expect(host.posted).toContainEqual({ type: "pending-busy", runId: "run-1", busy: false });
  });

  it("retires run A after success with files remaining even while run B is selected", async () => {
    const rig = deferredDelegate();
    let resolveUpload: (value: PendingAttachmentsResult) => void = () => undefined;
    rig.attachPending.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({ runs: pendingRuns(), selectedRunId: "run-a" }));

    host.receive({ type: "attachPending", runId: "run-a" });
    host.receive({ type: "selectRun", runId: "run-b" });
    resolveUpload({ remaining: 1 });
    await flush();

    expect(host.posted).toContainEqual({ type: "pending-result", runId: "run-a", remaining: 1 });
    expect(host.posted).toContainEqual({ type: "pending-busy", runId: "run-a", busy: false });
    host.receive({ type: "selectRun", runId: "run-a" });
    publish.rehydrate();
    const model = host.posted.filter((message) => message.type === "model").at(-1) as unknown as { model: PublishDialogModel };
    expect(model.model.runs.find((run) => run.id === "run-a")?.pendingAttachments?.count).toBe(1);
  });

  it("retires failed run A while B is selected and allows A to retry", async () => {
    const rig = deferredDelegate();
    let rejectUpload: (error: unknown) => void = () => undefined;
    rig.attachPending
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectUpload = reject; }))
      .mockResolvedValueOnce({ remaining: 0 });
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({ runs: pendingRuns(), selectedRunId: "run-a" }));

    host.receive({ type: "attachPending", runId: "run-a" });
    host.receive({ type: "selectRun", runId: "run-b" });
    rejectUpload(new Error("upload failed"));
    await flush();

    expect(host.posted).toContainEqual({ type: "pending-busy", runId: "run-a", busy: false });
    expect(host.posted).toContainEqual({ type: "attachment-error", text: "Attaching pending files failed: upload failed" });
    host.receive({ type: "selectRun", runId: "run-a" });
    host.receive({ type: "attachPending", runId: "run-a" });
    await flush();
    expect(rig.attachPending).toHaveBeenCalledTimes(2);
  });

  it("blocks confirmation while retrying files and accepts it after the retry finishes", async () => {
    const rig = deferredDelegate();
    let resolveUpload: (value: PendingAttachmentsResult) => void = () => undefined;
    rig.attachPending.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const { rig: host, publish } = surface(rig.delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel({ runs: pendingRuns(), selectedRunId: "run-a" }));
    host.receive({ type: "attachPending", runId: "run-a" });
    host.receive({ type: "confirm", runId: "run-a", request: { mode: "append", executionKey: "CALC-9" }, attachments: [] });
    expect(host.posted).not.toContainEqual({ type: "publish-busy", busy: true });
    expect(host.posted.filter((message) => message.type === "pending-busy").at(-1)).toEqual({
      type: "pending-busy", runId: "run-a", busy: true,
    });
    resolveUpload({ remaining: 1 });
    await flush();
    expect(host.posted).toContainEqual({ type: "pending-result", runId: "run-a", remaining: 1 });
    expect(host.posted.filter((message) => message.type === "pending-busy").at(-1)).toEqual({
      type: "pending-busy", runId: "run-a", busy: false,
    });
    host.receive({ type: "confirm", runId: "run-a", request: { mode: "append", executionKey: "CALC-9" }, attachments: [] });
    await expect(first).resolves.toMatchObject({ runId: "run-a" });
  });

  it("retires an admitted upload after the publish surface settles", async () => {
    const rig = deferredDelegate();
    let resolveUpload: (value: PendingAttachmentsResult) => void = () => undefined;
    rig.attachPending.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const { rig: host, publish } = surface(rig.delegate);
    const flow = publish.beginFlow();
    const first = flow.present(makeModel({ runs: pendingRuns(), selectedRunId: "run-a" }));
    host.receive({ type: "attachPending", runId: "run-a" });
    host.receive({ type: "confirm", runId: "run-a", request: { mode: "append", executionKey: "CALC-9" }, attachments: [] });
    host.receive({ type: "cancel" });
    await expect(first).resolves.toBeUndefined();
    expect(flow.markSettled()).toBe(true);

    resolveUpload({ remaining: 0 });
    await flush();

    expect(host.posted.filter((message) => message.type === "pending-result")).toHaveLength(0);
    expect(host.posted.filter((message) => message.type === "pending-busy").at(-1)).toEqual({
      type: "pending-busy", runId: "run-a", busy: false,
    });
  });

  // The picked files and the retried banner are dialog state the host owns; a re-hydration that replayed
  // the present-time model would drop them and let the user publish without evidence they chose.
  it("carries the browsed files into what a re-hydration replays", async () => {
    const rig = deferredDelegate();
    rig.browseResult = [{ path: "/ws/trace.zip", name: "trace.zip", size: 2048 }];
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel());

    host.receive({ type: "browse" });
    await flush();
    publish.rehydrate();

    const replayed = host.posted.filter((m) => m.type === "model").at(-1) as unknown as { model: PublishDialogModel };
    expect(replayed.model.attachments.suggestions).toEqual([{ path: "/ws/trace.zip", name: "trace.zip", size: 2048 }]);
  });

  it("carries the retried pending count into what a re-hydration replays, dropping the banner at zero", async () => {
    const rig = deferredDelegate();
    rig.pendingResult = { remaining: 1 };
    const { rig: host, publish } = surface(rig.delegate);
    void publish.beginFlow().present(makeModel({ runs: [runOption({ pendingAttachments: { target: "XNP-9", count: 2 } })] }));

    host.receive({ type: "attachPending", runId: "run-1" });
    await flush();
    publish.rehydrate();
    const retried = host.posted.filter((m) => m.type === "model").at(-1) as unknown as { model: PublishDialogModel };
    expect(retried.model.runs[0]!.pendingAttachments).toEqual({ target: "XNP-9", count: 1 });

    rig.pendingResult = { remaining: 0 };
    host.receive({ type: "attachPending", runId: "run-1" });
    await flush();
    publish.rehydrate();

    const cleared = host.posted.filter((m) => m.type === "model").at(-1) as unknown as { model: PublishDialogModel };
    expect(cleared.model.runs[0]!.pendingAttachments).toBeUndefined();
  });

  it("drops an attach-pending response that resolves after the surface settled", async () => {
    const rig = deferredDelegate();
    let resolvePending: (value: PendingAttachmentsResult) => void = () => undefined;
    rig.attachPending.mockImplementation(
      () => new Promise<PendingAttachmentsResult>((resolve) => { resolvePending = resolve; })
    );
    const { rig: host, publish } = surface(rig.delegate);
    const promise = publish.beginFlow().present(makeModel({ runs: [runOption({ pendingAttachments: { target: "XNP-9", count: 1 } })] }));

    host.receive({ type: "attachPending", runId: "run-1" });
    host.dispose();
    await expect(promise).resolves.toBeUndefined();

    resolvePending({ remaining: 0 });
    await flush();

    expect(host.posted.filter((m) => m.type === "pending-result")).toHaveLength(0);
  });
});
