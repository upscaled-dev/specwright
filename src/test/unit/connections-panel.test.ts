import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ConnectionsPanel } from "../../connections/connections-panel";
import { WorkspaceTrust } from "../../core/workspace-trust";
import type { ExtensionConfig } from "../../core/extension-config";
import { Logger } from "../../utils/logger";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import type { XrayProbe } from "../../xray/xray-connection-test";
import { CACHE_SCHEMA_VERSION, XrayMetadataCache, xrayMetadataCacheIdentity } from "../../xray/xray-metadata-cache";
import { parseXrayRegion } from "../../xray/xray-region";

type MockWindow = typeof vscode.window & {
  __webviewPanels: Array<{ webview: { html: string; __posted: unknown[]; postMessage(message: unknown): Promise<boolean> }; __receive(message: unknown): Promise<void>; dispose(): void; __setViewState(active: boolean, visible?: boolean): void }>;
  __resetWebviewPanels(): void;
};

function state(values = new Map<string, unknown>()): vscode.Memento {
  return {
    get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => {values.set(key, value);},
    keys: () => [...values.keys()],
  } as vscode.Memento;
}

function latestState(win: MockWindow, index = 0): { state: Record<string, unknown>; notice: string } | undefined {
  const messages = win.__webviewPanels[index]?.webview.__posted ?? [];
  return [...messages].reverse().find((message): message is { state: Record<string, unknown>; notice: string } =>
    typeof message === "object" && message !== null && (message as { type?: unknown }).type === "state"
  );
}

function mount(
  trusted = true,
  active = true,
  snapshot: () => unknown = () => ({ syncedAt: Date.UTC(2026, 11, 24), tests: new Map(), fetchedScopes: [], catalogueProjects: [], completeProjects: [], verifiedAbsentKeys: [], stale: false, errors: [] }),
  storage?: vscode.SecretStorage,
) {
  const secrets = new Map<string, string>();
  const trust = new WorkspaceTrust(() => trusted);
  const store = new XrayCredentialStore(storage ?? {
    get: (key: string) => Promise.resolve(secrets.get(key)),
    store: (key: string, value: string) => {secrets.set(key, value); return Promise.resolve();},
    delete: (key: string) => {secrets.delete(key); return Promise.resolve();},
  } as unknown as vscode.SecretStorage, trust);
  const workspaceState = state(new Map([["specwright.defects.jiraSite", "acme.atlassian.net"]]));
  const snapshots = new vscode.EventEmitter<void>();
  const config: { xraySiteUrl: string; xrayApiRegion: string; xrayDefaultProjectKey?: string; xraySyncProjectKeys?: string[] } = {
    xraySiteUrl: "acme.atlassian.net",
    xrayApiRegion: "global",
  };
  const probe = vi.fn<XrayProbe>(async () => ({ ok: true, stage: "ok", site: "acme.atlassian.net", message: "Connected" }));
  const globalState = state();
  const panel = new ConnectionsPanel(
    { workspaceState, globalState } as vscode.ExtensionContext,
    config as ExtensionConfig,
    store,
    trust,
    Logger.create(),
    probe,
    () => ["SHOP-1"],
    () => active ? ({ id: "xray", connection: { label: "acme.atlassian.net" }, metadata: { snapshot } } as never) : undefined,
    snapshots.event,
  );
  return { panel, store, probe, globalState, snapshots, config, workspaceState };
}

