import * as vscode from "vscode";
import type { ProviderRegistry } from "../core/provider-registry";
import type { DefectHistory } from "../defects/defect-history";
import type { TestInsights } from "../test-insights/panel";
import type { PlaywrightBddTestProvider } from "../test-providers/playwright-bdd-test-provider";
import { contentSecurityPolicy, escapeHtml } from "../utils/webview";
import { renderWorkspaceHeader, workspaceWebviewStyles } from "../ui/workspace-webview";
import type { InsightRun } from "../webview/test-insights-protocol";
import { type InsightRunTotals, STATE_LABEL } from "../webview/test-insights-model";

const VIEW_TYPE = "playwrightBddRunner.workspaceOverview";
const COMMAND = "playwrightBddRunner.openWorkspaceOverview";

function commandUri(command: string, argument?: unknown): string {
  return `command:${command}${argument === undefined ? "" : `?${encodeURIComponent(JSON.stringify([argument]))}`}`;
}

function action(label: string, command: string, argument?: unknown, primary = false): string {
  return `<a class="workspace-action ${primary ? "workspace-action--primary" : "workspace-action--quiet"}" href="${escapeHtml(commandUri(command, argument))}">${escapeHtml(label)}</a>`;
}

function plural(value: number, noun: string): string {return `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;}

function latestOutcome(run: InsightRun, totals: InsightRunTotals): string {
  if (run.state !== "complete") {
    return `<p>${STATE_LABEL[run.state]} · Pass rate unavailable</p>`;
  }
  const { total, failures, executed } = totals;
  if (!executed) {return "<p>Pass rate unavailable. This run has no passed or failed results.</p>";}
  const passed = total.P + total.R;
  const rate = (100 * passed / executed).toFixed(1);
  const display = failures && rate === "100.0" ? "&gt;99.9" : rate;
  return `<p class="overview-rate">Pass rate: ${display}%</p>
    <p class="overview-rate-detail">
      <span class="passed">${passed} passed</span> · <span class="failed">${failures} failed</span>
      · ${run.count - executed} excluded
    </p>`;
}

function elapsed(ms: number): string {
  if (ms < 1_000) {return `${Math.round(ms)} ms`;}
  if (ms < 60_000) {return `${(ms / 1_000).toFixed(1)} s`;}
  return `${(ms / 60_000).toFixed(1)} min`;
}

const RUN_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type Insights = Awaited<ReturnType<TestInsights["overview"]>>;

const loading = '<p class="workspace-status">Loading…</p>';

function recentRuns(insights: Insights | null | undefined): string {
  if (insights === null) {return loading;}
  if (!insights) {return '<p class="workspace-status">Test Insights history is unavailable.</p>';}
  const { totals, recent, notice } = insights;
  const latest = recent[0];
  if (!latest) {
    const guidance = notice || "Run a scenario in Testing to collect local evidence.";
    return `<p>Pass rate unknown</p><p class="workspace-status">${escapeHtml(guidance)}</p>`;
  }
  const rows = recent.map((run) => {
    const source = run.origin === "imported" ? "Imported · " : "";
    return `<li>
      <strong>${escapeHtml(run.runner === "playwright" ? "Playwright test run" : run.title)}</strong>
      <span>${source}${STATE_LABEL[run.state]} · ${plural(run.count, "result")} · ${RUN_TIME.format(run.startedAt)} · ${elapsed(run.elapsedMs)}</span>
    </li>`;
  });
  const source = latest.origin === "imported" ? "Imported" : "Local";
  const headline = totals
    ? `${latestOutcome(latest, totals)}<p class="workspace-status">${source} · ${RUN_TIME.format(latest.startedAt)}</p>`
    : "<p>Pass rate unavailable. The latest result could not be confirmed.</p>";
  return `${headline}
    ${notice ? `<p class="workspace-status">${escapeHtml(notice)}</p>` : ""}
    ${totals ? "" : "<strong>Previously saved runs</strong>"}
    <ul class="overview-list">${rows.join("")}</ul>`;
}

type FailureHistory = Pick<DefectHistory, "list" | "onDidChange"> & { readonly hasUnreadableRuns?: boolean };

function failureLink(history: FailureHistory): string {
  const unavailable = '<p class="workspace-status">Local failure evidence is unavailable.</p>';
  try {
    for (const run of history.list()) {
      if (run?.status !== "failed") {continue;}
      if (!Array.isArray(run.failures)) {return unavailable;}
      if (!run.failures.length) {continue;}
      const failure = run.failures[0];
      if (typeof run.id !== "string" || !Number.isFinite(run.createdAt)
        || typeof failure?.id !== "string" || typeof failure.name !== "string" || typeof failure.source !== "string"
        || (failure.outcome !== "failed" && failure.outcome !== "timed-out")
        || (failure.sourceLine !== undefined && (!Number.isSafeInteger(failure.sourceLine) || failure.sourceLine < 1))) {
        return unavailable;
      }
      if (run.playwrightCaseId) {
        return `<p class="workspace-status">Latest recorded Playwright failure · ${RUN_TIME.format(run.createdAt)}</p>`;
      }
      const href = commandUri("playwrightBddRunner.showDefects", { runId: run.id, failureId: failure.id });
      const line = failure.sourceLine ? `:${failure.sourceLine}` : "";
      return `<a class="overview-link" href="${escapeHtml(href)}">${escapeHtml(failure.name)}</a>
        <p class="workspace-status">Latest recorded failure · ${RUN_TIME.format(run.createdAt)}
          · ${escapeHtml(failure.source)}${line} · ${escapeHtml(failure.outcome)}</p>`;
    }
    return history.hasUnreadableRuns ? unavailable : '<p class="workspace-status">No recorded local failure evidence yet.</p>';
  } catch {
    return unavailable;
  }
}

// Null means loading. Undefined means the source could not provide a trustworthy value.
interface OverviewData {
  discovery: Awaited<ReturnType<PlaywrightBddTestProvider["overviewSnapshot"]>> | null | undefined;
  health: Awaited<ReturnType<ProviderRegistry["cachedStepUsageSummary"]>> | null;
  insights: Insights | null | undefined;
  failure: string;
  stepsPanelActive: boolean;
}

function loadCard<T>(request: Promise<T>, publish: (result: T | undefined) => void): void {
  request.then(publish, () => publish(undefined));
}

export class WorkspaceOverview implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly subscriptions: vscode.Disposable[];
  private data!: OverviewData;
  private discoveryRevision = 0;
  private healthRevision = 0;
  private readingHistory = false;
  private historyChanged = false;
  private scheduled = false;
  private readonly changes = new Set<"discovery" | "health">();

  constructor(
    private readonly provider: Pick<PlaywrightBddTestProvider, "overviewSnapshot" | "onDidChangeDiscovery">,
    private readonly registry: Pick<ProviderRegistry, "cachedStepUsageSummary" | "stepsPanelActive" | "onDidChangeStepHealth">,
    private readonly insights: Pick<TestInsights, "overview" | "onDidChange">,
    private readonly defects: FailureHistory,
  ) {
    this.subscriptions = [
      provider.onDidChangeDiscovery(() => this.changed("discovery")),
      registry.onDidChangeStepHealth(() => this.changed("health")),
      insights.onDidChange(() => this.readHistory(true)),
      defects.onDidChange(() => this.readFailure()),
    ];
  }

  public open(): void {
    if (this.panel) {this.panel.reveal(); this.refresh(); return;}
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, "Workspace Overview", vscode.ViewColumn.Active, {
      enableCommandUris: [
        COMMAND,
        "playwrightBddRunner.openStoryExplorer",
        "playwrightBddRunner.openCoverage",
        "playwrightBddRunner.openTesting",
        "playwrightBddRunner.openSteps",
        "playwrightBddRunner.diagnoseWorkspace",
        "playwrightBddRunner.openTestInsights",
        "playwrightBddRunner.showDefects",
      ],
      localResourceRoots: [],
    });
    this.panel = panel;
    this.data = { discovery: null, health: null, insights: null, failure: "", stepsPanelActive: this.registry.stepsPanelActive };
    let visible = panel.visible;
    panel.onDidDispose(() => {
      if (this.panel === panel) {this.panel = undefined;}
    });
    panel.onDidChangeViewState(() => {
      if (visible === panel.visible) {return;}
      visible = panel.visible;
      if (visible) {this.refresh();}
      else if (this.readingHistory) {this.historyChanged = true;}
    });
    this.refresh();
  }

  public dispose(): void {
    for (const subscription of this.subscriptions) {subscription.dispose();}
    this.panel?.dispose();
  }

  private changed(section: "discovery" | "health"): void {
    if (!this.panel?.visible || this.changes.has(section)) {return;}
    this.changes.add(section);
    setImmediate(() => {
      if (!this.changes.delete(section)) {return;}
      if (section === "discovery") {this.readDiscovery("presentation");}
      else {this.readHealth();}
    });
  }

  private refresh(): void {
    this.changes.clear();
    this.readFailure();
    this.readDiscovery("ensure");
    this.readHealth();
    this.readHistory(false);
  }

  private readFailure(): void {
    if (!this.panel?.visible) {return;}
    const failure = failureLink(this.defects);
    if (failure === this.data.failure) {return;}
    this.data.failure = failure;
    this.render();
  }

  private readDiscovery(source: "ensure" | "presentation"): void {
    const panel = this.panel;
    if (!panel?.visible) {return;}
    const revision = ++this.discoveryRevision;
    loadCard(this.provider.overviewSnapshot(source), (result) => {
      if (panel !== this.panel || revision !== this.discoveryRevision) {return;}
      this.data.discovery = result;
      this.render();
    });
  }

  private readHealth(): void {
    const panel = this.panel;
    if (!panel?.visible) {return;}
    const revision = ++this.healthRevision;
    this.data.stepsPanelActive = this.registry.stepsPanelActive;
    this.data.health = null;
    this.render();
    loadCard(this.registry.cachedStepUsageSummary(), (result) => {
      if (panel !== this.panel || revision !== this.healthRevision) {return;}
      this.data.health = result;
      this.render();
    });
  }

  private readHistory(changed: boolean): void {
    const panel = this.panel;
    if (!panel) {return;}
    if (changed) {this.data.insights = null;}
    if (!panel.visible) {return;}
    if (changed) {this.render();}
    if (this.readingHistory) {
      this.historyChanged = true;
      return;
    }
    this.readingHistory = true;
    loadCard(this.insights.overview(), (result) => {
      this.readingHistory = false;
      const retry = this.historyChanged || panel !== this.panel;
      this.historyChanged = false;
      if (retry) {this.readHistory(false); return;}
      this.data.insights = result;
      this.render();
    });
  }

  /** Combine completions from one event loop turn without waiting for slower cards. */
  private render(): void {
    if (this.scheduled) {return;}
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.panel?.visible) {return;}
      const html = renderDocument(this.data);
      if (this.panel.webview.html !== html) {this.panel.webview.html = html;}
    });
  }
}

function renderDocument({ discovery, health, insights, failure, stepsPanelActive }: OverviewData): string {
  const healthBody = health === null ? loading : health
    ? `<p><strong>${plural(health.definitions, "step definition")}</strong> indexed. <strong>${plural(health.unmatched, "unmatched step")}</strong> in the current Steps index.</p>`
    : stepsPanelActive
      ? "<p class=\"workspace-status\">Step health is unavailable. Run Refresh Steps Panel to index steps.</p>"
      : "<p class=\"workspace-status\">Step Definitions is disabled.</p>";
  const count = (value: number | undefined, label: string): string => {
    return value === undefined
      ? `<article class="overview-metric"><strong>${discovery === null ? "Loading…" : "Unavailable"}</strong>${label}</article>`
      : `<a class="overview-metric overview-metric-link" href="${escapeHtml(commandUri("playwrightBddRunner.openTesting"))}"><strong>${value.toLocaleString()}</strong>${label}</a>`;
  };
  const notice = discovery === undefined ? "Discovery could not be completed. Refresh Overview to retry." : discovery?.warning;
  const discoveryNotice = notice ? `<p class="workspace-status">${escapeHtml(notice)}</p>` : "";
  const freshCheckout = !notice && discovery?.features === 0 && insights?.recent.length === 0 && !insights.notice
    ? `<section class="workspace-panel">
        <h2>Start collecting local evidence</h2>
        <p>No scenarios discovered. Check the feature paths and Gherkin syntax, then refresh Testing.</p>
      </section>`
    : "";
  return `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy("overview"))}">
