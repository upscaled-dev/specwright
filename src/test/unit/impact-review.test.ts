import * as fs from "node:fs/promises";
import { promises as nodeFs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { matchFrameworkGraph } from "../../framework-map/graph";
import { textIndexLimits } from "../../framework-map/search";
import type { GraphJob } from "../../framework-map/worker-client";
import { impactReviewForArtifact } from "../../impact-analysis/run-review";
import { ObservationImportStore } from "../../impact-analysis/observation-import-store";
import { WorkspaceNavigationTreeDataProvider } from "../../providers/workspace-navigation-tree-data-provider";
import { PlaywrightBddTestProvider } from "../../test-providers/playwright-bdd-test-provider";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import { sourceFileVersion } from "../../traceability/file-version";
import { executionClientContext } from "../../ui/execution-client-context";
import type { ImpactView } from "../../webview/impact-protocol";
import { window as hostWindow, workspace as hostWorkspace } from "../__mocks__/vscode";
import { captureHandlers, makeCommandManager, makeContext, memento } from "./helpers/command-manager-harness";
import { FakeTestController } from "./helpers/fake-test-controller";
import { fixtureGit } from "./helpers/git-worktree-fixture";

vi.mock(import("../../framework-map/worker-client"), async original => ({
  ...await original(),
  graphInWorker: async (job: GraphJob, signal: AbortSignal) => {
    signal.throwIfAborted();
    return matchFrameworkGraph(job.root, job.scenarios, job.definitions, job);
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
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "specwright-impact-review-")));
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
  const prepare = vi.spyOn(context.executionGateway, "prepare");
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
  return { execute, open, confirm, warning, run, controller, discover, trust, prepare, context };
}

async function committedFixture(mixed = false) {
  const handler = path.join(root, "pay.ts");
  const branch = "SHOP-142-payment";
  const git = (...args: string[]) => fixtureGit(root, ["-c", "core.autocrlf=false", ...args]);
  const implementation = (version: string) => `export async function pay() {\n  return "${version}";\n}\n`;
  const mapped = feature.replace("  Scenario Outline", "  @REQ_SHOP-142 @AC_SHOP-142_1\n  Scenario Outline");
  const moreCases = mixed ? "\n  Scenario: Pay with Debit\n    When I pay by card\n\n  Scenario: Wallet chargeback\n    When I see payment history\n" : "";
  const unknown = path.join(root, "unknown.ts");
  await Promise.all([
    fs.writeFile(file, mapped + "\n  @REQ_SHOP-142 @AC_SHOP-142_2\n  Scenario: Payment history\n    When I see payment history\n" + moreCases),
    fs.writeFile(handler, implementation("before")),
    fs.writeFile(path.join(root, "checkout.steps.ts"), [
      'import { pay } from "./pay";',
      'When("I pay by card", pay);',
      'Then("a receipt appears", async () => {});',
      'When("I see payment history", async () => {});',
    ].join("\n")),
  ]);
  if (mixed) {await fs.writeFile(unknown, "export const unmatched = 'before';\n");}
  git("init", "-q", "-b", "main");
  git("add", "--", "checkout.feature", "checkout.steps.ts", "pay.ts", ...(mixed ? ["unknown.ts"] : []));
  git("commit", "-qm", "initial payment");
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", branch);
  await fs.writeFile(handler, implementation("after"));
  if (mixed) {await fs.writeFile(unknown, "export const unmatched = 'after';\n");}
  git("commit", "-qm", "adjust payment", "--", "pay.ts", ...(mixed ? ["unknown.ts"] : []));
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/17/head", head);
  return { base, head, branch, handler, git };
}

async function commitConfig(git: (...args: string[]) => string) {
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default {};\n");
  git("add", "--", "playwright.config.ts");
  git("commit", "-qm", "set checkout configuration");
}

it("confirms both full suites for one committed map and stops when the first run has no usable evidence", async () => {
  const { git, branch } = await committedFixture();
  const { open, confirm, prepare, run, context } = command();
  const { panel, instance, results } = await open();
  const analyze = () => panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "branch", target: branch, baseline: "main" });
  const benchmark = async (history?: string) => {
    const before = panel.webview.__posted.length;
    await panel.__receive({ type: "benchmark", instance, revision: results().revision, environment: "staging", ...(history && { history }) });
    const reply = (panel.webview.__posted.slice(before) as ImpactView[]).find(value => value.type === "benchmark");
    return reply?.result.state === "unavailable" ? reply.result.message : reply?.result;
  };
  await analyze();
  expect(await benchmark()).toContain("configuration");
  await commitConfig(git);
  await analyze();
  const tags = vi.spyOn(context.config, "tags", "get").mockReturnValue("@smoke");
  expect(await benchmark()).toContain("unfiltered");
  tags.mockRestore();
  for (const name of ["../outside.json", "missing.json", "checkout.feature"]) {
    expect(await benchmark(name)).toContain("could not be verified");
  }
  await fs.writeFile(path.join(root, "history.json"), JSON.stringify({
    version: 1, complete: true, site: "example.atlassian.net", project: "SHOP", suite: "checkout",
    capturedAt: "2026-12-03T12:00:00.000Z", reports: [],
  }));
  const scope = vi.spyOn(context.config, "defectsSuiteId", "get").mockReturnValue("another");
  expect(await benchmark("history.json")).toContain("outside");
  scope.mockRestore();
  confirm.mockResolvedValueOnce(undefined);
  expect(await benchmark("history.json")).toContain("canceled");
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("twice"), expect.objectContaining({
    detail: expect.stringContaining("example.atlassian.net · SHOP · checkout"),
  }), "Run benchmark");
  expect(prepare).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce("Run benchmark" as never);
  expect(await benchmark()).toContain("untraced run");
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0].intent.targets).toEqual([{ kind: "suite" }]);
  const trial = executionClientContext(prepare.mock.calls[0]![0])?.suiteBenchmark;
  expect(trial?.root).toBe(root);
  expect(trial?.runtime).toBeUndefined();
  const signal = new AbortController().signal;
  await trial!.verify(signal);
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default { workers: 1 };\n");
  await expect(trial!.verify(signal)).rejects.toThrow();
}, 25_000);

