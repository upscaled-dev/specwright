import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as collection from "../../core/standard-playwright/collection";
import * as playwrightProof from "../../core/standard-playwright/proof";
import { sourceTextFingerprint } from "../../traceability/file-version";
import { copyPlaywrightPackages, operationFixture } from "./helpers/standard-playwright-operation";
import { ExecutionAdmission, ExecutionAdmissionBlockedError } from "../../core/execution-admission";
import { UnavailableCoreExecutionGateway } from "../../core/core-client";
import { CORE_SCHEMA_PROFILE, ExecutionSelectionOwner, SelectedExecutionGateway } from "../../core/execution-engine";
import { ExtensionConfig } from "../../core/extension-config";
import type { CollectedPlaywrightCase } from "../../core/standard-playwright/collection-report";
import { supportsProofRuntime } from "../../core/standard-playwright/evidence";
import { ExecutionAlreadyRunningError } from "../../core/execution-gateway";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { DefectHistory } from "../../defects/defect-history";
import { DefectsPanel } from "../../defects/defects-panel";
import { FeatureParser } from "../../parsers/feature-parser";
import { TestInsights } from "../../test-insights/panel";
import {
  DEBUG_STANDARD_PLAYWRIGHT_TEST, LOAD_STANDARD_PLAYWRIGHT_TESTS, OPEN_STANDARD_PLAYWRIGHT_SOURCE,
  RUN_STANDARD_PLAYWRIGHT_TEST, StandardPlaywrightDiscovery,
} from "../../test-providers/standard-playwright-discovery";
import { StandardPlaywrightResults } from "../../test-providers/standard-playwright-results";
import { Logger } from "../../utils/logger";
import type { DefectsHostMessage } from "../../webview/defects-protocol";
import { utcDay, type InsightsUpdate } from "../../webview/test-insights-protocol";
import { WorkspaceOverview } from "../../workspace-overview/workspace-overview";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import { FakeTestController, type FakeTestItem } from "./helpers/fake-test-controller";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";
import { fakeDoc, makeCommandManager, makeContext } from "./helpers/command-manager-harness";
import { __fireFileWatcher, window as mockWindow } from "../__mocks__/vscode";

const repo = path.resolve(__dirname, "../../..");
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const core = new UnavailableCoreExecutionGateway({ engine: "core-client", schemaProfile: CORE_SCHEMA_PROFILE });
const testImport = 'import { test } from "@playwright/test";';

