import * as vscode from "vscode";
import { configurationTarget, ExtensionConfig } from "../core/extension-config";
import { FeatureParser } from "../parsers/feature-parser";
import type { StoryPanel } from "../stories/story-panel";
import {
  buildBoardViewModel,
  buildExecutionRows,
  RENDERING_PROGRESS,
  resolveBoardStoryScenario,
  syncProgressText,
} from "../traceability/board-data";
import { affectsBoard, BoardPanel, BoardPanelDeps } from "../traceability/board-panel";
import { ProjectDirectoryCapability, SyncScope, TraceabilityAdapter } from "../traceability/contracts";
import { NO_MAPPING_PAGE_SIZE } from "../traceability/mapping-page-size";
import {
  NO_PROJECT_SCOPE,
  ProjectUniverseSources,
  projectProvenance,
  resolveProjectUniverse,
  resolveSyncProjectKeys,
} from "../traceability/project-scope";
import { PublishLedger, STANDALONE_ARTIFACT_PREFIX } from "../traceability/publish-ledger";
import { AttachmentSpool } from "../traceability/attachment-spool";
import type { ExecutionArtifactCatalog } from "../ui/execution-artifacts";
import type { TraceabilitySubsystem } from "../traceability/traceability-subsystem";
import { runTraceabilitySync, type TraceabilitySyncResult } from "../traceability/traceability-sync";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { normalizeSiteUrl } from "../xray/xray-adapter";
import { XrayConnectionCommands } from "../xray/xray-connection-commands";
import type { XrayProbe } from "../xray/xray-connection-test";
import {
  XrayCredentialStore,
  XrayCredentials,
  XrayJiraCredentials,
} from "../xray/xray-credential-store";
import { JiraAccessError, JiraProject, searchJiraProjects } from "../xray/jira-project-search";
import { TraceabilityAuthoringCommands } from "./traceability-authoring-commands";
import { TraceabilityLinkCommands } from "./traceability-link-commands";
import { TraceabilityPublishCommands } from "./traceability-publish-commands";
import { singleContextFsPath } from "./run-commands";
import type { ExecutionGateway } from "../core/run-contracts";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { explainWorkspaceTrust } from "../ui/workspace-trust";
import { BoardOperationState } from "../traceability/board-operation-state";
import { hasReindexDiagnostic } from "../traceability/provider-warnings";
import { ProjectSyncScheduler } from "./project-sync-scheduler";

interface SyncRequest {
  readonly announce: boolean;
  readonly explicitKey?: string | undefined;
  readonly forceProject?: boolean | undefined;
}

export interface TraceabilityCommandDeps {
  readonly config: ExtensionConfig;
  readonly fallbackAdapter: () => TraceabilityAdapter;
  readonly credentialStore: () => XrayCredentialStore | undefined;
  readonly xrayProbe: () => XrayProbe | undefined;
  readonly subsystem: () => TraceabilitySubsystem | undefined;
  readonly publishLedger: () => PublishLedger | undefined;
  readonly extensionUri: () => vscode.Uri | undefined;
  readonly attachmentSpoolRoot: () => string | undefined;
  readonly runArtifactStore: ExecutionArtifactCatalog | undefined;
  readonly executionGateway: ExecutionGateway;
  readonly featureParser: FeatureParser;
  readonly workspaceTrust: WorkspaceTrust;
  readonly linkStory: StoryPanel["linkFromBoard"];
}

export class TraceabilityCommands {
  private linkCommands: TraceabilityLinkCommands | undefined;
  private publishCommands: TraceabilityPublishCommands | undefined;
  private authoringCommands: TraceabilityAuthoringCommands | undefined;
  private connectionCommands: XrayConnectionCommands | undefined;
  private syncInFlight: Promise<void> | undefined;
  // Whether the running sync reports to the user. A user who joins a quiet one turns it on.
  private syncAnnounced = false;
  private readonly boardChange = new vscode.EventEmitter<void>();
  private readonly operations = new BoardOperationState();
  private readonly projectSyncs: ProjectSyncScheduler;

  constructor(private readonly logger: Logger, private readonly deps: TraceabilityCommandDeps) {
    this.projectSyncs = new ProjectSyncScheduler({
      onDidChangeActivity: this.operations.onDidChange,
      canStart: () => !this.operations.mutationActive && this.syncInFlight === undefined,
      run: (project, force) => {
        if (force) {
          return this.syncTraceability({ announce: false, explicitKey: project, forceProject: true });
        }
        return this.autoSyncProject(project);
      },
      onError: (project, error) => {
        this.logger.warn("Follow-up traceability sync failed", { project, error: errMsg(error) });
      },
    });
  }