it.each(["untraced", "traced"])("withdraws the comparison if the user cancels the %s trial in Testing", async stage => {
  const { git, branch } = await committedFixture();
  await commitConfig(git);
  const { open, confirm, prepare, run } = command();
  const { panel, instance, results } = await open();
  await panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "branch", target: branch, baseline: "main" });
  const source = new vscode.CancellationTokenSource();
  const progress = vscode.window.withProgress;
  vi.spyOn(vscode.window, "withProgress").mockImplementation((options, task) =>
    options.title === "Benchmarking the full suite" ? task({ report() {} }, source.token) : progress(options, task));
  const trials: string[] = [];
  run.mockImplementation(async prepared => {
    const trial = executionClientContext(prepare.mock.calls.at(-1)![0])!.suiteBenchmark!;
    const kind = trial.runtime ? "traced" : "untraced";
    trials.push(kind);
    if (stage === kind) {source.cancel();}
    trial.sample = { configuration: "checkout", workers: 1, elapsedMs: 12, population: ["Visa"], cases: [],
      observations: trial.runtime ? 1 : 0, traceIncomplete: false };
    return { identity: prepared.identity, state: "complete", results: [], output: "", passed: 0, failed: 0, durationMs: 12 };
  });
  confirm.mockResolvedValueOnce("Run benchmark" as never);
  const revision = results().revision;
  await panel.__receive({ type: "benchmark", instance, revision, environment: "staging" });
  expect(trials).toEqual(stage === "untraced" ? ["untraced"] : ["untraced", "traced"]);
  expect(panel.webview.__posted).toContainEqual({
    type: "benchmark", revision, result: { state: "unavailable", message: expect.stringContaining("canceled") },
  });
  source.dispose();
}, 15_000);

it("captures mixed evidence from a real Git criterion review while approving only the Visa row", async () => {
  const { base, head } = await committedFixture(true);
  const { open, confirm, prepare, run } = command();
  const { instance, panel, results } = await open();
  await panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "criterion", target: "@AC_SHOP-142_1", baseline: "main",
    wording: "Wallet chargeback" });
  const result = results();
  const byLabel = Object.fromEntries(result.rows.map(row => [row.label, row.kind]));
  expect(byLabel).toMatchObject({ "Pay with Visa": "direct", "Pay with Amex": "direct", "Pay with Debit": "inferred", "Wallet chargeback": "wording" });
  expect(byLabel["Payment history"]).toBeUndefined();
  expect(result.change).toMatchObject({ base, head, unresolved: [expect.stringContaining("unknown.ts")] });
  confirm.mockResolvedValueOnce("Run" as never);
  await panel.__receive({ type: "review", instance, revision: result.revision, traceEnvironment: "staging",
    indexes: [result.rows.findIndex(row => row.label === "Pay with Visa")] });
  const capture = executionClientContext(prepare.mock.calls[0]![0])?.impact;
  expect(capture?.runtime?.environment).toBe("staging");
  expect(capture?.runtime?.hasLine("checkout.feature", 9)).toBe(true);
  expect(capture?.runtime?.hasLine("outside.ts", 1)).toBe(false);
  const claimed = capture?.review;
  expect(claimed?.rows).toMatchObject([{ label: "Pay with Visa", file: "checkout.feature", line: 9 }]);
  expect(claimed?.analysis?.approvedKinds).toEqual([byLabel["Pay with Visa"]]);
  expect(Object.fromEntries((claimed?.analysis?.rows ?? []).map(row => [row.label, row.kind]))).toEqual({
    "Pay with Amex": "direct", "Pay with Debit": "inferred", "Wallet chargeback": "wording",
  });
  expect(claimed?.analysis?.unresolved).toEqual(result.change?.unresolved);
  expect(run.mock.calls[0]?.[0].intent.targets).toMatchObject([{ kind: "scenario", scenario: { filePath: file, line: 9 } }]);
}, 15_000);

