import * as vscode from "vscode";
import type { PlaywrightBddTestProvider } from "../test-providers/playwright-bdd-test-provider";
import { visitDiscoveredLeaves } from "../test-providers/discovered-leaves";
import type { TraceabilitySubsystem } from "../traceability/traceability-subsystem";
import type { PlaywrightBddExtensionContext } from "../types";
import type { DefectHistory } from "../defects/defect-history";
import { matchesImpactStory, type ImpactStoryScope } from "../impact-analysis/run-review";
import type { PrivilegedOperation } from "../core/workspace-trust";
import type { XrayCredentialStore } from "../xray/xray-credential-store";
import { projectFromKey } from "../xray/xray-adapter";
import { jiraConnectionSite, onDidSaveJiraConnection } from "../defects/jira-connection-setup";
import { jiraCloudSite } from "../defects/jira-defects";
import { sourceFileVersion } from "../traceability/file-version";
import { canReviewCriterion, isStoryAction, type StoryAction, type StoryCriterionReview, type StoryPatternAction } from "../webview/story-protocol";
import type { ScenarioRef } from "../traceability/scenario-ref";
import { addStoryTags } from "../traceability/tag-edit";
import { StoryLink } from "./story-link";
import { StoryBrowser } from "./story-browser";
import { storyCatalog, type StoryTarget } from "./story-catalog";
import { renderStoryDocument } from "./story-document";
import { fetchStory, JiraStoryError, type JiraStory } from "./jira-story";
import { TITLE_PATTERN_WORK_LIMIT } from "./jira-title-pattern";
import { CriterionReviews, reviewText } from "./criterion-evidence";
import { StoryTitlePatterns } from "./story-title-patterns";

const STORY_SETTINGS = [
  "playwrightBddRunner.stories",
  "playwrightBddRunner.traceability",
  "playwrightBddRunner.testFilePattern",
  "playwrightBddRunner.xray.siteUrl",
  "playwrightBddRunner.xray.apiRegion",
  "playwrightBddRunner.xray.syncProjectKeys",
  "playwrightBddRunner.xray.cacheTtlMinutes",
];

interface Dependencies {
  context: vscode.ExtensionContext;
  shared: PlaywrightBddExtensionContext;
  provider: PlaywrightBddTestProvider;
  controller: vscode.TestController;
  traceability: TraceabilitySubsystem;
  defects: DefectHistory;
  credentials: XrayCredentialStore;
  openSavedImpact?: (scope: ImpactStoryScope) => void;
}

function discoveredTargets({ provider, controller }: Dependencies): StoryTarget[] {
  const targets: StoryTarget[] = [];
  const seen = new Set<string>();
  visitDiscoveredLeaves(controller.items, provider.testIdToScenarioMap, (item, scenario) => {
    if (!item.uri || seen.has(item.id)) {return;}
    seen.add(item.id);
    targets.push({ scenario, item, version: provider.sourceVersionFor(item),
      source: `${vscode.workspace.asRelativePath(item.uri)}:${scenario.lineNumber}` });
  });
  return targets;
}