  public registerBoardSerializer(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      this.operations,
      this.projectSyncs,
      BoardPanel.registerSerializer(() => {
        try {
          return this.boardDeps();
        } catch (error) {
          this.logger.error("Reviving the Coverage Board tab failed", {
            error: errMsg(error),
          });
          throw error;
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (affectsBoard(event) && BoardPanel.isOpen()) {
          this.deps.subsystem()?.scheduleRebuild();
        }
      })
    );
  }

  public openIssueInTracker(...args: unknown[]): Promise<void> {
    return this.getLinkCommands().openIssueInTracker(...args);
  }
  public copyIssueKey(...args: unknown[]): Promise<void> {
    return this.getLinkCommands().copyIssueKey(...args);
  }
  public linkScenario(...args: unknown[]): Promise<void> {
    return this.mutating(() => this.getLinkCommands().linkScenario(...args));
  }
  public runAndPublish(...args: unknown[]): Promise<void> {
    return this.privileged((signal) => this.getPublishCommands().runAndPublishTrusted(signal, ...args));
  }
  // The view-title button's own command: it names the whole mapped set, which the node command must
  // never infer from an empty argument list. "Whole" means whole within the board's working project,
  // the same project the board shows and creates in.
  public runAndPublishAllMapped(): Promise<void> {
    const project = this.selectedProject();
    return this.privileged((signal) => this.getPublishCommands().runAndPublishSelection({
      kind: "all-mapped",
      ...(project ? { project } : {}),
    }, "traceability-tree", signal));
  }
  public runAndPublishFeature(arg?: unknown, selected?: unknown): Promise<void> {
    const filePath = singleContextFsPath(arg, selected);
    return filePath
      ? this.privileged((signal) => this.getPublishCommands().runAndPublishSelection(
          { kind: "feature", filePath },
          "explorer",
          signal
        ))
      : Promise.resolve();
  }
  public runAndPublishFolder(arg?: unknown, selected?: unknown): Promise<void> {
    const folderPath = singleContextFsPath(arg, selected);
    return folderPath
      ? this.privileged((signal) => this.getPublishCommands().runAndPublishSelection(
          { kind: "folder", folderPath },
          "explorer",
          signal
        ))
      : Promise.resolve();
  }
  public runAndPublishByTagExpression(): Promise<void> {
    return this.privileged((signal) => this.runAndPublishTagExpression(signal));
  }

  private async runAndPublishTagExpression(signal: AbortSignal): Promise<void> {
    const expression = await vscode.window.showInputBox({
      title: "Run and Publish by Tag Expression",
      prompt: "Enter a playwright-bdd tag expression",
      ignoreFocusOut: true,
      validateInput: (value) => (value.trim() === "" ? "A tag expression is required." : undefined),
    });
    if (expression === undefined) {return;}
    await this.getPublishCommands().runAndPublishSelection(
      { kind: "tag-expression", expression },
      "palette",
      signal
    );
  }
  public publishLastRun(): Promise<void> {
    return this.privileged((signal) => this.getPublishCommands().publishLastRun(signal));
  }
  public clearLocalRunHistory(): Promise<void> {
    return this.getPublishCommands().clearLocalRunHistory();
  }
  public manageConnection(): Promise<void> {return this.privileged(() => this.getConnectionCommands().manageConnection());}
  public connect(): Promise<void> {return this.privileged(() => this.getConnectionCommands().connect());}
  public disconnect(): Promise<void> {return this.privileged(() => this.getConnectionCommands().disconnect());}
  public testConnection(): Promise<void> {
    return this.privileged((signal) => this.getConnectionCommands().testConnection(signal));
  }
  public bulkCreateTests(): Promise<void> {return this.mutating(() => this.getAuthoringCommands().bulkCreateTests());}
  public createTestSet(): Promise<void> {return this.mutating(() => this.getAuthoringCommands().createTestSet());}
  public addToTestSet(): Promise<void> {return this.mutating(() => this.getAuthoringCommands().addToTestSet());}
  public createTestPlan(): Promise<void> {return this.mutating(() => this.getAuthoringCommands().createTestPlan());}
  public addToTestPlan(): Promise<void> {return this.mutating(() => this.getAuthoringCommands().addToTestPlan());}
  public createTestExecution(): Promise<void> {return this.mutating(() => this.createTestExecutionTrusted());}

