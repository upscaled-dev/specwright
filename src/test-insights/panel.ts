import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { TEST_INSIGHTS_RETENTION_SETTING, type ExtensionConfig } from "../core/extension-config";
import type { DefectHistory } from "../defects/defect-history";
import type { Logger } from "../utils/logger";
import { isPlaywrightReportLimitError } from "../utils/playwright-report-reader";
import { createNonce } from "../utils/webview";
import { insightsCsv } from "../webview/test-insights-csv";
import { parseInsightsRequest, periodError, PLAYWRIGHT_IMPORT_COMMAND, utcDay,
  type InsightPeriod, type InsightsRequest, type InsightsUpdate,
} from "../webview/test-insights-protocol";
import { attachKnownBugs, captureTestInsights } from "./capture";
import { TestInsightsHistory } from "./history";
import { readImportedPlaywrightReport } from "./playwright-report-import";
import { renderTestInsightsDocument } from "./report-document";

const VIEW_TYPE = "playwrightBddRunner.testInsights";
function importError(error: unknown): string {
  if (isPlaywrightReportLimitError(error)) {return "exceeds the 16 MiB import limit";}
  const message = error instanceof Error ? error.message : "";
  return ( /^(is |contains |has |exceeds )/u.test(message) ? message : "could not be read as a Playwright JSON report")
    .replace(/\.+$/u, "");
}

function importMessage(name: string, detail: string): string {
  return `${name.slice(0, 160)}: ${detail.charAt(0).toUpperCase()}${detail.slice(1)}`;
}