export class StoryPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private browser = new StoryBrowser();
  private targets: StoryTarget[] = [];
  private catalog: ReturnType<typeof storyCatalog> = { stories: new Map(), failures: new Map(), parentOf: new Map(), evidenceGap: false };
  private readonly jira = new Map<string, JiraStory>();
  private readonly staleJira = new Map<string, string>();
  private jiraAccess: { site: string; access: PrivilegedOperation } | undefined;
  private jiraStatus: { key: string; notice: string } | undefined;
  private readonly reviews = new CriterionReviews();
  private readonly titlePatterns: StoryTitlePatterns;
  private review: StoryCriterionReview | undefined;
  private reviewRequest: AbortController | undefined;
  private request: AbortController | undefined;
  private syncedAt: number | undefined;
  private loading = false;
  private running = false;
  private form: StoryLink | undefined;
  private saving = false;
  private notice = "";
  private discoveryWarning = "";

  constructor(private readonly deps: Dependencies) {
    this.titlePatterns = new StoryTitlePatterns(deps.context.workspaceState);
  }

  public open(view: "stories" | "coverage"): Promise<void> {
    return this.show(view, "preserve");
  }

  private async show(view: "stories" | "coverage", navigation: "preserve" | "reset"): Promise<void> {
    if (this.saving) {this.panel?.reveal(); return;}
    if (this.form) {this.cancelLink();}
    this.closeReview();
    const current = this.browser.view;
    const origin = current?.view === "detail" ? current.origin : current?.view;
    if (navigation === "reset" || !this.panel || view !== origin) {this.browser.navigate({ type: view });}
    if (this.panel) {
      this.panel.reveal();
      this.rebuild(false);
      return;
    }
    const { context, provider, shared, traceability, defects, credentials } = this.deps;
    const panel = vscode.window.createWebviewPanel("playwrightBddRunner.storyExplorer", "Story Explorer",
      vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "dist")] });
    this.panel = panel;
    const reset = (): void => this.resetJira();
    const subscriptions = [
      panel.webview.onDidReceiveMessage((value: unknown) => {
        return this.receive(value).catch(() => {
          if (panel !== this.panel) {return;}
          this.notice = "This action could not finish. Refresh the workspace and try again.";
          this.render();
        });
      }),
      provider.onDidChangeDiscovery(() => {if (!this.loading) {this.load("presentation").catch(() => undefined);}}),
      traceability.onDidChangeSnapshot(() => this.rebuild(true)),
      defects.onDidChangeRunEvidence(() => this.rebuild(false)),
      credentials.onDidChange(reset), onDidSaveJiraConnection(reset), vscode.workspace.onDidGrantWorkspaceTrust(reset),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (STORY_SETTINGS.some(setting => e.affectsConfiguration(setting))) {reset();}
      }),
      shared.runArtifactStore?.onDidChange(() => this.rebuild(false)),
    ];
    panel.onDidDispose(() => {
      subscriptions.forEach(s => s?.dispose());
      this.panel = undefined;
      this.targets = [];
      this.catalog = { stories: new Map(), failures: new Map(), parentOf: new Map(), evidenceGap: false };
      this.browser = new StoryBrowser();
      this.form = undefined;
      this.disposeJira();
      this.loading = false;
      this.notice = "";
    });
    panel.webview.html = renderStoryDocument(panel.webview, context.extensionUri);
    await this.load("ensure");
  }

  public dispose(): void {this.panel?.dispose();}

  private clearJira(): void {
    this.titlePatterns.clear();
    this.jira.clear();
    this.staleJira.clear();
    this.jiraStatus = undefined;
    this.reviews.clear();
  }

  private disposeJira(): void {
    this.request?.abort();
    this.request = undefined;
    this.jiraAccess?.access.dispose();
    this.jiraAccess = undefined;
    this.clearJira();
    this.closeReview();
  }

  private resetJira(): void {
    this.disposeJira();
    this.form = undefined;
    this.notice = "";
    this.rebuild(true);
  }

  private get jiraAccessChanged(): boolean {
    return !!this.jiraAccess && (this.jiraAccess.site !== this.site || !this.deps.shared.workspaceTrust.available);
  }

  private async load(source: "ensure" | "presentation"): Promise<void> {
    const panel = this.panel;
    this.loading = true;
    this.notice = "Reading local mappings…";
    this.render();
    try {
      const discovery = await this.deps.provider.overviewSnapshot(source);
      if (panel !== this.panel) {return;}
      this.targets = discoveredTargets(this.deps);
      this.discoveryWarning = discovery?.warning ?? "";
      this.notice = "";
    } catch {
      if (panel !== this.panel) {return;}
      this.targets = [];
      this.notice = "Could not read local tests. Refresh to retry discovery.";
    }
    this.loading = false;
    this.rebuild(true);
  }

  private get site(): string | undefined {
    return jiraConnectionSite(this.deps.context.workspaceState, this.deps.shared.config.xraySiteUrl);
  }

  private syncedMappings() {
    const { shared, traceability } = this.deps;
    if (!traceability.traceabilityPanelActive || !shared.workspaceTrust.available ||
      (this.site && this.site !== jiraCloudSite(shared.config.xraySiteUrl))) {return undefined;}
    try {
      const snapshot = traceability.getSnapshot();
      const remote = traceability.getActiveAdapter()?.metadata?.snapshot();
      return snapshot?.syncedAt && snapshot.syncedAt === remote?.syncedAt &&
        !snapshot.stale && !remote.stale && !remote.truncated && !snapshot.errors.length && !remote.errors.length
        ? snapshot : undefined;
    } catch {return undefined;}
  }

  private rebuild(mappingChanged: boolean): void {
    if (!this.panel) {return;}
    if (this.jiraAccessChanged) {this.resetJira(); return;}
    const { shared, defects } = this.deps;
    const snapshot = this.syncedMappings();
    this.catalog = storyCatalog(this.targets, shared.traceabilityAdapter.keyGrammar,
      snapshot, this.jira, shared.runArtifactStore?.list() ?? [], defects.list(), shared.runArtifactStore?.coverageGapAfter(),
      this.reviews);
    if (mappingChanged || this.syncedAt !== snapshot?.syncedAt) {
      this.syncedAt = snapshot?.syncedAt;
      if (!this.form) {this.browser.revision++;}
      this.browser.selected.clear();
      this.closeReview();
    }
    this.render();
  }

  private render(): void {
    if (!this.panel) {return;}
    const details = this.jira.get(this.browser.key);
    const jira = !!this.site && this.deps.shared.workspaceTrust.available;
    const stale = this.staleJira.get(this.browser.key);
    const formKey = this.form?.storyKey;
    const jiraStatus = this.jiraStatus?.key === (this.form ? formKey : this.browser.key) ? this.jiraStatus?.notice : undefined;
    const jiraNotice = stale ?? details?.notice ?? (this.notice || jiraStatus ? "" : jira ? "Load Jira details to compare criteria with local mappings."
      : "Jira details unavailable. Only known mappings are shown.");
    const busy = this.loading || this.running || this.saving || !!this.request;
    const gapNotice = this.catalog.evidenceGap ? "Evidence from a recent run is unavailable. Rerun tests with no result to verify coverage." : "";
    const view = this.browser.render(this.catalog.stories, {
      notice: [this.discoveryWarning, this.notice, jiraStatus, gapNotice].filter(Boolean).join(" "),
      jira, jiraNotice, staleStories: [...this.staleJira.keys()], busy, xray: this.deps.traceability.traceabilityPanelActive,
    }, this.form?.render(this.catalog, this.jira, jira, this.saving, formKey ? this.staleJira.get(formKey) : undefined), this.review);
    if (view.view !== "detail" || !view.review) {this.closeReview();}
    this.panel.title = view.view === "coverage" ? "Coverage" : "Story Explorer";
    const site = this.site;
    const titlePattern = view.view === "detail" && details && !stale && !this.request && site && jira
      ? this.titlePatterns.view({ site, key: this.browser.key, field: this.deps.shared.config.storyCriteriaField }, details) : undefined;
    const visible = view.view !== "detail" ? view : { ...view,
      ...(this.savedImpactScope() ? { savedImpact: true } : {}), ...(titlePattern ? { titlePattern } : {}) };
    Promise.resolve(this.panel.webview.postMessage(visible)).catch(() => undefined);
  }

  private savedImpactScope(): ImpactStoryScope | undefined {
    const view = this.browser.view;
    const { shared, openSavedImpact } = this.deps;
    if (!openSavedImpact || !shared.workspaceTrust.available || view?.view !== "detail" || view.busy) {return undefined;}
    const scope = { key: view.story.key, ...(view.criterion && { criterion: view.criterion }) };
    const roots = vscode.workspace.workspaceFolders?.filter(({ uri }) => uri.scheme === "file").map(({ uri }) => uri.fsPath) ?? [];
    if (shared.runArtifactStore?.list().some(({ impact }) => impact && matchesImpactStory(impact, scope, roots))) {return scope;}
    return undefined;
  }

  private async receive(action: unknown): Promise<void> {
    if (!isStoryAction(action, this.browser.revision)) {return;}
    if (this.jiraAccessChanged) {this.resetJira(); return;}
    if (action.type === "ready") {this.rebuild(false); return;}
    if (this.saving) {return;}
    if (this.form && action.type === "linkCancel") {this.cancelLink(); return;}
    if (this.form) {
      if (this.request) {return;}
      if (action.type === "linkSave") {if (!this.loading) {await this.saveLink(this.form, action.preview);} return;}
      if (action.type === "linkLoad") {
        if (this.form.mode === "criterion" && this.form.storyKey) {await this.loadJira(this.form.storyKey);}
        return;
      }
      this.form.change(action);
      this.render();
      return;
    }
    if (this.loading) {return;}
    switch (action.type) {
      case "refresh": await this.load("ensure"); return;
      case "savedImpact": {
        const scope = this.savedImpactScope();
        if (scope) {this.deps.openSavedImpact?.(scope);}
        return;
      }
      case "xray":
        if (this.deps.traceability.traceabilityPanelActive) {
          await vscode.commands.executeCommand("playwrightBddRunner.traceability.openBoard");
        }
        return;
      case "source": case "failure": {
        const target = this.targets[action.id];
        if (!target || !this.browser.visibleRow(action.id)) {return;}
        if (action.type === "failure") {
          const failure = this.catalog.failures.get(action.id);
          if (failure) {await vscode.commands.executeCommand("playwrightBddRunner.showDefects", failure);}
        } else if (this.current([target]) && target.item.uri) {
          await vscode.window.showTextDocument(target.item.uri, { selection: target.scenario.range, preview: false });
        } else {this.stale();}
        return;
      }
      case "linkStory": case "linkCriterion":
        if (this.browser.key) {this.beginLink(action.type === "linkStory" ? "story" : "criterion");}
        return;
      case "jira": return this.loadJira();
      case "patternSuggest": case "patternPreview": case "patternAssign": case "patternApply": case "patternReset":
        return this.changeTitlePattern(action);
      case "run": return this.run();
      case "reviewOpen": case "reviewSave": return this.reviewCriterion(action);
      case "reviewCancel": this.closeReview(); this.render(); return;
      default:
        if (action.type !== "select" && action.type !== "clear") {this.closeReview();}
        this.browser.navigate(action);
        this.render();
    }
  }

  private current(targets: readonly (StoryTarget | undefined)[]): targets is readonly StoryTarget[] {
    const { provider } = this.deps;
    const dirtyFiles = new Set(vscode.workspace.textDocuments.filter(d => d.isDirty).map(d => d.uri.fsPath));
    const versions = new Map<string, string | undefined>();
    return targets.every(target => {
      if (!target) {return false;}
      const { scenario, version, item } = target;
      const { filePath } = scenario;
      if (!version || provider.testIdToScenarioMap.get(item.id) !== scenario ||
        provider.sourceVersionFor(item) !== version || dirtyFiles.has(filePath)) {return false;}
      if (!versions.has(filePath)) {versions.set(filePath, sourceFileVersion(filePath));}
      return versions.get(filePath) === version;
    });
  }

  private stale(): void {
    this.closeReview();
    this.browser.selected.clear();
    this.notice = "Feature changed. Save it and review your selection again.";
    this.render();
  }

  private closeReview(): void {
    this.reviewRequest?.abort();
    this.reviewRequest = undefined;
    this.review = undefined;
  }

  private async reviewCriterion(action: Extract<StoryAction, { type: "reviewOpen" | "reviewSave" }>): Promise<void> {
    const view = this.browser.view;
    const row = this.browser.visibleRow(action.id);
    if (view?.view !== "detail" || view.busy || action.reviewRevision !== view.reviewRevision ||
      !this.deps.shared.workspaceTrust.available || !row || !canReviewCriterion(row.coverage) || this.reviewRequest) {return;}
    if (action.type === "reviewSave" && view.review?.id !== action.id) {return;}
    const { key } = view.story;
    const { criterion } = view;
    const jira = this.jira.get(key);
    if (!jira?.revision || jira.revision.site !== this.site || this.staleJira.has(key)) {return;}
    if (this.syncedAt !== this.syncedMappings()?.syncedAt) {this.rebuild(true); return;}
    const targets = [this.targets[action.id]];
    if (!this.current(targets)) {this.stale(); return;}
    const [target] = targets;
    if (!target?.version) {return;}
    if (action.type === "reviewOpen") {
      const request = new AbortController();
      this.reviewRequest = request;
      const text = await reviewText(jira, criterion, target.scenario, target.version, request.signal);
      if (this.reviewRequest !== request) {return;}
      this.reviewRequest = undefined;
      if (this.browser.view !== view || !this.deps.shared.workspaceTrust.available ||
        this.jira.get(key) !== jira || jira.revision.site !== this.site ||
        this.syncedAt !== this.syncedMappings()?.syncedAt) {return;}
      if (!this.current(targets)) {this.stale(); return;}
      if (text) {
        this.notice = "";
        this.review = { id: action.id, key, criterion, name: row.name, source: target.source, text };
      } else {
        this.review = undefined;
        this.notice = "Could not show the full saved scenario for review. Select the scenario source path to inspect the saved feature.";
      }
      this.render();
      return;
    }
    const runs = this.deps.shared.runArtifactStore?.list() ?? [];
    const after = runs.reduce((time, run) => Math.max(time, run.startedAt ?? 0), Date.now());
    if (this.reviews.approve(key, criterion, jira, target.scenario, target.version, after)) {
      this.closeReview();
      this.rebuild(false);
    }
  }

  private async run(): Promise<void> {
    if (this.running || this.request || !this.browser.selected.size) {return;}
    const { shared, provider } = this.deps;
    shared.workspaceTrust.require();
    if (this.syncedAt !== this.syncedMappings()?.syncedAt) {
      this.notice = "Xray mappings changed. Review the available tests before running.";
      this.rebuild(true);
      return;
    }
    const targets: readonly (StoryTarget | undefined)[] = Array.from(this.browser.selected, id => this.targets[id]);
    if (!this.current(targets)) {this.stale(); return;}
    const items = targets.map(target => target.item);
    const profile = provider.registeredRunProfiles.find(p => p.kind === vscode.TestRunProfileKind.Run && p.label === "Run");
    if (!profile || shared.executionGateway.running) {
      this.notice = "Run unavailable. Wait for the active run to finish and try again.";
      this.render();
      return;
    }
    this.running = true;
    this.notice = "Running selected tests…";
    this.render();
    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: "Running selected story tests", cancellable: true,
      }, async (_, token) => {
        await profile.runHandler(new vscode.TestRunRequest(items, undefined, profile), token);
      });
      this.notice = "Showing the latest recorded results for this checkout. See Testing for run details.";
    } finally {
      this.running = false;
      this.rebuild(false);
    }
  }

  public async linkFromBoard(ref: ScenarioRef, mode: "story" | "criterion"): Promise<void> {
    if (!this.deps.traceability.traceabilityPanelActive || this.saving || this.running || this.request) {return;}
    await this.show("stories", "reset");
    if (this.panel) {this.beginLink(mode, ref);}
  }

  private beginLink(mode: "story" | "criterion", board?: ScenarioRef): void {
    if (this.request || this.running || this.loading) {return;}
    const view = this.browser.view;
    const filter = !board && view?.view === "detail" ? view.criterion : "";
    const snapshot = this.syncedMappings();
    if (this.syncedAt !== snapshot?.syncedAt) {this.rebuild(true);}
    this.form = new StoryLink(mode, this.deps.shared.traceabilityAdapter.keyGrammar, this.targets,
      snapshot, board ? "" : this.browser.key, filter, board);
    this.browser.revision++;
    this.render();
  }

  private cancelLink(): void {
    if (this.request) {this.jiraStatus = undefined;}
    this.request?.abort();
    this.request = undefined;
    this.form = undefined;
    this.notice = "";
    this.browser.revision++;
    this.render();
  }

  private async saveLink(form: StoryLink, preview: number): Promise<void> {
    const { shared, provider } = this.deps;
    const tags = form.reviewed(preview);
    const scope = form.scope;
    const target = scope?.targets[0];
    const key = form.storyKey;
    if (!tags || !scope || !target || !key) {this.render(); return;}
    const current = (): boolean => {
      const active = provider.testIdToScenarioMap.get(target.item.id);
      return this.form === form && !this.jiraAccessChanged && (form.mode !== "criterion" || !this.staleJira.has(key)) &&
        (!form.board || this.deps.traceability.traceabilityPanelActive) &&
        form.current(this.syncedMappings()) &&
        active?.filePath === scope.ref.filePath && active.lineNumber === target.scenario.lineNumber &&
        !!target.version && sourceFileVersion(scope.ref.filePath) === target.version;
    };
    this.saving = true;
    this.render();
    try {
      shared.workspaceTrust.require();
      if (!current()) {form.error = "The feature or mappings changed. Cancel and reopen the form."; return;}
      const result = await addStoryTags(scope.ref, tags, shared.workspaceTrust, current);
      if (result !== "inserted") {
        form.error = "Could not save the link. Check the feature editor before retrying.";
        return;
      }
      if (this.form === form) {
        this.form = undefined;
        this.browser.revision++;
        this.browser.selected.clear();
        if (form.board) {
          this.browser.navigate({ type: "search", query: key });
        }
      }
      await provider.refreshExternalRunSource(scope.ref.filePath);
      this.notice = `Linked ${scope.label} to ${key} in the local feature file.`;
    } catch {
      if (this.form === form) {form.error = "Could not apply the link. Check workspace trust and save the feature before retrying.";}
      else {this.notice = "Check the saved feature and refresh discovery to see the latest mappings.";}
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private async readJira(key: string, site: string, signal: AbortSignal): Promise<JiraStory> {
    const { shared, credentials } = this.deps;
    if (!this.jiraAccess) {
      const access = shared.workspaceTrust.begin();
      this.jiraAccess = { site, access };
      access.signal.addEventListener("abort", () => this.resetJira(), { once: true });
    }
    const auth = await credentials.getJiraCredentials(site);
    signal.throwIfAborted();
    if (this.jiraAccessChanged) {throw new Error("Jira connection changed.");}
    if (!auth) {throw new JiraStoryError("credentials");}
    const field = shared.config.storyCriteriaField;
    const details = await fetchStory({ site, credentials: auth, logger: shared.logger, signal }, key,
      field, shared.config.storyCriterionType);
    signal.throwIfAborted();
    return this.titlePatterns.loaded({ site, key, field }, details);
  }

  private async changeTitlePattern(action: StoryPatternAction): Promise<void> {
    const key = this.browser.key;
    const site = this.site;
    const details = this.jira.get(key);
    const field = this.deps.shared.config.storyCriteriaField;
    if (!details || !site || !this.deps.shared.workspaceTrust.available || this.request || this.running || this.staleJira.has(key) ||
      (details.patternSource && details.patternSource.field !== field)) {return;}
    this.saving = action.type === "patternApply" || action.type === "patternReset";
    if (this.saving) {this.render();}
    try {
      const changed = await this.titlePatterns.change({ key, site, field }, details, action);
      if (changed && this.jira.get(key) === details && !this.jiraAccessChanged) {
        this.jira.set(key, changed);
        this.reviews.loaded(key, changed);
        if (action.type === "patternReset" || changed.titlePattern !== details.titlePattern) {
          const budget = { remaining: TITLE_PATTERN_WORK_LIMIT };
          for (const [relatedKey, related] of this.jira) {
            if (relatedKey === key || projectFromKey(relatedKey) !== projectFromKey(key)) {continue;}
            if (!this.staleJira.has(relatedKey) && related.patternSource?.field === field) {
              const refreshed = this.titlePatterns.loaded({ key: relatedKey, site, field }, related, budget);
              this.jira.set(relatedKey, refreshed);
              this.reviews.loaded(relatedKey, refreshed);
            } else {
              this.jira.delete(relatedKey);
              this.staleJira.delete(relatedKey);
              this.reviews.clear(relatedKey);
            }
          }
        }
        this.closeReview();
        this.saving = false;
        this.rebuild(true);
        return;
      }
    } finally {
      this.saving = false;
    }
    this.render();
  }

  private async loadJira(key = this.browser.key): Promise<void> {
    const site = this.site;
    if (!key || !site || !this.deps.shared.workspaceTrust.available || this.request || this.running) {return;}
    if (this.jira.size >= 50 && !this.jira.has(key)) {
      const notice = "Close Story Explorer to clear the 50 loaded Jira stories before loading another.";
      this.jiraStatus = { key, notice };
      this.form?.finishLoad(notice, false);
      this.render();
      return;
    }
    const request = new AbortController();
    this.titlePatterns.clear();
    this.closeReview();
    this.request = request;
    this.notice = "";
    this.jiraStatus = { key, notice: "Reading Jira story…" };
    this.render();
    let mappingChanged = false;
    try {
      const details = await this.readJira(key, site, request.signal);
      if (request.signal.aborted || this.jiraAccessChanged) {return;}
      this.jira.set(key, details);
      this.staleJira.delete(key);
      this.reviews.loaded(key, details);
      this.form?.finishLoad("", true);
      this.jiraStatus = undefined;
      mappingChanged = true;
    } catch (error) {
      if (request.signal.aborted || this.jiraAccessChanged) {return;}
      const failure = error instanceof JiraStoryError ? error : undefined;
      if (failure?.kind === "credentials" || failure?.kind === "unauthorized") {
        mappingChanged = this.jira.size > 0;
        this.clearJira();
      } else if (failure?.kind === "forbidden" || failure?.kind === "notFound") {
        mappingChanged = this.jira.delete(key);
        this.staleJira.delete(key);
        this.reviews.clear(key);
      }
      const reason = failure?.message ?? "Try loading Jira details again.";
      let notice = "";
      const previous = this.jira.get(key);
      if (previous) {
        delete previous.patternSource;
        this.staleJira.set(key, `Jira details are stale. Showing the last loaded details and evidence. ${reason}`);
      } else {
        notice = `Jira details unavailable. ${reason} Local mappings remain available.`;
      }
      this.jiraStatus = notice ? { key, notice } : undefined;
      this.form?.finishLoad(notice, mappingChanged);
    } finally {
      if (this.request === request) {
        this.request = undefined;
        this.rebuild(mappingChanged);
      }
    }
  }
}