  private async createTestExecutionTrusted(): Promise<void> {
    if (this.deps.publishLedger()?.recovered === false) {
      vscode.window.showErrorMessage("Creating a Test Execution requires the publish ledger. Reload the window to retry.");
      return;
    }
    await this.getAuthoringCommands().createTestExecution();
  }

  private async privileged(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    await this.deps.workspaceTrust.run(run);
  }

  private mutating(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    return this.operations.mutation(() => this.privileged(run));
  }

  private async boardPrivileged(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    try {
      await this.privileged(run);
    } catch (error) {
      if (!(await explainWorkspaceTrust(error))) {throw error;}
    }
  }

  private async boardMutation(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    await this.operations.mutation(() => this.boardPrivileged(run));
  }

  // For work whose caller has nowhere to return a failure to: the board fires a button and repaints from
  // the snapshot, and a background reconciliation answers to nobody, so the log is what carries it.
  private fireAndForget(work: Promise<unknown>, message: string): void {
    work.catch((error) => {
      this.logger.warn(message, { error: errMsg(error) });
    });
  }

  public openBoard(): void {
    const subsystem = this.deps.subsystem();
    if (!subsystem?.traceabilityPanelActive) {
      vscode.window.showInformationMessage("Enable the Traceability panel to open the Coverage Board.");
      return;
    }
    this.board();
  }

  private board(): BoardPanel {return BoardPanel.open(this.boardDeps());}

  private projectUniverse(adapter: TraceabilityAdapter | undefined): string[] {
    if (!adapter?.keyGrammar.projectOf) {return [];}
    return resolveProjectUniverse({
      directoryProjects: adapter.projectDirectory?.cached().projects.map((project) => project.key),
      ...this.localProjectSources(adapter),
    });
  }

  private localProjectSources(
    adapter: TraceabilityAdapter | undefined
  ): ProjectUniverseSources {
    return {
      tagDerivedKeys: this.deps.subsystem()?.tagDerivedProjectKeys() ?? [],
      syncSettingKeys: this.deps.config.xraySyncProjectKeys,
      catalogueKeys: adapter?.metadata?.snapshot().catalogueProjects ?? [],
      defaultKey: this.deps.config.xrayDefaultProjectKey,
    };
  }

  /** The project the board is working in: undefined is All projects. */
  private selectedProject(): string | undefined {
    const subsystem = this.deps.subsystem();
    return subsystem?.projectScope().get(this.projectUniverse(subsystem.getActiveAdapter()));
  }

  // `explicitKey` is what one call asks for by name, so it survives an explicit sync setting. Only
  // per-project loads and post-create reconciliation name one; Select Projects to Sync changes the
  // standing list.
  private syncProjectKeys(
    adapter: TraceabilityAdapter | undefined,
    explicitKey?: string
  ): string[] {
    return resolveSyncProjectKeys({
      ...this.localProjectSources(adapter),
      explicitKey,
    });
  }

  private syncTestKeys(
    adapter: TraceabilityAdapter | undefined,
    projectKeys: readonly string[]
  ): string[] {
    const testKeys = this.deps.subsystem()?.knownTestKeys() ?? [];
    if (this.deps.config.xraySyncProjectKeys === undefined) {return testKeys;}
    const projects = new Set(projectKeys);
    const projectOf = adapter?.keyGrammar.projectOf;
    return projectOf ? testKeys.filter((key) => projects.has(projectOf(key))) : [];
  }

  private boardTabIcon(): { light: vscode.Uri; dark: vscode.Uri } | undefined {
    const root = this.deps.extensionUri();
    if (!root) {return undefined;}
    return {
      light: vscode.Uri.joinPath(root, "media", "coverage-board-light.svg"),
      dark: vscode.Uri.joinPath(root, "media", "coverage-board-dark.svg"),
    };
  }