describe("Testing Playwright collection with the installed CLI", () => {
  let scratch: string;
  let workspace: string;
  let reporterDir: string;

  beforeAll(async () => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "specwright-collection-")));
    workspace = path.join(scratch, "checkout");
    reporterDir = path.join(scratch, "dist");
    await build({
      absWorkingDir: repo,
      entryPoints: {
        "standard-playwright-collection-reporter": "src/core/standard-playwright/collection-reporter.ts",
        "standard-playwright-proof-bridge": "src/core/standard-playwright/bridge.ts",
        "standard-playwright-proof-reporter": "src/core/standard-playwright/reporter.ts",
      },
      outdir: reporterDir, bundle: true, platform: "node", format: "cjs",
    });
    copyPlaywrightPackages(workspace);
  }, 20_000);

  beforeEach(() => {
    const specs = path.join(workspace, "specs");
    fs.rmSync(specs, { recursive: true, force: true });
    fs.mkdirSync(path.join(specs, "custom-generated"), { recursive: true });
  });

  afterEach(() => {vi.restoreAllMocks();});
  afterAll(() => {if (scratch) {fs.rmSync(scratch, { recursive: true, force: true });}});

  function setup(root = workspace) {
    const originalFolders = vscode.workspace.workspaceFolders;
    const cwd = vscode.Uri.file(root);
    Object.assign(vscode.workspace, { workspaceFolders: [{ uri: cwd, name: "checkout", index: 0 }] });
    const controller = new FakeTestController();
    const createController = vi.spyOn(vscode.tests, "createTestController").mockReturnValue(controller as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const confirm = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation((...args: unknown[]) =>
      Promise.resolve(args.at(-1) === "Load Playwright tests" ? "Load Playwright tests" : undefined) as never);
    const progress = new vscode.CancellationTokenSource();
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      task({ report: () => {} }, progress.token));
    const signals = new vscode.EventEmitter<void>();
    const registered = new Map<string, (...args: unknown[]) => unknown>();
    vi.spyOn(vscode.commands, "registerCommand").mockImplementation((name, handler) => {
      registered.set(name, handler);
      return { dispose: () => registered.delete(name) };
    });
    // The collector owns the selected gateway slot. No legacy execution is needed for this route.
    const gateway = new SelectedExecutionGateway(new ExecutionSelectionOwner(), { "legacy-direct": core, "core-client": core },
      () => discovery.ownsWorkspace);
    const trust = new WorkspaceTrust(() => true);
    const state = new Map<string, unknown>();
    const update = vi.fn(async (key: string, value: unknown) => {state.set(key, structuredClone(value));});
    const storage = fs.mkdtempSync(path.join(scratch, "results-"));
    const context = {
      extensionUri: vscode.Uri.file(repo), storageUri: vscode.Uri.file(storage),
      workspaceState: { get: (key: string, fallback?: unknown) => state.get(key) ?? fallback, update }, secrets: {},
    } as unknown as vscode.ExtensionContext;
    const logger = Logger.create();
    const config = ExtensionConfig.create(undefined, false);
    const history = new DefectHistory(context.workspaceState, FeatureParser.create(logger));
    const credentials = new XrayCredentialStore(context.secrets, trust);
    const defects = new DefectsPanel(context, history, credentials, trust, config, logger);
    const insights = new TestInsights(context, config, history, logger, () => "Development", trust);
    const results = new StandardPlaywrightResults(history, insights, () => "Development", logger);
    const discovery = new StandardPlaywrightDiscovery(gateway, trust, new ExecutionAdmission(), reporterDir, logger, results);
    const commands = makeCommandManager(makeContext({ executionGateway: gateway, workspaceTrust: trust,
      standardPlaywright: discovery, defects, testInsights: insights }));
    commands.registerCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext);
    const overview = new WorkspaceOverview(
      { overviewSnapshot: async () => ({ features: 3, scenarios: 4, examples: 2 }), onDidChangeDiscovery: signals.event },
      { cachedStepUsageSummary: async () => undefined, onDidChangeStepHealth: signals.event, stepsPanelActive: false },
      insights,
      history,
    );
    const view = () => (vscode.window as unknown as { __webviewPanels: Array<{ webview: {
      html: string; options: { enableCommandUris: string[] };
    } }> }).__webviewPanels.at(-1)?.webview;
    const visible = async () => {
      await tick();
      return JSDOM.fragment(view()?.html ?? "");
    };
    const load = (...args: unknown[]) => registered.get(LOAD_STANDARD_PLAYWRIGHT_TESTS)?.(...args);
    const source = (...items: unknown[]) => registered.get(OPEN_STANDARD_PLAYWRIGHT_SOURCE)?.(...items);
    const leaf = (project: string, label: string): FakeTestItem => {
      let found: FakeTestItem | undefined;
      controller.items.get(`project:${project}`)?.children.forEach((item) => {
        if (item.label === label) {found = item;}
      });
      if (!found) {throw new Error(`Missing Testing leaf ${project} · ${label}.`);}
      return found;
    };
    return { discovery, overview, gateway, controller, createController, visible, load, source, registered, view, leaf, info, error, confirm, progress,
      history, insights, storage, update,
      async dispose() {
        overview.dispose();
        discovery.dispose();
        commands.dispose();
        await defects.dispose();
        await insights.dispose();
        history.dispose();
        credentials.dispose();
        await gateway.dispose();
        await trust.dispose();
        signals.dispose();
        progress.dispose();
        Object.assign(vscode.workspace, { workspaceFolders: originalFolders });
      },
    };
  }

  const panel = (type: string) => [...mockWindow.__webviewPanels].reverse().find((view) => view.viewType === type);

  async function mount(view: NonNullable<ReturnType<typeof panel>>, bundle: "defects" | "test-insights"): Promise<JSDOM> {
    const dom = new JSDOM(view.webview.html, { runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
    Object.defineProperty(dom.window, "acquireVsCodeApi", { value: () => ({
      postMessage: (message: unknown) => {void view.__receive(message);}, getState: () => undefined, setState: () => undefined,
    }) });
    vi.spyOn(view.webview, "postMessage").mockImplementation(async (message: unknown) => {
      view.webview.__posted.push(message);
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: JSON.parse(JSON.stringify(message)) as unknown }));
      return true;
    });
    dom.window.eval(await browserClientCode(bundle));
    return dom;
  }

  it("rechecks the local config and unsaved files across the consent dialog", async () => {
    const config = path.join(workspace, "playwright.config.ts");
    fs.writeFileSync(config, "export default {};");
    const collect = vi.spyOn(collection, "collectPlaywright").mockResolvedValue({ cases: [], supportedRuntime: true });
    const folders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
    vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders").mockImplementation(folders.event);
    const ui = setup();
    const original = vscode.workspace.textDocuments;
    const dirty = (uri: vscode.Uri) => Object.assign(vscode.workspace, { textDocuments: [{ uri, isDirty: true }] });
    try {
      const local = vscode.workspace.workspaceFolders!;
      Object.assign(vscode.workspace, { workspaceFolders: [] });
      folders.fire({ removed: local, added: [] });
      await ui.load();
      expect(ui.confirm).toHaveBeenCalledWith(expect.stringContaining("one local workspace"));
      Object.assign(vscode.workspace, { workspaceFolders: local });
      folders.fire({ removed: [], added: local });
      const other = path.join(workspace, "playwright.config.mts");
      fs.writeFileSync(other, "export default {};");
      try {
        await __fireFileWatcher("create", vscode.Uri.file(other));
        await ui.load();
        expect(ui.confirm).toHaveBeenCalledWith(expect.stringContaining("single playwright.config"));
      } finally {fs.unlinkSync(other);}
      await __fireFileWatcher("delete", vscode.Uri.file(other));
      dirty(vscode.Uri.file(config));
      await ui.load();
      expect(ui.confirm).toHaveBeenCalledWith("Save workspace changes before loading Playwright tests.");
      dirty(vscode.Uri.file(path.join(workspace, "node_modules", "index.js")));
      const consent = ui.load();
      const concurrent = ui.load();
      dirty(vscode.Uri.file(config));
      await Promise.all([consent, concurrent]);
      expect(collect).not.toHaveBeenCalled();
      expect(ui.confirm).toHaveBeenCalledWith(expect.stringContaining("already in progress"));
      dirty(vscode.Uri.file(path.join(scratch, "outside.ts")));
      await ui.load();
      expect(collect).toHaveBeenCalledOnce();
      expect(ui.info).toHaveBeenCalledWith("No Playwright tests matched this configuration.");
      const blocked = new ExecutionAdmissionBlockedError("worker still exiting");
      collect.mockRejectedValueOnce(blocked);
      await ui.load();
      expect(ui.error).toHaveBeenCalledWith(`${blocked.message} ${blocked.recovery}`);
    } finally {
      Object.assign(vscode.workspace, { textDocuments: original });
      folders.dispose();
      await ui.dispose();
    }
  });

  it("invalidates the Testing inventory only for workspace edits and refuses stale selections", async () => {
    const config = path.join(workspace, "playwright.config.ts");
    fs.writeFileSync(config, "export default {};");
    const changes = new vscode.EventEmitter<vscode.TextDocumentChangeEvent>();
    vi.spyOn(vscode.workspace, "onDidChangeTextDocument").mockImplementation(changes.event);
    const trust = new vscode.EventEmitter<void>();
    vi.spyOn(vscode.workspace, "onDidGrantWorkspaceTrust").mockImplementation(trust.event);
    const item = { id: "card", file: path.join(workspace, "specs", "card.spec.ts"), line: 2, column: 1,
      project: "", repeat: 0, titlePath: ["Card"], sourceFingerprint: "original" };
    vi.spyOn(collection, "collectPlaywright").mockResolvedValue({ cases: [item], supportedRuntime: false });
    const ui = setup();
    const edit = (uri: vscode.Uri, contentChanges: unknown[]) =>
      changes.fire({ document: { uri }, contentChanges } as unknown as vscode.TextDocumentChangeEvent);
    try {
      await ui.load();
      const card = ui.leaf("", "Card");
      expect(ui.info).toHaveBeenCalledWith(expect.stringContaining("standalone Node.js"));
      await ui.source(card, card);
      await ui.discovery.run(card, card);
      expect(ui.controller.runs).toHaveLength(0);
      expect(await ui.discovery.defectTarget(card)).toBeNull();
      edit(vscode.Uri.file(config), []);
      edit(vscode.Uri.parse("untitled:untitled.ts"), [{}]);
      await __fireFileWatcher("create", vscode.Uri.file(path.join(workspace, ".git", "HEAD")));
      expect(ui.leaf("", "Card")).toBe(card);
      edit(vscode.Uri.file(config), [{}]);
      expect(ui.controller.items.size).toBe(0);
      await ui.load();
      expect(ui.leaf("", "Card")).not.toBe(card);
      trust.fire();
      expect(ui.controller.items.size).toBe(0);
    } finally {
      changes.dispose();
      trust.dispose();
      await ui.dispose();
    }
  });

  function selectedCases() {
    const fixture = operationFixture(fs.mkdtempSync(path.join(scratch, "selected-")), { typescript: true });
    const { root, inventory } = fixture;
    const text = fs.readFileSync(inventory.specFile, "utf8");
    const document = Object.assign(fakeDoc(text, inventory.specFile), { lineCount: text.split("\n").length });
    const sourceFingerprint = sourceTextFingerprint(text);
    const cases = inventory.cases.map(selected => ({ ...selected, sourceFingerprint, run: { workspace: root, inventory, selected } }));
    vi.spyOn(collection, "collectPlaywright").mockResolvedValue({ cases, supportedRuntime: true });
    return { ...fixture, document, ui: setup(root), proof: vi.spyOn(playwrightProof, "runStandardPlaywrightProof") };
  }

  it("keeps a verified failure available after refusal, then retires it on a verified retry", async () => {
    const { selected, sibling, document, ui, proof } = selectedCases();
    const failed = { retry: 0, worker: 0, parallel: 0, status: "failed" as const };
    proof.mockResolvedValueOnce({ selected, status: "failed", error: "Payment refused", attempts: [failed] })
      .mockRejectedValueOnce(new Error("Standard Playwright proof refused: missing receipt."))
      .mockResolvedValueOnce({ selected, status: "passed", attempts: [failed, { ...failed, retry: 1, worker: 1, status: "passed" }] });
    try {
      ui.overview.open();
      await ui.load();
      const leaf = ui.leaf("", selected.titlePath.join(" › "));
      const other = ui.leaf("", sibling.titlePath.join(" › "));
      await ui.discovery.run(leaf, other);
      expect(proof).not.toHaveBeenCalled();
      await ui.discovery.run(leaf);
      const saved = ui.history.list()[0]!;
      expect(saved.failures[0]).toMatchObject({ sourceLine: selected.line, sourceColumn: selected.column, error: "Payment refused" });
      expect(await ui.discovery.defectTarget(other)).toBeNull();
      const target = { runId: saved.id, failureId: saved.failures[0]!.id };
      expect(await ui.discovery.defectTarget(leaf)).toEqual(target);
      await vi.waitFor(async () => expect((await ui.visible()).textContent).toContain("Latest recorded Playwright failure"));
      await ui.discovery.run(leaf);
      expect(ui.controller.runs[1]?.errors).toEqual([{ id: leaf.id, message: "No verified result. Missing receipt." }]);
      expect(await ui.discovery.defectTarget(leaf)).toEqual(target);
      expect(ui.history.list()).toHaveLength(1);
      await ui.registered.get("playwrightBddRunner.showDefects")?.(leaf);
      const defects = await mount(panel("playwrightBddRunner.defects")!, "defects");
      try {
        const button = defects.window.document.querySelector<HTMLButtonElement>("#source")!;
        await vi.waitFor(() => expect(button.textContent).toContain(path.basename(selected.file)));
        vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
        const show = vi.spyOn(vscode.window, "showTextDocument");
        button.click();
        const point = new vscode.Position(selected.line - 1, selected.column - 1);
        await vi.waitFor(() => expect(show).toHaveBeenCalledWith(document, { selection: new vscode.Range(point, point), preview: true }));
        Object.assign(document, { isDirty: true });
        button.click();
        await vi.waitFor(() => expect(ui.confirm).toHaveBeenCalledWith("The Playwright source changed or is unavailable."));
        expect(show).toHaveBeenCalledOnce();
      } finally {defects.window.close();}
      await ui.discovery.run(leaf);
      expect(ui.controller.runs[2]?.outcome.passed).toEqual([leaf.id]);
      expect(ui.history.list()[0]).toMatchObject({ status: "passed", playwrightCaseId: saved.playwrightCaseId });
      expect(await ui.discovery.defectTarget(leaf)).toBeNull();
    } finally {await ui.dispose();}
  });

  it.each(["stop", "dispose"] as const)("discards a late verified result after %s and releases admission", async action => {
    const { selected, ui, proof } = selectedCases();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {finish = resolve;});
    proof.mockImplementation(async () => {
      await pending;
      return { selected, status: "passed", attempts: [{ status: "passed", retry: 0, worker: 0, parallel: 0 }] };
    });
    const dispose = vi.spyOn(ui.controller, "dispose");
    try {
      await ui.load();
      const leaf = ui.leaf("", selected.titlePath.join(" › "));
      const running = ui.discovery.run(leaf);
      await vi.waitFor(() => expect(proof).toHaveBeenCalledOnce());
      await ui.discovery.debug(leaf);
      expect(proof).toHaveBeenCalledOnce();
      const native = ui.controller.runs[0]!;
      if (action === "stop") {native.cancel();}
      else {
        ui.discovery.dispose();
        expect(dispose).not.toHaveBeenCalled();
        await ui.discovery.load();
      }
      finish();
      await running;
      expect(native.outcome.skipped).toEqual([leaf.id]);
      expect(native.endCount).toBe(1);
      expect(dispose).toHaveBeenCalledTimes(action === "stop" ? 0 : 1);
      expect(ui.history.list()).toHaveLength(0);
      expect(ui.gateway.running).toBe(false);
    } finally {finish(); await ui.dispose();}
  });

  it("drops a pending source link and new collections when the selected file changes", async () => {
    const { ui, document, selected } = selectedCases();
    const { uri } = document;
    const show = vi.spyOn(vscode.window, "showTextDocument");
    vi.spyOn(vscode.workspace, "openTextDocument").mockImplementation(async () => {
      await __fireFileWatcher("change", uri);
      return document;
    });
    try {
      await ui.load();
      await ui.source(ui.leaf("", selected.titlePath.join(" › ")));
      expect(show).not.toHaveBeenCalled();
      expect(ui.controller.items.size).toBe(0);
      vi.mocked(collection.collectPlaywright).mockImplementationOnce(async () => {
        await __fireFileWatcher("change", uri);
        throw new Error("Stale collection error");
      });
      await ui.load();
      expect(ui.info).toHaveBeenCalledWith("Workspace files changed. Use Load Playwright tests in Testing.");
      expect(ui.error).not.toHaveBeenCalled();
      expect(ui.controller.items.size).toBe(0);
      await ui.load();
      expect(ui.controller.items.size).toBe(1);
    } finally {await ui.dispose();}
  });

  it("routes Debug to the selected proof and keeps a blocked or dirty run out of history", async () => {
    const { root, selected, inventory, ui, proof } = selectedCases();
    proof.mockResolvedValue({
      selected, status: "failed", error: "Timeout", attempts: [{ status: "timedOut", retry: 0, worker: 0, parallel: 0 }],
    });
    const record = vi.spyOn(StandardPlaywrightResults.prototype, "record").mockRejectedValue(new Error("Storage unavailable"));
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const original = vscode.workspace.textDocuments;
    try {
      await ui.load();
      const leaf = ui.leaf("", selected.titlePath.join(" › "));
      await ui.registered.get(DEBUG_STANDARD_PLAYWRIGHT_TEST)?.(leaf);
      expect(proof).toHaveBeenCalledWith(expect.objectContaining({
        extension: expect.objectContaining({ debug: expect.any(Function) }),
      }), inventory, selected);
      expect(ui.controller.runs[0]?.outcome.failed).toEqual([{ id: leaf.id, message: "Failed · 1 attempt (timed out)" }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Storage unavailable"));
      const blocked = new ExecutionAdmissionBlockedError("previous worker");
      proof.mockRejectedValueOnce(blocked);
      await ui.discovery.run(leaf);
      expect(ui.controller.runs[1]?.errors).toEqual([{ id: leaf.id, message: `${blocked.message} ${blocked.recovery}` }]);
      Object.assign(vscode.workspace, { textDocuments: [{ uri: vscode.Uri.file(path.join(root, "settings.ts")), isDirty: true }] });
      await ui.discovery.debug(leaf);
      expect(ui.controller.items.size).toBe(0);
      expect(proof).toHaveBeenCalledTimes(2);
      expect(record).toHaveBeenCalledOnce();
    } finally {
      Object.assign(vscode.workspace, { textDocuments: original });
      await ui.dispose();
    }
  });

  it("collects by consent in Testing, opens exact sources, and keeps standard cases out of populated Overview", async () => {
    const configMarker = path.join(scratch, "config-loaded");
    const bodyMarker = path.join(scratch, "body-ran");
    const ignoredMarker = path.join(scratch, "ignored-file-loaded");
    const config = path.join(workspace, "playwright.config.ts");
    const spec = path.join(workspace, "specs", "checkout.check.ts");
    const fixture = path.join(workspace, "specs", "fixture.ts");
    fs.writeFileSync(config, [
      'import { defineConfig } from "@playwright/test";',
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(configMarker)}, "loaded\\n");`,
      'export default defineConfig({ testDir: "./specs", testMatch: "**/*.check.ts", testIgnore: "**/ignored.check.ts",',
      '  projects: [{ name: "desktop" }, { name: "mobile*" }], repeatEach: 2 });',
    ].join("\n"));
    fs.writeFileSync(fixture, [
      'import { test as base } from "@playwright/test";',
      'export const test = base.extend<{ card: string }>({ card: async ({}, use) => await use("Visa") });',
    ].join("\n"));
    const body = `() => appendFileSync(${JSON.stringify(bodyMarker)}, "ran")`;
    const sameLine = `    test("Visa", ${body}); test("Amex", ${body});`;
    const unicodeTitle = "支払い 👩\u200d💻";
    const unjoinedTitle = "支払い 👩💻";
    const loop = `    for (const card of ${JSON.stringify(["bank", unicodeTitle])}) { test(card, ${body}); }`;
    fs.writeFileSync(spec, [
      'import { test } from "./fixture";',
      'import { appendFileSync } from "node:fs";',
      'test.describe("Checkout", () => {',
      '  test.describe("Cards", () => {',
      sameLine,
      loop,
      `    test(${JSON.stringify(unjoinedTitle)}, ${body});`,
      '  });',
      '});',
    ].join("\n"));
    fs.writeFileSync(path.join(workspace, "specs", "ignored.check.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(ignoredMarker)}, "ignored");`);

    const ui = setup();
    try {
      ui.overview.open();
      const expectOverviewWithoutStandardCases = async () => {
        const view = await ui.visible();
        expect(view.textContent).toContain("4Scenarios");
        expect([...view.querySelectorAll("a")].some((link) => link.textContent === "Open Testing")).toBe(true);
        expect(view.querySelector('[aria-label="Playwright tests"]')).toBeNull();
        expect(view.textContent).not.toMatch(/Load Playwright tests|Checkout › Cards › Visa/u);
        expect(ui.view()?.options.enableCommandUris).not.toEqual(expect.arrayContaining([LOAD_STANDARD_PLAYWRIGHT_TESTS]));
        expect(ui.view()?.options.enableCommandUris).not.toContain(OPEN_STANDARD_PLAYWRIGHT_SOURCE);
      };
      await expectOverviewWithoutStandardCases();
      expect(ui.confirm).not.toHaveBeenCalled();
      ui.confirm.mockResolvedValueOnce(undefined);
      await ui.load({ view: "workbench.view.testing", config: "/other/playwright.config.ts" });
      expect(ui.confirm).toHaveBeenCalledWith(
        "Load Playwright tests from checkout / playwright.config.ts?",
        { modal: true, detail: expect.stringContaining(`Loading evaluates the Playwright config and spec code, including their imports, with your permissions.\n${config}`) },
        "Load Playwright tests",
      );
      expect(fs.existsSync(configMarker)).toBe(false);
      expect(ui.createController).not.toHaveBeenCalled();

      await ui.load({ view: "workbench.view.testing" });
      expect(ui.controller.items.get("project:desktop")?.children.size).toBe(10);
      expect(ui.controller.items.get("project:mobile*")?.children.size).toBe(10);
      expect(ui.leaf("desktop", "Checkout › Cards › bank").description).toContain("Read-only");
      expect(ui.leaf("mobile*", "Checkout › Cards › Visa (repeat 2)").description).toContain("Read-only");
      ui.overview.open();
      await expectOverviewWithoutStandardCases();
      expect(ui.createController).toHaveBeenCalledExactlyOnceWith("playwrightBddRunner.standardPlaywright", "Playwright Tests");
      expect(ui.controller.profiles).toEqual([]);
      const desktop: Array<{ label: string; source: string | undefined }> = [];
      ui.controller.items.get("project:desktop")?.children.forEach((item) => {
        desktop.push({ label: item.label, source: item.description });
        expect(item.uri?.fsPath).toBe(spec);
      });
      const amexColumn = sameLine.indexOf('("Amex"') + 1;
      expect(desktop).toContainEqual({ label: "Checkout › Cards › Visa", source: path.join("specs", "checkout.check.ts:5:9 · Read-only") });
      expect(desktop).toContainEqual({
        label: "Checkout › Cards › Amex", source: path.join("specs", `checkout.check.ts:5:${amexColumn} · Read-only`),
      });
      expect(fs.existsSync(ignoredMarker)).toBe(false);
      expect(fs.existsSync(bodyMarker)).toBe(false);
      await expect(ui.gateway.prepare({ mode: "run", targets: [{ kind: "suite" }] })).rejects.toThrow("standard Playwright inventory");
      await expect(ui.gateway.prepare({ mode: "run", targets: [{ kind: "tag-expression", expression: "@smoke" }] }))
        .rejects.toThrow("standard Playwright inventory");

      const lines = fs.readFileSync(spec, "utf8").split("\n");
      const document = { lineCount: lines.length, getText: () => lines.join("\n"), lineAt: (line: number) => ({ text: lines[line] }) };
      const open = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document as vscode.TextDocument);
      const show = vi.spyOn(vscode.window, "showTextDocument").mockResolvedValue({} as vscode.TextEditor);
      const amex = ui.leaf("desktop", "Checkout › Cards › Amex");
      await ui.source({ ...amex });
      expect(open).not.toHaveBeenCalled();
      await ui.source(amex);
      expect(open.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ fsPath: spec }));
      expect(show).toHaveBeenCalledWith(document, { selection: new vscode.Range(4, amexColumn - 1, 4, amexColumn - 1) });
      await ui.source(ui.leaf("desktop", `Checkout › Cards › ${unicodeTitle}`));
      const loopColumn = loop.indexOf("(card,");
      expect(show).toHaveBeenLastCalledWith(document, { selection: new vscode.Range(5, loopColumn, 5, loopColumn) });
      await ui.source(ui.leaf("desktop", `Checkout › Cards › ${unjoinedTitle}`));
      expect(show).toHaveBeenLastCalledWith(document, { selection: new vscode.Range(6, 8, 6, 8) });

      fs.appendFileSync(fixture, "\n// Edited fixture\n");
      await __fireFileWatcher("change", vscode.Uri.file(fixture));
      await ui.controller.refreshHandler?.();
      expect(ui.info).toHaveBeenCalledWith("Workspace files changed. Use Load Playwright tests in Testing.");
      expect(ui.controller.items.size).toBe(0);
      expect(fs.readFileSync(configMarker, "utf8")).toBe("loaded\n");

      fs.writeFileSync(path.join(workspace, "specs", "custom-generated", "mixed.check.ts"), [
        "// Generated from: features/sale.feature",
        'import { test } from "@playwright/test";',
        'test("Generated scenario", () => {});',
      ].join("\n"));
      await ui.load();
      expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("without generated Playwright BDD tests"));
      expect(ui.controller.items.size).toBe(0);
      expect(fs.readFileSync(configMarker, "utf8")).toBe("loaded\nloaded\n");
      expect(fs.existsSync(bodyMarker)).toBe(false);
    } finally {
      await ui.dispose();
    }
  }, 20_000);

  it("refuses the effective external test directory before its spec loads, with one config evaluation", async () => {
    const external = path.join(scratch, "external");
    fs.mkdirSync(external);
    const configMarker = path.join(scratch, "external-config-loaded");
    const externalMarker = path.join(scratch, "external-spec-loaded");
    fs.writeFileSync(path.join(external, "side-effect.spec.ts"), [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(externalMarker)}, "evaluated");`,
    ].join("\n"));
    fs.writeFileSync(path.join(workspace, "playwright.config.ts"), [
      'import { defineConfig } from "@playwright/test";',
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(configMarker)}, "loaded\\n");`,
      'const testDir: string = ["..", "external"].join("/");',
      'export default defineConfig({ testDir: "./specs", projects: [{ name: "external", testDir }] });',
    ].join("\n"));

    const ui = setup();
    try {
      ui.overview.open();
      await ui.load();
      expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("test directories inside the selected workspace folder"));
      expect(fs.readFileSync(configMarker, "utf8")).toBe("loaded\n");
      expect(fs.existsSync(externalMarker)).toBe(false);
      expect(ui.createController).not.toHaveBeenCalled();
    } finally {
      await ui.dispose();
    }
  });

  it("refuses a generated entry whose case is registered by an ordinary fixture helper", async () => {
    fs.writeFileSync(path.join(workspace, "playwright.config.ts"), 'export default { testDir: "./specs" };');
    fs.writeFileSync(path.join(workspace, "specs", "fixture.ts"), [
      testImport,
      'export function cases() { test("Generated payment", () => {}); }',
    ].join("\n"));
    fs.writeFileSync(path.join(workspace, "specs", "custom-generated", "login.spec.ts"), [
      "// Generated from: features/login.feature",
      'import { cases } from "../fixture";',
      "cases();",
    ].join("\n"));

    const ui = setup();
    try {
      ui.overview.open();
      await ui.load();
      expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("Declare each test in its own spec file."));
      expect(ui.controller.items.size).toBe(0);
      expect(ui.createController).not.toHaveBeenCalled();
    } finally {
      await ui.dispose();
    }
  });

  it.each([
    {
      case: "an empty test title", config: "", declarations: 'test("", () => {});',
      diagnostic: "Give every Playwright test a visible title.",
    },
    {
      case: "a zero-width space test beside a visible case", config: "",
      declarations: 'test("Visible payment", () => {});\ntest("\\u200B", () => {});',
      diagnostic: `Give every Playwright test a visible title. Check ${path.join("specs", "checkout.spec.ts")}:3:5.`,
    },
    {
      case: "a format-only project name beside a visible project", config: ', projects: [{ name: "desktop" }, { name: "\\u0600" }]',
      declarations: 'test("Payment", () => {});', diagnostic: "distinct visible names",
    },
    {
      case: "a colliding project label", config: ', projects: [{}, { name: "Default project" }]',
      declarations: 'test("Payment", () => {});', diagnostic: "distinct visible names",
    },
    {
      case: "a colliding repeat label", config: ", repeatEach: 2",
      declarations: 'test("Payment", () => {}); test("Payment (repeat 2)", () => {});',
      diagnostic: "including the displayed repeat labels",
    },
    {
      case: "a colliding whitespace label", config: "",
      declarations: 'test("Pays by card", () => {}); test("Pays  by card", () => {});',
      diagnostic: "including the displayed repeat labels",
    },
    {
      case: "a label differing only by a default-ignorable character", config: "",
      declarations: 'test("Payment", () => {}); test("Pay\\u034Fment", () => {});',
      diagnostic: "including the displayed repeat labels",
    },
    {
      case: "a title consisting of a NUL", config: "",
      declarations: 'test("Visible payment", () => {}); test("\\u0000", () => {});',
      diagnostic: "Remove any control characters",
    },
    {
      case: "a title with embedded NUL beside its visible duplicate", config: "",
      declarations: 'test("Payment", () => {}); test("Pay\\u0000ment", () => {});',
      diagnostic: "Remove any control characters",
    },
    {
      case: "an outer suite name containing a control character", config: "",
      declarations: 'test.describe("Pay\\u0000ment", () => { test("Card", () => {}); });',
      diagnostic: "Remove any control characters",
    },
    {
      case: "a Braille blank title", config: "", declarations: 'test("\\u2800", () => {});',
      diagnostic: "Give every Playwright test a visible title",
    },
    {
      case: "a Braille blank collision with an ordinary space", config: "",
      declarations: 'test("Pay card", () => {}); test("Pay\\u2800card", () => {});',
      diagnostic: "including the displayed repeat labels",
    },
    {
      case: "a canonically equivalent title", config: "",
      declarations: 'test("Café", () => {}); test("Cafe\\u0301", () => {});',
      diagnostic: "including the displayed repeat labels",
    },
    {
      case: "a canonically equivalent project name", config: ', projects: [{ name: "Café" }, { name: "Cafe\\u0301" }]',
      declarations: 'test("Card", () => {});', diagnostic: "distinct visible names",
    },
  ])("withholds an inventory with $case", async ({ config, declarations, diagnostic }) => {
    fs.writeFileSync(path.join(workspace, "playwright.config.ts"), `export default { testDir: "./specs"${config} };`);
    fs.writeFileSync(path.join(workspace, "specs", "checkout.spec.ts"), `${testImport}\n${declarations}\n`);
    const ui = setup();
    try {
      ui.overview.open();
      await ui.load();
      expect(ui.error).toHaveBeenCalledWith(expect.stringContaining(diagnostic));
      expect(ui.controller.items.size).toBe(0);
      expect(ui.createController).not.toHaveBeenCalled();
    } finally {
      await ui.dispose();
    }
  });

  it("refuses an incompatible Playwright installation before evaluating the config", async () => {
    const manifest = path.join(workspace, "node_modules", "playwright-core", "package.json");
    const original = fs.readFileSync(manifest, "utf8");
    fs.writeFileSync(manifest, '{"name":"playwright-core","version":"1.63.0"}');
    const marker = path.join(scratch, "incompatible-config-loaded");
    fs.writeFileSync(path.join(workspace, "playwright.config.ts"), [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(marker)}, "evaluated");`,
      "export default {};",
    ].join("\n"));
    const ui = setup();
    try {
      ui.overview.open();
      await ui.load();
      expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("Install @playwright/test 1.64.0 in this workspace folder"));
      expect(fs.existsSync(marker)).toBe(false);
      expect(ui.createController).not.toHaveBeenCalled();
    } finally {
      fs.writeFileSync(manifest, original);
      await ui.dispose();
    }
  });

  it("keeps a reported case read-only when the report adds an unrelated run target", async () => {
    fs.writeFileSync(path.join(workspace, "playwright.config.ts"),
      'export default { testDir: "./specs", testMatch: "**/*.check.ts" };');
    const spec = path.join(workspace, "specs", "checkout.check.ts");
    const text = `${testImport}\ntest("Browse payment", () => {});\n`;
    fs.writeFileSync(spec, text);
    const other = path.join(scratch, "other-workspace");
    const openReport = fs.promises.open;
    let injected = false;
    vi.spyOn(fs.promises, "open").mockImplementation((file, flags, mode) => {
      if (typeof file === "string" && path.basename(file) === "report.json") {
        const report = JSON.parse(fs.readFileSync(file, "utf8")) as {
          cases: Array<CollectedPlaywrightCase & { run?: unknown }>;
          runnable?: unknown;
        };
        expect(report.runnable).toBeUndefined();
        const item = report.cases[0];
        if (!item) {throw new Error("The installed CLI did not report the fixture case.");}
        const selected = { ...item, file: path.join(other, "other.spec.ts"), titlePath: ["Other payment"] };
        item.run = { workspace: other, selected, inventory: {
          configFile: path.join(other, "playwright.config.ts"), configDigest: "0".repeat(64),
          specFile: selected.file, specDigest: "0".repeat(64), cases: [selected],
        } };
        fs.writeFileSync(file, JSON.stringify(report));
        injected = true;
      }
      return openReport(file, flags, mode);
    });

    const ui = setup();
    try {
      ui.overview.open();
      await ui.load();
      expect(injected).toBe(true);
      const leaf = ui.leaf("", "Browse payment");
      expect(leaf.description).toContain("Read-only");
      expect(leaf.id).not.toMatch(/^playwright-run:/u);
      const reserve = vi.spyOn(ui.gateway, "withStandardPlaywright");
      await ui.registered.get(RUN_STANDARD_PLAYWRIGHT_TEST)?.(leaf);
      expect(reserve).not.toHaveBeenCalled();

      const lines = text.split("\n");
      const document = { lineCount: lines.length, getText: () => text, lineAt: (line: number) => ({ text: lines[line] }) };
      const open = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document as vscode.TextDocument);
      const show = vi.spyOn(vscode.window, "showTextDocument").mockResolvedValue({} as vscode.TextEditor);
      await ui.source(leaf);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ fsPath: spec }));
      expect(show).toHaveBeenCalledWith(document, { selection: new vscode.Range(1, 4, 1, 4) });
    } finally {
      await ui.dispose();
    }
  });

  it.skipIf(!supportsProofRuntime())("runs one current Testing leaf and reports native results and Stop", async () => {
    const marker = path.join(scratch, "run-markers");
    const config = path.join(workspace, "playwright.config.ts");
    const spec = path.join(workspace, "specs", "checkout.spec.ts");
    fs.writeFileSync(config, "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({ testDir: './specs', projects: [{ name: 'desktop' }, { name: 'mobile*' }], repeatEach: 2, retries: 1 });");
    const body = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, [info.title, info.project.name, info.repeatEachIndex, info.retry].join('/') + '\\n');`;
    fs.writeFileSync(spec, [
      "import { test, expect, type TestInfo } from '@playwright/test';",
      `test('Visa', ({ browserName }, info: TestInfo) => { ${body} expect(browserName).toBe('chromium'); expect(info.retry).toBe(1); }); test('Amex', ({}, info: TestInfo) => { ${body} });`,
      `test('Wait', async ({}, info: TestInfo) => { ${body} await new Promise(() => {}); });`,
      `test('Missing receipt', ({}, info: TestInfo) => {
        ${body}
        const path = require('node:path');
        const directory = path.dirname(process.env.SPECWRIGHT_PLAYWRIGHT_PROOF);
        require('node:fs').unlinkSync(path.join(directory, 'receipts', '0.json'));
      });`,
    ].join("\n"));
    fs.writeFileSync(path.join(workspace, "specs", "aliased.spec.ts"),
      `${testImport}\ntest('Aliased fixture', ({ browserName: browser }) => { if (!browser) throw new Error('Missing browser'); });`);
    const markers = () => fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n") : [];
    const ui = setup();
    try {
      ui.overview.open();
      await ui.load();
      expect(markers()).toEqual([]);
      expect(ui.controller.profiles).toEqual([]);
      expect(ui.view()?.options.enableCommandUris).not.toContain(RUN_STANDARD_PLAYWRIGHT_TEST);
      expect(ui.view()?.options.enableCommandUris).not.toContain(DEBUG_STANDARD_PLAYWRIGHT_TEST);
      expect(ui.view()?.options.enableCommandUris).not.toContain("playwrightBddRunner.stopStandardPlaywrightTest");
      const run = ui.registered.get(RUN_STANDARD_PLAYWRIGHT_TEST);
      if (!run) {throw new Error("The Testing Run command was not registered.");}
      const visa = ui.leaf("mobile*", "Visa (repeat 2)");
      const sibling = ui.leaf("mobile*", "Amex (repeat 2)");
      const wait = ui.leaf("desktop", "Wait");
      const aliased = ui.leaf("desktop", "Aliased fixture");
      expect(visa.id).toMatch(/^playwright-run:/u);
      expect(aliased.description).toContain("Read-only");
      expect(aliased.id).not.toMatch(/^playwright-run:/u);
      await run(aliased);
      await run({ ...visa });
      await run([visa]);
      await run(visa, sibling);
      await run(ui.controller.items.get("project:desktop"));
      expect(ui.controller.runs).toHaveLength(0);
      expect(markers()).toEqual([]);

      await run(visa);
      expect(markers()).toEqual(["Visa/mobile*/1/0", "Visa/mobile*/1/1"]);
      const visaSource = path.join("specs", "checkout.spec.ts:2:5");
      const visaRun = ui.controller.runs[0];
      expect(visaRun?.request).toMatchObject({ include: [visa] });
      expect(visaRun?.persist).toBe(false);
      expect(visaRun?.name).toBe(`mobile* · Visa · Repeat 2 · ${visaSource}`);
      expect(visaRun?.outcome.passed).toEqual([visa.id]);
      expect(visa.description).toBe(visaSource);
      expect(visaRun?.outcome.output).toContain("Passed · 2 attempts (failed, passed)\r\n");
      expect(visaRun?.endCount).toBe(1);
      const missing = ui.leaf("desktop", "Missing receipt");
      await run(missing);
      expect(markers()).toContain("Missing receipt/desktop/0/0");
      const unverified = ui.controller.runs[1];
      expect(unverified?.errors).toEqual([{ id: missing.id, message: "No verified result. The reporter and worker receipt counts differ." }]);
      expect(unverified?.outcome.passed).toEqual([]);
      expect(missing.description).toBe(path.join("specs", "checkout.spec.ts:4:5"));
      expect(unverified?.endCount).toBe(1);

      const running = run(wait);
      await vi.waitFor(() => expect(markers()).toContain("Wait/desktop/0/0"), { timeout: 10_000 });
      const firstWait = ui.controller.runs[2];
      const waitSource = path.join("specs", "checkout.spec.ts:3:5");
      expect(firstWait?.endCount).toBe(0);
      expect(firstWait?.outcome.started).toEqual([wait.id]);
      expect(ui.leaf("desktop", "Wait")).toBe(wait);
      expect(wait.description).toBe(`desktop · ${waitSource}`);
      await run(sibling);
      expect(ui.controller.runs).toHaveLength(3);
      await expect(ui.gateway.prepare({ mode: "run", targets: [{ kind: "suite" }] })).rejects.toBeInstanceOf(ExecutionAlreadyRunningError);
      firstWait?.cancel();
      await running;
      expect(firstWait?.name).toBe(`desktop · Wait · Repeat 1 · ${waitSource}`);
      expect(wait.description).toBe(waitSource);
      expect(firstWait?.errors).toEqual([]);
      expect(firstWait?.outcome.skipped).toEqual([wait.id]);
      expect(firstWait?.outcome.output).toContain("Cancelled.\r\n");
      expect(firstWait?.endCount).toBe(1);
      expect(ui.controller.items.get("project:desktop")?.children.size).toBe(10);

      const second = run(wait);
      await vi.waitFor(() => expect(markers().filter((line) => line === "Wait/desktop/0/0")).toHaveLength(2), { timeout: 10_000 });
      const secondWait = ui.controller.runs[3];
      firstWait?.cancel();
      expect(secondWait?.token.isCancellationRequested).toBe(false);
      fs.appendFileSync(spec, "\n// Changed while running.\n");
      await __fireFileWatcher("change", vscode.Uri.file(spec));
      await second;
      expect(ui.info).toHaveBeenCalledWith("Workspace files changed. Use Load Playwright tests in Testing.");
      expect(secondWait?.outcome.passed).toEqual([]);
      expect(secondWait?.outcome.skipped).toEqual([wait.id]);
      expect(secondWait?.outcome.output).toContain("Workspace files changed. Use Load Playwright tests in Testing.\r\n");
      expect(secondWait?.endCount).toBe(1);
      expect(wait.description).toBe(waitSource);
      expect(ui.controller.items.size).toBe(0);
      await ui.load();
      expect(ui.leaf("desktop", "Wait").id).not.toBe(wait.id);
      await run(wait);
      expect(ui.controller.runs).toHaveLength(4);
      expect(markers()).toEqual([
        "Visa/mobile*/1/0", "Visa/mobile*/1/1", "Missing receipt/desktop/0/0", "Wait/desktop/0/0", "Wait/desktop/0/0",
      ]);
      expect(ui.history.list()).toMatchObject([{ status: "passed", failures: [] }]);
      expect((await ui.insights.overview()).recent).toMatchObject([{ id: ui.history.list()[0]?.id, count: 1 }]);
    } finally {
      await ui.dispose();
    }
  }, 30_000);

  it("keeps admission occupied while the installed CLI is being cancelled from Overview", async () => {
    const configMarker = path.join(scratch, "hanging-config-loaded");
    const config = path.join(workspace, "playwright.config.ts");
    fs.writeFileSync(config, [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(configMarker)}, "loaded");`,
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
      "export default {};",
    ].join("\n"));
    const ui = setup();
    try {
      ui.overview.open();
      const loading = ui.load();
      await vi.waitFor(() => expect(fs.existsSync(configMarker)).toBe(true), { timeout: 10_000 });
      await expect(ui.gateway.prepare({ mode: "run", targets: [{ kind: "suite" }] })).rejects.toBeInstanceOf(ExecutionAlreadyRunningError);
      ui.progress.cancel();
      await loading;
      expect(ui.info).toHaveBeenCalledWith("Playwright collection was cancelled.");
      expect(ui.controller.items.size).toBe(0);
      expect(ui.gateway.running).toBe(false);
    } finally {
      await ui.dispose();
    }
  }, 30_000);
  it.skipIf(!supportsProofRuntime())("opens the exact saved Playwright failure and shows the matching result in Test Insights", async () => {
    const allowPass = path.join(scratch, "allow-bank-payment");
    const config = path.join(workspace, "playwright.config.ts");
    const spec = path.join(workspace, "specs", "billing.spec.ts");
    fs.writeFileSync(config, "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({ testDir: './specs', projects: [{ name: 'desktop' }, { name: 'mobile' }], repeatEach: 2, retries: 1 });");
    const sameLine = `test('Card payment', () => {}); test('Bank payment', ({}, info: TestInfo) => {
      if (!require('node:fs').existsSync(${JSON.stringify(allowPass)})) {
        throw new Error(info.retry === 0 ? 'First bank attempt' : 'Final bank error ' + 'x'.repeat(6500));
      }
    });`;
    const column = sameLine.indexOf("test('Bank payment'") + 5;
    const contents = "import { test, type TestInfo } from '@playwright/test';\n" + sameLine;
    fs.writeFileSync(spec, contents);
    const ui = setup();
    const showDefects = "playwrightBddRunner.showDefects";
    const openDefects = (item: FakeTestItem) => ui.registered.get(showDefects)?.(item);
    const recordedDay = () => {const today = utcDay(Date.now()); return { from: today, through: today };};
    let client: JSDOM | undefined;
    try {
      ui.overview.open();
      await ui.load();
      const bank = ui.leaf("mobile", "Bank payment (repeat 2)");
      const card = ui.leaf("mobile", "Card payment (repeat 2)");
      const run = ui.registered.get(RUN_STANDARD_PLAYWRIGHT_TEST)!;
      await run(bank);
      expect(ui.controller.runs[0]?.outcome.failed).toEqual([{ id: bank.id, message: "Failed · 2 attempts (failed, failed)" }]);
      const saved = ui.history.list()[0]!;
      const failure = saved.failures[0]!;
      expect(failure).toMatchObject({ name: bank.label, project: "mobile", source: "specs/billing.spec.ts", sourceLine: 2,
        sourceColumn: column, environment: "Development", attempt: 2, outcome: "failed", evidence: [] });
      expect(failure.teamCase).toBeUndefined();
      expect(failure.draft).toBeUndefined();
      expect(failure.error).toHaveLength(6000);
      expect(failure.error).toContain("Final bank error");
      expect(failure.error).not.toContain("First bank attempt");
      expect(failure.error).not.toContain("Card payment");
      expect(failure.error).not.toContain(spec);
      await vi.waitFor(async () => {
        const view = await ui.visible();
        expect(view.textContent).toContain("1 failed");
        expect(view.textContent).toContain("Playwright test run");
        expect(view.textContent).toContain("Latest recorded Playwright failure");
        expect(view.textContent).not.toMatch(/Bank payment|billing\.spec\.ts/u);
        expect([...view.querySelectorAll("a")].some((link) => link.href.includes(encodeURIComponent(saved.id)))).toBe(false);
      });

      const existingPanel = panel("playwrightBddRunner.defects");
      for (const wrongLeaf of [card, ui.leaf("desktop", bank.label), ui.leaf("mobile", "Bank payment")]) {
        await openDefects(wrongLeaf);
        expect(ui.info).toHaveBeenLastCalledWith("No saved final failure for this Playwright case.");
        expect(panel("playwrightBddRunner.defects")).toBe(existingPanel);
      }

      await openDefects(bank);
      const defects = panel("playwrightBddRunner.defects")!;
      const dom = await mount(defects, "defects");
      client = dom;
      const target = { runId: saved.id, failureId: failure.id };
      await vi.waitFor(() => expect(defects.webview.__posted).toContainEqual({ type: "focus", ...target }));
      await vi.waitFor(() => expect(defects.webview.__posted as DefectsHostMessage[]).toContainEqual(expect.objectContaining({
        type: "detail", detail: expect.objectContaining({
          ...target, name: bank.label, project: "mobile", attempt: 2, error: failure.error, source: `specs/billing.spec.ts:2:${column}`,
          evidence: [], playwright: true,
        }),
      })));
      expect(dom.window.document.querySelector("#failure-location")?.textContent).toBe("Playwright test");
      expect(dom.window.document.querySelector("#failed-step")?.textContent).toBe(bank.label);
      expect(dom.window.document.querySelector("#context")?.textContent).toContain("mobile · Development · Attempt 2");
      expect(dom.window.document.querySelector("#error")?.textContent).toBe(failure.error);
      const lines = contents.split("\n");
      const document = { lineCount: lines.length, getText: () => contents, lineAt: (line: number) => ({ text: lines[line] }) } as vscode.TextDocument;
      const open = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
      const show = vi.spyOn(vscode.window, "showTextDocument");
      dom.window.document.querySelector<HTMLButtonElement>("#source")?.click();
      await vi.waitFor(() => expect(show).toHaveBeenCalledWith(document, {
        selection: new vscode.Range(1, column - 1, 1, column - 1), preview: true,
      }));
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ fsPath: spec }));
      open.mockRejectedValueOnce(new Error("The document moved"));
      dom.window.document.querySelector<HTMLButtonElement>("#source")?.click();
      await vi.waitFor(() => expect(ui.confirm).toHaveBeenCalledWith("The Playwright source changed or is unavailable."));
      expect(show).toHaveBeenCalledTimes(1);

      ui.insights.open();
      const insights = panel("playwrightBddRunner.testInsights")!;
      await insights.__receive({ type: "ready" });
      const messages = insights.webview.__posted as InsightsUpdate[];
      const report = async (count: number) => {
        await vi.waitFor(() => expect(messages.filter((message) => message.type === "catalog").at(-1)?.runs).toHaveLength(count));
        const start = messages.length;
        await insights.__receive({ type: "report", period: recordedDay() });
        return vi.waitFor(() => {
          const response = messages.slice(start).find((message) => message.type === "report");
          expect(response).toBeDefined();
          return response?.runs;
        });
      };
      expect(await report(1)).toMatchObject([{ id: saved.id, runner: "playwright", origin: "specwright", results: [{
        id: saved.playwrightCaseId, name: bank.label, project: "mobile", source: `specs/billing.spec.ts:2:${column}`,
        status: "F", attempts: 2, durationMs: null,
      }] }]);

      const savedInsights = path.join(ui.storage, "test-insights", "v1", `${saved.id}.json`);
      const contentsOnDisk = fs.readFileSync(savedInsights, "utf8");
      fs.writeFileSync(savedInsights, JSON.stringify({ ...JSON.parse(contentsOnDisk) as object, state: "partial" }));
      const focusCount = () => defects.webview.__posted.filter((message) => (message as DefectsHostMessage).type === "focus").length;
      const successfulFocuses = focusCount();
      await openDefects(bank);
      expect(ui.info).toHaveBeenLastCalledWith("No saved final failure for this Playwright case.");
      expect(focusCount()).toBe(successfulFocuses);
      fs.writeFileSync(savedInsights, contentsOnDisk);

      fs.writeFileSync(allowPass, "");
      await run(bank);
      const passed = ui.history.list()[0]!;
      await openDefects(bank);
      expect(ui.info).toHaveBeenLastCalledWith("No saved final failure for this Playwright case.");
      expect(focusCount()).toBe(successfulFocuses);
      expect(passed).toMatchObject({ status: "passed", playwrightCaseId: saved.playwrightCaseId, failures: [] });
      expect(await report(2)).toEqual(expect.arrayContaining([expect.objectContaining({ id: passed.id, results: [
        expect.objectContaining({ id: saved.playwrightCaseId, status: "P", attempts: 1, durationMs: null }),
      ] })]));

      ui.update.mockRejectedValueOnce(new Error("Workspace storage unavailable"));
      await run(card);
      expect(ui.controller.runs[2]?.outcome.passed).toEqual([card.id]);
      expect(ui.controller.runs[2]?.errors).toEqual([]);
      expect(ui.history.list()).toHaveLength(2);
      expect(await report(3)).toEqual(expect.arrayContaining([expect.objectContaining({ results: [
        expect.objectContaining({ name: card.label, status: "P", attempts: 1, durationMs: null }),
      ] })]));
    } finally {
      await ui.dispose();
      client?.window.close();
    }
  }, 60_000);

  it.skipIf(!supportsProofRuntime())("distinguishes identical saved Playwright titles by source in Defects and Test Insights", async () => {
    const allowPass = path.join(scratch, "allow-identical-tests-to-pass");
    fs.writeFileSync(path.join(workspace, "playwright.config.ts"), "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({ testDir: './specs', retries: 1 });");
    const title = "Shop › Checkout › Bank";
    const specs = [
      { file: "pay.spec.ts", column: 53 },
      { file: "shadow.spec.ts", column: 7 },
    ].map(({ file, column }) => {
      const spec = path.join(workspace, "specs", file);
      const contents = ["import { test, type TestInfo } from '@playwright/test';", "test.describe('Shop', () => { test.describe('Checkout', () => {",
        `${" ".repeat(column - 5)}test('Bank', ({}, info: TestInfo) => {`,
        `  if (!require('node:fs').existsSync(${JSON.stringify(allowPass)}) || (${column === 53} && info.retry === 0)) {`,
        "    throw new Error('Payment failed');", "  }", "}); }); });"].join("\n");
      fs.writeFileSync(spec, contents);
      return { spec, contents, column, source: path.join("specs", `${file}:3:${column}`) };
    });
    const [pay, shadow] = specs;
    if (!pay || !shadow) {throw new Error("Missing the saved Playwright case fixtures.");}
    const ui = setup();
    const clients: JSDOM[] = [];
    try {
      await ui.load();
      const run = ui.registered.get(RUN_STANDARD_PLAYWRIGHT_TEST)!;
      const testItems = new Map<string | undefined, FakeTestItem>();
      ui.controller.items.get("project:")?.children.forEach((item) => testItems.set(item.description, item));
      expect([...testItems.keys()].sort()).toEqual(specs.map(({ source }) => source).sort());
      for (const { source } of specs) {await run(testItems.get(source));}
      expect([...testItems.values()].map((item) => item.description).sort()).toEqual(specs.map(({ source }) => source).sort());
      expect(new Set(ui.history.list().map(({ name }) => name))).toEqual(new Set([`Default project · ${title}`]));

      await ui.registered.get("playwrightBddRunner.showDefects")?.();
      const defectsClient = await mount(panel("playwrightBddRunner.defects")!, "defects");
      clients.push(defectsClient);
      const defects = defectsClient.window.document;
      const runRows = () => [...defects.querySelectorAll<HTMLButtonElement>("#runs button.row")];
      await vi.waitFor(() => expect(runRows()).toHaveLength(2));
      expect(runRows().map((row) => row.textContent)).toEqual(expect.arrayContaining(specs.map(({ source }) => expect.stringContaining(source))));
      runRows().find((row) => row.textContent?.includes(pay.source))!.click();
      const sourceButton = defects.querySelector<HTMLButtonElement>("#source")!;
      await vi.waitFor(() => expect(sourceButton.textContent).toBe(pay.source));
      const lines = pay.contents.split("\n");
      const sourceDocument = { lineCount: lines.length, getText: () => pay.contents, lineAt: (line: number) => ({ text: lines[line] }) };
      const open = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(sourceDocument as vscode.TextDocument);
      const show = vi.spyOn(vscode.window, "showTextDocument");
      sourceButton.click();
      await vi.waitFor(() => expect(show).toHaveBeenCalledWith(sourceDocument, {
        selection: new vscode.Range(2, pay.column - 1, 2, pay.column - 1), preview: true,
      }));
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ fsPath: pay.spec }));
      const search = defects.querySelector<HTMLInputElement>("#search")!;
      search.value = shadow.source;
      search.dispatchEvent(new defectsClient.window.Event("input"));
      expect(runRows().map((row) => row.textContent)).toEqual([expect.stringContaining(shadow.source)]);
      await vi.waitFor(() => expect(sourceButton.textContent).toBe(shadow.source));

      await ui.registered.get("playwrightBddRunner.openTestInsights")?.();
      const insightsClient = await mount(panel("playwrightBddRunner.testInsights")!, "test-insights");
      clients.push(insightsClient);
      const insights = insightsClient.window.document;
      const picker = insights.querySelector<HTMLSelectElement>("#run-selection")!;
      await vi.waitFor(() => expect(picker.options).toHaveLength(2));
      const options = [...picker.options];
      expect(options.map((option) => option.textContent)).toEqual(expect.arrayContaining(specs.map(({ source }) => expect.stringContaining(source))));
      const cases = insights.querySelector("#cases")!;
      const ranking = [...insights.querySelectorAll("#ranking tr")];
      expect(ranking.map((row) => row.textContent)).toEqual(expect.arrayContaining(specs.map(({ source }) => expect.stringContaining(source))));
      const payOption = options.find((option) => option.textContent?.includes(pay.source))!;
      picker.value = payOption.value;
      picker.dispatchEvent(new insightsClient.window.Event("change"));
      expect(cases.textContent).toContain(pay.source);
      expect(cases.textContent).not.toContain(shadow.source);
      ranking.find((row) => row.textContent?.includes(shadow.source))!.querySelector("button")!.click();
      expect(cases.textContent).toContain(shadow.source);
      expect(cases.textContent).not.toContain(pay.source);

      fs.writeFileSync(allowPass, "");
      for (const { source } of specs) {await run(testItems.get(source));}
      const storedPass = ui.history.list().find(({ status, playwrightSource }) => status === "passed" && playwrightSource === shadow.source)!;
      const { playwrightSource: _source, ...olderPass } = storedPass;
      const oldId = "c1a2b3d4-cf1a-4897-afbc-9fe169af01f1";
      await ui.history.record({ ...olderPass, id: oldId });

      const runStatus = defects.querySelector<HTMLSelectElement>("#run-status")!;
      search.value = "";
      search.dispatchEvent(new defectsClient.window.Event("input"));
      runStatus.value = "all";
      runStatus.dispatchEvent(new defectsClient.window.Event("change"));
      await vi.waitFor(() => expect(runRows()).toHaveLength(5));
      const passedRows = runRows().filter((row) => row.querySelector(".rowStatus")?.textContent?.endsWith("passed"));
      expect(passedRows.map((row) => row.textContent)).toEqual(expect.arrayContaining([
        expect.stringContaining(pay.source), expect.stringContaining(shadow.source), expect.stringContaining("#c1a2b3d4"),
      ]));
      defects.querySelector<HTMLButtonElement>("#manage-runs")!.click();
      const checkboxes = [...defects.querySelectorAll<HTMLInputElement>("#runs input[type=checkbox]")];
      checkboxes.find((checkbox) => checkbox.getAttribute("aria-label")?.includes("#c1a2b3d4"))!.click();
      defects.querySelector<HTMLButtonElement>("#remove-selected")!.click();
      await vi.waitFor(() => expect(ui.confirm).toHaveBeenCalledWith(
        `Remove “Default project · ${title} · #c1a2b3d4” from Defects?`, expect.objectContaining({ modal: true }), "Remove",
      ));

      await vi.waitFor(() => expect(picker.options).toHaveLength(4));
      const casesSearch = insights.querySelector<HTMLInputElement>("#query")!;
      casesSearch.value = "";
      casesSearch.dispatchEvent(new insightsClient.window.Event("input"));
      const selectedResult = (file: string, label: string) => {
        const option = [...picker.options].filter((candidate) => candidate.textContent?.includes(file)).at(-1)!;
        picker.value = option.value;
        picker.dispatchEvent(new insightsClient.window.Event("change"));
        expect(cases.textContent).toContain(file);
        expect(cases.querySelector("tr td:nth-child(3)")?.textContent).toBe(label);
      };
      selectedResult(pay.source, "Passed on retry");
      selectedResult(shadow.source, "Passed");
    } finally {
      await ui.dispose();
      clients.forEach((dom) => dom.window.close());
    }
  }, 30_000);
});