it("delivers a hidden scan result before the saved story list even if the first post is delayed and fails", async () => {
  const { open } = command();
  const { panel, instance, analyze, results } = await open();
  await panel.__receive({ type: "ready", instance });
  panel.__setViewState(false);
  await analyze();
  manager.openSavedImpact({ key: "SHOP-142" });
  expect(panel.webview.__posted).toHaveLength(0);
  let complete!: (posted: boolean) => void;
  const blocked = new Promise<boolean>(resolve => {complete = resolve;});
  const post = vi.spyOn(panel.webview, "postMessage").mockReturnValueOnce(blocked);
  panel.__setViewState(true);
  expect(post.mock.calls.map(([view]) => (view as ImpactView).type)).toEqual(["results"]);
  panel.__setViewState(false);
  panel.__setViewState(true);
  complete(false);
  await vi.waitFor(() => expect((panel.webview.__posted as ImpactView[]).map(view => view.type)).toEqual(["results", "saved-runs"]));
  expect(results().rows[0]?.label).toBe("Pay with Visa");
  expect(panel.webview.__posted[1]).toMatchObject({ type: "saved-runs", story: "SHOP-142" });
});

function watchSourceNavigation() {
  vi.spyOn(vscode.Uri, "joinPath").mockImplementation((base, ...segments) => vscode.Uri.file(path.join(base.fsPath, ...segments)));
  vi.spyOn(vscode.workspace, "openTextDocument").mockImplementation(async arg => {
    const uri = arg as vscode.Uri;
    const text = await fs.readFile(uri.fsPath, "utf8");
    const lines = text.split("\n");
    return { uri, isDirty: false, lineCount: lines.length, getText: () => text,
      lineAt: (line: number) => ({ range: new vscode.Range(line, 0, line, lines[line]!.length) }) } as vscode.TextDocument;
  });
  return vi.spyOn(vscode.window, "showTextDocument");
}

it("reviews the same committed examples by criterion, branch and local pull request and opens their exact evidence", async () => {
  const { base, head, branch, handler, git } = await committedFixture();
  await fs.writeFile(path.join(root, "notes.txt"), "Unrelated notes\n");
  git("add", "--", "notes.txt");
  const show = watchSourceNavigation();
  const { open, confirm, run } = command();
  const { instance, panel, results, review } = await open();
  for (const [mode, target] of [["criterion", "@AC_SHOP-142_01"], ["branch", branch], ["pull-request", "17"]]) {
    await panel.__receive({ type: "analyze-change", instance, folder: 0, mode, target, baseline: "main" });
    const result = results();
    expect(result.change).toMatchObject({ base, head });
    expect(result.change?.criterion).toBe(mode === "criterion" ? "SHOP-142 AC-1" : undefined);
    expect(result.rows).toMatchObject([
      { label: "Pay with Visa", description: "checkout.feature:9", available: true, testSource: true, changedSource: "pay.ts:2" },
      { label: "Pay with Amex", description: "checkout.feature:10", available: true, testSource: true, changedSource: "pay.ts:2" },
    ]);
    expect(result.rows[0]?.detail).toContain("When I pay by card");
    if (mode === "criterion") {expect(result.rows[0]?.detail).toContain("Mapped to SHOP-142 AC-1");}
  }
  for (const [target, absolute, line] of [["test", file, 8], ["change", handler, 1]] as const) {
    await panel.__receive({ type: "open", instance, revision: results().revision, index: 0, target });
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ uri: expect.objectContaining({ fsPath: absolute, scheme: "file" }) }),
      expect.objectContaining({ selection: expect.objectContaining({ start: new vscode.Position(line, 0) }) }));
  }
  confirm.mockResolvedValueOnce("Run" as never);
  await review([0]);
  expect(run.mock.calls[0]?.[0].intent.targets).toMatchObject([{ kind: "scenario", scenario: { filePath: file, line: 9 } }]);
}, 15_000);