  private boardDeps(): BoardPanelDeps {
    const subsystem = this.deps.subsystem();
    const extensionUri = this.deps.extensionUri();
    if (!extensionUri) {throw new Error("Coverage Board assets are unavailable.");}
    const roots = (vscode.workspace.workspaceFolders ?? []).map(
      (folder) => folder.uri.fsPath
    );
    return {
      providerLabel: subsystem?.getActiveAdapter()?.label ?? "Xray",
      logger: this.logger,
      tabIcon: this.boardTabIcon(),
      webviewAssetRoot: vscode.Uri.joinPath(extensionUri, "dist"),
      buildModel: () => {
        const current = this.deps.subsystem();
        const adapter = current?.getActiveAdapter();
        return buildBoardViewModel(
          current?.getSnapshot(),
          roots,
          adapter?.keyGrammar.testPrefix ?? "",
          this.syncProjectKeys(adapter).length > 0,
          adapter?.keyGrammar.projectOf
        );
      },
      knownProjects: () => {
        const current = this.deps.subsystem();
        return this.projectUniverse(current?.getActiveAdapter());
      },
      defaultProject: () => this.deps.config.xrayDefaultProjectKey,
      projectScope: subsystem?.projectScope() ?? NO_PROJECT_SCOPE,
      mappingPageSize: subsystem?.mappingPageSize() ?? NO_MAPPING_PAGE_SIZE,
      buildExecutions: () =>
        buildExecutionRows(
          this.deps.publishLedger()?.entriesForSite(this.siteUrl()) ?? []
        ),
      onDidChange: subsystem?.onDidChangeSnapshot ?? this.boardChange.event,
      onDidChangeActivity: this.operations.onDidChange,
      mutationActive: () => this.operations.mutationActive,
      syncActive: () => this.operations.syncActive,
      syncPickerActive: () => this.operations.pickerActive,
      applyDrop: (scenario, key) =>
        this.boardMutation(() => this.getLinkCommands().applyBoardDrop(scenario, key)),
      applyUnlink: (scenario, key) =>
        this.boardMutation(() => this.getLinkCommands().applyBoardUnlink(scenario, key)),
      pushText: (scenario, key) => this.fireAndForget(
        this.boardMutation(() => this.getAuthoringCommands().pushScenarioText(scenario, key)),
        "Push scenario text from the board failed"
      ),
      linkStory: ({ scenario, key, mode }) => {
        const current = this.deps.subsystem();
        const ref = resolveBoardStoryScenario(
          current?.getSnapshot(), scenario, key, this.selectedProject(), current?.getActiveAdapter()?.keyGrammar.projectOf
        );
        if (ref) {
          this.fireAndForget(this.deps.linkStory(ref, mode), "Linking the scenario from the board failed");
        }
      },
      runSync: () => this.boardPrivileged(() => this.syncTraceability()),
      // The same resolution an ordinary Sync takes, off cached sources only.
      syncProjects: () =>
        this.syncProjectKeys(this.deps.subsystem()?.getActiveAdapter()),
      selectSyncProjects: () => this.fireAndForget(
        this.boardPrivileged((signal) => this.selectSyncProjectsTrusted(signal)),
        "Selecting sync projects from the board failed"
      ),
      autoSync: (projectKey) => this.autoSyncProject(projectKey),
      openIssue: (key) => {
        const adapter =
          this.deps.subsystem()?.getActiveAdapter() ?? this.deps.fallbackAdapter();
        this.fireAndForget(
          this.getLinkCommands().browseIssue(adapter, key),
          "Opening the issue from the board failed"
        );
      },
      bulkCreate: () => this.fireAndForget(
        this.boardMutation(() => this.getAuthoringCommands().bulkCreateTests()),
        "Bulk create from the board failed"
      ),
      createTestSet: () => this.fireAndForget(
        this.boardMutation(() => this.getAuthoringCommands().createTestSet()),
        "Creating a test set from the board failed"
      ),
      addToTestSet: () => this.fireAndForget(
        this.boardMutation(() => this.getAuthoringCommands().addToTestSet()),
        "Adding tests to a test set from the board failed"
      ),
      createTestPlan: () => this.fireAndForget(
        this.boardMutation(() => this.getAuthoringCommands().createTestPlan()),
        "Creating a test plan from the board failed"
      ),
      addToTestPlan: () => this.fireAndForget(
        this.boardMutation(() => this.getAuthoringCommands().addToTestPlan()),
        "Adding tests to a test plan from the board failed"
      ),
      createTestExecution: () => this.fireAndForget(
        this.boardMutation(() => this.createTestExecutionTrusted()),
        "Creating a test execution from the board failed"
      ),
      publishDelegate: this.getPublishCommands().publishDelegate(),
      startPublish: (canStart, preselectId) => this.fireAndForget(
        this.boardPrivileged((signal) => this.getPublishCommands().reopenRun(preselectId, signal, canStart ?? (() => true))),
        "Publish from the board tab failed"
      ),
    };
  }

  private siteUrl(): string {
    return normalizeSiteUrl(this.deps.config.xraySiteUrl);
  }

