import * as vscode from "vscode";
import { ExtensionConfig } from "../core/extension-config";
import { FeatureParser } from "../parsers/feature-parser";
import { TestDiscoveryManager } from "../core/test-discovery-manager";
import { PlaywrightJsonParser } from "../utils/playwright-json-parser";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import {
  REPORT_CANDIDATES,
  TraceabilityModel,
  TraceabilitySnapshot,
  artifactKeyResolver,
} from "./traceability-model";
import { ArtifactKeyResolver } from "./run-artifact-store";
import { ConnectionVerifyResult, TraceabilityAdapter } from "./contracts";
import { TraceabilityAdapterRegistry } from "./adapter-registry";
import {
  ConnectionIndicator,
  GroupingMode,
  GroupingModeStore,
} from "./traceability-tree-projection";
import { TraceabilityViewProvider } from "./traceability-view-provider";
import { TagDiagnosticsProvider } from "./tag-diagnostics";
import { TagDecorationProvider } from "./tag-decoration";
import { RunResultStore } from "./run-result-store";
import { MappingPageSizeStore, mappingPageSizeStore } from "./mapping-page-size";
import { ProjectScopeStore, projectScopeStore } from "./project-scope";
import { resolveTraceabilityPanelEnabled } from "../core/onboarding";
import { parseXrayRegion } from "../xray/xray-region";
import { normalizeSiteUrl } from "../xray/xray-adapter";
import { featureDiscovery } from "../utils/feature-paths";

const FALLBACK_PROVIDER_ID = "xray";
const CONNECTED_CONTEXT_KEY = "playwrightBddRunner.traceability.connected";
const GROUPING_MODE_KEY = "playwrightBddRunner.traceability.groupingMode";
const ENABLED_CONTEXT_KEY = "playwrightBddRunner.traceability.enabled";

// One watcher per candidate report path (a brace-glob with a slash inside `{}` does not fire
// reliably in a VS Code FileSystemWatcher). A create/change/delete on any of these refreshes the
// badges, including a delete, so stale badges clear when a report is removed.
const REPORT_WATCH_GLOBS = REPORT_CANDIDATES.map((candidate) => `**/${candidate}`);

/**
 * Sibling to ProviderRegistry: owns the traceability panel with the same idempotent
 * reconcile-on-config-change lifecycle. When `traceability.enablePanel` is off the whole subsystem
 * tears down (tree, model, watchers, adapter) with zero residue. Shares nothing with the Steps
 * code. Adapters are built through the injected registry, so a `traceability.provider` change swaps
 * the whole capability stack at runtime without a window reload.
 */
export class TraceabilitySubsystem implements vscode.Disposable {
  private panelAttached = false;
  private model: TraceabilityModel | undefined;
  private tagDiagnostics: TagDiagnosticsProvider | undefined;
  private tagDecorations: TagDecorationProvider | undefined;
  private activeAdapter: TraceabilityAdapter | undefined;
  private activeAdapterId: string | undefined;
  private activeXraySite: string | undefined;
  private watcherDisposables: vscode.Disposable[] = [];
  private evidenceWatcherDisposables: vscode.Disposable[] = [];
  private evidenceWatcherSignature: string | undefined;
  private evidenceWatcherGeneration = 0;
  private adapterSubscriptions: vscode.Disposable[] = [];
  private lastSignature: string | undefined;
  private rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  private rebuildPending = false;
  private rebuildTask: Promise<void> | undefined;
  // Bumped whenever connection state is (re)committed: teardown, rebuild, or a fresh probe. An
  // async probe captures the epoch at entry and only commits if it is still current, so a late
  // resolution (panel already torn down, or a newer probe already landed) discards silently.
  private connectionEpoch = 0;
  private connectionAbort: AbortController | undefined;
  private connectionRefreshActive = false;
  // A connection check is owed: activation was asked for, or the committed state was dropped. Every settings
  // change reconciles, and one that leaves the connection identity alone must not authenticate again.
  private connectionRefreshDue = true;
  private readonly connectionTasks = new Set<Promise<void>>();
  // Mirrors the value last written to the connected context key, so callers that cannot read a context
  // key back (the board's quiet loads) gate on the same verdict the UI does.
  private connectedState = false;
  // The last committed verify state, recomposed with fresh sync staleness on every metadata change
  // so "synced Nm ago" updates without re-running the (network) verify.
  private lastConnection: { state: ConnectionIndicator["state"]; label: string; message: string } | undefined;
  private readonly configChangeDisposable: vscode.Disposable;
  private readonly foldersChangeDisposable: vscode.Disposable;
  private disposed = false;
  private warnedUnknownProvider = false;
  private activationEpoch = 0;
  private activationAbort: AbortController | undefined;
  private reconcileTail: Promise<void> = Promise.resolve();
  private shutdownPromise: Promise<void> | undefined;