export class TestInsights implements vscode.Disposable {
  public readonly capture;
  private readonly history: TestInsightsHistory;
  private readonly disposables: vscode.Disposable[];
  private readonly script: vscode.Uri;
  private panel: vscode.WebviewPanel | undefined;
  private busy = false;
  private ready = false;
  private importing = false;
  private closing: Promise<void> | undefined;
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(
    context: vscode.ExtensionContext,
    config: ExtensionConfig,
    private readonly defects: DefectHistory,
    private readonly logger: Logger,
    environment: (root: string | undefined) => string,
  ) {
    const storage = context.storageUri?.fsPath;
    this.history = new TestInsightsHistory(storage ? path.join(storage, "test-insights", "v1") : undefined,
      () => config.testInsightsRetentionDays, (message, error) => {this.warn(message, error);});
    this.capture = captureTestInsights(this.history, environment);
    this.script = vscode.Uri.joinPath(context.extensionUri, "dist", "test-insights.js");
    this.disposables = [
      this.history.onDidChange(() => {if (!this.importing) {this.sendCatalog().catch(() => undefined);}}),
      this.defects.onDidChangeRunEvidence(() => {this.sendCatalog().catch(() => undefined);}),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`playwrightBddRunner.${TEST_INSIGHTS_RETENTION_SETTING}`)) {this.history.prune().catch(() => undefined);}
      }),
    ];
    this.pruneTimer = setInterval(() => {this.history.prune().catch(() => undefined);}, 60 * 60 * 1000);
    this.pruneTimer.unref();
    this.history.prune().catch(() => undefined);
  }

  public dispose(): Promise<void> {
    if (this.closing) {return this.closing;}
    clearInterval(this.pruneTimer);
    this.panel?.dispose();
    for (const disposable of this.disposables) {disposable.dispose();}
    this.closing = this.history.dispose();
    return this.closing;
  }

  public open(): void {
    if (this.panel) {this.panel.reveal(); return;}
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE, "Test Insights", vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.script, "..")] },
    );
    this.panel = panel;
    this.ready = false;
    const onMessage = panel.webview.onDidReceiveMessage((input: unknown) => {
      const message = parseInsightsRequest(input);
      if (message) {this.receive(panel, message).catch(() => undefined);}
    });
    panel.onDidDispose(() => {
      onMessage.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
      }
    });
    const nonce = createNonce();
    const uri = panel.webview.asWebviewUri(this.script).toString();
    panel.webview.html = renderTestInsightsDocument(nonce, { uri });
  }

  public get onDidChange(): vscode.Event<void> {return this.history.onDidChange;}

  public overview() {
    return this.history.overview(3);
  }

  private async post(message: InsightsUpdate, panel = this.panel): Promise<void> {
    if (panel && panel === this.panel && this.ready) {
      await panel.webview.postMessage(message);
    }
  }

  private async sendCatalog(selected?: string): Promise<void> {
    const panel = this.panel;
    if (!panel || !this.ready) {return;}
    try {
      const runs = await this.history.catalog();
      await this.post({ type: "catalog", runs, notice: this.history.notice, ...(selected ? { selected } : {}) }, panel);
    } catch (error) {
      this.warn("Test Insights could not read workspace history.", error);
      await this.post({ type: "catalog", runs: [], notice: "Test Insights could not read workspace history." }, panel);
    }
  }

  private async receive(panel: vscode.WebviewPanel, message: InsightsRequest): Promise<void> {
    if (this.panel !== panel) {return;}
    if (message.type === "ready") {this.ready = true; await this.sendCatalog(); return;}
    if (message.type === "report") {
      try {
        const runs = await this.report(message.period);
        await this.post({ type: "report", period: message.period, runs, notice: this.history.notice }, panel);
      } catch (error) {
        await this.post({ type: "error", period: message.period, message: error instanceof Error
          ? error.message : "Test Insights could not prepare this report." }, panel);
      }
      return;
    }
    if (message.type === "copyImportCommand") {
      try {
        await vscode.env.clipboard.writeText(PLAYWRIGHT_IMPORT_COMMAND);
        await this.post({ type: "copyImportCommand", copied: true }, panel);
      } catch (error) {
        this.logger.warn("Test Insights could not copy the Playwright command.", { error: String(error) });
        await this.post({ type: "copyImportCommand", copied: false }, panel);
      }
      return;
    }
    if (this.busy) {return;}
    this.busy = true;
    try {
      if (message.type === "cleanup") {await this.cleanup(message.id);}
      else if (message.type === "import") {await this.importReports();}
      else {await this.export(message.type, message.period, message.selected);}
    } catch (error) {
      this.warn(message.type === "cleanup" ? "Test Insights could not clean up history."
        : message.type === "import" ? "Test Insights could not import Playwright reports." : "Test Insights could not save the report.", error);
    } finally {
      this.busy = false;
    }
  }

  private async report(period: InsightPeriod) {
    const runs = await this.history.report(period);
    return attachKnownBugs(runs, this.defects.list());
  }

  private async cleanup(selectedId: string | undefined): Promise<void> {
    const { entries, unavailable } = await this.history.cleanupSnapshot();
    if (!entries.length && !unavailable.length) {
      await vscode.window.showInformationMessage("There are no Test Insights runs to delete.");
      return;
    }
    const selected = entries.find(({ summary }) => summary.id === selectedId);
    const options = [
      { label: "All recorded runs…", description: `${entries.length} runs · ${unavailable.length} unavailable files`, scope: "all" },
    ];
    if (entries.length) {options.unshift({ label: "Older runs…", description: "Choose a cutoff date", scope: "older" });}
    if (selected) {
      const { title, startedAt } = selected.summary;
      options.unshift({ label: "Selected run…", description: `${title} · ${utcDay(startedAt)}`, scope: "selected" });
    }
    const choice = await vscode.window.showQuickPick(options, { placeHolder: "Choose Test Insights history to delete" });
    if (!choice) {return;}
    let targets = entries;
    if (choice.scope === "selected" && selected) {targets = [selected];}
    if (choice.scope === "older") {
      const cutoff = await vscode.window.showInputBox({
        prompt: "Delete Test Insights runs before this UTC date",
        placeHolder: "YYYY-MM-DD",
        validateInput: (value) => (periodError({ from: value, through: value }) ? "Enter a valid date in YYYY-MM-DD format." : undefined),
      });
      if (!cutoff) {return;}
      targets = entries.filter(({ summary }) => utcDay(summary.startedAt) < cutoff);
    }
    const recovery = choice.scope === "all" ? unavailable : [];
    if (!targets.length && !recovery.length) {
      await vscode.window.showInformationMessage("No recorded runs match the cleanup selection.");
      return;
    }
    const confirm = "Delete history";
    const runCount = `${targets.length} ${targets.length === 1 ? "run" : "runs"}`;
    const recoveryCount = recovery.length ? ` and ${recovery.length} unavailable ${recovery.length === 1 ? "file" : "files"}` : "";
    const approved = await vscode.window.showWarningMessage(
      `Permanently delete ${runCount}${recoveryCount} from Test Insights?`, { modal: true }, confirm,
    );
    if (approved === confirm) {await this.history.remove([...targets.map(({ file }) => file), ...recovery]);}
  }

  private async importReports(): Promise<void> {
    const files = await vscode.window.showOpenDialog({ title: "Import Playwright JSON Report", canSelectFiles: true,
      canSelectFolders: false, canSelectMany: true, filters: { JSON: ["json"] } });
    if (!files?.length) {return;}
    this.importing = true;
    let selected: string | undefined;
    try {
      selected = await this.importFiles(files);
    } finally {
      this.importing = false;
      await this.sendCatalog(selected);
    }
  }

  private async importFiles(files: readonly vscode.Uri[]): Promise<string | undefined> {
    const messages: string[] = [];
    let imported = 0, duplicates = 0, expired = 0, rejected = 0, results = 0;
    let selected: string | undefined;
    for (const file of files.slice(0, 100)) {
      const name = path.basename(file.fsPath) || "selected file";
      try {
        if (file.scheme !== "file" || !file.fsPath.toLowerCase().endsWith(".json")) {throw new Error("is not a local JSON file");}
        const run = await readImportedPlaywrightReport(file.fsPath);
        if (this.history.expired(run)) {
          expired += 1;
          messages.push(importMessage(name, "outside your retention period"));
          continue;
        }
        const outcome = await this.history.record(run);
        if (outcome === "recorded") {
          imported += 1;
          results += run.count;
          selected = run.id;
        } else if (outcome === "duplicate") {
          duplicates += 1;
          messages.push(importMessage(name, "already imported"));
        } else {
          rejected += 1;
          messages.push(importMessage(name, "could not be saved"));
        }
      } catch (error) {
        rejected += 1;
        messages.push(importMessage(name, importError(error)));
      }
    }
    if (files.length > 100) {
      rejected += files.length - 100;
      messages.unshift(`${files.length - 100} additional files: import is limited to 100 files`);
    }
    const summary = [imported && `Imported ${imported} report${imported === 1 ? "" : "s"} with ${results.toLocaleString()} results`,
      duplicates && `skipped ${duplicates} duplicate${duplicates === 1 ? "" : "s"}`,
      expired && `skipped ${expired} expired report${expired === 1 ? "" : "s"}`,
      rejected && `rejected ${rejected} file${rejected === 1 ? "" : "s"}`].filter(Boolean).join(". ") || "No reports were imported";
    const shown = messages.slice(0, 10);
    const detail = shown.length ? `. ${[...shown, ...(messages.length > shown.length ? [`${messages.length - shown.length} more file results`] : [])].join(". ")}.` : ".";
    if (rejected || expired) {Promise.resolve(vscode.window.showWarningMessage(summary + detail)).catch(() => undefined);}
    else {Promise.resolve(vscode.window.showInformationMessage(summary + detail)).catch(() => undefined);}
    return selected;
  }

  private async export(type: "html" | "csv" | "pdf", period: InsightPeriod, selected: string | undefined): Promise<void> {
    const runs = await this.report(period);
    if (!runs.some((run) => run.count > 0)) {return;}
    const kind = type === "csv" ? "csv" : "html";
    const filename = `test-insights-${period.from}-to-${period.through}.${kind}`;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const target = await vscode.window.showSaveDialog({
      ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, filename) } : {}),
      title: type === "pdf" ? "Save HTML to open and print to PDF" : `Save Test Insights ${kind.toUpperCase()}`,
      filters: kind === "csv" ? { CSV: ["csv"] } : { HTML: ["html"] },
    });
    if (!target) {return;}
    const payload = kind === "csv" ? insightsCsv(runs) : renderTestInsightsDocument(createNonce(), {
      bundle: (await fs.readFile(this.script.fsPath, "utf8")).replace(/^\/\/# sourceMappingURL=.*$/gm, ""), period, runs, notice: this.history.notice,
      ...(selected ? { selected } : {}),
    });
    await vscode.workspace.fs.writeFile(target, Buffer.from(payload));
    if (type === "pdf") {
      const opened = await vscode.env.openExternal(target);
      await vscode.window.showInformationMessage(opened
        ? "Use Print / PDF in the saved report to print or save a PDF."
        : "Open the saved HTML in a browser and use Print / PDF.");
    }
  }

  private warn(message: string, error?: unknown): void {
    this.logger.warn(message, error === undefined ? undefined : { error: String(error) });
    Promise.resolve(vscode.window.showWarningMessage(message)).catch(() => undefined);
  }
}