it("rejects an unknown criterion, an ambiguous baseline and a pull request moved during confirmation", async () => {
  const { base, git } = await committedFixture();
  const { open, confirm, run } = command();
  const { instance, panel, latest, review, results } = await open();
  const analyze = (mode: string, target: string, baseline = "main") => panel.__receive({
    type: "analyze-change", instance, folder: 0, mode, target, baseline,
  });
  await analyze("criterion", "@AC_SHOP-142_12");
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("No committed tests map to SHOP-142 AC-12") });
  git("tag", "main", "HEAD");
  await analyze("pull-request", "17");
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("baseline name is ambiguous") });
  await analyze("pull-request", "17", "refs/heads/main");
  expect(results().rows[0]?.label).toBe("Pay with Visa");
  confirm.mockImplementationOnce(async () => {
    git("update-ref", "refs/pull/17/head", base);
    return "Run" as never;
  });
  await review([0]);
  expect(confirm).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("Check out the commit at refs/pull/17/head") });
});

it("rejects worktree source bytes that differ from HEAD and unsaved source edits before navigation", async () => {
  const { handler, branch, git } = await committedFixture();
  const { open } = command();
  const { instance, panel, latest, results } = await open();
  const source = await fs.readFile(handler, "utf8");
  const analyze = () => panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "branch", target: branch, baseline: "main" });
  await fs.writeFile(handler, source.replace("after", "local"));
  await analyze();
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("pay.ts differs from the checked-out commit") });
  git("add", "--", "pay.ts");
  await fs.writeFile(handler, source);
  await analyze();
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("Reviewed source files have staged changes") });
  git("restore", "--staged", "--", "pay.ts");
  await analyze();
  const url = vscode.Uri.file(handler);
  Object.assign(hostWorkspace, { textDocuments: [{ isDirty: true, uri: url }] });
  vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue({ uri: url, isDirty: true } as vscode.TextDocument);
  const show = vi.spyOn(vscode.window, "showTextDocument");
  await panel.__receive({ type: "open", instance, revision: results().revision, index: 0, target: "change" });
  expect(show).not.toHaveBeenCalled();
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("Save any open edits to pay.ts") });
}, 15_000);

it("never asks the editor to load a changed source destination", async () => {
  const { handler, branch } = await committedFixture();
  const { open } = command();
  const { instance, panel, latest, results } = await open();
  await panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "branch", target: branch, baseline: "main" });
  expect(results().rows[0]?.changedSource).toBe("pay.ts:2");
  await fs.unlink(handler);
  await fs.mkdir(handler);
  const document = vi.spyOn(vscode.workspace, "openTextDocument");
  await panel.__receive({ type: "open", instance, revision: results().revision, index: 0, target: "change" });
  expect(document).not.toHaveBeenCalled();
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("The checked-out change or framework map has changed") });
});

it("rejects a missing tracked handler even when exact criterion tags still map to test rows", async () => {
  const { handler, git } = await committedFixture();
  git("update-index", "--skip-worktree", "pay.ts");
  await fs.unlink(handler);
  const { open, confirm, run } = command();
  const { instance, panel, latest } = await open();
  await panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "criterion", target: "@AC_SHOP-142_1", baseline: "main" });
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringContaining("Tracked source pay.ts is unavailable") });
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("keeps exact tests reviewable when a historical feature exceeds the supported changed-line size", async () => {
  const { branch, git } = await committedFixture();
  git("switch", "-q", "main");
  await fs.appendFile(file, `#${"x".repeat(6 * 1024 * 1024)}\n`);
  git("commit", "-qm", "extend historical feature", "--", "checkout.feature");
  git("switch", "-q", branch);
  const { open } = command();
  const { instance, panel, results } = await open();
  await panel.__receive({ type: "analyze-change", instance, folder: 0, mode: "branch", target: branch, baseline: "main" });
  const result = results();
  expect(result.rows.find(row => row.label === "Pay with Visa")).toMatchObject({
    description: "checkout.feature:9", testSource: true, available: true,
    detail: expect.stringContaining("The changed line is unavailable in this checkout"),
  });
  expect(result.rows.find(row => row.label === "Pay with Visa")?.changedSource).toBeUndefined();
}, 15_000);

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