  private async credentials(site: string): Promise<XrayCredentials | undefined> {
    return site ? this.deps.credentialStore()?.getCredentials(site) : undefined;
  }

  private async jiraCredentials(site: string): Promise<XrayJiraCredentials | undefined> {
    return site ? this.deps.credentialStore()?.getJiraCredentials(site) : undefined;
  }

  private async hasJiraCredentials(site: string): Promise<boolean> {
    return (site && await this.deps.credentialStore()?.hasJiraCredentials(site)) === true;
  }

  private async refreshBoard(what: string): Promise<boolean> {
    try {
      await this.deps.subsystem()?.rebuildNow();
      return true;
    } catch (error) {
      this.logger.warn(`Refreshing the board after ${what} failed`, {
        error: errMsg(error),
      });
      return false;
    }
  }

  private async recordCreatedExecution(key: string, summary: string, site: string): Promise<void> {
    const credentials = await this.credentials(site);
    const evicted = await this.deps.publishLedger()?.record({
      artifactId: `${STANDALONE_ARTIFACT_PREFIX}${key}`,
      executionRef: key,
      site,
      account: credentials?.clientId ?? "",
      publishedAt: Date.now(),
      pendingAttachments: [],
      summary,
      mode: "created-empty",
    }) ?? [];
    const spoolRoot = this.deps.attachmentSpoolRoot();
    if (spoolRoot !== undefined) {new AttachmentSpool(spoolRoot, this.logger).discard(evicted);}
    await this.refreshBoard("creating an execution");
  }

  // An ordinary Sync fetches the standing scope. Per-project loads and post-create reconciliation name
  // their project through `explicitKey`, so they remain available without letting the board's View
  // selection widen palette, view-title, or board Sync.
  public syncTraceability(request: SyncRequest = { announce: true }): Promise<void> {
    this.deps.workspaceTrust.require();
    if (this.operations.mutationActive && request.announce && request.explicitKey === undefined) {
      vscode.window.showInformationMessage("Wait for the current board operation to finish before syncing.");
      return Promise.resolve();
    }
    if (this.syncInFlight) {
      this.syncAnnounced ||= request.announce;
      if (request.explicitKey !== undefined) {
        this.projectSyncs.enqueue(request.explicitKey, request.forceProject === true);
      }
      return this.syncInFlight;
    }
    this.syncAnnounced = request.announce;
    this.syncInFlight = this.operations.sync(() => this.runTraceabilitySyncCommand(request)).finally(() => {
      this.syncInFlight = undefined;
      this.projectSyncs.poke();
    });
    return this.syncInFlight;
  }

  private autoSyncProject(projectKey: string): Promise<void> {
    const subsystem = this.deps.subsystem();
    if (!subsystem?.connected) {return Promise.resolve();}
    const catalogued =
      subsystem.getActiveAdapter()?.metadata?.snapshot().catalogueProjects ?? [];
    if (catalogued.includes(projectKey)) {return Promise.resolve();}
    return this.syncTraceability({ announce: false, explicitKey: projectKey });
  }

  private scheduleProjectSync(project: string, diagnostics?: Iterable<string>): void {
    if (diagnostics !== undefined && !hasReindexDiagnostic(diagnostics)) {return;}
    this.projectSyncs.defer(project, true);
  }

