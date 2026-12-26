import * as vscode from "vscode";
import type { ExtensionConfig } from "../core/extension-config";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { createNonce, contentSecurityPolicy } from "../utils/webview";
import type { Logger } from "../utils/logger";
import type { TraceabilityAdapter } from "../traceability/contracts";
import { normalizeSiteUrl } from "../xray/xray-adapter";
import type { XrayProbe } from "../xray/xray-connection-test";
import { parseXrayRegion } from "../xray/xray-region";
import { XrayCredentialStore } from "../xray/xray-credential-store";
import { XrayMetadataCache, xrayMetadataCacheIdentity } from "../xray/xray-metadata-cache";
import { fetchJiraIdentity } from "../xray/jira-project-search";
import { jiraConnectionSite, noRedirect, onDidSaveJiraConnection, setupJiraConnection } from "../defects/jira-connection-setup";
import { workspaceWebviewStyles, renderWorkspaceHeader } from "../ui/workspace-webview";

const VIEW_TYPE = "playwrightBddRunner.connections";
const COMMAND = {
  xrayConnect: "playwrightBddRunner.traceability.connect",
  defaultProject: "playwrightBddRunner.traceability.switchDefaultProject",
  syncProjects: "playwrightBddRunner.traceability.selectSyncProjects",
  settings: "workbench.action.openSettings",
} as const;

type Target = "jira" | "xray";
type Action = "connect" | "test" | "disconnect" | "defaultProject" | "syncProjects" | "settings";
type Status = "Unavailable" | "Not configured" | "Credentials saved" | "Test failed" | "Verified";
type Result = { readonly ok: boolean; readonly notice: string };

export interface ConnectionTreeStatus { readonly jira: Status; readonly xray: Status; }

interface ConnectionState extends ConnectionTreeStatus {
  readonly jiraHost: string | undefined;
  readonly xrayHost: string | undefined;
  readonly syncedAt: number | undefined;
  readonly defaultProject: string;
  readonly syncScope: string;
  readonly warnings: readonly string[];
}

interface ActiveAction { readonly panel: vscode.WebviewPanel; readonly controller: AbortController; }

function validMessage(value: unknown): value is { target: Target; action: Action } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {return false;}
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2) {return false;}
  const target = record["target"];
  const action = record["action"];
  return (target === "jira" && ["connect", "test", "disconnect"].includes(action as string)) ||
    (target === "xray" && ["connect", "test", "disconnect", "defaultProject", "syncProjects", "settings"].includes(action as string));
}

function syncScope(keys: string[] | undefined): string {
  return keys === undefined ? "Automatic from workspace tags and default project" :
    (keys.length === 0 ? "Explicitly no projects" : keys.join(", "));
}

function safeFailure(target: Target): Result {
  return { ok: false, notice: `${target === "jira" ? "Jira Cloud" : "Xray"} could not be verified. Check the host and credentials.` };
}

function connectionStatus(
  result: PromiseSettledResult<boolean>,
  check: "Verified" | "Test failed" | undefined,
): Status {
  if (result.status === "rejected") {return "Unavailable";}
  return result.value ? (check ?? "Credentials saved") : "Not configured";
}

const CONNECTION_STYLES = `
.workspace-header { margin-bottom: 14px; }
.workspace-header .workspace-wrap { padding-inline: 16px; }
.connections { max-width: 860px; margin: auto; padding: 0 16px 28px; }
.connections h1 { margin: 0 0 5px; }
.intro, .connection-card p, .connection-note { color: var(--muted); }
.connection-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.connection-card { margin-top: 0; }
.connection-card h2 { margin: 0; }
.connection-status { margin: 8px 0 !important; font-weight: 650; overflow-wrap: anywhere; }
.connection-card .connection-status--verified { color: var(--positive-text); }
.connection-card .connection-status--failed { color: var(--failure-text); }
.workspace-actions { align-items: center; }
.workspace-actions button { min-width: 0; }
.notice { min-height: 1.4em; margin: 10px 0; color: var(--ink); }
.prefs { display: grid; gap: 5px; }
.pref-value { overflow-wrap: anywhere; }
@media (max-width: 620px) {
  .connection-grid { grid-template-columns: 1fr; }
  .connections { padding-inline: 10px; }
  .workspace-actions button { flex: 1 1 auto; }
}`;