function savedPaymentArtifact() {
  const scenario = { filePath: file, line: 8, name: "Pay with Visa", kind: "scenario" as const };
  const revision = { base: "a".repeat(40), head: "b".repeat(40) };
  const source = { repositoryId: "c".repeat(64), revision: revision.head, graphFingerprint: "d".repeat(64) };
  const approved = { file: "checkout.feature", line: 8, label: scenario.name, reason: "Payment handler changed" };
  const artifact = {
    id: "cards", createdAt: 1, state: "complete" as const, selection: { kind: "scenario" as const, scenario },
    preflight: [], shards: [], results: [{ scenario, outcome: "passed" as const, attempts: 1, durationMs: 2, flaky: false,
      evidenceRefs: [], sourceBinding: { repositoryId: source.repositoryId, revision: revision.head, sourceState: "committed" as const } }],
  };
  const impact = { root, branch: "cards", source, revision, rows: [approved],
    selection: { mode: "criterion" as const, target: "@AC_SHOP-142_1" } };
  return { artifact, impact, approved };
}

it("scopes saved reports to the chosen story, rejects a foreign ID and restores the full list on request", async () => {
  const { open, context } = command();
  const store = new RunArtifactStore(memento(), context.logger);
  Object.assign(context, { runArtifactStore: store });
  const { artifact, impact, approved } = savedPaymentArtifact();
  store.append({ ...artifact, id: "unrelated" });
  store.append({ ...artifact, id: "branch", impact: { ...impact, selection: { mode: "branch", target: "cards" } } });
  manager.openSavedImpact({ key: "SHOP-142", criterion: "AC-1" });
  const { panel, instance, latest } = await open();
  await panel.__receive({ type: "ready", instance });
  expect(latest()).toEqual({ type: "saved-runs", story: "SHOP-142 AC-1", runs: [] });
  store.append({ ...artifact, impact });
  expect(latest()).toMatchObject({ type: "saved-runs", runs: [{ id: "cards" }] });
  await panel.__receive({ type: "saved-run", instance, id: "branch" });
  expect(latest()).toEqual({ type: "saved-run", run: undefined });
  manager.openSavedImpact({ key: "SHOP-142" });
  expect(latest()).toMatchObject({ story: "SHOP-142", runs: [{ id: "cards" }] });
  await panel.__receive({ type: "saved-run", instance, id: "cards" });
  expect(latest()).toMatchObject({ type: "saved-run", run: {
    id: "cards", criterion: "SHOP-142 AC-1", rows: [{ ...approved, selected: true, outcome: "passed" }],
  } });
  await panel.__receive({ type: "close-saved-runs", instance });
  await panel.__receive({ type: "saved-runs", instance });
  expect(latest()).toMatchObject({ type: "saved-runs", runs: [{ id: "cards" }, { id: "branch" }] });
});

it("does not retry a saved detail cleared while its post was held and the panel was hidden", async () => {
  const { open, context } = command();
  const store = new RunArtifactStore(memento(), context.logger);
  Object.assign(context, { runArtifactStore: store });
  const { artifact, impact } = savedPaymentArtifact();
  store.append({ ...artifact, impact });
  manager.openSavedImpact({ key: "SHOP-142" });
  const { panel, instance } = await open();
  await panel.__receive({ type: "ready", instance });
  expect(panel.webview.__posted.at(-1)).toMatchObject({ type: "saved-runs", runs: [{ id: "cards" }] });

  let finishPost!: (posted: boolean) => void;
  const heldPost = new Promise<boolean>(resolve => {finishPost = resolve;});
  const post = vi.spyOn(panel.webview, "postMessage").mockReturnValueOnce(heldPost);
  await panel.__receive({ type: "saved-run", instance, id: "cards" });
  expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "saved-run", run: expect.objectContaining({ id: "cards" }) }));
  panel.__setViewState(false);
  expect(store.clear()).toBe(1);
  panel.__setViewState(true);
  finishPost(false);
  await vi.waitFor(() => expect(panel.webview.__posted.at(-1)).toMatchObject({ type: "saved-runs", story: "SHOP-142", runs: [] }));
  expect(post.mock.calls.map(([view]) => (view as ImpactView).type)).toEqual(["saved-run", "saved-runs"]);
});