  // Forwards the active model's rebuilds (and teardown) to the Coverage Board, which, unlike the
  // tree's data provider, outlives model swaps, so it subscribes to the subsystem rather than to a
  // model instance it would otherwise pin.
  private readonly _onDidChangeSnapshot = new vscode.EventEmitter<void>();
  public readonly onDidChangeSnapshot = this._onDidChangeSnapshot.event;

  /** Debounce window for coalescing bursts of watcher events (overridable in tests). */
  public rebuildDebounceMs = 300;

  private readonly runResultSubscription: vscode.Disposable;

  constructor(
    private readonly config: ExtensionConfig,
    private readonly registry: TraceabilityAdapterRegistry,
    private readonly featureParser: FeatureParser,
    private readonly discoveryManager: TestDiscoveryManager,
    private readonly playwrightJsonParser: PlaywrightJsonParser,
    private readonly runResultStore: RunResultStore,
    private readonly logger: Logger,
    private readonly workspaceState: vscode.Memento,
    private readonly hasTraceabilityTags: () => Promise<boolean> = () => Promise.resolve(false),
    private readonly closeSetupSurface: () => Promise<void> = () => Promise.resolve(),
    private readonly traceabilityView?: TraceabilityViewProvider
  ) {
    this.configChangeDisposable = config.addChangeListener(() => {
      this.reconcile().catch(() => undefined);
    });
    this.foldersChangeDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      this.reconcile().catch(() => undefined);
    });
    // The store outlives model rebuilds and provider swaps, so subscribe once here: a Test Explorer
    // run's fresh badges land without a workspace report on disk (P1 exit criterion).
    this.runResultSubscription = this.runResultStore.onDidChange(() => this.scheduleRebuild());
  }

  public applyCurrent(): Promise<void> {
    this.connectionRefreshDue = true;
    return this.reconcile();
  }

  private reconcile(): Promise<void> {
    if (this.disposed) {return this.reconcileTail;}
    if (this.connectionRefreshActive && !this.connectionMatchesConfig()) {
      this.connectionRefreshActive = false;
      this.connectionRefreshDue = true;
      this.connectionEpoch += 1;
      this.connectionAbort?.abort();
      this.commitConnectedContext(false);
      this.traceabilityView?.setConnected(false);
      this._onDidChangeSnapshot.fire();
    }
    this.activationAbort?.abort();
    const activation = new AbortController();
    this.activationAbort = activation;
    const epoch = ++this.activationEpoch;
    const reconcile = this.reconcileTail.then(async () => {
      if (this.disposed || activation.signal.aborted || epoch !== this.activationEpoch) {return;}
      await this.reconcileTraceabilityPanel(epoch, activation.signal);
    });
    this.reconcileTail = reconcile.catch((error) => {
      if (!activation.signal.aborted) {
        this.logger.warn("Traceability adapter activation failed", { error: String(error) });
      }
    });
    return this.reconcileTail;
  }

  public get traceabilityPanelActive(): boolean {
    return this.panelAttached;
  }

  // The last committed connection verdict, the same one the `connected` context key gates the palette
  // and the view-title sync on. False until the first probe lands, so a machine-initiated load never
  // fires at a tracker nobody has reached yet.
  public get connected(): boolean {
    return this.connectedState && this.connectionMatchesConfig();
  }

  // Flip the tree between the by-test and by-file layouts. The provider persists the choice through
  // the memento-backed store, so a recreated provider restores it. No-op when the panel is off.
  public toggleGrouping(): void {
    if (!this.panelAttached) {return;}
    const grouping = this.groupingStore();
    const next = grouping.get() === "test" ? "file" : "test";
    grouping.set(next);
    this.traceabilityView?.setGrouping(next);
  }

  public focusFilter(): void {
    this.traceabilityView?.focusFilter();
  }
  // Reads/writes the grouping mode in workspaceState. The read coerces any stored value to a valid
  // mode (boundary), defaulting to the by-test layout.
  private groupingStore(): GroupingModeStore {
    return {
      get: (): GroupingMode =>
        (this.workspaceState.get<string>(GROUPING_MODE_KEY) === "file" ? "file" : "test"),
      set: (mode) => {
        Promise.resolve(this.workspaceState.update(GROUPING_MODE_KEY, mode)).catch((error) => {
          this.logger.warn("Persisting the traceability grouping mode failed", { error: String(error) });
        });
      },
    };
  }

  // The board's project scope, persisted per workspace alongside the grouping mode. The board owns when
  // to read and write it; the coercion of a key that has left the known set lives in the store.
  public projectScope(): ProjectScopeStore {
    return projectScopeStore(this.workspaceState, (error) => {
      this.logger.warn("Persisting the board project scope failed", { error: String(error) });
    });
  }

  // The Mapping tab's page size, persisted per workspace alongside the project scope. The coercion of a
  // size the dropdown no longer offers lives in the store.
  public mappingPageSize(): MappingPageSizeStore {
    return mappingPageSizeStore(this.workspaceState, (error) => {
      this.logger.warn("Persisting the board mapping page size failed", { error: String(error) });
    });
  }

  // The linkScenario command reads the live adapter's metadata snapshot from here; the browse-URL
  // adapter the command context holds is a separate instance and is never synced.
  public getActiveAdapter(): TraceabilityAdapter | undefined {
    return this.connectionMatchesConfig() ? this.activeAdapter : undefined;
  }

  // The current joined snapshot (undefined when the panel is off or still building). The batch
  // preflight flow resolves scopes and classifies against it.
  public getSnapshot(): TraceabilitySnapshot | undefined {
    return this.connectionMatchesConfig() ? this.model?.snapshot : undefined;
  }

  // A resolver frozen over the current snapshot's exact source ownership.
  public captureKeyResolver(): ArtifactKeyResolver {
    return artifactKeyResolver(this.getSnapshot());
  }

  // A synchronous, awaitable rebuild; the debounced watcher path can't be awaited, so the preflight
  // `repair` outcome uses this to guarantee the snapshot reflects the just-inserted tag before it
  // re-classifies.
  public async rebuildNow(): Promise<void> {
    await this.runRebuild();
  }

  // Deduped test keys from the offline `@TEST_` tag scan; empty when no model exists (panel off or
  // still building). Feeds the connection test's workspace-derived probes so it never prompts.
  public knownTestKeys(): string[] {
    const seen = new Set<string>();
    for (const link of this.getSnapshot()?.links ?? []) {
      seen.add(link.testKey);
    }
    return [...seen];
  }

  // The projects this workspace's own tags reference. Both test and requirement keys count: a
  // requirements-first workspace tags coverage before it has a single test key, and it must not come up
  // empty. Empty when the grammar derives no project from a key.
  public tagDerivedProjectKeys(): string[] {
    const projectOf = this.getActiveAdapter()?.keyGrammar.projectOf;
    const snapshot = this.getSnapshot();
    if (!projectOf || !snapshot) {
      return [];
    }
    const projects = new Set<string>();
    for (const link of snapshot.links) {
      projects.add(projectOf(link.testKey));
      for (const key of link.reqKeys) {
        projects.add(projectOf(key));
      }
    }
    for (const item of snapshot.untraced) {
      for (const key of item.reqKeys) {
        projects.add(projectOf(key));
      }
    }
    return [...projects];
  }

  // Reads config.traceabilityProvider live so switching the provider re-selects here; an unknown id
  // falls back to Xray and warns once (not once per config-change burst).
  private resolveProviderId(): string | undefined {
    const id = this.config.traceabilityProvider;
    if (this.registry.has(id)) {return id;}
    if (!this.warnedUnknownProvider) {
      this.logger.warn(`Unknown traceability provider "${id}", falling back to "${FALLBACK_PROVIDER_ID}"`);
      this.warnedUnknownProvider = true;
    }
    return this.registry.has(FALLBACK_PROVIDER_ID) ? FALLBACK_PROVIDER_ID : undefined;
  }

  private async reconcileTraceabilityPanel(epoch: number, signal: AbortSignal): Promise<void> {
    try {
      await this.reconcileTraceabilityPanelState(epoch, signal);
    } finally {
      this.reconcileEvidenceWatcher();
    }
  }

  private async reconcileTraceabilityPanelState(epoch: number, signal: AbortSignal): Promise<void> {
    const enabled = await this.resolvePanelEnabled();
    if (this.disposed || signal.aborted || epoch !== this.activationEpoch) {return;}
    if (!enabled) {
      await this.commitEnabledContext(false);
      await this.closeSetupSurface();
      await this.teardown();
      return;
    }
    const id = this.resolveProviderId();
    if (!id) {
      await this.teardown();
      await this.commitEnabledContext(false);
      return;
    }
    // Compute the signature against the still-active adapter when the id is unchanged, so an
    // unrelated config edit doesn't force a throwaway adapter construction. A changed id always
    // rebuilds.
    const signature =
      this.activeAdapter && this.activeAdapterId === id
        ? this.signature(id, this.activeAdapter)
        : undefined;
    if (this.panelAttached && signature !== undefined && this.lastSignature === signature) {
      await this.commitEnabledContext(true);
      if (this.connectionRefreshDue) {
        this.connectionRefreshActive = true;
        this.queueConnectionRefresh();
      } else {
        this.commitConnectionIndicator();
      }
      return;
    }
    // A changed signature (provider swap, prefix, or pattern) rebuilds the whole panel so the new
    // adapter's model, capabilities, label, and watchers all take effect without a window reload.
    await this.commitEnabledContext(false);
    await this.teardown();
    if (this.disposed || signal.aborted || epoch !== this.activationEpoch) {return;}
    const xraySite = this.xraySite(id);
    const adapter = await this.registry.activate(
      id,
      { config: this.config, logger: this.logger },
      signal
    );
    if (!adapter) {
      await this.commitEnabledContext(false);
      return;
    }
    if (this.disposed || signal.aborted || epoch !== this.activationEpoch || xraySite !== this.xraySite(id)) {
      await adapter.dispose?.();
      return;
    }
    try {
      this.activeAdapter = adapter;
      this.activeAdapterId = id;
      this.activeXraySite = xraySite;
      const model = new TraceabilityModel(
        this.featureParser,
        this.discoveryManager,
        this.playwrightJsonParser,
        adapter,
        this.runResultStore,
        this.logger
      );
      this.model = model;
      this.adapterSubscriptions.push(model.onDidChange(() => this._onDidChangeSnapshot.fire()));
      this.traceabilityView?.attach(model, adapter.label, this.groupingStore().get(), adapter.organization);
      this.panelAttached = true;
      // Grammar-driven tag diagnostics are offline (no connection needed) and rebuild with the panel
      // on any prefix/provider change, so they always lint against the active adapter's grammar.
      this.tagDiagnostics = new TagDiagnosticsProvider(adapter.keyGrammar);
      this.tagDiagnostics.start();
      // The tag-line decoration is gated and grammar-sourced the same way, so it lives and dies with
      // the panel and always washes the active provider's prefixes.
      this.tagDecorations = new TagDecorationProvider(adapter.keyGrammar);
      this.tagDecorations.start();
      if (adapter.connection) {
        this.adapterSubscriptions.push(
          adapter.connection.onDidChange(() => this.queueConnectionRefresh())
        );
      }
      if (adapter.metadata) {
        this.adapterSubscriptions.push(
          adapter.metadata.onDidChange(() => {
            this.scheduleRebuild();
            // Recompose the status row's "synced Nm ago" off the new snapshot, no re-verify.
            this.commitConnectionIndicator();
          })
        );
      }
      this.setupWatchers();
      this.lastSignature = this.signature(id, adapter);
      this.connectionRefreshActive = true;
      this.scheduleRebuild();
      this.queueConnectionRefresh();
      await this.commitEnabledContext(true);
      this.logger.info("Traceability panel enabled");
    } catch (error) {
      await this.teardown();
      await this.commitEnabledContext(false);
      throw error;
    }
  }

  private queueConnectionRefresh(): void {
    if (!this.connectionRefreshActive || this.disposed) {return;}
    this.connectionRefreshDue = false;
    const task = this.refreshConnectionState();
    this.connectionTasks.add(task);
    task.then(
      () => this.connectionTasks.delete(task),
      (error) => {
        this.connectionTasks.delete(task);
        this.logger.warn("Traceability connection refresh failed", { error: String(error) });
      }
    );
  }

  // Connection state is async (a credential-store read), so context key, tree gating, and the
  // connected indicator all update here off the same probe. An adapter with no connection capability
  // is treated as always available (offline tag-only view). The epoch captured at entry is the
  // newest, so any older in-flight probe discards when it resolves.
  private async refreshConnectionState(): Promise<void> {
    const epoch = ++this.connectionEpoch;
    this.connectionAbort?.abort();
    const controller = new AbortController();
    this.connectionAbort = controller;
    if (this.disposed) {
      return;
    }
    const connection = this.activeAdapter?.connection;
    const connected = connection ? await connection.isConnected() : true;
    if (this.disposed || epoch !== this.connectionEpoch) {
      return;
    }
    this.commitConnectedContext(connected);
    this.traceabilityView?.setConnected(connected);

    if (!connected || !connection?.verify) {
      this.lastConnection = undefined;
      this.traceabilityView?.setConnectionIndicator(undefined);
      return;
    }
    const project = this.defaultProjectKey();
    this.traceabilityView?.setConnectionIndicator({
      state: "checking",
      label: connection.label,
      message: "Checking connection…",
      ...(project ? { defaultProject: project } : {}),
    });
    let result: ConnectionVerifyResult;
    try {
      result = await connection.verify(controller.signal);
    } catch (error) {
      result = { status: "unreachable", message: errMsg(error) };
    }
    if (this.disposed || epoch !== this.connectionEpoch) {
      return;
    }
    if (this.connectionAbort === controller) {this.connectionAbort = undefined;}
    this.lastConnection = { state: result.status, label: connection.label, message: result.message };
    this.commitConnectionIndicator();
  }

  // Composes the status row from the last verify plus the current metadata staleness (§7). Sync
  // info is omitted until the first sync produces a `syncedAt`, so a connection with no metadata
  // capability commits the bare `{state, label, message}` row.
  private commitConnectionIndicator(): void {
    if (!this.panelAttached || !this.lastConnection || !this.connectionMatchesConfig()) {
      return;
    }
    let snapshot: ReturnType<NonNullable<TraceabilityAdapter["metadata"]>["snapshot"]> | undefined;
    try {
      snapshot = this.activeAdapter?.metadata?.snapshot();
    } catch (error) {
      this.logger.warn("Traceability metadata snapshot was rejected", { error: String(error) });
    }
    const indicator: ConnectionIndicator = { ...this.lastConnection };
    if (snapshot?.syncedAt !== undefined) {
      indicator.sync = { syncedAt: snapshot.syncedAt, stale: snapshot.stale };
    }
    const project = this.defaultProjectKey();
    if (project) {
      indicator.defaultProject = project;
    }
    this.traceabilityView?.setConnectionIndicator(indicator);
  }

  // The configured default project, or undefined when unset. Undefined-safe so a hand-
  // built config fake that omits the getter never throws here.
  private defaultProjectKey(): string | undefined {
    return this.config.xrayDefaultProjectKey || undefined;
  }

  private commitConnectedContext(connected: boolean): void {
    this.connectedState = connected;
    Promise.resolve(
      vscode.commands.executeCommand("setContext", CONNECTED_CONTEXT_KEY, connected)
    ).catch((error) => {
      this.logger.warn("Traceability connection context update failed", { error: String(error) });
    });
  }

  private xraySite(id: string | undefined): string | undefined {
    return id === "xray" ? normalizeSiteUrl(this.config.xraySiteUrl) : undefined;
  }

  private connectionMatchesConfig(): boolean {
    return this.activeXraySite === this.xraySite(this.activeAdapterId);
  }

  // The live Xray client and cache belong to the site and region captured at activation.
  private signature(id: string, adapter: TraceabilityAdapter): string {
    return [
      id,
      featureDiscovery(this.config.testFilePattern).key,
      adapter.keyGrammar.testPrefix,
      adapter.keyGrammar.reqPrefix,
      id === "xray" ? parseXrayRegion(this.config.xrayApiRegion) : "",
      this.xraySite(id) ?? "",
    ].join("|");
  }

  // The debounced, serialized rebuild request, and the only one a machine-driven trigger should use: a
  // settings edit commits per keystroke, and `rebuildNow` would launch a full discovery for each.
  public scheduleRebuild(): void {
    if (this.disposed || !this.model || !this.panelAttached) {return;}
    if (this.rebuildTimer) {clearTimeout(this.rebuildTimer);}
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = undefined;
      this.runRebuild().catch((error) => {
        this.logger.warn("Traceability rebuild failed", { error: String(error) });
      });
    }, this.rebuildDebounceMs);
  }

  // Serialize rebuilds: at most one in flight with a single pending re-run. Because each rebuild is
  // awaited before the next starts, the final snapshot is always the newest; a stale run can never
  // overwrite a fresher one.
  private async runRebuild(): Promise<void> {
    if (this.rebuildTask) {
      this.rebuildPending = true;
      return this.rebuildTask;
    }
    const task = (async () => {
      do {
        this.rebuildPending = false;
        if (this.disposed || !this.model) {return;}
        await this.model.rebuild();
      } while (this.rebuildPending && !this.disposed);
    })().finally(() => {
      if (this.rebuildTask === task) {this.rebuildTask = undefined;}
    });
    this.rebuildTask = task;
    return task;
  }

  private setupWatchers(): void {
    const rebuild = (): void => this.scheduleRebuild();
    this.watcherDisposables.push(featureDiscovery(this.config.testFilePattern).watch(rebuild));
    for (const glob of REPORT_WATCH_GLOBS) {
      const reportWatcher = vscode.workspace.createFileSystemWatcher(glob);
      this.watcherDisposables.push(
        reportWatcher,
        reportWatcher.onDidCreate(rebuild),
        reportWatcher.onDidChange(rebuild),
        reportWatcher.onDidDelete(rebuild)
      );
    }
  }

  private reconcileEvidenceWatcher(): void {
    const supportsEvidence = "traceabilityPanelPreference" in
      (this.config as unknown as Record<string, unknown>);
    const shouldWatch = !this.disposed && supportsEvidence &&
      this.config.traceabilityPanelPreference === undefined &&
      !this.config.hasExplicitXrayConfiguration &&
      !this.panelAttached;
    const discovery = shouldWatch ? featureDiscovery(this.config.testFilePattern) : undefined;
    const signature = discovery
      ? [
          discovery.key,
          this.config.traceabilityTestTagPrefix,
          this.config.traceabilityReqTagPrefix,
        ].join("|")
      : undefined;
    if (signature === this.evidenceWatcherSignature) {return;}
    this.disposeEvidenceWatcher();
    if (!discovery) {return;}

    const generation = this.evidenceWatcherGeneration;
    const reconcile = (): void => {
      if (this.disposed || this.panelAttached || generation !== this.evidenceWatcherGeneration) {return;}
      this.applyCurrent().catch(() => undefined);
    };
    this.evidenceWatcherDisposables.push(discovery.watch(reconcile));
    this.evidenceWatcherSignature = signature;
  }

  private disposeEvidenceWatcher(): void {
    this.evidenceWatcherGeneration += 1;
    for (const disposable of this.evidenceWatcherDisposables) {disposable.dispose();}
    this.evidenceWatcherDisposables = [];
    this.evidenceWatcherSignature = undefined;
  }

  private async teardown(): Promise<void> {
    this.connectionRefreshActive = false;
    if (this.rebuildTimer) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = undefined;
    }
    this.rebuildPending = false;
    this.connectionEpoch += 1;
    this.connectionAbort?.abort();
    this.connectionAbort = undefined;
    for (const d of this.adapterSubscriptions) {d.dispose();}
    this.adapterSubscriptions = [];
    for (const d of this.watcherDisposables) {d.dispose();}
    this.watcherDisposables = [];
    const model = this.model;
    this.model = undefined;
    const adapter = this.activeAdapter;
    this.activeAdapter = undefined;
    this.activeAdapterId = undefined;
    this.activeXraySite = undefined;
    await Promise.allSettled([
      this.rebuildTask,
      ...this.connectionTasks,
    ]);
    this.panelAttached = false;
    this.traceabilityView?.detach();
    this.tagDiagnostics?.dispose();
    this.tagDiagnostics = undefined;
    this.tagDecorations?.dispose();
    this.tagDecorations = undefined;
    model?.dispose();
    if (adapter?.dispose) {
      try {
        await adapter.dispose();
      } catch (error) {
        this.logger.warn("Traceability adapter disposal failed", { error: String(error) });
      }
    }
    this.lastConnection = undefined;
    this.lastSignature = undefined;
    // Bump before committing so an in-flight probe captured under the old epoch can't overwrite
    // this false with a stale true when it later resolves.
    this.commitConnectedContext(false);
    // An open board reads getSnapshot() (now undefined); signal it so it clears rather than holding
    // the torn-down model's last view.
    this._onDidChangeSnapshot.fire();
  }

  public shutdown(): Promise<void> {
    if (this.shutdownPromise) {return this.shutdownPromise;}
    this.disposed = true;
    this.activationAbort?.abort();
    this.activationAbort = undefined;
    this.configChangeDisposable.dispose();
    this.foldersChangeDisposable.dispose();
    this.runResultSubscription.dispose();
    this.disposeEvidenceWatcher();
    this.shutdownPromise = this.reconcileTail.then(async () => {
      await this.commitEnabledContext(false);
      await this.closeSetupSurface();
      await this.teardown();
      this._onDidChangeSnapshot.dispose();
      // The discovery manager is handed to this subsystem for its exclusive use.
      this.discoveryManager.dispose();
    });
    return this.shutdownPromise;
  }

  public dispose(): void {
    this.shutdown().catch((error) => {
      this.logger.warn("Traceability subsystem shutdown failed", { error: String(error) });
    });
  }

  private async resolvePanelEnabled(): Promise<boolean> {
    // Older test doubles predate evidence-based defaults; their boolean remains the whole policy.
    const supportsEvidence = "traceabilityPanelPreference" in
      (this.config as unknown as Record<string, unknown>);
    if (!supportsEvidence) {
      return this.config.enableTraceabilityPanel;
    }
    this.reconcileEvidenceWatcher();
    const explicit = this.config.traceabilityPanelPreference;
    if (explicit !== undefined) {
      return explicit;
    }
    if (this.config.hasExplicitXrayConfiguration) {
      return true;
    }
    let tagged = false;
    try {
      tagged = await this.hasTraceabilityTags();
    } catch (error) {
      this.logger.warn("Traceability tag evidence scan failed", { error: String(error) });
    }
    return resolveTraceabilityPanelEnabled({
      explicit,
      configured: false,
      tagged,
    });
  }

  private async commitEnabledContext(enabled: boolean): Promise<void> {
    try {
      await vscode.commands.executeCommand("setContext", ENABLED_CONTEXT_KEY, enabled);
    } catch (error) {
      this.logger.warn("Traceability enabled context update failed", { error: String(error) });
    }
  }
}
