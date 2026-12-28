import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as vscode from "vscode";
import { CommandManager } from "../../commands/command-manager";
import { TraceabilityCommands } from "../../commands/traceability-commands";
import { TraceabilityPublishCommands } from "../../commands/traceability-publish-commands";
import type {
  ExecutionGateway,
} from "../../core/run-contracts";
import { Logger } from "../../utils/logger";
import { ExtensionConfig } from "../../core/extension-config";
import { TestExecutor } from "../../core/test-executor";
import { RunArtifact, TraceabilityAdapter } from "../../traceability/contracts";
import { IntegrationAdapterError } from "../../traceability/adapter-contract";
import { TraceabilityAdapterRegistry } from "../../traceability/adapter-registry";
import { XrayAdapter } from "../../xray/xray-adapter";
import { XrayImportError } from "../../xray/execution-importers";
import { BoardPanel, BoardPanelDeps } from "../../traceability/board-panel";
import type { TraceabilitySubsystem } from "../../traceability/traceability-subsystem";
import { NO_MAPPING_PAGE_SIZE } from "../../traceability/mapping-page-size";
import { NO_PROJECT_SCOPE, ProjectScopeStore, projectScopeStore } from "../../traceability/project-scope";
import {
  ArtifactCaptureTarget,
  ArtifactBuilder,
  captureFileVersions,
  RunArtifactStore,
} from "../../traceability/run-artifact-store";
import { type LedgerEntry, publicationIdentity, PublishLedger } from "../../traceability/publish-ledger";
import { AttachmentSpool } from "../../traceability/attachment-spool";
import type { TraceabilitySnapshot, TraceLink } from "../../traceability/traceability-model";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import type { PreflightChoice } from "../../traceability/preflight-flow";
import { PublishAttachmentsModel } from "../../traceability/publish-flow";
import { captureHandlers, makeCommandDependencies, makeCommandManager, makeContext, memento, writeTempFeature } from "./helpers/command-manager-harness";
import { RemoteOutcomeUnknownError, WorkspaceTrust } from "../../core/workspace-trust";
import { createXrayAdapterFactory } from "../../xray/xray-adapter-factory";
import { createXrayResultPublishing } from "../../xray/xray-result-publishing";
import { makeFeatureStepResolver } from "../../xray/feature-step-resolver";
import { connectBrowserClient, type StubPanel } from "./helpers/board-panel-driver";
import { connected, configWith, mapCredentialStore } from "./helpers/xray-setup-driver";
import { trustedWorkspace } from "./helpers/test-workspace-trust";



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


function publishCommands(manager: CommandManager): TraceabilityPublishCommands {
  return (
    traceabilityCommands(manager) as unknown as {
      getPublishCommands: () => TraceabilityPublishCommands;
    }
  ).getPublishCommands();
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

describe("traceability run-and-publish entry points", () => {
  afterEach(() => {
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
  });

  it("maps Explorer resources and preserves the entered tag expression unchanged", async () => {
    const manager = makeCommandManager(makeContext());
    const commands = traceabilityCommands(manager);
    const run = vi.spyOn(publishCommands(manager), "runAndPublishSelection")
      .mockResolvedValue(undefined);
    vi.spyOn(vscode.window, "showInputBox").mockImplementation(async (options) => {
      expect(await options?.validateInput?.("   ")).toBe("A tag expression is required.");
      expect(await options?.validateInput?.(" @smoke and not @wip ")).toBeUndefined();
      return " @smoke and not @wip ";
    });

    await commands.runAndPublishFeature({ fsPath: "/ws/a.feature" });
    await commands.runAndPublishFolder({ fsPath: "/ws/features" });
    await commands.runAndPublishByTagExpression();

    expect(run.mock.calls).toEqual([
      [{ kind: "feature", filePath: "/ws/a.feature" }, "explorer", expect.anything()],
      [{ kind: "folder", folderPath: "/ws/features" }, "explorer", expect.anything()],
      [{ kind: "tag-expression", expression: " @smoke and not @wip " }, "palette", expect.anything()],
    ]);
  });

  it("does not start an Explorer batch when no feature or folder resource is supplied", async () => {
    const manager = makeCommandManager(makeContext());
    const commands = traceabilityCommands(manager);
    const run = vi.spyOn(publishCommands(manager), "runAndPublishSelection")
      .mockResolvedValue(undefined);

    await commands.runAndPublishFeature();
    await commands.runAndPublishFolder({});

    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["runAndPublishFeature", "/ws/a.feature", "/ws/b.feature", "feature", "filePath"],
    ["runAndPublishFolder", "/ws/a", "/ws/b", "folder", "folderPath"],
  ])("%s refuses an Explorer selection with another resource", async (command, first, second, kind, pathKey) => {
    const run = vi.fn().mockResolvedValue(undefined);
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext(), (manager) => {
      vi.spyOn(publishCommands(manager), "runAndPublishSelection").mockImplementation(run);
    });
    const invoke = handlers.get(`playwrightBddRunner.traceability.${command}`)!;
    const uri = vscode.Uri.file(first);

    await invoke(uri, [uri, vscode.Uri.file(second)]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Select one file or folder in Explorer"));
    expect(run).not.toHaveBeenCalled();

    await invoke(uri, [vscode.Uri.file(first)]);
    expect(run).toHaveBeenCalledExactlyOnceWith({ kind, [pathKey]: first }, "explorer", expect.anything());
  });

  it("treats a cancelled tag prompt as a quiet no-op", async () => {
    const manager = makeCommandManager(makeContext(), {
      traceabilitySubsystem: {
        traceabilityPanelActive: true,
        getActiveAdapter: () => undefined,
        getSnapshot: () => undefined,
        tagDerivedProjectKeys: () => [],
        projectScope: () => NO_PROJECT_SCOPE,
        mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
        onDidChangeSnapshot: new vscode.EventEmitter<void>().event,
      } as unknown as TraceabilitySubsystem,
    });
    BoardPanel.open(traceabilityBoardDeps(manager));
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });
    const commands = traceabilityCommands(manager);
    const run = vi.spyOn(publishCommands(manager), "runAndPublishSelection")
      .mockResolvedValue(undefined);
    vi.spyOn(vscode.window, "showInputBox").mockImplementation(() => {
      const render = boardPosts(panel).filter((message) => message.type === "render").at(-1)!;
      expect((render["syncVerb"] as { enabled: boolean }).enabled).toBe(true);
      return Promise.resolve(undefined);
    });

    await commands.runAndPublishByTagExpression();

    expect(run).not.toHaveBeenCalled();
    const settled = boardPosts(panel).filter((message) => message.type === "render").at(-1)!;
    expect((settled["syncVerb"] as { enabled: boolean }).enabled).toBe(true);
  });
});

describe("traceability runAndPublish: preflight batch flow", () => {
  afterEach(() => vi.restoreAllMocks());

  const A: ScenarioRef = { filePath: "/ws/a.feature", line: 3, name: "A", kind: "scenario" };
  const B: ScenarioRef = { filePath: "/ws/a.feature", line: 8, name: "B", kind: "scenario" };
  const READY_LINK: TraceLink = { testKey: "CALC-1", scenario: A, reqKeys: [], meta: { key: "CALC-1", testType: { name: "Cucumber", kind: "Gherkin" } } };
  const READY_B_LINK: TraceLink = { testKey: "CALC-2", scenario: B, reqKeys: [], meta: { key: "CALC-2", testType: { name: "Cucumber", kind: "Gherkin" } } };
  const FLAGGED_LINK: TraceLink = { testKey: "CALC-2", scenario: B, reqKeys: [], remoteMissing: true };

  function snapshot(links: TraceLink[]): TraceabilitySnapshot {
    return { links, untraced: [], orphans: [], stale: false, completeProjects: ["CALC"], errors: [] };
  }

  function harness(
    links: TraceLink[],
    scope?: ProjectScopeStore,
    executionGateway?: ExecutionGateway
  ) {
    const store = new RunArtifactStore(memento(), Logger.create());
    const runScenarioWithOutput = vi.fn((_options: unknown, _target?: ArtifactCaptureTarget) =>
      Promise.resolve({ success: true, output: "", error: "", duration: 1 })
    );
    const executor = {
      runScenarioWithOutput,
      runPathFilterWithOutput: vi.fn(),
      runAllTestsWithTagsOutput: vi.fn(),
      registerArtifactSink: vi.fn(() => ({ dispose: () => undefined })),
    };
    const config = ExtensionConfig.create();
    const subsystem = {
      getSnapshot: () => snapshot(links),
      getActiveAdapter: () => new XrayAdapter(config),
      rebuildNow: () => Promise.resolve(),
      projectScope: () => scope ?? NO_PROJECT_SCOPE,
      tagDerivedProjectKeys: () => [],
    } as unknown as TraceabilitySubsystem;
    const mgr = makeCommandManager(makeContext({
      testExecutor: executor as unknown as TestExecutor,
      runArtifactStore: store,
      mappedScenarios: links.map((entry) => entry.scenario),
      ...(executionGateway ? { executionGateway } : {}),
    }), { traceabilitySubsystem: subsystem });
    return { mgr, store, runScenarioWithOutput };
  }

  function pickBy(predicate: (c: PreflightChoice) => boolean): void {
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((items) => {
      const rows = items as unknown as Array<{ choice?: PreflightChoice }>;
      const picked = rows.find((r) => r.choice !== undefined && predicate(r.choice));
      return Promise.resolve(picked as unknown as vscode.QuickPickItem | undefined);
    });
  }

  it("guides both tree and board batch actions while traceability has not synced", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = makeCommandManager(makeContext());

    await publishCommands(mgr).runAndPublish({ kind: "all-mapped" });
    await publishCommands(mgr).runAndPublishSelection({ kind: "all-mapped" });

    expect(info.mock.calls.map(([message]) => message)).toEqual([
      "Enable and sync the Traceability panel before running a batch.",
      "Enable and sync the Traceability panel before running a batch.",
    ]);
  });

  it("runs each mapped scenario in a tree multi-selection once", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK, READY_B_LINK]);
    const first = { kind: "link", link: READY_LINK };
    const second = { kind: "link", link: READY_B_LINK };
    const untraced = {
      kind: "untraced",
      item: { scenario: { ...B, line: 12, name: "Untraced" } },
    };

    await traceabilityCommands(mgr).runAndPublish(
      first,
      [first, { kind: "testKey", testKey: "CALC-1" }, untraced, second, first, second]
    );

    expect(runScenarioWithOutput).toHaveBeenCalledTimes(2);
    expect(runScenarioWithOutput.mock.calls.map(([options]) =>
      (options as { scenarioName?: string }).scenarioName
    )).toEqual(["A", "B"]);
    expect(runScenarioWithOutput.mock.calls.map(([, target]) => target)).toEqual([
      { scenario: A, resultLines: [3] },
      { scenario: B, resultLines: [8] },
    ]);
    expect(store.latest()?.selection).toEqual({ kind: "multi-select", scenarios: [A, B] });
  });

  it("reports an untraced-only tree selection without opening a run", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([]);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const untraced = { kind: "untraced", item: { scenario: A } };

    await traceabilityCommands(mgr).runAndPublish(untraced, [untraced]);

    expect(runScenarioWithOutput).not.toHaveBeenCalled();
    expect(store.latest()).toBeUndefined();
    expect(info).toHaveBeenCalledWith("1 untraced scenario was skipped.");
    expect(info).toHaveBeenCalledWith("No mapped scenarios were selected. Nothing was run.");
  });

  it("reports an organization selection whose sealed refs no longer map, sealing no run", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK]);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const removed: ScenarioRef = { filePath: "/ws/removed.feature", line: 2, name: "Removed", kind: "scenario" };

    await traceabilityCommands(mgr).runAndPublish({
      kind: "organizationRun",
      selection: { kind: "test-set", testSetKey: "SHOP-301", scenarios: [removed] },
    });

    expect(runScenarioWithOutput).not.toHaveBeenCalled();
    expect(store.latest()).toBeUndefined();
    expect(info).toHaveBeenCalledWith("This selection has no scenarios mapped in this workspace. Nothing was run.");
  });

  it("keeps a single selected tree row on the single-scenario path", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK]);
    const node = { kind: "link", link: READY_LINK };

    await traceabilityCommands(mgr).runAndPublish(node, [node, { kind: "section" }]);

    expect(runScenarioWithOutput).toHaveBeenCalledOnce();
    expect(store.latest()?.selection).toEqual({ kind: "scenario", scenario: A });
  });

  it("captures disjoint rows for a selected outline and two Examples blocks", async () => {
    const filePath = writeTempFeature([
      "Feature: Calculator",
      "",
      "@TEST_CALC-1",
      "Scenario Outline: Divide",
      "  Given <n>",
      "",
      "  Examples: common",
      "    | n |",
      "    | 1 |",
      "",
      "  @TEST_CALC-2",
      "  Examples: edge cases",
      "    | n |",
      "    | 0 |",
      "    | 2 |",
      "",
      "  @TEST_CALC-3",
      "  Examples: edge cases",
      "    | n |",
      "    | -1 |",
    ].join("\n"));
    const outline: ScenarioRef = {
      filePath,
      line: 4,
      name: "Divide",
      kind: "outline",
      outlineName: "Divide",
    };
    const block: ScenarioRef = {
      filePath,
      line: 12,
      name: "Divide · edge cases",
      kind: "examplesBlock",
      outlineName: "Divide",
      examplesBlockName: "edge cases",
    };
    const siblingBlock: ScenarioRef = {
      filePath,
      line: 18,
      name: "Divide · edge cases",
      kind: "examplesBlock",
      outlineName: "Divide",
      examplesBlockName: "edge cases",
    };
    const outlineLink: TraceLink = { ...READY_LINK, scenario: outline };
    const blockLink: TraceLink = { ...READY_B_LINK, scenario: block };
    const siblingLink: TraceLink = {
      ...READY_LINK,
      testKey: "CALC-3",
      scenario: siblingBlock,
      meta: { key: "CALC-3", testType: { name: "Cucumber", kind: "Gherkin" } },
    };
    const { mgr, runScenarioWithOutput } = harness([outlineLink, blockLink, siblingLink]);
    const first = { kind: "link", link: outlineLink };
    const second = { kind: "link", link: blockLink };
    const third = { kind: "link", link: siblingLink };

    try {
      await traceabilityCommands(mgr).runAndPublish(first, [first, second, third]);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }

    expect(runScenarioWithOutput.mock.calls.map(([, target]) => target)).toEqual([
      { scenario: outline, resultLines: [9] },
      { scenario: block, resultLines: [14] },
      { scenario: block, resultLines: [15] },
      { scenario: siblingBlock, resultLines: [20] },
    ]);
  });

  it("resolves all-mapped, classifies, and runs each exact ref on local-only", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK, FLAGGED_LINK]);
    pickBy((c) => c.kind === "run" && c.outcome === "local-only");
    await publishCommands(mgr).runAndPublishSelection({ kind: "all-mapped" });
    expect(runScenarioWithOutput.mock.calls.map(([options]) =>
      (options as { scenarioName?: string }).scenarioName
    )).toEqual(["A", "B"]);
    expect(store.latest()?.preflight).toEqual([
      { scenario: B, testKey: "CALC-2", state: "invalid-key", outcome: "local-only" },
    ]);
  });

  it("drops the flagged exact invocation and records its exclusion", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK, FLAGGED_LINK]);
    pickBy((c) => c.kind === "run" && c.outcome === "exclude");
    await publishCommands(mgr).runAndPublishSelection({ kind: "all-mapped" });
    expect(runScenarioWithOutput).toHaveBeenCalledOnce();
    expect((runScenarioWithOutput.mock.calls[0]![0] as { scenarioName?: string }).scenarioName)
      .toBe("A");
    expect(store.latest()?.preflight).toEqual([
      { scenario: B, testKey: "CALC-2", state: "invalid-key", outcome: "exclude" },
    ]);
  });

  // The board shows one project at a time. Running "all mapped" from its title bar has to mean all
  // mapped in what the board is showing, or it runs (and publishes) every other project too.
  it("runs the all-mapped button inside the board's project scope", async () => {
    const payLink: TraceLink = {
      testKey: "PAY-9",
      scenario: B,
      reqKeys: [],
      meta: { key: "PAY-9", testType: { name: "Cucumber", kind: "Gherkin" } },
    };
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK, payLink], {
      get: () => "CALC",
      set: () => undefined,
    });

    await traceabilityCommands(mgr).runAndPublishAllMapped();

    expect(runScenarioWithOutput).toHaveBeenCalledOnce();
    expect((runScenarioWithOutput.mock.calls[0]![0] as { scenarioName?: string }).scenarioName)
      .toBe("A");
    expect(store.latest()?.selection).toEqual({ kind: "all-mapped", project: "CALC" });
  });

  it("runs every mapped project when the board is scoped to All Projects", async () => {
    const payLink: TraceLink = {
      testKey: "PAY-9",
      scenario: B,
      reqKeys: [],
      meta: { key: "PAY-9", testType: { name: "Cucumber", kind: "Gherkin" } },
    };
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK, payLink]);

    await traceabilityCommands(mgr).runAndPublishAllMapped();

    expect(runScenarioWithOutput.mock.calls.map(([options]) =>
      (options as { scenarioName?: string }).scenarioName
    )).toEqual(["A", "B"]);
    expect(store.latest()?.selection).toEqual({ kind: "all-mapped" });
  });

  it("runs nothing and seals nothing when the preflight is cancelled", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK, FLAGGED_LINK]);
    vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await publishCommands(mgr).runAndPublishSelection({ kind: "all-mapped" });
    expect(runScenarioWithOutput).not.toHaveBeenCalled();
    expect(store.latest()).toBeUndefined();
    expect(String(info.mock.calls.at(-1)?.[0])).toContain("cancelled");
  });

  it("runs directly with no quick-pick when every scenario is ready", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK]);
    const quickPick = vi.spyOn(vscode.window, "showQuickPick");
    await publishCommands(mgr).runAndPublishSelection({ kind: "all-mapped" });
    expect(quickPick).not.toHaveBeenCalled();
    expect(runScenarioWithOutput).toHaveBeenCalledOnce();
    expect((runScenarioWithOutput.mock.calls[0]![0] as { scenarioName?: string }).scenarioName)
      .toBe("A");
    expect(store.latest()?.preflight).toEqual([]);
  });

  it("wires the progress cancel token to the abort controller and seals cancelled", async () => {
    const { mgr, store, runScenarioWithOutput } = harness([READY_LINK]);
    // A cancelled progress token fires immediately; the batch must abort before dispatching and seal
    // the artifact `cancelled`.
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_opts, task) =>
      (task as (p: unknown, t: unknown) => Thenable<unknown>)(
        { report: () => {} },
        { isCancellationRequested: true, onCancellationRequested: (cb: () => void) => { cb(); return { dispose: () => {} }; } }
      )
    );
    await publishCommands(mgr).runAndPublishSelection({ kind: "all-mapped" });
    expect(runScenarioWithOutput).not.toHaveBeenCalled();
    expect(store.latest()?.state).toBe("cancelled");
  });
});