it.each(["eviction", "clear while visible", "story switch", "retained run"])("checks a detail queued behind a refresh after %s", async change => {
  const { open, context } = command();
  const store = new RunArtifactStore(memento(), context.logger);
  Object.assign(context, { runArtifactStore: store });
  const { artifact, impact } = savedPaymentArtifact();
  store.append({ ...artifact, impact });
  if (change === "eviction") {
    for (let i = 0; i < 9; i++) {store.append({ ...artifact, id: `ordinary-${i}` });}
  }
  manager.openSavedImpact({ key: "SHOP-142" });
  const { panel, instance } = await open();
  await panel.__receive({ type: "ready", instance });
  expect(panel.webview.__posted.at(-1)).toMatchObject({ type: "saved-runs", runs: [{ id: "cards" }] });

  let finishRefresh!: () => void;
  const heldRefresh = new Promise<void>(resolve => {finishRefresh = resolve;});
  const deliver = panel.webview.postMessage.bind(panel.webview);
  const post = vi.spyOn(panel.webview, "postMessage").mockImplementationOnce(view => heldRefresh.then(() => deliver(view)));
  panel.__setViewState(true);
  await panel.__receive({ type: "saved-run", instance, id: "cards" });
  expect(post).toHaveBeenCalledTimes(1);
  if (change === "story switch") {manager.openSavedImpact({ key: "SHOP-143" });}
  else if (change === "clear while visible") {expect(store.clear()).toBe(1);}
  else {store.append({ ...artifact, id: "ordinary-newest" });}
  expect(store.list().some(run => run.id === "cards")).toBe(change === "story switch" || change === "retained run");
  finishRefresh();

  if (change === "retained run") {
    await vi.waitFor(() => expect(panel.webview.__posted.at(-1)).toMatchObject({ type: "saved-run", run: { id: "cards" } }));
    expect(post.mock.calls.map(([view]) => (view as ImpactView).type)).toEqual(["saved-runs", "saved-runs", "saved-run"]);
  } else {
    const story = change === "story switch" ? "SHOP-143" : "SHOP-142";
    await vi.waitFor(() => expect(panel.webview.__posted.at(-1)).toMatchObject({ type: "saved-runs", story, runs: [] }));
    expect(post.mock.calls.map(([view]) => (view as ImpactView).type)).toEqual(["saved-runs", "saved-runs"]);
  }
});

it("applies only approved shared equivalents and invalidates results when a teammate changes the version", async () => {
  const { open, confirm, run } = command();
  const { panel, instance, results, review } = await open();
  const scope = { project: "SHOP", domain: "payments" };
  const send = (type: string, fields = {}) => panel.__receive({ type, instance, folder: 0, scope, ...fields });
  const current = () => (panel.webview.__posted as ImpactView[]).filter(message => message.type === "knowledge").at(-1)!.view;
  const search = (text: string) => panel.__receive({ type: "analyze", instance, folder: 0, text, knowledge: scope });
  const proposal = { term: "visa", alternative: "wallet" };
  await send("knowledge-load");
  expect(current().version).toBe(0);
  await send("knowledge-review", proposal);
  expect(current().proposal?.eligible).toBe(false);
  await send("knowledge-approve", { relation: "equivalent" });
  expect(confirm).not.toHaveBeenCalled();
  await search("pay by Visa from a wallet");
  await search("use a Visa wallet");
  await send("knowledge-review", proposal);
  await send("knowledge-correction", { text: "My private wallet correction" });
  expect(current().proposal?.conflicting).toMatchObject([{ origin: "reviewer-correction" }]);
  confirm.mockResolvedValueOnce("Approve knowledge" as never);
  panel.__setViewState(false);
  await send("knowledge-approve", { relation: "equivalent" });
  panel.__setViewState(true);
  await vi.waitFor(() => expect(current().version).toBe(1));
  expect(current().glossary).toEqual([{ ...proposal, relation: "equivalent" }]);
  expect(panel.webview.__posted).toContainEqual({ type: "notice", message: expect.stringContaining("Approved knowledge changed") });
  await search("wallet");
  expect(results().rows.map(row => row.label)).toEqual(["Pay with Visa"]);
  const directory = path.join(root, ".specwright");
  const [name] = await fs.readdir(directory);
  const snapshot = await fs.readFile(path.join(directory, name!), "utf8");
  expect(snapshot).not.toContain("private");
  await fs.writeFile(path.join(directory, name!), "invalid");
  await review([0]);
  expect(run).not.toHaveBeenCalled();
  await search("Visa");
  expect(results().warnings).toContain("Approved knowledge is unavailable for this review.");
});

it("uses a glossary for a matching Jira project only and keeps malformed knowledge out of the committed review", async () => {
  await committedFixture(true);
  const { open } = command();
  const { panel, instance, results } = await open();
  const knowledge = { project: "SHOP", domain: "payments" };
  const action = { type: "analyze-change", instance, folder: 0, mode: "criterion", target: "@AC_SHOP-142_1",
    baseline: "main", wording: "reversal" };
  const folder = path.join(root, ".specwright");
  await fs.mkdir(folder);
  const snapshot = path.join(folder, "impact-knowledge.SHOP.payments.v1.json");
  await fs.writeFile(snapshot, JSON.stringify({ schemaVersion: 1, version: 1, scope: knowledge, rules: [],
    glossary: [{ term: "chargeback", alternative: "reversal", relation: "equivalent" }] }));
  const suggestions = () => results().rows.filter(row => row.kind === "wording").map(row => row.label);
  await panel.__receive({ ...action, knowledge });
  expect(suggestions()).toContain("Wallet chargeback");
  await panel.__receive({ ...action, knowledge: { ...knowledge, domain: "billing" } });
  expect(suggestions()).not.toContain("Wallet chargeback");
  await panel.__receive({ ...action, knowledge: { ...knowledge, project: "ACME" } });
  expect(suggestions()).not.toContain("Wallet chargeback");
  expect(results().warnings).toContain("Approved knowledge applies to its own project and domain.");
  await fs.writeFile(snapshot, "incomplete");
  await panel.__receive({ ...action, knowledge });
  expect(suggestions()).not.toContain("Wallet chargeback");
  expect(results().rows.map(row => row.label)).toContain("Pay with Visa");
  expect(results().warnings).toContain("Approved knowledge is unavailable for this review.");
}, 20_000);

