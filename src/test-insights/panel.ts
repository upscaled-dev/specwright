import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { TEST_INSIGHTS_REPORT_PATHS_SETTING, TEST_INSIGHTS_RETENTION_SETTING, type ExtensionConfig } from "../core/extension-config";
import { WorkspaceTrust } from "../core/workspace-trust";
import type { DefectHistory } from "../defects/defect-history";
import type { Logger } from "../utils/logger";
import { createNonce } from "../utils/webview";
import { insightsCsv } from "../webview/test-insights-csv";
import { LEGACY_IMPORT_MATCH, parseInsightsRequest, periodError, PLAYWRIGHT_IMPORT_COMMAND, utcDay,
  type InsightPeriod, type InsightReportRun, type InsightSnapshot, type InsightsRequest, type InsightsUpdate,
} from "../webview/test-insights-protocol";
import { attachKnownBugs, captureTestInsights } from "./capture";
import { TestInsightsHistory } from "./history";
import { ReportDiscovery } from "./report-discovery";
import { importReportFiles } from "./report-import";
import { renderTestInsightsDocument } from "./report-document";

const VIEW_TYPE = "playwrightBddRunner.testInsights";
const REFRESH_NOTICE = "Test Insights could not refresh workspace history. Change the report period or select Scan reports to retry.";

