import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { withCancellableProgress } from "../commands/cancellable-progress";
import { ExecutionAdmissionBlockedError, type ExecutionAdmission } from "../core/execution-admission";
import type { SelectedExecutionGateway } from "../core/execution-engine";
import { EXECUTION_ALREADY_RUNNING } from "../core/execution-gateway";
import { collectPlaywright, type LocatedPlaywrightCase, type PlaywrightCollectionTarget } from "../core/standard-playwright/collection";
import {
  COLLECTION_REPORTER, playwrightCaseLabel, playwrightProjectLabel,
} from "../core/standard-playwright/collection-report";
import { runStandardPlaywrightProof } from "../core/standard-playwright/proof";
import type { ProofResult } from "../core/standard-playwright/result";
import type { WorkspaceTrust } from "../core/workspace-trust";
import type { FailureTarget } from "../defects/defect-navigation";
import type { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { PLAYWRIGHT_CONFIG_NAMES, relativeChildPath } from "../utils/working-dir";
import { attachStandardPlaywrightDebugger } from "./standard-playwright-debug";
import type { StandardPlaywrightResults } from "./standard-playwright-results";
import { playwrightSourceRange, readPlaywrightSource } from "./standard-playwright-source";

export const LOAD_STANDARD_PLAYWRIGHT_TESTS = "playwrightBddRunner.loadStandardPlaywrightTests";
export const OPEN_STANDARD_PLAYWRIGHT_SOURCE = "playwrightBddRunner.openStandardPlaywrightTest";
export const RUN_STANDARD_PLAYWRIGHT_TEST = "playwrightBddRunner.runStandardPlaywrightTest";
export const DEBUG_STANDARD_PLAYWRIGHT_TEST = "playwrightBddRunner.debugStandardPlaywrightTest";

const LOAD_TITLE = "Load Playwright tests";
const RELOAD_TESTS = "Workspace files changed. Use Load Playwright tests in Testing.";
const TYPESCRIPT_CONFIGS = PLAYWRIGHT_CONFIG_NAMES.filter((name) => /\.[cm]?ts$/u.test(name));

interface CollectedCase extends LocatedPlaywrightCase {
  readonly source: string;
  readonly label: string;
  readonly projectLabel: string;
}

function localFolder(): vscode.WorkspaceFolder | undefined {
  const folders = vscode.workspace.workspaceFolders;
  const folder = folders?.[0];
  return folders?.length === 1 && folder?.uri.scheme === "file" ? folder : undefined;
}

export class StandardPlaywrightDiscovery implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  private controller: vscode.TestController | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private pending: AbortController | undefined;
  private activeRun: AbortController | undefined;
  private readonly leaves = new Map<unknown, CollectedCase>();
  private target: PlaywrightCollectionTarget | undefined;
  private ownershipRoot: string | undefined;
  private generation = randomUUID();
  private disposed = false;

  constructor(
    private readonly gateway: Pick<SelectedExecutionGateway, "withStandardPlaywright" | "running">,
    private readonly trust: WorkspaceTrust,
    private readonly admission: ExecutionAdmission,
    private readonly reporterDir: string,
    private readonly logger: Logger,
    private readonly results: StandardPlaywrightResults,
  ) {
    this.subscriptions = [
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.watchFolder()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.invalidate()),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        if (contentChanges.length > 0) {this.changedFile(document.uri);}
      }),
    ];
    this.watchFolder();
  }

  public get ownsWorkspace(): boolean {
    return this.ownershipRoot !== undefined && this.ownershipRoot === localFolder()?.uri.fsPath;
  }

  public dispose(): void {
    this.disposed = true;
    this.pending?.abort();
    this.watchFolder();
    this.subscriptions.forEach((subscription) => subscription.dispose());
    if (!this.activeRun) {this.controller?.dispose();}
  }

  private watchFolder(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    const folder = this.disposed ? undefined : localFolder();
    if (folder?.uri.fsPath !== this.ownershipRoot) {this.ownershipRoot = undefined;}
    if (folder) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
      watcher.onDidChange((uri) => this.changedFile(uri));
      watcher.onDidCreate((uri) => this.changedFile(uri));
      watcher.onDidDelete((uri) => this.changedFile(uri));
      this.watcher = watcher;
    }
    this.target = undefined;
    this.invalidate();
  }

  private workspacePath(uri: vscode.Uri): string | undefined {
    const root = localFolder()?.uri.fsPath;
    const relative = root && uri.scheme === "file" ? relativeChildPath(root, uri.fsPath) : undefined;
    return relative && !/(?:^|[\\/])(?:\.git|node_modules)(?:[\\/]|$)/u.test(relative) ? relative : undefined;
  }

  private changedFile(uri: vscode.Uri): void {
    const relative = this.workspacePath(uri);
    if (!relative) {return;}
    if (this.leaves.size > 0 || (this.pending && !this.pending.signal.aborted)) {
      this.invalidate(RELOAD_TESTS);
      vscode.window.showInformationMessage(RELOAD_TESTS);
    } else if (PLAYWRIGHT_CONFIG_NAMES.some((name) => relative === name)) {this.checkTarget();}
  }

  private checkTarget(): void {
    const folder = this.disposed || !this.trust.available ? undefined : localFolder();
    const root = folder?.uri.fsPath;
    const configs = root === undefined ? [] : PLAYWRIGHT_CONFIG_NAMES.filter((name) => fs.existsSync(path.join(root, name)));
    const selected = configs[0];
    const config = root && configs.length === 1 && selected && TYPESCRIPT_CONFIGS.some((name) => name === selected)
      ? path.join(root, selected) : undefined;
    if (this.target?.config === config) {return;}
    this.target = root && config ? { root, config } : undefined;
    this.invalidate();
  }

  private invalidate(message?: string): void {
    const reason = new Error(message ?? "The Playwright inventory expired. Use Load Playwright tests in Testing.");
    this.pending?.abort(reason);
    this.activeRun?.abort(reason);
    this.clearInventory();
  }

  private clearInventory(): void {
    this.generation = randomUUID();
    this.leaves.clear();
    this.controller?.items.replace([]);
  }

  private dirtyWorkspace(): boolean {
    return vscode.workspace.textDocuments.some((document) => document.isDirty && !!this.workspacePath(document.uri));
  }

  public run(...items: readonly unknown[]): Promise<void> {
    return this.execute("run", items);
  }

  public debug(...items: readonly unknown[]): Promise<void> {
    return this.execute("debug", items);
  }

  public async defectTarget(leaf: unknown): Promise<FailureTarget | null | undefined> {
    if (!leaf || typeof leaf !== "object" || !("id" in leaf) || typeof leaf.id !== "string" ||
      !/^playwright-(?:run|source):/u.test(leaf.id)) {return undefined;}
    this.checkTarget();
    const item = this.leaves.get(leaf);
    const target = item?.run ? await this.results.failure(item.run) : undefined;
    this.checkTarget();
    if (target && item === this.leaves.get(leaf)) {return target;}
    vscode.window.showInformationMessage("No saved final failure for this Playwright case.");
    return null;
  }

  private async execute(mode: "run" | "debug", items: readonly unknown[]): Promise<void> {
    this.checkTarget();
    if (items.length !== 1) {
      if (items.some((candidate) => this.leaves.get(candidate)?.run)) {
        vscode.window.showWarningMessage(`Select one Playwright test to ${mode}.`);
      }
      return;
    }
    const leaf = items[0];
    const item = this.leaves.get(leaf);
    const run = item?.run;
    if (!item || !run || !this.target || !this.controller) {return;}
    if (this.pending || this.activeRun || this.gateway.running) {
      vscode.window.showWarningMessage(EXECUTION_ALREADY_RUNNING);
      return;
    }
    if (this.dirtyWorkspace()) {
      const message = "Save workspace changes and reload Playwright tests before running a case.";
      this.invalidate(message);
      vscode.window.showWarningMessage(message);
      return;
    }
    const label = `${item.projectLabel} · ${item.titlePath.join(" › ")} · Repeat ${item.repeat + 1} · ${item.source}`;
    const test = leaf as vscode.TestItem;
    const native = this.controller.createTestRun(new vscode.TestRunRequest([test]), mode === "debug" ? `Debug ${label}` : label, false);
    const active = new AbortController();
    this.activeRun = active;
    const output = (text: string): void => native.appendOutput(`${text.replace(/\r?\n/gu, "\r\n")}\r\n`, undefined, test);
    const cancel = (): void => active.abort(new Error("Cancelled."));
    let cancellation: vscode.Disposable | undefined;
    const startedAt = Date.now();
    const start = performance.now();
    let verified: { result: ProofResult; elapsedMs: number } | undefined;
    try {
      cancellation = native.token.onCancellationRequested(cancel);
      if (native.token.isCancellationRequested) {cancel();}
      native.started(test);
      // Updating the description refreshes the Testing row's accessible run status.
      test.description = `${mode === "debug" ? "Debug · " : ""}${item.projectLabel} · ${item.source}`;
      output(`${mode === "debug" ? "Debugging" : "Running"} ${label}`);
      const debug = mode === "debug" ? attachStandardPlaywrightDebugger(localFolder(), native, cancel) : undefined;
      const result = await this.gateway.withStandardPlaywright((signal) => this.trust.run(
        (trusted) => runStandardPlaywrightProof({
          workspace: run.workspace, configFile: run.inventory.configFile, specFile: run.inventory.specFile,
          signal: trusted, logger: this.logger, extension: {
            admission: this.admission, directory: this.reporterDir, ...(debug ? { debug } : {}),
          },
        }, run.inventory, run.selected),
        signal,
      ), active.signal);
      this.checkTarget();
      active.signal.throwIfAborted();
      const attempts = result.attempts.map((attempt) => (attempt.status === "timedOut" ? "timed out" : attempt.status));
      const outcome = `${result.status === "passed" ? "Passed" : "Failed"} · ${attempts.length} ${attempts.length === 1 ? "attempt" : "attempts"} (${attempts.join(", ")})`;
      output(outcome);
      if (result.status === "passed") {native.passed(test);}
      else {native.failed(test, new vscode.TestMessage(outcome));}
      verified = { result, elapsedMs: Math.max(0, Math.round(performance.now() - start)) };
    } catch (error) {
      this.checkTarget();
      if (active.signal.aborted && !(error instanceof ExecutionAdmissionBlockedError)) {
        output(errMsg(active.signal.reason));
        native.skipped(test);
        return;
      }
      const reason = errMsg(error).replace(/^Standard Playwright proof refused: (.)/u, (_prefix, first: string) => first.toUpperCase());
      const detail = error instanceof ExecutionAdmissionBlockedError ? `${error.message} ${error.recovery}`
        : `No verified result. ${reason}`;
      output(detail);
      native.errored(test, new vscode.TestMessage(detail));
    } finally {
      try {
        cancellation?.dispose();
        native.end();
      } finally {
        test.description = item.source;
        this.activeRun = undefined;
        if (this.disposed) {this.controller?.dispose();}
      }
    }
    if (verified) {
      const { result, elapsedMs } = verified;
      await this.results.record(run, result, item.sourceFingerprint, { startedAt, elapsedMs }).catch((error: unknown) =>
        this.logger.warn(`Could not save the verified Playwright run: ${errMsg(error)}`));
    }
  }

  public async load(): Promise<void> {
    if (this.disposed) {return;}
    this.checkTarget();
    const target = this.target;
    const folder = localFolder();
    if (!folder || !target) {
      vscode.window.showWarningMessage(!folder
        ? "Open one local workspace folder to load Playwright tests."
        : "Use a single playwright.config.ts, playwright.config.mts or playwright.config.cts at the workspace root.");
      return;
    }
    if (this.pending || this.activeRun || this.gateway.running) {
      vscode.window.showWarningMessage(EXECUTION_ALREADY_RUNNING);
      return;
    }
    if (this.dirtyWorkspace()) {
      vscode.window.showWarningMessage("Save workspace changes before loading Playwright tests.");
      return;
    }
    const pending = new AbortController();
    this.pending = pending;
    try {
      const confirmed = await vscode.window.showWarningMessage(
        `Load Playwright tests from ${folder.name} / ${path.basename(target.config)}?`,
        { modal: true, detail: `Loading evaluates the Playwright config and spec code, including their imports, with your permissions.\n${target.config}` },
        LOAD_TITLE,
      );
      this.checkTarget();
      if (confirmed !== LOAD_TITLE || pending.signal.aborted || target !== this.target || this.disposed) {return;}
      if (this.dirtyWorkspace()) {
        vscode.window.showWarningMessage("Save workspace changes before loading Playwright tests.");
        return;
      }
      this.clearInventory();
      const inventory = await withCancellableProgress({
        location: vscode.ProgressLocation.Notification, title: `Loading Playwright tests from ${folder.name}`, cancellable: true,
      }, (_progress, signal) => this.gateway.withStandardPlaywright((selected) => this.trust.run(
        (trusted) => collectPlaywright(target, path.join(this.reporterDir, COLLECTION_REPORTER), this.admission, this.logger, trusted),
        selected,
      ), signal), { controller: pending, logger: this.logger });
      this.checkTarget();
      if (pending.signal.aborted || target !== this.target || this.disposed) {return;}
      this.ownershipRoot = target.root;
      this.publish(target, inventory.cases);
      if (inventory.cases.length === 0) {vscode.window.showInformationMessage("No Playwright tests matched this configuration.");}
      else if (inventory.cases.some((item) => !item.run)) {
        vscode.window.showInformationMessage(inventory.supportedRuntime
          ? "Read-only Playwright tests require the isolated TypeScript config and spec format to run or debug."
          : "Playwright Run and Debug require standalone Node.js on PATH. Use 22.14.0 or 26.15.1 on arm64 macOS, or 22.17.1 on arm64 Linux.");
      }
    } catch (error) {
      if (this.disposed) {return;}
      if (error instanceof ExecutionAdmissionBlockedError) {
        vscode.window.showErrorMessage(`${error.message} ${error.recovery}`);
      } else if (!pending.signal.aborted) {
        vscode.window.showErrorMessage(errMsg(error));
      } else if (pending.signal.reason instanceof Error && pending.signal.reason.name === "AbortError") {
        vscode.window.showInformationMessage("Playwright collection was cancelled.");
      }
    } finally {
      this.pending = undefined;
    }
  }

  private publish(target: PlaywrightCollectionTarget, items: readonly LocatedPlaywrightCase[]): void {
    const projects = new Map<string, vscode.TestItem>();
    const controller = this.controller ??= vscode.tests.createTestController(
      "playwrightBddRunner.standardPlaywright", "Playwright Tests",
    );
    controller.refreshHandler = () => this.checkTarget();
    for (const item of items) {
      const relative = path.relative(path.dirname(target.config), item.file);
      const source = `${relative}:${item.line}:${item.column}`;
      const test = { ...item, source, label: playwrightCaseLabel(item), projectLabel: playwrightProjectLabel(item.project) };
      let project = projects.get(item.project);
      if (!project) {
        project = controller.createTestItem(`project:${item.project}`, test.projectLabel);
        projects.set(item.project, project);
      }
      const leaf = controller.createTestItem(`${item.run ? "playwright-run" : "playwright-source"}:${this.generation}:${item.id}`, test.label, vscode.Uri.file(item.file));
      leaf.range = playwrightSourceRange(item);
      leaf.description = item.run ? source : `${source} · Read-only`;
      this.leaves.set(leaf, test);
      project.children.add(leaf);
    }
    controller.items.replace([...projects.values()]);
  }

  public async openSource(...items: readonly unknown[]): Promise<void> {
    this.checkTarget();
    if (items.length !== 1) {return;}
    const leaf = items[0];
    const root = this.target?.root;
    const item = this.leaves.get(leaf);
    if (!root || !item) {return;}
    try {
      const { document, selection } = await readPlaywrightSource(root, item);
      this.checkTarget();
      if (this.leaves.get(leaf) !== item) {return;}
      await vscode.window.showTextDocument(document, { selection });
    } catch {
      if (this.leaves.get(leaf) === item) {
        const message = "The Playwright source changed or is unavailable. Use Load Playwright tests in Testing.";
        this.invalidate(message);
        vscode.window.showWarningMessage(message);
      }
    }
  }

}