  private async runTraceabilitySyncCommand(request: SyncRequest): Promise<void> {
    const subsystem = this.deps.subsystem();
    const adapter = subsystem?.getActiveAdapter();
    const metadata = adapter?.metadata;
    if (!metadata) {
      if (request.announce) {
        vscode.window.showInformationMessage(
          "Connect to your test tracker before syncing."
        );
      }
      return;
    }
    const projectKeys = this.syncProjectKeys(adapter, request.explicitKey);
    const testKeys = this.syncTestKeys(adapter, projectKeys);
    if (testKeys.length === 0 && projectKeys.length === 0) {
      if (request.announce) {
        vscode.window.showInformationMessage("No projects or tagged tests are selected to sync.");
      }
      return;
    }
    const scope: SyncScope = { projectKeys, testKeys };
    const controller = new AbortController();
    const site = this.siteUrl();
    const syncedAtBefore = metadata.snapshot().syncedAt;
    let counted = false;
    let committed = false;
    let result: TraceabilitySyncResult;
    try {
      result = await vscode.window.withProgress(
        {
          location: { viewId: "playwrightBddRunner.traceability" },
          title: "Syncing traceability…",
        },
        (_progress, token) => {
          token.onCancellationRequested(() => controller.abort());
          return this.deps.workspaceTrust.run((signal) => runTraceabilitySync({
            metadata,
            scope,
            signal: AbortSignal.any([controller.signal, signal]),
            logger: this.logger,
            onProgress: (event) => {
              counted = true;
              BoardPanel.reportSyncProgress(syncProgressText(event));
            },
          }));
        }
      );
      committed = metadata.snapshot().syncedAt !== syncedAtBefore;
    } catch (error) {
      // An adapter refuses reads once its site is no longer the configured one.
      if (site === this.siteUrl()) {throw error;}
      result = {
        ok: true,
        cancelled: true,
        message: "Sync stopped because the tracker connection changed. Sync again for the current connection.",
      };
      this.logger.warn(result.message, { error: errMsg(error) });
    }
    BoardPanel.reportSyncProgress(
      counted && committed && !result.cancelled && result.ok ? RENDERING_PROGRESS : ""
    );
    if (result.ok) {
      if (this.syncAnnounced) {
        vscode.window.showInformationMessage(result.message);
      }
      return;
    }
    if (!this.syncAnnounced) {
      this.logger.warn("A board load's sync failed", { error: result.message });
      return;
    }
    const pick = await vscode.window.showErrorMessage(result.message, "Show Output");
    if (pick === "Show Output") {this.logger.showOutput();}
  }

  public async hideTraceabilityPanel(): Promise<void> {
    const config = vscode.workspace.getConfiguration("playwrightBddRunner");
    await config.update(
      "traceability.enablePanel",
      false,
      configurationTarget(config, "traceability.enablePanel")
    );
  }

  public toggleGrouping(): void {
    const subsystem = this.deps.subsystem();
    // The subsystem exists before its tree does; without the panel the toggle silently does nothing.
    if (!subsystem?.traceabilityPanelActive) {
      vscode.window.showInformationMessage("Enable the Traceability panel to change how it groups.");
      return;
    }
    subsystem.toggleGrouping();
  }

  public switchDefaultProject(): Promise<void> {
    return this.deps.workspaceTrust.run((signal) => this.switchDefaultProjectTrusted(signal));
  }

  private async switchDefaultProjectTrusted(signal: AbortSignal): Promise<void> {
    const site = this.siteUrl();
    const current = this.deps.config.xrayDefaultProjectKey;
    const siteCurrent = (): boolean => {
      if (site === this.siteUrl()) {return true;}
      vscode.window.showWarningMessage("The Jira site changed. Reopen Switch Default Project.");
      return false;
    };
    const jiraCredentials = await this.jiraCredentials(site);
    if (!siteCurrent()) {return;}
    const chosen = jiraCredentials
      ? await this.pickDefaultProjectFromJira(site, jiraCredentials, current, signal)
      : await this.promptDefaultProjectKey(current);
    if (!siteCurrent() || chosen === undefined) {return;}
    const normalized = chosen.toUpperCase();
    await this.writeDefaultProjectKey(normalized);
    vscode.window.showInformationMessage(
      `Default project set to ${normalized}. It prefills new tests and executions, and joins the sync scope while no sync project list is set.`
    );
  }

