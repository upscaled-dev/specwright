import * as fs from "node:fs/promises";
import { promises as nodeFs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { textIndexLimits } from "../../framework-map/search";
import type { GraphJob } from "../../framework-map/worker-client";
import { WorkspaceNavigationTreeDataProvider } from "../../providers/workspace-navigation-tree-data-provider";
import { PlaywrightBddTestProvider } from "../../test-providers/playwright-bdd-test-provider";
import { sourceFileVersion } from "../../traceability/file-version";
import type { ImpactView } from "../../webview/impact-protocol";
import { window as hostWindow, workspace as hostWorkspace } from "../__mocks__/vscode";
import { captureHandlers, makeCommandManager, makeContext } from "./helpers/command-manager-harness";
import { FakeTestController } from "./helpers/fake-test-controller";

vi.mock(import("../../framework-map/worker-client"), async original => ({
  ...await original(),
  graphInWorker: async (job: GraphJob, signal: AbortSignal) => {
    signal.throwIfAborted();
    return buildFrameworkGraph(job.root, job.scenarios, job.definitions, job);
  },
}));

const feature = [
  "Feature: Checkout",
  "  Scenario Outline: Pay with <card>",
  "    When I pay by card",
  "    Then a receipt appears",
  "",
  "    Examples:",
  "      | card |",
  "      | Visa |",
  "      | Amex |",
  "",
].join("\n");

let root: string;
let file: string;
let provider: PlaywrightBddTestProvider;
let manager: ReturnType<typeof makeCommandManager>;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-impact-review-"));
  file = path.join(root, "checkout.feature");
  const folder = { name: "Checkout", uri: vscode.Uri.file(root), index: 0 };
  const steps = path.join(root, "checkout.steps.ts");
  hostWorkspace.workspaceFolders = [folder];
  vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation(uri =>
    uri.fsPath.startsWith(root + path.sep) ? folder : undefined);
  vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async glob => {
    const pattern = typeof glob === "string" ? glob : glob.pattern;
    if (pattern.endsWith(".feature")) {return [vscode.Uri.file(file)];}
    if (pattern.includes("steps")) {return [vscode.Uri.file(steps)];}
    return [];
  });
  await Promise.all([
    fs.writeFile(file, feature),
    fs.writeFile(steps, "When('I pay by card', async () => {});\nThen('a receipt appears', async () => {});"),
  ]);
});

