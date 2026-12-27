import * as vscode from "vscode";
import type { PrivilegedOperation } from "../core/workspace-trust";
import { jiraConnectionSite, onDidSaveJiraConnection } from "../defects/jira-connection-setup";
import {
  maxIssues, maxProjectCriteria, maxTerms, maxVocabulary, ProjectFailure, type ProjectFailureKind,
} from "../impact-analysis/project-input";
import { hasJiraSecret, ProjectSession, projectFields, type BuildIndex, type Selection } from "../impact-analysis/project-session";
import type { PlaywrightBddExtensionContext } from "../types";
import { createNonce } from "../utils/webview";
import { isProjectSearchAction, type ProjectSearchView } from "../webview/project-search-protocol";
import type { JiraConnection } from "../xray/jira-request";
import type { XrayCredentialStore } from "../xray/xray-credential-store";
import { renderProjectDocument } from "./project-document";

interface Dependencies {
  context: vscode.ExtensionContext;
  shared: PlaywrightBddExtensionContext;
  credentials: XrayCredentialStore;
  buildIndex?: BuildIndex;
}

interface Page {
  instance: string;
  revision: number;
  site: string | undefined;
  account: string;
  notice: string;
  access?: PrivilegedOperation;
  connection?: JiraConnection;
  session?: ProjectSession;
  download?: { cancel: AbortController; target: ProjectSession };
  searching?: boolean;
  results?: ProjectSearchView["results"];
}

function maskedAccount(email: string): string {
  const [user, domain] = email.split("@");
  const initial = (part?: string) => part?.match(/^[a-z0-9]/i)?.[0] ?? "";
  return `${initial(user)}•••@${initial(domain)}•••`;
}

function indexLostNotice(session: ProjectSession): string {
  const { project, from, until, timeZone } = session.scope;
  return `The search index for ${project} (${from} to ${until}, exclusive, ${timeZone}) is unavailable. Refresh the downloaded scope to rebuild it.`;
}

const count = (value: number): string => value.toLocaleString("en-US");
const withoutCredentials = (input: string): string => `Enter ${input} without Jira credentials.`;
const failureReasons: Record<ProjectFailureKind, (issue: string | undefined, message: string) => string> = {
  unreachable: () => "Could not reach Jira. Check your network connection.",
  unavailable: (_, message) => message,
  refused: () => "Jira rejected the request. Check the project key and your access to it.",
  response: () => "Jira returned an incomplete or invalid page.",
  "page-limit": () => "Jira returned a page over the 256 KiB limit.",
  "download-limit": () => "The scope exceeds the download limit of 16 MiB or 1,000 pages. Choose a shorter date range.",
  "record-limit": () => `The scope exceeds ${count(maxIssues)} issues or ${count(maxProjectCriteria)} criteria. Choose a shorter date range.`,
  "term-limit": () =>
    `The scope exceeds the search index limit of ${count(maxTerms)} terms or ${count(maxVocabulary)} distinct terms. Choose a shorter date range.`,
  issue: (issue = "an issue") => `Jira returned ${issue} with missing, oversized or duplicate data.`,
  revision: (issue = "An issue") => `${issue} was updated outside the selected dates. Check that the time zone matches your Jira profile.`,
  "private-data": (issue = "An issue") => `${issue} contains the saved Jira token or its encoded form. Remove it from the issue in Jira.`,
  "private-project": () => withoutCredentials("a project key"),
  index: () => "The search index could not be built.",
};

function downloadFailure(error: unknown): string {
  return error instanceof ProjectFailure
    ? `Jira download failed. ${failureReasons[error.kind](error.issue, error.message)}` : "Jira download failed.";
}

function incompleteNotice({ snapshot }: ProjectSession): string {
  const issues = snapshot?.incomplete;
  return issues ? `${count(issues)} ${issues === 1 ? "issue has" : "issues have"} description content that could not be read in full. ` +
    "Search may miss it. Check the issue in Jira." : "";
}

