import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { Logger } from "../../utils/logger";
import { TraceabilityViewProvider } from "../../traceability/traceability-view-provider";
import type { TraceabilityModel, TraceabilitySnapshot } from "../../traceability/traceability-model";
import { TRACEABILITY_VIEW_PROTOCOL_VERSION } from "../../webview/traceability-view-protocol";
import type { OrganizationCapability, RemoteTestSet } from "../../traceability/contracts";

const snapshot: TraceabilitySnapshot = {
  links: [{ testKey: "CALC-1", scenario: { filePath: "/workspace/a.feature", line: 1, name: "😀 scenario", kind: "scenario" }, reqKeys: [] }],
  untraced: [], orphans: [], stale: false, completeProjects: [], errors: [],
};

function view(posts: unknown[], receive: { current: (message: unknown) => void }, post: (message: unknown) => Promise<boolean> = () => Promise.resolve(true)): vscode.WebviewView {
  const webview = {
    options: undefined,
    html: "",
    cspSource: "vscode-webview://traceability",
    asWebviewUri: (uri: vscode.Uri) => uri,
    postMessage: vi.fn(async (message: unknown) => { posts.push(message); return post(message); }),
    onDidReceiveMessage: (listener: (message: unknown) => void) => { receive.current = listener; return { dispose: () => undefined }; },
  };
  return { webview, visible: true, onDidChangeVisibility: () => ({ dispose: () => undefined }), onDidDispose: () => ({ dispose: () => undefined }) } as unknown as vscode.WebviewView;
}

function visibilityView(posts: unknown[], receive: { current: (message: unknown) => void }, post: (message: unknown) => Promise<boolean> = () => Promise.resolve(true)): { view: vscode.WebviewView; setVisible(value: boolean): void; dispose(): void } {
  let visible = true;
  const visibility = new vscode.EventEmitter<void>();
  const disposal = new vscode.EventEmitter<void>();
  const webview = {
    options: undefined,
    html: "",
    cspSource: "vscode-webview://traceability",
    asWebviewUri: (uri: vscode.Uri) => uri,
    postMessage: vi.fn(async (message: unknown) => { posts.push(message); return post(message); }),
    onDidReceiveMessage: (listener: (message: unknown) => void) => { receive.current = listener; return { dispose: () => undefined }; },
  };
  return {
    view: {
      webview,
      get visible() { return visible; },
      onDidChangeVisibility: visibility.event,
      onDidDispose: disposal.event,
    } as unknown as vscode.WebviewView,
    setVisible: (value) => { visible = value; visibility.fire(); },
    dispose: () => disposal.fire(),
  };
}

async function settleTransfer(provider: TraceabilityViewProvider): Promise<void> {
  let transfer: Promise<void> | undefined;
  do {
    transfer = (provider as unknown as { transfer: Promise<void> | undefined }).transfer;
    await transfer;
  } while (transfer !== (provider as unknown as { transfer: Promise<void> | undefined }).transfer);
}

function begins(posts: readonly unknown[]): string[] {
  return posts.map((message) => (message as { body: { type: string; state?: string } }).body)
    .filter((body) => body.type === "begin")
    .map((body) => body.state ?? "");
}

function chunkRows(posts: readonly unknown[]): { label: string }[] {
  return posts.map((message) => (message as { body: { type: string; rows?: { label: string }[] } }).body)
    .filter((body) => body.type === "chunk")
    .flatMap((body) => body.rows ?? []);
}

function signal(): { readonly settled: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  return { settled: new Promise<void>((done) => { resolve = done; }), resolve: () => resolve() };
}

const completeSet = (key: string, summary?: string): RemoteTestSet => ({
  key, issueId: key, ...(summary ? { summary } : {}), members: [{ key: "CALC-1", ...(summary ? { summary } : {}) }],
  remoteMemberCount: 1, membershipComplete: true, truncated: false, errors: [],
});

function organization(
  refreshTestSet: OrganizationCapability["refreshTestSet"],
  testSets: () => readonly RemoteTestSet[] = () => [completeSet("CALC-10"), completeSet("CALC-20")],
  onDidChange: OrganizationCapability["onDidChange"] = () => ({ dispose: () => undefined })
): OrganizationCapability {
  return {
    onDidChange,
    snapshot: () => ({
      repositories: [], stale: false,
      omittedTestSetProjectCount: 0, omittedRepositoryProjectCount: 0,
      testSetProjects: [{ projectKey: "CALC", testSets: testSets(), complete: true, truncated: false, errors: [] }],
    }),
    sync: () => Promise.resolve(), refreshTestSet,
  };
}

