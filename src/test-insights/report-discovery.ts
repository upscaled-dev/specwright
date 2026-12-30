import * as path from "node:path";
import * as vscode from "vscode";
import { ExtensionConfig, TEST_INSIGHTS_REPORT_PATHS_SETTING } from "../core/extension-config";
import type { PrivilegedOperation, WorkspaceTrust } from "../core/workspace-trust";
import { nativePathCaseKey } from "../utils/path-keys";
import { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../webview/glob-limits";
import type { InsightsUpdate } from "../webview/test-insights-protocol";
import type { TestInsightsHistory } from "./history";
import { importReportFiles, isLocalJsonReport, REPORT_IMPORT_LIMIT, type ReportImportFile } from "./report-import";

const REPORT_WRITE_QUIET_MS = 250;
const REPORT_FILE_LIMIT_NOTICE = `Report locations matched more than ${REPORT_IMPORT_LIMIT} files. Narrow the paths and scan again.`;
const REPORT_TRUST_NOTICE = "Trust this workspace to scan Playwright JSON reports.";
type ScanUpdate = Extract<InsightsUpdate, { type: "reportScan" }>;

interface Target {
  readonly folder: vscode.WorkspaceFolder;
  readonly pattern: vscode.RelativePattern;
}

interface ScanSession {
  readonly targets: readonly Target[];
  readonly notice: string;
  readonly abort: AbortController;
  readonly access: PrivilegedOperation;
  readonly cancellation: vscode.CancellationTokenSource;
  readonly watchers: vscode.Disposable[];
  readonly changes: Map<string, ReportImportFile>;
  full: "manual" | "automatic" | undefined;
  overflow: boolean;
}

function validReportPath(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_ONE_SHOT_GLOB_LENGTH
    && !path.win32.isAbsolute(value) && !/^[a-z]:|[\\\0]/iu.test(value) && !value.split("/").includes("..");
}

function configuredTargets(): { targets: Target[]; notice: string } {
  const targets: Target[] = [];
  let invalid = false;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") {continue;}
    const config = ExtensionConfig.create(vscode.workspace.getConfiguration("playwrightBddRunner", folder.uri), false);
    const globs: unknown = config.testInsightsReportPaths;
    if (!Array.isArray(globs) || globs.length > MAX_ONE_SHOT_GLOBS || !globs.every(validReportPath)) {
      invalid = true;
      continue;
    }
    for (const glob of new Set<string>(globs)) {
      if (targets.length === MAX_ONE_SHOT_GLOBS) {
        return { targets: [], notice: `Report locations supports up to ${MAX_ONE_SHOT_GLOBS} paths across local workspace folders.` };
      }
      targets.push({ folder, pattern: new vscode.RelativePattern(folder, glob) });
    }
  }
  const notice = invalid ? "Skipped invalid Report locations settings. Use workspace-relative paths or globs."
    : targets.length ? "" : "Use Report locations to choose which Playwright JSON reports to scan in local workspace folders.";
  return { targets, notice };
}

function ownedFile(uri: vscode.Uri, folder: vscode.WorkspaceFolder): ReportImportFile | undefined {
  return isLocalJsonReport(uri) && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString()
    ? { uri, root: folder.uri.fsPath } : undefined;
}

export class ReportDiscovery {
  private readonly subscriptions: vscode.Disposable[];
  private session: ScanSession | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private working: Promise<void> | undefined;
  private status: ScanUpdate = { type: "reportScan", notice: "", canScan: false };