describe("Connections editor", () => {
  const win = vscode.window as MockWindow;
  beforeEach(() => win.__resetWebviewPanels());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens an empty workspace without looking up either credential pair", async () => {
    const { panel, store, config, workspaceState, probe } = mount();
    config.xraySiteUrl = "";
    await workspaceState.update("specwright.defects.jiraSite", undefined);
    const jira = vi.spyOn(store, "hasJiraCredentials");
    const xray = vi.spyOn(store, "hasCredentials");
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({
      jira: "Not configured", xray: "Not configured", jiraHost: undefined, xrayHost: undefined,
    }));
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Connect Jira Cloud before testing it."));
    expect(jira).not.toHaveBeenCalled();
    expect(xray).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    panel.dispose();
    store.dispose();
  });

  it("makes no request if Jira credentials disappear between status and testing", async () => {
    const { panel, store } = mount();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(store, "hasJiraCredentials").mockResolvedValue(true);
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ jira: "Credentials saved" }));
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ jira: "Test failed" }));
    expect(latestState(win)?.notice).toContain("Jira Cloud could not be verified.");
    expect(fetch).not.toHaveBeenCalled();
    panel.dispose();
    store.dispose();
  });

  it("keeps Jira available when Xray storage fails and hides the internal error", async () => {
    const { panel, store } = mount();
    await store.setJiraCredentials("acme.atlassian.net", "person@example.test", "jira-token");
    vi.spyOn(store, "hasCredentials").mockRejectedValue(new Error("sensitive details"));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({
      jira: "Credentials saved", xray: "Unavailable", warnings: ["Could not read saved Xray credentials."],
    }));
    expect(JSON.stringify(win.__webviewPanels[0]!.webview.__posted)).not.toContain("sensitive details");
    panel.dispose();
    store.dispose();
  });

  it("renders credential-derived statuses and current Xray metadata without opening a network connection", async () => {
    const { panel, store, probe } = mount();
    await store.setJiraCredentials("acme.atlassian.net", "person@example.test", "jira-token");
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");

    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    const html = win.__webviewPanels[0]!.webview.html;
    expect(html).toContain("Jira Cloud");
    expect(html).toContain("Xray");
    expect(html).toContain("<h1>Connections</h1>");
    expect(html).toContain("Settings / Connections");
    expect(latestState(win)?.state).toMatchObject({
      jira: "Credentials saved", xray: "Credentials saved", defaultProject: "Not set",
    });
    expect(latestState(win)?.state).toMatchObject({ syncedAt: Date.UTC(2026, 11, 24) });
    expect(html).not.toContain("jira-token");
    expect(html).not.toContain("xray-secret");
    expect(probe).not.toHaveBeenCalled();

    panel.dispose();
    store.dispose();
  });

  it("accepts only the fixed Xray test action and renders its verified result", async () => {
    const { panel, store, probe } = mount();
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());

    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Xray connection verified."));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(latestState(win)?.state).toMatchObject({ xray: "Verified" });

    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "rm -rf" });
    expect(probe).toHaveBeenCalledTimes(1);
    panel.dispose();
    store.dispose();
  });

  it("clears a prior verification after a failed test and sends safe status to the tree", async () => {
    const { panel, store, probe } = mount();
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    const changes = vi.fn();
    panel.onDidChange(changes);
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());

    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ xray: "Verified" }));
    probe.mockResolvedValueOnce({ ok: false, stage: "auth", site: "acme.atlassian.net", message: "token-value" });
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Xray could not be verified. Check the host and credentials."));
    expect(latestState(win)?.state).toMatchObject({ xray: "Test failed" });
    expect(changes).toHaveBeenCalled();

    panel.dispose();
    store.dispose();
  });

  it("does not verify a cancelled Jira setup and preserves Xray secrets on Jira-only disconnect", async () => {
    const { panel, store } = mount();
    await store.setJiraCredentials("acme.atlassian.net", "person@example.test", "jira-token");
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined);
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());

    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "connect" });
    await vi.waitFor(() => expect((win.__webviewPanels[0]?.webview.__posted ?? []).some((message) =>
      (message as { type?: unknown }).type === "busy" && (message as { busy?: unknown }).busy === false
    )).toBe(true));
    expect(latestState(win)?.state).toMatchObject({ jira: "Credentials saved" });
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Disconnect" as unknown as vscode.MessageItem);
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "disconnect" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Disconnected from acme.atlassian.net."));
    expect(await store.hasJiraCredentials("acme.atlassian.net")).toBe(false);
    expect(await store.hasCredentials("acme.atlassian.net")).toBe(true);

    panel.dispose();
    store.dispose();
  });

  it("uses explicit trusted preference commands and clears both pairs only for Xray disconnect", async () => {
    const commands = vi.spyOn(vscode.commands, "executeCommand");
    const { panel, store } = mount();
    await store.setJiraCredentials("acme.atlassian.net", "person@example.test", "jira-token");
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());

    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "settings" });
    await vi.waitFor(() => expect(commands).toHaveBeenCalledWith("workbench.action.openSettings", "playwrightBddRunner.xray"));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "defaultProject" });
    await vi.waitFor(() => expect(commands).toHaveBeenCalledWith("playwrightBddRunner.traceability.switchDefaultProject"));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "syncProjects" });
    await vi.waitFor(() => expect(commands).toHaveBeenCalledWith("playwrightBddRunner.traceability.selectSyncProjects"));
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Disconnect" as unknown as vscode.MessageItem);
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "disconnect" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Disconnected from acme.atlassian.net."));
    expect(await store.hasJiraCredentials("acme.atlassian.net")).toBe(false);
    expect(await store.hasCredentials("acme.atlassian.net")).toBe(false);

    panel.dispose();
    store.dispose();
  });

  it("rejects repeated effects and does not settle a disposed panel", async () => {
    const { panel, store, probe } = mount();
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    let finish: ((value: { ok: true; stage: "ok"; site: string; message: string }) => void) | undefined;
    probe.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());

    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Another connection action is still running."));
    const messages = win.__webviewPanels[0]!.webview.__posted.length;
    panel.dispose();
    finish?.({ ok: true, stage: "ok", site: "acme.atlassian.net", message: "Connected" });
    await Promise.resolve();
    expect(win.__webviewPanels[0]!.webview.__posted).toHaveLength(messages);

    store.dispose();
  });

  it("keeps untrusted actions local and renders unavailable state", async () => {
    const { panel, probe } = mount(false);
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ jira: "Unavailable", xray: "Unavailable" }));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Connections are unavailable until this workspace is trusted."));
    expect(probe).not.toHaveBeenCalled();
    panel.dispose();
  });

  it("surfaces an affected secret read failure as unavailable in the editor and tree", async () => {
    const { panel, store } = mount();
    vi.spyOn(store, "hasJiraCredentials").mockRejectedValue(new Error("secret storage unavailable"));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ jira: "Unavailable" }));
    expect(latestState(win)?.state).toMatchObject({ warnings: ["Could not read saved Jira credentials."] });
    await expect(panel.treeStatus()).resolves.toMatchObject({ jira: "Unavailable" });
    panel.dispose();
    store.dispose();
  });

  it("uses current-account cache metadata when Traceability is disabled", async () => {
    const { panel, store, globalState } = mount(true, false);
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    const cache = new XrayMetadataCache(globalState, xrayMetadataCacheIdentity(
      parseXrayRegion("global"), "acme.atlassian.net", async () => "xray-id"
    ));
    await cache.save({ schemaVersion: CACHE_SCHEMA_VERSION, syncedAt: Date.UTC(2026, 11, 23), fetchedScopes: [], catalogueProjects: [],
      completeProjects: [], verifiedAbsentKeys: [], errors: [], tests: [], pages: [] });
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ syncedAt: Date.UTC(2026, 11, 23) }));

    await store.setCredentials("acme.atlassian.net", "other-id", "other-secret");
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ syncedAt: undefined }));
    panel.dispose();
    store.dispose();
  });

  it("uses the Jira probe path without accepting an invalid Jira action", async () => {
    const { panel, store } = mount();
    await store.setJiraCredentials("acme.atlassian.net", "person@example.test", "jira-token");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accountId: "a" })));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());

    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Jira Cloud connection verified."));
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "settings" });
    await Promise.resolve();
    expect(latestState(win)?.state).toMatchObject({ jira: "Verified" });

    panel.dispose();
    store.dispose();
  });

  it.each([false, true])("reconciles both connection indicators after a failed disconnect, rollback fails = %s", async (failRollback) => {
    const change = new vscode.EventEmitter<{ key: string }>();
    const values = new Map<string, string>();
    let reverting = false;
    const storage: vscode.SecretStorage = {
      onDidChange: change.event,
      keys: async () => [...values.keys()],
      get: async (key: string) => values.get(key),
      store: async (key: string, value: string) => {
        if (reverting && failRollback && key.endsWith(":jiraEmail")) {throw new Error("restore failed");}
        values.set(key, value);
        change.fire({ key });
      },
      delete: async (key: string) => {
        if (key.endsWith(":jiraToken")) {reverting = true; throw new Error("delete failed");}
        values.delete(key);
        change.fire({ key });
      },
    };
    const windows = [mount(true, true, undefined, storage), mount(true, true, undefined, storage)];
    await windows[0]!.store.setJiraCredentials("acme.atlassian.net", "me@example.test", "token");
    for (const { panel } of windows) {panel.open();}
    await vi.waitFor(() => {
      for (const index of [0, 1]) {expect(latestState(win, index)?.state["jira"]).toBe("Credentials saved");}
    });
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Disconnect" as unknown as vscode.MessageItem);
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "disconnect" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Could not finish the connection action."));
    const expected = failRollback ? "Not configured" : "Credentials saved";
    for (const [index, { panel, store }] of windows.entries()) {
      await vi.waitFor(() => expect(latestState(win, index)?.state["jira"]).toBe(expected));
      expect((await panel.treeStatus()).jira).toBe(expected);
      panel.dispose();
      store.dispose();
    }
    change.dispose();
  });

  it("does not disconnect after cancellation or a credential generation change", async () => {
    const { panel, store } = mount();
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "disconnect" });
    await vi.waitFor(() => expect((win.__webviewPanels[0]?.webview.__posted ?? []).some((message) =>
      (message as { type?: unknown }).type === "busy" && (message as { busy?: unknown }).busy === false
    )).toBe(true));
    expect(await store.hasCredentials("acme.atlassian.net")).toBe(true);

    let confirm: ((value: vscode.MessageItem | undefined) => void) | undefined;
    warning.mockImplementationOnce(() => new Promise((resolve) => {confirm = resolve;}));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "disconnect" });
    await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(2));
    await store.setCredentials("acme.atlassian.net", "new-id", "new-secret");
    confirm?.("Disconnect" as unknown as vscode.MessageItem);
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("The connection changed. Review it before disconnecting."));
    expect(await store.getCredentials("acme.atlassian.net")).toMatchObject({ clientId: "new-id" });

    panel.dispose();
    store.dispose();
  });

  it("handles unconfigured, invalid, and Xray setup actions without broadening the protocol", async () => {
    const commands = vi.spyOn(vscode.commands, "executeCommand");
    const { panel } = mount();
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    panel.open();
    expect(win.__webviewPanels).toHaveLength(1);
    for (const message of [null, {}, { target: "bad", action: "test" }, { target: "jira", action: "settings" }]) {
      await win.__webviewPanels[0]!.__receive(message);
    }
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "test" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Connect Xray before testing it."));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "disconnect" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("No stored credentials exist for this connection."));
    await win.__webviewPanels[0]!.__receive({ target: "xray", action: "connect" });
    await vi.waitFor(() => expect(commands).toHaveBeenCalledWith("playwrightBddRunner.traceability.connect"));

    panel.dispose();
  });

  it("keeps invalid Jira identity responses out of saved connections", async () => {
    const { panel, store } = mount();
    const answers = ["acme.atlassian.net", "person@example.test", "jira-token"];
    vi.spyOn(vscode.window, "showInputBox").mockImplementation(async () => answers.shift());
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Sign in</html>")));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "connect" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Could not finish the connection action."));
    expect(latestState(win)?.state["jira"]).toBe("Not configured");
    expect(await store.hasJiraCredentials("acme.atlassian.net")).toBe(false);
    panel.dispose();
    store.dispose();
  });

  it("marks a completed native Jira setup verified", async () => {
    const { panel, store } = mount();
    const answers = ["acme.atlassian.net", "person@example.test", "jira-token"];
    vi.spyOn(vscode.window, "showInputBox").mockImplementation(async () => answers.shift());
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accountId: "test-account" })));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    await win.__webviewPanels[0]!.__receive({ target: "jira", action: "connect" });
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ jira: "Verified" }));
    expect(await store.hasJiraCredentials("acme.atlassian.net")).toBe(true);
    panel.dispose();
    store.dispose();
  });

  it("refreshes only visible metadata and reacts to configuration and trust notifications", async () => {
    let configuration: ((event: vscode.ConfigurationChangeEvent) => void) | undefined;
    let trusted: (() => void) | undefined;
    vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation((listener) => {
      configuration = listener;
      return { dispose: () => {} };
    });
    vi.spyOn(vscode.workspace, "onDidGrantWorkspaceTrust").mockImplementation((listener) => {
      trusted = listener;
      return { dispose: () => {} };
    });
    const { panel, snapshots, config, store } = mount();
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    const host = win.__webviewPanels[0]!;
    const changed = (key: string) => configuration?.({ affectsConfiguration: (section) => section === key });
    config.xraySyncProjectKeys = [];
    changed("playwrightBddRunner.xray.syncProjectKeys");
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ syncScope: "Explicitly no projects" }));
    host.__setViewState(false);
    const count = host.webview.__posted.length;
    config.xrayDefaultProjectKey = "SHOP";
    config.xraySyncProjectKeys = ["SHOP", "PAY"];
    changed("playwrightBddRunner.xray.defaultProjectKey");
    snapshots.fire();
    expect(host.webview.__posted).toHaveLength(count);
    host.__setViewState(true);
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ defaultProject: "SHOP", syncScope: "SHOP, PAY" }));
    config.xraySiteUrl = "other.atlassian.net";
    trusted?.();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ xrayHost: "other.atlassian.net" }));
    panel.dispose();
    store.dispose();
  });

  it("recovers after a failed status read, reporting only a safe notice", async () => {
    const { panel, workspaceState, store } = mount();
    vi.spyOn(workspaceState, "get").mockImplementationOnce(() => {throw new Error("private data");});
    panel.open();
    await vi.waitFor(() => expect(win.__webviewPanels[0]!.webview.__posted).toContainEqual({
      type: "notice", notice: "Could not refresh connection status.",
    }));
    panel.open();
    await vi.waitFor(() => expect(latestState(win)?.state).toMatchObject({ jira: "Not configured" }));
    panel.dispose();
    store.dispose();
  });

  it("contains command and visible metadata refresh failures", async () => {
    const failedSnapshot = (): never => {throw new Error("cache unavailable");};
    const { panel, snapshots, store } = mount(true, true, failedSnapshot);
    await store.setCredentials("acme.atlassian.net", "xray-id", "xray-secret");
    panel.open();
    await vi.waitFor(() => expect(latestState(win)).toBeDefined());
    expect(latestState(win)?.state["warnings"]).toEqual(["Could not read Xray sync metadata."]);
    const host = win.__webviewPanels[0]!;
    vi.spyOn(vscode.commands, "executeCommand").mockRejectedValue(new Error("command unavailable"));
    await host.__receive({ target: "xray", action: "connect" });
    await vi.waitFor(() => expect(latestState(win)?.notice).toBe("Could not finish the connection action."));
    snapshots.fire();
    await vi.waitFor(() => expect(host.webview.__posted.some((message) =>
      (message as { type?: unknown }).type === "notice" && (message as { notice?: unknown }).notice === "Could not read Xray sync metadata."
    )).toBe(true));
    panel.dispose();
    store.dispose();
  });
});