describe("traceability openBoard command handler", () => {
  afterEach(() => {
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
  });

  function fakeSubsystem(
    panelActive = true,
    catalogueProjects: string[] = [],
    derivesProjects = true,
    ladder: { tagDerived?: string[]; directory?: string[] } = {}
  ): TraceabilitySubsystem {
    const directory = ladder.directory;
    return {
      traceabilityPanelActive: panelActive,
      getSnapshot: () => ({ links: [], untraced: [], orphans: [], stale: false, completeProjects: ["CALC"], errors: [] }),
      getActiveAdapter: () => ({
        label: "Xray",
        keyGrammar: { testPrefix: "TEST_", ...(derivesProjects ? { projectOf: (k: string) => k.split("-")[0] } : {}) },
        metadata: { snapshot: () => ({ catalogueProjects }) },
        ...(directory
          ? {
              projectDirectory: {
                cached: () => ({ projects: directory.map((key) => ({ key, name: key })), truncated: false }),
                list: () => Promise.resolve({ projects: [], truncated: false }),
              },
            }
          : {}),
      }),
      tagDerivedProjectKeys: () => ladder.tagDerived ?? [],
      projectScope: () => NO_PROJECT_SCOPE,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      onDidChangeSnapshot: new vscode.EventEmitter<void>().event,
    } as unknown as TraceabilitySubsystem;
  }

  const boardDeps = (mgr: CommandManager): { knownProjects: () => readonly string[]; projectScope: ProjectScopeStore } =>
    traceabilityBoardDeps(mgr);

  const openBoard = (mgr: CommandManager): void =>
    traceabilityCommands(mgr).openBoard();

  it("opens the Coverage Board webview when the panel is active", () => {
    const mgr = makeCommandManager(makeContext(), { traceabilitySubsystem: fakeSubsystem() });
    openBoard(mgr);
    expect(win.__webviewPanels).toHaveLength(1);
    expect(win.__webviewPanels[0]!.title).toBe("Coverage Board");
  });

  it("reveals the existing board instead of opening a second (singleton surface)", () => {
    const mgr = makeCommandManager(makeContext(), { traceabilitySubsystem: fakeSubsystem() });
    openBoard(mgr);
    openBoard(mgr);
    expect(win.__webviewPanels).toHaveLength(1);
    expect(win.__webviewPanels[0]!.__revealCount).toBe(1);
  });

  it("guides the user and opens nothing when the traceability subsystem is not wired", () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = makeCommandManager(makeContext());
    openBoard(mgr);
    expect(win.__webviewPanels).toHaveLength(0);
    expect(String(info.mock.calls[0]?.[0])).toContain("Coverage Board");
  });

  it("seeds the board's scope selector from the sync config, the catalogue snapshot and the default key", async () => {
    const workspaceConfig = {
      get: (key: string, fallback: unknown) => {
        if (key === "xray.syncProjectKeys") { return ["calc", "shop"]; }
        return key === "xray.defaultProjectKey" ? " pay " : fallback;
      },
    } as unknown as vscode.WorkspaceConfiguration;
    const mgr = makeCommandManager(makeContext({ config: ExtensionConfig.create(workspaceConfig, false) }), { traceabilitySubsystem: fakeSubsystem(true, ["SHOP", "MATH"]) });

    openBoard(mgr);
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });

    const render = boardPosts(panel).find((m) => m.surface === "board" && m.type === "render");
    expect(render?.["projects"]).toEqual(["CALC", "MATH", "PAY", "SHOP"]);
  });

  it("offers every project the connection can reach, plus the keys the workspace's own tags name", async () => {
    const mgr = makeCommandManager(makeContext(), { traceabilitySubsystem: fakeSubsystem(true, [], true, { tagDerived: ["CALC"], directory: ["OPS", "pay"] }) });

    openBoard(mgr);
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });

    const render = boardPosts(panel).find((m) => m.surface === "board" && m.type === "render");
    expect(render?.["projects"]).toEqual(["CALC", "OPS", "PAY"]);
  });

  it("offers the tag-derived keys alone when the connection enumerates no projects", () => {
    const mgr = makeCommandManager(makeContext(), { traceabilitySubsystem: fakeSubsystem(true, [], true, { tagDerived: ["calc"] }) });

    expect(boardDeps(mgr).knownProjects()).toEqual(["CALC"]);
  });

  it("offers no scope options when the provider's grammar derives no project, since nothing could match", () => {
    const workspaceConfig = {
      get: (key: string, fallback: unknown) => (key === "xray.syncProjectKeys" ? ["CALC"] : fallback),
    } as unknown as vscode.WorkspaceConfiguration;
    const mgr = makeCommandManager(makeContext({ config: ExtensionConfig.create(workspaceConfig, false) }), { traceabilitySubsystem: fakeSubsystem(true, ["SHOP"], false) });

    expect(boardDeps(mgr).knownProjects()).toEqual([]);
  });

  it("hands the board the null scope store and no options when no subsystem is wired", () => {
    const deps = boardDeps(makeCommandManager(makeContext()));

    expect(deps.projectScope).toBe(NO_PROJECT_SCOPE);
    expect(deps.knownProjects()).toEqual([]);
  });

  // A board button has nowhere to return a failure to, so the log is the whole report: the message names
  // the button that started the work and the payload carries the reason.
  it("logs a rejected board mutation under the button that started it", async () => {
    const logger = Logger.create();
    const warn = vi.spyOn(logger, "warn");
    const mgr = makeCommandManager(makeContext({ logger }), { traceabilitySubsystem: fakeSubsystem() });
    vi.spyOn(publishCommands(mgr), "runPublish").mockRejectedValue(new Error("HTTP 500"));

    traceabilityBoardDeps(mgr).startPublish();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warn).toHaveBeenCalledWith("Publish from the board tab failed", { error: "HTTP 500" });
  });

  it("guides the user and opens nothing when the panel is disabled (no live model)", () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = makeCommandManager(makeContext(), { traceabilitySubsystem: fakeSubsystem(false) });
    openBoard(mgr);
    expect(win.__webviewPanels).toHaveLength(0);
    expect(String(info.mock.calls[0]?.[0])).toContain("Enable the Traceability panel");
  });

  it("pins picker checks through reload, syncs only them, and renders their catalogue in the bundled board", async () => {
    let configuredKeys: string[] | undefined;
    const workspaceConfig = {
      get: <T>(key: string, fallback?: T): T | undefined => key === "xray.syncProjectKeys"
        ? (configuredKeys as T | undefined) ?? fallback
        : key === "xray.siteUrl"
          ? "acme.atlassian.net" as T
          : key === "xray.defaultProjectKey"
            ? "MATH" as T
            : fallback,
      inspect: (key: string) => configuredKeys === undefined || key !== "xray.syncProjectKeys"
        ? { key }
        : { key, workspaceValue: configuredKeys },
      update: (key: string, value: unknown): Promise<void> => {
        if (key === "xray.syncProjectKeys") {configuredKeys = value as string[];}
        return Promise.resolve();
      },
    } as unknown as vscode.WorkspaceConfiguration;
    const context = makeContext({ config: ExtensionConfig.create(workspaceConfig, false) });
    const { store: credentials } = mapCredentialStore();
    await credentials.setCredentials("acme.atlassian.net", "client", "secret");
    await credentials.setJiraCredentials("acme.atlassian.net", "qa@example.com", "jira-token");
    const adapter = createXrayAdapterFactory(
      credentials,
      () => Promise.resolve(connected("acme.atlassian.net")),
      memento(),
      { createStepResolver: () => () => undefined, workspaceRootFor: () => undefined },
      trustedWorkspace()
    ).create({ config: context.config, logger: context.logger });
    const queries: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/authenticate")) {return new Response(JSON.stringify("test.jwt.token"));}
      if (url.includes("/rest/api/3/project/search")) {
        return new Response(JSON.stringify({ values: [{ key: "APEX", name: "Apex" }], isLast: true }));
      }
      if (url.endsWith("/graphql")) {
        const { query } = JSON.parse(String(init.body)) as { query: string };
        queries.push(query);
        const selected = query.includes("CALC");
        const data = query.includes("getTestSets")
          ? { getTestSets: { total: 0, results: [] } }
          : { getTests: { total: 1, results: [{
            issueId: "42",
            jira: selected
              ? { key: "CALC-42", summary: "Selected remote test" }
              : { key: "APEX-1", summary: "Previously synced test" },
            testType: { name: "Cucumber", kind: "Gherkin" },
          }] } };
        return new Response(JSON.stringify({ data }));
      }
      throw new Error(`Unexpected remote request: ${url}`);
    });
    await adapter.metadata!.sync({ projectKeys: ["APEX"] });
    expect(adapter.metadata!.snapshot().tests.has("CALC-42")).toBe(false);
    queries.length = 0;
    let viewedProject: string | undefined = "APEX";
    const scope: ProjectScopeStore = {
      get: (known) => viewedProject !== undefined && known.includes(viewedProject) ? viewedProject : undefined,
      set: (project) => {viewedProject = project;},
    };
    const snapshot = (): TraceabilitySnapshot => {
      const remote = adapter.metadata!.snapshot();
      return {
        links: [],
        untraced: [],
        orphans: [...remote.tests.values()].map((meta) => ({ testKey: meta.key, meta })),
        stale: remote.stale,
        completeProjects: [...remote.completeProjects],
        errors: [...remote.errors],
      };
    };
    const subsystem = (): TraceabilitySubsystem => ({
      traceabilityPanelActive: true,
      connected: true,
      getActiveAdapter: () => adapter,
      getSnapshot: snapshot,
      knownTestKeys: () => ["SHOP-9"],
      tagDerivedProjectKeys: () => ["CALC", "SHOP"],
      projectScope: () => scope,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      onDidChangeSnapshot: adapter.metadata!.onDidChange,
    } as unknown as TraceabilitySubsystem);
    const pickerManager = makeCommandManager(context, { traceabilitySubsystem: subsystem() });
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(workspaceConfig);
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((items) => Promise.resolve(
      (items as readonly { label: string }[]).filter((item) => item.label === "CALC") as never
    ));

    try {
      await traceabilityCommands(pickerManager).selectSyncProjects();
      expect(configuredKeys).toEqual(["CALC"]);

      const reloaded = makeCommandManager({
        ...context,
        config: ExtensionConfig.create(workspaceConfig, false),
      }, { traceabilitySubsystem: subsystem() });
      await traceabilityCommands(reloaded).syncTraceability();

      expect(queries.some((query) => query.includes("CALC"))).toBe(true);
      expect(queries.some((query) => query.includes("SHOP") || query.includes("MATH") || query.includes("APEX"))).toBe(false);

      vi.spyOn(vscode.window, "showQuickPick").mockResolvedValueOnce([] as never);
      await traceabilityCommands(reloaded).selectSyncProjects();
      expect(configuredKeys).toEqual([]);
      const emptyScope = makeCommandManager({
        ...context,
        config: ExtensionConfig.create(workspaceConfig, false),
      }, { traceabilitySubsystem: subsystem() });
      const beforeEmptySync = queries.length;
      const info = vi.spyOn(vscode.window, "showInformationMessage");
      await traceabilityCommands(emptyScope).syncTraceability();
      expect(queries).toHaveLength(beforeEmptySync);
      expect(info).toHaveBeenLastCalledWith("No projects or tagged tests are selected to sync.");

      scope.set(undefined);
      openBoard(reloaded);
      const panel = win.__webviewPanels[0]!;
      const browser = await connectBrowserClient(panel as unknown as StubPanel);
      await browser.flushInbound();
      await browser.pumpHost();
      expect(browser.dom.window.document.body.textContent).toContain("Selected remote test");
      browser.dom.window.close();
    } finally {
      win.__resetWebviewPanels();
      await adapter.dispose?.();
      credentials.dispose();
      vi.unstubAllGlobals();
    }
  });

});