  constructor(
    private readonly history: TestInsightsHistory,
    private readonly trust: WorkspaceTrust,
    private readonly publish: (status: ScanUpdate, completed?: { selected?: string }) => void,
    private readonly onStart?: () => void,
  ) {
    this.subscriptions = [
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration(`playwrightBddRunner.${TEST_INSIGHTS_REPORT_PATHS_SETTING}`)) {this.rebind();}
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.rebind()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.rebind()),
    ];
    this.rebind();
  }

  public get current(): ScanUpdate {return this.status;}
  public get active(): boolean {return this.working !== undefined;}

  public scan(): void {
    if (!this.session || !this.status.canScan) {return;}
    this.session.full = "manual";
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pump();
  }

  public async dispose(): Promise<void> {
    this.subscriptions.forEach(disposable => disposable.dispose());
    this.retire();
    await this.working;
  }

  private update(notice: string, canScan: boolean, completed?: { selected?: string }): void {
    this.status = { type: "reportScan", notice, canScan };
    this.publish(this.status, completed);
  }

  private retire(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const session = this.session;
    this.session = undefined;
    if (!session) {return;}
    session.abort.abort();
    session.cancellation.cancel();
    session.cancellation.dispose();
    session.watchers.forEach(watcher => watcher.dispose());
    if (this.working) {this.working.then(() => session.access.dispose()).catch(() => session.access.dispose());}
    else {session.access.dispose();}
  }

  private rebind(): void {
    this.retire();
    if (!this.trust.available) {this.update(REPORT_TRUST_NOTICE, false); return;}
    const { targets, notice } = configuredTargets();
    if (!targets.length) {this.update(notice, false); return;}
    const abort = new AbortController();
    const session: ScanSession = { targets, notice, abort, access: this.trust.begin(abort.signal),
      cancellation: new vscode.CancellationTokenSource(), watchers: [], changes: new Map(), full: "automatic", overflow: false };
    this.session = session;
    session.access.signal.addEventListener("abort", () => {
      if (this.session === session) {this.retire(); this.update(REPORT_TRUST_NOTICE, false);}
    }, { once: true });
    for (const { folder, pattern } of targets) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern, false, false, true);
      const changed = (uri: vscode.Uri): void => this.queue(session, uri, folder);
      session.watchers.push(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed));
    }
    this.update("Scanning report locations…", false);
    this.pump();
  }

  private queue(session: ScanSession, uri: vscode.Uri, folder: vscode.WorkspaceFolder): void {
    if (session !== this.session || !this.trust.available) {return;}
    const file = ownedFile(uri, folder);
    if (!file) {return;}
    const key = nativePathCaseKey(uri.fsPath);
    if (session.changes.size < REPORT_IMPORT_LIMIT || session.changes.has(key)) {session.changes.set(key, file);}
    else {session.overflow = true;}
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {this.timer = undefined; this.pump();}, REPORT_WRITE_QUIET_MS);
    this.timer.unref();
  }

  private async collect(session: ScanSession): Promise<readonly ReportImportFile[] | undefined> {
    const files = new Map<string, ReportImportFile>();
    for (const { folder, pattern } of session.targets) {
      session.access.signal.throwIfAborted();
      const matches = await vscode.workspace.findFiles(pattern, null, REPORT_IMPORT_LIMIT + 1, session.cancellation.token);
      if (matches.length > REPORT_IMPORT_LIMIT) {return undefined;}
      for (const uri of matches) {
        const file = ownedFile(uri, folder);
        if (file) {files.set(nativePathCaseKey(uri.fsPath), file);}
        if (files.size > REPORT_IMPORT_LIMIT) {return undefined;}
      }
    }
    return [...files.values()];
  }

  private pump(): void {
    const session = this.session;
    if (!session || this.working || this.timer || (!session.full && !session.changes.size)) {return;}
    const { full, overflow } = session;
    const changed = [...session.changes.values()];
    session.full = undefined;
    session.changes.clear();
    session.overflow = false;
    this.onStart?.();
    this.update("Scanning report locations…", false);
    this.working = this.run(session, full, overflow, changed).then(result => {
      this.working = undefined;
      if (session === this.session) {
        this.update([session.notice, result.notice].filter(Boolean).join(" "), true,
          result.selected ? { selected: result.selected } : {});
      } else {
        this.publish(this.status, {});
      }
      this.pump();
    });
  }

  private async run(session: ScanSession, full: ScanSession["full"], overflow: boolean, changed: readonly ReportImportFile[]) {
    try {
      const files = full ? await this.collect(session) : changed;
      session.access.signal.throwIfAborted();
      if (!files || !full && overflow) {return { notice: REPORT_FILE_LIMIT_NOTICE };}
      if (!files.length) {return { notice: "No Playwright JSON reports matched the configured locations." };}
      const result = await importReportFiles(this.history, files, session.access.signal);
      return { notice: result.summary + result.detail, selected: full === "manual" ? result.selected : undefined };
    } catch {
      return { notice: "Could not scan Playwright JSON reports. Check Report locations and try again." };
    }
  }
}