afterEach(async () => {
  manager?.dispose();
  provider?.dispose();
  hostWindow.__resetWebviewPanels();
  hostWorkspace.workspaceFolders = undefined;
  Object.assign(hostWorkspace, { textDocuments: [] });
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function command(trusted = true, files = [file]) {
  const trust = new WorkspaceTrust(() => trusted);
  const context = makeContext({ workspaceTrust: trust });
  const discover = vi.spyOn(context.discoveryManager, "discoverTestFiles").mockResolvedValue(files);
  const run = vi.spyOn(context.executionGateway, "run").mockImplementation(async prepared => ({
    identity: prepared.identity, state: "complete", results: [], output: "", passed: 0, failed: 0, durationMs: 0,
  }));
  const controller = new FakeTestController();
  provider = PlaywrightBddTestProvider.create(controller as never, context);
  manager = makeCommandManager(context, { testProvider: provider, testController: controller as never });
  const navigation = new WorkspaceNavigationTreeDataProvider("automation");
  const destination = navigation.getChildren().find(item => item.label === "Impact Analysis")!;
  const commandId = navigation.getTreeItem(destination).command!.command;
  navigation.dispose();
  const execute = captureHandlers(manager).get(commandId)!;
  const confirm = vi.spyOn(vscode.window, "showInformationMessage");
  const warning = vi.spyOn(vscode.window, "showWarningMessage");
  const open = async (...args: unknown[]) => {
    await execute(...args);
    const panel = hostWindow.__webviewPanels.at(-1)!;
    const instance = /data-instance="([a-f0-9]+)"/.exec(panel.webview.html)?.[1];
    expect(instance).toBeTruthy();
    const latest = () => panel.webview.__posted.at(-1) as ImpactView | undefined;
    const results = () => {
      const matches = (panel.webview.__posted as ImpactView[]).filter(view => view.type === "results").at(-1);
      expect(matches).toBeDefined();
      return matches!;
    };
    const analyze = (text = "pay by card", folder = 0) => panel.__receive({ type: "analyze", instance, folder, text });
    const review = (indexes: number[], revision = results().revision) => panel.__receive({ type: "review", instance, revision, indexes });
    return { panel, instance, analyze, review, latest, results };
  };
  return { execute, open, confirm, warning, run, controller, discover, trust };
}

it("shows both real Examples rows and runs only the confirmed Visa row through the Testing profile", async () => {
  const { open, confirm, run, controller } = command();
  const input = vi.spyOn(vscode.window, "showInputBox");
  const pick = vi.spyOn(vscode.window, "showQuickPick");
  const { panel, analyze, review, results, latest } = await open("prompt bypass", { file, line: 9 });
  expect(panel.title).toBe("Impact Analysis (Experimental)");
  expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  expect(input).not.toHaveBeenCalled();
  expect(pick).not.toHaveBeenCalled();
  await analyze();
  expect(results().rows).toEqual([
    { label: "Pay with Visa", description: "checkout.feature:8", detail: expect.stringContaining("Matched"), available: true },
    { label: "Pay with Amex", description: "checkout.feature:9", detail: expect.stringContaining("Matched"), available: true },
  ]);
  confirm.mockResolvedValue("Run" as never);
  await review([0]);
  expect(confirm).toHaveBeenCalledWith("Run 1 selected test?", {
    modal: true, detail: "Pay with Visa (checkout.feature:8)",
  }, "Run", "Compare suggestions");
  expect(run).toHaveBeenCalledOnce();
  const intent = run.mock.calls[0]?.[0].intent;
  expect(intent?.targets).toMatchObject([
    { kind: "scenario", scenario: { filePath: file, line: 8, kind: "outline", name: "Pay with <card>", outlineName: "Pay with <card>" } },
  ]);
  expect(intent?.sourceSnapshots).toMatchObject([{ filePath: file, version: sourceFileVersion(file) }]);
  expect(controller.runs[0]?.outcome.started).toEqual([`${file}:8`]);
  expect(latest()).toEqual({ type: "idle" });
});

it("keeps all ranked suggestions available beyond the report page", async () => {
  await fs.writeFile(file, feature + Array.from({ length: 55 }, (_, n) => `      | TestCard${n} |\n`).join(""));
  const { open, confirm, run } = command();
  const { analyze, review, results } = await open();
  await analyze();
  const { rows } = results();
  expect(rows).toHaveLength(57);
  const index = rows.findIndex(row => row.description === "checkout.feature:64");
  expect(index).toBeGreaterThanOrEqual(0);
  confirm.mockResolvedValue("Run" as never);
  await review([index]);
  expect(run.mock.calls[0]?.[0].intent.targets).toEqual([expect.objectContaining({
    kind: "scenario", scenario: expect.objectContaining({ filePath: file, line: 64, kind: "outline" }),
  })]);
});

it("returns comparison to the original selection for a separate Run confirmation", async () => {
  const { open, confirm, run } = command();
  const { analyze, review } = await open();
  await analyze();
  confirm.mockImplementation(async title => {
    expect(run).not.toHaveBeenCalled();
    return title === "Suggestion comparison" ? "Back to confirmation" as never : "Run" as never;
  });
  confirm.mockResolvedValueOnce("Compare suggestions" as never);
  await review([0]);
  expect(confirm).toHaveBeenNthCalledWith(2, "Suggestion comparison", {
    modal: true, detail: expect.stringMatching(/^Showing 2 of 2 suggestions per method\.\n\nCurrent order\n1\. Pay with Visa \(checkout\.feature:8\)[\s\S]*Maximal marginal relevance \(experimental\)\n/),
  }, "Back to confirmation");
  expect(confirm).toHaveBeenNthCalledWith(3, "Run 1 selected test?", { modal: true, detail: "Pay with Visa (checkout.feature:8)" }, "Run");
  expect(run.mock.calls[0]?.[0].intent.targets).toEqual([expect.objectContaining({
    kind: "scenario", scenario: expect.objectContaining({ line: 8 }),
  })]);
});

it.each(["on disk", "in the editor", "by rediscovery", "by ambiguous discovery"])("rejects the entire selection after a change %s", async (change) => {
  const { open, confirm, warning, run, controller } = command();
  const { analyze, review } = await open();
  await analyze();
  const pendingWarning = new Promise<undefined>(() => {});
  warning.mockReturnValue(pendingWarning);
  confirm.mockImplementation(async () => {
    switch (change) {
      case "on disk": await fs.writeFile(file, feature.replace("Visa", "Debit")); break;
      case "in the editor": Object.assign(hostWorkspace, { textDocuments: [{ uri: vscode.Uri.file(file), isDirty: true }] }); break;
      case "by rediscovery": await provider.discoverTests(); break;
      case "by ambiguous discovery": {
        const duplicate = controller.createTestItem("another-group", "Another group");
        const visa = controller.find(`${file}:8`)!;
        duplicate.children.add(controller.createTestItem(visa.id, visa.label, visa.uri));
        controller.items.add(duplicate);
        break;
      }
    }
    return "Run" as never;
  });
  await review([0, 1]);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("no longer current"));
  if (change === "by ambiguous discovery") {
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("use Group tests by and choose Feature"));
  }
  expect(run).not.toHaveBeenCalled();
  expect(controller.runs).toEqual([]);
});