describe("traceability publishLastRun: Publish tab", () => {
  const win = vscode.window as unknown as {
    __webviewPanels: Array<{
      title: string;
      webview: {
        html: string;
        __posted: Array<{
          session: string;
          revision: number;
          surface: string;
          body: { type: string; tab?: string; [key: string]: unknown };
        }>;
      };
      __receive: (message: unknown) => Promise<void>;
      __setViewState: (active: boolean) => void;
      dispose: () => void;
    }>;
    __resetWebviewPanels: () => void;
  };
  type PublishPanel = (typeof win.__webviewPanels)[number];
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const posts = (panel: PublishPanel, type: string, surface?: string): Array<{ type: string; tab?: string; [key: string]: unknown }> =>
    panel.webview.__posted
      .filter((message) => message.body.type === type && (surface === undefined || message.surface === surface))
      .map((message) => message.body);
  const receive = (panel: PublishPanel, message: { type: string; surface?: string; [key: string]: unknown }): Promise<void> => {
    const session = panel.webview.html.match(/data-session="([^"]+)"/)?.[1] ?? "";
    const surface = message.surface ?? "shell";
    const { surface: _surface, ...body } = message;
    const revision = body.type === "ready" ? 0 : (panel.webview.__posted.at(-1)?.revision ?? 0);
    return panel.__receive({ version: 1, session, revision, surface, body });
  };

  afterEach(() => {
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
  });

  function publishableArtifact(): RunArtifact {
    return {
      id: "run-1",
      createdAt: Date.UTC(2026, 6, 22, 9, 0, 0),
      results: [
        {
          scenario: { filePath: "/ws/a.feature", line: 3, name: "a", kind: "scenario" },
          testKey: "CALC-1",
          outcome: "passed",
          durationMs: 10,
          attempts: 1,
          flaky: false,
          evidenceRefs: [],
        },
      ],
      shards: [],
      selection: { kind: "all-mapped" },
      preflight: [],
      state: "complete",
    };
  }

  function scopedTo(project: string): ProjectScopeStore {
    const scope = projectScopeStore(memento(), () => undefined);
    scope.set(project);
    return scope;
  }

  it.each([false, true])("publishes to a verified Test Plan through the bundled form (correct missing key: %s)", async (correctMissingKey) => {
    const featurePath = writeTempFeature("Feature: Checkout\n\nScenario: Publish mapped checkout\n  Given a completed checkout\n");
    const context = makeContext({ config: configWith({ "xray.siteUrl": "acme.atlassian.net" }) });
    const store = new RunArtifactStore(memento(), context.logger);
    const run = publishableArtifact();
    store.append({
      ...run,
      results: [{ ...run.results[0]!, scenario: { filePath: featurePath, line: 3, name: "Publish mapped checkout", kind: "scenario" } }],
    });
    const { store: credentials } = mapCredentialStore();
    await credentials.setCredentials("acme.atlassian.net", "client", "secret");
    const adapter = createXrayAdapterFactory(
      credentials,
      () => Promise.resolve(connected("acme.atlassian.net")),
      memento(),
      { createStepResolver: () => makeFeatureStepResolver(context.featureParser), workspaceRootFor: () => path.dirname(featurePath) },
      trustedWorkspace()
    ).create({ config: context.config, logger: context.logger });
    const queries: string[] = [];
    const imports: Array<{ info: string; results: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/authenticate")) {return new Response(JSON.stringify("test.jwt.token"));}
      if (url.endsWith("/graphql")) {
        const { query } = JSON.parse(String(init.body)) as { query: string };
        queries.push(query);
        return new Response(JSON.stringify({ data: { getTestPlans: { results: query.includes("PLAN-42")
          ? [{ issueId: "2042", jira: { key: "PLAN-42" } }]
          : [] } } }));
      }
      if (url.endsWith("/import/execution/cucumber/multipart")) {
        const parts = init.body as FormData;
        imports.push({
          info: await (parts.get("info") as Blob).text(),
          results: await (parts.get("results") as Blob).text(),
        });
        return new Response(JSON.stringify({ key: "CALC-100", id: "2100" }));
      }
      throw new Error(`Unexpected remote request: ${url}`);
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const info = vi.spyOn(vscode.window, "showInformationMessage")
      .mockResolvedValue("Open in Jira" as never);
    const opened = vi.spyOn(vscode.env, "openExternal");
    const manager = makeCommandManager({ ...context, runArtifactStore: store }, {
      publishLedger: new PublishLedger(memento(), Logger.create()),
      credentialStore: credentials,
      traceabilitySubsystem: {
        ...connectedSubsystem(),
        getActiveAdapter: () => adapter,
        rebuildNow: () => Promise.resolve(),
      } as unknown as TraceabilitySubsystem,
    });
    const operation = publishCommands(manager).runPublish();
    try {
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      const browser = await connectBrowserClient(panel as unknown as StubPanel);
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();
      const document = browser.dom.window.document;
      const plan = document.getElementById("plan") as unknown as { value: string; disabled: boolean };
      const summary = document.getElementById("summary") as unknown as { value: string };
      const publish = document.getElementById("publish") as unknown as { click(): void };
      expect(document.getElementById("subtitle")?.textContent).toContain("1 passed");
      summary.value = "Checkout results for the plan";
      plan.value = correctMissingKey ? "PLAN-999" : " plan-42 ";
      publish.click();
      await browser.flushInbound();
      if (correctMissingKey) {
        await vi.waitFor(() => expect(posts(panel, "retry", "publish")).toHaveLength(1));
        await browser.pumpHost();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("No accessible Test Plan found for PLAN-999"));
        expect(imports).toEqual([]);
        expect(document.getElementById("publish-form")?.hidden).toBe(false);
        expect(document.getElementById("publish-busy")?.hidden).toBe(true);
        expect(plan.disabled).toBe(false);
        expect(plan.value).toBe("PLAN-999");
        expect(summary.value).toBe("Checkout results for the plan");
        plan.value = "plan-42";
        publish.click();
        await browser.flushInbound();
      }
      await operation;
      await browser.pumpHost();
      expect(imports).toHaveLength(1);
      expect(JSON.parse(imports[0]!.info)).toMatchObject({
        fields: { project: { key: "CALC" }, summary: "Checkout results for the plan" },
        xrayFields: { testPlanKey: "PLAN-42" },
      });
      expect(imports[0]!.results).toContain("Publish mapped checkout");
      expect(imports[0]!.results).toContain("@TEST_CALC-1");
      expect(queries).toHaveLength(correctMissingKey ? 2 : 1);
      expect(queries.every((query) => query.includes("getTestPlans(") && query.includes("limit: 1"))).toBe(true);
      expect(info).toHaveBeenCalledWith(expect.stringContaining("CALC-100"), "Open in Jira");
      await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
      expect(opened.mock.calls[0]![0].toString()).toBe("https://acme.atlassian.net/browse/CALC-100");
      expect(document.querySelector('[data-tab="executions"][role="tab"]')?.getAttribute("aria-selected")).toBe("true");
      browser.dom.window.close();
    } finally {
      win.__resetWebviewPanels();
      await operation;
      await adapter.dispose?.();
      credentials.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { failedUploads: 0, retriesAccepted: 0, attempts: 1, pending: 0, openInJira: false, extraFile: false },
    { failedUploads: 1, retriesAccepted: 1, attempts: 2, pending: 0, openInJira: false, extraFile: false },
    { failedUploads: 2, retriesAccepted: 2, attempts: 3, pending: 0, openInJira: false, extraFile: false },
    { failedUploads: 2, retriesAccepted: 1, attempts: 2, pending: 1, openInJira: false, extraFile: false },
    { failedUploads: 1, retriesAccepted: 0, attempts: 1, pending: 1, openInJira: true, extraFile: false },
    { failedUploads: 1, retriesAccepted: 0, attempts: 2, pending: 1, openInJira: false, extraFile: true },
    { failedUploads: 1, retriesAccepted: 0, attempts: 2, pending: 2, openInJira: false, extraFile: true, ambiguous: true },
    { failedUploads: 1, retriesAccepted: 0, attempts: 1, pending: 2, openInJira: false, extraFile: true, rateLimited: true },
    { failedUploads: 1, retriesAccepted: 0, attempts: 1, pending: 2, openInJira: false, extraFile: true, rateLimited: true, cancelDuringRestore: true },
    { failedUploads: 0, retriesAccepted: 0, attempts: 1, pending: 0, openInJira: false, extraFile: false, fallback: true },
  ])("carries Browse files into Jira with $retriesAccepted accepted retries, $pending pending files, and open $openInJira", async ({ failedUploads, retriesAccepted, attempts, pending, openInJira, extraFile, ambiguous, fallback, rateLimited, cancelDuringRestore }) => {
    const fixture = writeTempFeature("Feature: Evidence\nScenario: publishes\n  Given evidence\n");
    const chosen = path.join(path.dirname(fixture), "browser-evidence.json");
    const pauseMidstream = failedUploads === 0 && retriesAccepted === 0 && !extraFile && !ambiguous && !fallback;
    const chosenContents = pauseMidstream ? "x".repeat(512 * 1024) : '{"passed":true}';
    fs.writeFileSync(chosen, chosenContents);
    const second = path.join(path.dirname(fixture), "second-evidence.txt");
    const secondContents = "x".repeat(1024);
    if (extraFile) {fs.writeFileSync(second, secondContents);}
    const tail = path.join(path.dirname(fixture), "tail.zip");
    if (ambiguous) {fs.writeFileSync(tail, "undispatched bytes");}
    const chosenFiles = [chosen, ...(extraFile ? [second] : []), ...(ambiguous ? [tail] : [])];
    const uploadLimit = fallback ? 5 * 1024 * 1024 : (pauseMidstream ? 1024 * 1024 : 1024);
    const oversized = path.join(path.dirname(fixture), "oversized-trace.zip");
    const invalid = path.join(path.dirname(fixture), "trace%.zip");
    fs.writeFileSync(oversized, Buffer.alloc(uploadLimit + 1));
    fs.writeFileSync(invalid, "trace");
    const pickedFiles = [...chosenFiles, oversized, invalid];
    const { store: credentials } = mapCredentialStore();
    await credentials.setJiraCredentials("acme.atlassian.net", "qa@example.com", "jira-token");
    const picked = vi.spyOn(vscode.window, "showOpenDialog")
      .mockResolvedValue(pickedFiles.map((file) => vscode.Uri.file(file)));
    const spoolRoot = path.join(path.dirname(fixture), "storage");
    const noFollowFlag = process.platform === "win32"
      ? fs.constants.UV_FS_O_FILEMAP
      : fs.constants.O_NOFOLLOW;
    const supportedSpool = new AttachmentSpool(
      spoolRoot, Logger.create(), Date.now, { noFollowFlag }
    );
    vi.spyOn(AttachmentSpool.prototype, "supported", "get").mockReturnValue(true);
    const realSeal = AttachmentSpool.prototype.seal;
    const realRead = AttachmentSpool.prototype.openSnapshot;
    let preparationSeen!: () => void;
    let releasePreparation!: () => void;
    const prepared = new Promise<void>((resolve) => {preparationSeen = resolve;});
    const preparationPaused = new Promise<void>((resolve) => {releasePreparation = resolve;});
    const seal = vi.spyOn(AttachmentSpool.prototype, "seal")
      .mockImplementation(async (...args) => {
        const snapshots = await realSeal.call(supportedSpool, ...args);
        if (pauseMidstream) {preparationSeen(); await preparationPaused;}
        return snapshots;
      });
    vi.spyOn(AttachmentSpool.prototype, "openSnapshot")
      .mockImplementation((...args) => realRead.call(supportedSpool, ...args));
    const storage = memento();
    const ledger = new PublishLedger(storage, Logger.create());
    const cancellation = new vscode.EventEmitter<void>();
    const cancelUpload = vi.spyOn(cancellation, "fire");
    if (cancelDuringRestore) {
      vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => task(
        { report: () => {} }, { isCancellationRequested: false, onCancellationRequested: cancellation.event },
      ));
      const reserve = ledger.reservePendingAttachment.bind(ledger);
      vi.spyOn(ledger, "reservePendingAttachment").mockImplementation(async (...args) => {
        const reservation = await reserve(...args);
        return { ...reservation, restore: async () => {
          const restoring = reservation.restore();
          cancellation.fire();
          await restoring;
        } };
      });
    }
    const publish = vi.fn().mockResolvedValue({
      ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [],
    });
    const uploads: Array<{ url: string; name: string; contents: string }> = [];
    let uploadStarted!: () => void;
    let releaseUpload!: () => void;
    const started = new Promise<void>((resolve) => {uploadStarted = resolve;});
    const paused = new Promise<void>((resolve) => {releaseUpload = resolve;});
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/attachment/meta")) {
        return Response.json(fallback ? { enabled: true } : { enabled: true, uploadLimit });
      }
      if (url.endsWith("/issue/XNP-1/attachments")) {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        const parts: Uint8Array[] = [];
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          parts.push(part.value);
          if (pauseMidstream && parts.length === 2) {uploadStarted(); await paused;}
        }
        const file = (await new Response(Buffer.concat(parts), { headers: new Headers(init.headers) }).formData()).get("file") as File;
        uploads.push({ url, name: file.name, contents: await file.text() });
        if (uploads.length <= failedUploads) {
          return new Response("Attachment rejected", { status: rateLimited ? 429 : 400, headers: { "Retry-After": "30" } });
        }
        if (ambiguous && file.name === path.basename(second)) {
          return new Response("Attachment gateway unavailable", { status: 503 });
        }
        return new Response(JSON.stringify([{ id: "attachment-1" }]));
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const context = makeContext({
      runArtifactStore: store,
      config: configWith({ "xray.siteUrl": "acme.atlassian.net" }),
      attachmentSpoolRoot: spoolRoot,
    });
    const manager = makeCommandManager(context, {
      credentialStore: credentials,
      publishLedger: ledger,
      traceabilitySubsystem: {
        ...connectedSubsystem([], NO_PROJECT_SCOPE, publish,
          openInJira ? "https://acme.atlassian.net/browse/XNP-1" : undefined),
        rebuildNow: () => Promise.resolve(),
      } as TraceabilitySubsystem,
    });
    const operation = publishCommands(manager).runPublish();

    try {
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      const received = vi.spyOn(panel, "__receive");
      const browser = await connectBrowserClient(panel as unknown as StubPanel);
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();
      const document = browser.dom.window.document;
      expect(document.getElementById("browse")?.hidden).toBe(false);

      document.getElementById("browse")!.click();
      await browser.flushInbound();
      expect(picked).toHaveBeenCalledWith({ canSelectMany: true, openLabel: "Attach" });
      await browser.pumpHost();
      expect(document.getElementById("attach-list")?.textContent).toContain("browser-evidence.json");
      expect(document.getElementById("attach-list")?.textContent).toContain(pauseMidstream ? "512 KiB" : "15 B");
      expect(document.getElementById("attach-hint")?.textContent).toContain(
        fallback ? "Upload limit per file is 5.0 MiB" : (pauseMidstream ? "Upload limit per file is 1.0 MiB" : "Upload limit per file is 1 KiB"),
      );
      expect(document.getElementById("attach-list")?.textContent).toContain(`${uploadLimit} bytes per file`);
      if (extraFile) {
        expect(document.querySelector<HTMLInputElement>('[aria-label="Attach second-evidence.txt"]')?.checked).toBe(true);
      }
      expect(document.getElementById("attach-list")?.textContent).toContain("Rename the file");
      expect(document.querySelector<HTMLInputElement>('[aria-label="Attach oversized-trace.zip"]')?.disabled).toBe(true);
      expect(document.querySelector<HTMLInputElement>('[aria-label="Attach trace%.zip"]')?.disabled).toBe(true);

      (document.getElementById("project") as HTMLInputElement).value = "CALC";
      (document.getElementById("summary") as HTMLInputElement).value = "Evidence run";
      const warning = vi.spyOn(vscode.window, "showWarningMessage");
      const opened = vi.spyOn(vscode.env, "openExternal");
      for (let attempt = 0; attempt < retriesAccepted; attempt += 1) {
        warning.mockResolvedValueOnce("Retry" as never);
      }
      if (openInJira) {warning.mockResolvedValueOnce("Open in Jira" as never);}
      document.getElementById("publish")!.click();
      await browser.flushInbound();
      if (pauseMidstream) {
        await prepared;
        await browser.pumpHost();
        expect(document.getElementById("publish-busy")?.hidden).toBe(false);
        expect(document.getElementById("publish-busy")?.textContent)
          .toContain("Preparing attachment 1 of 1 · browser-evidence.json · 512 KiB / 512 KiB copied");
        releasePreparation();
        await started;
        await browser.pumpHost();
        expect(document.getElementById("publish-busy")?.hidden).toBe(false);
        expect(document.getElementById("publish-busy")?.textContent)
          .toBe("Uploading attachment 1 of 1 · browser-evidence.json · 256 KiB / 512 KiB · 50%");
        await receiveBoard(panel as unknown as StubBoardPanel, "shell", { type: "ready" });
        await browser.pumpHost();
        expect(document.getElementById("publish-busy")?.textContent)
          .toBe("Uploading attachment 1 of 1 · browser-evidence.json · 256 KiB / 512 KiB · 50%");
        releaseUpload();
      }
      await operation;
      if (pauseMidstream) {
        await browser.pumpHost();
        expect(document.getElementById("publish-busy")?.hidden).toBe(true);
      }
      if (failedUploads > 0) {
        await vi.waitFor(() => expect(uploads).toHaveLength(attempts));
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining(rateLimited
            ? "1 attachment failed · Jira refused the write because of rate limiting (HTTP 429): try again in 1 minute."
              + " The refused file and 1 unsent file stay pending."
            : extraFile && !ambiguous
            ? "1 file attached · 1 attachment failed"
            : "1 attachment failed"), "Retry",
          ...(openInJira ? ["Open in Jira"] : [])
        );
      }
      if (ambiguous) {
        const toast = warning.mock.calls[0]?.[0];
        expect(toast).toContain("XNP-1");
        expect(toast).toContain("second-evidence.txt upload outcome unknown");
        expect(toast).toContain("1 attachment still pending");
      }
      if (openInJira) {
        await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
        expect(opened.mock.calls[0]?.[0].toString()).toBe("https://acme.atlassian.net/browse/XNP-1");
      }

      expect(received).toHaveBeenCalledWith(expect.objectContaining({
        surface: "publish",
        body: expect.objectContaining({ type: "confirm", attachments: chosenFiles }),
      }));
      expect(seal).toHaveBeenCalledWith(
        chosenFiles, uploadLimit, expect.any(AbortSignal), expect.any(Function), undefined, expect.any(Map)
      );
      expect(uploads).toEqual(Array.from({ length: attempts }, (_, index) => ({
        url: "https://acme.atlassian.net/rest/api/3/issue/XNP-1/attachments",
        name: extraFile && index === 1 ? "second-evidence.txt" : "browser-evidence.json",
        contents: extraFile && index === 1 ? secondContents : chosenContents,
      })));
      expect(publish).toHaveBeenCalledOnce();
      const reloaded = new PublishLedger(storage, Logger.create()).find("run-1", "acme.atlassian.net");
      expect(reloaded?.pendingAttachments).toEqual(pending === 0
        ? []
        : expect.arrayContaining([
          expect.objectContaining({ name: "browser-evidence.json", size: 15 }),
          ...(ambiguous ? [expect.objectContaining({ name: "tail.zip" })] : []),
          ...(rateLimited ? [expect.objectContaining({ name: "second-evidence.txt" })] : []),
        ]));
      if (cancelDuringRestore) {
        expect(cancelUpload).toHaveBeenCalledOnce();
        expect(reloaded?.inFlightAttachments ?? []).toEqual([]);
      }
      browser.dom.window.close();
    } finally {
      releasePreparation();
      releaseUpload();
      cancellation.dispose();
      win.__resetWebviewPanels();
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(path.dirname(fixture), { recursive: true, force: true });
    }
  });

  it("uses a tracker search suggestion as the plan key in the confirmed publish request", async () => {
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const { store: credentials } = mapCredentialStore();
    await credentials.setJiraCredentials("acme.atlassian.net", "qa@example.com", "jira-token");
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/attachment/meta")) {
        return new Response(JSON.stringify({ enabled: false }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const subsystem = connectedSubsystem();
    const publishing = subsystem.getActiveAdapter()!.resultPublishing!;
    const search = vi.spyOn(publishing, "searchTargets").mockResolvedValue([{
      id: "2042",
      label: "PLAN-42 · Checkout release",
      ref: { key: "PLAN-42" },
    }]);
    const publish = vi.spyOn(publishing, "publish").mockResolvedValue({
      ref: { kind: "execution", key: "XNP-9" }, imported: 1, warnings: [],
    });
    const manager = makeCommandManager(makeContext({
      runArtifactStore: store,
      config: configWith({ "xray.siteUrl": "acme.atlassian.net" }),
    }), {
      credentialStore: credentials,
      publishLedger: new PublishLedger(memento(), Logger.create()),
      traceabilitySubsystem: {
        ...subsystem,
        rebuildNow: () => Promise.resolve(),
      } as TraceabilitySubsystem,
    });
    const operation = publishCommands(manager).runPublish();

    try {
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      const browser = await connectBrowserClient(panel as unknown as StubPanel);
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();
      const document = browser.dom.window.document;
      const plan = document.getElementById("plan") as HTMLInputElement;
      plan.value = "PLAN";
      plan.dispatchEvent(new browser.dom.window.Event("input", { bubbles: true }));
      await vi.waitFor(() => expect(search).toHaveBeenCalledWith("test-plan", "PLAN", expect.anything()));
      await browser.pumpHost();
      const suggestion = document.querySelector("#plan-results li");
      expect(suggestion?.textContent).toBe("PLAN-42 · Checkout release");
      suggestion!.dispatchEvent(new browser.dom.window.MouseEvent("mousedown", { bubbles: true }));
      expect(plan.value).toBe("PLAN-42");

      (document.getElementById("project") as HTMLInputElement).value = "CALC";
      (document.getElementById("summary") as HTMLInputElement).value = "Checkout release results";
      document.getElementById("publish")!.click();
      await browser.flushInbound();
      await operation;

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ id: "run-1" }),
        expect.objectContaining({ testPlanKey: "PLAN-42", summary: "Checkout release results" }),
        expect.anything()
      );
      browser.dom.window.close();
    } finally {
      win.__resetWebviewPanels();
      await operation;
      credentials.dispose();
      vi.unstubAllGlobals();
    }
  });

  function connectedSubsystem(
    catalogueProjects: string[] = [],
    scope: ProjectScopeStore = NO_PROJECT_SCOPE,
    publish: () => Promise<unknown> = () =>
      Promise.resolve({ ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [] }),
    browseUrl?: string
  ): TraceabilitySubsystem {
    const adapter = {
      id: "xray",
      label: "Xray",
      keyGrammar: { testPrefix: "TEST_", reqPrefix: "REQ_", projectOf: (k: string) => k.split("-")[0] },
      browseUrl: () => browseUrl,
      metadata: { snapshot: () => ({ catalogueProjects }) },
      resultPublishing: {
        searchTargets: () => Promise.resolve([]),
        publish,
      },
    } as unknown as TraceabilityAdapter;
    return {
      traceabilityPanelActive: true,
      getActiveAdapter: () => adapter,
      getSnapshot: () => undefined,
      tagDerivedProjectKeys: () => [],
      projectScope: () => scope,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      onDidChangeSnapshot: new vscode.EventEmitter<void>().event,
    } as unknown as TraceabilitySubsystem;
  }

  function sealMappedRun(store: RunArtifactStore, name: string): RunArtifact {
    store.setKeyResolver(() => (scenario) => ({ scenario, testKey: "CALC-1" }));
    const handle = store.beginBatch({ kind: "scenario", scenario: {
      filePath: "/ws/a.feature", line: 3, name, kind: "scenario",
    } });
    store.contributeShard(handle, {
      workingDir: "/ws", command: "playwright test", success: true, exitCode: 0,
      details: [{ featurePath: "/ws/a.feature", lineNumber: 3, scenarioName: name, status: "passed", durationMs: 10 }],
    });
    return store.sealBatch(handle, "complete")!;
  }

  it("shows a completed mapped run in the selected Publish tab without a refresh", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const publish = vi.fn();
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, publish) });
    traceabilityCommands(mgr).openBoard();
    const panel = win.__webviewPanels[0]!;
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    const document = browser.dom.window.document;
    try {
      document.getElementById("tab-publish")!.click();
      await browser.flushInbound();
      await publishCommands(mgr).runPublish();
      await browser.pumpHost();
      expect(document.getElementById("publish-form")?.hidden).toBe(false);
      expect(document.getElementById("publish-empty")?.textContent).toContain("No completed mapped runs");
      expect(document.querySelector<HTMLSelectElement>("#run-select")?.options).toHaveLength(0);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(true);

      const sealed = sealMappedRun(store, "Fresh checkout results");
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();

      expect(document.getElementById("pane-publish")?.hidden).toBe(false);
      expect(document.getElementById("publish-form")?.hidden).toBe(false);
      const selected = document.querySelector<HTMLSelectElement>("#run-select");
      expect(selected?.value).toBe(sealed.id);
      expect(selected?.selectedOptions[0]?.textContent).toBe(`${new Date(sealed.createdAt).toLocaleString()} · Scenario`);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(false);
      expect(publish).not.toHaveBeenCalled();
      const operation = publishCommands(mgr).runPublish();
      document.getElementById("cancel")!.click();
      await browser.flushInbound();
      await operation;
    } finally {
      browser.dom.window.close();
    }
  });

  it("includes a run sealed during attachment preparation in the first rendered Publish dropdown", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    sealMappedRun(store, "Earlier checkout results");
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem() });
    let release!: (model: PublishAttachmentsModel) => void;
    const preparation = new Promise<PublishAttachmentsModel>((resolve) => {release = resolve;});
    const commands = publishCommands(mgr);
    const attachments = vi.spyOn(commands as unknown as { buildPublishAttachments(): Promise<PublishAttachmentsModel> }, "buildPublishAttachments")
      .mockReturnValue(preparation);
    const operation = commands.runPublish();
    await vi.waitFor(() => expect(attachments).toHaveBeenCalledOnce());
    const panel = win.__webviewPanels[0]!;
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    try {
      browser.dom.window.document.getElementById("tab-publish")!.click();
      await browser.flushInbound();
      await browser.pumpHost();
      expect(browser.dom.window.document.getElementById("publish-form")?.hidden).toBe(false);
      expect((browser.dom.window.document.getElementById("publish") as HTMLButtonElement).disabled).toBe(true);
      const sealed = sealMappedRun(store, "Checkout completed during preparation");
      release({ available: false, suggestions: [], uploadLimitBytes: 0, evidenceStream: "evidence" });
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();

      const document = browser.dom.window.document;
      expect(document.getElementById("pane-publish")?.hidden).toBe(false);
      const selected = document.querySelector<HTMLSelectElement>("#run-select");
      expect(selected?.value).toBe(sealed.id);
      expect(selected?.selectedOptions[0]?.textContent).toBe(`${new Date(sealed.createdAt).toLocaleString()} · Scenario`);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(false);
      document.getElementById("cancel")!.click();
      await browser.flushInbound();
      await operation;
    } finally {
      browser.dom.window.close();
    }
  });

  it.each(["run choice", "recorded run", "tab activation"])("keeps the form visible and rearms a settled %s after the previous command retires", async (trigger) => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const sealed = sealMappedRun(store, "Checkout awaiting publication");
    let releasePublish!: (outcome: unknown) => void;
    const publishing = new Promise<unknown>((resolve) => {releasePublish = resolve;});
    const publish = vi.fn(() => publishing);
    let rejectRebuild!: (error: Error) => void;
    const rebuilding = new Promise<void>((_resolve, reject) => {rejectRebuild = reject;});
    const rebuildNow = vi.fn(() => rebuilding);
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), {
      publishLedger: new PublishLedger(memento(), Logger.create()),
      traceabilitySubsystem: { ...connectedSubsystem([], NO_PROJECT_SCOPE, publish), rebuildNow } as unknown as TraceabilitySubsystem,
    });
    const commands = publishCommands(mgr);
    const operation = commands.runPublish();
    await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
    const panel = win.__webviewPanels[0]!;
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    try {
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();
      const document = browser.dom.window.document;
      document.getElementById("publish")!.click();
      await browser.flushInbound();
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
      await browser.pumpHost();
      expect(document.getElementById("publish-form")?.hidden).toBe(false);
      expect(document.getElementById("publish-busy")?.hidden).toBe(false);
      expect(document.querySelector<HTMLFieldSetElement>("#publish-fields")?.disabled).toBe(true);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(true);

      const next = sealMappedRun(store, "Checkout completed while publishing");
      await browser.pumpHost();
      expect(document.querySelector<HTMLSelectElement>("#run-select")?.value).toBe(sealed.id);
      expect(publish).toHaveBeenCalledOnce();
      releasePublish({ ref: { kind: "execution", key: "CALC-9" }, imported: 1, warnings: [] });
      await vi.waitFor(() => expect(rebuildNow).toHaveBeenCalledOnce());
      await browser.pumpHost();
      expect(document.getElementById("publish-form")?.hidden).toBe(false);
      expect(document.querySelector<HTMLSelectElement>("#run-select")?.value).toBe("");
      expect(Array.from(document.querySelector<HTMLSelectElement>("#run-select")!.options)
        .map((option) => option.value)).toContain(next.id);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(true);

      const select = document.querySelector<HTMLSelectElement>("#run-select")!;
      let expectedRun = sealed;
      if (trigger === "run choice") {
        select.value = sealed.id;
        select.dispatchEvent(new browser.dom.window.Event("change", { bubbles: true }));
      } else if (trigger === "recorded run") {
        expectedRun = sealMappedRun(store, "Checkout completed after settlement");
      } else {
        expectedRun = next;
        document.getElementById("tab-publish")!.click();
      }
      await browser.flushInbound();
      expect(posts(panel, "model", "publish")).toHaveLength(1);
      rejectRebuild(new Error("Controlled board refresh failure"));
      await operation;
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(2));
      await browser.pumpHost();
      expect(select.value).toBe(expectedRun.id);
      expect(select.selectedOptions[0]?.textContent).toBe(`${new Date(expectedRun.createdAt).toLocaleString()} · Scenario`);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(false);
      expect(publish).toHaveBeenCalledOnce();
      const reopened = commands.runPublish();
      document.getElementById("cancel")!.click();
      await browser.flushInbound();
      await reopened;
      await browser.pumpHost();
      expect(document.getElementById("pane-mapping")?.hidden).toBe(false);
      expect(document.getElementById("publish-form")?.hidden).toBe(false);
    } finally {
      browser.dom.window.close();
    }
  });

  it.each([false, true])("waits for the board to regain focus before showing a completed run (visible: %s)", async (visible) => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const publish = vi.fn();
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, publish) });
    traceabilityCommands(mgr).openBoard();
    const panel = win.__webviewPanels[0]! as PublishPanel & {
      __revealCount: number;
      __setViewState(active: boolean, visible?: boolean): void;
    };
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    try {
      browser.dom.window.document.getElementById("tab-publish")!.click();
      await browser.flushInbound();
      await publishCommands(mgr).runPublish();
      const notices = info.mock.calls.length;
      panel.__setViewState(false, visible);
      const reveals = panel.__revealCount;
      const sealed = sealMappedRun(store, "Checkout completed in the editor");
      await browser.pumpHost();

      expect(posts(panel, "model", "publish")).toEqual([]);
      expect(panel.__revealCount).toBe(reveals);
      expect(publish).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledTimes(notices);

      panel.__setViewState(true);
      panel.__setViewState(true);
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();
      const document = browser.dom.window.document;
      expect(document.getElementById("publish-form")?.hidden).toBe(false);
      expect(document.querySelector<HTMLSelectElement>("#run-select")?.value).toBe(sealed.id);
      expect((document.getElementById("publish") as HTMLButtonElement).disabled).toBe(false);
      expect(info).toHaveBeenCalledTimes(notices);
      const operation = publishCommands(mgr).runPublish();
      document.getElementById("cancel")!.click();
      await browser.flushInbound();
      await operation;
    } finally {
      browser.dom.window.close();
    }
  });

  it("keeps the Mapping tab selected when a mapped run completes", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem() });
    traceabilityCommands(mgr).openBoard();
    const panel = win.__webviewPanels[0]!;
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    try {
      sealMappedRun(store, "Checkout completed while mapping");
      await browser.pumpHost();
      expect(browser.dom.window.document.getElementById("pane-mapping")?.hidden).toBe(false);
      expect(browser.dom.window.document.getElementById("pane-publish")?.hidden).toBe(true);
      expect(posts(panel, "model", "publish")).toEqual([]);
    } finally {
      browser.dom.window.close();
    }
  });

  it.each(["tab", "editor"])("preserves a move to another %s while the automatic Publish form prepares", async (destination) => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const publish = vi.fn();
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, publish) });
    traceabilityCommands(mgr).openBoard();
    const panel = win.__webviewPanels[0]! as PublishPanel & {
      __revealCount: number;
      __setViewState(active: boolean, visible?: boolean): void;
    };
    const browser = await connectBrowserClient(panel as unknown as StubPanel);
    let release!: (model: PublishAttachmentsModel) => void;
    const preparation = new Promise<PublishAttachmentsModel>((resolve) => {release = resolve;});
    try {
      browser.dom.window.document.getElementById("tab-publish")!.click();
      await browser.flushInbound();
      await publishCommands(mgr).runPublish();
      await browser.pumpHost();
      const commands = publishCommands(mgr);
      const attachments = vi.spyOn(commands as unknown as { buildPublishAttachments(): Promise<PublishAttachmentsModel> }, "buildPublishAttachments")
        .mockReturnValue(preparation);
      sealMappedRun(store, "Checkout prepared after navigation");
      await vi.waitFor(() => expect(attachments).toHaveBeenCalledOnce());
      await browser.pumpHost();
      if (destination === "tab") {
        browser.dom.window.document.getElementById("tab-mapping")!.click();
        await browser.flushInbound();
      } else {
        panel.__setViewState(false, true);
      }
      const reveals = panel.__revealCount;
      const activations = posts(panel, "activate", "shell").length;
      release({ available: false, suggestions: [], uploadLimitBytes: 0, evidenceStream: "evidence" });
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await browser.pumpHost();

      expect(panel.__revealCount).toBe(reveals);
      expect(posts(panel, "activate", "shell")).toHaveLength(activations);
      if (destination === "tab") {
        expect(browser.dom.window.document.getElementById("pane-mapping")?.hidden).toBe(false);
      }
      expect(publish).not.toHaveBeenCalled();
      const operation = commands.runPublish();
      panel.dispose();
      await operation;
    } finally {
      browser.dom.window.close();
    }
  });

  it("opens the board and presents the run model on the Publish tab", async () => {
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem() });

    const promise = publishCommands(mgr).runPublish();
    await flush();

    const panel = win.__webviewPanels[0]!;
    expect(panel.title).toBe("Coverage Board");
    await receive(panel, { type: "ready" });
    expect(posts(panel, "model", "publish")[0]).toBeDefined();

    // Cancel resolves the present so the flow (and its finally) unwinds.
    await receive(panel, { surface: "publish", type: "cancel" });
    await promise;
  });

  it("shows discovered report bundles with real sizes in the Publish form", async () => {
    vi.spyOn(AttachmentSpool.prototype, "supported", "get").mockReturnValue(true);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-report-suggestions-"));
    const report = path.join(root, "report.zip");
    fs.writeFileSync(report, "zip contents");
    const missing = path.join(root, "removed.zip");
    const findFiles = vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (glob) =>
      glob === "artifacts/*.zip"
        ? [vscode.Uri.file(report), vscode.Uri.file(missing)]
        : [vscode.Uri.file(report)]
    );
    const { store: credentials } = mapCredentialStore();
    await credentials.setJiraCredentials("acme.atlassian.net", "qa@example.com", "jira-token");
    vi.stubGlobal("fetch", async (url: string) => {
      expect(url).toBe("https://acme.atlassian.net/rest/api/3/attachment/meta");
      return new Response(JSON.stringify({ enabled: true, uploadLimit: 1024 }));
    });
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({
      runArtifactStore: store,
      config: configWith({
        "xray.siteUrl": "acme.atlassian.net",
        "xray.reportGlob": ["artifacts/*.zip", "playwright-report/*.zip"],
        "xray.attachTo": "both",
      }),
    }), {
      credentialStore: credentials,
      traceabilitySubsystem: connectedSubsystem(),
    });
    const operation = publishCommands(mgr).runPublish();

    try {
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      await receive(panel, { type: "ready" });
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      const model = posts(panel, "model", "publish")[0]?.["model"] as { attachments: PublishAttachmentsModel };
      expect(model.attachments).toMatchObject({
        available: true,
        uploadLimitBytes: 1024,
        evidenceStream: "both",
        suggestions: [{ path: report, name: "report.zip", size: 12 }],
      });
      expect(findFiles.mock.calls.map(([glob]) => glob)).toEqual(["artifacts/*.zip", "playwright-report/*.zip"]);
      await receive(panel, { surface: "publish", type: "cancel" });
      await operation;
    } finally {
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("closes Publish setup without probing Jira when the site changes during attachment credential lookup", async () => {
    vi.spyOn(AttachmentSpool.prototype, "supported", "get").mockReturnValue(true);
    const site = "north.atlassian.net";
    const values = { "xray.siteUrl": site };
    const { store: credentials } = mapCredentialStore();
    await credentials.setJiraCredentials(site, "qa@example.com", "fixture-token");
    vi.spyOn(credentials, "hasJiraCredentials").mockResolvedValue(true);
    const getJiraCredentials = credentials.getJiraCredentials.bind(credentials);
    const lookup = vi.spyOn(credentials, "getJiraCredentials").mockImplementation(async (host) => {
      const result = await getJiraCredentials(host);
      values["xray.siteUrl"] = "south.atlassian.net";
      return result;
    });
    const fetch = vi.fn(async () => Response.json({ enabled: true, uploadLimit: 1024 }));
    vi.stubGlobal("fetch", fetch);
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store, config: configWith(values) }), {
      credentialStore: credentials,
      traceabilitySubsystem: connectedSubsystem(),
    });
    const operation = publishCommands(mgr).runPublish();
    try {
      const panel = win.__webviewPanels[0]!;
      await receive(panel, { type: "ready" });
      await vi.waitFor(() => {
        expect(fetch.mock.calls.length + warn.mock.calls.length).toBeGreaterThan(0);
      });
      if (fetch.mock.calls.length) {
        await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
        await receive(panel, { surface: "publish", type: "cancel" });
      }
      await operation;
      expect(lookup).toHaveBeenCalledExactlyOnceWith(site);
      expect(fetch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("The Jira site changed"));
      expect(posts(panel, "model", "publish")).toEqual([]);
    } finally {
      mgr.dispose();
      credentials.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("explains missing Jira credentials in the Publish form without discovering report files", async () => {
    const findFiles = vi.spyOn(vscode.workspace, "findFiles");
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({
      runArtifactStore: store,
      config: configWith({ "xray.reportGlob": ["artifacts/*.zip"] }),
    }), { traceabilitySubsystem: connectedSubsystem() });
    const operation = publishCommands(mgr).runPublish();

    await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
    const model = posts(panel, "model", "publish")[0]?.["model"] as { attachments: PublishAttachmentsModel };
    expect(model.attachments).toMatchObject({
      available: false,
      reason: expect.stringContaining("Add Jira access"),
      suggestions: [],
    });
    expect(findFiles).not.toHaveBeenCalled();
    await receive(panel, { surface: "publish", type: "cancel" });
    await operation;
  });

  it("seeds the dialog's project keys from the sync config, the catalogue snapshot and the default key", async () => {
    const workspaceConfig = {
      get: (key: string, fallback: unknown) => {
        if (key === "xray.syncProjectKeys") { return ["calc", "shop"]; }
        return key === "xray.defaultProjectKey" ? " pay " : fallback;
      },
    } as unknown as vscode.WorkspaceConfiguration;
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store, config: ExtensionConfig.create(workspaceConfig, false) }), { traceabilitySubsystem: connectedSubsystem(["SHOP", "MATH"]) });

    const promise = publishCommands(mgr).runPublish();
    await flush();
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });

    const model = posts(panel, "model", "publish")[0] as unknown as {
      model: { knownProjectKeys: string[] };
    };
    expect(model.model.knownProjectKeys).toEqual(["CALC", "MATH", "PAY", "SHOP"]);

    await receive(panel, { surface: "publish", type: "cancel" });
    await promise;
  });

  // The run's only key is CALC-1, so a scope of SHOP is the sole source of a SHOP prefill and the
  // dropdown's CALC is the sole proof the derived key survived the override.
  const syncKeysConfig = (keys: string[]): ExtensionConfig =>
    ExtensionConfig.create(
      {
        get: (key: string, fallback: unknown) => (key === "xray.syncProjectKeys" ? keys : fallback),
      } as unknown as vscode.WorkspaceConfiguration,
      false
    );

  async function publishModel(mgr: CommandManager): Promise<{
    knownProjectKeys: string[];
    runs: Array<{ project: { value: string; fromDerivation: boolean; fromScope?: boolean } }>;
  }> {
    const promise = publishCommands(mgr).runPublish();
    await flush();
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    const posted = posts(panel, "model", "publish")[0] as unknown as {
      model: {
        knownProjectKeys: string[];
        runs: Array<{ project: { value: string; fromDerivation: boolean; fromScope?: boolean } }>;
      };
    };
    await receive(panel, { surface: "publish", type: "cancel" });
    await promise;
    return posted.model;
  }

  it("prefills the dialog from the board's persisted scope, keeping the derived key in the dropdown", async () => {
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store, config: syncKeysConfig(["shop"]) }), { traceabilitySubsystem: connectedSubsystem([], scopedTo("SHOP")) });

    const model = await publishModel(mgr);

    expect(model.runs[0]!.project).toEqual({ value: "SHOP", fromDerivation: false, fromScope: true });
    expect(model.knownProjectKeys).toContain("CALC");
  });

  it("falls back to the derived prefill when the persisted scope is no longer a known project", async () => {
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store, config: syncKeysConfig(["shop"]) }), { traceabilitySubsystem: connectedSubsystem([], scopedTo("PAY")) });

    const model = await publishModel(mgr);

    expect(model.runs[0]!.project).toEqual({ value: "CALC", fromDerivation: true });
  });

  it("leaves the prefill on the run's derived key when the board has no scope store", async () => {
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem() });

    const model = await publishModel(mgr);

    expect(model.runs[0]!.project).toEqual({ value: "CALC", fromDerivation: true });
  });

  const CONFIRM = {
    type: "confirm",
    runId: "run-1",
    request: { mode: "create-new", project: "CALC", summary: "Nightly" },
    attachments: [] as string[],
  };

  it.each([
    { replace: false, storage: true, supported: true }, { replace: true, storage: true, supported: true },
    { replace: false, storage: true, supported: false }, { replace: false, storage: false, supported: true },
  ])("routes only accepted evidence to Jira (replace: $replace, workspace storage: $storage, supported: $supported)", async ({ replace, storage, supported }) => {
    if (!supported) {vi.spyOn(AttachmentSpool.prototype, "supported", "get").mockReturnValue(false);}
    const featurePath = writeTempFeature("Feature: Orders\nScenario: Confirm\n Given the order\n");
    const root = path.dirname(featurePath);
    const shot = path.join(root, "shot.png");
    fs.writeFileSync(shot, "captured");
    const details = [{ featurePath, lineNumber: 2, scenarioName: "Confirm", status: "passed" as const,
      attachmentPaths: [shot], steps: [{ title: "Given the order", status: "passed" as const, durationMs: 5 }] }];
    const builder = new ArtifactBuilder({ kind: "all-mapped" }, (scenario) => ({ scenario, testKey: "CALC-1" }));
    builder.addShard({ workingDir: root, workspaceRoot: root, details, command: "test", exitCode: 0, success: true,
      fileVersions: await captureFileVersions(details, root) });
    const run = builder.seal("complete");
    const stale = { ...run.results[0]!, scenario: { ...run.results[0]!.scenario, line: 12, name: "Deleted" },
      testKey: "CALC-2", outcome: "failed" as const, evidenceRefs: ["deleted.png"] };
    const site = "acme.atlassian.net";
    const store = new RunArtifactStore(memento(), Logger.create());
    store.append({ ...run, results: [stale, ...run.results] });
    const context = makeContext({ runArtifactStore: store, attachmentSpoolRoot: path.join(root, "storage"),
      config: configWith({ "xray.siteUrl": site, "xray.attachTo": "both" }) });
    const ledgerState = memento();
    const ledger = new PublishLedger(ledgerState, context.logger);
    const { store: credentials } = mapCredentialStore();
    await credentials.setJiraCredentials(site, "qa@example.com", "token");
    const posted: string[] = [];
    const publishing = createXrayResultPublishing({
      transport: {
        postJson: vi.fn(),
        postMultipart: async (_path, parts) => {
          posted.push(parts.results);
          if (replace) {await fs.promises.writeFile(shot, "next run");}
          return { ok: true, status: 200, body: { key: "CALC-100" } };
        },
      },
      resolveTestContainer: vi.fn(), site: () => site, jiraCredentials: () => credentials.getJiraCredentials(site),
      createStepResolver: () => makeFeatureStepResolver(context.featureParser), workspaceRootFor: () => root,
      attachTo: () => "both", executionIssueType: () => "Test Execution", logger: context.logger,
      resolveIssueType: () => Promise.resolve({ kind: "resolved", name: "Test Execution" }),
    });
    const subsystem = connectedSubsystem();
    const manager = makeCommandManager(context, {
      publishLedger: ledger,
      credentialStore: credentials,
      traceabilitySubsystem: {
        ...subsystem,
        getActiveAdapter: () => ({ ...subsystem.getActiveAdapter(), resultPublishing: publishing }),
        rebuildNow: () => Promise.resolve(),
      } as unknown as TraceabilitySubsystem,
    });
    manager.registerCommands({
      subscriptions: [], extensionUri: vscode.Uri.file("/extension"), globalStorageUri: vscode.Uri.file(path.join(root, "global")),
      storageUri: storage ? vscode.Uri.file(path.join(root, "storage")) : undefined,
    } as unknown as vscode.ExtensionContext);
    const warnings = vi.spyOn(vscode.window, "showWarningMessage");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const uploaded: string[] = [];
    const checkpoints: unknown[] = [];
    const beforeCopy: unknown[] = [];
    const realSeal = AttachmentSpool.prototype.seal;
    const seal = vi.spyOn(AttachmentSpool.prototype, "seal").mockImplementation(function (this: AttachmentSpool, ...args) {
      beforeCopy.push(new PublishLedger(ledgerState, context.logger).find(run.id, site));
      return realSeal.call(this, ...args);
    });
    const jira = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 1024 });}
      checkpoints.push(new PublishLedger(ledgerState, context.logger).find(run.id, site));
      const file = (await new Response(init.body, { headers: new Headers(init.headers) }).formData()).get("file") as File;
      uploaded.push(await file.text());
      return Response.json([{ id: "1", filename: file.name, size: file.size }]);
    });
    vi.stubGlobal("fetch", jira);
    const operation = publishCommands(manager).runPublish();
    try {
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      await receive(panel, { type: "ready" });
      await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
      await receive(panel, { surface: "publish", ...CONFIRM, runId: run.id });
      await operation;
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain(Buffer.from("captured").toString("base64"));
      expect(posted[0]).not.toContain("CALC-2");
      expect(ledger.find(run.id, site)).toMatchObject({
        executionRef: "CALC-100", passed: 1, failed: 0, total: 1, pendingAttachments: [],
      });
      if (storage && supported && process.platform !== "win32") {
        expect(beforeCopy).toMatchObject([{ executionRef: "CALC-100", pendingAttachments: [], unpreparedEvidence: 1 }]);
        const after = new PublishLedger(ledgerState, context.logger).find(run.id, site);
        expect(after).toMatchObject({ unpreparedEvidence: replace ? 1 : 0, pendingAttachments: [] });
        if (!replace) {expect(after?.inFlightAttachments).toEqual([]);}
      }
      if (!storage) {
        expect(jira).not.toHaveBeenCalled();
        expect(seal).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining("Workspace attachment storage is unavailable"));
        expect(info.mock.calls.flat().join(" ")).not.toContain("file attached");
      }
      if (!storage || !supported || process.platform === "win32") {
        expect(uploaded).toEqual([]);
      } else if (replace) {
        expect(uploaded).toEqual([]);
        expect([...warnings.mock.calls, ...info.mock.calls].flat().join(" ")).toContain("shot.png changed");
      } else {
        expect(checkpoints).toMatchObject([{ executionRef: "CALC-100", pendingAttachments: [],
          inFlightAttachments: [{ name: "shot.png" }] }]);
        expect(uploaded).toEqual(["captured"]);
      }
    } finally {
      win.__resetWebviewPanels();
      await operation;
      manager.dispose();
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("admits one command-level publish across distinct entry points, then permits the next", async () => {
    let releaseImport: (() => void) | undefined;
    let imports = 0;
    const publish = vi.fn(() => {
      imports += 1;
      if (imports > 1) {
        return Promise.resolve({ ref: { kind: "execution" as const, key: "XNP-2" }, imported: 1, warnings: [] });
      }
      return new Promise<unknown>((resolve) => {
        releaseImport = () => resolve({ ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [] });
      });
    });
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), {
      publishLedger: new PublishLedger(memento(), Logger.create()),
      traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, publish),
    });
    const commands = publishCommands(mgr);

    const first = commands.runPublish();
    await flush();
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await vi.waitFor(() => {
      expect(posts(panel, "model", "publish")).toHaveLength(1);
    });
    const syncEnabled = (): boolean => (
      posts(panel, "render", "board").at(-1)?.["syncVerb"] as { enabled: boolean }
    ).enabled;
    expect(syncEnabled()).toBe(true);
    await receive(panel, { surface: "publish", ...CONFIRM });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(syncEnabled()).toBe(false);
    const modelCount = posts(panel, "model", "publish").length;

    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await traceabilityCommands(mgr).syncTraceability();
    expect(info).toHaveBeenCalledWith(expect.stringContaining("before syncing"));
    await commands.runPublish("another-run");
    expect(info).toHaveBeenCalledWith(expect.stringContaining("saved locally"));
    const joined = commands.publishLastRun();
    expect(joined).toBe(first);
    await flush();
    expect(win.__webviewPanels).toHaveLength(1);
    expect(posts(panel, "model", "publish")).toHaveLength(modelCount);
    expect(publish).toHaveBeenCalledOnce();

    releaseImport!();
    await Promise.all([first, joined]);
    expect(syncEnabled()).toBe(true);

    const later = commands.publishLastRun();
    await vi.waitFor(() => {
      expect(posts(panel, "model", "publish")).toHaveLength(modelCount + 1);
    });
    await receive(panel, { surface: "publish", ...CONFIRM });
    await later;
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("keeps Sync disabled for the full admitted pending-attachment upload", async () => {
    let release!: () => void;
    const upload = new Promise<{ remaining: number }>((resolve) => {
      release = () => resolve({ remaining: 0 });
    });
    const mgr = makeCommandManager(makeContext(), { traceabilitySubsystem: connectedSubsystem() });
    const commands = publishCommands(mgr);
    const attach = vi.spyOn(
      commands as unknown as {
        attachPendingForRun(runId: string, site: string): Promise<{ remaining: number }>;
      },
      "attachPendingForRun"
    ).mockReturnValue(upload);
    BoardPanel.open(traceabilityBoardDeps(mgr));
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });

    const pending = commands.publishDelegate().attachPending("run-1");
    const syncEnabled = (): boolean => (
      posts(panel, "render", "board").at(-1)?.["syncVerb"] as { enabled: boolean }
    ).enabled;
    expect(syncEnabled()).toBe(false);
    expect(attach).toHaveBeenCalledOnce();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs and ledger" as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await commands.clearLocalRunHistory();
    expect(info).toHaveBeenCalledExactlyOnceWith(
      "Wait for the current board operation to finish before clearing local run history."
    );

    release();
    await pending;

    expect(syncEnabled()).toBe(true);
  });

  it("retires command-level admission after a failed publish is cancelled", async () => {
    let imports = 0;
    const publish = vi.fn(() => {
      imports += 1;
      return imports === 1
        ? Promise.reject(new Error("HTTP 400"))
        : Promise.resolve({ ref: { kind: "execution" as const, key: "XNP-2" }, imported: 1, warnings: [] });
    });
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), {
      publishLedger: new PublishLedger(memento(), Logger.create()),
      traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, publish),
    });
    const commands = publishCommands(mgr);

    const failed = commands.runPublish();
    await flush();
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await vi.waitFor(() => {
      expect(posts(panel, "model", "publish")).toHaveLength(1);
    });
    await receive(panel, { surface: "publish", ...CONFIRM });
    await vi.waitFor(() => {
      expect(posts(panel, "retry", "publish")).toHaveLength(1);
    });
    await receive(panel, { surface: "publish", type: "cancel" });
    await failed;

    const later = commands.publishLastRun();
    const modelCount = posts(panel, "model", "publish").length;
    await vi.waitFor(() => {
      expect(posts(panel, "model", "publish")).toHaveLength(modelCount + 1);
    });
    await receive(panel, { surface: "publish", ...CONFIRM });
    await later;
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("retires command-level admission when setup rejects", async () => {
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const connected = connectedSubsystem();
    const adapter = connected.getActiveAdapter();
    let rejectSetup = true;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), {
      traceabilitySubsystem: {
        ...connected,
        getActiveAdapter: () => {
          if (rejectSetup) {
            rejectSetup = false;
            throw new Error("adapter unavailable");
          }
          return adapter;
        },
      } as TraceabilitySubsystem,
    });
    const commands = publishCommands(mgr);

    await expect(commands.runPublish()).rejects.toThrow("adapter unavailable");

    const later = commands.publishLastRun();
    await flush();
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
    await receive(panel, { surface: "publish", type: "cancel" });
    await expect(later).resolves.toBeUndefined();
  });

  // One publish driven to completion: open the dialog and answer it with each reply in turn (a failed
  // import leaves the dialog live on the picked run, so its retry takes an answer of its own), then report
  // the tabs the shell was told to activate and how many board rebuilds the flow forced.
  async function publishOnce(
    replies: Array<Record<string, unknown>>,
    over: {
      publish?: () => Promise<unknown>;
      config?: ExtensionConfig;
      rebuild?: () => Promise<void>;
      attachments?: PublishAttachmentsModel;
      ledger?: PublishLedger;
      signal?: AbortSignal;
    } = {}
  ): Promise<{ tabs: Array<string | undefined>; rebuilds: number; retryOffers: number }> {
    let rebuilds = 0;
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store, ...(over.config ? { config: over.config } : {}) }), {
      publishLedger: over.ledger ?? new PublishLedger(memento(), Logger.create()),
      traceabilitySubsystem: {
        ...connectedSubsystem([], NO_PROJECT_SCOPE, over.publish),
        rebuildNow: () => {
          rebuilds += 1;
          return over.rebuild?.() ?? Promise.resolve();
        },
      } as unknown as TraceabilitySubsystem,
    });
    const commands = publishCommands(mgr);
    if (over.attachments !== undefined) {
      vi.spyOn(
        commands as unknown as { buildPublishAttachments: () => Promise<PublishAttachmentsModel> },
        "buildPublishAttachments"
      ).mockResolvedValue(over.attachments);
    }

    let settled = false;
    const promise = commands.runPublish(undefined, over.signal).finally(() => {settled = true;});
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
    const retryOffers = (): number => posts(panel, "retry", "publish").length;
    for (const [index, reply] of replies.entries()) {
      if (index > 0) {
        await vi.waitFor(() => expect(settled || retryOffers() >= index).toBe(true));
        if (settled) {break;}
      }
      await receive(panel, { surface: "publish", type: String(reply["type"]), ...reply });
    }
    await expect(promise).resolves.toBeUndefined();
    return { tabs: posts(panel, "activate", "shell").map((message) => message.tab), rebuilds, retryOffers: retryOffers() };
  }

  interface XrayImportRig {
    teardown: () => void;
    stored: () => LedgerEntry | undefined;
    manager: CommandManager;
    refocusBoard: () => void;
    executionsTab: () => unknown;
  }

  // The production path from the form to the wire: Xray adapter, registry boundary, commands, and a ledger
  // over storage a reload can read back. Only the network is replaced.
  async function publishThroughXray(
    respond: (rig: XrayImportRig, init: RequestInit | undefined) => Response | Promise<Response>,
    { storage = memento(), confirms = 1, drivePublish }: {
      storage?: ReturnType<typeof memento>;
      confirms?: number;
      drivePublish?: (panel: PublishPanel, operation: Promise<void>) => Promise<void>;
    } = {}
  ) {
    const site = "acme.atlassian.net";
    const featurePath = writeTempFeature("Feature: Checkout\n\nScenario: a\n  Given a completed checkout\n");
    const context = makeContext({ config: configWith({ "xray.siteUrl": site }) });
    const store = new RunArtifactStore(memento(), context.logger);
    const run = publishableArtifact();
    store.append({ ...run, results: [{ ...run.results[0]!, scenario: { filePath: featurePath, line: 3, name: "a", kind: "scenario" } }] });
    const { store: credentials } = mapCredentialStore();
    await credentials.setCredentials(site, "client", "secret");
    const registry = new TraceabilityAdapterRegistry();
    registry.register(createXrayAdapterFactory(
      credentials,
      () => Promise.resolve(connected(site)),
      memento(),
      { createStepResolver: () => makeFeatureStepResolver(context.featureParser), workspaceRootFor: () => path.dirname(featurePath) },
      trustedWorkspace()
    ));
    const adapter = (await registry.activate("xray", { config: context.config, logger: context.logger }))!;
    let active: TraceabilityAdapter | undefined = adapter;
    const teardown = (): void => {
      active = undefined;
      Promise.resolve(adapter.dispose?.()).catch(() => undefined);
    };
    const reload = (): PublishLedger => new PublishLedger(storage, Logger.create());
    const ledger = reload();
    const snapshotChanged = new vscode.EventEmitter<void>();
    const manager = makeCommandManager({ ...context, runArtifactStore: store }, {
      publishLedger: ledger,
      credentialStore: credentials,
      traceabilitySubsystem: {
        ...connectedSubsystem(),
        getActiveAdapter: () => active,
        rebuildNow: () => Promise.resolve(),
        onDidChangeSnapshot: snapshotChanged.event,
      } as unknown as TraceabilitySubsystem,
    });
    const refocusBoard = (): void => {
      win.__webviewPanels[0]!.__setViewState(false);
      win.__webviewPanels[0]!.__setViewState(true);
    };
    const executionsTab = (): unknown => {
      snapshotChanged.fire();
      return posts(win.__webviewPanels[0]!, "render", "board").at(-1)!["executions"];
    };
    const imports = vi.fn((init: RequestInit | undefined) => respond({
      teardown, stored: () => reload().find("run-1", site), manager, refocusBoard, executionsTab,
    }, init));
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/authenticate")) {return Response.json("test.jwt.token");}
      if (url.endsWith("/import/execution/cucumber/multipart") || url.endsWith("/import/execution")) {
        const response = await imports(init);
        init?.signal?.throwIfAborted();
        return response;
      }
      throw new Error(`Unexpected remote request: ${url}`);
    });
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const logged = vi.spyOn(context.logger, "error");
    const auditCompleted = vi.spyOn(context.logger, "info");
    const auditFailed = vi.spyOn(context.logger, "warn");
    const operation = publishCommands(manager).runPublish();
    try {
      await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
      const panel = win.__webviewPanels[0]!;
      const retries = (): ReturnType<typeof posts> => posts(panel, "retry", "publish");
      if (drivePublish) {
        await drivePublish(panel, operation);
      } else {
        await receive(panel, { type: "ready" });
        await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
        for (let confirmed = 1; confirmed <= confirms; confirmed += 1) {
          await receive(panel, { surface: "publish", ...CONFIRM });
          await Promise.race([
            operation,
            vi.waitFor(() => expect(retries()).toHaveLength(confirmed), { timeout: 5_000 }),
          ]);
        }
        if (retries().length > 0) {await receive(panel, { surface: "publish", type: "cancel" });}
      }
      await operation;
      return {
        imports, info, warning, error, logged, auditCompleted, auditFailed,
        retryOffers: retries().length, store, entries: reload().entriesForSite(site),
        offeredRuns: retries().at(-1)?.["runs"], executions: executionsTab(),
      };
    } finally {
      win.__resetWebviewPanels();
      await operation;
      await adapter.dispose?.();
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(path.dirname(featurePath), { recursive: true, force: true });
    }
  }

  it("shows and logs Xray's own reason when an import is refused, leaving no ledger entry", async () => {
    let duringImport: LedgerEntry | undefined;
    const { error, logged, retryOffers, entries } = await publishThroughXray(({ stored }) => {
      duringImport = stored();
      return Response.json({ error: "Project CALC is not permitted" }, { status: 400 });
    });

    expect(error).toHaveBeenCalledWith("Publish failed: Project CALC is not permitted");
    expect(logged).toHaveBeenCalledWith("Publish failed", { status: 400, message: "Project CALC is not permitted" });
    expect(duringImport).toMatchObject({ kind: "outcome-unknown", mode: "create-new" });
    expect(retryOffers).toBe(1);
    expect(entries).toEqual([]);
  });

  it.each(["readable", "broken"])("reports a refused import with a %s 429 body and records nothing", async (body) => {
    const { imports, error, warning, auditCompleted, auditFailed, retryOffers, entries } = await publishThroughXray(() =>
      new Response(body === "readable" ? "slow down" : new ReadableStream({
        pull(stream) {stream.error(new Error("Xray closed the response stream"));},
      }), { status: 429, headers: { "Retry-After": "127" } }));

    expect(imports).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      "Publish failed: Xray refused the write because of rate limiting (HTTP 429): try again in 3 minutes.");
    expect(warning).not.toHaveBeenCalled();
    expect(auditFailed).toHaveBeenCalledWith("Remote operation failed", expect.objectContaining({
      operation: "xray.execution.import-cucumber", attempt: 1, outcomeCertainty: "failed",
    }));
    expect(auditCompleted).not.toHaveBeenCalledWith("Remote operation completed", expect.objectContaining({
      operation: "xray.execution.import-cucumber",
    }));
    expect(retryOffers).toBe(1);
    expect(entries).toEqual([]);
  });

  it("shows Xray's wait and settles Publish when the user cancels a refused append", async () => {
    const now = Date.UTC(2026, 6, 22, 9);
    vi.spyOn(Date, "now").mockReturnValue(now);
    let cancel!: () => Promise<void>;
    let cancelledBeforeBodyError = false;
    const { imports, info, error, warning, auditFailed, retryOffers, entries } = await publishThroughXray(
      (_rig, init) => new Response(new ReadableStream({
        async pull(body) {
          await cancel();
          cancelledBeforeBodyError = init?.signal?.aborted === true;
          body.error(new Error("Cancelled Xray response read"));
        },
      }, { highWaterMark: 0 }), {
        status: 429, headers: { "Retry-After": new Date(now + 241_000).toUTCString() },
      }),
      { drivePublish: async (panel, operation) => {
        const browser = await connectBrowserClient(panel as unknown as StubPanel);
        const document = browser.dom.window.document;
        const button = (id: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`#${id}`)!;
        try {
          await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
          await browser.pumpHost();
          cancel = async () => {
            await browser.pumpHost();
            expect(button("cancel").textContent).toBe("Cancel publish");
            button("cancel").click();
            await browser.flushInbound();
          };
          document.querySelector<HTMLInputElement>("#mode-append")!.click();
          document.querySelector<HTMLInputElement>("#execution")!.value = "CALC-240";
          button("publish").click();
          await browser.flushInbound();
          await operation;
          await browser.pumpHost();
          expect(document.getElementById("publish-idle")?.hidden).toBe(false);
          expect(button("publish").disabled).toBe(true);
        } finally {
          browser.dom.window.close();
        }
      } },
    );

    expect(imports).toHaveBeenCalledOnce();
    expect(JSON.parse(String(imports.mock.calls[0]![0]?.body))).toMatchObject({
      testExecutionKey: "CALC-240", tests: [{ testKey: "CALC-1", status: "PASSED" }],
    });
    expect(cancelledBeforeBodyError).toBe(true);
    expect(error).toHaveBeenCalledWith(
      "Publish failed: Xray refused the write because of rate limiting (HTTP 429): try again in 5 minutes.");
    expect(info).not.toHaveBeenCalledWith("Publish cancelled.");
    expect(warning).not.toHaveBeenCalled();
    expect(auditFailed).toHaveBeenCalledWith("Remote operation failed", expect.objectContaining({
      operation: "xray.execution.import-json", attempt: 1, outcomeCertainty: "failed",
    }));
    expect(retryOffers).toBe(0);
    expect(entries).toEqual([]);
  });

  it("holds a durable unknown outcome while the import is in flight and replaces it once it lands", async () => {
    let duringImport: LedgerEntry | undefined;
    const { entries, imports, info, auditCompleted } = await publishThroughXray(({ stored }) => {
      duringImport = stored();
      return Response.json({ key: "CALC-100", id: "2100" });
    });

    expect(imports).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith("CALC-100 created: 1 result imported", "Open in Jira");
    expect(auditCompleted).toHaveBeenCalledWith("Remote operation completed", expect.objectContaining({
      operation: "xray.execution.import-cucumber", attempt: 1, outcomeCertainty: "confirmed",
    }));
    expect(duringImport).toMatchObject({ kind: "outcome-unknown", artifactId: "run-1", pendingAttachments: [] });
    expect(entries).toMatchObject([{ executionRef: "CALC-100", publicationId: duringImport!.publicationId }]);
    expect(entries[0]).not.toHaveProperty("kind");
  });

  it("sends nothing when the recovery record cannot be saved before the import", async () => {
    const storage = memento();
    vi.spyOn(storage, "update").mockRejectedValue(new Error("disk full"));
    const { imports, error, retryOffers } = await publishThroughXray(() => Response.json({ key: "CALC-100" }), { storage });

    expect(imports).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Publish failed: Nothing was published.*disk full/));
    expect(retryOffers).toBe(1);
  });

  it("confirms an import whose response names no key", async () => {
    const { info, error, retryOffers, entries } = await publishThroughXray(() =>
      Response.json({ self: "https://acme.atlassian.net/rest/api/2/issue/2100" }));

    expect(info).toHaveBeenCalledWith(expect.stringContaining("created an execution with no key: 1 result imported"));
    expect(error).not.toHaveBeenCalled();
    expect(retryOffers).toBe(0);
    expect(entries).toMatchObject([{ executionRef: "" }]);
  });

  it("reports an unknown outcome when a settings change aborts the import in flight", async () => {
    const { imports, info, warning, error, retryOffers, entries, executions } = await publishThroughXray(({ teardown }) => {
      teardown();
      return Response.json({ key: "CALC-100", id: "2100" });
    });

    expect(imports).toHaveBeenCalledOnce();
    expect(entries).toMatchObject([{ kind: "outcome-unknown", artifactId: "run-1" }]);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(
      new RegExp(`^Publish outcome unknown: .*Check the remote service before retrying\\. Operation ID ${entries[0]!.operationId}\\.$`)
    ));
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(retryOffers).toBe(0);
    expect(executions).toMatchObject([{ keyLabel: "Possibly succeeded" }]);
  });

  it("never presents a refused publish as possibly succeeded, even when the board is refocused mid-import", async () => {
    let duringImport: unknown;
    const { offeredRuns, executions, entries } = await publishThroughXray(({ refocusBoard, executionsTab }) => {
      refocusBoard();
      duringImport = executionsTab();
      return Response.json({ error: "Project CALC is not permitted" }, { status: 400 });
    });

    expect(duringImport).toEqual([]);
    expect(offeredRuns).toEqual([expect.objectContaining({ id: "run-1" })]);
    expect((offeredRuns as Array<{ republish?: unknown }>)[0]!.republish).toBeUndefined();
    expect(executions).toEqual([]);
    expect(entries).toEqual([]);
  });

  // A ledger at its cap whose two oldest entries still hold a pending file.
  const fullHistory = (): LedgerEntry[] => Array.from({ length: 50 }, (_, index) => ({
    artifactId: `old-${index}`, executionRef: `CALC-${index + 1}`, site: "acme.atlassian.net", account: "client",
    publishedAt: 1_000 - index,
    pendingAttachments: index < 48 ? [] : [{
      ref: `000000${index}-0000-4000-8000-000000000000`, name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1,
    }],
  }));

  it("keeps all fifty entries and their pending files through two refused imports", async () => {
    const storage = memento();
    const history = fullHistory();
    await storage.update("specwright.publishLedger", history);
    const discard = vi.spyOn(AttachmentSpool.prototype, "discard");

    const { imports, retryOffers, entries } = await publishThroughXray(
      () => Response.json({ error: "Project CALC is not permitted" }, { status: 400 }),
      { storage, confirms: 2 }
    );

    expect(imports).toHaveBeenCalledTimes(2);
    expect(retryOffers).toBe(2);
    expect(entries).toEqual(history);
    expect(discard.mock.calls.flatMap(([snapshots]) => snapshots)).toEqual([]);
  });

  it("loses only the oldest entry when an execution is created during an import that is then refused", async () => {
    const storage = memento();
    const history = fullHistory();
    await storage.update("specwright.publishLedger", history);
    const discard = vi.spyOn(AttachmentSpool.prototype, "discard");

    const { entries } = await publishThroughXray(async ({ manager }) => {
      await (traceabilityCommands(manager) as unknown as {
        recordCreatedExecution(key: string, summary: string, site: string): Promise<void>;
      }).recordCreatedExecution("CALC-900", "Nightly", "acme.atlassian.net");
      return Response.json({ error: "Project CALC is not permitted" }, { status: 400 });
    }, { storage });

    expect(entries).toEqual([expect.objectContaining({ executionRef: "CALC-900" }), ...history.slice(0, 49)]);
    expect(discard.mock.calls.flatMap(([snapshots]) => snapshots)).toEqual(history[49]!.pendingAttachments);
  });

  it("says so when the record of a refused import cannot be cleared", async () => {
    const storage = memento();
    const save = storage.update.bind(storage);
    vi.spyOn(storage, "update").mockRejectedValue(new Error("disk full")).mockImplementationOnce(save);

    const { warning, error, logged, retryOffers, offeredRuns, executions, entries } = await publishThroughXray(
      ({ refocusBoard }) => {
        refocusBoard();
        return Response.json({ error: "Project CALC is not permitted" }, { status: 400 });
      },
      { storage }
    );

    expect(error).toHaveBeenCalledWith("Publish failed: Project CALC is not permitted");
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "Nothing was published, but the recovery record could not be cleared. After a reload this run may show as possibly succeeded."
    );
    expect(logged).toHaveBeenCalledWith("Failed to clear the record of a refused publish", {
      artifactId: "run-1", message: expect.stringContaining("disk full"),
    });
    expect(retryOffers).toBe(1);
    expect((offeredRuns as Array<{ republish?: unknown }>)[0]!.republish).toBeUndefined();
    expect(executions).toEqual([]);
    expect(entries).toMatchObject([{ kind: "outcome-unknown" }]);
  });

  it("refuses to clear local history while an import is in flight, then clears it afterwards", async () => {
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs and ledger" as never);
    let commands: TraceabilityPublishCommands | undefined;
    const { info, store, entries } = await publishThroughXray(async ({ manager }) => {
      commands = publishCommands(manager);
      await commands.clearLocalRunHistory();
      return Response.json({ key: "CALC-100", id: "2100" });
    });

    expect(info).toHaveBeenCalledWith("Wait for the current board operation to finish before clearing local run history.");
    expect(store.list()).toHaveLength(1);
    expect(entries).toMatchObject([{ executionRef: "CALC-100" }]);

    await commands!.clearLocalRunHistory();
    expect(store.list()).toEqual([]);
  });

  // The settle leaves the Publish tab on its idle hint, so a publish that landed has to hand the user the
  // row it just created: rebuild the board first, then bring the Executions tab forward.
  it("rebuilds the board and shows the Executions tab after a successful publish", async () => {
    const { tabs, rebuilds } = await publishOnce([CONFIRM]);

    expect(rebuilds).toBe(1);
    expect(tabs.at(-1)).toBe("executions");
  });

  it("keeps the confirmed execution on the original site when the site changes before the success toast", async () => {
    const north = "north.atlassian.net";
    const values = { "xray.siteUrl": north };
    const ledger = new PublishLedger(memento(), Logger.create());
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { tabs } = await publishOnce([CONFIRM], {
      config: configWith(values), ledger,
      publish: async () => {
        values["xray.siteUrl"] = "south.atlassian.net";
        return { ref: { kind: "execution", key: "XNP-9" }, imported: 1, warnings: [] };
      },
    });
    expect(ledger.find("run-1", north)?.executionRef).toBe("XNP-9");
    expect(ledger.find("run-1", values["xray.siteUrl"])).toBeUndefined();
    expect(info).toHaveBeenCalledWith(expect.stringContaining("XNP-9"));
    expect(tabs).not.toContain("executions");
  });

  it("reports a failed recovery save without offering to resend the confirmed import", async () => {
    const storage = memento();
    const save = storage.update.bind(storage);
    vi.spyOn(storage, "update").mockRejectedValue(new Error("disk full")).mockImplementationOnce(save);
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { retryOffers } = await publishOnce([CONFIRM], { ledger: new PublishLedger(storage, Logger.create()) });
    expect(new PublishLedger(storage, Logger.create()).find("run-1", "")?.kind).toBe("outcome-unknown");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("recovery state was not saved"));
    expect(retryOffers).toBe(0);
  });

  // A partial upload still landed the import, so the row is real and the board must carry it. The tab
  // stays put: the warning toast owns the retry.
  it("rebuilds the board but stays off the Executions tab when attachments partly fail", async () => {
    const evidence = path.join("/tmp/specwright-command-tests", "evidence.png");
    vi.spyOn(AttachmentSpool.prototype, "seal").mockResolvedValue([{
      ref: "00000001-0000-4000-8000-000000000000",
      name: "evidence.png",
      size: 8,
      sha256: "a".repeat(64),
      createdAt: 1,
    }]);
    const { tabs, rebuilds } = await publishOnce([{ ...CONFIRM, attachments: [evidence] }], {
      attachments: {
        available: true,
        suggestions: [{ path: evidence, name: "evidence.png", size: 8 }],
        uploadLimitBytes: 1_024,
        evidenceStream: "evidence",
      },
    });

    expect(rebuilds).toBe(1);
    expect(tabs).not.toContain("executions");
  });

  it("records a pending attachment when cancellation follows a landed import", async () => {
    const evidence = path.join("/tmp/specwright-command-tests", "evidence.png");
    const snapshot = {
      ref: "00000001-0000-4000-8000-000000000000",
      name: "evidence.png", size: 8, sha256: "a".repeat(64), createdAt: 1,
    };
    vi.spyOn(AttachmentSpool.prototype, "seal").mockResolvedValue([snapshot]);
    const signal = new AbortController();
    const ledger = new PublishLedger(memento(), Logger.create());
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const publish = vi.fn(async () => {
      signal.abort(new Error("The board closed after import"));
      return { ref: { kind: "execution" as const, key: "XNP-1" }, imported: 1, warnings: [] };
    });

    await publishOnce([{ ...CONFIRM, attachments: [evidence] }], {
      signal: signal.signal, ledger, publish,
      attachments: {
        available: true,
        suggestions: [{ path: evidence, name: "evidence.png", size: 8 }],
        uploadLimitBytes: 1_024,
        evidenceStream: "evidence",
      },
    });

    expect(publish).toHaveBeenCalledOnce();
    expect(ledger.find("run-1", "")?.pendingAttachments).toEqual([snapshot]);
    expect(info.mock.calls.map((call) => String(call[0])).join("\n"))
      .toContain("Publish cancelled · 1 attachment pending");
  });

  it("reports the confirmed import and counts evidence left unsealed when preparation is cancelled", async () => {
    const controller = new AbortController();
    const ledger = new PublishLedger(memento(), Logger.create());
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const evidence = ["/ws/first.zip", "/ws/second.zip"];
    const seal = vi.spyOn(AttachmentSpool.prototype, "seal").mockImplementation(() => {
      controller.abort(new Error("Cancelled during evidence preparation"));
      return Promise.reject(controller.signal.reason);
    });

    await publishOnce([CONFIRM], {
      signal: controller.signal, ledger,
      publish: () => Promise.resolve({
        ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [], issueEvidenceFiles: evidence,
      }),
      attachments: { available: true, suggestions: [], uploadLimitBytes: 1024, evidenceStream: "issue" },
    });

    expect(seal.mock.calls.map(([files]) => files)).toEqual([[evidence[0]]]);
    expect(ledger.find("run-1", "")).toMatchObject({ executionRef: "XNP-1", pendingAttachments: [], unpreparedEvidence: 2 });
    const toast = info.mock.calls.at(-1)?.[0];
    expect(toast).toContain("XNP-1");
    expect(toast).toContain("Skipped 2 Jira evidence files because attachment preparation was cancelled.");
  });

  // A failed import keeps the dialog on the run the user picked, so the flow ends only once they answer
  // the retry; cancelling it settles the tab with nothing rebuilt.
  it("neither rebuilds nor switches tabs when the publish fails", async () => {
    const { tabs, rebuilds } = await publishOnce([CONFIRM, { type: "cancel" }], {
      publish: () => Promise.reject(new Error("HTTP 400")),
    });

    expect(rebuilds).toBe(0);
    expect(tabs).not.toContain("executions");
  });

  it.each([
    { status: 400, detail: "Project CALC is not permitted", toast: "Publish failed: Project CALC is not permitted" },
    { status: 503, detail: undefined, toast: "Publish failed: HTTP 503" },
  ])("shows the tracker import error without claiming a published run (HTTP $status)", async ({ status, detail, toast }) => {
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { rebuilds } = await publishOnce([CONFIRM, { type: "cancel" }], {
      publish: () => Promise.reject(new XrayImportError(status, detail)),
    });

    expect(error).toHaveBeenCalledWith(toast);
    expect(rebuilds).toBe(0);
  });

  it("shows a rejection from an unexpected tracker integration as a publish failure", async () => {
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    const { rebuilds } = await publishOnce([CONFIRM, { type: "cancel" }], {
      publish: () => Promise.reject("tracker gateway unavailable"),
    });

    expect(error).toHaveBeenCalledWith("Publish failed: tracker gateway unavailable");
    expect(rebuilds).toBe(0);
  });

  it("warns that the remote result may have landed when its recovery record cannot be saved", async () => {
    const storage = memento();
    const save = storage.update.bind(storage);
    vi.spyOn(storage, "update").mockRejectedValue(new Error("disk full")).mockImplementationOnce(save);
    const ledger = new PublishLedger(storage, Logger.create());
    const publish = vi.fn().mockResolvedValue({
      ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [],
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    await publishOnce([CONFIRM], { ledger, publish });

    expect(publish).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Results may have been published, but recovery state was not saved"));
    expect(error.mock.calls.at(-1)?.[0]).toContain("disk full");
    expect(ledger.find("run-1", "")).toMatchObject({ kind: "outcome-unknown" });
  });

  it("reports a successful import when an issue evidence file exceeds the Jira limit", async () => {
    const ledger = new PublishLedger(memento(), Logger.create());
    const evidence = writeTempFeature("over 5 bytes");
    const publish = vi.fn().mockResolvedValue({
      ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [],
      issueEvidenceFiles: [evidence],
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const seal = AttachmentSpool.prototype.seal;
    const supportedSpool = new AttachmentSpool(path.dirname(evidence), Logger.create(), Date.now, {
      noFollowFlag: process.platform === "win32" ? fs.constants.UV_FS_O_FILEMAP : fs.constants.O_NOFOLLOW,
    });
    vi.spyOn(AttachmentSpool.prototype, "seal").mockImplementation((...args) => seal.call(supportedSpool, ...args));

    await publishOnce([CONFIRM], {
      ledger, publish,
      attachments: { available: true, suggestions: [], uploadLimitBytes: 5, evidenceStream: "issue" },
    });

    expect(publish).toHaveBeenCalledOnce();
    expect(ledger.find("run-1", "")?.executionRef).toBe("XNP-1");
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.stringContaining("Skipped Jira evidence"));
    expect(info.mock.calls.at(-1)?.[0]).toContain("5 bytes per file");
  });

  it("publishes the picked run again on the retry that follows a failure", async () => {
    let attempts = 0;
    const { tabs, rebuilds } = await publishOnce([CONFIRM, CONFIRM], {
      publish: () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new Error("HTTP 400"))
          : Promise.resolve({ ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [] });
      },
    });

    expect(attempts).toBe(2);
    expect(rebuilds).toBe(1);
    expect(tabs.at(-1)).toBe("executions");
  });

  it.each([false, true])("warns about a wrapped unknown publish outcome (local storage fails: %s)", async (storageFails) => {
    const storage = memento();
    const save = storage.update.bind(storage);
    const update = vi.spyOn(storage, "update");
    if (storageFails) {update.mockRejectedValue(new Error("disk full")).mockImplementationOnce(save);}
    const ledger = new PublishLedger(storage, Logger.create());
    const unknown = new RemoteOutcomeUnknownError("Publishing results", "publish-unknown", "Response was interrupted.");
    const publish = vi.fn().mockRejectedValue(
      new IntegrationAdapterError("provider-failed", "Integration adapter failed.", { cause: unknown })
    );
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    const { retryOffers, tabs } = await publishOnce([CONFIRM, { type: "cancel" }], { ledger, publish });

    const message = String(warning.mock.calls.at(-1)?.[0]);
    expect(message).toContain("Publish outcome unknown");
    expect(message).toContain("Operation ID publish-unknown.");
    expect(message).toContain("Check the remote service before retrying.");
    expect(error).not.toHaveBeenCalled();
    expect(retryOffers).toBe(0);
    expect(tabs).not.toContain("executions");
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "run-1", results: [expect.objectContaining({ testKey: "CALC-1" })] }),
      CONFIRM.request,
      expect.any(AbortSignal)
    );
    expect(update).toHaveBeenCalledTimes(2);
    const recovered = new PublishLedger(storage, Logger.create()).find("run-1", "");
    expect(message).toContain("may have reached the remote service");
    // The record saved before the import survives a failed update; it only lacks the provider's id.
    expect(recovered).toMatchObject({
      kind: "outcome-unknown", mode: "create-new", pendingAttachments: [],
      operationId: storageFails ? recovered!.publicationId : "publish-unknown",
    });
    expect(recovered).not.toHaveProperty("executionRef");
  });

  it("neither rebuilds nor switches tabs on cancel, routing back to the Mapping tab", async () => {
    const { tabs, rebuilds } = await publishOnce([{ type: "cancel" }]);

    expect(rebuilds).toBe(0);
    expect(tabs.at(-1)).toBe("mapping");
  });

  // A repaint that faulted has no new row on it, so the user is left on the Publish tab with the toast
  // rather than in front of an Executions table that is missing what they just published.
  it("stays off the Executions tab when the board rebuild fails", async () => {
    const { tabs, rebuilds } = await publishOnce([CONFIRM], {
      rebuild: () => Promise.reject(new Error("discovery down")),
    });

    expect(rebuilds).toBe(1);
    expect(tabs).not.toContain("executions");
  });

  // Closing the board is the publish's cancellation: the controller it opened with aborts, the import
  // that was in flight comes back rejected, and the flow says cancelled rather than raising a failure.
  it("cancels an in-flight publish when the board closes, reporting cancellation not a failure", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), {
      publishLedger: new PublishLedger(memento(), Logger.create()),
      traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, () => {
        win.__webviewPanels[0]!.dispose();
        return Promise.reject(new Error("The operation was aborted"));
      }),
    });

    const promise = publishCommands(mgr).runPublish();
    await flush();
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await receive(panel, { surface: "publish", ...CONFIRM });
    await promise;

    expect(info.mock.calls.map((call) => String(call[0]))).toContain("Publish cancelled.");
    expect(error).not.toHaveBeenCalled();
  });

  it("does not start a publish when the command signal is already cancelled", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const publish = vi.fn().mockResolvedValue({
      ref: { kind: "execution", key: "XNP-1" }, imported: 1, warnings: [],
    });
    const store = { list: () => [publishableArtifact()] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem([], NO_PROJECT_SCOPE, publish) });
    const signal = new AbortController();
    signal.abort();

    const operation = publishCommands(mgr).runPublish(undefined, signal.signal);
    await vi.waitFor(() => expect(win.__webviewPanels).toHaveLength(1));
    const panel = win.__webviewPanels[0]!;
    await receive(panel, { type: "ready" });
    await vi.waitFor(() => expect(posts(panel, "model", "publish")).toHaveLength(1));
    await receive(panel, { surface: "publish", ...CONFIRM });
    await operation;

    expect(publish).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("Publish cancelled.");
  });

  it("guides the user and opens no board when no publishing capability is connected", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const mgr = makeCommandManager(makeContext());
    await publishCommands(mgr).runPublish();
    expect(win.__webviewPanels).toHaveLength(0);
    expect(String(info.mock.calls[0]?.[0])).toContain("Connect");
  });

  it("shows the no-runs toast without opening the board when nothing is publishable", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const store = { list: () => [] } as unknown as RunArtifactStore;
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), { traceabilitySubsystem: connectedSubsystem() });

    await publishCommands(mgr).runPublish();

    expect(win.__webviewPanels).toHaveLength(0);
    expect(String(info.mock.calls[0]?.[0])).toContain("No local runs to publish");
  });
});