<title>Workspace Overview</title><style>${workspaceWebviewStyles}
.overview-main{padding-block:18px;overflow-wrap:anywhere}
.overview-main h1{margin:0;font-size:23px}
.overview-main h1 + p{margin:4px 0 16px}
.overview-main a:focus-visible,.workspace-header a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.overview-main article,.overview-list strong{min-width:0}
.overview-main .workspace-panel h2{margin-bottom:10px}
.overview-main .workspace-action:hover,.workspace-header a:hover{text-decoration:underline}
.overview-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.overview-metric{margin:0;padding:16px;background:var(--panel);border:1px solid var(--line);border-radius:7px}
.overview-metric strong{display:block;font-size:28px}
.overview-metric-link{color:inherit;text-decoration:none}.overview-metric-link:hover{background:var(--vscode-list-hoverBackground)}
.overview-grid--two{grid-template-columns:repeat(2,minmax(0,1fr))}
.overview-list{padding:0;margin:12px 0 0;list-style:none}
.overview-list li{display:flex;gap:10px;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line)}
.overview-list span{color:var(--muted);text-align:right;overflow-wrap:anywhere}.overview-link{font-weight:650;color:var(--vscode-textLink-foreground);overflow-wrap:anywhere}
.overview-rate{font-size:30px;font-weight:700;color:var(--ink);margin:0;letter-spacing:-.7px}.overview-rate-detail{color:var(--muted);margin:3px 0 12px}
.overview-rate-detail .failed{color:var(--failure-text);font-weight:650}.overview-rate-detail .passed{color:var(--positive-text);font-weight:650}
.workspace-action{text-decoration:none;display:inline-block}.workspace-panel h2{margin:0;font-size:16px}
@media(max-width:620px){.overview-grid,.overview-grid--two{grid-template-columns:1fr}.overview-list li{display:block}.overview-list span{display:block;text-align:left}}
</style></head><body>
${renderWorkspaceHeader("Specwright", "Workspace / Overview", `${action("Refresh", COMMAND)}${action("Open Testing", "playwrightBddRunner.openTesting", undefined, true)}`)}
<main class="workspace-wrap overview-main">
  <h1>Workspace overview</h1>
  <p class="workspace-status">Local discovery, saved runs and imported reports.</p>
  ${discoveryNotice}
  <section class="overview-grid" aria-label="Local discovery">
    ${count(discovery?.features, "Features with scenarios")}
    ${count(discovery?.scenarios, "Scenarios")}
    ${count(discovery?.examples, "Examples")}
  </section>
  <section class="overview-grid overview-grid--two">
    <article class="workspace-panel">
      <h2>Framework health</h2>
      ${healthBody}
      ${stepsPanelActive ? action("Browse Steps", "playwrightBddRunner.openSteps") : ""}
      ${action("Diagnose workspace", "playwrightBddRunner.diagnoseWorkspace")}
    </article>
    <article class="workspace-panel">
      <h2>Latest Test Insights</h2>
      ${recentRuns(insights)}
      ${action("Open Test Insights", "playwrightBddRunner.openTestInsights")}
    </article>
  </section>
  <section class="workspace-panel">
    <h2>Stories and coverage</h2>
    <p>Find a requirement, inspect its examples or review gaps in acceptance criteria.</p>
    ${action("Story Explorer", "playwrightBddRunner.openStoryExplorer")}
    ${action("Coverage", "playwrightBddRunner.openCoverage")}
  </section>
  <section class="workspace-panel">
    <h2>Recent local failure evidence</h2>
    ${failure}
    ${action("Open Defects", "playwrightBddRunner.showDefects")}
  </section>
  ${freshCheckout}
</main></body></html>`;
}