export class ProjectPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private page: Page | undefined;

  constructor(private readonly deps: Dependencies) {}

  public open(): void {
    if (this.panel) {
      this.panel.reveal();
      if (this.page) {this.render(this.page);}
      return;
    }
    const { context, credentials } = this.deps;
    const panel = vscode.window.createWebviewPanel("playwrightBddRunner.projectSearch", "Jira Project Search",
      vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "dist")] });
    this.panel = panel;
    const reset = (): void => this.reset(panel);
    const subscriptions = [
      panel.webview.onDidReceiveMessage((value: unknown) => this.receive(panel, value)),
      credentials.onDidChange(reset), onDidSaveJiraConnection(reset), vscode.workspace.onDidGrantWorkspaceTrust(reset),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("playwrightBddRunner.xray.siteUrl")) {reset();}
      }),
    ];
    panel.onDidDispose(() => {
      subscriptions.forEach(subscription => subscription.dispose());
      this.panel = undefined;
      this.closePage();
    });
    reset();
  }

  public dispose(): void {this.panel?.dispose();}

  private closePage(): void {
    const page = this.page;
    this.page = undefined;
    if (!page) {return;}
    page.download?.cancel.abort();
    if (page.download?.target !== page.session) {page.download?.target.dispose();}
    page.session?.dispose();
    page.access?.dispose();
    delete page.connection;
    delete page.results;
  }

  private reset(panel: vscode.WebviewPanel, notice = ""): void {
    if (this.panel !== panel) {return;}
    this.closePage();
    const { context, shared } = this.deps;
    const site = jiraConnectionSite(context.workspaceState, shared.config.xraySiteUrl);
    const trusted = shared.workspaceTrust.available;
    const page: Page = {
      instance: createNonce(), revision: 0, site,
      account: trusted && site ? "Checking saved Jira credentials…" : "Unavailable",
      notice: !trusted ? "Trust this workspace to download Jira records." : notice || (!site ? "Set up Jira Cloud in Connections." : ""),
    };
    this.page = page;
    panel.webview.html = renderProjectDocument(panel.webview, context.extensionUri, page.instance);
    if (site && trusted) {this.readConnection(panel, page, site).catch(() => undefined);}
  }

  private async readConnection(panel: vscode.WebviewPanel, page: Page, site: string): Promise<void> {
    const { shared, credentials } = this.deps;
    try {
      const access = shared.workspaceTrust.begin();
      page.access = access;
      access.signal.addEventListener("abort", () => {
        if (this.page === page) {this.reset(panel);}
      }, { once: true });
      const saved = await credentials.getJiraCredentials(site);
      if (this.page !== page) {return;}
      if (saved) {
        page.account = maskedAccount(saved.email);
        page.connection = { site, credentials: saved, logger: shared.logger, signal: access.signal };
      } else {
        page.account = "No saved Jira account";
        page.notice = "Set up Jira Cloud in Connections.";
      }
    } catch {
      if (this.page !== page) {return;}
      page.account = "Unavailable";
      page.notice = "Could not read the saved Jira connection. Check Connections and try again.";
    }
    this.render(page);
  }

  private render(page: Page): void {
    const panel = this.panel;
    if (!panel || this.page !== page) {return;}
    if (page.access && !this.deps.shared.workspaceTrust.available) {this.reset(panel); return;}
    const captured = page.session?.snapshot;
    const snapshot = captured && { ...captured, refreshing: page.download?.target === page.session };
    if (!snapshot) {delete page.results;}
    const view: ProjectSearchView = {
      type: "state", instance: page.instance, revision: page.revision, site: page.site, account: page.account,
      fields: projectFields, canDownload: !!page.connection, canRefresh: !!page.session,
      busy: page.download ? "download" : page.searching ? "search" : undefined,
      notice: page.notice, snapshot, results: page.results,
    };
    Promise.resolve(panel.webview.postMessage(view)).catch(() => undefined);
  }

  private async receive(panel: vscode.WebviewPanel, value: unknown): Promise<void> {
    const page = this.page;
    if (this.panel !== panel || !page || !isProjectSearchAction(value, page.instance, page.revision)) {return;}
    if (value.type === "ready") {page.revision++; this.render(page); return;}
    if (!this.deps.shared.workspaceTrust.available) {this.render(page); return;}
    if (value.type === "cancel") {page.download?.cancel.abort(); return;}
    if (page.download || page.searching) {return;}
    const session = page.session;
    switch (value.type) {
      case "download": {
        await this.download(panel, page, {
          project: value.project.trim().toUpperCase(), from: value.from, until: value.until, timeZone: value.timeZone.trim(),
        });
        return;
      }
      case "refresh": if (session) {await this.refresh(panel, page, session);} return;
      case "search": {
        if (session?.snapshot) {await this.search(page, session, value.query.trim(), 1);}
        else if (session) {this.indexLost(page, session);}
        return;
      }
      case "page": {
        const results = page.results;
        if (session && results && value.page <= Math.ceil(results.total / results.pageSize)) {
          await this.search(page, session, results.query, value.page);
        }
      }
    }
  }

  private indexLost(page: Page, session: ProjectSession): void {
    if (this.page !== page || page.session !== session) {return;}
    page.notice = indexLostNotice(session);
    this.render(page);
  }

  private async download(panel: vscode.WebviewPanel, page: Page, selection: Selection): Promise<void> {
    if (!page.connection) {return;}
    const scope = page.session?.scope;
    if (page.session && scope?.project === selection.project && scope.from === selection.from &&
      scope.until === selection.until && scope.timeZone === selection.timeZone) {
      await this.refresh(panel, page, page.session);
      return;
    }
    let session: ProjectSession;
    try {session = new ProjectSession(page.connection, selection, this.deps.buildIndex, () => this.indexLost(page, session));}
    catch (error) {
      page.notice = error instanceof ProjectFailure ? failureReasons[error.kind](error.issue, error.message)
        : "Enter a Jira project key, a valid date range and the time zone from your Jira profile.";
      this.render(page);
      return;
    }
    await this.refresh(panel, page, session);
  }

  private async refresh(panel: vscode.WebviewPanel, page: Page, session: ProjectSession): Promise<void> {
    const cancel = new AbortController();
    const previous = page.session;
    page.download = { cancel, target: session };
    page.revision++;
    page.notice = previous?.snapshot
      ? `${previous === session ? "Refreshing Jira records." : "Downloading a new Jira scope."} Showing the last complete snapshot.`
      : "Downloading Jira records…";
    this.render(page);
    try {
      await session.refresh(cancel.signal);
      if (this.page !== page) {return;}
      if (!session.snapshot) {throw new ProjectFailure("index", "Jira search index is unavailable.");}
      if (previous !== session) {
        cancel.signal.throwIfAborted();
        previous?.dispose();
        page.session = session;
      }
      page.results = undefined;
      page.notice = incompleteNotice(session);
    } catch (error) {
      if (this.page !== page) {return;}
      if (session.closed) {
        this.reset(panel, "Jira refused access. Check the saved Jira connection before downloading again.");
        return;
      }
      previous?.markStale();
      const failure = cancel.signal.aborted ? "Jira download cancelled." : downloadFailure(error);
      const state = previous?.snapshot ? "Showing the last complete snapshot."
        : previous ? indexLostNotice(previous) : "No complete snapshot is available.";
      page.notice = `${failure} ${state}`;
    } finally {
      if (page.session !== session) {session.dispose();}
      delete page.download;
      this.render(page);
    }
  }

  private async search(page: Page, session: ProjectSession, query: string, requestedPage: number): Promise<void> {
    if (!query || !page.connection) {return;}
    if (hasJiraSecret(page.connection, query)) {
      delete page.results;
      page.notice = withoutCredentials("search terms");
      this.render(page);
      return;
    }
    page.searching = true;
    page.revision++;
    page.notice = "Searching downloaded records…";
    this.render(page);
    try {
      const { total, pageSize, page: resultPage, results } = await session.search(query, requestedPage);
      if (this.page !== page) {return;}
      page.results = { query, total, pageSize, page: resultPage, rows: results.map(({ issue, criterion, context, exact }) => {
        const match = exact.criterionId ? "Exact criterion match" : exact.issueKey || exact.issueId ? "Exact issue match" : "Text match";
        return {
          key: issue.key, summary: issue.summary, updated: issue.updated,
          match: issue.descriptionIncomplete ? `${match} · Description incomplete` : match,
          text: criterion?.text ?? context?.text ?? "", ...(criterion ? { criterion: criterion.id } : {}),
        };
      }) };
      page.notice = incompleteNotice(session);
    } catch {
      delete page.results;
      page.notice = session.snapshot ? "Could not search the downloaded records. Narrow your search or refresh the download."
        : indexLostNotice(session);
    } finally {
      page.searching = false;
      this.render(page);
    }
  }
}
