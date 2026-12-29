import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from "@cucumber/gherkin";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as vscode from "vscode";
import { CommandManager } from "../../commands/command-manager";
import { TraceabilityCommands } from "../../commands/traceability-commands";
import { TraceabilityLinkCommands } from "../../commands/traceability-link-commands";
import { Logger } from "../../utils/logger";
import { ExtensionConfig } from "../../core/extension-config";
import { ExternalRef, SyncProgress, SyncScope, TraceabilityAdapter } from "../../traceability/contracts";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import { createXrayAdapterFactory } from "../../xray/xray-adapter-factory";
import { TraceabilityAdapterRegistry } from "../../traceability/adapter-registry";
import { INTEGRATION_ADAPTER_RESPONSE_LIMITS } from "../../traceability/adapter-contract";
import { InMemoryTraceabilityAdapter } from "../../traceability/in-memory-adapter";
import { PublishLedger } from "../../traceability/publish-ledger";
import { BoardPanel, BoardPanelDeps } from "../../traceability/board-panel";
import { trustedAdapter } from "../../traceability/trusted-adapter";
import type { TraceabilitySubsystem } from "../../traceability/traceability-subsystem";
import { NO_MAPPING_PAGE_SIZE } from "../../traceability/mapping-page-size";
import { NO_PROJECT_SCOPE, ProjectScopeStore, projectScopeStore } from "../../traceability/project-scope";
import { BoardViewModel, scenarioDropId } from "../../traceability/board-data";
import { artifactKeyResolver, buildTraceabilitySnapshot, type TraceabilitySnapshot } from "../../traceability/traceability-model";
import { classifyPreflight } from "../../traceability/preflight";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import { editableDocument, stubEditableDocument } from "./helpers/workspace-edit";
import { captureHandlers, makeCommandDependencies, makeCommandManager, makeContext, memento } from "./helpers/command-manager-harness";
import { connectBrowserClient, fakeScope, type StubPanel } from "./helpers/board-panel-driver";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import { connected, configWith, mapCredentialStore } from "./helpers/xray-setup-driver";



// The webview-panel stub the board opens onto: `__posted` records what the host sent, `__receive`
// delivers an inbound message, and the reset disposes every panel between tests.
interface StubBoardPanel {
  title: string;
  webview: {
    html: string;
    __posted: Array<{ session: string; revision: number; surface: string; body: { type: string; [key: string]: unknown } }>;
  };
  __revealCount: number;
  dispose: () => void;
  __receive: (message: unknown) => Promise<void>;
}
const win = vscode.window as unknown as {
  __webviewPanels: StubBoardPanel[];
  __resetWebviewPanels: () => void;
};

function traceabilityCommands(manager: CommandManager): TraceabilityCommands {
  return (manager as unknown as { traceabilityCommands: TraceabilityCommands })
    .traceabilityCommands;
}

function linkCommands(manager: CommandManager): TraceabilityLinkCommands {
  return (
    traceabilityCommands(manager) as unknown as {
      getLinkCommands: () => TraceabilityLinkCommands;
    }
  ).getLinkCommands();
}


function traceabilityBoardDeps(manager: CommandManager): BoardPanelDeps {
  return (
    traceabilityCommands(manager) as unknown as {
      boardDeps: () => BoardPanelDeps;
    }
  ).boardDeps();
}

function boardPosts(panel: StubBoardPanel): Array<{ surface: string; type: string; [key: string]: unknown }> {
  return panel.webview.__posted.map((message) => ({ surface: message.surface, ...message.body }));
}

function receiveBoard(
  panel: StubBoardPanel,
  surface: string,
  body: { type: string; [key: string]: unknown }
): Promise<void> {
  const session = panel.webview.html.match(/data-session="([^"]+)"/)?.[1] ?? "";
  const revision = body.type === "ready" ? 0 : (panel.webview.__posted.at(-1)?.revision ?? 0);
  return panel.__receive({ version: 1, session, revision, surface, body });
}

interface EnvHooks {
  __openExternalCalls: string[];
  __clipboardText: string;
  __resetEnv: () => void;
}

const envHooks = (vscode as unknown as { env: EnvHooks }).env;

function stubAdapter(resolve: (key: string) => string | undefined): TraceabilityAdapter {
  return {
    id: "xray",
    label: "Xray",
    keyGrammar: {
      testPrefix: "TEST_",
      reqPrefix: "REQ_",
      keyShape: /^[A-Z]+-\d+$/,
      canonicalizeKey: (key) => key.toUpperCase(),
    },
    browseUrl: (ref: ExternalRef) => resolve(ref.key),
  };
}

describe("traceability browse/copy command handlers", () => {
  beforeEach(() => envHooks.__resetEnv());

  async function openIssue(adapter: TraceabilityAdapter, arg: unknown): Promise<void> {
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter }));
    await handlers.get("playwrightBddRunner.traceability.openIssue")!(arg);
  }

  it("opens the browse URL the adapter resolves for the key", async () => {
    await openIssue(stubAdapter((key) => `https://acme.atlassian.net/browse/${key}`), { testKey: "CALC-1" });
    expect(envHooks.__openExternalCalls).toEqual(["https://acme.atlassian.net/browse/CALC-1"]);
  });

  it("opens and copies a key passed directly by the board command", async () => {
    const context = makeContext({
      traceabilityAdapter: stubAdapter((key) => `https://acme.atlassian.net/browse/${key}`),
    });
    const handlers = captureHandlers(context);
    await handlers.get("playwrightBddRunner.traceability.openIssue")!("CALC-9");
    await handlers.get("playwrightBddRunner.traceability.copyKey")!("CALC-9");
    expect(envHooks.__openExternalCalls).toEqual(["https://acme.atlassian.net/browse/CALC-9"]);
    expect(envHooks.__clipboardText).toBe("CALC-9");
  });

  it("warns and opens nothing when the adapter yields no browse URL", async () => {
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    await openIssue(stubAdapter(() => undefined), { testKey: "CALC-1" });
    expect(envHooks.__openExternalCalls).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  // A card key on the board is the same request as the panel's Open in tracker action, so it must land
  // on the same browse URL rather than a second, board-only path.
  it("opens the same browse URL from a board card's key link", async () => {
    let manager: CommandManager | undefined;
    captureHandlers(
      makeContext({ traceabilityAdapter: stubAdapter((key) => `https://acme.atlassian.net/browse/${key}`) }),
      (created) => { manager = created; }
    );

    traceabilityBoardDeps(manager!).openIssue("CALC-1");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(envHooks.__openExternalCalls).toEqual(["https://acme.atlassian.net/browse/CALC-1"]);
  });

  it("no-ops when the item carries no issue key", async () => {
    await openIssue(stubAdapter((key) => `https://acme.atlassian.net/browse/${key}`), { notAKey: true });
    expect(envHooks.__openExternalCalls).toEqual([]);
  });

  it("refuses to copy an item without an issue key", async () => {
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: stubAdapter(() => undefined) }));
    await handlers.get("playwrightBddRunner.traceability.copyKey")!({ testKey: 4 });
    expect(error).toHaveBeenCalledWith("Copy issue key: no issue key on this item.");
    expect(envHooks.__clipboardText).toBe("");
    error.mockRestore();
  });

  it("copies the issue key to the clipboard", async () => {
    const handlers = captureHandlers(makeContext());
    await handlers.get("playwrightBddRunner.traceability.copyKey")!({ testKey: "CALC-1" });
    expect(envHooks.__clipboardText).toBe("CALC-1");
  });
});

describe("traceability hidePanel command handler", () => {
  interface Update {
    key: string;
    value: unknown;
    target: vscode.ConfigurationTarget;
  }

  function stubWorkspaceConfig(inspected: Record<string, unknown>): Update[] {
    const updates: Update[] = [];
    const wsConfig = {
      get: (): unknown => undefined,
      inspect: (): Record<string, unknown> => inspected,
      update: (key: string, value: unknown, target: vscode.ConfigurationTarget): Promise<void> => {
        updates.push({ key, value, target });
        return Promise.resolve();
      },
    } as unknown as vscode.WorkspaceConfiguration;
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(wsConfig);
    return updates;
  }

  afterEach(() => vi.restoreAllMocks());

  it("writes traceability.enablePanel=false to Global when it is not workspace-pinned", async () => {
    const updates = stubWorkspaceConfig({});
    const handlers = captureHandlers(makeContext());
    await handlers.get("playwrightBddRunner.traceability.hidePanel")!();
    expect(updates).toEqual([
      { key: "traceability.enablePanel", value: false, target: vscode.ConfigurationTarget.Global },
    ]);
  });

  it("writes it back to the Workspace when the setting is pinned there", async () => {
    const updates = stubWorkspaceConfig({ workspaceValue: true });
    const handlers = captureHandlers(makeContext());
    await handlers.get("playwrightBddRunner.traceability.hidePanel")!();
    expect(updates[0]?.target).toBe(vscode.ConfigurationTarget.Workspace);
  });
});

describe("traceability panel connection UX contributions", () => {
  interface PackageJson {
    contributes: {
      viewsWelcome: Array<{ view: string; when?: string; contents: string }>;
      menus: Record<string, Array<{ command?: string; when?: string }>>;
    };
  }
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf-8")
  ) as PackageJson;

  it("moves traceability welcome states into the webview", () => {
    const welcomes = pkg.contributes.viewsWelcome.filter(
      (w) => w.view === "playwrightBddRunner.traceability"
    );
    expect(welcomes).toEqual([]);
  });

  it("keeps the welcome-only hidePanel command out of the palette", () => {
    const palette = pkg.contributes.menus["commandPalette"]!;
    expect(
      palette.find((e) => e.command === "playwrightBddRunner.traceability.hidePanel")?.when
    ).toBe("false");
  });

  it("offers a real discovery recovery action in the empty Testing view", () => {
    const welcome = pkg.contributes.viewsWelcome.find(
      (item) => item.view === "workbench.view.testing"
    );
    expect(welcome?.contents).toContain("command:playwrightBddRunner.discoverTests");
  });
});