describe("TraceabilityViewProvider", () => {
  it("retains the new preview when a superseded refresh finishes before its change event", async () => {
    const changed = new vscode.EventEmitter<void>();
    let finish!: () => void;
    const wait = new Promise<void>(resolve => {finish = resolve;});
    const refresh = async (key: string, signal?: AbortSignal) => {
      if (key === "CALC-10") {
        await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
      } else {
        await wait;
        changed.fire();
      }
      return { status: "complete" as const, testSet: completeSet(key) };
    };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ snapshot, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel,
      "Xray", "test", organization(refresh, undefined, changed.event));
    const preview = provider as unknown as {
      previewOrganizationRun(node: unknown): Promise<void>;
      pendingPreview?: { selection: { testSetKey?: string } };
    };
    const run = (key: string) => preview.previewOrganizationRun({ kind: "testSet", testSetKey: key, testKey: key });
    try {
      const first = run("CALC-10");
      const second = run("CALC-20");
      await first;
      finish();
      await second;
      expect(preview.pendingPreview?.selection.testSetKey).toBe("CALC-20");
    } finally {
      provider.dispose();
      changed.dispose();
    }
  });

  it("lets a fast newer preview supersede and abort a slow first refresh", async () => {
    let firstSignal: AbortSignal | undefined;
    const refresh = vi.fn((key: string, operationSignal?: AbortSignal) => {
      if (key === "CALC-10") {
        firstSignal = operationSignal;
        return new Promise<never>((_resolve, reject) => operationSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      return Promise.resolve({ status: "complete" as const, testSet: completeSet(key) });
    });
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test", organization(refresh));
    const runPreview = (key: string): Promise<void> => (provider as unknown as { previewOrganizationRun(node: unknown): Promise<void> })
      .previewOrganizationRun({ kind: "testSet", testSetKey: key, testKey: key });

    const first = runPreview("CALC-10");
    await vi.waitFor(() => expect(firstSignal).toBeDefined());
    await runPreview("CALC-20");
    await first;

    expect(firstSignal?.aborted).toBe(true);
    expect((provider as unknown as { pendingPreview?: { selection: { testSetKey?: string } } }).pendingPreview?.selection.testSetKey).toBe("CALC-20");
    provider.dispose();
  });

  it("aborts an exact-membership refresh on invalidation and disposal", async () => {
    const changes = new vscode.EventEmitter<void>();
    const signals: AbortSignal[] = [];
    const refresh = vi.fn((_key: string, operationSignal?: AbortSignal) => {
      if (operationSignal) {signals.push(operationSignal);}
      return new Promise<never>((_resolve, reject) => operationSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test", organization(refresh));
    const run = (): Promise<void> => (provider as unknown as { previewOrganizationRun(node: unknown): Promise<void> })
      .previewOrganizationRun({ kind: "testSet", testSetKey: "CALC-10", testKey: "CALC-10" });

    const invalidated = run();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    changes.fire();
    await invalidated;
    expect(signals[0]?.aborted).toBe(true);

    const disposed = run();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    provider.dispose();
    await disposed;
    expect(signals[1]?.aborted).toBe(true);
  });

  it("connects cancellable membership progress to the provider refresh signal", async () => {
    let cancel = (): void => undefined;
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => Promise.resolve(task(
      { report: () => undefined },
      { isCancellationRequested: false, onCancellationRequested: (listener) => {cancel = () => listener(undefined); return { dispose: () => undefined };} } as vscode.CancellationToken
    )));
    let refreshSignal: AbortSignal | undefined;
    const refresh = vi.fn((_key: string, operationSignal?: AbortSignal) => {
      refreshSignal = operationSignal;
      return new Promise<never>((_resolve, reject) => operationSignal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    });
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test", organization(refresh));

    const pending = (provider as unknown as { previewOrganizationRun(node: unknown): Promise<void> })
      .previewOrganizationRun({ kind: "testSet", testSetKey: "CALC-10", testKey: "CALC-10" });
    await vi.waitFor(() => expect(refreshSignal).toBeDefined());
    cancel();
    await pending;

    expect(refreshSignal?.aborted).toBe(true);
    expect((provider as unknown as { pendingPreview?: unknown }).pendingPreview).toBeUndefined();
    provider.dispose();
    vi.restoreAllMocks();
  });

  it("rebuilds the Test Set row from the change its own exact refresh suppressed", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const changed = new vscode.EventEmitter<void>();
    const refreshed: RemoteTestSet = {
      ...completeSet("CALC-10"), members: [{ key: "CALC-1" }, { key: "CALC-9" }], remoteMemberCount: 2,
    };
    let sets: readonly RemoteTestSet[] = [completeSet("CALC-10")];
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach(
      { get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel,
      "Xray", "test",
      organization(() => { sets = [refreshed]; changed.fire(); return Promise.resolve({ status: "complete", testSet: refreshed }); }, () => sets, changed.event)
    );
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const rowsFor = (label: string): Array<{ description?: string }> => posts
      .filter((message) => (message as { body: { type: string } }).body.type === "chunk")
      .flatMap((message) => (message as { body: { rows: Array<{ label: string; description?: string }> } }).body.rows)
      .filter((row) => row.label === label);
    expect(rowsFor("CALC-10").at(-1)?.description).toContain("1 remote member · 1 runnable locally · 0 remote only");

    await (provider as unknown as { previewOrganizationRun(node: unknown): Promise<void> })
      .previewOrganizationRun({ kind: "testSet", testSetKey: "CALC-10", testKey: "CALC-10" });
    await settleTransfer(provider);

    expect(rowsFor("CALC-10").at(-1)?.description).toContain("2 remote members · 1 runnable locally · 1 remote only");
    expect(posts.map((message) => (message as { body: { type: string } }).body.type).at(-1)).toBe("preview");
    provider.dispose();
  });

  it("clips long preview content and delivers it within the protocol byte budget", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const long = "x".repeat(20_000);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test", organization(() => Promise.resolve({ status: "complete", testSet: completeSet("CALC-10", long) })));
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);

    await (provider as unknown as { previewOrganizationRun(node: unknown): Promise<void> })
      .previewOrganizationRun({ kind: "testSet", testSetKey: "CALC-10", testKey: "CALC-10" });
    await settleTransfer(provider);
    const preview = [...posts].reverse().find((message) => (message as { body: { type: string } }).body.type === "preview") as { body: { preview: { title: string; members: Array<{ label: string }> } } };

    expect(preview.body.preview.title.length).toBeLessThanOrEqual(1_024);
    expect(preview.body.preview.members[0]?.label.length).toBeLessThanOrEqual(1_024);
    expect(new TextEncoder().encode(JSON.stringify(preview)).length).toBeLessThan(512 * 1_024);
    provider.dispose();
  });

  it("coalesces hidden updates and focus until the retained view becomes visible", async () => {
    const changes = new vscode.EventEmitter<void>();
    let current = snapshot;
    let reads = 0;
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const controlled = visibilityView(posts, receive);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { reads++; return current; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    expect(reads).toBe(0);
    provider.resolveWebviewView(controlled.view);
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const before = posts.length;
    const readsPerBuild = reads;

    controlled.setVisible(false);
    current = { ...snapshot, links: [{ ...snapshot.links[0]!, scenario: { ...snapshot.links[0]!.scenario, name: "first hidden" } }] };
    changes.fire();
    current = { ...snapshot, links: [{ ...snapshot.links[0]!, scenario: { ...snapshot.links[0]!.scenario, name: "latest hidden" } }] };
    changes.fire();
    provider.focusFilter();
    await settleTransfer(provider);
    expect(posts).toHaveLength(before);
    expect(reads).toBe(readsPerBuild);

    controlled.setVisible(true);
    await settleTransfer(provider);
    expect(reads).toBe(readsPerBuild * 2);
    expect(provider.currentProjection.labels).toContain("latest hidden");
    const replay = posts.slice(before).map((message) => (message as { body: { type: string; rows?: Array<{ label: string }> } }).body);
    expect(replay.map((body) => body.type)).toEqual(["begin", "chunk", "end", "focus-filter"]);
    expect(replay.find((body) => body.type === "chunk")?.rows?.some((row) => row.label === "latest hidden")).toBe(true);
  });

  it.each([
    ["false", () => Promise.resolve(false)],
    ["rejection", () => Promise.reject(new Error("hidden post failed"))],
    ["acknowledged", () => Promise.resolve(true)],
  ])("replays the latest generation after a %s chunk delivery during visibility loss", async (_kind, failed) => {
    const large: TraceabilitySnapshot = { ...snapshot, links: Array.from({ length: 300 }, (_, index) => ({
      ...snapshot.links[0]!, testKey: `CALC-${index}`, scenario: { ...snapshot.links[0]!.scenario, line: index + 1, name: `Scenario ${index}` },
    })) };
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    let hidden = false;
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return large; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    const controlled = visibilityView(posts, receive, (message) => {
      if (!hidden && (message as { body: { type: string } }).body.type === "chunk") {
        hidden = true;
        controlled.setVisible(false);
        return failed();
      }
      return Promise.resolve(true);
    });
    provider.resolveWebviewView(controlled.view);
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    expect(posts.map((message) => (message as { body: { type: string } }).body.type)).toEqual(["begin", "chunk"]);
    expect((provider as unknown as { deliveryFailed: boolean }).deliveryFailed).toBe(false);

    controlled.setVisible(true);
    await settleTransfer(provider);
    const bodies = posts.map((message) => (message as { body: { generation: number; type: string } }).body);
    const latest = Math.max(...bodies.map((body) => body.generation));
    expect(bodies.filter((body) => body.generation === latest).slice(-5).map((body) => body.type)).toEqual(["begin", "chunk", "chunk", "chunk", "end"]);
  });

  it("finishes the queued generation when visibility returns before an interrupted chunk acknowledges", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    let interrupt = true;
    const controlled = visibilityView(posts, receive, message => {
      if (interrupt && (message as { body: { type: string } }).body.type === "chunk") {
        interrupt = false;
        controlled.setVisible(false);
        controlled.setVisible(true);
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    });
    provider.resolveWebviewView(controlled.view);
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: controlled.view.webview.html.match(/data-session="([^"]+)"/)![1],
      revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const bodies = posts.map(message => (message as { body: { type: string } }).body.type);
    expect(bodies).toEqual(["begin", "chunk", "begin", "chunk", "end"]);
    expect(chunkRows(posts).map(row => row.label)).toContain("😀 scenario");
    expect(provider.clientReady).toBe(true);
    provider.dispose();
  });

  it("ignores stale visibility and disposal events", async () => {
    const changes = new vscode.EventEmitter<void>();
    const firstPosts: unknown[] = [];
    const secondPosts: unknown[] = [];
    const firstReceive = { current: (_message: unknown) => undefined };
    const secondReceive = { current: (_message: unknown) => undefined };
    const first = visibilityView(firstPosts, firstReceive);
    const second = visibilityView(secondPosts, secondReceive);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(first.view);
    const firstSession = (provider as unknown as { session: string }).session;
    firstReceive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: firstSession, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    provider.resolveWebviewView(second.view);
    const secondSession = (provider as unknown as { session: string }).session;
    secondReceive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: secondSession, revision: 0, surface: "traceability", body: { type: "ready" } });
    changes.fire();
    await settleTransfer(provider);
    const before = secondPosts.length;
    first.setVisible(false);
    first.dispose();
    await settleTransfer(provider);
    expect(secondPosts).toHaveLength(before);
  });

  it("renders only after ready, then sends one atomic generation and ignores a healthy duplicate ready", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    expect(posts).toEqual([]);
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: (provider as unknown as { session: string }).session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const types = posts.map((message) => (message as { body: { type: string } }).body.type);
    expect(types).toEqual(["begin", "chunk", "end"]);
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: (provider as unknown as { session: string }).session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    expect(posts).toHaveLength(3);
  });

  it("renders the production document and forwards ready, transfer, and filter focus through one WebviewView", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    const signals: string[] = [];
    provider.onDidReceiveClientSignal((signal) => signals.push(signal));
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    const resolved = view(posts, receive);
    provider.resolveWebviewView(resolved);
    expect(resolved.webview.html).toContain('src="file:///dist/traceability-view.js"');
    expect(resolved.webview.html).toContain('href="file:///dist/codicon.css"');
    expect(resolved.webview.html).toContain("font-src vscode-webview://traceability");
    expect(resolved.webview.html).toContain("Content-Security-Policy");
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    provider.focusFilter();
    await settleTransfer(provider);
    expect(posts.map((message) => (message as { body: { type: string } }).body.type)).toEqual(["begin", "chunk", "end", "focus-filter"]);
    const focused = posts.at(-1) as { body: { generation: number } };
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: (provider as unknown as { revision: number }).revision, surface: "traceability", body: { type: "focused", generation: focused.body.generation } });
    expect(provider.acknowledgedFocusCount).toBe(1);
    expect(signals).toEqual(["ready", "focused"]);
  });

  it.each([
    ["false", () => Promise.resolve(false)],
    ["rejection", () => Promise.reject(new Error("post failed"))],
  ])("does not advance or retry after a %s post until one recovery ready", async (_kind, failed) => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive, failed));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    expect((provider as unknown as { revision: number }).revision).toBe(0);
    expect((provider as unknown as { deliveryFailed: boolean }).deliveryFailed).toBe(true);
    const failedPosts = posts.length;
    await settleTransfer(provider);
    expect(posts).toHaveLength(failedPosts);
    const recovered: unknown[] = [];
    provider.resolveWebviewView(view(recovered, receive));
    const newSession = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: newSession, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    expect(recovered.map((message) => (message as { body: { type: string } }).body.type)).toEqual(["begin", "chunk", "end"]);
  });

  it("coalesces identical grouping, connection, and indicator values", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const before = posts.length;
    provider.setGrouping("test");
    provider.setConnected(true);
    provider.setConnectionIndicator({ state: "ok", label: "site", message: "detail", sync: { syncedAt: 1, stale: false } });
    await settleTransfer(provider);
    const afterChange = posts.length;
    provider.setConnectionIndicator({ state: "ok", label: "site", message: "detail", sync: { syncedAt: 1, stale: false } });
    await settleTransfer(provider);
    expect(afterChange).toBeGreaterThan(before);
    expect(posts).toHaveLength(afterChange);
  });

  it("posts only one focus message for an idle ready view, without replaying a large projection", async () => {
    const large: TraceabilitySnapshot = {
      ...snapshot,
      links: Array.from({ length: 10_001 }, (_, index) => ({
        ...snapshot.links[0]!,
        testKey: `CALC-${index}`,
        scenario: { ...snapshot.links[0]!.scenario, line: index + 1, name: `Scenario ${index}` },
      })),
    };
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return large; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const before = posts.length;
    const generation = (provider as unknown as { generation: number }).generation;
    expect(posts.at(-1)).toMatchObject({ body: { type: "end", generation } });
    provider.focusFilter();
    await settleTransfer(provider);
    expect(posts).toHaveLength(before + 1);
    expect(posts.at(-1)).toMatchObject({ body: { type: "focus-filter", generation } });
  });

  it("coalesces focus behind an active transfer and admits one retry only after an external invalidation", async () => {
    const changes = new vscode.EventEmitter<void>();
    const large: TraceabilitySnapshot = { ...snapshot, links: Array.from({ length: 300 }, (_, index) => ({
      ...snapshot.links[0]!, testKey: `CALC-${index}`, scenario: { ...snapshot.links[0]!.scenario, line: index + 1, name: `Scenario ${index}` },
    })) };
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    let release: (() => void) | undefined;
    const held = new Promise<boolean>((resolve) => { release = () => resolve(true); });
    const entered = signal();
    let hold = true;
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return large; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive, (message) => {
      const type = (message as { body: { type: string } }).body.type;
      if (type === "chunk" && hold) { hold = false; entered.resolve(); return held; }
      return Promise.resolve(true);
    }));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await entered.settled;
    provider.focusFilter();
    provider.focusFilter();
    release!();
    await settleTransfer(provider);
    expect(posts.filter((message) => (message as { body: { type: string } }).body.type === "focus-filter")).toHaveLength(1);

    const failedPosts: unknown[] = [];
    let fail = true;
    const failedReceive = { current: (_message: unknown) => undefined };
    const failedProvider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    failedProvider.attach({ get snapshot(): TraceabilitySnapshot { return large; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    failedProvider.setConnected(true);
    failedProvider.resolveWebviewView(view(failedPosts, failedReceive, () => Promise.resolve(!fail)));
    const failedSession = (failedProvider as unknown as { session: string }).session;
    failedReceive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: failedSession, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(failedProvider);
    const beforeRetry = failedPosts.length;
    changes.fire();
    failedProvider.focusFilter();
    await settleTransfer(failedProvider);
    expect(failedPosts).toHaveLength(beforeRetry + 1);
    fail = false;
    changes.fire();
    await settleTransfer(failedProvider);
    expect(failedPosts.slice(beforeRetry).some((message) => (message as { body: { type: string } }).body.type === "end")).toBe(true);
  });

  it.each([
    ["false", (resolve: (sent: boolean) => void, _reject: (error: Error) => void) => resolve(false)],
    ["rejection", (_resolve: (sent: boolean) => void, reject: (error: Error) => void) => reject(new Error("post failed"))],
  ])("does not let a stale %s post strand a newer queued generation", async (_kind, settle) => {
    const changes = new vscode.EventEmitter<void>();
    let current = snapshot;
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    let settleFirst: (() => void) | undefined;
    const entered = signal();
    let first = true;
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return current; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive, (message) => {
      if (first && (message as { body: { type: string } }).body.type === "begin") {
        first = false;
        entered.resolve();
        return new Promise<boolean>((resolve, reject) => { settleFirst = () => settle(resolve, reject); });
      }
      return Promise.resolve(true);
    }));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await entered.settled;

    current = { ...snapshot, links: [{ ...snapshot.links[0]!, scenario: { ...snapshot.links[0]!.scenario, name: "Latest scenario" } }] };
    changes.fire();
    settleFirst!();
    await settleTransfer(provider);

    const bodies = posts.map((message) => (message as { body: { generation: number; rows?: Array<{ label: string }>; type: string } }).body);
    const latest = Math.max(...bodies.map((body) => body.generation));
    expect(bodies.filter((body) => body.generation === latest).map((body) => body.type)).toEqual(["begin", "chunk", "end"]);
    expect(bodies.find((body) => body.generation === latest && body.type === "chunk")?.rows?.map((row) => row.label)).toContain("Latest scenario");
    expect((provider as unknown as { deliveryFailed: boolean }).deliveryFailed).toBe(false);
  });

  it.each([
    ["false", (resolve: (sent: boolean) => void, _reject: (error: Error) => void) => resolve(false)],
    ["rejection", (_resolve: (sent: boolean) => void, reject: (error: Error) => void) => reject(new Error("focus failed"))],
  ])("does not let a stale focus-filter %s strand a newer queued generation", async (_kind, settle) => {
    const changes = new vscode.EventEmitter<void>();
    let current = snapshot;
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    let settleFocus: (() => void) | undefined;
    let holdFocus = true;
    const entered = signal();
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return current; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive, (message) => {
      if (holdFocus && (message as { body: { type: string } }).body.type === "focus-filter") {
        holdFocus = false;
        entered.resolve();
        return new Promise<boolean>((resolve, reject) => { settleFocus = () => settle(resolve, reject); });
      }
      return Promise.resolve(true);
    }));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);

    provider.focusFilter();
    await entered.settled;
    current = { ...snapshot, links: [{ ...snapshot.links[0]!, scenario: { ...snapshot.links[0]!.scenario, name: "Focus recovery scenario" } }] };
    changes.fire();
    settleFocus!();
    await settleTransfer(provider);

    const bodies = posts.map((message) => (message as { body: { generation: number; rows?: Array<{ label: string }>; type: string } }).body);
    const latest = Math.max(...bodies.map((body) => body.generation));
    expect(bodies.filter((body) => body.generation === latest).map((body) => body.type)).toEqual(["begin", "chunk", "end", "focus-filter"]);
    expect(bodies.find((body) => body.generation === latest && body.type === "chunk")?.rows?.map((row) => row.label)).toContain("Focus recovery scenario");
    expect((provider as unknown as { deliveryFailed: boolean }).deliveryFailed).toBe(false);
  });

  it("detaches the old model subscription and keeps focus requests coalesced", () => {
    const first = new vscode.EventEmitter<void>();
    const second = new vscode.EventEmitter<void>();
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: first.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: second.event } as unknown as TraceabilityModel, "Xray", "test");
    const generation = (provider as unknown as { generation: number }).generation;
    first.fire();
    expect((provider as unknown as { generation: number }).generation).toBe(generation);
    second.fire();
    expect((provider as unknown as { generation: number }).generation).toBe(generation + 1);
    provider.focusFilter();
    provider.focusFilter();
    expect((provider as unknown as { focusRequested: boolean }).focusRequested).toBe(true);
    provider.detach();
    const detached = (provider as unknown as { generation: number }).generation;
    second.fire();
    expect((provider as unknown as { generation: number }).generation).toBe(detached);
  });

  it.each([300, 1])("supersedes an in-flight %i-scenario generation without ending or admitting it", async count => {
    const changes = new vscode.EventEmitter<void>();
    const large: TraceabilitySnapshot = { ...snapshot, links: Array.from({ length: count }, (_, index) => ({
      ...snapshot.links[0]!, testKey: `CALC-${index}`, scenario: { ...snapshot.links[0]!.scenario, line: index + 1, name: `Scenario ${index}` },
    })) };
    let release: (() => void) | undefined;
    const held = new Promise<boolean>((resolve) => { release = () => resolve(true); });
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    let heldOnce = false;
    const entered = signal();
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return large; }, onDidChange: changes.event } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive, (message) => {
      const body = (message as { body: { type: string } }).body;
      if (body.type === "chunk" && !heldOnce) { heldOnce = true; entered.resolve(); return held; }
      return Promise.resolve(true);
    }));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await entered.settled;
    changes.fire();
    release!();
    await settleTransfer(provider);
    const bodies = posts.map((message) => (message as { body: { generation?: number; type: string; rows?: unknown[] } }).body);
    const old = bodies.filter((body) => body.generation === 2);
    expect(old.some((body) => body.type === "end")).toBe(false);
    const latest = Math.max(...bodies.map((body) => body.generation ?? 0));
    expect(bodies.filter((body) => body.generation === latest && body.type === "end")).toHaveLength(1);
    expect(bodies.filter((body) => body.type === "chunk").every((body) => (body.rows?.length ?? 0) <= 256)).toBe(true);
  });

  it("admits only current advertised actions and deduplicates run selection nodes", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const chunk = posts.find((message) => (message as { body: { type: string } }).body.type === "chunk") as { body: { generation: number; rows: Array<{ id: string }> } };
    const target = chunk.body.rows.find((candidate) => candidate.id.includes("scenario")) ?? chunk.body.rows[0]!;
    const revision = (provider as unknown as { revision: number }).revision;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: target.id, action: "run", selection: [target.id, target.id] } });
    await Promise.resolve();
    expect(execute).toHaveBeenCalledWith("playwrightBddRunner.traceability.runAndPublish", expect.anything(), [expect.anything()]);
    const calls = execute.mock.calls.length;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: "foreign", revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: target.id, action: "run", selection: [] } });
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation - 1, id: target.id, action: "run", selection: [] } });
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: target.id, action: "unknown", selection: [] } });
    expect(execute).toHaveBeenCalledTimes(calls);
    execute.mockRestore();
  });

  it("rejects unknown targets and any unknown selected id before dispatch", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const chunk = posts.find((message) => (message as { body: { type: string } }).body.type === "chunk") as { body: { generation: number; rows: Array<{ id: string }> } };
    const target = chunk.body.rows.find((candidate) => candidate.id.includes("scenario")) ?? chunk.body.rows[0]!;
    const revision = (provider as unknown as { revision: number }).revision;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: "unknown", action: "run", selection: [] } });
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: target.id, action: "run", selection: [target.id, "unknown"] } });
    await Promise.resolve();
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });

  it("replays the latest generation on one same-document ready after a failed post", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    let fail = true;
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive, () => Promise.resolve(!fail)));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const failed = posts.length;
    fail = false;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    expect(posts.length).toBeGreaterThan(failed);
    expect(posts.slice(-3).map((message) => (message as { body: { type: string } }).body.type)).toEqual(["begin", "chunk", "end"]);
  });

  it("dispatches every advertised projection action through registered command seams", async () => {
    const value: TraceabilitySnapshot = {
      ...snapshot,
      untraced: [{ scenario: { filePath: "/workspace/new.feature", line: 8, name: "Unlinked checkout", kind: "scenario" }, reqKeys: [] }],
      orphans: [{ testKey: "CALC-9", meta: { key: "CALC-9", summary: "Unused" } }], completeProjects: ["CALC"],
    };
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return value; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.setConnectionIndicator({ state: "ok", label: "site", message: "detail" });
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const chunk = posts.find((message) => (message as { body: { type: string } }).body.type === "chunk") as { body: { generation: number; rows: Array<{ id: string; label: string; view: string; actions: Array<{ id: string }> }> } };
    // The connection row carries the sync-scope action, so it is pinned to every tab; the rest of the
    // workspace projection stays on the Workspace tab.
    expect(chunk.body.rows.find((row) => row.label === "Xray Cloud")?.view).toBe("all");
    expect(chunk.body.rows.find((row) => row.label === "Untraced scenarios")?.view).toBe("workspace");
    const revision = (provider as unknown as { revision: number }).revision;
    for (const candidate of chunk.body.rows) {
      for (const action of candidate.actions) {
        receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: candidate.id, action: action.id, selection: [candidate.id] } });
      }
    }
    await Promise.resolve();
    const commands = execute.mock.calls.map(([command]) => command);
    expect(commands).toContain("vscode.open");
    expect(commands).toContain("playwrightBddRunner.traceability.openIssue");
    expect(commands).toContain("playwrightBddRunner.traceability.copyKey");
    expect(commands).toContain("playwrightBddRunner.traceability.linkScenario");
    expect(commands).toContain("playwrightBddRunner.traceability.runAndPublish");
    expect(commands).toContain("playwrightBddRunner.traceability.connect");
    expect(commands).toContain("playwrightBddRunner.traceability.switchDefaultProject");
    expect(commands).toContain("playwrightBddRunner.traceability.selectSyncProjects");
    const open = execute.mock.calls.find(([command, target]) => command === "vscode.open"
      && (target as vscode.Uri).fsPath === "/workspace/a.feature")!;
    expect(open[1]).toMatchObject({ fsPath: "/workspace/a.feature" });
    expect(open[2]).toMatchObject({ selection: new vscode.Range(0, 0, 0, 0) });
    const untracedOpen = execute.mock.calls.find(([command, target]) => command === "vscode.open"
      && (target as vscode.Uri).fsPath === "/workspace/new.feature")!;
    expect(untracedOpen[2]).toMatchObject({ selection: new vscode.Range(7, 0, 7, 0) });
    execute.mockRestore();
  });

  it("dispatches disconnected and untrusted state actions through the current projection only", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const disconnected = posts.find((message) => (message as { body: { type: string } }).body.type === "chunk") as { body: { generation: number; rows: Array<{ id: string }> } };
    const revision = (provider as unknown as { revision: number }).revision;
    for (const action of ["connect", "hide"] as const) {
      receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: disconnected.body.generation, id: disconnected.body.rows[0]!.id, action, selection: [] } });
    }
    provider.setTrusted(false);
    await settleTransfer(provider);
    const untrusted = posts.filter((message) => (message as { body: { type: string } }).body.type === "chunk").at(-1) as { body: { generation: number; rows: Array<{ id: string }> } };
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: (provider as unknown as { revision: number }).revision, surface: "traceability", body: { type: "action", generation: untrusted.body.generation, id: untrusted.body.rows[0]!.id, action: "manage-trust", selection: [] } });
    await Promise.resolve();
    expect(execute.mock.calls.map(([command]) => command)).toEqual([
      "playwrightBddRunner.traceability.connect",
      "playwrightBddRunner.traceability.hidePanel",
      "workbench.trust.manage",
    ]);
    expect(execute.mock.calls.every((call) => call.length === 1)).toBe(true);
    execute.mockRestore();
  });

  it("posts an empty connected workspace as a ready tree led by the connection row", async () => {
    const empty: TraceabilitySnapshot = { ...snapshot, links: [] };
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return empty; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnectionIndicator({ state: "ok", label: "site", message: "detail" });
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const chunk = posts.find((message) => (message as { body: { type: string } }).body.type === "chunk") as { body: { rows: Array<{ label: string }> } };

    expect(begins(posts).at(-1)).toBe("ready");
    expect(chunk.body.rows.map((row) => row.label).slice(0, 2)).toEqual(["Xray Cloud", "No Xray-tagged scenarios found yet."]);
    provider.dispose();
  });

  it("posts the empty state while a connected workspace has no connection row yet", async () => {
    const empty: TraceabilitySnapshot = { ...snapshot, links: [] };
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot(): TraceabilitySnapshot { return empty; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);

    expect(begins(posts).at(-1)).toBe("empty");
    provider.dispose();
  });

  it("keeps the sync prompt when an attached capability cannot read its cache", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const logger = Logger.create();
    const warning = vi.spyOn(logger, "warn");
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), logger);
    const unreadable: OrganizationCapability = {
      ...organization(() => Promise.resolve({ status: "failed" })),
      snapshot: () => { throw new Error("cache unreadable"); },
    };
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test", unreadable);
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const labels = chunkRows(posts).map((row) => row.label);

    expect(labels).toContain("No complete Test Repository catalogue is cached. Sync Traceability to load it.");
    expect(labels.some((label) => label.includes("does not provide"))).toBe(false);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
    provider.dispose();
  });

  it("says nothing about absent capabilities before an adapter attaches", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);

    expect(begins(posts)).toEqual(["empty"]);
    expect(chunkRows(posts)).toEqual([]);
    provider.dispose();
  });

  it("contains one command rejection and leaves the current projection usable", async () => {
    const posts: unknown[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const logger = Logger.create();
    const warning = vi.spyOn(logger, "warn");
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const provider = new TraceabilityViewProvider(vscode.Uri.joinPath(vscode.Uri.file("/"), "dist"), logger);
    provider.attach({ get snapshot(): TraceabilitySnapshot { return snapshot; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel, "Xray", "test");
    provider.setConnected(true);
    provider.resolveWebviewView(view(posts, receive));
    const session = (provider as unknown as { session: string }).session;
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(provider);
    const chunk = posts.find((message) => (message as { body: { type: string } }).body.type === "chunk") as { body: { generation: number; rows: Array<{ id: string }> } };
    const target = chunk.body.rows.find((candidate) => candidate.id.includes("scenario")) ?? chunk.body.rows[0]!;
    const revision = (provider as unknown as { revision: number }).revision;
    const action = { version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body: { type: "action", generation: chunk.body.generation, id: target.id, action: "open", selection: [] } };
    receive.current(action);
    await Promise.resolve();
    receive.current(action);
    await Promise.resolve();
    expect(warning).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(2);
    execute.mockRestore();
    warning.mockRestore();
  });
});

describe("TraceabilityViewProvider preview delivery", () => {
  async function ready(
    refresh: OrganizationCapability["refreshTestSet"] = key => Promise.resolve({ status: "complete", testSet: completeSet(key) }),
    post: (message: unknown) => Promise<boolean> = () => Promise.resolve(true),
    value = snapshot,
    changed: OrganizationCapability["onDidChange"] = () => ({ dispose: () => undefined })
  ) {
    const posts: import("../../webview/traceability-view-protocol").TraceabilityEnvelope<import("../../webview/traceability-view-protocol").TraceabilityHostBody>[] = [];
    const receive = { current: (_message: unknown) => undefined };
    const provider = new TraceabilityViewProvider(vscode.Uri.file("/dist"), Logger.create());
    provider.attach({ get snapshot() { return value; }, onDidChange: () => ({ dispose: () => undefined }) } as unknown as TraceabilityModel,
      "Xray", "test", organization(refresh, undefined, changed));
    provider.setConnected(true);
    const controlled = visibilityView(posts, receive, post);
    provider.resolveWebviewView(controlled.view);
    const session = controlled.view.webview.html.match(/data-session="([^"]+)"/)![1]!;
    const send = (body: import("../../webview/traceability-view-protocol").TraceabilityClientBody, revision = posts.at(-1)?.revision ?? 0) => {
      receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session, revision, surface: "traceability", body });
    };
    send({ type: "ready" });
    await settleTransfer(provider);
    const requestPreview = () => {
      const chunk = posts.find(message => message.body.type === "chunk")!;
      if (chunk.body.type !== "chunk") { throw new Error("missing rows"); }
      const row = chunk.body.rows.find(item => item.label.startsWith("CALC-10") && item.actions.some(action => action.id === "preview-run"))!;
      send({ type: "action", generation: chunk.body.generation, id: row.id, action: "preview-run", selection: [] });
    };
    const preview = async () => {
      requestPreview();
      await vi.waitFor(() => expect(posts.some(message => message.body.type === "preview")).toBe(true));
      await settleTransfer(provider);
      return posts.find(message => message.body.type === "preview")!;
    };
    return { provider, posts, send, preview, requestPreview, controlled };
  }

  it.each(["focus-filter", "preview"] as const)("retries an interrupted %s when the retained view becomes visible", async type => {
    let interrupt = true;
    const changed = new vscode.EventEmitter<void>();
    const h = await ready(undefined, message => {
      if (interrupt && (message as { body: { type: string } }).body.type === type) {
        interrupt = false;
        controlled.setVisible(false);
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    }, snapshot, changed.event);
    const controlled: ReturnType<typeof visibilityView> = h.controlled;
    try {
      if (type === "preview") {await h.preview();}
      else {h.provider.focusFilter(); await settleTransfer(h.provider);}
      const attempts = () => h.posts.filter(message => message.body.type === type);
      expect(attempts()).toHaveLength(1);
      expect(controlled.view.visible).toBe(false);
      controlled.setVisible(true);
      await settleTransfer(h.provider);
      expect(attempts()).toHaveLength(2);
      expect(h.provider.currentProjection.labels).toContain("😀 scenario");
      const last = attempts().at(-1)!.body;
      if (last.type === "preview") {
        expect(last.preview.title).toContain("CALC-10");
        expect(last.preview.runnable).toBe(1);
      }
      changed.fire();
      await settleTransfer(h.provider);
    } finally {h.provider.dispose(); changed.dispose();}
  });

  it.each(["incomplete", "failed"] as const)("does not offer an organization run after a %s exact refresh", async status => {
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const execute = vi.spyOn(vscode.commands, "executeCommand");
    const h = await ready(() => Promise.resolve({ status }));
    try {
      h.requestPreview();
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("Test Set membership could not be refreshed completely. Nothing was run."));
      expect(h.posts.some(message => message.body.type === "preview")).toBe(false);
      expect(execute).not.toHaveBeenCalled();
    } finally {h.provider.dispose(); warning.mockRestore(); execute.mockRestore();}
  });

  it("keeps the current tree usable when the exact Test Set request rejects without cancellation", async () => {
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const execute = vi.spyOn(vscode.commands, "executeCommand");
    const h = await ready(() => Promise.reject(new Error("Test Set service unavailable")));
    try {
      h.requestPreview();
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(
        "Test Set membership could not be refreshed completely. Nothing was run."
      ));
      await settleTransfer(h.provider);
      expect(h.posts.some(message => message.body.type === "preview")).toBe(false);
      expect(h.provider.currentProjection.labels).toContain("😀 scenario");
      expect(h.provider.currentProjection.labels).toContain("CALC-10");
      expect(execute).not.toHaveBeenCalled();
      h.provider.focusFilter();
      await settleTransfer(h.provider);
      expect(h.posts.at(-1)?.body.type).toBe("focus-filter");
    } finally {h.provider.dispose(); warning.mockRestore(); execute.mockRestore();}
  });

  it("reports an exact Test Set with no local scenarios instead of offering an empty run", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const h = await ready(key => Promise.resolve({ status: "complete", testSet: {
      ...completeSet(key), members: [{ key: "CALC-99", summary: "Remote checkout" }],
    } }));
    try {
      h.requestPreview();
      await vi.waitFor(() => expect(info).toHaveBeenCalledWith("This Test Set has no scenarios mapped in this workspace. Nothing was run."));
      expect(h.posts.some(message => message.body.type === "preview")).toBe(false);
    } finally {h.provider.dispose(); info.mockRestore();}
  });

  it("deduplicates locally mapped scenarios and omits tests outside the refreshed membership", async () => {
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const value = { ...snapshot, links: [snapshot.links[0]!, snapshot.links[0]!, {
      ...snapshot.links[0]!, testKey: "CALC-99", scenario: { ...snapshot.links[0]!.scenario, line: 9, name: "Unrelated checkout" },
    }] };
    const h = await ready(undefined, undefined, value);
    try {
      const message = await h.preview();
      if (message.body.type !== "preview") {throw new Error("missing preview");}
      h.send({ type: "confirm-preview", generation: message.body.generation, previewId: message.body.preview.previewId });
      expect(execute).toHaveBeenCalledExactlyOnceWith("playwrightBddRunner.traceability.runAndPublish", {
        kind: "organizationRun", selection: { kind: "test-set", testSetKey: "CALC-10", scenarios: [snapshot.links[0]!.scenario] },
      });
    } finally {h.provider.dispose(); execute.mockRestore();}
  });

  it("passes an already cancelled progress token to the exact refresh and offers no preview", async () => {
    const progress = vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => Promise.resolve(task(
      { report: () => undefined },
      { isCancellationRequested: true, onCancellationRequested: () => ({ dispose: () => undefined }) } as vscode.CancellationToken
    )));
    const refresh = vi.fn((key: string, signal?: AbortSignal) => {
      expect(signal?.aborted).toBe(true);
      return Promise.resolve({ status: "complete" as const, testSet: completeSet(key) });
    });
    const h = await ready(refresh);
    try {
      h.requestPreview();
      await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
      await progress.mock.results[0]!.value;
      await settleTransfer(h.provider);
      expect(h.posts.some(message => message.body.type === "preview")).toBe(false);
    } finally {h.provider.dispose(); progress.mockRestore();}
  });

  it.each(["confirm", "cancel"])("accepts only the current preview when users %s", async action => {
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const h = await ready();
    try {
      const message = await h.preview();
      if (message.body.type !== "preview") { throw new Error("missing preview"); }
      const { generation, preview: { previewId } } = message.body;
      h.send({ type: "confirm-preview", generation, previewId: "outdated" });
      h.send({ type: "confirm-preview", generation, previewId }, message.revision - 1);
      expect(execute).not.toHaveBeenCalled();
      h.send({ type: "cancel-preview", generation, previewId: "outdated" });
      h.send({ type: action === "confirm" ? "confirm-preview" : "cancel-preview", generation, previewId });
      h.send({ type: "confirm-preview", generation, previewId });
      if (action === "confirm") {
        expect(execute).toHaveBeenCalledExactlyOnceWith("playwrightBddRunner.traceability.runAndPublish", {
          kind: "organizationRun", selection: { kind: "test-set", testSetKey: "CALC-10", scenarios: [snapshot.links[0]!.scenario] },
        });
      } else { expect(execute).not.toHaveBeenCalled(); }
    } finally { h.provider.dispose(); execute.mockRestore(); }
  });

  it.each(["focus-filter", "preview"])("retries a failed %s only after client readiness", async type => {
    let fail = true;
    const h = await ready(undefined, message => Promise.resolve(!(fail && (message as { body: { type: string } }).body.type === type)));
    try {
      if (type === "preview") { await h.preview(); } else { h.provider.focusFilter(); await settleTransfer(h.provider); }
      const attempts = () => h.posts.filter(message => message.body.type === type).length;
      expect(attempts()).toBe(1);
      await settleTransfer(h.provider);
      expect(attempts()).toBe(1);
      fail = false;
      h.send({ type: "ready" });
      await settleTransfer(h.provider);
      expect(attempts()).toBe(2);
    } finally { h.provider.dispose(); }
  });

  it("stops updates after the current view is disposed and replays into its replacement", async () => {
    const h = await ready();
    h.controlled.dispose();
    const before = h.posts.length;
    h.provider.focusFilter();
    await settleTransfer(h.provider);
    expect(h.posts).toHaveLength(before);
    expect(h.provider.clientReady).toBe(false);
    const receive = { current: (_message: unknown) => undefined };
    const next = view(h.posts, receive);
    h.provider.resolveWebviewView(next);
    receive.current({ version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: next.webview.html.match(/data-session="([^"]+)"/)![1],
      revision: 0, surface: "traceability", body: { type: "ready" } });
    await settleTransfer(h.provider);
    expect(h.posts.slice(before).map(message => message.body.type)).toEqual(["begin", "chunk", "end", "focus-filter"]);
    h.provider.dispose();
  });
});