const CONNECTION_CLIENT = `
const vscode = acquireVsCodeApi();
const buttons = document.querySelectorAll('button[data-action]');
let state;
let busy = false;
function text(id, value) { document.getElementById(id).textContent = value; }
function status(target) { return state[target] + (state[target + 'Host'] ? ' · ' + state[target + 'Host'] : ''); }
function disable(selector, disabled) { document.querySelectorAll(selector).forEach((button) => { button.disabled = disabled; }); }
function controls() {
  if (!state) { return; }
  for (const target of ['jira', 'xray']) {
    const unavailable = state[target] === 'Unavailable';
    const configured = state[target] !== 'Not configured' && !unavailable;
    disable('[data-target="' + target + '"][data-action="connect"]', busy || unavailable);
    disable('[data-target="' + target + '"][data-action="test"]', busy || !configured);
    disable('[data-target="' + target + '"][data-action="disconnect"]', busy || !configured);
  }
  disable('[data-action="defaultProject"], [data-action="syncProjects"], [data-action="settings"]', busy || state.xray === 'Unavailable');
}
function show(next, notice) {
  state = next;
  text('notice', notice || state.warnings.join(' '));
  for (const target of ['jira', 'xray']) {
    const element = document.getElementById(target + '-status');
    element.textContent = status(target);
    element.className = 'connection-status' + (state[target] === 'Verified' ? ' connection-status--verified' : '') +
      (state[target] === 'Test failed' ? ' connection-status--failed' : '');
  }
  text('xray-sync', state.syncedAt === undefined ? 'No metadata sync recorded.' :
    'Last metadata sync: ' + new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(state.syncedAt) + '.');
  text('default-project', state.defaultProject);
  text('sync-scope', state.syncScope);
  controls();
}
document.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled) { return; }
  busy = true;
  controls();
  vscode.postMessage({ target: button.dataset.target, action: button.dataset.action });
});
addEventListener('message', (event) => {
  const message = event.data;
  if (message.type === 'busy') { busy = message.busy; controls(); return; }
  if (message.type === 'notice') { text('notice', message.notice); return; }
  if (message.type === 'state') { show(message.state, message.notice); }
});`;