describe("traceability linkScenario command", () => {
  afterEach(() => {
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const untracedNode = {
    kind: "untraced",
    item: { scenario: { filePath: "/ws/a.feature", line: 3, name: "A", kind: "scenario" } },
  };

  // The command opens the board and begins a Link session on it; drive a link-tagged confirm on the
  // board panel, then await the handler so the tag-write side effect has run.
  async function confirmLink(pending: Promise<void>, id: string): Promise<void> {
    const panel = win.__webviewPanels.at(-1)!;
    if (panel.webview.__posted.length === 0) {
      await receiveBoard(panel, "shell", { type: "ready" });
    }
    await receiveBoard(panel, "link", { type: "search", value: id });
    const rows = boardPosts(panel).filter((message) => message.surface === "link" && message.type === "rows").at(-1)?.["rows"];
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    const current = (BoardPanel as unknown as { current?: { revision: number } }).current;
    expect(panel.webview.__posted.at(-1)?.revision).toBe(current?.revision);
    await receiveBoard(panel, "link", { type: "confirm", id });
    await pending;
  }

  async function syncedAdapter(): Promise<InMemoryTraceabilityAdapter> {
    const adapter = new InMemoryTraceabilityAdapter();
    adapter.seedCatalogue([{ key: "5", summary: "Five" }], []);
    await adapter.metadata.sync({ testKeys: ["5"] });
    return adapter;
  }

  it("prompts to connect/sync when the active adapter exposes no metadata capability", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const handlers = captureHandlers(makeContext());
    await handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode);
    expect(String(info.mock.calls[0]?.[0])).toContain("Sync");
  });

  it("no-ops with guidance when invoked from the palette without a scenario row", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const handlers = captureHandlers(makeContext());
    await handlers.get("playwrightBddRunner.traceability.linkScenario")!();
    expect(String(info.mock.calls[0]?.[0])).toContain("Traceability view");
  });

  it("informs the user when the snapshot has no synced tests instead of showing a blank picker", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: new InMemoryTraceabilityAdapter() }));
    await handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode);
    expect(String(info.mock.calls[0]?.[0])).toContain("No synced tests");
  });

  it("inserts the grammar-built test tag above the untraced scenario via a WorkspaceEdit", async () => {
    const adapter = await syncedAdapter();
    const { doc, apply } = stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");

    const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter }));
    await confirmLink(handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode), "5");

    expect(apply).toHaveBeenCalledOnce();
    expect(doc.getText()).toBe("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n");
    expect(doc.save).toHaveBeenCalledOnce();
  });

  it("reports an error rather than a link when the workspace refuses the tag edit", async () => {
    const adapter = await syncedAdapter();
    const { apply } = stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");
    apply.mockResolvedValue(false);
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter }));
    await confirmLink(handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode), "5");

    expect(error.mock.calls[0]?.[0]).toBe("Could not link 5: the feature file edit was not applied");
  });

  it.each(["open", "apply"] as const)("does not retain a picked existing key after changing sites during %s", async (when) => {
    const settings = { "xray.siteUrl": "north.atlassian.net" };
    const source = "Feature: F\n\nScenario: A\n  Given x\n";
    const { doc, apply, applyEdit } = stubEditableDocument(source);
    if (when === "open") {
      vi.mocked(vscode.workspace.openTextDocument).mockImplementation(() => {
        settings["xray.siteUrl"] = "south.atlassian.net";
        return Promise.resolve(doc as unknown as vscode.TextDocument);
      });
    } else {
      apply.mockImplementationOnce(async (edit) => {
        const applied = applyEdit(edit);
        settings["xray.siteUrl"] = "south.atlassian.net";
        return applied;
      });
    }
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: await syncedAdapter(), config: configWith(settings) }));
    await confirmLink(handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode), "5");
    expect(apply).toHaveBeenCalledTimes(when === "open" ? 0 : 2);
    expect(doc.getText()).toBe(source);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("the tracker connection changed"));
  });

  it("reports an already linked scenario without writing the same tag twice", async () => {
    const adapter = await syncedAdapter();
    const { apply } = stubEditableDocument("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter }));

    const taggedScenario = {
      ...untracedNode,
      item: { scenario: { ...untracedNode.item.scenario, line: 4 } },
    };
    await confirmLink(handlers.get("playwrightBddRunner.traceability.linkScenario")!(taggedScenario), "5");

    expect(apply).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("Scenario already linked to 5.");
  });

  it("opens the Coverage Board and reveals the contextual Link tab", async () => {
    const adapter = await syncedAdapter();
    stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter }));
    const pending = handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode);

    const board = win.__webviewPanels.at(-1)!;
    expect(board.title).toBe("Coverage Board");
    await receiveBoard(board, "shell", { type: "ready" });
    expect(boardPosts(board).find((m) => m.type === "linkTab" && m["visible"] === true)).toBeDefined();

    await confirmLink(pending, "5");
  });

  it.each(["create failed", "tag threw", "warning with key", "warning without key", "project cancelled", "association cancelled"] as const)(
    "reports the single-create outcome safely when %s", async (mode) => {
      const base = await syncedAdapter();
      const created = mode === "warning without key"
        ? { issueId: "99", warnings: ["field was ignored"] }
        : { key: "9", warnings: mode === "warning with key" ? ["field was ignored"] : [] };
      const createTest = vi.fn().mockImplementation(async () => {
        if (mode === "create failed") { throw new Error("tracker unavailable"); }
        return created;
      });
      const adapter: TraceabilityAdapter = {
        id: base.id, label: base.label, keyGrammar: base.keyGrammar, metadata: base.metadata,
        browseUrl: () => undefined,
        testAuthoring: { createTest, ...(mode === "association cancelled" ? {
          resolveTestContainer: vi.fn(), addTestsToContainer: vi.fn(),
        } : {}) },
      };
      const input = vi.spyOn(vscode.window, "showInputBox").mockImplementation(async (options) => {
        expect(options?.validateInput?.("   ")).toBe("Enter a project key.");
        expect(options?.validateInput?.(" calc ")).toBeUndefined();
        return mode === "project cancelled" ? undefined : " calc ";
      });
      vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
      vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
      const { apply } = stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");
      if (mode === "tag threw") {apply.mockRejectedValueOnce(new Error("editor closed"));}
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const logger = Logger.create();
      const warning = vi.spyOn(logger, "warn");
      const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter, logger,
        config: configWith({ "xray.defaultProjectKey": "" }),
      }));
      await confirmLink(handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode), " create");
      expect(input).toHaveBeenCalledOnce();
      if (mode === "project cancelled" || mode === "association cancelled") {
        expect(createTest).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
      } else {
        expect(createTest).toHaveBeenCalledOnce();
        expect(createTest.mock.calls[0]?.[0]).toMatchObject({ project: "CALC", summary: "A" });
      }
      if (mode === "create failed") { expect(error).toHaveBeenCalledWith("Could not create the In-Memory test: tracker unavailable"); }
      if (mode === "tag threw") { expect(error).toHaveBeenCalledWith("The In-Memory test 9 was created, but linking the scenario failed: editor closed"); }
      if (mode.startsWith("warning")) {
        expect(warning).toHaveBeenCalledWith("In-Memory returned warnings creating a test", expect.objectContaining({ warnings: expect.stringContaining("field was ignored") }));
      }
      if (mode === "warning without key") {
        expect(apply).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("issue id 99"));
      }
      base.dispose();
    }
  );

  it.each(["linked", "missing", "rejected"] as const)("shows and unlinks an existing picker row when %s", async (mode) => {
    const adapter = await syncedAdapter();
    const scenario: ScenarioRef = { filePath: "/ws/a.feature", line: 4, name: "A", kind: "scenario" };
    const { doc, apply } = stubEditableDocument("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n");
    if (mode === "rejected") {apply.mockResolvedValueOnce(false);}
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const changed = new vscode.EventEmitter<void>();
    const manager = makeCommandManager(makeContext({ traceabilityAdapter: adapter }), {
      traceabilitySubsystem: {
        traceabilityPanelActive: true, connected: true, getActiveAdapter: () => adapter,
        getSnapshot: () => ({ links: [{ testKey: "5", scenario, reqKeys: [],
          ...(mode === "missing" ? { remoteMissing: true } : { meta: { key: "5", summary: "Five" } }),
        }], untraced: [], orphans: [], stale: false, completeProjects: [], errors: [] }),
        knownTestKeys: () => ["5"], tagDerivedProjectKeys: () => [], projectScope: () => NO_PROJECT_SCOPE,
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE, onDidChangeSnapshot: changed.event,
      } as unknown as TraceabilitySubsystem,
    });
    const pending = traceabilityCommands(manager).linkScenario({ kind: "link", link: { scenario } });
    const panel = win.__webviewPanels.at(-1)!;
    await receiveBoard(panel, "shell", { type: "ready" });
    expect(boardPosts(panel).filter((post) => post.type === "linked").at(-1)).toMatchObject({
      rows: [{ key: "5", ...(mode === "missing" ? { remoteMissing: true } : { summary: "Five" }) }],
    });
    await receiveBoard(panel, "link", { type: "unlink", key: "5" });
    await vi.waitFor(() => {
      if (mode === "rejected") { expect(errors).toHaveBeenCalledWith(expect.stringContaining("Could not unlink")); }
      else { expect(boardPosts(panel).filter((post) => post.type === "linked").at(-1)).toMatchObject({ rows: [] }); }
    });
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.getText().includes("@TC-5")).toBe(mode === "rejected");
    await receiveBoard(panel, "link", { type: "cancel" });
    await pending;
    manager.dispose(); changed.dispose(); adapter.dispose();
  });

  it.each(["link", "create", "same-line unlink"] as const)(
    "uses the live scenario after an unlink and %s within one picker session", async (action) => {
      const base = new InMemoryTraceabilityAdapter();
      base.seedCatalogue([{ key: "5", summary: "Five" }, { key: "9", summary: "Nine" }], []);
      await base.metadata.sync({ testKeys: ["5", "9"] });
      const createTest = vi.fn().mockResolvedValue({ key: "9", warnings: [] });
      const adapter: TraceabilityAdapter = {
        id: base.id, label: base.label, keyGrammar: base.keyGrammar, metadata: base.metadata,
        browseUrl: () => undefined, testAuthoring: { createTest },
      };
      const targetTags = action === "same-line unlink" ? "@smoke @TC-5" : "@TC-5";
      const source = `Feature: F\n\n${targetTags}\nScenario: A\n  Given x\n\n@TC-11\nScenario: B\n  Given y\n`;
      const { doc, apply } = stubEditableDocument(source);
      vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
      const ctx = makeContext({ traceabilityAdapter: adapter, config: configWith({ "xray.defaultProjectKey": "CALC" }) });
      const changed = new vscode.EventEmitter<void>();
      const snapshot = () => buildTraceabilitySnapshot(
        [{ filePath: doc.uri.fsPath, scenarios: ctx.featureParser.parseFeatureContent(doc.getText())!.scenarios }],
        {}, adapter.keyGrammar, adapter.metadata!.snapshot()
      );
      const manager = makeCommandManager(ctx, {
        traceabilitySubsystem: {
          traceabilityPanelActive: true, connected: true, getActiveAdapter: () => adapter, getSnapshot: snapshot,
          knownTestKeys: () => ["5", "9"], tagDerivedProjectKeys: () => [], projectScope: () => NO_PROJECT_SCOPE,
          mappingPageSize: () => NO_MAPPING_PAGE_SIZE, onDidChangeSnapshot: changed.event,
        } as unknown as TraceabilitySubsystem,
      });
      try {
        const original = snapshot().links.find((link) => link.testKey === "5")!;
        const pending = traceabilityCommands(manager).linkScenario({ kind: "link", link: original });
        const panel = win.__webviewPanels.at(-1)!;
        await receiveBoard(panel, "shell", { type: "ready" });
        expect(boardPosts(panel).filter((post) => post.type === "linked").at(-1)).toMatchObject({ rows: [{ key: "5" }] });
        await receiveBoard(panel, "link", { type: "unlink", key: "5" });
        await vi.waitFor(() => expect(boardPosts(panel).filter((post) => post.type === "linked").at(-1))
          .toMatchObject({ rows: [] }));
        await confirmLink(pending, action === "create" ? " create" : "9");

        const newTags = action === "same-line unlink" ? "@smoke @TC-9" : "@TC-9";
        expect(doc.getText()).toBe(source.replace(targetTags, newTags));
        expect(snapshot().links.map((link) => [link.testKey, link.scenario.name])).toEqual([["9", "A"], ["11", "B"]]);
        expect(apply).toHaveBeenCalledTimes(2);
        expect(doc.save).toHaveBeenCalledTimes(2);
        if (action === "create") {
          expect(createTest).toHaveBeenCalledExactlyOnceWith({
            project: "CALC", summary: "A", gherkin: "Scenario: A\n  Given x",
          }, undefined);
        } else {
          expect(createTest).not.toHaveBeenCalled();
        }
      } finally {
        manager.dispose(); changed.dispose(); base.dispose();
      }
    }
  );

  it.each(["before confirmation", "during confirmation", "during creation"] as const)(
    "refuses stale single-create source %s even if the changes were saved", async (when) => {
      const base = await syncedAdapter();
      const source = "Feature: F\n\nScenario: A\n  Given x\n\nScenario: B\n  Given y\n";
      const { doc, apply, setText } = stubEditableDocument(when === "before confirmation"
        ? source.replace("Scenario: A", "Scenario: Different") : source);
      const saveCorrection = async (): Promise<void> => {
        setText(doc.getText().replace("Given x", "Given a corrected step"));
        await doc.save();
      };
      const createTest = vi.fn(async () => {
        if (when === "during creation") {await saveCorrection();}
        return { key: "9", warnings: [] };
      });
      const mergeKeys = vi.fn().mockResolvedValue(undefined);
      const adapter: TraceabilityAdapter = {
        id: base.id, label: base.label, keyGrammar: base.keyGrammar, metadata: base.metadata,
        browseUrl: () => undefined, testAuthoring: { createTest },
        remoteSearch: { search: async () => ({ tests: [], complete: true }), mergeKeys },
      };
      vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async () => {
        if (when === "during confirmation") {await saveCorrection();}
        return "Create test" as never;
      });
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const handlers = captureHandlers(makeContext({
        traceabilityAdapter: adapter, config: configWith({ "xray.defaultProjectKey": "CALC" }),
      }));
      await confirmLink(handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode), " create");

      if (when === "during creation") {
        expect(createTest).toHaveBeenCalledExactlyOnceWith({
          project: "CALC", summary: "A", gherkin: "Scenario: A\n  Given x",
        }, undefined);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("9 was created, but the feature file edit was not applied"));
        await vi.waitFor(() => expect(mergeKeys).toHaveBeenCalledExactlyOnceWith(["9"]));
      } else {
        expect(createTest).not.toHaveBeenCalled();
        expect(mergeKeys).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not create"));
      }
      expect(apply).not.toHaveBeenCalled();
      expect(doc.getText()).not.toContain("@TC-9");
      base.dispose();
    }
  );

  it("merges a newly linked remote search result without repeating its tag write", async () => {
    vi.useFakeTimers();
    const base = await syncedAdapter();
    const mergeKeys = vi.fn().mockRejectedValue(new Error("metadata offline"));
    const logger = Logger.create(); const warn = vi.spyOn(logger, "warn");
    const adapter: TraceabilityAdapter = {
      id: base.id, label: base.label, keyGrammar: base.keyGrammar, metadata: base.metadata,
      browseUrl: () => undefined,
      remoteSearch: { search: async () => ({ tests: [{ key: "9", summary: "Remote checkout" }], complete: true }), mergeKeys },
    };
    const { apply } = stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");
    try {
      const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter, logger }));
      const pending = handlers.get("playwrightBddRunner.traceability.linkScenario")!(untracedNode);
      const panel = win.__webviewPanels.at(-1)!;
      await receiveBoard(panel, "shell", { type: "ready" });
      await receiveBoard(panel, "link", { type: "search", value: "remote" });
      await vi.advanceTimersByTimeAsync(400);
      expect(boardPosts(panel).filter((post) => post.type === "rows").at(-1)).toMatchObject({ rows: [{ id: "9", key: "9", summary: "Remote checkout", kind: "test" }] });
      await receiveBoard(panel, "link", { type: "confirm", id: "9" });
      await pending;
      expect(mergeKeys).toHaveBeenCalledWith(["9"]);
      expect(warn).toHaveBeenCalledWith("Xray metadata merge for a newly linked test failed", { error: "metadata offline" });
      expect(apply).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); base.dispose(); }
  });

  it("quietly forces a project sync after a newly created test is tagged", async () => {
    const changed = new vscode.EventEmitter<void>();
    const created = vi.fn(() => Promise.resolve({ key: "CALC-9", warnings: [] }));
    const merged: string[] = [];
    let finishMerge!: () => void;
    const pendingMerge = new Promise<void>((resolve) => {finishMerge = resolve;});
    const adapter = {
      id: "xray",
      label: "Xray",
      keyGrammar: {
        testPrefix: "TEST_",
        reqPrefix: "REQ_",
        keyShape: /^[A-Za-z][A-Za-z0-9_-]*-\d+$/,
        canonicalizeKey: (key: string) => key.toUpperCase(),
        projectOf: (key: string) => key.replace(/-\d+$/, ""),
      },
      browseUrl: () => undefined,
      metadata: {
        onDidChange: changed.event,
        snapshot: () => ({
          tests: new Map(), fetchedScopes: [], catalogueProjects: ["CALC"], completeProjects: ["CALC"],
          verifiedAbsentKeys: [], stale: false, errors: [], syncedAt: 1,
        }),
        sync: () => Promise.resolve(),
      },
      remoteSearch: {
        search: () => Promise.resolve({ tests: [], complete: true }),
        mergeKeys: (keys: readonly string[]) => {merged.push(...keys); return pendingMerge;},
      },
      testAuthoring: { createTest: created },
    } as TraceabilityAdapter;
    const scenario = untracedNode.item.scenario as ScenarioRef;
    stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("CALC" as never);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);

    const manager = makeCommandManager(makeContext({ traceabilityAdapter: adapter }), {
      traceabilitySubsystem: {
        traceabilityPanelActive: true,
        connected: true,
        getActiveAdapter: () => adapter,
        getSnapshot: () => ({
          links: [], untraced: [{ scenario, reqKeys: [] }], orphans: [], stale: false,
          completeProjects: ["CALC"], errors: [],
        }),
        knownTestKeys: () => [],
        tagDerivedProjectKeys: () => [],
        projectScope: () => NO_PROJECT_SCOPE,
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
        onDidChangeSnapshot: changed.event,
      } as unknown as TraceabilitySubsystem,
    });
    const commands = traceabilityCommands(manager);
    const sync = vi.spyOn(commands, "syncTraceability").mockResolvedValue();

    await confirmLink(commands.linkScenario(untracedNode), " create");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(created).toHaveBeenCalledOnce();
    expect(merged).toEqual(["CALC-9"]);
    expect(sync).not.toHaveBeenCalled();

    finishMerge();
    await pendingMerge;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sync).toHaveBeenCalledWith({ announce: false, explicitKey: "CALC", forceProject: true });
    changed.dispose();
  });

  it.each([
    "single create only", "single associated", "bulk associated", "single membership failed", "single membership rate limited", "single tag rejected",
    "single missing receipt", "single empty issue receipt", "single mixed receipt", "bulk mixed receipt", "bulk mixed second receipt",
    "single adapter disposed during confirmation", "single site changed during tag open", "single site changed with a failed tag open",
    "single site changed while picker open", "single site changed during confirmation", "bulk site changed during tag open",
    "bulk adapter cleared during tag open",
    "bulk site changed during scenario resolution", "bulk site changed during confirmation", "bulk adapter cleared during save",
    "single site changed after issue id receipt", "bulk site changed after issue id receipt",
    "bulk site changed during final association",
    "bulk foreign-project receipt", "bulk padded foreign-project receipt", "bulk null error entry", "bulk missing error message",
  ])("creates Cucumber tests through the live Xray adapter: %s", async (mode) => {
    const bulk = mode.startsWith("bulk");
    const missingReceipt = mode === "single missing receipt";
    const emptyReceipt = mode === "single empty issue receipt";
    const malformed = mode === "bulk null error entry" ? [null] : mode === "bulk missing error message" ? [{}] : undefined;
    const foreignReceipt = mode.includes("foreign-project receipt");
    const partialBulk = mode === "bulk mixed second receipt" || malformed !== undefined;
    const mixedReceipt = mode.includes("mixed");
    const ambiguous = missingReceipt || emptyReceipt || mixedReceipt || foreignReceipt || malformed !== undefined;
    const disposedDuringConfirm = mode.includes("disposed");
    const siteChanged = mode.includes("site changed");
    const connectionLost = siteChanged || mode.includes("adapter cleared");
    const beforeCreate = /picker open|scenario resolution|changed during confirmation/.test(mode);
    const duringSave = mode.includes("during save");
    const issueIdOnly = mode.includes("issue id receipt");
    const associated = mode !== "single create only";
    const membershipFailed = mode === "single membership failed";
    const rateLimited = mode === "single membership rate limited";
    const tagRejected = mode === "single tag rejected";
    const count = malformed !== undefined ? 3 : bulk ? 2 : 1;
    const settings = {
      "xray.siteUrl": "acme.atlassian.net",
      "xray.apiRegion": "global",
      "xray.defaultProjectKey": "calc",
    };
    const config = configWith(settings);
    const { store: credentials } = mapCredentialStore();
    let adapter: TraceabilityAdapter | undefined;
    let active: TraceabilityAdapter | undefined;
    let metadataSubscription: vscode.Disposable | undefined;
    let activitySubscription: vscode.Disposable | undefined;
    try {
      await credentials.setCredentials("acme.atlassian.net", "client", "secret");
      const registry = new TraceabilityAdapterRegistry();
      registry.register(createXrayAdapterFactory(
        credentials,
        () => Promise.resolve(connected("acme.atlassian.net")),
        memento(),
        { createStepResolver: () => () => undefined, workspaceRootFor: () => undefined },
        trustedWorkspace()
      ));
      const logger = Logger.create();
      const operations = vi.spyOn(logger, "info");
      const operationWarnings = vi.spyOn(logger, "warn");
      adapter = (await registry.activate("xray", { config, logger }))!;
      const metadata = adapter.metadata!;
      if (issueIdOnly) {
        const authoring = adapter.testAuthoring!;
        adapter = {
          ...adapter, testAuthoring: { ...authoring, createTest: async (spec, signal) => {
            const receipt = await authoring.createTest(spec, signal);
            settings["xray.siteUrl"] = "south.atlassian.net";
            active = undefined;
            return receipt;
          } },
        };
      }
      active = adapter;
      const metadataMerged = new Promise<void>((resolve) => {
        metadataSubscription = metadata.onDidChange(() => {
          if (metadata.snapshot().tests.has(`CALC-${8 + count}`)) {
            resolve();
          }
        });
      });
      const queries: string[] = [];
      let created = 0;
      const remoteTests: Array<{ issueId: string; gherkin: string; testType: { name: string; kind: string }; jira: { key: string; summary: string } }> = [];
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        if (url.endsWith("/authenticate")) {
          return Promise.resolve({ status: 200, ok: true, headers: new Headers(), text: () => Promise.resolve(JSON.stringify("test.jwt.token")) } as Response);
        }
        const query = (JSON.parse(String(init.body)) as { query: string }).query;
        queries.push(query);
        if (query.includes("createTest(")) {
          if (malformed !== undefined && created === 1) {
            created++;
            return Promise.resolve(Response.json({ errors: malformed }));
          }
          const isB = query.includes('summary: "B"');
          remoteTests.push({
            issueId: String(45678 + created), gherkin: isB ? "Scenario: B\n  Given z" : "Scenario: A\n  Given x\n  Then y",
            testType: { name: "Cucumber", kind: "Gherkin" }, jira: { key: `CALC-${9 + created}`, summary: isB ? "B" : "A" },
          });
        }
        const tests = query.includes("key in") ? remoteTests.filter((test) => query.includes(test.jira.key)) : remoteTests;
        if (query.includes("createTest(") && missingReceipt) {
          return Promise.resolve(new Response("<html>Proxy status page</html>", { status: 200 }));
        }
        if (query.includes("createTest(") && emptyReceipt) {
          return Promise.resolve(Response.json({ data: { createTest: { test: {}, warnings: [] } } }));
        }
        if (rateLimited && query.includes("addTestsToTestSet(")) {
          return Promise.resolve(new Response("slow down", { status: 429, headers: { "Retry-After": "30" } }));
        }
        const body = query.includes("getTestSets(")
          ? { data: { getTestSets: query.includes("CALC-111")
            ? { results: [{ issueId: "set-111", jira: { key: "CALC-111" } }] }
            : { total: 0, results: [] } } }
          : query.includes("getTestPlans(")
            ? { data: { getTestPlans: { results: [{ issueId: "plan-222", jira: { key: "CALC-222" } }] } } }
          : query.includes("addTestsToTestSet(")
            ? membershipFailed
              ? { errors: [{ message: "Set membership rejected" }] }
              : { data: { addTestsToTestSet: { addedTests: Array.from({ length: count }, (_, index) => String(45678 + index)) } } }
          : query.includes("addTestsToTestPlan(")
            ? { data: { addTestsToTestPlan: { addedTests: Array.from({ length: count }, (_, index) => String(45678 + index)) } } }
          : query.includes("createTest(")
          ? {
            data: { createTest: { test: {
              issueId: String(45678 + created),
              ...(!issueIdOnly ? { jira: { key: mode.includes("padded") ? " PAY-SG-22 " : `${foreignReceipt ? "other" : "calc"}-${9 + created}` } } : {}),
            }, warnings: [] } },
            ...(mixedReceipt && (!partialBulk || created === 1)
              ? { errors: [{ message: "Could not read back some test fields" }] } : {}),
          }
          : { data: { getTests: { total: tests.length, results: tests } } };
        if (query.includes("createTest(")) {created++;}
        if (query.includes("addTestsToTestPlan(") && mode.includes("final association")) {
          settings["xray.siteUrl"] = "south.atlassian.net";
          active = undefined;
        }
        return Promise.resolve({ status: 200, ok: true, headers: new Headers(), text: () => Promise.resolve(JSON.stringify(body)) } as Response);
      });
      const scenario = { filePath: "/ws/a.feature", line: 4, name: "A", kind: "scenario" } as const;
      const feature = "Feature: F\n\n@smoke\nScenario: A\n  Given x\n  Then y\n" + (bulk ? "\nScenario: B\n  Given z\n" : "") + (count === 3 ? "\nScenario: C\n  Given zz\n" : "");
      const { doc, apply } = stubEditableDocument(feature);
      if (mode.includes("tag open") || mode.includes("scenario resolution")) {
        vi.mocked(vscode.workspace.openTextDocument).mockImplementation(() => {
          if (created > 0 || mode.includes("scenario resolution")) {
            if (siteChanged) {settings["xray.siteUrl"] = "south.atlassian.net";}
            active = undefined;
            if (mode.includes("failed tag open")) {return Promise.reject(new Error("feature closed"));}
          }
          return Promise.resolve(doc as unknown as vscode.TextDocument);
        });
      }
      if (duringSave) {
        const save = doc.save.getMockImplementation()!;
        doc.save.mockImplementation(() => {
          active = undefined;
          return save();
        });
      }
      if (tagRejected) {apply.mockResolvedValueOnce(false);}
      vi.spyOn(vscode.window, "showQuickPick").mockImplementation(async (items) =>
        (items as readonly vscode.QuickPickItem[])[associated && !mode.includes("during confirmation") ? 3 : 0] as never
      );
      vi.spyOn(vscode.window, "showInputBox").mockResolvedValueOnce("calc-111" as never).mockResolvedValueOnce("CALC-222" as never);
      const info = vi.spyOn(vscode.window, "showInformationMessage");
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async (_message, options) => {
        if ((options as vscode.MessageOptions | undefined)?.modal) {
          if (disposedDuringConfirm) {await adapter?.dispose?.();}
          if (mode.includes("changed during confirmation")) {
            settings["xray.siteUrl"] = "south.atlassian.net";
            active = undefined;
          }
          return (bulk ? "Create tests" : "Create test") as never;
        }
        return undefined as never;
      });
      if (bulk) {
        const scenarios = [scenario, { ...scenario, line: 8, name: "B" }];
        if (count === 3) {scenarios.push({ ...scenario, line: 11, name: "C" });}
        await metadata.sync({ projectKeys: ["CALC"], testKeys: [] });
        const scope = projectScopeStore(memento(), () => {});
        const manager = makeCommandManager(makeContext({ traceabilityAdapter: adapter, config }), {
          credentialStore: credentials,
          traceabilitySubsystem: {
            traceabilityPanelActive: true, connected: true, getActiveAdapter: () => active, getSnapshot: () => ({
              links: [], untraced: scenarios.map((ref) => ({ scenario: ref, reqKeys: [] })), orphans: [],
              stale: false, completeProjects: ["CALC"], errors: [],
            }),
            knownTestKeys: () => [...metadata.snapshot().tests.keys()], tagDerivedProjectKeys: () => [],
            projectScope: () => scope, mappingPageSize: () => NO_MAPPING_PAGE_SIZE, onDidChangeSnapshot: metadata.onDidChange,
          } as unknown as TraceabilitySubsystem,
        });
        traceabilityCommands(manager).openBoard();
        const panel = win.__webviewPanels.at(-1)!;
        await receiveBoard(panel, "shell", { type: "ready" });
        await receiveBoard(panel, "board", { type: "scope", project: "CALC" });
        for (const ref of scenarios) {
          await receiveBoard(panel, "board", { type: "select", target: "scenario", id: scenarioDropId(ref), on: true });
        }
        expect(boardPosts(panel).filter((post) => post.type === "render").at(-1)).toMatchObject({
          project: "CALC", createVerb: { enabled: true, label: `Create ${count} tests in CALC` },
          scenarios: expect.arrayContaining(scenarios.map((ref) => expect.objectContaining({ dropId: scenarioDropId(ref), selected: true }))),
        });
        const activity = traceabilityBoardDeps(manager);
        const completed = new Promise<void>((resolve) => {
          let started = false;
          activitySubscription = activity.onDidChangeActivity(() => {
            if (activity.mutationActive()) {started = true;}
            else if (started) {resolve();}
          });
        });
        await receiveBoard(panel, "board", { type: "bulkCreate" });
        await completed;
      } else {
        const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter, config }));
        const pending = handlers.get("playwrightBddRunner.traceability.linkScenario")!({ kind: "untraced", item: { scenario } });
        if (mode.includes("picker open")) {settings["xray.siteUrl"] = "south.atlassian.net";}
        await confirmLink(pending, " create");
      }
      const mutations = queries.filter((query) => query.includes("createTest("));
      if (beforeCreate) {
        expect(mutations).toHaveLength(0);
        expect(doc.getText()).toBe(feature);
        expect(apply).not.toHaveBeenCalled();
        expect([...confirm.mock.calls, ...error.mock.calls].map(([message]) => String(message)).join("\n")).toMatch(/tracker connection changed/i);
        return;
      }
      if (mode.includes("final association")) {
        expect(mutations).toHaveLength(2);
        expect(doc.getText()).toContain("@smoke @TEST_CALC-10\nScenario: A");
        expect(doc.getText()).toContain("@TEST_CALC-9\nScenario: B");
        expect(queries.filter((query) => query.includes("addTestsTo"))).toHaveLength(2);
        return;
      }
      if (duringSave) {
        expect(mutations).toHaveLength(1);
        expect(doc.getText()).toBe(feature);
        expect(apply).toHaveBeenCalledTimes(2);
        expect(queries.some((query) => query.includes("addTestsTo"))).toBe(false);
        expect(confirm.mock.calls.at(-1)?.[0]).toContain("Association not attempted for Test Set CALC-111 and Test Plan CALC-222.");
        return;
      }
      if (connectionLost) {
        expect(mutations).toHaveLength(1);
        expect(queries.some((query) => query.includes("addTestsTo"))).toBe(false);
        expect(doc.getText()).toBe(feature);
        expect(apply).not.toHaveBeenCalled();
        expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/Created CALC-/));
        const notices = [...confirm.mock.calls.slice(1), ...error.mock.calls].map(([message]) => String(message)).join("\n");
        expect(notices).toMatch(issueIdOnly ? /Issue id 45678.*acme\.atlassian\.net/ : /CALC-9.*acme\.atlassian\.net/);
        return;
      }
      if (disposedDuringConfirm) {
        expect(mutations).toHaveLength(0);
        expect(apply).not.toHaveBeenCalled();
        expect(doc.getText()).toBe(feature);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not create the Xray test"));
        return;
      }
      if (ambiguous) {
        expect(mutations).toHaveLength(partialBulk ? 2 : 1);
        expect(mutations.at(-1)).toContain(`summary: "${bulk && (!partialBulk || count === 3) ? "B" : "A"}"`);
        expect(queries.some((query) => query.includes("addTestsTo"))).toBe(false);
        expect(apply).toHaveBeenCalledTimes(partialBulk ? 1 : 0);
        const first = count === 3 ? "Scenario: C" : "Scenario: B";
        expect(doc.getText()).toBe(partialBulk ? feature.replace(first, `@TEST_CALC-9\n${first}`) : feature);
        expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/Created CALC-|test was created/));
        expect(error).not.toHaveBeenCalled();
        const createOperations = (calls: ReadonlyArray<Parameters<Logger["info"]>>): Array<Record<string, unknown>> =>
          calls.flatMap(([, data]) =>
            data && typeof data === "object" && !Array.isArray(data) && data["operation"] === "xray.test.create" ? [data] : []
          );
        const [operation] = createOperations(operationWarnings.mock.calls);
        expect(operation).toMatchObject({ operationId: expect.any(String), outcomeCertainty: "unknown" });
        expect(createOperations(operations.mock.calls)).toHaveLength(partialBulk ? 1 : 0);
        const warning = String(confirm.mock.calls.at(-1)?.[0]);
        expect(warning).toMatch(/outcome is unknown/i);
        expect(warning).toContain(String(operation?.["operationId"]));
        expect(warning).toContain("Check the remote service before retrying.");
        if (mixedReceipt || foreignReceipt) {expect(warning).toContain(`issue id ${partialBulk ? "45679" : "45678"}`);}
        if (foreignReceipt) {expect(warning).toContain(mode.includes("padded") ? "PAY-SG-22" : "OTHER-9");}
        if (bulk && !partialBulk) {expect(warning).toContain("1 not attempted");}
        if (partialBulk) {
          expect(warning).toContain("Confirmed creation of 1 Xray test");
          expect(warning).toContain("Association not attempted for Test Set CALC-111 and Test Plan CALC-222.");
        }
        return;
      }

      await metadataMerged;
      expect(mutations).toHaveLength(count);
      const mutation = mutations.at(-1)!;
      expect(mutation).toContain('testType: { name: "Cucumber" }');
      expect(mutation).toContain('project: { key: "CALC" }');
      expect(mutation).toContain('summary: "A"');
      expect(mutation).toContain('gherkin: "Scenario: A\\n  Given x\\n  Then y"');
      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining("project CALC on acme.atlassian.net"),
        { modal: true },
        bulk ? "Create tests" : "Create test"
      );
      expect(apply).toHaveBeenCalledTimes(count);
      if (tagRejected) {
        expect(doc.getText()).toBe(feature);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("CALC-9 was created, but the feature file edit was not applied"));
      } else {expect(doc.getText()).toContain(`@smoke @TEST_CALC-${8 + count}\nScenario: A`);}
      if (bulk) {expect(doc.getText()).toContain("@TEST_CALC-9\nScenario: B");}
      if (associated) {
        expect(String(confirm.mock.calls[0]?.[0])).toContain("Test Set CALC-111 and Test Plan CALC-222");
        const ids = bulk ? '"45678", "45679"' : '"45678"';
        expect(queries.filter((query) => query.includes("addTestsToTestSet("))).toEqual([
          `mutation { addTestsToTestSet(issueId: "set-111", testIssueIds: [${ids}]) { addedTests warning } }`,
        ]);
        if (rateLimited) {
          expect(queries.some((query) => query.includes("addTestsToTestPlan("))).toBe(false);
          expect(error).toHaveBeenCalledWith(expect.stringMatching(/CALC-111: .*rate limiting \(HTTP 429\): try again in 1 minute\./));
          expect(confirm).toHaveBeenLastCalledWith("Created tests remain: CALC-9. Association not attempted for Test Plan CALC-222.");
          return;
        }
        expect(queries.filter((query) => query.includes("addTestsToTestPlan("))).toEqual([
          `mutation { addTestsToTestPlan(issueId: "plan-222", testIssueIds: [${ids}]) { addedTests warning } }`,
        ]);
        for (const name of membershipFailed ? ["Test Plan CALC-222"] : ["Test Set CALC-111", "Test Plan CALC-222"]) {
          expect(info).toHaveBeenCalledWith(expect.stringContaining(`Added ${count} of ${count} created tests to ${name}.`));
        }
        if (membershipFailed) {
          expect(error).toHaveBeenCalledWith(expect.stringContaining("Created tests remain: CALC-9. Could not add tests to Test Set CALC-111"));
          expect(error.mock.calls.some(([message]) => String(message).includes("Could not create"))).toBe(false);
        }
      } else {
        expect(queries.some((query) => query.includes("addTestsTo"))).toBe(false);
      }
      expect(metadata.snapshot().tests.get(`CALC-${8 + count}`)).toMatchObject({
        issueId: String(45677 + count), summary: "A", gherkin: "Scenario: A\n  Given x\n  Then y",
      });
      if (bulk) {expect(metadata.snapshot().tests.get("CALC-9")).toMatchObject({ issueId: "45678", summary: "B", gherkin: "Scenario: B\n  Given z" });}
    } finally {
      activitySubscription?.dispose();
      metadataSubscription?.dispose();
      await adapter?.dispose?.();
      credentials.dispose();
    }
  });

  async function reMap(feature: string): Promise<string> {
    const adapter = new InMemoryTraceabilityAdapter();
    adapter.seedCatalogue([{ key: "9", summary: "Nine" }], []);
    await adapter.metadata.sync({ testKeys: ["9"] });
    const { doc, apply } = stubEditableDocument(feature);
    const handlers = captureHandlers(makeContext({ traceabilityAdapter: adapter }));
    await confirmLink(
      handlers.get("playwrightBddRunner.traceability.linkScenario")!({
        kind: "link",
        link: { scenario: { filePath: "/ws/a.feature", line: 4, name: "A", kind: "scenario" } },
      }),
      "9"
    );
    expect(apply).toHaveBeenCalledOnce();
    return doc.getText();
  }

  it("re-maps an already-linked LF document to the picked key, byte-exact", async () => {
    expect(await reMap("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n")).toBe(
      "Feature: F\n\n@TC-9\nScenario: A\n  Given x\n"
    );
  });

  it("re-maps an already-linked CRLF document without a doubled carriage return", async () => {
    const out = await reMap("Feature: F\r\n\r\n@TC-5\r\nScenario: A\r\n  Given x\r\n");
    expect(out).toBe("Feature: F\r\n\r\n@TC-9\r\nScenario: A\r\n  Given x\r\n");
    expect(out).not.toContain("\r\r");
  });
});