describe("traceability coverage board contributions", () => {
  interface Pkg {
    contributes: {
      commands: Array<{ command: string; category?: string; icon?: string }>;
      menus: Record<string, Array<{ command?: string; when?: string; group?: string }>>;
    };
  }
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf-8")
  ) as Pkg;
  const CMD = "playwrightBddRunner.traceability.openBoard";

  it("declares the open-board command with a project-board icon under Specwright", () => {
    const command = pkg.contributes.commands.find((c) => c.command === CMD);
    expect(command?.category).toBe("Specwright");
    expect(command?.icon).toBe("$(project)");
  });

  it("slots an ungated open-board button right after sync in the traceability title bar", () => {
    const button = pkg.contributes.menus["view/title"]!.find((e) => e.command === CMD);
    expect(button?.when).toBe("view == playwrightBddRunner.traceability");
    expect(button?.group).toBe("navigation@1");
  });

  it("gates the palette entry on the traceability panel being enabled", () => {
    const palette = pkg.contributes.menus["commandPalette"]!;
    expect(palette.find((e) => e.command === CMD)?.when).toBe(
      "playwrightBddRunner.traceability.enabled"
    );
  });
});

describe("board refresh on a settings change", () => {
  const registered: Array<{ dispose: () => void }> = [];

  afterEach(() => {
    // The host allows one serializer per view type, so each wiring retires with its test.
    for (const subscription of registered.splice(0)) {
      subscription.dispose();
    }
    win.__resetWebviewPanels();
    vi.restoreAllMocks();
  });

  // A config whose xray.syncProjectKeys the test can move under an open board, which is what a settings
  // edit does.
  function movingConfig(keys: () => string[]): ExtensionConfig {
    return ExtensionConfig.create(
      {
        get: (key: string, fallback: unknown) => (key === "xray.syncProjectKeys" ? keys() : fallback),
      } as unknown as vscode.WorkspaceConfiguration,
      false
    );
  }

  function boardSubsystem(scope: ProjectScopeStore, onRebuild: () => void): TraceabilitySubsystem {
    return {
      traceabilityPanelActive: true,
      getActiveAdapter: () => ({
        label: "Xray",
        keyGrammar: { testPrefix: "TEST_", reqPrefix: "REQ_", projectOf: (k: string) => k.split("-")[0] },
      }),
      getSnapshot: () => undefined,
      tagDerivedProjectKeys: () => [],
      projectScope: () => scope,
      mappingPageSize: () => NO_MAPPING_PAGE_SIZE,
      onDidChangeSnapshot: new vscode.EventEmitter<void>().event,
      // Stands in for the debounced, serialized rebuild the real subsystem runs.
      scheduleRebuild: onRebuild,
    } as unknown as TraceabilitySubsystem;
  }

  // Wire the board the way activation does, with the config listener captured so a test can fire it.
  function wireBoard(
    subsystem: TraceabilitySubsystem,
    config?: ExtensionConfig
  ): { openBoard: () => void; fire: (...changed: string[]) => void } {
    let listener: ((event: vscode.ConfigurationChangeEvent) => void) | undefined;
    vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation((handler) => {
      listener = handler as (event: vscode.ConfigurationChangeEvent) => void;
      return { dispose: () => undefined };
    });
    const mgr = makeCommandManager(makeContext(config ? { config } : undefined), { traceabilitySubsystem: subsystem });
    mgr.registerBoardSerializer({ subscriptions: registered } as unknown as vscode.ExtensionContext);
    return {
      openBoard: () => traceabilityCommands(mgr).openBoard(),
      fire: (...changed: string[]) => listener?.({ affectsConfiguration: (key: string) => changed.includes(key) }),
    };
  }

  it("requests a rebuild when a setting the board renders changes", () => {
    const rebuild = vi.fn();
    const { openBoard, fire } = wireBoard(boardSubsystem(NO_PROJECT_SCOPE, rebuild));
    openBoard();

    fire("playwrightBddRunner.xray.syncProjectKeys");

    expect(rebuild).toHaveBeenCalledOnce();
  });

  it("ignores config noise, so an unrelated edit cannot thrash the board", () => {
    const rebuild = vi.fn();
    const { openBoard, fire } = wireBoard(boardSubsystem(NO_PROJECT_SCOPE, rebuild));
    openBoard();

    fire("playwrightBddRunner.playwrightCommand");
    fire("editor.fontSize");

    expect(rebuild).not.toHaveBeenCalled();
  });

  // A board opened later builds itself from the settings as they stand, so rebuilding for one that is not
  // on screen is work nobody would see.
  it("asks for no rebuild while no board is open", () => {
    const rebuild = vi.fn();
    const { fire } = wireBoard(boardSubsystem(NO_PROJECT_SCOPE, rebuild));

    fire("playwrightBddRunner.xray.syncProjectKeys");

    expect(rebuild).not.toHaveBeenCalled();
  });

  // The whole seam end to end: a settings edit reaches the board only through the rebuild it asks for, and
  // what the board then paints is the REAL scope store's coercion against the universe those settings
  // build. The store coerces, it never erases, so putting the project back restores the selection.
  it("coerces a scope whose project left the settings, and restores it when the setting comes back", async () => {
    let keys = ["calc", "pay"];
    const scope = projectScopeStore(memento(), () => undefined);
    scope.set("PAY");
    const snapshotChanged = new vscode.EventEmitter<void>();
    const subsystem = {
      ...boardSubsystem(scope, () => snapshotChanged.fire()),
      onDidChangeSnapshot: snapshotChanged.event,
    } as unknown as TraceabilitySubsystem;
    const { openBoard, fire } = wireBoard(subsystem, movingConfig(() => keys));
    openBoard();
    const panel = win.__webviewPanels[0]!;
    await receiveBoard(panel, "shell", { type: "ready" });
    const rendered = (): unknown => [...boardPosts(panel)].reverse().find((m) => m.type === "render");
    expect(rendered()).toMatchObject({ project: "PAY", scoped: true, projects: ["CALC", "PAY"] });

    keys = ["calc"];
    fire("playwrightBddRunner.xray.syncProjectKeys");
    expect(rendered()).toMatchObject({ project: "", scoped: false, projects: ["CALC"] });

    keys = ["calc", "pay"];
    fire("playwrightBddRunner.xray.syncProjectKeys");

    expect(rendered()).toMatchObject({ project: "PAY", scoped: true });
  });
});