export class ConnectionsPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.changed.event;
  private readonly checks = new Map<Target, "Verified" | "Test failed">();
  private lastState: ConnectionState | undefined;
  private disposed = false;
  private stateRevision = 0;
  private renderRevision = 0;
  private active: ActiveAction | undefined;
  private hiddenDirty = false;
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly config: ExtensionConfig,
    private readonly credentials: XrayCredentialStore,
    private readonly trust: WorkspaceTrust,
    private readonly logger: Logger,
    private readonly probe: XrayProbe,
    private readonly knownTestKeys: () => string[],
    private readonly activeAdapter: () => TraceabilityAdapter | undefined,
    snapshotChanges: vscode.Event<void> = () => ({ dispose: () => {} }),
  ) {
    this.subscriptions = [
      credentials.onDidChange(() => this.refresh()),
      onDidSaveJiraConnection(() => this.refresh()),
      snapshotChanges(() => this.refreshVisibleMetadata()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("playwrightBddRunner.xray.siteUrl") ||
          event.affectsConfiguration("playwrightBddRunner.xray.apiRegion") ||
          event.affectsConfiguration("playwrightBddRunner.xray.defaultProjectKey") ||
          event.affectsConfiguration("playwrightBddRunner.xray.syncProjectKeys")) {this.refresh();}
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.refresh()),
    ];
  }

  public dispose(): void {
    this.disposed = true;
    this.active?.controller.abort();
    this.panel?.dispose();
    this.changed.dispose();
    this.subscriptions.forEach((subscription) => subscription.dispose());
  }

  public open(): void {
    if (this.panel) {this.panel.reveal(vscode.ViewColumn.Active); this.updateState(); return;}
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, "Connections", vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.webview.html = this.document();
    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.active?.controller.abort();
        this.active = undefined;
        this.panel = undefined;
      }
    });
    panel.onDidChangeViewState(() => {
      if (this.panel === panel && panel.visible && this.hiddenDirty) {this.updateState();}
    });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      if (this.panel === panel && validMessage(raw)) {this.start(panel, raw);}
    });
    this.updateState();
  }

  public async treeStatus(): Promise<ConnectionTreeStatus> {
    const state = await this.readState(false);
    return { jira: state.jira, xray: state.xray };
  }

  private refresh(): void {
    this.stateRevision += 1;
    this.checks.clear();
    this.changed.fire();
    if (this.panel?.visible) {this.updateState();} else {this.hiddenDirty = true;}
  }

  private async readState(includeMetadata = true): Promise<ConnectionState> {
    const warnings: string[] = [];
    if (!this.trust.available) {
      return { jira: "Unavailable", xray: "Unavailable", jiraHost: undefined, xrayHost: undefined, syncedAt: undefined,
        defaultProject: "Unavailable", syncScope: "Unavailable", warnings };
    }
    const jiraHost = jiraConnectionSite(this.context.workspaceState, this.config.xraySiteUrl);
    const xrayHost = normalizeSiteUrl(this.config.xraySiteUrl) || undefined;
    const [jiraResult, xrayResult] = await Promise.allSettled([
      jiraHost ? this.credentials.hasJiraCredentials(jiraHost) : Promise.resolve(false),
      xrayHost ? this.credentials.hasCredentials(xrayHost) : Promise.resolve(false),
    ]);
    const xraySaved = xrayResult.status === "fulfilled" ? xrayResult.value : false;
    if (jiraResult.status === "rejected") {warnings.push("Could not read saved Jira credentials.");}
    if (xrayResult.status === "rejected") {warnings.push("Could not read saved Xray credentials.");}
    const adapter = this.activeAdapter();
    let syncedAt: number | undefined;
    if (includeMetadata && xraySaved && adapter?.id === "xray" && adapter.connection?.label === xrayHost) {
      try {syncedAt = adapter.metadata?.snapshot().syncedAt;} catch {warnings.push("Could not read Xray sync metadata.");}
    } else if (includeMetadata && xraySaved && xrayHost) {
      try {
        const cache = new XrayMetadataCache(this.context.globalState, xrayMetadataCacheIdentity(
          parseXrayRegion(this.config.xrayApiRegion),
          xrayHost,
          async () => (await this.credentials.getCredentials(xrayHost))?.clientId,
        ));
        syncedAt = (await cache.load())?.syncedAt;
      } catch {warnings.push("Could not read saved Xray sync metadata.");}
    }
    return {
      jira: connectionStatus(jiraResult, this.checks.get("jira")),
      xray: connectionStatus(xrayResult, this.checks.get("xray")),
      jiraHost, xrayHost, syncedAt,
      defaultProject: this.config.xrayDefaultProjectKey || "Not set",
      syncScope: syncScope(this.config.xraySyncProjectKeys), warnings,
    };
  }

  private updateState(notice = ""): void {
    const panel = this.panel;
    if (!panel || !panel.visible || this.disposed) {this.hiddenDirty = true; return;}
    const revision = ++this.renderRevision;
    this.readState().then((state) => {
      if (this.panel !== panel || !panel.visible || revision !== this.renderRevision) {return;}
      this.hiddenDirty = false;
      this.lastState = state;
      return panel.webview.postMessage({ type: "state", state, notice });
    }).catch(() => {
      if (this.panel === panel && panel.visible && revision === this.renderRevision) {
        return panel.webview.postMessage({ type: "notice", notice: "Could not refresh connection status." });
      }
      return undefined;
    }).catch(() => undefined);
  }

  private refreshVisibleMetadata(): void {
    const panel = this.panel;
    const state = this.lastState;
    const adapter = this.activeAdapter();
    const host = normalizeSiteUrl(this.config.xraySiteUrl);
    if (!panel?.visible || !state || adapter?.id !== "xray" || adapter.connection?.label !== host) {return;}
    try {
      const next = { ...state, syncedAt: adapter.metadata?.snapshot().syncedAt };
      this.lastState = next;
      this.post(panel, { type: "state", state: next, notice: "" });
    } catch {
      this.post(panel, { type: "notice", notice: "Could not read Xray sync metadata." });
    }
  }

  private start(panel: vscode.WebviewPanel, message: { target: Target; action: Action }): void {
    if (this.active) {this.notice("Another connection action is still running."); return;}
    const controller = new AbortController();
    this.active = { panel, controller };
    this.post(panel, { type: "busy", busy: true });
    this.receive(panel, message, controller.signal).catch(() => this.notice("Could not finish the connection action.")).finally(() => {
      if (this.active?.controller === controller) {
        this.active = undefined;
        this.post(panel, { type: "busy", busy: false });
      }
    });
  }

  private async receive(panel: vscode.WebviewPanel, message: { target: Target; action: Action }, signal: AbortSignal): Promise<void> {
    if (!this.trust.available) {this.notice("Connections are unavailable until this workspace is trusted."); return;}
    if (message.action === "settings") {await vscode.commands.executeCommand(COMMAND.settings, "playwrightBddRunner.xray"); this.updateState(); return;}
    if (message.action === "defaultProject") {await vscode.commands.executeCommand(COMMAND.defaultProject); this.updateState(); return;}
    if (message.action === "syncProjects") {await vscode.commands.executeCommand(COMMAND.syncProjects); this.updateState(); return;}
    if (message.action === "connect") {await this.connect(panel, message.target, signal); return;}
    if (message.action === "disconnect") {await this.disconnect(panel, message.target, signal); return;}
    await this.test(panel, message.target, signal);
  }

  private async connect(panel: vscode.WebviewPanel, target: Target, signal: AbortSignal): Promise<void> {
    if (target === "xray") {
      this.notice("Xray setup can enable Traceability. It does not start a sync.");
      if (this.current(panel, signal)) {await vscode.commands.executeCommand(COMMAND.xrayConnect);}
      return;
    }
    const site = await this.trust.run((trusted) => setupJiraConnection(
      this.context.workspaceState, this.config.xraySiteUrl, this.credentials, this.logger, trusted
    ), signal);
    if (!site || !this.current(panel, signal)) {return;}
    const state = await this.readState();
    if (state.jiraHost !== site || state.jira === "Not configured") {this.notice("Jira credentials changed. Review the connection and try again."); return;}
    this.checks.set("jira", "Verified");
    this.changed.fire();
    this.updateState("Jira Cloud credentials were saved and verified.");
  }

  private async disconnect(panel: vscode.WebviewPanel, target: Target, signal: AbortSignal): Promise<void> {
    const state = await this.readState();
    const revision = this.stateRevision;
    const host = target === "jira" ? state.jiraHost : state.xrayHost;
    const status = target === "jira" ? state.jira : state.xray;
    if (!host || status === "Not configured" || status === "Unavailable") {this.notice("No stored credentials exist for this connection."); return;}
    const wording = target === "jira"
      ? `Disconnect Jira Cloud from ${host}? This clears only Jira credentials for this host.`
      : `Disconnect Xray from ${host}? This clears both the Jira and Xray credential pairs saved for this host.`;
    const confirm = await vscode.window.showWarningMessage(wording, { modal: true }, "Disconnect");
    if (confirm !== "Disconnect" || !this.current(panel, signal)) {return;}
    const current = await this.readState();
    const currentHost = target === "jira" ? current.jiraHost : current.xrayHost;
    const currentStatus = target === "jira" ? current.jira : current.xray;
    if (revision !== this.stateRevision || currentHost !== host || currentStatus === "Not configured" || currentStatus === "Unavailable") {this.notice("The connection changed. Review it before disconnecting."); return;}
    await this.trust.run(() => {
      return target === "jira" ? this.credentials.clearJiraCredentials(host) : this.credentials.clearCredentials(host);
    }, signal);
    if (!this.current(panel, signal)) {return;}
    this.checks.delete(target);
    this.changed.fire();
    this.updateState(`Disconnected from ${host}.`);
  }

  private async test(panel: vscode.WebviewPanel, target: Target, signal: AbortSignal): Promise<void> {
    const state = await this.readState();
    const revision = this.stateRevision;
    const host = target === "jira" ? state.jiraHost : state.xrayHost;
    const status = target === "jira" ? state.jira : state.xray;
    if (!host || status === "Not configured" || status === "Unavailable") {this.notice(`Connect ${target === "jira" ? "Jira Cloud" : "Xray"} before testing it.`); return;}
    this.checks.delete(target);
    this.changed.fire();
    this.updateState();
    const result = await this.trust.run((trusted) => this.probeTarget(target, host, trusted), signal).catch(() => safeFailure(target));
    const fresh = await this.readState();
    const currentHost = target === "jira" ? fresh.jiraHost : fresh.xrayHost;
    if (!this.current(panel, signal) || revision !== this.stateRevision || currentHost !== host) {
      this.notice("The host or saved credentials changed while testing. Review the current connection and test it again.");
      return;
    }
    this.checks.set(target, result.ok ? "Verified" : "Test failed");
    this.changed.fire();
    this.updateState(result.notice);
  }

  private async probeTarget(target: Target, host: string, signal: AbortSignal): Promise<Result> {
    if (target === "jira") {
      const jira = await this.credentials.getJiraCredentials(host);
      if (!jira) {return safeFailure(target);}
      await fetchJiraIdentity({ site: host, credentials: jira, logger: this.logger, signal, fetchImpl: noRedirect });
      return { ok: true, notice: "Jira Cloud connection verified." };
    }
    const outcome = await this.probe({ site: host, region: parseXrayRegion(this.config.xrayApiRegion), credentialStore: this.credentials,
      logger: this.logger, knownTestKeys: this.knownTestKeys }, {}, signal);
    return outcome.ok ? { ok: true, notice: "Xray connection verified." } : safeFailure(target);
  }

  private current(panel: vscode.WebviewPanel, signal: AbortSignal): boolean {
    return this.panel === panel && !this.disposed && !signal.aborted;
  }

  private notice(text: string): void {this.updateState(text);}

  private post(panel: vscode.WebviewPanel, message: unknown): void {
    if (this.panel === panel && !this.disposed) {Promise.resolve(panel.webview.postMessage(message)).catch(() => undefined);}
  }

  private document(): string {
    const nonce = createNonce();
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(nonce)}"><style>${workspaceWebviewStyles}${CONNECTION_STYLES}</style></head><body>
${renderWorkspaceHeader("Specwright", "Settings / Connections", "")}
<main class="connections"><h1>Connections</h1><p class="intro">Test a connection or update the credentials saved in VS Code. Opening this editor does not contact either service.</p><p id="notice" class="notice" role="status"></p><div class="connection-grid">
${this.card("jira", "Jira Cloud", "Defects use Jira Cloud to create and track bugs. Jira does not run metadata sync.")}
${this.card("xray", "Xray", "Xray uses its existing secure setup form. Connecting can enable the Traceability panel. It does not start a sync.")}
</div><section class="workspace-panel"><h2>Traceability preferences</h2><p>These values affect a later explicit Xray Sync.</p><div class="prefs"><span>Default project: <strong id="default-project" class="pref-value">Loading</strong></span><span>Projects to sync: <strong id="sync-scope" class="pref-value">Loading</strong></span><div class="workspace-actions"><button data-target="xray" data-action="defaultProject">Change default project</button><button data-target="xray" data-action="syncProjects">Choose projects to sync</button><button data-target="xray" data-action="settings">Open Xray settings</button></div></div></section></main>
<script nonce="${nonce}">${CONNECTION_CLIENT}</script></body></html>`;
  }

  private card(target: Target, title: string, detail: string): string {
    return `<section class="workspace-panel connection-card" data-connection="${target}"><h2>${title}</h2><p>${detail}</p><p id="${target}-status" class="connection-status">Loading</p><div class="workspace-actions"><button class="workspace-action workspace-action--primary" data-target="${target}" data-action="connect">Connect or update</button><button class="workspace-action" data-target="${target}" data-action="test">Test connection</button><button class="workspace-action workspace-action--quiet" data-target="${target}" data-action="disconnect">Disconnect</button></div>${target === "xray" ? '<p id="xray-sync" class="connection-note">Loading</p>' : ""}</section>`;
  }
}