  private async pickDefaultProjectFromJira(
    site: string,
    credentials: XrayJiraCredentials,
    current: string,
    signal: AbortSignal
  ): Promise<string | undefined> {
    if (site === "") {return this.promptDefaultProjectKey(current);}
    let projects: JiraProject[] | undefined;
    try {
      projects = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Loading Jira projects…",
        },
        async () => {
          if (site !== this.siteUrl()) {return undefined;}
          return searchJiraProjects({ site, credentials, logger: this.logger, signal });
        }
      ).then((result) => result?.projects);
    } catch (error) {
      if (signal.aborted) {throw signal.reason ?? error;}
      if (site !== this.siteUrl()) {return undefined;}
      const message = error instanceof JiraAccessError ? error.message : errMsg(error);
      vscode.window.showWarningMessage(`Could not list Jira projects: ${message}`);
      return this.promptDefaultProjectKey(current);
    }
    if (site !== this.siteUrl()) {return undefined;}
    if (!projects?.length) {return this.promptDefaultProjectKey(current);}

    interface ProjectItem extends vscode.QuickPickItem {
      key: string;
    }
    const items: ProjectItem[] = projects.map((project) => ({
      label: project.key,
      description: project.name,
      key: project.key,
    }));
    const picker = vscode.window.createQuickPick<ProjectItem>();
    picker.title = "Switch Default Project";
    picker.placeholder =
      "Select the default Jira project (prefills new tests and executions, and joins the sync scope while no sync project list is set)";
    picker.items = items;
    const currentItem = items.find((item) => item.key === current);
    if (currentItem) {picker.activeItems = [currentItem];}
    try {
      const picked = await new Promise<ProjectItem | undefined>((resolve) => {
        picker.onDidAccept(() => resolve(picker.selectedItems[0]));
        picker.onDidHide(() => resolve(undefined));
        picker.show();
      });
      return picked?.key;
    } finally {
      picker.dispose();
    }
  }

  private async promptDefaultProjectKey(current: string): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
      title: "Switch Default Project",
      prompt: "Jira project key. Prefills new tests and executions, and joins the sync scope while no sync project list is set",
      placeHolder: "e.g. CALC",
      value: current,
      validateInput: (value) =>
        (/^[A-Za-z][A-Za-z0-9_]*$/.test(value.trim())
          ? undefined
          : "Enter a project key such as CALC."),
    });
    return input === undefined ? undefined : input.trim();
  }

  public selectSyncProjects(): Promise<void> {
    return this.privileged((signal) => this.selectSyncProjectsTrusted(signal));
  }

  // The palette and the board reach the same picker, and a second one would load the project list again
  // and let whichever picker the user closed last name the scope. Tracked as board activity so the strip's
  // Select projects button goes dead for as long as a picker is open, whichever door opened it.
  private selectSyncProjectsTrusted(signal: AbortSignal): Promise<void> {
    if (this.operations.pickerActive || this.operations.syncActive || this.operations.mutationActive) {
      vscode.window.showInformationMessage("Finish the current sync, board operation or project picker before selecting projects to sync.");
      return Promise.resolve();
    }
    return this.operations.picker(() => this.pickSyncProjects(signal));
  }

  private async pickSyncProjects(signal: AbortSignal): Promise<void> {
    const adapter = this.deps.subsystem()?.getActiveAdapter();
    // One bag per invocation: the offered list, the boxes to check, and each row's reason all read the
    // same sources, so the picker cannot contradict itself or the next sync.
    const listed: ProjectUniverseSources = adapter?.keyGrammar.projectOf
      ? {
        directoryProjects: await this.siteProjects(adapter.projectDirectory, signal),
        ...this.localProjectSources(adapter),
      }
      : {};
    const universe = resolveProjectUniverse(listed);
    if (universe.length === 0) {
      vscode.window.showInformationMessage(
        "No projects to choose from yet. Connect to your tracker, set a default project, or tag a scenario first."
      );
      return;
    }
    const scoped = new Set(resolveSyncProjectKeys(listed));
    const provenance = projectProvenance(listed);
    const picked = await vscode.window.showQuickPick(
      universe.map((key) => ({
        label: key,
        description: provenance.get(key) ?? "",
        picked: scoped.has(key),
      })),
      {
        title: "Select Projects to Sync",
        placeHolder: "Only checked projects will sync. Uncheck all to sync nothing.",
        canPickMany: true,
        ignoreFocusOut: true,
      }
    );
    if (picked === undefined) {return;}
    const keys = picked.map((item) => item.label);
    // The write is the refresh: the config listeners rebuild the panel and repaint an open board.
    await this.writeSyncProjectKeys(keys);
    vscode.window.showInformationMessage(
      keys.length === 0
        ? "Sync project list cleared. Sync will not fetch a project catalogue until you select one."
        : `Syncs will fetch ${keys.join(", ")}.`
    );
  }

  // Enumerated live, because a cold directory cache would offer only the projects this workspace has
  // already touched. A failed enumeration is not a dead end: the last known list plus the workspace's
  // own rungs still open the picker, the same degrade the default-project picker takes.
  private async siteProjects(
    directory: ProjectDirectoryCapability | undefined,
    signal: AbortSignal
  ): Promise<string[] | undefined> {
    if (!directory) {return undefined;}
    try {
      const listed = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Loading projects…" },
        () => directory.list(signal)
      );
      return listed.projects.map((project) => project.key);
    } catch (error) {
      if (signal.aborted) {throw signal.reason ?? error;}
      this.logger.warn("Listing projects for the sync picker failed", { error: errMsg(error) });
      return directory.cached().projects.map((project) => project.key);
    }
  }

  // Per repo by construction: which projects this workspace syncs is not an answer to carry into the
  // next one. A window with no folder open has nowhere to write that, so there it lands in user settings.
  private async writeSyncProjectKeys(keys: readonly string[]): Promise<void> {
    const target =
      vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await vscode.workspace
      .getConfiguration("playwrightBddRunner")
      .update("xray.syncProjectKeys", keys, target);
  }

  private async writeDefaultProjectKey(key: string): Promise<void> {
    const config = vscode.workspace.getConfiguration("playwrightBddRunner");
    const target =
      config.inspect<string>("xray.defaultProjectKey")?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    await config.update("xray.defaultProjectKey", key, target);
  }

  private getConnectionCommands(): XrayConnectionCommands {
    const credentialStore = this.deps.credentialStore();
    const probe = this.deps.xrayProbe();
    if (!credentialStore || !probe) {
      throw new Error(
        "Xray connection commands are unavailable: credential store or probe not wired."
      );
    }
    const extensionUri = this.deps.extensionUri();
    if (!extensionUri) {
      throw new Error("Xray setup assets are unavailable: extension root not wired.");
    }
    this.connectionCommands ??= new XrayConnectionCommands(
      this.deps.config,
      credentialStore,
      this.logger,
      () => this.deps.subsystem()?.knownTestKeys() ?? [],
      probe,
      this.deps.workspaceTrust,
      vscode.Uri.joinPath(extensionUri, "dist")
    );
    return this.connectionCommands;
  }

  private getLinkCommands(): TraceabilityLinkCommands {
    this.linkCommands ??= new TraceabilityLinkCommands(this.logger, {
      config: this.deps.config,
      fallbackAdapter: this.deps.fallbackAdapter,
      activeAdapter: () => this.deps.subsystem()?.getActiveAdapter(),
      snapshot: () => this.deps.subsystem()?.getSnapshot(),
      board: () => this.board(),
      siteUrl: () => this.siteUrl(),
      workspaceTrust: this.deps.workspaceTrust,
      scheduleProjectSync: (project, diagnostics) => this.scheduleProjectSync(project, diagnostics),
      trackReconciliation: (run) => this.fireAndForget(
        this.operations.mutation(run),
        "Created-test metadata reconciliation failed"
      ),
    });
    return this.linkCommands;
  }

  private getPublishCommands(): TraceabilityPublishCommands {
    this.publishCommands ??= new TraceabilityPublishCommands(this.logger, {
      config: this.deps.config,
      fallbackAdapter: this.deps.fallbackAdapter,
      subsystem: this.deps.subsystem,
      board: () => this.board(),
      projectUniverse: (adapter) => this.projectUniverse(adapter),
      rebuild: (what) => this.refreshBoard(what),
      linkScenarioForRef: (scenario) =>
        this.getLinkCommands().linkScenarioForRef(scenario),
      credentials: (site) => this.credentials(site),
      jiraCredentials: (site) => this.jiraCredentials(site),
      hasJiraCredentials: (site) => this.hasJiraCredentials(site),
      publishLedger: this.deps.publishLedger,
      siteUrl: () => this.siteUrl(),
      idleEvent: this.boardChange.event,
      runArtifactStore: this.deps.runArtifactStore,
      executionGateway: this.deps.executionGateway,
      featureParser: this.deps.featureParser,
      workspaceTrust: this.deps.workspaceTrust,
      attachmentSpoolRoot: this.deps.attachmentSpoolRoot,
      mutation: (run) => this.operations.mutation(run),
    });
    return this.publishCommands;
  }

  private getAuthoringCommands(): TraceabilityAuthoringCommands {
    this.authoringCommands ??= new TraceabilityAuthoringCommands(this.logger, {
      workspaceTrust: this.deps.workspaceTrust,
      snapshot: () => this.deps.subsystem()?.getSnapshot(),
      adapter: () => this.deps.subsystem()?.getActiveAdapter(),
      selectedScenarios: () => BoardPanel.selectedScenarios(),
      selectedTests: () => BoardPanel.selectedTests(),
      targetProject: () => this.selectedProject(),
      credentialsPresent: async () => {
        const store = this.deps.credentialStore();
        return (
          !!store &&
          this.siteUrl() !== "" &&
          (await store.hasCredentials(this.deps.config.xraySiteUrl))
        );
      },
      siteUrl: () => this.siteUrl(),
      merge: (key) => this.getLinkCommands().mergeCreatedKey(key),
      recordExecution: (key, summary, site) => this.recordCreatedExecution(key, summary, site),
      scheduleProjectSync: (project, diagnostics) => this.scheduleProjectSync(project, diagnostics),
    });
    return this.authoringCommands;
  }
}