it("round-trips the selected saved evidence through private import and isolates old runs and invalid paths", async () => {
  const { open, context } = command();
  const store = new RunArtifactStore(memento(), context.logger);
  const storage = path.join(root, "private");
  Object.assign(context, { runArtifactStore: store, observationImports: new ObservationImportStore(storage) });
  const { artifact, impact, approved } = savedPaymentArtifact();
  const runtime = { environment: "stage", incomplete: false, attempts: [{
    file: approved.file, line: approved.line, project: "checkout", projectId: "checkout", invocation: 1, repetition: 1,
    attempt: 1, status: "passed" as const, truncated: false, locations: [
      { kind: "assertion" as const, file: "pay.ts", line: 6, outcome: "passed" as const },
    ],
  }] };
  const review = impactReviewForArtifact(artifact, impact, runtime);
  expect(review?.runtime).toBeDefined();
  store.append({ ...artifact, impact: review! });
  const { instance, panel } = await open();
  const send = async (message: object) => {
    const start = panel.webview.__posted.length;
    await panel.__receive({ ...message, instance });
    return (panel.webview.__posted.slice(start) as ImpactView[]).find(value => value.type === "observation-library" || value.type === "observation-exported");
  };
  const output = { type: "observation-export", id: artifact.id, path: "run.json", origin: "local" };
  const browse = { type: "observation-history", folder: 0 };
  const load = { type: "observation-import", path: output.path, folder: 0 };
  const file = path.join(root, output.path);
  await send({ type: "saved-runs" });
  await send({ type: "saved-run", id: artifact.id });
  await send({ ...output, id: "stale" });
  await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
  await send(output);
  const exported = await fs.readFile(file, "utf8");
  expect(JSON.parse(exported)).toMatchObject({ origin: output.origin, source: impact.source, attempts: runtime.attempts });
  await send({ ...output, origin: "overwrite" });
  expect(await fs.readFile(file, "utf8")).toEqual(exported);
  expect(await send(browse)).toMatchObject({ library: { accepted: 0 } });
  expect(await send(load)).toMatchObject({ library: { accepted: 1 } });
  expect(await send(load)).toMatchObject({ library: { accepted: 1 } });
  await fs.writeFile(file, "{}");
  await send(load);
  expect(await send(browse)).toMatchObject({ library: { accepted: 1, conflicts: 0 } });
  const directory = path.join(storage, "impact-observations");
  const [key] = await fs.readdir(directory);
  await fs.writeFile(path.join(directory, key!, "import-1.json"), "invalid");
  expect(await send(browse)).toMatchObject({ clear: true, message: expect.stringContaining("damaged") });
  Object.assign(context, { observationImports: undefined });
  expect(await send(browse)).toMatchObject({ message: expect.stringContaining("storage is unavailable") });
  expect(await send({ ...browse, folder: 98 })).toBeUndefined();
});