describe("traceability clearLocalRunHistory", () => {
  afterEach(() => vi.restoreAllMocks());

  const SITE = "acme.atlassian.net";

  async function harness(runs = 2, ledgerEntries = 1) {
    const store = new RunArtifactStore(memento(), Logger.create());
    for (let i = 0; i < runs; i += 1) {
      store.append({ id: `run-${i}`, createdAt: i, results: [], shards: [], selection: { kind: "all-mapped" }, preflight: [], state: "complete" });
    }
    const ledger = new PublishLedger(memento(), Logger.create());
    for (let i = 0; i < ledgerEntries; i += 1) {
      await ledger.record({ artifactId: `run-${i}`, executionRef: `XNP-${i}`, site: SITE, account: "id", publishedAt: i, pendingAttachments: [] });
    }
    const rebuildNow = vi.fn(() => Promise.resolve());
    const mgr = makeCommandManager(makeContext({ runArtifactStore: store }), {
      publishLedger: ledger,
      traceabilitySubsystem: { rebuildNow } as unknown as TraceabilitySubsystem,
    });
    return { mgr, store, ledger, rebuildNow };
  }

  const clear = (mgr: CommandManager): Promise<void> =>
    publishCommands(mgr).clearLocalRunHistory();

  it("clears nothing when the confirm is dismissed", async () => {
    const { mgr, store, ledger } = await harness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    await clear(mgr);
    expect(store.list()).toHaveLength(2);
    expect(ledger.entriesForSite(SITE)).toHaveLength(1);
  });

  it("asks once, with the consequences in the modal detail and both clear actions", async () => {
    const { mgr } = await harness();
    const warn = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    await clear(mgr);
    expect(warn).toHaveBeenCalledWith(
      "Clear this workspace's local run history?",
      {
        modal: true,
        detail: expect.stringContaining("forfeits those warnings for past executions"),
      },
      "Clear runs",
      "Clear runs and ledger"
    );
  });

  it("wipes the runs only on Clear runs, keeping the ledger's republish warnings", async () => {
    const { mgr, store, ledger, rebuildNow } = await harness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs" as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await clear(mgr);
    expect(store.list()).toEqual([]);
    expect(ledger.entriesForSite(SITE)).toHaveLength(1);
    expect(info).toHaveBeenCalledWith("Cleared 2 local runs.");
    // The board repaints off the subsystem's snapshot-change event, which this rebuild fires.
    expect(rebuildNow).toHaveBeenCalledOnce();
  });

  it("wipes both stores on Clear runs and ledger", async () => {
    const { mgr, store, ledger } = await harness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs and ledger" as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await clear(mgr);
    expect(store.list()).toEqual([]);
    expect(ledger.entriesForSite(SITE)).toEqual([]);
    expect(info).toHaveBeenCalledWith("Cleared 2 local runs and 1 ledger entry.");
  });

  it("names the ledger alone when there were no local runs to clear", async () => {
    const { mgr, ledger, rebuildNow } = await harness(0, 1);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs and ledger" as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await clear(mgr);
    expect(ledger.entriesForSite(SITE)).toEqual([]);
    expect(info).toHaveBeenCalledWith("Cleared 1 ledger entry.");
    expect(rebuildNow).toHaveBeenCalledOnce();
  });

  it("reports an already-empty history and skips the board refresh", async () => {
    const { mgr, rebuildNow } = await harness(0, 0);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs and ledger" as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    await clear(mgr);
    expect(info).toHaveBeenCalledWith("Local run history is already empty.");
    expect(rebuildNow).not.toHaveBeenCalled();
  });

  it("reports the clear even when the board refresh fails", async () => {
    const { mgr, store, rebuildNow } = await harness();
    rebuildNow.mockRejectedValueOnce(new Error("discovery down"));
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Clear runs" as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");

    await expect(clear(mgr)).resolves.toBeUndefined();
    expect(store.list()).toEqual([]);
    expect(info).toHaveBeenCalledWith("Cleared 2 local runs.");
  });
});