it("lets pending rediscovery settle after source checks before allowing any selected test to run", async () => {
  const other = path.join(root, "other.feature");
  await fs.writeFile(other, feature);
  const findFiles = vscode.workspace.findFiles;
  const originalFind = vi.mocked(findFiles).getMockImplementation()!;
  vi.mocked(findFiles).mockImplementation(async (...args) => {
    const files = await originalFind(...args);
    return files.some(uri => uri.fsPath === file) ? [...files, vscode.Uri.file(other)] : files;
  });
  const { open, discover, confirm, warning, run, controller } = command(true, [file, other]);
  let finishDiscovery!: (paths: string[]) => void;
  const refreshedFiles = new Promise<string[]>(resolve => {finishDiscovery = resolve;});
  discover.mockResolvedValueOnce([file, other]).mockReturnValueOnce(refreshedFiles);
  const { analyze, review, results } = await open();
  await analyze();
  const { rows } = results();
  const visa = rows.flatMap((row, index) => row.label === "Pay with Visa" ? [{ ...row, index }] : []);
  expect(visa.map(row => row.description)).toEqual(["checkout.feature:8", "other.feature:8"]);
  confirm.mockImplementationOnce(async () => {
    const realpath = nodeFs.realpath;
    vi.spyOn(nodeFs, "realpath").mockImplementationOnce(async file => {
      provider.discoverTests();
      return realpath(file);
    });
    // Release discovery at the next check or when a stale caller hands off to the Run profile.
    const overviewSnapshot = provider.overviewSnapshot.bind(provider);
    vi.spyOn(provider, "overviewSnapshot").mockImplementation(source => {
      if (discover.mock.calls.length === 2) {finishDiscovery([file]);}
      return overviewSnapshot(source);
    });
    const profile = controller.profile("Run")!;
    const runHandler = profile.runHandler;
    vi.spyOn(profile, "runHandler").mockImplementation((...args) => {
      finishDiscovery([file]);
      return runHandler(...args);
    });
    return "Run" as never;
  });
  await review(visa.map(row => row.index));
  expect(discover).toHaveBeenCalledTimes(2);
  expect(provider.testIdToScenarioMap.has(`${other}:8`)).toBe(false);
  expect(run).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("no longer current"));
  expect(controller.runs).toEqual([]);
});

it("rejects a selected Examples row edited through a symlink", async () => {
  const alias = path.join(root, "linked");
  const { open, confirm, warning, run, controller } = command();
  const { analyze, review } = await open();
  await analyze();
  confirm.mockImplementationOnce(async () => {
    await fs.symlink(root, alias, "junction");
    Object.assign(hostWorkspace, { textDocuments: [{ uri: vscode.Uri.file(path.join(alias, path.basename(file))), isDirty: true }] });
    return "Run" as never;
  });
  await review([0]);
  expect(run).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("no longer current"));
  expect(controller.runs).toEqual([]);
});