describe("traceability linkScenario contributions", () => {
  interface Pkg {
    contributes: {
      commands: Array<{ command: string; category?: string }>;
      menus: Record<string, Array<{ command?: string; when?: string; group?: string }>>;
    };
  }
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf-8")
  ) as Pkg;
  const CMD = "playwrightBddRunner.traceability.linkScenario";

  it("declares the command under the Specwright category", () => {
    expect(pkg.contributes.commands.find((c) => c.command === CMD)?.category).toBe("Specwright");
  });

  it("keeps link actions out of native item menus", () => {
    const items = pkg.contributes.menus["view/item/context"]!.filter((e) => e.command === CMD);
    expect(items).toEqual([]);
  });

  it("hides the node action from the palette", () => {
    const palette = pkg.contributes.menus["commandPalette"]!;
    const entries = palette.filter((entry) => entry.command === CMD);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.when).toBe("false");
  });
});

describe("traceability sync command handler", () => {
  afterEach(() => {
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
  });

  it("guides the user when no metadata capability is active", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const handlers = captureHandlers(makeContext());
    await handlers.get("playwrightBddRunner.traceability.sync")!();
    expect(String(info.mock.calls[0]?.[0])).toContain("Connect");
  });

  // A subsystem whose adapter derives projects from its keys, with every seam the sync scope reads:
  // the tag-derived keys, the catalogue the last sync left, the provider directory, and the board's
  // stored project selection. Its sync commits like the real one (a fresh `syncedAt` per run) unless
  // `commits: false` reproduces a run that discarded its pages and left the snapshot untouched.
  function syncSubsystem(over: {
    sync?: (scope: SyncScope, signal?: AbortSignal, onProgress?: SyncProgress) => Promise<void>;
    snapshotErrors?: string[];
    tests?: Map<string, unknown>;
    catalogueProjects?: string[];
    tagDerived?: string[];
    testKeys?: string[];
    directory?: string[];
    derivesProjects?: boolean;
    scope?: ProjectScopeStore;
    completeProjects?: string[];
    commits?: boolean;
    connected?: boolean;
  } = {}): TraceabilitySubsystem {
    const run = over.sync ?? ((): Promise<void> => Promise.resolve());
    let syncedAt: number | undefined;
    const adapter = {
      keyGrammar: {
        testPrefix: "TEST_",
        ...(over.derivesProjects === false ? {} : { projectOf: (k: string) => k.split("-")[0] }),
      },
      metadata: {
        sync: async (scope: SyncScope, signal?: AbortSignal, onProgress?: SyncProgress): Promise<void> => {
          await run(scope, signal, onProgress);
          if (over.commits !== false) {
            syncedAt = (syncedAt ?? 0) + 1;
          }
        },
        snapshot: () => ({
          tests: over.tests ?? new Map(),
          fetchedScopes: [],
          catalogueProjects: over.catalogueProjects ?? [],
          completeProjects: [],
          verifiedAbsentKeys: [],
          stale: false,
          errors: over.snapshotErrors ?? [],
          syncedAt,
        }),
      },
      ...(over.directory
        ? {
            projectDirectory: {
              cached: () => ({ projects: over.directory!.map((key) => ({ key, name: key })), truncated: false }),
              list: () => Promise.resolve({ projects: [], truncated: false }),
            },
          }
        : {}),
    };
    return {
      traceabilityPanelActive: true,
      connected: over.connected ?? true,
      getSnapshot: () => ({
        links: [],
        untraced: [],
        orphans: [],
        stale: false,
        completeProjects: over.completeProjects ?? ["CALC"],
        errors: [],
      }),
      getActiveAdapter: () => adapter,
      knownTestKeys: () => over.testKeys ?? [],
      tagDerivedProjectKeys: () => over.tagDerived ?? [],
      projectScope: () => over.scope ?? NO_PROJECT_SCOPE,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      onDidChangeSnapshot: new vscode.EventEmitter<void>().event,
    } as unknown as TraceabilitySubsystem;
  }

  function managerFor(
    subsystem: TraceabilitySubsystem,
    settings: Record<string, unknown> = {},
    logger = Logger.create(),
    workspaceTrust = trustedWorkspace(),
    credentialStore?: XrayCredentialStore
  ): CommandManager {
    const workspaceConfig = {
      get: (key: string, fallback: unknown) => (key in settings ? settings[key] : fallback),
      inspect: (key: string) => key in settings ? { key, workspaceValue: settings[key] } : { key },
    } as unknown as vscode.WorkspaceConfiguration;
    return makeCommandManager(makeContext({ config: ExtensionConfig.create(workspaceConfig, false), logger, workspaceTrust }), {
      traceabilitySubsystem: subsystem,
      credentialStore,
    });
  }

  const runSyncOn = (mgr: CommandManager): Promise<void> =>
    traceabilityCommands(mgr).syncTraceability();

  // The board's two ways into the sync: the Sync button and the quiet per-project load.
  const boardLoads = (mgr: CommandManager): { runSync: () => Promise<void>; autoSync: (key: string) => Promise<void> } =>
    traceabilityBoardDeps(mgr);

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("schedules one quiet direct sync for bounded reindex diagnostics and contains refresh failure", async () => {
    const logger = Logger.create();
    const commands = traceabilityCommands(managerFor(syncSubsystem({ catalogueProjects: ["CALC"] }), {}, logger));
    const sync = vi.spyOn(commands, "syncTraceability").mockImplementation(() => {
      throw new Error("refresh offline");
    });
    const logged = vi.spyOn(logger, "warn");
    const recover = commands as unknown as {
      scheduleProjectSync(project: string, diagnostics?: Iterable<string>): void;
    };

    recover.scheduleProjectSync("CALC", ["ordinary warning", "Project may need re-indexing", "reindexed"]);
    await flush();

    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith({ announce: false, explicitKey: "CALC", forceProject: true });
    expect(logged).toHaveBeenCalledWith(
      "Follow-up traceability sync failed",
      expect.objectContaining({ project: "CALC", error: "refresh offline" })
    );
  });

  it("does not schedule recovery for an ordinary provider warning", async () => {
    const commands = traceabilityCommands(managerFor(syncSubsystem()));
    const sync = vi.spyOn(commands, "syncTraceability").mockResolvedValue();
    (commands as unknown as { scheduleProjectSync(project: string, diagnostics?: Iterable<string>): void })
      .scheduleProjectSync("CALC", ["summary was trimmed"]);

    await flush();

    expect(sync).not.toHaveBeenCalled();
  });

  it("starts a successful create's project sync only after the authoring mutation owner has retired", async () => {
    const commands = traceabilityCommands(managerFor(syncSubsystem({ catalogueProjects: ["CALC"] })));
    const internals = commands as unknown as {
      operations: { mutationActive: boolean };
      scheduleProjectSync(project: string, diagnostics?: Iterable<string>): void;
      getAuthoringCommands(): { bulkCreateTests(): Promise<void> };
    };
    vi.spyOn(internals, "getAuthoringCommands").mockReturnValue({
      bulkCreateTests: async () => {
        internals.scheduleProjectSync("CALC");
      },
    });
    const activeWhenSyncStarts: boolean[] = [];
    const sync = vi.spyOn(commands, "syncTraceability").mockImplementation(() => {
      activeWhenSyncStarts.push(internals.operations.mutationActive);
      return Promise.resolve();
    });

    await commands.bulkCreateTests();
    await flush();

    expect(activeWhenSyncStarts).toEqual([false]);
    expect(sync).toHaveBeenCalledWith({ announce: false, explicitKey: "CALC", forceProject: true });
  });

  it("syncs with the workspace + configured project scope and surfaces snapshot errors as a toast", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);

    await runSyncOn(managerFor(syncSubsystem({ sync, snapshotErrors: ["boom"], testKeys: ["CALC-1"] })));

    expect(sync).toHaveBeenCalledWith({ testKeys: ["CALC-1"], projectKeys: [] }, expect.anything(), expect.anything());
    expect(errorToast).toHaveBeenCalled();
  });

  it("scopes the sync to the tags and the already-synced catalogue, never the provider directory", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const subsystem = syncSubsystem({
      sync,
      testKeys: ["CALC-1"],
      tagDerived: ["CALC"],
      catalogueProjects: ["MATH"],
      directory: ["OPS"],
    });

    await runSyncOn(managerFor(subsystem));

    expect(sync).toHaveBeenCalledWith(
      { testKeys: ["CALC-1"], projectKeys: ["CALC", "MATH"] },
      expect.anything(),
      expect.anything()
    );
  });

  it("fetches the chosen projects and nothing else once the setting names the scope", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const subsystem = syncSubsystem({
      sync,
      testKeys: ["CALC-1"],
      tagDerived: ["CALC"],
      catalogueProjects: ["MATH"],
      directory: ["OPS"],
    });

    await runSyncOn(managerFor(subsystem, { "xray.syncProjectKeys": ["shop"] }));

    expect(sync).toHaveBeenCalledWith(
      { testKeys: [], projectKeys: ["SHOP"] },
      expect.anything(),
      expect.anything()
    );
  });

  it("does not fetch tagged keys outside an explicit selection when their project cannot be derived", async () => {
    const sync = vi.fn(() => Promise.resolve());

    await runSyncOn(managerFor(syncSubsystem({
      sync,
      testKeys: ["SHOP-9"],
      derivesProjects: false,
    }), { "xray.syncProjectKeys": ["CALC"] }));

    expect(sync).toHaveBeenCalledWith(
      { testKeys: [], projectKeys: ["CALC"] },
      expect.anything(),
      expect.anything()
    );
  });

  it("carries the default project key into the sync scope, so a create target is also a sync target", async () => {
    const sync = vi.fn(() => Promise.resolve());

    await runSyncOn(managerFor(syncSubsystem({ sync }), { "xray.defaultProjectKey": " pay " }));

    expect(sync).toHaveBeenCalledWith({ testKeys: [], projectKeys: ["PAY"] }, expect.anything(), expect.anything());
  });

  it("does not widen an ordinary palette sync with the board's working project", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const scope = projectScopeStore(memento(), () => undefined);
    scope.set("PAY");
    // The board really is working in PAY, so a scope without it cannot be a selection that never landed.
    expect(scope.get(["PAY", "OPS"])).toBe("PAY");

    await runSyncOn(managerFor(syncSubsystem({ sync, directory: ["PAY", "OPS"], scope, catalogueProjects: ["MATH"] })));

    expect(sync).toHaveBeenCalledWith({ testKeys: [], projectKeys: ["MATH"] }, expect.anything(), expect.anything());
  });

  it("fetches only the pinned projects when the board is viewing another project", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const scope = projectScopeStore(memento(), () => undefined);
    scope.set("PAY");
    const mgr = managerFor(
      syncSubsystem({ sync, directory: ["PAY", "OPS"], scope }),
      { "xray.syncProjectKeys": ["SHOP"] }
    );

    await boardLoads(mgr).runSync();

    expect(sync).toHaveBeenCalledWith({ testKeys: [], projectKeys: ["SHOP"] }, expect.anything(), expect.anything());
  });

  it("names the working project once when a standing rung already holds it", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const scope = projectScopeStore(memento(), () => undefined);
    scope.set("MATH");
    const mgr = managerFor(syncSubsystem({ sync, scope, catalogueProjects: ["MATH"] }));

    await boardLoads(mgr).runSync();

    expect(sync).toHaveBeenCalledWith({ testKeys: [], projectKeys: ["MATH"] }, expect.anything(), expect.anything());
  });

  it("does not retry a board project through ordinary Sync after its quiet load failed", async () => {
    let failNext = true;
    const sync = vi.fn(() => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("the site is unreachable"));
      }
      return Promise.resolve();
    });
    const scope = projectScopeStore(memento(), () => undefined);
    scope.set("PAY");
    const mgr = managerFor(syncSubsystem({ sync, directory: ["PAY", "OPS"], scope }));

    await boardLoads(mgr).autoSync("PAY");
    await boardLoads(mgr).runSync();

    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenLastCalledWith({ testKeys: [], projectKeys: ["PAY"] }, expect.anything(), expect.anything());
  });

  it("coalesces concurrent invocations into a single in-flight run", async () => {
    let resolveSync!: () => void;
    const sync = vi.fn(() => new Promise<void>((resolve) => { resolveSync = resolve; }));
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }));

    const first = runSyncOn(mgr);
    const second = runSyncOn(mgr);
    resolveSync();
    await Promise.all([first, second]);

    // The second invoke joined the in-flight run rather than starting a second sync.
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it.each([
    { outcome: "result", snapshotErrors: [], toast: "Synced 0 remote tests." },
    { outcome: "failure", snapshotErrors: ["boom"], toast: "Sync completed with errors: see the output channel for details." },
  ])("tells a user who joins a quiet sync its $outcome", async ({ outcome, snapshotErrors, toast }) => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);
    let resolveSync!: () => void;
    const sync = vi.fn(() => new Promise<void>((resolve) => { resolveSync = resolve; }));
    const { autoSync, runSync } = boardLoads(managerFor(syncSubsystem({ sync, snapshotErrors, tagDerived: ["CALC"] })));

    const quiet = autoSync("PAY");
    const joined = runSync();
    resolveSync();
    await Promise.all([quiet, joined]);

    expect(sync).toHaveBeenCalledOnce();
    expect(info.mock.calls).toEqual(outcome === "result" ? [[toast]] : []);
    expect(errorToast.mock.calls).toEqual(outcome === "failure" ? [[toast, "Show Output"]] : []);
  });

  it("stays quiet on the load after one a user joined", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = managerFor(syncSubsystem({ tagDerived: ["CALC"] }));
    const { autoSync, runSync } = boardLoads(mgr);
    await Promise.all([autoSync("PAY"), runSync()]);
    await autoSync("SHOP");
    expect(info).toHaveBeenCalledOnce();
  });

  it("cancels a running sync when workspace trust ends", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const trust = trustedWorkspace();
    const sync = vi.fn((_scope: SyncScope, signal?: AbortSignal) => new Promise<void>((resolve) => {
      signal?.addEventListener("abort", () => resolve(), { once: true });
    }));
    const running = runSyncOn(managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }), {}, Logger.create(), trust));

    await trust.dispose();
    await running;

    expect(info).toHaveBeenCalledExactlyOnceWith("Sync cancelled.");
  });

  // The live adapter refuses reads once its site is no longer the configured one, so the command has to
  // end the run itself.
  it.each([true, false])("states the outcome of a sync overtaken by a site switch (announced: %s)", async (announce) => {
    const settings: Record<string, unknown> = { "xray.siteUrl": "north.atlassian.net", "xray.syncProjectKeys": ["CALC"] };
    const logger = Logger.create();
    const { store } = mapCredentialStore();
    await store.setCredentials("north.atlassian.net", "account", "secret");
    const trust = trustedWorkspace();
    const registry = new TraceabilityAdapterRegistry();
    registry.register(createXrayAdapterFactory(
      store, () => Promise.resolve(connected("north.atlassian.net")), memento(),
      { createStepResolver: () => () => undefined, workspaceRootFor: () => undefined }, trust
    ));
    const config = ExtensionConfig.create({
      get: (key: string, fallback: unknown) => (key in settings ? settings[key] : fallback),
      inspect: (key: string) => ({ key, workspaceValue: settings[key] }),
    } as unknown as vscode.WorkspaceConfiguration, false);
    const adapter = (await registry.activate("xray", { config, logger }))!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {release = resolve;});
    const read = vi.fn();
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/authenticate")) {return Response.json("test.jwt.token");}
      read();
      await held;
      return Response.json({ data: { getTests: { total: 0, results: [] } } });
    });
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const warn = vi.spyOn(logger, "warn");
    // The subsystem withholds its adapter as soon as the configured site differs from the adapter's.
    const getActiveAdapter = (): TraceabilityAdapter | undefined =>
      settings["xray.siteUrl"] === "north.atlassian.net" ? adapter : undefined;
    const mgr = managerFor({ ...syncSubsystem(), getActiveAdapter } as unknown as TraceabilitySubsystem, settings, logger, trust);
    try {
      const panel = await openBoardFor(mgr);
      const running = traceabilityCommands(mgr).syncTraceability({ announce });
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      settings["xray.siteUrl"] = "south.atlassian.net";
      release();
      await running;

      expect(strips(panel).at(-1)).toBe("");
      const outcome = "Sync stopped because the tracker connection changed. Sync again for the current connection.";
      expect(info.mock.calls).toEqual(announce ? [[outcome]] : []);
      expect(warn).toHaveBeenCalledWith(outcome, expect.anything());
      expect(() => adapter.metadata!.snapshot()).toThrow();
    } finally {
      vi.unstubAllGlobals();
      await adapter.dispose?.();
    }
  });

  it.each([undefined, "Test 102 was already associated with the Test Set"])("syncs the project after tests are added to a Test Set (warning: %s)", async (warning) => {
    const synced: SyncScope[] = [];
    const subsystem = syncSubsystem({
      sync: (scope) => {synced.push(scope); return Promise.resolve();},
      scope: { get: () => "CALC", set: () => Promise.resolve() },
    });
    Object.assign(subsystem.getActiveAdapter()!, {
      label: "Xray",
      keyGrammar: { projectOf: (key: string) => key.split("-")[0]!, canonicalizeKey: (key: string) => key, keyShape: /^[A-Z]+-\d+$/, testPrefix: "TEST_", reqPrefix: "REQ_" },
      testAuthoring: {
        createTest: vi.fn(),
        resolveTestContainer: (kind: string, key: string) => Promise.resolve({ kind, key, issueId: "5000" }),
        addTestsToContainer: (_kind: string, _id: string, ids: readonly string[]) => Promise.resolve({ addedTests: ids, ...(warning ? { warning } : {}) }),
      },
    });
    const links = [{ testKey: "CALC-1", scenario: { filePath: "/ws/a.feature", line: 3, name: "Log in", kind: "scenario" }, reqKeys: [], meta: { key: "CALC-1", issueId: "101" } }];
    const base = subsystem.getSnapshot()!;
    const { store } = mapCredentialStore();
    await store.setCredentials("acme.atlassian.net", "account", "secret");
    const mgr = managerFor(
      { ...subsystem, getSnapshot: () => ({ ...base, links }) } as unknown as TraceabilitySubsystem,
      { "xray.siteUrl": "acme.atlassian.net" },
      undefined,
      undefined,
      store
    );
    vi.spyOn(BoardPanel, "selectedTests").mockReturnValue(["CALC-1"]);
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("CALC-90");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Add to Test Set" as never);

    await traceabilityCommands(mgr).addToTestSet();
    await flush();

    expect(synced).toEqual([{ projectKeys: ["CALC"], testKeys: [] }]);
  });

  // A project picked mid-run cannot be in the running scope, which was resolved before the pick, so it
  // is not allowed to join: it earns exactly one follow-up whose scope covers it.
  it("reruns once for a project picked while a sync is in flight, with the picked key in scope", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const resolvers: Array<() => void> = [];
    const sync = vi.fn((_scope: SyncScope) => new Promise<void>((resolve) => resolvers.push(resolve)));
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }));
    const { autoSync } = boardLoads(mgr);

    const first = runSyncOn(mgr);
    void autoSync("PAY");
    void autoSync("PAY");
    expect(sync).toHaveBeenCalledTimes(1);

    resolvers[0]!();
    await first;
    await flush();

    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[0]![0]).toEqual({ testKeys: [], projectKeys: ["CALC"] });
    expect(sync.mock.calls[1]![0]).toEqual({ testKeys: [], projectKeys: ["CALC", "PAY"] });

    // One slot, so the two picks produced one follow-up and that follow-up queues nothing further.
    resolvers[1]!();
    await flush();
    expect(sync).toHaveBeenCalledTimes(2);
    // Only the run the user asked for spoke; the load it replayed stayed quiet.
    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith("Synced 0 remote tests.");
  });

  it("preserves every forced project behind an active sync despite later ordinary loads", async () => {
    const scopes: SyncScope[] = [];
    const resolvers: Array<() => void> = [];
    const sync = vi.fn((scope: SyncScope) => {
      scopes.push(scope);
      return new Promise<void>((resolve) => resolvers.push(resolve));
    });
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }));
    const commands = traceabilityCommands(mgr);
    const recover = commands as unknown as {
      scheduleProjectSync(project: string, diagnostics?: Iterable<string>): void;
    };

    const initial = runSyncOn(mgr);
    recover.scheduleProjectSync("CALC", ["CALC needs reindexing"]);
    recover.scheduleProjectSync("PAY", ["PAY needs reindexing"]);
    void boardLoads(mgr).autoSync("CALC");
    void boardLoads(mgr).autoSync("PAY");
    await flush();
    expect(sync).toHaveBeenCalledOnce();

    resolvers[0]!();
    await initial;
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
    resolvers[1]!();
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(3));
    resolvers[2]!();
    await flush();

    expect(scopes).toEqual([
      { testKeys: [], projectKeys: ["CALC"] },
      { testKeys: [], projectKeys: ["CALC"] },
      { testKeys: [], projectKeys: ["CALC", "PAY"] },
    ]);
  });

  // The gates belong to the moment the follow-up runs, not the moment it was queued: the run in flight
  // may well be the one that catalogues the picked project.
  it("re-checks the gates when it replays a queued pick, so nothing is fetched twice", async () => {
    const catalogueProjects: string[] = [];
    const resolvers: Array<() => void> = [];
    const sync = vi.fn((_scope: SyncScope) => new Promise<void>((resolve) => resolvers.push(resolve)));
    const mgr = managerFor(syncSubsystem({ sync, catalogueProjects, tagDerived: ["CALC"] }));

    const first = runSyncOn(mgr);
    void boardLoads(mgr).autoSync("PAY");
    catalogueProjects.push("PAY");
    resolvers[0]!();
    await first;
    await flush();

    expect(sync).toHaveBeenCalledOnce();
  });

  it("loads a project the catalogue has never held, quietly", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }));

    await boardLoads(mgr).autoSync("PAY");

    expect(sync).toHaveBeenCalledWith({ testKeys: [], projectKeys: ["CALC", "PAY"] }, expect.anything(), expect.anything());
    expect(info).not.toHaveBeenCalled();
  });

  // A pinned list is the durable scope, not a cage: the project the board just opened is fetched for
  // this run, and nothing else joins it. Without that rung the load can never catalogue its project,
  // so the board would ask for it again on every repaint.
  it("loads a board's project under a pinned list without widening the pinned scope", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }), {
      "xray.syncProjectKeys": ["SHOP"],
    });

    await boardLoads(mgr).autoSync("PAY");

    expect(sync).toHaveBeenCalledWith(
      { testKeys: [], projectKeys: ["PAY", "SHOP"] },
      expect.anything(),
      expect.anything()
    );
  });

  it("loads nothing for a project an earlier sync already catalogued", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const mgr = managerFor(syncSubsystem({ sync, catalogueProjects: ["PAY"] }));

    await boardLoads(mgr).autoSync("PAY");

    expect(sync).not.toHaveBeenCalled();
  });

  // A quiet load that fails is a log line, not a notification: nobody asked for it, and a stale
  // connection verdict would raise the same red toast on every board open.
  it("logs a quiet load's failure rather than raising a notification", async () => {
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);
    const logger = Logger.create();
    const warn = vi.spyOn(logger, "warn");
    const mgr = managerFor(syncSubsystem({ snapshotErrors: ["boom"] }), {}, logger);

    await boardLoads(mgr).autoSync("PAY");

    expect(errorToast).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("A board load's sync failed", {
      error: "Sync completed with errors: see the output channel for details.",
    });
  });

  it("loads nothing while the tracker is not known to be reachable", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = managerFor(syncSubsystem({ sync, connected: false }));

    await boardLoads(mgr).autoSync("PAY");

    expect(sync).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("wires the board's Sync button to the serialized sync, so two clicks share one run", async () => {
    let resolveSync!: () => void;
    const sync = vi.fn(() => new Promise<void>((resolve) => { resolveSync = resolve; }));
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }));
    const { runSync } = boardLoads(mgr);

    const first = runSync();
    const second = runSync();
    resolveSync();
    await Promise.all([first, second]);

    // Rewiring the button to the unserialized command path would start a second, overlapping sync.
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("wires the board's Select projects button to the same project picker the palette opens", async () => {
    const quickPick = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    const mgr = managerFor(syncSubsystem({ tagDerived: ["CALC"] }));

    traceabilityBoardDeps(mgr).selectSyncProjects();
    await flush();

    expect(quickPick).toHaveBeenCalledWith(
      [expect.objectContaining({ label: "CALC" })],
      expect.objectContaining({ title: "Select Projects to Sync", canPickMany: true })
    );
  });

  it("says why the project picker did not open while a sync is running", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const quickPick = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    let resolveSync!: () => void;
    const sync = (): Promise<void> => new Promise((resolve) => { resolveSync = resolve; });
    const mgr = managerFor(syncSubsystem({ sync, tagDerived: ["CALC"] }));

    const syncing = runSyncOn(mgr);
    await traceabilityCommands(mgr).selectSyncProjects();
    expect(info.mock.calls).toEqual([["Finish the current sync, board operation or project picker before selecting projects to sync."]]);
    expect(quickPick).not.toHaveBeenCalled();

    resolveSync();
    await syncing;
    await traceabilityCommands(mgr).selectSyncProjects();
    expect(quickPick).toHaveBeenCalledOnce();
  });

  // The picker a palette entry opened is the same one the board would open, so the board's button reads as
  // dead for as long as it is up, then comes back on its own.
  it("paints the board's Select projects button dead while a picker is open", async () => {
    let confirm!: (picked: unknown) => void;
    vi.spyOn(vscode.window, "showQuickPick").mockReturnValue(
      new Promise((resolve) => {confirm = resolve;}) as never
    );
    const mgr = managerFor(syncSubsystem({ tagDerived: ["CALC"] }));
    BoardPanel.open(traceabilityBoardDeps(mgr));
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });
    const scopeEnabled = (): boolean => {
      const render = boardPosts(panel).filter((message) => message.type === "render").at(-1)!;
      return (render["syncScopeVerb"] as { enabled: boolean }).enabled;
    };
    expect(scopeEnabled()).toBe(true);

    const picking = traceabilityCommands(mgr).selectSyncProjects();
    await flush();
    expect(scopeEnabled()).toBe(false);

    confirm(undefined);
    await picking;

    expect(scopeEnabled()).toBe(true);
  });

  it("does not fetch or misreport cached tests when the persisted list is explicitly empty", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const sync = vi.fn(() => Promise.resolve());

    await runSyncOn(managerFor(syncSubsystem({
      sync,
      testKeys: ["CALC-1"],
      tagDerived: ["CALC"],
      catalogueProjects: ["CALC"],
      tests: new Map([["CALC-1", { key: "CALC-1" }]]),
    }), { "xray.syncProjectKeys": [] }));

    expect(sync).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("No projects or tagged tests are selected to sync.");
  });

  it("honors a quiet sync request when the persisted list is explicitly empty", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const sync = vi.fn(() => Promise.resolve());
    const commands = traceabilityCommands(managerFor(syncSubsystem({ sync, testKeys: ["CALC-1"] }), {
      "xray.syncProjectKeys": [],
    }));

    await commands.syncTraceability({ announce: false });

    expect(sync).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("honors a pre-cancelled sync token and disposes its listener", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);
    const dispose = vi.fn();
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_opts, task) =>
      (task as (p: unknown, t: unknown) => Thenable<unknown>)(
        { report: () => {} },
        { isCancellationRequested: true, onCancellationRequested: () => ({ dispose }) }
      )
    );
    const transport = vi.fn(() => Promise.resolve());
    const trust = trustedWorkspace();
    const subsystem = syncSubsystem({ sync: transport, tagDerived: ["CALC"] });
    const adapter = trustedAdapter(subsystem.getActiveAdapter()!, trust);
    vi.spyOn(subsystem, "getActiveAdapter").mockReturnValue(adapter);
    const logger = Logger.create();
    const logError = vi.spyOn(logger, "error");

    await runSyncOn(managerFor(subsystem, {}, logger, trust));

    expect(transport).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("Sync cancelled.");
    expect(errorToast).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  // The strip's whole lifecycle: the pages it counts, the handover to the repaint, and the clear that
  // keeps a failed run from stranding it.
  async function openBoardFor(mgr: CommandManager): Promise<StubBoardPanel> {
    traceabilityCommands(mgr).openBoard();
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });
    return panel;
  }

  const strips = (panel: StubBoardPanel): Array<string | undefined> =>
    boardPosts(panel).filter((m) => m.type === "syncProgress").map((m) => m["text"] as string | undefined);

  const reportingSync = (): ((scope: SyncScope, signal?: AbortSignal, onProgress?: SyncProgress) => Promise<void>) =>
    (_scope, _signal, onProgress) => {
      onProgress?.({ projectKey: "PAY", fetched: 100, total: 350 });
      return Promise.resolve();
    };

  it("counts a sync's pages onto the board's strip, then hands over to the repaint", async () => {
    const mgr = managerFor(syncSubsystem({ sync: reportingSync(), tagDerived: ["PAY"] }));
    const panel = await openBoardFor(mgr);

    await runSyncOn(mgr);

    expect(strips(panel)).toEqual(["Syncing PAY: 100 of 350 tests", "Rendering…"]);
  });

  it("clears the strip when the sync reports errors, so a failed run cannot strand it", async () => {
    vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);
    const mgr = managerFor(syncSubsystem({ sync: reportingSync(), tagDerived: ["PAY"], snapshotErrors: ["boom"] }));
    const panel = await openBoardFor(mgr);

    await runSyncOn(mgr);

    expect(strips(panel).at(-1)).toBe("");
  });

  it("posts only a clear when a sync reported no pages at all", async () => {
    const mgr = managerFor(syncSubsystem({ tagDerived: ["CALC"] }));
    const panel = await openBoardFor(mgr);

    await runSyncOn(mgr);

    expect(strips(panel)).toEqual([""]);
  });

  // A run that fetched pages and then discarded them (a credential change mid-sync) commits nothing and
  // fires no change event, so there is no repaint to hand over to.
  it("clears the strip when a run counted pages but committed nothing", async () => {
    const mgr = managerFor(syncSubsystem({ sync: reportingSync(), tagDerived: ["PAY"], commits: false }));
    const panel = await openBoardFor(mgr);

    await runSyncOn(mgr);

    expect(strips(panel).at(-1)).toBe("");
  });

  it("still counts a quiet load onto the strip, since that is all it says", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = managerFor(syncSubsystem({ sync: reportingSync() }));
    const panel = await openBoardFor(mgr);

    await boardLoads(mgr).autoSync("PAY");

    expect(strips(panel)).toEqual(["Syncing PAY: 100 of 350 tests", "Rendering…"]);
    expect(info).not.toHaveBeenCalled();
  });

  it("passes the resolved sync scope into the board model, so the empty available group says the right thing", () => {
    const built = (settings: Record<string, unknown>, tagDerived: string[] = []): BoardViewModel =>
      traceabilityBoardDeps(
        managerFor(syncSubsystem({ tagDerived, completeProjects: [] }), settings)
      ).buildModel();

    // Either half catches an inverted scope bit at the call site, since it flips both branches at once.
    expect(built({ "xray.syncProjectKeys": ["CALC"] })).toMatchObject({
      availableEmptyText: "No synced tests yet.",
    });
    // The setting is only one rung: a tag-derived project is scope enough for useful unsynced copy.
    expect(built({}, ["CALC"])).toMatchObject({ availableEmptyText: "No synced tests yet." });
    expect(built({})).toMatchObject({
      availableEmptyText: "Pick a project in the header to load its tests.",
    });
  });
});