// An older ledger entry can carry a blank reference (a publish whose import response named no execution),
// and a POST to /issue//attachments can only 404, so both replay paths refuse it and say why.
describe("traceability pending attachments against a reference the response never named", () => {
  afterEach(() => vi.restoreAllMocks());

  const SITE = "acme.atlassian.net";

  async function harness(): Promise<{ mgr: CommandManager; ledger: PublishLedger }> {
    const ledger = new PublishLedger(memento(), Logger.create());
    await ledger.record({
      artifactId: "run-1",
      executionRef: "",
      site: SITE,
      account: "id",
      publishedAt: 1,
      pendingAttachments: ["/ws/report.zip"] as never,
    });
    const mgr = makeCommandManager(makeContext(), { publishLedger: ledger });
    return { mgr, ledger };
  }

  it("leaves the banner's files pending and warns instead of uploading", async () => {
    const { mgr, ledger } = await harness();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");

    const result = await (
      publishCommands(mgr) as unknown as {
        attachPendingForRun: (id: string, site: string) => Promise<{ remaining: number }>;
      }
    ).attachPendingForRun("run-1", SITE);

    expect(result).toEqual({ remaining: 1 });
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("an execution with no key");
    expect(ledger.find("run-1", SITE)?.pendingAttachments).toEqual(["/ws/report.zip"]);
  });

  it("refuses the toast Retry the same way, leaving the ledger untouched", async () => {
    const { mgr, ledger } = await harness();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");

    await (
      publishCommands(mgr) as unknown as {
        retryAttachments: (id: string, site: string) => Promise<{ remaining: number }>;
      }
    ).retryAttachments("run-1", SITE);

    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("an execution with no key");
    expect(ledger.find("run-1", SITE)?.pendingAttachments).toEqual(["/ws/report.zip"]);
  });

  it("cannot search or retry a previous site's execution after disconnecting", async () => {
    const { mgr, ledger } = await harness();
    const delegate = publishCommands(mgr).publishDelegate();
    await expect(delegate.searchTargets("execution", "XNP-9")).rejects.toThrow("Connect to your test tracker");
    expect(await delegate.attachPending("run-1")).toEqual({ remaining: 0 });
    expect(ledger.find("run-1", SITE)?.pendingAttachments).toEqual(["/ws/report.zip"]);
  });

  const snapshot = {
    ref: "00000001-0000-4000-8000-000000000000",
    name: "report.zip", size: 8, sha256: "a".repeat(64), createdAt: 1,
  };

  async function pendingReport(site: string): Promise<PublishLedger> {
    const ledger = new PublishLedger(memento(), Logger.create());
    await ledger.record({
      artifactId: "run-1",
      executionRef: "XNP-9",
      publicationId: "original",
      site,
      account: "id",
      publishedAt: 1,
      pendingAttachments: [snapshot],
    });
    return ledger;
  }

  it.skipIf(process.platform === "win32")("expires only the registered workspace's pending copies and leaves global bytes untouched", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-attachment-storage-"));
    const globalStorage = path.join(root, "global");
    const workspaceA = path.join(root, "workspace-a");
    const workspaceB = path.join(root, "workspace-b");
    const { store: credentials } = mapCredentialStore();
    const logger = Logger.create();
    const makeWorkspace = (storage: string, ledger: PublishLedger): CommandManager => {
      const manager = makeCommandManager(makeContext({
        config: configWith({ "xray.siteUrl": SITE }), attachmentSpoolRoot: globalStorage,
      }), {
        credentialStore: credentials,
        publishLedger: ledger,
      });
      manager.registerCommands({
        subscriptions: [], extensionUri: vscode.Uri.file("/extension"), storageUri: vscode.Uri.file(storage),
        globalStorageUri: vscode.Uri.file(globalStorage),
      } as unknown as vscode.ExtensionContext);
      return manager;
    };
    const ledgerA = new PublishLedger(memento(), logger);
    const ledgerB = new PublishLedger(memento(), logger);
    const managerA = makeWorkspace(workspaceA, ledgerA);
    const managerB = makeWorkspace(workspaceB, ledgerB);
    try {
      await credentials.setJiraCredentials(SITE, "qa@example.com", "token");
      const source = path.join(root, "receipt.txt");
      fs.writeFileSync(source, "first workspace receipt");
      const [pendingA] = await new AttachmentSpool(workspaceA, logger).seal([source]);
      fs.writeFileSync(source, "second workspace receipt");
      const [pendingB] = await new AttachmentSpool(workspaceB, logger).seal([source]);
      fs.writeFileSync(source, "previous version receipt");
      const [legacy] = await new AttachmentSpool(globalStorage, logger).seal([source]);
      const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      const legacyPath = path.join(globalStorage, "attachment-spool", legacy!.ref);
      const expiredPath = path.join(workspaceB, "attachment-spool", pendingB!.ref);
      fs.utimesSync(expiredPath, old, old);
      fs.utimesSync(legacyPath, old, old);
      const publication = { artifactId: "run-1", site: SITE, account: "id", executionRef: "XNP-9", publishedAt: Date.now() };
      await ledgerA.record({ ...publication, pendingAttachments: [pendingA!, legacy!] });
      await ledgerB.record({ ...publication, pendingAttachments: [pendingB!] });
      const uploaded: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 1024 });}
        expect(url).toBe(`https://${SITE}/rest/api/3/issue/XNP-9/attachments`);
        const file = (await new Response(init.body, { headers: new Headers(init.headers) }).formData()).get("file") as File;
        uploaded.push(await file.text());
        return Response.json([{ id: "1", filename: file.name, size: file.size }]);
      });
      const warning = vi.spyOn(vscode.window, "showWarningMessage");
      const info = vi.spyOn(vscode.window, "showInformationMessage");

      await expect(publishCommands(managerB).publishDelegate().attachPending("run-1")).resolves.toEqual({ remaining: 0 });
      expect(ledgerB.find("run-1", SITE)?.pendingAttachments).toEqual([]);
      expect(fs.existsSync(expiredPath)).toBe(false);
      expect(ledgerA.find("run-1", SITE)?.pendingAttachments).toEqual([pendingA, legacy]);
      expect(uploaded).toEqual([]);

      await expect(publishCommands(managerA).publishDelegate().attachPending("run-1")).resolves.toEqual({ remaining: 0 });
      expect(uploaded).toEqual(["first workspace receipt"]);
      expect(ledgerA.find("run-1", SITE)?.pendingAttachments).toEqual([]);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Local copy missing or corrupt"));
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining("pending attachment(s) uploaded"));
      expect(fs.readFileSync(legacyPath, "utf8")).toBe("previous version receipt");
    } finally {
      managerA.dispose();
      managerB.dispose();
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32").each([
    { form: "scoped", savedSite: SITE },
    { form: "wrapped", savedSite: SITE },
    { form: "URL", savedSite: `https://${SITE}/` },
    { form: "mixed case", savedSite: SITE.toUpperCase() },
    { form: "padded", savedSite: `  ${SITE}  ` },
    { form: "unscopable", savedSite: "https://other.example.invalid/project" },
    { form: "another host", savedSite: "https://Other.Example.Invalid/", separateHost: true },
    { form: "unversioned with null run", savedSite: SITE, savedRun: null, unversioned: true, blocksOtherRun: true },
    { form: "version 1 with blank run", savedSite: SITE, savedRun: " ", version: 1, blocksOtherRun: true },
    { form: "unknown run on another host", savedSite: "https://other.example.invalid/", savedRun: null, separateHost: true },
    { form: "recognized equivalent site and UUID", savedSite: `http://${SITE.toUpperCase()}/`, version: 1, recognized: true,
      runId: "abcd1234-1234-4020-8020-abcdef123456", savedRun: "ABCD1234-1234-4020-8020-ABCDEF123456" },
    { form: "future tuple", savedSite: SITE, blocksOtherRun: true },
    { form: "serialized attempt", savedSite: SITE, blocksOtherRun: true, serialized: true },
    { form: "equivalent UUID", savedSite: `https://${SITE.toUpperCase()}/`,
      runId: "abcd1234-1234-4020-8020-abcdef123456", savedRun: "ABCD1234-1234-4020-8020-ABCDEF123456" },
    { form: "different uppercase UUID", savedSite: SITE, separateHost: true,
      runId: "abcd1234-1234-4020-8020-abcdef123456", savedRun: "ABCDEF12-1234-4020-8020-ABCD12345678" },
  ])("preserves attachment bytes when retrying with a saved publication ($form)", async ({
    form, savedSite, savedRun, separateHost, unversioned, version, recognized, blocksOtherRun, serialized, runId,
  }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-future-attachments-"));
    const storage = memento();
    const logger = Logger.create();
    const { store: credentials } = mapCredentialStore();
    let manager: CommandManager | undefined;
    try {
      await credentials.setJiraCredentials(SITE, "qa@example.com", "token");
      const source = path.join(root, "receipt.txt");
      fs.writeFileSync(source, "settled payment");
      const [file] = await new AttachmentSpool(root, logger).seal([source]);
      const saved = path.join(root, "attachment-spool", file!.ref);
      if (!recognized) {
        const pastExpiry = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
        fs.utimesSync(saved, pastExpiry, pastExpiry);
      }
      const earlier: LedgerEntry = {
        artifactId: runId ?? "run-1", executionRef: "PAY-1", publicationId: "known", site: SITE,
        account: "id", publishedAt: 1, pendingAttachments: [file!],
      };
      const recovery = {
        ...earlier, artifactId: savedRun === undefined ? earlier.artifactId : savedRun, site: savedSite,
        kind: "outcome-unknown", mode: "append", operationId: "pending", publicationId: "pending",
        executionRef: undefined, pendingAttachments: [], recovery: { snapshot: file },
      };
      const record = form === "wrapped" ? { version: 2, entry: recovery }
        : form === "future tuple" ? [2, recovery]
          : unversioned ? recovery : { ...recovery, version: version ?? 2 };
      const future = serialized ? JSON.stringify(record) : record;
      await storage.update("specwright.publishLedger", [
        future, earlier, { ...earlier, artifactId: "run-2", executionRef: "PAY-2" },
      ]);
      const ledger = new PublishLedger(storage, logger);
      manager = makeCommandManager(makeContext({
        config: configWith({ "xray.siteUrl": SITE }), attachmentSpoolRoot: root,
      }), { credentialStore: credentials, publishLedger: ledger });
      const posts: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 1024 });}
        const form = await new Response(init.body, { headers: new Headers(init.headers) }).formData();
        posts.push(`${url}: ${await (form.get("file") as File).text()}`);
        return Response.json([{ id: "1" }]);
      });
      const delegate = publishCommands(manager).publishDelegate();
      const shouldUpload = separateHost === true;
      const uploadTo = (key: string) => `https://${SITE}/rest/api/3/issue/${key}/attachments: settled payment`;
      await expect(delegate.attachPending(earlier.artifactId, "known")).resolves.toEqual({ remaining: shouldUpload || recognized ? 0 : 1 });
      expect(posts).toEqual(shouldUpload ? [uploadTo("PAY-1")] : []);
      expect(new PublishLedger(storage, logger).findPublication(earlier.artifactId, SITE, "known")?.pendingAttachments)
        .toEqual(shouldUpload ? [] : [file]);
      if (!recognized) {
        const otherRunBlocked = form === "wrapped" || blocksOtherRun;
        await expect(delegate.attachPending("run-2", "known")).resolves.toEqual({ remaining: otherRunBlocked ? 1 : 0 });
        expect(posts).toEqual([
          ...(shouldUpload ? [uploadTo("PAY-1")] : []),
          ...(otherRunBlocked ? [] : [uploadTo("PAY-2")]),
        ]);
      }
      expect(fs.readFileSync(saved, "utf8")).toBe("settled payment");
      expect(storage.get("specwright.publishLedger")).toContainEqual(future);
    } finally {
      manager?.dispose();
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["before lookup", "during metadata"])("retains the original site's attachment on a switch %s", async (when) => {
    const values = { "xray.siteUrl": SITE };
    const ledger = await pendingReport(SITE);
    const { store } = mapCredentialStore();
    await store.setJiraCredentials(SITE, "qa@example.com", "fixture-token");
    const mgr = makeCommandManager(makeContext({ config: configWith(values) }), {
      publishLedger: ledger,
      credentialStore: store,
    });
    const fetch = vi.fn(async () => {
      values["xray.siteUrl"] = "south.atlassian.net";
      return Response.json({ enabled: true, uploadLimit: 1024 });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const retry = publishCommands(mgr).publishDelegate().attachPending("run-1", "original");
      if (when === "before lookup") {values["xray.siteUrl"] = "south.atlassian.net";}
      await expect(retry).resolves.toEqual({ remaining: 1 });
      expect(fetch).toHaveBeenCalledTimes(when === "before lookup" ? 0 : 1);
      if (when === "during metadata") {
        expect(fetch).toHaveBeenCalledWith(`https://${SITE}/rest/api/3/attachment/meta`, expect.anything());
      }
      expect(ledger.find("run-1", SITE)?.pendingAttachments).toEqual([snapshot]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["during verification", "after reservation", "during first POST"] as const)(
    "keeps unsent attachments pending when the Jira site changes %s", async (when) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-attachment-switch-"));
      const spoolRoot = path.join(root, "storage");
      const paths = ["first.zip", "second.zip"].map((name) => {
        const file = path.join(root, name);
        fs.writeFileSync(file, name);
        return file;
      });
      const spool = new AttachmentSpool(spoolRoot, Logger.create(), Date.now, {
        noFollowFlag: process.platform === "win32" ? fs.constants.UV_FS_O_FILEMAP : fs.constants.O_NOFOLLOW,
      });
      const snapshots = await spool.seal(paths);
      expect(snapshots).toHaveLength(2);
      const storage = memento();
      const ledger = new PublishLedger(storage, Logger.create());
      await ledger.record({
        artifactId: "run-1", executionRef: "XNP-9", publicationId: "original", site: SITE,
        account: "id", publishedAt: 1, pendingAttachments: snapshots,
      });
      const otherSite = "south.atlassian.net";
      const values = { "xray.siteUrl": SITE };
      const changeSite = (): void => {values["xray.siteUrl"] = otherSite;};
      const open = spool.openSnapshot.bind(spool);
      const verified = vi.spyOn(AttachmentSpool.prototype, "openSnapshot").mockImplementation(async (...args) => {
        const sealed = await open(...args);
        if (when === "during verification") {changeSite();}
        return sealed;
      });
      const reserve = ledger.reservePendingAttachment.bind(ledger);
      const reserved = vi.spyOn(ledger, "reservePendingAttachment").mockImplementation(async (...args) => {
        const reservation = await reserve(...args);
        if (when === "after reservation" && args[3] === snapshots[0]?.ref) {
          expect(ledger.find("run-1", SITE)?.inFlightAttachments).toEqual([snapshots[0]]);
          changeSite();
        }
        return reservation;
      });
      const uploads: Array<{ url: string; name: string }> = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 1024 });}
        const file = (await new Response(init.body, { headers: new Headers(init.headers) }).formData()).get("file") as File;
        uploads.push({ url, name: file.name });
        if (when === "during first POST") {changeSite();}
        return Response.json([{ id: "attachment-9", filename: file.name, size: file.size }]);
      });
      const { store } = mapCredentialStore();
      await store.setJiraCredentials(SITE, "qa@example.com", "fixture-north");
      await store.setJiraCredentials(otherSite, "qa@example.com", "fixture-south");
      const mgr = makeCommandManager(makeContext({ config: configWith(values), attachmentSpoolRoot: spoolRoot }), {
        credentialStore: store,
        publishLedger: ledger,
      });
      const info = vi.spyOn(vscode.window, "showInformationMessage");
      const warning = vi.spyOn(vscode.window, "showWarningMessage");
      try {
        const postedFirst = when === "during first POST";
        const pending = postedFirst ? snapshots.slice(1) : snapshots;
        const retry = publishCommands(mgr).publishDelegate().attachPending("run-1", "original");
        await expect(retry).resolves.toEqual({ remaining: pending.length });
        expect(verified).toHaveBeenCalledOnce();
        expect(reserved).toHaveBeenCalledTimes(when === "during verification" ? 0 : 1);
        expect(uploads).toEqual(postedFirst ? [{
          url: `https://${SITE}/rest/api/3/issue/XNP-9/attachments`, name: "first.zip",
        }] : []);
        const renewed = new PublishLedger(storage, Logger.create());
        expect(renewed.find("run-1", SITE)?.pendingAttachments).toEqual(pending);
        expect(renewed.find("run-1", SITE)?.inFlightAttachments ?? []).toEqual([]);
        expect(renewed.entriesForSite(otherSite)).toEqual([]);
        expect(info).not.toHaveBeenCalled();
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("The Jira site changed"));
      } finally {
        mgr.dispose();
        store.dispose();
        vi.unstubAllGlobals();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.each([undefined, "original"])("offers the trust action when a pending-attachment retry is blocked (%s)", async (id) => {
    const site = "";
    const ledger = await pendingReport(site);
    const mgr = makeCommandManager(makeContext({
      workspaceTrust: new WorkspaceTrust(() => false),
    }), { publishLedger: ledger });
    vi.spyOn(vscode.window, "showWarningMessage")
      .mockResolvedValue("Manage Workspace Trust" as never);
    const manage = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);

    const result = await publishCommands(mgr).publishDelegate().attachPending("run-1", id);

    expect(result).toEqual({ remaining: 1 });
    expect(manage).toHaveBeenCalledWith("workbench.trust.manage");
    expect(ledger.find("run-1", site)?.pendingAttachments).toEqual([snapshot]);
  });

  it.each([false, true])("retries only recoverable sealed attachments when a request is ambiguous: %s", async (ambiguous) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-pending-upload-"));
    const contents = new Map([
      ...(ambiguous ? [["uploaded.zip", "uploaded bytes"]] as const : []),
      ["evidence.json", '{"passed":true}'],
      ...(ambiguous ? [["uncertain.zip", "uncertain bytes"], ["tail.zip", "tail bytes"]] as const : []),
    ]);
    const paths = Array.from(contents, ([name, bytes]) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, bytes);
      return file;
    });
    const spoolRoot = path.join(root, "storage");
    const supportedSpool = new AttachmentSpool(spoolRoot, Logger.create(), Date.now, {
      noFollowFlag: process.platform === "win32" ? fs.constants.UV_FS_O_FILEMAP : fs.constants.O_NOFOLLOW,
    });
    const snapshots = await supportedSpool.seal(paths);
    const realRead = AttachmentSpool.prototype.openSnapshot;
    vi.spyOn(AttachmentSpool.prototype, "openSnapshot")
      .mockImplementation((...args) => realRead.call(supportedSpool, ...args));
    const stored = memento();
    const ledger = new PublishLedger(stored, Logger.create());
    const realUpdate = stored.update.bind(stored);
    let failWrites = false;
    let failFinalWrite = false;
    const update = vi.spyOn(stored, "update").mockImplementation((key, value) =>
      (failWrites ? Promise.reject(new Error("disk full")) : realUpdate(key, value)));

    await ledger.record({
      artifactId: "run-1", executionRef: "XNP-9", site: SITE, account: "id",
      publishedAt: Date.now(), pendingAttachments: snapshots,
    });
    const { store: credentials } = mapCredentialStore();
    await credentials.setJiraCredentials(SITE, "qa@example.com", "jira-token");
    const uploads: Array<{ url: string; name: string; body: string }> = [];
    let meta = { enabled: true, uploadLimit: 4 };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/attachment/meta")) {return Response.json(meta);}
      const file = (await new Response(init.body, { headers: new Headers(init.headers) }).formData()).get("file") as File;
      uploads.push({ url, name: file.name, body: await file.text() });
      if (file.name === "evidence.json" && uploads.filter(({ name }) => name === "evidence.json").length === 1) {
        return new Response("Attachment rejected", { status: 400 });
      }
      if (file.name === "uncertain.zip") {
        failWrites = failFinalWrite;
        return new Response("Attachment gateway unavailable", { status: 503 });
      }
      return Response.json([{ id: "attachment-9" }]);
    });
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const dependencies = makeCommandDependencies({
      credentialStore: credentials,
      publishLedger: ledger,
    });
    const manager = CommandManager.create(makeContext({
      config: configWith({ "xray.siteUrl": SITE }), attachmentSpoolRoot: spoolRoot,
    }), dependencies);

    try {
      const delegate = publishCommands(manager).publishDelegate();
      expect(await delegate.attachPending("run-1", "superseded")).toEqual({ remaining: 0 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("superseded"));
      const overlap = await Promise.all([delegate.attachPending("run-1"), delegate.attachPending("run-1")]);
      expect(overlap).toEqual([{ remaining: snapshots.length }, { remaining: snapshots.length }]);
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("evidence.json. File exceeds the upload limit of 4 B"));
      meta = { enabled: false, uploadLimit: 1024 };
      expect(await delegate.attachPending("run-1")).toEqual({ remaining: snapshots.length });
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("evidence.json. Attachments are disabled for this Jira site."));
      expect(uploads).toEqual([]);
      expect(ledger.find("run-1", SITE)?.pendingAttachments).toEqual(snapshots);

      meta = { enabled: true, uploadLimit: 1024 };
      const [legacySnapshot] = await supportedSpool.seal([paths[0]!]);
      const legacy = { ...legacySnapshot!, name: "legacy%.zip" };
      const publication = publicationIdentity(ledger.find("run-1", SITE)!);
      const recoverable = snapshots.filter(({ name }) => name !== "uncertain.zip" && name !== "uploaded.zip");
      if (ambiguous) {
        await ledger.addPendingAttachment("run-1", SITE, publication, legacy);
        const discard = vi.spyOn(AttachmentSpool.prototype, "discard").mockReturnValue(0);
        failWrites = true;
        const writesBeforeReservation = update.mock.calls.length;
        expect(await delegate.attachPending("run-1")).toEqual({ remaining: snapshots.length + 1 });
        expect(update.mock.calls).toHaveLength(writesBeforeReservation + 1);
        expect(uploads).toEqual([]);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("could not update pending attachment recovery"));

        failWrites = false;
        failFinalWrite = true;
        const writesBeforeBatch = update.mock.calls.length;
        expect(await delegate.attachPending("run-1")).toEqual({ remaining: recoverable.length });
        expect(update.mock.calls.length).toBeGreaterThan(writesBeforeBatch);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("uncertain.zip upload outcome unknown"));
        for (const file of snapshots.filter(({ name }) => name === "uploaded.zip" || name === "uncertain.zip")) {
          expect(fs.existsSync(path.join(spoolRoot, "attachment-spool", file.ref))).toBe(true);
        }
        const reloaded = new PublishLedger(stored, Logger.create());
        expect(reloaded.find("run-1", SITE)?.pendingAttachments).toEqual(expect.arrayContaining(recoverable));
        dependencies.publishLedger = reloaded;
        failWrites = false;
        failFinalWrite = false;
        discard.mockRestore();
      } else {
        expect(await delegate.attachPending("run-1")).toEqual({ remaining: recoverable.length });
        expect(ledger.find("run-1", SITE)?.pendingAttachments).toEqual(recoverable);
      }
      expect(await delegate.attachPending("run-1")).toEqual({ remaining: 0 });
      if (ambiguous) {
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("legacy%.zip has characters Jira rejects"));
      } else {
        expect(info).toHaveBeenLastCalledWith("XNP-9: 1 pending attachment(s) uploaded.");
        await ledger.addPendingAttachment("run-1", SITE, publication, legacy);
        expect(await delegate.attachPending("run-1")).toEqual({ remaining: 0 });
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("Rename the original file and attach it directly in Jira."));
      }
      expect(new PublishLedger(stored, Logger.create()).find("run-1", SITE)?.pendingAttachments).toEqual([]);
      const expected = ambiguous
        ? ["uploaded.zip", "evidence.json", "uncertain.zip", "evidence.json", "tail.zip"]
        : ["evidence.json", "evidence.json"];
      expect(uploads).toEqual(expected.map((name) => ({
        url: `https://${SITE}/rest/api/3/issue/XNP-9/attachments`, name, body: contents.get(name),
      })));

    } finally {
      credentials.dispose();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("publish attachment picker", () => {
  afterEach(() => vi.restoreAllMocks());

  it("offers selected files with their real names and sizes, including files removed before selection returns", async () => {
    const existing = writeTempFeature("report body");
    const removed = path.join(path.dirname(existing), "removed.json");
    const picker = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValue([
      vscode.Uri.file(existing),
      vscode.Uri.file(removed),
    ]);
    const manager = makeCommandManager(makeContext());

    const files = await publishCommands(manager).publishDelegate().browseFiles();

    expect(picker).toHaveBeenCalledWith({ canSelectMany: true, openLabel: "Attach" });
    expect(files).toEqual([
      { path: existing, name: "tmp.feature", size: fs.statSync(existing).size },
      { path: removed, name: "removed.json", size: 0 },
    ]);
  });

  it("returns no attachments when the user dismisses the picker", async () => {
    vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValue(undefined);
    const manager = makeCommandManager(makeContext());

    await expect(publishCommands(manager).publishDelegate().browseFiles()).resolves.toEqual([]);
  });
});