it.each([false, true])("distinguishes no matches from an unavailable index (limit exceeded: %s)", async limitExceeded => {
  const { open, confirm, run } = command();
  const { analyze, latest } = await open();
  const originalLimit = textIndexLimits.titleWords;
  if (limitExceeded) {Object.assign(textIndexLimits, { titleWords: 1 });}
  try {await analyze("renewal deadlines");}
  finally {Object.assign(textIndexLimits, { titleWords: originalLimit });}
  expect(latest()).toEqual({ type: "notice", message: expect.stringContaining(limitExceeded
    ? "Text analysis is unavailable" : "No tests matched the requirement wording.") });
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("rejects malformed, stale, out-of-range and unavailable selections before any confirmation", async () => {
  const { open, confirm, run, controller } = command();
  const { panel, analyze, review, latest, results } = await open();
  await analyze();
  const old = results().revision;
  controller.find(`${file}:8`)!.range = undefined;
  await analyze();
  expect(results()).toMatchObject({
    rows: [{ label: "Pay with Visa", available: false }, { label: "Pay with Amex", available: true }],
    warnings: expect.arrayContaining([
      expect.stringMatching(/1 suggestion could not be matched.*Group tests by and choose Feature.*Save any changes, refresh Testing, then select Find tests again\./),
    ]),
  });
  await panel.__receive({ type: "review", instance: "another-panel", revision: results().revision, indexes: [1] });
  await review([]);
  await review([1, 1]);
  await review([1], old);
  await review([1, 2]);
  await review([0, 1]);
  expect(latest()).toEqual({ type: "idle" });
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("treats dismissal of the Run confirmation as cancellation and allows another review", async () => {
  const { open, confirm, run } = command();
  const { analyze, review, latest } = await open();
  await analyze();
  await review([0]);
  expect(latest()).toEqual({ type: "idle" });
  expect(confirm).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce("Run" as never);
  await review([0]);
  expect(run).toHaveBeenCalledOnce();
});

it("does not open a panel or inspect files in an untrusted workspace", async () => {
  const { execute, warning, run } = command(false);
  await execute();
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("Trust this workspace"), "Manage Workspace Trust");
  expect(hostWindow.__webviewPanels).toHaveLength(0);
  expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("reuses one tab and delivers its results when the tab becomes visible again", async () => {
  const { open, execute } = command();
  const { panel, analyze, latest } = await open();
  await execute();
  expect(hostWindow.__webviewPanels).toEqual([panel]);
  expect(panel.__revealCount).toBe(1);
  panel.__setViewState(false);
  await analyze();
  expect(latest()).toBeUndefined();
  panel.__setViewState(true);
  expect(latest()).toMatchObject({ type: "results", rows: [
    { label: "Pay with Visa", available: true }, { label: "Pay with Amex", available: true },
  ] });
});

it("delivers an unposted result when revealing the tab", async () => {
  const { open, execute } = command();
  const { panel, analyze, latest } = await open();
  vi.spyOn(panel.webview, "postMessage").mockResolvedValueOnce(false);
  await analyze();
  expect(latest()).toBeUndefined();
  await execute();
  expect(latest()).toMatchObject({ type: "results", rows: [{ label: "Pay with Visa" }, { label: "Pay with Amex" }] });
});

it("keeps folder choices bound to the original local folder and rejects removed folders", async () => {
  const { open } = command();
  const folder = hostWorkspace.workspaceFolders![0]!;
  const other = { name: "Other local folder", uri: vscode.Uri.file(root + "-other"), index: 0 };
  hostWorkspace.workspaceFolders = [other, { ...folder, index: 1 }];
  const { panel, analyze, latest } = await open();
  expect(panel.webview.html).toContain("Other local folder");
  expect(panel.webview.html).toContain("Checkout");
  await analyze("pay by card", 1);
  expect(latest()).toMatchObject({ type: "results", rows: [{ label: "Pay with Visa" }, { label: "Pay with Amex" }] });
  hostWorkspace.workspaceFolders = [other];
  const scans = vi.mocked(vscode.workspace.findFiles).mock.calls.length;
  await analyze("pay by card", 1);
  expect(latest()).toEqual({ type: "notice", message: expect.stringContaining("Workspace folders changed") });
  expect(vi.mocked(vscode.workspace.findFiles).mock.calls).toHaveLength(scans);
});

it("clears the previous review when scanning fails and lets the next scan finish", async () => {
  const { open, confirm, run } = command();
  const { analyze, review, latest, results } = await open();
  await analyze();
  const { revision } = results();
  vi.mocked(vscode.workspace.findFiles).mockRejectedValueOnce(new Error("scan failed"));
  await analyze();
  expect(latest()).toEqual({ type: "notice", message: expect.stringContaining("Could not scan the workspace") });
  await review([0], revision);
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  await analyze();
  expect(results().revision).toBeGreaterThan(revision);
});

it.each(["progress", "panel close", "trust loss"])("aborts an active scan on %s and rejects concurrent actions", async cause => {
  const { open, confirm, run, trust } = command();
  const { analyze, review, results, latest, panel } = await open();
  await analyze();
  const prior = results();
  let start!: (token: vscode.CancellationToken | undefined) => void;
  const started = new Promise<vscode.CancellationToken | undefined>(resolve => {start = resolve;});
  let finish!: (files: vscode.Uri[]) => void;
  const heldFiles = new Promise<vscode.Uri[]>(resolve => {finish = resolve;});
  vi.mocked(vscode.workspace.findFiles).mockImplementationOnce((_, _exclude, _max, token) => {
    start(token);
    return heldFiles;
  });
  const cancellation = new vscode.CancellationTokenSource();
  vi.spyOn(vscode.window, "withProgress").mockImplementationOnce((_, task) => task({ report() {} }, cancellation.token));
  const scanning = analyze();
  const token = await started;
  await review([0], prior.revision);
  const scans = vi.mocked(vscode.workspace.findFiles).mock.calls.length;
  await analyze();
  let drained: Promise<void> | undefined;
  if (cause === "progress") {cancellation.cancel();}
  else if (cause === "panel close") {panel.dispose();}
  else {drained = trust.dispose();}
  finish([]);
  await scanning;
  await drained;
  cancellation.dispose();
  expect(token?.isCancellationRequested).toBe(true);
  expect(vi.mocked(vscode.workspace.findFiles).mock.calls).toHaveLength(scans);
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(latest()).toEqual(cause === "panel close" ? prior : {
    type: "notice", message: expect.stringContaining(cause === "trust loss" ? "Trust this workspace" : "was canceled"),
  });
});

it("cannot run a reviewed selection after the tab is closed and replaced during confirmation", async () => {
  const { open, confirm, run } = command();
  const { analyze, review, panel, instance } = await open();
  await analyze();
  confirm.mockImplementationOnce(async () => {
    panel.dispose();
    const replacement = await open();
    expect(replacement.instance).not.toEqual(instance);
    return "Run" as never;
  });
  await review([0]);
  expect(run).not.toHaveBeenCalled();
  expect(hostWindow.__webviewPanels.at(-1)?.webview.__posted).toEqual([]);
});

it("runs an ordinary scenario matched through a step and ignores unrelated editor buffers", async () => {
  await fs.writeFile(file, "Feature: Checkout\n  Scenario: Card declined\n    When I pay by card\n    Then a receipt appears\n");
  Object.assign(hostWorkspace, { textDocuments: [
    { uri: vscode.Uri.file(file), isDirty: false },
    { uri: vscode.Uri.file(path.join(root, "unsaved.feature")), isDirty: true },
  ] });
  const { open, confirm, run } = command();
  const { analyze, results, review } = await open();
  await analyze("receipt");
  expect(results().rows).toEqual([{
    label: "Card declined", description: "checkout.feature:2",
    detail: expect.stringMatching(/receipt.*receipt appears/), available: true,
  }]);
  confirm.mockResolvedValueOnce("Run" as never);
  await review([0]);
  expect(run.mock.calls[0]?.[0].intent.targets).toMatchObject([
    { kind: "scenario", scenario: { filePath: file, line: 2, name: "Card declined" } },
  ]);
});

it("reports the confirmation cutoff without truncating the actual selection", async () => {
  await fs.writeFile(file, feature + Array.from({ length: 8 }, (_, n) => `      | Card${n} |\n`).join(""));
  const { open, confirm, run } = command();
  const { analyze, results, review } = await open();
  await analyze();
  confirm.mockResolvedValueOnce("Run" as never);
  await review(results().rows.map((_, i) => i));
  expect(confirm).toHaveBeenCalledWith("Run 10 selected tests?", expect.objectContaining({
    detail: expect.stringMatching(/And 2 more selected tests\.$/),
  }), "Run", "Compare suggestions");
  const targets = run.mock.calls[0]?.[0].intent.targets;
  expect(targets).toHaveLength(10);
  expect(targets).toContainEqual(expect.objectContaining({ scenario: expect.objectContaining({ line: 17 }) }));
});

it("keeps the exact selection when optional comparison cannot use a truncated title", async () => {
  await fs.writeFile(file, feature.replace("Pay with <card>", "Pay with <card>…"));
  const { open, confirm, warning, run } = command();
  const { analyze, review } = await open();
  await analyze();
  confirm.mockResolvedValueOnce("Compare suggestions" as never).mockResolvedValueOnce("Run" as never);
  warning.mockResolvedValueOnce("Back to confirmation" as never);
  await review([1]);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("incomplete or unusable wording"),
    { modal: true }, "Back to confirmation");
  expect(run.mock.calls[0]?.[0].intent.targets).toMatchObject([{ scenario: { line: 9 } }]);
});

it("cannot reveal pending results or submit a previous selection once trust is lost", async () => {
  const { open, trust, run, confirm } = command();
  const { analyze, panel, latest, review } = await open();
  panel.__setViewState(false);
  await analyze();
  await trust.dispose();
  panel.__setViewState(true);
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("Trust this workspace") });
  await review([0], 1);
  expect(panel.webview.__posted).toHaveLength(2);
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("rejects overlong wording without scanning and permits a corrected query", async () => {
  const { open } = command();
  const { analyze, latest, results } = await open();
  await analyze("payment ".repeat(101));
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("100 words") });
  expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  await analyze("Visa");
  expect(results().rows).toMatchObject([{ label: "Pay with Visa" }]);
});

it("stops when the Run profile is removed and can retry with a restored profile", async () => {
  const { open, confirm, warning, run } = command();
  const { analyze, review, latest } = await open();
  await analyze();
  confirm.mockResolvedValue("Run" as never);
  vi.spyOn(provider, "registeredRunProfiles", "get").mockReturnValueOnce([]);
  await review([0]);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("Run unavailable"));
  expect(latest()).toEqual({ type: "idle" });
  expect(run).not.toHaveBeenCalled();
  await review([0]);
  expect(run).toHaveBeenCalledOnce();
});

it.each(["start", "source validation", "rediscovery"])("cancels the whole run during %s", async phase => {
  const { open, confirm, run, controller } = command();
  const { analyze, review, latest } = await open();
  await analyze();
  const source = new vscode.CancellationTokenSource();
  vi.spyOn(vscode.window, "withProgress").mockImplementationOnce((_, task) => task({ report() {} }, source.token));
  confirm.mockResolvedValueOnce("Run" as never);
  if (phase === "start") {source.cancel();}
  if (phase === "source validation") {
    const realpath = nodeFs.realpath;
    vi.spyOn(nodeFs, "realpath").mockImplementationOnce(async file => {
      source.cancel();
      return realpath(file);
    });
  }
  if (phase === "rediscovery") {
    const snapshot = provider.overviewSnapshot.bind(provider);
    vi.spyOn(provider, "overviewSnapshot").mockImplementationOnce(async () => {
      const result = await snapshot();
      source.cancel();
      return result;
    });
  }
  await review([0, 1]);
  expect(source.token.isCancellationRequested).toBe(true);
  expect(latest()).toEqual({ type: "idle" });
  expect(run).not.toHaveBeenCalled();
  expect(controller.runs).toHaveLength(0);
  source.dispose();
});