describe("traceability sync contributions", () => {
  interface Pkg {
    contributes: {
      commands: Array<{ command: string; category?: string; icon?: string }>;
      menus: Record<string, Array<{ command?: string; when?: string; group?: string }>>;
    };
  }
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf-8")
  ) as Pkg;
  const CMD = "playwrightBddRunner.traceability.sync";

  it("declares the sync command under the Specwright category with a sync icon", () => {
    const command = pkg.contributes.commands.find((c) => c.command === CMD);
    expect(command?.category).toBe("Specwright");
    expect(command?.icon).toBe("$(sync)");
  });

  it("gates the palette entry and the view-title button on the connected context key", () => {
    const palette = pkg.contributes.menus["commandPalette"]!;
    expect(palette.find((e) => e.command === CMD)?.when).toBe("playwrightBddRunner.traceability.connected");

    const button = pkg.contributes.menus["view/title"]!.find((e) => e.command === CMD);
    expect(button?.when).toBe(
      "view == playwrightBddRunner.traceability && playwrightBddRunner.traceability.connected"
    );
  });
});

describe("traceability board drag-to-link drop handler", () => {
  afterEach(() => vi.restoreAllMocks());

  const A: ScenarioRef = { filePath: "/ws/a.feature", line: 3, name: "A", kind: "scenario" };

  function dropSnapshot(): TraceabilitySnapshot {
    return {
      links: [],
      untraced: [{ scenario: A, reqKeys: [] }],
      orphans: [{ testKey: "5", meta: { key: "5" } }],
      stale: false,
      completeProjects: ["CALC"],
      errors: [],
    };
  }

  function harness(snapshot: TraceabilitySnapshot) {
    const adapter = new InMemoryTraceabilityAdapter();
    const editor = stubEditableDocument("Feature: F\n\nScenario: A\n  Given x\n");
    const subsystem = {
      getActiveAdapter: () => adapter,
      getSnapshot: () => snapshot,
      projectScope: () => NO_PROJECT_SCOPE,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
    } as unknown as TraceabilitySubsystem;
    const dependencies = makeCommandDependencies({ traceabilitySubsystem: subsystem });
    const mgr = CommandManager.create(makeContext({ traceabilityAdapter: adapter }), dependencies);
    return { mgr, dependencies, ...editor };
  }

  const drop = (mgr: CommandManager, dropId: string, key: string): Promise<void> =>
    traceabilityBoardDeps(mgr).applyDrop!(dropId, key);

  it.each(["applyDrop", "applyUnlink"] as const)("ignores %s after the active adapter disconnects", async (method) => {
    const { mgr, apply, dependencies } = harness(dropSnapshot());
    const commands = traceabilityBoardDeps(mgr);
    dependencies.traceabilitySubsystem = { getActiveAdapter: () => undefined } as unknown as TraceabilitySubsystem;
    await commands[method]!(scenarioDropId(A), "5");
    expect(apply).not.toHaveBeenCalled();
    mgr.dispose();
  });

  it("writes the tag via a single WorkspaceEdit inserting the grammar-built tag", async () => {
    const { mgr, apply, doc } = harness(dropSnapshot());
    await drop(mgr, scenarioDropId(A), "5");
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.getText()).toBe("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n");
    expect(doc.save).toHaveBeenCalledOnce();
  });

  it("routes through the shared applyTagInsert rather than duplicating the insert", async () => {
    const { mgr, apply } = harness(dropSnapshot());
    const insert = vi.spyOn(
      linkCommands(mgr) as unknown as { applyTagInsert: (...a: unknown[]) => Promise<unknown> },
      "applyTagInsert"
    );
    await drop(mgr, scenarioDropId(A), "5");
    expect(insert).toHaveBeenCalledOnce();
    expect(insert.mock.calls[0]![0]).toMatchObject({ filePath: "/ws/a.feature", line: 3 });
    expect(insert.mock.calls[0]![1]).toBe("5");
    expect(apply).toHaveBeenCalledOnce();
  });

  it("rejects a stale drop with a toast and no edit when the scenario is gone from the snapshot", async () => {
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { mgr, apply } = harness(dropSnapshot());
    await drop(mgr, scenarioDropId({ ...A, line: 999 }), "5");
    expect(apply).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("rejects a drop naming a key the snapshot no longer knows", async () => {
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { mgr, apply } = harness(dropSnapshot());
    await drop(mgr, scenarioDropId(A), "NOPE-1");
    expect(apply).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("surfaces a failed write as an error toast without crashing", async () => {
    const { mgr, apply } = harness(dropSnapshot());
    apply.mockRejectedValue(new Error("disk full"));
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    await expect(drop(mgr, scenarioDropId(A), "5")).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
  });

  it("surfaces a refused write, which resolves rather than throwing, as an error toast", async () => {
    const { mgr, apply } = harness(dropSnapshot());
    apply.mockResolvedValue(false);
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    await drop(mgr, scenarioDropId(A), "5");

    expect(error.mock.calls[0]?.[0]).toBe("Could not link 5: the feature file edit was not applied");
  });

  it("refuses a stale source line even when the board still offers the drop target", async () => {
    const { mgr, apply, doc, setText } = harness(dropSnapshot());
    const moved = doc.getText().replace("Scenario: A", "Scenario: B\n  Given y\n\nScenario: A");
    setText(moved);
    await doc.save();
    doc.save.mockClear();
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    await drop(mgr, scenarioDropId(A), "5");

    expect(error).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    expect(doc.getText()).toBe(moved);
    expect(doc.save).not.toHaveBeenCalled();
  });
});

describe("Coverage Board story links", () => {
  afterEach(() => win.__resetWebviewPanels());

  it("routes both story actions from each named Mapping row to the scenario's source location", async () => {
    const filePath = "/ws/checkout.feature";
    const source = [
      "Feature: Checkout",
      "",
      "Scenario: Pay by card",
      "  Given a cart",
      "",
      "@TEST_SHOP-1",
      "Scenario: Pay by invoice",
      "  Given a cart",
    ].join("\n");
    const untraced: ScenarioRef = { filePath, line: 3, name: "Pay by card", kind: "scenario" };
    const mapped: ScenarioRef = { filePath, line: 7, name: "Pay by invoice", kind: "scenario" };
    const linkFromBoard = vi.fn().mockResolvedValue(undefined);
    const context = makeContext({ stories: { open: vi.fn(), linkFromBoard } });
    const snapshot = (content: string): TraceabilitySnapshot => buildTraceabilitySnapshot(
      [{ filePath, scenarios: context.featureParser.parseFeatureContent(content)!.scenarios }],
      {},
      context.traceabilityAdapter.keyGrammar
    );
    let current = snapshot(source);
    const changes = new vscode.EventEmitter<void>();
    const scope = fakeScope("SHOP");
    const manager = makeCommandManager(context, {
      traceabilitySubsystem: {
        traceabilityPanelActive: true,
        connected: false,
        getActiveAdapter: () => context.traceabilityAdapter,
        getSnapshot: () => current,
        tagDerivedProjectKeys: () => ["SHOP", "FIN"],
        projectScope: () => scope,
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
        onDidChangeSnapshot: changes.event,
      } as unknown as TraceabilitySubsystem,
    });
    traceabilityCommands(manager).openBoard();
    const panel = win.__webviewPanels.at(-1)!;
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    try {
      const document = browser.dom.window.document;
      function button(row: string, label: string, name: string): HTMLButtonElement {
        const action = document.querySelector<HTMLButtonElement>(`${row} button[aria-label="${label} for ${name}"]`)!;
        expect(action.textContent).toBe(label);
        expect(action.disabled).toBe(false);
        return action;
      }

      const mappedStory = button("#mapped-cards .link-row", "Link to story", mapped.name);
      const untracedStory = button("#scenario-cards .card", "Link to story", untraced.name);
      untracedStory.click();
      button("#scenario-cards .card", "Link to acceptance criterion", untraced.name).click();
      mappedStory.click();
      button("#mapped-cards .link-row", "Link to acceptance criterion", mapped.name).click();
      await browser.flushInbound();
      expect(linkFromBoard.mock.calls).toEqual([
        [untraced, "story"], [untraced, "criterion"], [mapped, "story"], [mapped, "criterion"],
      ]);

      const mappedRequest = { type: "linkStory", scenario: scenarioDropId(mapped), key: "SHOP-1", mode: "story" };
      await receiveBoard(panel, "board", { ...mappedRequest, key: "SHOP-2" });
      await receiveBoard(panel, "board", { ...mappedRequest, scenario: scenarioDropId(untraced) });
      expect(linkFromBoard).toHaveBeenCalledTimes(4);

      current = snapshot(`\n${source}`);
      mappedStory.click();
      untracedStory.click();
      await browser.flushInbound();
      expect(linkFromBoard).toHaveBeenCalledTimes(4);

      current = snapshot(source);
      const project = document.querySelector<HTMLSelectElement>("#scope-select")!;
      project.value = "FIN";
      project.dispatchEvent(new browser.dom.window.Event("change", { bubbles: true }));
      await browser.pumpHost();
      expect(document.querySelector("#mapped-cards .link-row")).toBeNull();
      await receiveBoard(panel, "board", mappedRequest);
      expect(linkFromBoard).toHaveBeenCalledTimes(4);
    } finally {
      browser.dom.window.close();
      manager.dispose();
      changes.dispose();
    }
  });
});

describe("traceability tag edits from a parsed feature", () => {
  afterEach(() => { win.__resetWebviewPanels(); vi.restoreAllMocks(); });

  // Parses the source the way the workspace does, then edits it through the board or the picker.
  async function parsedHarness(
    source: string,
    remoteSearch?: TraceabilityAdapter["remoteSearch"],
    { filePath, keyGrammar, catalogue = [{ key: "5", summary: "Five" }, { key: "7", summary: "Seven" }, { key: "9", summary: "Nine" }] }:
      { filePath?: string; keyGrammar?: TraceabilityAdapter["keyGrammar"]; catalogue?: Array<{ key: string; summary: string }> } = {},
  ) {
    const base = new InMemoryTraceabilityAdapter();
    const keys = catalogue.map(({ key }) => key);
    base.seedCatalogue(catalogue, []);
    await base.metadata.sync({ testKeys: keys });
    const createTest = vi.fn();
    const adapter: TraceabilityAdapter = {
      id: base.id, label: base.label, keyGrammar: keyGrammar ?? base.keyGrammar, metadata: base.metadata,
      browseUrl: () => undefined, testAuthoring: { createTest }, ...(remoteSearch ? { remoteSearch } : {}),
    };
    const editor = stubEditableDocument(source, filePath);
    const ctx = makeContext({ traceabilityAdapter: adapter, config: configWith({ "xray.defaultProjectKey": "CALC" }) });
    const changed = new vscode.EventEmitter<void>();
    const parse = () => buildTraceabilitySnapshot(
      [{ filePath: editor.doc.uri.fsPath, scenarios: ctx.featureParser.parseFeatureContent(editor.doc.getText())!.scenarios }],
      {}, adapter.keyGrammar, base.metadata.snapshot()
    );
    let snapshot = parse();
    const rebuild = (): TraceabilitySnapshot => { snapshot = parse(); return snapshot; };
    const manager = makeCommandManager(ctx, {
      traceabilitySubsystem: {
        traceabilityPanelActive: true, connected: true, getActiveAdapter: () => adapter, getSnapshot: () => snapshot,
        knownTestKeys: () => keys, rebuildNow: async () => { rebuild(); }, tagDerivedProjectKeys: () => [], projectScope: () => NO_PROJECT_SCOPE,
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE, onDidChangeSnapshot: changed.event,
      } as unknown as TraceabilitySubsystem,
    });
    // Sends each message to one Link session, waiting for every unlink to settle.
    const pick = async (node: unknown, ...messages: Array<{ type: string; id?: string; key?: string }>): Promise<void> => {
      const pending = traceabilityCommands(manager).linkScenario(node);
      const panel = win.__webviewPanels.at(-1)!;
      if (panel.webview.__posted.length === 0) {await receiveBoard(panel, "shell", { type: "ready" });}
      const settled = (): number => vi.mocked(vscode.window.showErrorMessage).mock.calls.length
        + boardPosts(panel).filter((post) => post.type === "linked").length;
      for (const message of messages) {
        if (message.id !== undefined) {await receiveBoard(panel, "link", { type: "search", value: message.id });}
        const before = settled();
        await receiveBoard(panel, "link", message);
        if (message.type === "unlink") {await vi.waitFor(() => expect(settled()).toBeGreaterThan(before));}
      }
      if (messages.at(-1)?.type === "unlink") {await receiveBoard(panel, "link", { type: "cancel" });}
      await pending;
    };
    return {
      ...editor, manager, createTest, pick, rebuild, board: traceabilityBoardDeps(manager),
      snapshot: () => snapshot,
      dispose: () => { manager.dispose(); changed.dispose(); base.dispose(); },
    };
  }

  it.each(["ordinary", "formatted"])("keeps a repeated Jira key actionable across two %s saves", async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-link-picker-"));
    const filePath = path.join(root, "payment.feature");
    const body = "Scenario: Payment\n  Given x\n";
    const source = `Feature: F\n\n@smoke @TEST_QA-2 @keep @TEST_QA-2\n${body}`;
    fs.writeFileSync(filePath, source);
    const h = await parsedHarness(fs.readFileSync(filePath, "utf8"), undefined, {
      filePath, keyGrammar: stubAdapter(() => undefined).keyGrammar,
      catalogue: [{ key: "QA-2", summary: "Verify payment" }],
    });
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const notes = mode === "formatted" ? "# formatted\n" : "";
    h.doc.save.mockImplementation(async () => {
      const current = h.doc.getText();
      const formatted = current.replace("\n\n@", `\n\n${notes}@`);
      if (formatted !== current) {h.setText(formatted);}
      fs.writeFileSync(filePath, h.doc.getText());
      h.doc.isDirty = false;
      return true;
    });
    const link = h.snapshot().links.find((entry) => entry.testKey === "QA-2")!;
    const pending = traceabilityCommands(h.manager).linkScenario({ kind: "link", link });
    const panel = win.__webviewPanels.at(-1)!;
    const client = await connectBrowserClient(panel as unknown as StubPanel);
    const document = client.dom.window.document;
    const unlinkButton = () => [...document.querySelectorAll<HTMLButtonElement>("#link-linked li button")]
      .find((button) => button.textContent === "Unlink" && button.closest("li")?.textContent?.includes("QA-2"));
    const linkedPosts = () => boardPosts(panel).filter(({ type }) => type === "linked").length;
    const unlink = async (remainsLinked: boolean): Promise<void> => {
      await client.pumpHost();
      const before = linkedPosts();
      const button = unlinkButton();
      expect(button?.disabled).toBe(false);
      button?.click();
      await vi.waitFor(async () => {
        await client.pumpHost();
        expect(linkedPosts()).toBeGreaterThan(before);
        await client.pumpHost();
        expect(unlinkButton() !== undefined).toBe(remainsLinked);
      });
    };
    try {
      await unlink(true);
      expect(errors).not.toHaveBeenCalled();
      expect(fs.readFileSync(filePath, "utf8")).toBe(`Feature: F\n\n${notes}@smoke @keep @TEST_QA-2\n${body}`);
      expect(h.rebuild().links.map(({ testKey, scenario }) => [testKey, scenario.name, scenario.line])).toEqual([
        ["QA-2", "Payment", mode === "formatted" ? 5 : 4],
      ]);

      await unlink(false);
      expect(errors).not.toHaveBeenCalled();
      expect(document.getElementById("link-linked-section")?.hidden).toBe(true);
      expect(fs.readFileSync(filePath, "utf8")).toBe(`Feature: F\n\n${notes}@smoke @keep\n${body}`);
      expect(h.rebuild().links).toEqual([]);
    } finally {
      await receiveBoard(panel, "link", { type: "cancel" });
      await pending;
      client.dom.window.close();
      h.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["Feature", "Rule"])("refuses completion when saving also adds the remaining Jira key to its %s", async (scope) => {
    const source = "Feature: F\n  Rule: Cards\n    @TEST_QA-2 @TEST_QA-2\n    Scenario: A\n      Given x\n    Scenario: B\n      Given y\n";
    const h = await parsedHarness(source, undefined, {
      keyGrammar: stubAdapter(() => undefined).keyGrammar,
      catalogue: [{ key: "QA-2", summary: "Verify payment" }],
    });
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const link = h.snapshot().links[0]!;
    expect(h.snapshot().links.map(({ scenario }) => scenario.name)).toEqual(["A"]);
    h.doc.save.mockImplementationOnce(async () => {
      const line = scope === "Feature" ? "Feature: F" : "  Rule: Cards";
      const indent = scope === "Feature" ? "" : "  ";
      h.setText(h.doc.getText().replace(line, `${indent}@TEST_QA-2\n${line}`));
      h.doc.isDirty = false;
      return true;
    });
    try {
      await h.pick({ kind: "link", link }, { type: "unlink", key: "QA-2" });
      expect(h.rebuild().links.map(({ scenario }) => scenario.name)).toEqual(["A", "B"]);
      expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Could not unlink the test tag: the scenario still has a test tag for QA-2"));
    } finally {h.dispose();}
  });

  it.each([
    { remaining: "QA-7", added: "QA-2" },
    { remaining: "QA-2", added: "QA-7" },
  ])("keeps the Examples link $remaining when saving adds the masked Feature key $added", async ({ remaining, added }) => {
    const source = `Feature: F\nScenario Outline: A\n  Given <x>\n  @TEST_QA-2 @TEST_${remaining}\n  Examples: paid\n    | x |\n    | y |\n`;
    const h = await parsedHarness(source, undefined, {
      keyGrammar: stubAdapter(() => undefined).keyGrammar,
      catalogue: [{ key: "QA-2", summary: "Verify payment" }, { key: "QA-7", summary: "Verify card" }],
    });
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const link = h.snapshot().links.find(({ testKey }) => testKey === "QA-2")!;
    h.doc.save.mockImplementationOnce(async () => {
      h.setText(`@TEST_${added}\n${h.doc.getText()}`);
      h.doc.isDirty = false;
      return true;
    });
    try {
      await h.pick({ kind: "link", link }, { type: "unlink", key: "QA-2" });
      expect(h.doc.getText()).toBe(`@TEST_${added}\n${source.replace("  @TEST_QA-2 ", "  ")}`);
      expect(h.rebuild().links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line])).toEqual([
        [remaining, "examplesBlock", 6],
      ]);
      expect(errors).not.toHaveBeenCalled();
      expect(boardPosts(win.__webviewPanels.at(-1)!).filter(({ type }) => type === "linked").at(-1))
        .toMatchObject({ rows: [{ key: remaining }] });
    } finally {h.dispose();}
  });

  it("removes the Examples linked row when its last direct copy goes and the outline still has the key", async () => {
    const h = await parsedHarness(
      "Feature: F\n@TEST_QA-2\nScenario Outline: A\n  Given <x>\n  @TEST_QA-2 @TEST_QA-2\n  Examples: paid\n    | x |\n    | y |\n",
      undefined, {
        keyGrammar: stubAdapter(() => undefined).keyGrammar,
        catalogue: [{ key: "QA-2", summary: "Verify payment" }],
      }
    );
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const link = h.snapshot().links[0]!;
    expect(link.scenario).toMatchObject({ kind: "examplesBlock", name: "A · paid", line: 6 });
    try {
      await h.pick({ kind: "link", link }, { type: "unlink", key: "QA-2" }, { type: "unlink", key: "QA-2" });
      expect(h.doc.getText()).toBe("Feature: F\n@TEST_QA-2\nScenario Outline: A\n  Given <x>\n  Examples: paid\n    | x |\n    | y |\n");
      expect(h.rebuild().links.map(({ testKey, scenario }) => [testKey, scenario.kind, scenario.line])).toEqual([
        ["QA-2", "outline", 3],
      ]);
      const linked = boardPosts(win.__webviewPanels.at(-1)!).filter(({ type }) => type === "linked");
      expect(linked.slice(-2)).toMatchObject([{ rows: [{ key: "QA-2" }] }, { rows: [] }]);
      expect(errors).not.toHaveBeenCalled();
    } finally {h.dispose();}
  });

  it.each([
    ["the board", "a blank line"], ["the board", "the Feature"],
    ["the picker", "a comment"], ["the picker", "the Feature"],
  ] as const)("reports the true outcome when %s unlinks a tag above %s", async (surface, above) => {
    const body = "Scenario: A\n  Given x\n";
    const source = above === "the Feature" ? `@TC-5\nFeature: F\n\n${body}`
      : `Feature: F\n\n@TC-5\n${above === "a comment" ? "# note" : ""}\n${body}`;
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const link = h.snapshot().links[0]!;
    try {
      if (surface === "the board") {
        await h.board.applyUnlink!(scenarioDropId(link.scenario), "5");
      } else {
        await h.pick({ kind: "link", link }, { type: "unlink", key: "5" });
        expect(boardPosts(win.__webviewPanels.at(-1)!).filter((post) => post.type === "linked").at(-1))
          .toMatchObject({ rows: above === "the Feature" ? [{ key: "5" }] : [] });
      }
      if (above === "the Feature") {
        expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Could not unlink.*Feature:.*by hand/));
        expect(h.doc.getText()).toBe(source);
      } else {
        expect(errors).not.toHaveBeenCalled();
        expect(h.doc.getText()).toBe(source.replace("@TC-5\n", ""));
        expect(h.rebuild().links).toEqual([]);
      }
    } finally { h.dispose(); }
  });

  it.each([
    ["unsaved edits", "Save and reopen the feature before trying again."],
    ["a moved declaration", "Feature declaration changed"],
  ] as const)("gives the reason single create gives when the feature has %s", async (state, reason) => {
    const h = await parsedHarness("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n\nScenario: B\n  Given y\n");
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const link = h.snapshot().links[0]!;
    const item = h.snapshot().untraced[0]!;
    h.setText(state === "unsaved edits" ? `${h.doc.getText()}  And z\n` : `# note\n${h.doc.getText()}`);
    if (state === "a moved declaration") {await h.doc.save();}
    const before = h.doc.getText();
    h.doc.save.mockClear();
    try {
      await h.pick({ kind: "untraced", item }, { type: "confirm", id: " create" });
      await h.pick({ kind: "untraced", item }, { type: "confirm", id: "9" });
      await h.pick({ kind: "link", link }, { type: "unlink", key: "5" });
      await h.board.applyDrop!(scenarioDropId(item.scenario), "5");
      await h.board.applyUnlink!(scenarioDropId(link.scenario), "5");
      expect(errors.mock.calls.map(([message]) => message)).toEqual([
        `Could not create the In-Memory test: ${reason}`,
        `Could not link 9: ${reason}`,
        `Could not unlink the test tag: ${reason}`,
        `Could not link 5: ${reason}`,
        `Could not unlink 5: ${reason}`,
      ]);
      expect(h.createTest).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.save).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(before);
    } finally { h.dispose(); }
  });

  it.each([
    ["Scenario:", ""], ["Scenario Outline:", "\n  Examples:\n    | x |\n    | 1 |\n"],
  ])("links and unlinks an untitled %s", async (declaration, examples) => {
    const source = `Feature: F\n\n@TC-5\nScenario: Named\n  Given x\n\n${declaration}\n  Given <x>\n${examples}`;
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      const untitled = h.snapshot().untraced[0]!.scenario;
      await h.board.applyDrop!(scenarioDropId(untitled), "5");
      expect(errors.mock.calls).toEqual([]);
      expect(h.doc.getText()).toBe(source.replace(`\n${declaration}\n`, `\n@TC-5\n${declaration}\n`));

      const linked = h.rebuild().links.find((link) => link.scenario.name === untitled.name)!;
      await h.board.applyUnlink!(scenarioDropId(linked.scenario), "5");
      expect(errors.mock.calls).toEqual([]);
      expect(h.doc.getText()).toBe(source);
    } finally { h.dispose(); }
  });

  it.each(["Scenario:", "Example:", "Scenario Outline:", "Scenario Template:"])("refuses to create a test from an untitled %s before asking anything", async (declaration) => {
    const h = await parsedHarness(`Feature: F\n\n${declaration}\n  Given x\n`);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const asked = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
    try {
      await h.pick({ kind: "untraced", item: h.snapshot().untraced[0] }, { type: "confirm", id: " create" });
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        "Could not create the In-Memory test: Give the scenario a title before creating a test from it."
      );
      expect(asked).not.toHaveBeenCalled();
      expect(h.createTest).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  it("unlinks and re-maps a tag separated from its scenario by a description line", async () => {
    const source = "Feature: F\n\n@TC-5\nA description line\nScenario: A\n  Given x\n";
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      const link = h.snapshot().links[0]!;
      await h.pick({ kind: "link", link }, { type: "confirm", id: "9" });
      expect(h.doc.getText()).toBe(source.replace("@TC-5", "@TC-9"));
      await h.board.applyUnlink!(scenarioDropId(h.rebuild().links[0]!.scenario), "9");
      expect(h.doc.getText()).toBe(source.replace("@TC-5\n", ""));
      expect(errors).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  it.each([
    ["puts a namesake on its line", "Feature: F\n\n\n\n@TC-5\nScenario: A\n  Given x\nScenario: A\n  Given y\n", /\n{3,}/g, "\n\n"],
    ["swaps it with a namesake", "Feature: F\n\nScenario: A\n  Given y\n@TC-5\nScenario: A\n  Given x\n", /(Scenario: A\n {2}Given y\n)(Scenario: A\n {2}Given x\n)/g, "$2$1"],
  ] as const)("links the scenario it unlinked when saving %s", async (_change, source, from, to) => {
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    h.doc.save.mockImplementation(async () => {
      const formatted = h.doc.getText().replaceAll(from, to);
      if (formatted !== h.doc.getText()) {h.setText(formatted);}
      h.doc.isDirty = false;
      return true;
    });
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "unlink", key: "5" }, { type: "confirm", id: "9" });
      expect(errors).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe("Feature: F\n\n@TC-9\nScenario: A\n  Given x\nScenario: A\n  Given y\n");
      expect(h.rebuild().links.map((link) => link.scenario.line)).toEqual([4]);
    } finally { h.dispose(); }
  });

  const twoTests = (keys: string): string =>
    `saving the file left the scenario with these test tags, including any on its Feature or Rule: ${keys}. Keep the one you want and remove any others.`;
  const stillLinked = "the scenario still has a test tag for 5 after the file was saved. Check the tags above the scenario, its Feature and its Rule.";
  const linkAgain = "Link the scenario to 9 from the picker if its tag is missing.";
  const fileChanged = "the file changed while the tag was being updated. Check the scenario's tags.";

  it.each([
    ["a picked link", "tags the Feature", "Feature: F", "@TC-7\nFeature: F", `Could not link 9: ${twoTests("9, 7")}`],
    ["a dropped link", "tags the Feature", "Feature: F", "@TC-7\nFeature: F", `Could not link 9: ${twoTests("9, 7")}`],
    ["a create", "tags the Feature", "Feature: F", "@TC-7\nFeature: F", `9 was created, but ${twoTests("9, 7")} ${linkAgain}`],
    ["a create", "removes the tag", "@TC-9\nScenario: A", "Scenario: A", `9 was created, but ${fileChanged} ${linkAgain}`],
    ["a picked unlink", "tags the Feature", "Feature: F", "@TC-5\nFeature: F", `Could not unlink the test tag: ${stillLinked}`],
    ["a board unlink", "tags the Feature", "Feature: F", "@TC-5\nFeature: F", `Could not unlink 5: ${stillLinked}`],
  ] as const)("says what the file holds when saving %s %s", async (action, _change, from, to, message) => {
    const mergeKeys = vi.fn().mockResolvedValue(undefined);
    const h = await parsedHarness("Feature: F\n\nScenario: A\n  Given x\n\n@TC-5\nScenario: B\n  Given y\n\n@TC-9\nScenario: C\n  Given z\n",
      { search: async () => ({ tests: [], complete: true }), mergeKeys });
    const untraced = h.snapshot().untraced[0]!;
    const link = h.snapshot().links.find(({ testKey }) => testKey === "5")!;
    h.createTest.mockResolvedValue({ key: "9", warnings: [] });
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
    h.doc.save.mockImplementationOnce(async () => {
      expect(h.doc.getText()).toContain(from);
      h.setText(h.doc.getText().replace(from, to));
      h.doc.isDirty = false;
      return true;
    });
    try {
      if (action === "a picked link") {await h.pick({ kind: "untraced", item: untraced }, { type: "confirm", id: "9" });}
      if (action === "a dropped link") {await h.board.applyDrop!(scenarioDropId(untraced.scenario), "9");}
      if (action === "a create") {await h.pick({ kind: "untraced", item: untraced }, { type: "confirm", id: " create" });}
      if (action === "a picked unlink") {await h.pick({ kind: "link", link }, { type: "unlink", key: "5" });}
      if (action === "a board unlink") {await h.board.applyUnlink!(scenarioDropId(link.scenario), "5");}
      expect(errors).toHaveBeenCalledExactlyOnceWith(message);
      expect(h.doc.save).toHaveBeenCalledOnce();
      expect(h.createTest).toHaveBeenCalledTimes(action === "a create" ? 1 : 0);
      if (action === "a create") {await vi.waitFor(() => expect(mergeKeys).toHaveBeenCalledExactlyOnceWith(["9"]));}
    } finally { h.dispose(); }
  });

  const NAMESAKE_ABOVE = "Feature: F\nScenario: A\n  Given s2\n@TC-5\nScenario: A\n  Given s1\n";

  it("follows a scenario whose unlink was refused when a namesake takes its line", async () => {
    const h = await parsedHarness(NAMESAKE_ABOVE);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    h.doc.save.mockImplementationOnce(async () => {
      h.setText("Feature: F\n\n\n\nScenario: A\n  Given s2\n@TC-8\nScenario: A\n  Given s1\n");
      h.doc.isDirty = false;
      return true;
    });
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "unlink", key: "5" }, { type: "confirm", id: "9" });
      expect(h.doc.getText()).toBe("Feature: F\n\n\n\nScenario: A\n  Given s2\n@TC-9\nScenario: A\n  Given s1\n");
      expect(errors).toHaveBeenCalledExactlyOnceWith("Could not unlink the test tag: " +
        "saving the file left the scenario linked to 8 through a test tag on it, its Feature or its Rule.");
    } finally { h.dispose(); }
  });

  it.each([
    ["link", "a save", { type: "confirm", id: "9" }, "Could not link 9"],
    ["link", "an autosave during the edit", { type: "confirm", id: "9" }, "Could not link 9"],
    ["unlink", "a save", { type: "unlink", key: "5" }, "Could not unlink the test tag"],
    ["create", "a save", { type: "confirm", id: " create" }, "Could not create the In-Memory test"],
  ] as const)("refuses to %s from a picker that lost its scenario to %s", async (_next, when, message, refused) => {
    const h = await parsedHarness(NAMESAKE_ABOVE);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
    const rewritten = "Feature: F\n\n\n\nScenario: A\n  Given s2\nScenario: A\n  Given s1 again\n";
    const rewrite = async (): Promise<boolean> => {
      h.setText(rewritten);
      h.doc.isDirty = false;
      return true;
    };
    if (when === "a save") {h.doc.save.mockImplementationOnce(rewrite);} else {
      h.apply.mockImplementationOnce(async (edit) => {
        h.applyEdit(edit);
        return rewrite();
      });
    }
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "unlink", key: "5" }, message);
      expect(h.doc.getText()).toBe(rewritten);
      expect(h.apply).toHaveBeenCalledOnce();
      expect(ask).not.toHaveBeenCalled();
      expect(h.createTest).not.toHaveBeenCalled();
      expect(errors.mock.calls.map(([text]) => text)).toEqual([
        `Could not unlink the test tag: ${fileChanged}`,
        `${refused}: the scenario could not be found after the file changed. Reopen the picker from its current row.`,
      ]);
    } finally { h.dispose(); }
  });

  it("asks for the tag by hand when a create finds unsaved edits in the feature", async () => {
    const h = await parsedHarness("Feature: F\n\nScenario: A\n  Given x\n");
    h.createTest.mockImplementation(async () => {
      h.setText(`${h.doc.getText()}  And z\n`);
      return { key: "9", warnings: [] };
    });
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
    try {
      await h.pick({ kind: "untraced", item: h.snapshot().untraced[0] }, { type: "confirm", id: " create" });
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        "9 was created, but the feature file edit was not applied. Add @TC-9 to the scenario by hand, or link it to 9 from the picker.");
      expect(h.apply).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  const TWICE_TAGGED = "@REQ_1\nFeature: F\n\n@smoke @TC-5\n@TC-7\nScenario: A\n  Given x\n";

  const overrideQuestion = (key: string) => key === "9"
    ? { question: "Replace all test tags on this scenario with 9?", action: "Replace all" }
    : { question: `Scenario already linked to ${key}. Remove its other test tags?`, action: "Remove others" };
  const overrideDetail = (key: string, tags = "5, 7"): string =>
    `The scenario has ${tags.split(", ").length} test tags of its own: ${tags}. After this it has one of its own: ${key}. Specwright publishes a scenario only when it is linked to one test.`;

  it.each(["5", "7", "9"])("asks before linking a twice-tagged scenario to %s alone, then makes it publishable there", async (key) => {
    const h = await parsedHarness(TWICE_TAGGED);
    const { question, action } = overrideQuestion(key);
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(action as never);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      const link = h.snapshot().links[0]!;
      expect(classifyPreflight([link.scenario], h.snapshot())).toMatchObject([{ state: "duplicate-mapping" }]);
      expect(artifactKeyResolver(h.snapshot())(link.scenario)).toBeUndefined();

      await h.pick({ kind: "link", link }, { type: "confirm", id: key });

      expect(ask).toHaveBeenCalledExactlyOnceWith(question, { modal: true, detail: overrideDetail(key) }, action);
      expect(h.doc.getText()).toBe(TWICE_TAGGED.replace("@TC-5\n@TC-7", `@TC-${key}`));
      const after = h.rebuild();
      const scenario = after.links[0]!.scenario;
      expect(after.links.map((row) => row.testKey)).toEqual([key]);
      expect(classifyPreflight([scenario], after)).toEqual([{ scenario, testKey: key, state: "ready" }]);
      expect(artifactKeyResolver(after)(scenario)?.testKey).toBe(key);

      h.apply.mockClear();
      await h.pick({ kind: "link", link: after.links[0] }, { type: "confirm", id: key });
      expect(h.apply).not.toHaveBeenCalled();
      expect(ask).toHaveBeenCalledOnce();
      expect(errors).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  it.each(["5", "7", "9"])("changes nothing when the user declines to link a twice-tagged scenario to %s alone", async (key) => {
    const h = await parsedHarness(TWICE_TAGGED);
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      const link = h.snapshot().links[0]!;
      await h.pick({ kind: "link", link }, { type: "confirm", id: key });
      expect(ask).toHaveBeenCalledOnce();
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(TWICE_TAGGED);
      expect(classifyPreflight([link.scenario], h.rebuild())).toMatchObject([{ state: "duplicate-mapping" }]);
      expect(info).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  function savedText(editor: Awaited<ReturnType<typeof parsedHarness>>): () => string {
    let saved = "";
    editor.doc.save.mockImplementationOnce(async () => {
      saved = editor.doc.getText();
      editor.doc.isDirty = false;
      return true;
    });
    return () => saved;
  }

  function cucumberScenario(source: string) {
    let id = 0;
    const cucumber = new Parser(new AstBuilder(() => String(++id)), new GherkinClassicTokenMatcher());
    return cucumber.parse(source).feature?.children[0]?.scenario;
  }

  it.each([
    ["@TC-7,@smoke", "@smoke", "5, 7", ["@TC-9", "@smoke"]],
    ["@TC-7,@TC-5", "", "5, 7, 5", ["@TC-9"]],
    ["@TC-7,@smoke # keep @TC-7", "@smoke # keep @TC-7", "5, 7", ["@TC-9", "@smoke"]],
    ["  @smoke!,@TC-7,@slow", "  @smoke!,@slow", "5, 7", ["@TC-9", "@smoke!,", "@slow"]],
    ["  @smoke! ,\t@TC-7 ,  @slow", "  @smoke!,  @slow", "5, 7", ["@TC-9", "@smoke!,", "@slow"]],
    ["  @smoke!,\t@TC-7 \t# keep  ", "  @smoke! \t# keep  ", "5, 7", ["@TC-9", "@smoke!"]],
    ["  @TC-7,@TC-5 \t# keep  ", "  # keep  ", "5, 7, 5", ["@TC-9"]],
  ] as const)("saves a valid feature after replacing duplicate test tags on %s", async (extra, remaining, keys, tags) => {
    const feature = (first: string, other: string): string =>
      ["Feature: F", first, ...(other ? [other] : []), "Scenario: A", "  Given x", ""].join("\r\n");
    const h = await parsedHarness(feature("@TC-5", extra));
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Replace all" as never);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const saved = savedText(h);
    try {
      const link = h.snapshot().links[0]!;
      expect(classifyPreflight([link.scenario], h.snapshot())).toMatchObject([{ state: "duplicate-mapping" }]);
      await h.pick({ kind: "link", link }, { type: "confirm", id: "9" });

      expect(ask).toHaveBeenCalledExactlyOnceWith("Replace all test tags on this scenario with 9?", {
        modal: true,
        detail: overrideDetail("9", keys),
      }, "Replace all");
      expect(errors).not.toHaveBeenCalled();
      expect(h.doc.save).toHaveBeenCalledOnce();
      const scenario = cucumberScenario(saved());
      expect(scenario?.tags.map((tag) => tag.name)).toEqual(tags);
      expect(saved()).toBe(feature("@TC-9", remaining));
      expect(h.rebuild().links.map((row) => [row.testKey, row.scenario.name, row.scenario.line]))
        .toEqual([["9", "A", scenario?.location.line]]);
    } finally { h.dispose(); }
  });

  it("leaves the comma-joined tags and their comments untouched when replacement is declined", async () => {
    const source = "Feature: F\n@TC-5\n@TC-7,@smoke # note\nScenario: A\n  Given x\n";
    const h = await parsedHarness(source);
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "confirm", id: "9" });
      expect(ask).toHaveBeenCalledOnce();
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.save).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(source);
      expect(errors).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  it("keeps the comma between the replacement and a surviving tag", async () => {
    const source = "Feature: F\r\n  @TC-5,@smoke!,@TC-7 # keep\r\n  Scenario: A\r\n    Given x\r\n";
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Replace all" as never);
    const saved = savedText(h);
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "confirm", id: "9" });
      expect(errors).not.toHaveBeenCalled();
      expect(h.doc.save).toHaveBeenCalledOnce();
      expect(saved()).toBe(source.replace("@TC-5,@smoke!,@TC-7", "@TC-9,@smoke!"));
      expect(cucumberScenario(saved())?.tags.map((tag) => tag.name)).toEqual(["@TC-9,", "@smoke!"]);
      expect(h.rebuild().links.map((row) => row.testKey)).toEqual(["9"]);
    } finally { h.dispose(); }
  });

  it("unlinks just the selected comma-joined tag through the picker", async () => {
    const source = "Feature: F\r\n@TC-5,@smoke!,@TC-7 # keep @TC-5\r\nScenario: A\r\n  Given x\r\n";
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const saved = savedText(h);
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "unlink", key: "5" });
      expect(errors).not.toHaveBeenCalled();
      expect(h.doc.save).toHaveBeenCalledOnce();
      expect(saved()).toBe(source.replace("@TC-5,", ""));
      expect(cucumberScenario(saved())?.tags.map((tag) => tag.name)).toEqual(["@smoke!,", "@TC-7"]);
      expect(h.rebuild().links.map((row) => row.testKey)).toEqual(["7"]);
    } finally { h.dispose(); }
  });

  it.each([
    ["@TC-7:", { type: "confirm", id: "9" }, "Could not link 9"],
    ["@TC-7:", { type: "unlink", key: "7" }, "Could not unlink the test tag"],
    ["@smoke,,@TC-7", { type: "confirm", id: "9" }, "Could not link 9"],
  ] as const)("keeps the file untouched if removal would strand punctuation on %s", async (tags, message, error) => {
    const source = `Feature: F\r\n@TC-5\r\n${tags} # keep\r\nScenario: A\r\n  Given x\r\n`;
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Replace all" as never);
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, message);
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        `${error}: the tag on line 3 cannot be edited safely. Separate tags with spaces and move any stray punctuation into a # comment, then try again.`
      );
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.save).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(source);
    } finally { h.dispose(); }
  });

  it.each([
    ["@TC-5,\r\n@TC-7", "@TC-5,"],
    ["@TC-5: @TC-7", "@TC-5:"],
  ] as const)("refuses to replace a first test tag with ambiguous punctuation in %j", async (tags, first) => {
    const source = `Feature: F\r\n${tags} # keep\r\nScenario: A\r\n  Given x\r\n`;
    const h = await parsedHarness(source);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Replace all" as never);
    try {
      const link = h.snapshot().links[0]!;
      expect(classifyPreflight([link.scenario], h.snapshot())).toMatchObject([{ state: "duplicate-mapping" }]);
      expect(cucumberScenario(source)?.tags.map((tag) => tag.name)).toEqual([first, "@TC-7"]);
      await h.pick({ kind: "link", link }, { type: "confirm", id: "9" });

      expect(ask).toHaveBeenCalledOnce();
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.save).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(source);
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        "Could not link 9: the tag on line 2 cannot be edited safely. Separate tags with spaces and move any stray punctuation into a # comment, then try again."
      );
    } finally { h.dispose(); }
  });

  it.each(["7", "9"])("asks before linking a scenario that carries the same test tag twice to %s", async (key) => {
    const source = "Feature: F\n\n@TC-7 @TC-7\nScenario: A\n  Given x\n";
    const h = await parsedHarness(source);
    const { question, action } = overrideQuestion(key);
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValueOnce(undefined).mockResolvedValueOnce(action as never);
    vi.spyOn(vscode.window, "showErrorMessage");
    try {
      const link = h.snapshot().links[0]!;
      await h.pick({ kind: "link", link }, { type: "confirm", id: key });
      expect(ask).toHaveBeenCalledExactlyOnceWith(question, { modal: true, detail: overrideDetail(key, "7, 7") }, action);
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(source);

      await h.pick({ kind: "link", link }, { type: "confirm", id: key });
      expect(ask).toHaveBeenCalledTimes(2);
      expect(h.doc.getText()).toBe(source.replace("@TC-7 @TC-7", `@TC-${key}`));
    } finally { h.dispose(); }
  });

  it("writes nothing when the feature changes while the override question is open", async () => {
    const h = await parsedHarness(TWICE_TAGGED);
    const edited = TWICE_TAGGED.replace("@TC-7", "@TC-7 @TC-8");
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation((async () => {
      h.setText(edited);
      await h.doc.save();
      return "Replace all";
    }) as never);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "confirm", id: "9" });
      expect(errors).toHaveBeenCalledExactlyOnceWith("Could not link 9: the feature file edit was not applied");
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.doc.getText()).toBe(edited);
    } finally { h.dispose(); }
  });

  it("writes nothing when the feature closes and gains a tag while the override question is open", async () => {
    const source = "Feature: F\n\n@TC-5 @slow @TC-7\nScenario: A\n  Given x\n";
    const h = await parsedHarness(source);
    const reopened = editableDocument(source.replace("@TC-7", "@TC-7 @TC-55"));
    const gained = reopened.doc.getText();
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation((async () => {
      h.doc.isClosed = true;
      vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(reopened.doc as unknown as vscode.TextDocument);
      h.apply.mockImplementation(async (edit) => reopened.applyEdit(edit));
      return "Replace all";
    }) as never);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "confirm", id: "9" });
      expect(reopened.doc.getText()).toBe(gained);
      expect(h.apply).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledExactlyOnceWith("Could not link 9: the feature file edit was not applied");
    } finally { h.dispose(); }
  });

  it("re-links a scenario with one test tag without asking, whatever its Feature carries", async () => {
    const source = "@TC-7\nFeature: F\n\n@smoke @TC-5\nScenario: A\n  Given x\n";
    const h = await parsedHarness(source);
    const ask = vi.spyOn(vscode.window, "showWarningMessage");
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    try {
      await h.pick({ kind: "link", link: h.snapshot().links[0] }, { type: "confirm", id: "9" });
      expect(h.doc.getText()).toBe(source.replace("@TC-5", "@TC-9"));
      expect(ask).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  it.each(["a board drop", "a create from the picker"])("keeps the second test tag on %s, which never asked about it", async (caller) => {
    // The snapshot predates the tags, the only way a drop reaches a tagged scenario.
    const feature = (tags: string): string => `Feature: F\n\n${tags}\nScenario: A\n  Given x\n\n@TC-9\nScenario: B\n  Given y\n`;
    const h = await parsedHarness(feature("@smoke"));
    const item = h.snapshot().untraced[0]!;
    h.setText(feature("@smoke @TC-5 @TC-7"));
    await h.doc.save();
    h.createTest.mockResolvedValue({ key: "9", warnings: [] });
    vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create test" as never);
    try {
      if (caller === "a board drop") {await h.board.applyDrop!(scenarioDropId(item.scenario), "9");}
      else {await h.pick({ kind: "untraced", item }, { type: "confirm", id: " create" });}
      expect(h.doc.getText()).toBe(feature("@smoke @TC-9 @TC-7"));
    } finally { h.dispose(); }
  });

  it("repairs a twice-tagged scenario from preflight and runs it as ready for the picked test", async () => {
    const h = await parsedHarness(TWICE_TAGGED);
    const publish = (traceabilityCommands(h.manager) as unknown as { getPublishCommands: () => object }).getPublishCommands();
    const run = vi.spyOn(publish as { runResolvedBatch: (...args: unknown[]) => Promise<undefined> }, "runResolvedBatch")
      .mockResolvedValue(undefined);
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Remove others" as never);
    const prompts: string[][] = [];
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((async (rows: Array<vscode.QuickPickItem & { choice?: { kind: string } }>) => {
      prompts.push(rows.map((row) => row.label));
      return prompts.length === 1 ? rows.find((row) => row.choice?.kind === "repair") : undefined;
    }) as never);
    try {
      const link = h.snapshot().links[0]!;
      const pending = (publish as { runAndPublish: (node: unknown) => Promise<void> }).runAndPublish({ kind: "link", link });
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      await receiveBoard(panel, "shell", { type: "ready" });
      await receiveBoard(panel, "link", { type: "search", value: "7" });
      await receiveBoard(panel, "link", { type: "confirm", id: "7" });
      await pending;

      expect(h.doc.getText()).toBe(TWICE_TAGGED.replace("@TC-5\n@TC-7", "@TC-7"));
      expect(ask).toHaveBeenCalledExactlyOnceWith(overrideQuestion("7").question, { modal: true, detail: overrideDetail("7") }, "Remove others");
      expect(prompts).toHaveLength(1);
      expect(run).toHaveBeenCalledOnce();
      const [, invocations, decisions, reviewed] = run.mock.calls[0]! as [unknown, unknown, unknown, TraceabilitySnapshot];
      const scenario = reviewed.links[0]!.scenario;
      expect(scenario.line).toBe(link.scenario.line - 1);
      expect(invocations).toEqual([{ kind: "scenario", ref: scenario }]);
      expect(decisions).toEqual([]);
      expect(classifyPreflight([scenario], reviewed)).toEqual([{ scenario, testKey: "7", state: "ready" }]);
      expect(artifactKeyResolver(reviewed)(scenario)?.testKey).toBe("7");
    } finally { h.dispose(); }
  });

  it.each(["Scenario: Other", "Scenario:", "Scenario Outline: A"])("refuses to tag a titled scenario whose line now reads %s", async (line) => {
    const h = await parsedHarness("Feature: F\n\nScenario: A\n  Given x\n\n@TC-5\nScenario: B\n  Given y\n");
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const titled = h.snapshot().untraced.find((item) => item.scenario.name === "A")!.scenario;
    h.setText(h.doc.getText().replace("Scenario: A", line));
    await h.doc.save();
    const before = h.doc.getText();
    try {
      await h.board.applyDrop!(scenarioDropId(titled), "5");
      expect(errors).toHaveBeenCalledExactlyOnceWith("Could not link 5: Feature declaration changed");
      expect(h.doc.getText()).toBe(before);
      expect(h.apply).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });
});

describe("traceability board unlink handler", () => {
  afterEach(() => vi.restoreAllMocks());

  const SOURCE = "Feature: F\n\n@TC-1 @TC-2\nScenario: A\n  Given x\n";
  const A: ScenarioRef = { filePath: "/ws/a.feature", line: 4, name: "A", kind: "scenario" };

  function unlinkSnapshot(): TraceabilitySnapshot {
    return {
      links: [
        { testKey: "1", scenario: A, reqKeys: [] },
        { testKey: "2", scenario: A, reqKeys: [] },
      ],
      untraced: [],
      orphans: [],
      stale: false,
      completeProjects: ["CALC"],
      errors: [],
    };
  }

  function harness(snapshot: TraceabilitySnapshot) {
    const adapter = new InMemoryTraceabilityAdapter();
    const editor = stubEditableDocument(SOURCE);
    const mgr = makeCommandManager(makeContext({ traceabilityAdapter: adapter }), {
      traceabilitySubsystem: {
        getActiveAdapter: () => adapter,
        getSnapshot: () => snapshot,
        projectScope: () => NO_PROJECT_SCOPE,
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      } as unknown as TraceabilitySubsystem,
    });
    return { mgr, ...editor };
  }

  const unlink = (mgr: CommandManager, dropId: string, key: string): Promise<void> =>
    traceabilityBoardDeps(mgr).applyUnlink!(dropId, key);

  it("routes a valid pair through applyTagRemove with the exact ref and key", async () => {
    const { mgr } = harness(unlinkSnapshot());
    const remove = vi.spyOn(
      linkCommands(mgr) as unknown as { applyTagRemove: (...a: unknown[]) => Promise<unknown> },
      "applyTagRemove"
    );
    await unlink(mgr, scenarioDropId(A), "1");
    expect(remove).toHaveBeenCalledOnce();
    expect(remove.mock.calls[0]![0]).toMatchObject({ filePath: "/ws/a.feature", line: 4 });
    expect(remove.mock.calls[0]![1]).toBe("1");
  });

  it("removes only the named key from a two-link scenario, leaving the other tag", async () => {
    const { mgr, apply, doc } = harness(unlinkSnapshot());
    await unlink(mgr, scenarioDropId(A), "1");
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.getText()).toBe(SOURCE.replace("@TC-1 @TC-2", "@TC-2"));
    expect(doc.save).toHaveBeenCalledOnce();
  });

  it("rejects a stale pair with a toast and no edit when no live link matches", async () => {
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { mgr, apply } = harness(unlinkSnapshot());
    await unlink(mgr, scenarioDropId({ ...A, line: 999 }), "1");
    expect(apply).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("traceability bulkCreateTests wiring", () => {
  afterEach(() => {
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
  });

  const A: ScenarioRef = { filePath: "/ws/a.feature", line: 3, name: "A", kind: "scenario" };

  function subsystemWithAuthoring(): TraceabilitySubsystem {
    return {
      traceabilityPanelActive: true,
      getSnapshot: () => ({ links: [], untraced: [{ scenario: A, reqKeys: [] }], orphans: [], stale: false, completeProjects: ["CALC"], errors: [] }),
      getActiveAdapter: () => ({
        label: "Xray",
        keyGrammar: { testPrefix: "TEST_", projectOf: (key: string) => key.split("-")[0] },
        testAuthoring: { createTest: () => Promise.resolve({ key: "CALC-1", warnings: [] }) },
      }),
      tagDerivedProjectKeys: () => [],
      projectScope: () => NO_PROJECT_SCOPE,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      onDidChangeSnapshot: new vscode.EventEmitter<void>().event,
    } as unknown as TraceabilitySubsystem;
  }

  // The command reads its selection off the open board, so drive one check through the panel.
  async function selectOnBoard(mgr: CommandManager): Promise<void> {
    BoardPanel.open(traceabilityBoardDeps(mgr));
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });
    await receiveBoard(panel, "board", { type: "select", target: "scenario", id: scenarioDropId(A), on: true });
  }

  it("reads an unconfigured site as not connected instead of letting the credential lookup reject", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = makeCommandManager(makeContext(), {
      traceabilitySubsystem: subsystemWithAuthoring(),
      // The real store throws on a site that normalizes empty, which is exactly the default config here.
      credentialStore: new XrayCredentialStore(
        {
          get: () => Promise.resolve(undefined),
          store: () => Promise.resolve(),
          delete: () => Promise.resolve(),
        } as unknown as vscode.SecretStorage,
        trustedWorkspace()
      ),
    });
    await selectOnBoard(mgr);

    const run = (
      traceabilityCommands(mgr) as unknown as {
        getAuthoringCommands: () => { bulkCreateTests: () => Promise<void> };
      }
    ).getAuthoringCommands();

    await expect(run.bulkCreateTests()).resolves.toBeUndefined();
    expect(String(info.mock.calls.at(-1)?.[0])).toContain("Connect to your test tracker");
  });
});

// The board is rebuilt from settings, so a settings edit only reaches an open one through a rebuild.

describe("board authoring entry-point prerequisites", () => {
  afterEach(() => { win.__resetWebviewPanels(); vi.restoreAllMocks(); });

  it.each(["createTestSet", "addToTestSet", "createTestPlan", "addToTestPlan"] as const)(
    "explains the missing selection when the board requests %s", async action => {
      const info = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined);
      const manager = makeCommandManager(makeContext());
      const deps = traceabilityBoardDeps(manager);
      deps[action]!();
      await vi.waitFor(() => expect(info).toHaveBeenCalledWith("Select tests on the Coverage Board's Mapping tab first."));
      await vi.waitFor(() => expect(deps.mutationActive?.()).toBe(false));
    }
  );

  it.each(["addToTestSet", "addToTestPlan"] as const)("explains the missing selection through command %s", async method => {
    const info = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined);
    const manager = makeCommandManager(makeContext());
    await traceabilityCommands(manager)[method]();
    expect(info).toHaveBeenCalledWith("Select tests on the Coverage Board's Mapping tab first.");
  });

  it("asks users to connect before creating an execution from the board", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined);
    const deps = traceabilityBoardDeps(makeCommandManager(makeContext()));
    deps.createTestExecution!();
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("Connect to your test tracker before creating a Test Execution."));
    await vi.waitFor(() => expect(deps.mutationActive?.()).toBe(false));
  });

  it("asks users to connect before pushing a linked row through the board", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined);
    const deps = traceabilityBoardDeps(makeCommandManager(makeContext()));
    deps.pushText!("scenario-id", "CALC-1");
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("Connect to your test tracker before pushing scenario text."));
    await vi.waitFor(() => expect(deps.mutationActive?.()).toBe(false));
  });
});