export class TestInsights implements vscode.Disposable {
  public readonly capture;
  private readonly history: TestInsightsHistory;
  private readonly discovery: ReportDiscovery;
  private readonly disposables: vscode.Disposable[];
  private readonly script: vscode.Uri;
  private panel: vscode.WebviewPanel | undefined;
  private busy = false;
  private ready = false;
  private importing = false;
  private historyRevision = 0;
  private catalogRevision = 0;
  private reportRequest = 0;
  private reportSnapshot: InsightSnapshot | undefined;
  private closing: Promise<void> | undefined;
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(
    context: vscode.ExtensionContext,
    config: ExtensionConfig,
    private readonly defects: DefectHistory,
    private readonly logger: Logger,
    environment: (root: string | undefined) => string,
    trust = new WorkspaceTrust(() => vscode.workspace.isTrusted),
  ) {
    const storage = context.storageUri?.fsPath;
    this.history = new TestInsightsHistory(storage ? path.join(storage, "test-insights", "v1") : undefined,
      () => config.testInsightsRetentionDays, (message, error) => {this.warn(message, error);});
    this.capture = captureTestInsights(this.history, environment);
    this.script = vscode.Uri.joinPath(context.extensionUri, "dist", "test-insights.js");
    this.discovery = new ReportDiscovery(this.history, trust, (status, completed) => {
      this.post(status).catch(() => undefined);
      if (completed && !this.importing) {this.sendCatalog(completed.selected, !completed.selected).catch(() => undefined);}
    }, () => this.beginHistoryUpdate());
    this.disposables = [
      this.history.onDidChange(() => {if (!this.importing && !this.discovery.active) {this.sendCatalog().catch(() => undefined);}}),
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
    this.closing = this.discovery.dispose().finally(() => this.history.dispose());
    return this.closing;
  }

  public record(run: InsightReportRun): Promise<void> {
    return this.history.record(run).then(() => undefined);
  }

  public latestPlaywrightFailure(caseId: string) {
    return this.history.latestPlaywrightFailure(caseId);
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
        this.reportSnapshot = undefined;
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

  private beginHistoryUpdate(): void {
    this.historyRevision += 1;
    this.reportSnapshot = undefined;
    this.post({ type: "blockExports" }).catch(() => undefined);
  }

  private async sendCatalog(selected?: string, passive = false): Promise<void> {
    const panel = this.panel;
    if (!panel || !this.ready) {return;}
    const revision = this.historyRevision;
    try {
      const runs = await this.history.catalog();
      if (revision === this.historyRevision && !this.discovery.active && !this.importing) {this.catalogRevision = revision;}
      else if (!selected) {return;}
      if (panel !== this.panel) {return;}
      this.reportRequest += 1;
      this.reportSnapshot = undefined;
      await this.post({ type: "catalog", runs, notice: this.history.notice,
        ...(selected ? { selected } : {}), ...(passive ? { passive: true } : {}) }, panel);
    } catch (error) {
      if (revision !== this.historyRevision || this.discovery.active || this.importing) {return;}
      if (passive) {
        await this.post({ type: "storageNotice", notice: REFRESH_NOTICE }, panel);
        return;
      }
      this.warn("Test Insights could not read workspace history.", error);
      this.reportRequest += 1;
      this.reportSnapshot = undefined;
      await this.post({ type: "catalog", runs: [], notice: "Test Insights could not read workspace history." }, panel);
    }
  }

  private async receive(panel: vscode.WebviewPanel, message: InsightsRequest): Promise<void> {
    if (this.panel !== panel) {return;}
    if (message.type === "ready") {
      this.ready = true;
      await this.post(this.discovery.current, panel);
      await this.sendCatalog();
      return;
    }
    if (message.type === "reportLocations") {
      await vscode.commands.executeCommand("workbench.action.openSettings", `@id:playwrightBddRunner.${TEST_INSIGHTS_REPORT_PATHS_SETTING}`);
      return;
    }
    if (message.type === "scanReports") {this.discovery.scan(); return;}
    if (message.type === "report") {
      const request = ++this.reportRequest;
      this.reportSnapshot = undefined;
      const revision = this.catalogRevision;
      if (revision !== this.historyRevision) {
        if (this.discovery.active || this.importing) {
          await this.post({ type: "error", period: message.period, message: "Wait for the report scan or import to finish." }, panel);
          return;
        }
        await this.sendCatalog(undefined, true);
        if (this.catalogRevision !== this.historyRevision) {
          await this.post({ type: "error", period: message.period, message: REFRESH_NOTICE }, panel);
        }
        return;
      }
      try {
        const runs = await this.report(message.period);
        if (revision !== this.historyRevision || request !== this.reportRequest || panel !== this.panel) {return;}
        const snapshot = { period: message.period, runs, notice: this.history.notice };
        this.reportSnapshot = snapshot;
        await this.post({ type: "report", ...snapshot }, panel);
      } catch (error) {
        if (revision !== this.historyRevision || request !== this.reportRequest) {return;}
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
      else if (this.catalogRevision === this.historyRevision) {await this.export(message.type, message.period, message.selected);}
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
    this.beginHistoryUpdate();
    let selected: string | undefined;
    try {
      const keep = "Keep separate report";
      const result = await importReportFiles(this.history, files.map(uri => ({ uri })), undefined, async (name) =>
        await vscode.window.showWarningMessage(`${name}\n\n${LEGACY_IMPORT_MATCH}`, {
          modal: true, detail: "Keep it separately only if it came from a distinct run.",
        }, keep) === keep);
      selected = result.selected;
      const notice = result.summary + result.detail;
      if (result.rejected || result.expired) {Promise.resolve(vscode.window.showWarningMessage(notice)).catch(() => undefined);}
      else {Promise.resolve(vscode.window.showInformationMessage(notice)).catch(() => undefined);}
    } finally {
      this.importing = false;
      await this.sendCatalog(selected);
    }
  }

  private async export(type: "html" | "csv" | "pdf", period: InsightPeriod, selected: string | undefined): Promise<void> {
    const snapshot = this.reportSnapshot;
    if (snapshot?.period.from !== period.from || period.through !== snapshot.period.through ||
      period.runId !== snapshot.period.runId || !snapshot.runs.some(run => run.count > 0)) {return;}
    const { runs, notice } = snapshot;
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
      bundle: (await fs.readFile(this.script.fsPath, "utf8")).replace(/^\/\/# sourceMappingURL=.*$/gm, ""), period, runs, notice,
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