it("pins a reviewed rule to its linked tests and retires live execution when its exported map opens", async () => {
  const { head } = await committedFixture(true);
  const { open, confirm, run } = command();
  const { instance, panel, results, review, latest } = await open();
  const scope = { project: "SHOP", domain: "payments" };
  const rule = { criterion: "@AC_SHOP-142_1", capability: "Checkout", wording: "Charge a card once." };
  const explore = { type: "capability-explore", instance, folder: 0, scope, criterion: rule.criterion, version: 1 };
  const send = async (message: object) => {
    const start = panel.webview.__posted.length;
    await panel.__receive({ instance, ...message });
    return (panel.webview.__posted.slice(start) as ImpactView[]).find(view => view.type !== "idle");
  };
  confirm.mockResolvedValueOnce("Approve knowledge" as never);
  await send({ type: "knowledge-rule", folder: 0, scope, ...rule });
  expect(await send({ ...explore, version: 2 })).toMatchObject({ type: "notice" });
  await send(explore);
  const { revision, rows, capability } = results();
  expect(capability).toMatchObject({ rule, scope, story: "SHOP-142", knowledgeVersion: 1, source: { revision: head } });
  expect(rows.map(row => row.label).sort()).toEqual(["Pay with Amex", "Pay with Visa"]);
  const index = rows.findIndex(row => row.label === "Pay with Visa");
  const inspect = { type: "capability-inspect", revision, index, dates: {} };
  expect(await send({ ...inspect, revision: revision + 1 })).toBeUndefined();
  const inspected = await send(inspect);
  expect(inspected).toMatchObject({ type: "capability-path", path: { nodes: expect.arrayContaining([
    expect.objectContaining({ type: "Step definition", file: "checkout.steps.ts", line: 2 }),
    expect.objectContaining({ type: "Handler", file: "pay.ts", line: 1 }),
  ]) } });
  const show = watchSourceNavigation();
  const target = inspected?.type === "capability-path" && inspected.path?.nodes.find(node => node.type === "Handler");
  expect(target).toBeTruthy();
  const source = { type: "capability-source", revision, index, node: target && target.id };
  await send({ ...source, index: 1 - index });
  expect(show).not.toHaveBeenCalled();
  await send(source);
  expect(show.mock.calls.at(-1)?.[0]).toMatchObject({ uri: { fsPath: path.join(root, "pay.ts") } });
  expect(show.mock.calls.at(-1)?.[1]).toMatchObject({ selection: { start: { line: 0 } } });
  const preview = { type: "capability-preview", revision, indexes: [index], filter: "Visa", dates: {} };
  const save = { ...preview, type: "capability-export", path: "visa.json" };
  expect(await send(save)).toMatchObject({ message: expect.stringContaining("Preview") });
  expect(await send(preview)).toMatchObject({ preview: { exampleCount: 1, selectedCount: 1, observationCount: 0, complete: false } });
  expect(await send({ ...save, indexes: [] })).toMatchObject({ message: expect.stringContaining("Preview") });
  expect(await send(save)).toMatchObject({ type: "capability-exported", message: expect.stringContaining("Exported") });
  const reopen = { type: "capability-reopen", folder: 0, path: save.path };
  expect(await send({ ...reopen, path: "missing.json" })).toMatchObject({ type: "capability-reopened", message: expect.any(String) });
  expect(await send(reopen)).toMatchObject({ snapshot: { pin: capability, filter: "visa", examples: [{ label: "Pay with Visa", selected: true }] } });
  confirm.mockClear();
  await review([index]);
  expect(confirm).not.toHaveBeenCalled();
  await send(explore);
  await fs.writeFile(file, feature);
  await send({ ...inspect, revision: results().revision });
  expect(latest()).toMatchObject({ type: "notice" });
  expect(run).not.toHaveBeenCalled();
}, 20_000);

it("rejects an Explore button from a different branch with the same rule version", async () => {
  await committedFixture();
  const { open, confirm, run } = command();
  const { panel, instance, latest, results, review } = await open();
  const scope = { project: "SHOP", domain: "payments" };
  const rule = { criterion: "@AC_SHOP-142_1", capability: "Checkout", wording: "Charge a card once." };
  const load = { type: "knowledge-load", instance, folder: 0, scope };
  const explore = { ...load, type: "capability-explore", criterion: rule.criterion, version: 1 };
  const folder = path.join(root, ".specwright");
  const replace = (wording: string) => fs.writeFile(path.join(folder, "impact-knowledge.SHOP.payments.v1.json"),
    JSON.stringify({ schemaVersion: 1, version: 1, scope, rules: [{ ...rule, wording }], glossary: [] }));
  await fs.mkdir(folder);
  await replace(rule.wording);
  await panel.__receive(load);
  await panel.__receive(explore);
  const revision = results().revision;
  await replace("A second charge is allowed.");
  await panel.__receive(explore);
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringMatching(/changed|again/i) });
  await review([0], revision);
  expect(confirm).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  await panel.__receive(load);
  await panel.__receive(explore);
  expect(results().capability?.rule.wording).toBe("A second charge is allowed.");
  const current = { instance, revision: results().revision, filter: "visa", indexes: [], dates: {} };
  await panel.__receive({ ...current, type: "capability-preview" });
  const find = vi.mocked(vscode.workspace.findFiles);
  const scan = find.getMockImplementation()!;
  find.mockImplementationOnce(async (...args) => {
    await replace("A third charge is allowed.");
    return scan(...args);
  });
  await panel.__receive({ ...current, type: "capability-export", path: "changed.json" });
  await expect(fs.access(path.join(root, "changed.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(latest()).toMatchObject({ type: "notice", message: expect.stringMatching(/changed|again/i) });
}, 20_000);