describe("standalone execution creation through the board", () => {
  afterEach(() => { win.__resetWebviewPanels(); vi.restoreAllMocks(); });

  it.each([false, true])("records a created execution under its confirmed site (switch during ledger lookup: %s)", async (switchSite) => {
    const site = "acme.atlassian.net";
    const otherSite = "other.atlassian.net";
    const values = { "xray.siteUrl": site, "xray.defaultProject": "CALC" };
    const context = makeContext({ config: configWith(values) });
    const { store } = mapCredentialStore();
    await store.setCredentials(site, "account", "secret");
    await store.setCredentials(otherSite, "other-account", "other-secret");
    const memory = memento();
    const ledger = new PublishLedger(memory, context.logger);
    const create = vi.fn().mockResolvedValue({ key: "CALC-99", warnings: [] });
    const getCredentials = store.getCredentials.bind(store);
    vi.spyOn(store, "getCredentials").mockImplementation(async (host) => {
      const credentials = await getCredentials(host);
      if (switchSite && create.mock.calls.length) {values["xray.siteUrl"] = otherSite;}
      return credentials;
    });
    const adapter = { ...stubAdapter(() => undefined), testAuthoring: { createTest: vi.fn(), createTestExecution: create } };
    const manager = makeCommandManager(context, {
      credentialStore: store,
      publishLedger: ledger,
      traceabilitySubsystem: {
        getActiveAdapter: () => adapter, getSnapshot: () => undefined,
        projectScope: () => ({ get: () => "CALC", set: () => Promise.resolve() }),
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE, tagDerivedProjectKeys: () => [], knownTestKeys: () => [],
        rebuildNow: () => Promise.resolve(),
      } as unknown as TraceabilitySubsystem,
    });
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("Nightly checkout");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create Test Execution" as never);
    const deps = traceabilityBoardDeps(manager);
    deps.createTestExecution!();
    await vi.waitFor(() => expect(deps.mutationActive?.()).toBe(false));
    const reloaded = new PublishLedger(memory, context.logger);
    expect(create).toHaveBeenCalledWith({ project: "CALC", summary: "Nightly checkout" }, expect.any(AbortSignal));
    expect(reloaded.entriesForSite(site)).toMatchObject([{
      artifactId: "standalone:CALC-99", executionRef: "CALC-99", account: "account",
      summary: "Nightly checkout", mode: "created-empty", pendingAttachments: [],
    }]);
    expect(reloaded.entriesForSite(otherSite)).toEqual([]);
    expect(deps.buildExecutions!().some((row) => row.key === "CALC-99")).toBe(!switchSite);
  });

  it.each(["confirmed", "oversized warning", "HTTP conflict", "malformed errors", "refused", "foreign-project receipt", "foreign-project key without id"])(
    "reports the live Xray execution create outcome on the board (%s)", async (mode) => {
      const site = "acme.atlassian.net";
      const context = makeContext({ config: configWith({ "xray.siteUrl": site }) });
      const { store } = mapCredentialStore();
      await store.setCredentials(site, "account", "secret");
      const memory = memento();
      const ledger = new PublishLedger(memory, context.logger);
      const registry = new TraceabilityAdapterRegistry();
      registry.register(createXrayAdapterFactory(
        store, () => Promise.resolve(connected(site)), memento(),
        { createStepResolver: () => () => undefined, workspaceRootFor: () => undefined }, context.workspaceTrust
      ));
      const adapter = (await registry.activate("xray", { config: context.config, logger: context.logger }))!;
      const writes: string[] = [];
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        if (url.endsWith("/authenticate")) {return Promise.resolve(Response.json("test.jwt.token"));}
        const { query } = JSON.parse(String(init.body)) as { query: string };
        if (!query.startsWith("mutation")) {
          return Promise.resolve(Response.json({ data: { getTests: { total: 0, results: [] } } }));
        }
        writes.push(query);
        const receipt = {
          testExecution: {
            ...(mode === "foreign-project key without id" ? {} : { issueId: "9900" }),
            jira: { key: mode.startsWith("foreign-project") ? "OTHER-519" : "CALC-99" },
          },
          warnings: mode === "oversized warning" ? ["w".repeat(INTEGRATION_ADAPTER_RESPONSE_LIMITS.stringLength + 1)] : [],
        };
        const errors = mode === "malformed errors" ? { message: "Partial result" } : [{ message: "Invalid field" }];
        return Promise.resolve(Response.json({
          data: { createTestExecution: mode === "refused" ? null : receipt },
          ...(mode === "malformed errors" || mode === "HTTP conflict" || mode === "refused" ? { errors } : {}),
        }, { status: mode === "HTTP conflict" ? 400 : 200 }));
      });
      const manager = makeCommandManager(context, {
        credentialStore: store,
        publishLedger: ledger,
        traceabilitySubsystem: {
          getActiveAdapter: () => adapter, getSnapshot: () => undefined,
          projectScope: () => ({ get: () => "CALC", set: () => Promise.resolve() }),
          mappingPageSize: () => NO_MAPPING_PAGE_SIZE, tagDerivedProjectKeys: () => [], knownTestKeys: () => [],
          rebuildNow: () => Promise.resolve(),
        } as unknown as TraceabilitySubsystem,
      });
      vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("Nightly checkout");
      const warn = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create Test Execution" as never);
      const info = vi.spyOn(vscode.window, "showInformationMessage");
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const logged = vi.spyOn(context.logger, "warn");
      const deps = traceabilityBoardDeps(manager);
      try {
        deps.createTestExecution!();
        await vi.waitFor(() => {
          expect(writes).toHaveLength(1);
          expect(deps.mutationActive?.()).toBe(false);
        });
        expect(writes[0]).toContain('createTestExecution(jira: { fields: { project: { key: "CALC" }, summary: "Nightly checkout" } })');
        const reloaded = new PublishLedger(memory, context.logger);
        await reloaded.ready();
        const entries = reloaded.entriesForSite(site);
        if (mode === "confirmed" || mode === "oversized warning") {
          expect(entries).toMatchObject([{ executionRef: "CALC-99", account: "account", summary: "Nightly checkout" }]);
          expect(deps.buildExecutions!()).toEqual(expect.arrayContaining([expect.objectContaining({ key: "CALC-99" })]));
          expect(info).toHaveBeenCalledWith(expect.stringContaining("Created Test Execution CALC-99"));
        } else {
          expect(entries).toEqual([]);
          expect(info).not.toHaveBeenCalled();
          if (mode === "refused") {
            expect(error).toHaveBeenCalledWith(expect.stringContaining("Invalid field"));
          } else {
            expect(error).not.toHaveBeenCalled();
            const [, operation] = logged.mock.calls.find(([message]) => message === "Remote operation outcome is unknown") ?? [];
            expect(operation).toMatchObject({ operationId: expect.any(String), operation: "xray.execution.create" });
            const correlation = operation as Record<string, unknown>;
            const message = String(warn.mock.calls.at(-1)?.[0]);
            expect(message).toContain("outcome is unknown");
            if (mode !== "foreign-project key without id") {expect(message).toContain("issue id 9900");}
            if (mode.startsWith("foreign-project")) {expect(message).toContain("OTHER-519");}
            expect(message).toContain(String(correlation["operationId"]));
          }
        }
      } finally {
        vi.unstubAllGlobals();
        await adapter.dispose?.();
        store.dispose();
      }
    });
});
