import * as vscode from "vscode";
import { Logger } from "./utils/logger";
import { SupportDiagnostics } from "./core/support-diagnostics";
import { PlaywrightBddTestProvider } from "./test-providers/playwright-bdd-test-provider";
import { CommandManager } from "./commands/command-manager";
import { ExtensionConfig, migrateFeaturePatternSettings } from "./core/extension-config";
import { FeatureParser } from "./parsers/feature-parser";
import { PlaywrightBddExtensionContext, Scenario } from "./types";
import { TestExecutor, ShellRunner } from "./core/test-executor";
import { TestDiscoveryManager } from "./core/test-discovery-manager";
import { TestOrganizationManager } from "./core/test-organization";
import { PlaywrightJsonParser } from "./utils/playwright-json-parser";
import { CommandBuilder } from "./core/command-builder";
import { ProviderRegistry } from "./core/provider-registry";
import { TraceabilitySubsystem } from "./traceability/traceability-subsystem";
import { RunResultStore } from "./traceability/run-result-store";
import { RunArtifactStore, observeRunCaptures } from "./traceability/run-artifact-store";
import { DefectHistory } from "./defects/defect-history";
import { readDefectCases } from "./defects/defect-cases";
import { trackingScope } from "./defects/defect-tracking-scope";
import { DefectsPanel } from "./defects/defects-panel";
import { ProjectPanel } from "./stories/project-panel";
import { StoryPanel } from "./stories/story-panel";
import { discoveredScenarios } from "./framework-map/focus";
import { FrameworkMapPanel } from "./framework-map/panel";
import { ObservationImportStore } from "./impact-analysis/observation-import-store";
import { WorkspaceOverview } from "./workspace-overview/workspace-overview";
import { StandardPlaywrightDiscovery } from "./test-providers/standard-playwright-discovery";
import { StandardPlaywrightResults } from "./test-providers/standard-playwright-results";
import { ConnectionsPanel } from "./connections/connections-panel";
import { TestInsights } from "./test-insights/panel";
import { TraceabilityAdapterRegistry } from "./traceability/adapter-registry";
import { createInMemoryAdapterFactory } from "./traceability/in-memory-adapter";
import { createXrayAdapterFactory, XrayPublishSupport } from "./xray/xray-adapter-factory";
import { makeFeatureStepResolver } from "./xray/feature-step-resolver";
import { PublishLedger } from "./traceability/publish-ledger";
import { probeXrayConnection } from "./xray/xray-connection-test";
import { XrayCredentialStore } from "./xray/xray-credential-store";
import { PROMPTED_STATE_KEY } from "./commands/prompt-worker-count";
import { StatusBar } from "./ui/status-bar";
import { LegacyDirectExecutionGateway } from "./core/execution-gateway";
import { ExecutionAdmission, FileAdmissionStore } from "./core/execution-admission";
import { errMsg } from "./utils/text";
import { WorkspaceTrust } from "./core/workspace-trust";
import {
  CORE_SCHEMA_PROFILE,
  developmentHostEngine,
  ExecutionSelectionOwner,
  LEGACY_SCHEMA_PROFILE,
  SelectedExecutionGateway,
} from "./core/execution-engine";
import { UnavailableCoreExecutionGateway } from "./core/core-client";
import {
  executionStorageRoot,
  ExecutionNamespaceMigration,
  CompatibleAdmissionStore,
  NamespacedStateStore,
} from "./core/execution-namespace";
import type { ExecutionEngine, ExecutionIdentity } from "./core/run-contracts";
import { LegacyExecutionDiscovery } from "./core/legacy-discovery";
import { LegacyArtifactGateway } from "./ui/legacy-artifact-gateway";
import { SelectedArtifactCatalog, type ExecutionArtifactCatalog } from "./ui/execution-artifacts";
import { XrayAdapter } from "./xray/xray-adapter";
import { XraySetupPanel } from "./xray/xray-setup-panel";
import {
  TRACEABILITY_VIEW_ID,
  TraceabilityViewProvider,
  type TraceabilityClientSignal,
} from "./traceability/traceability-view-provider";

let testProvider: PlaywrightBddTestProvider | undefined;
let commandManager: CommandManager | undefined;
let disposeTestExecutor: (() => Promise<void>) | undefined;
let isActivated = false;
let testController: vscode.TestController | undefined;
let providerRegistry: ProviderRegistry | undefined;
let traceabilitySubsystem: TraceabilitySubsystem | undefined;
let traceabilityViewProvider: TraceabilityViewProvider | undefined;
let activationLogger: Logger | undefined;
let workspaceTrust: WorkspaceTrust | undefined;
let disposeWorkspaceTrust: (() => Promise<void>) | undefined;
let disposeExecutionGateway: (() => Promise<void>) | undefined;
let runArtifactCatalog: SelectedArtifactCatalog | undefined;
let activeDefectsPanel: DefectsPanel | undefined;
let activeTestInsights: TestInsights | undefined;

/**
 * Test-only API surface. Not a public contract for other extensions.
 * @internal
 */
export interface ExtensionApi {
  readonly testProvider:
    | {
        readonly testIdToScenarioMap: ReadonlyMap<string, Scenario>;
        readonly registeredRunProfiles: readonly vscode.TestRunProfile[];
        readonly commandBuilder: CommandBuilder;
        /** @internal — integration-test hooks for the run→status path. */
        getFeatureItem(filePath: string): vscode.TestItem | undefined;
        getRootTestItem(id: string): vscode.TestItem | undefined;
        getItemStatus(id: string): "started" | "passed" | "failed" | undefined;
        overrideShellRunner(runner: ShellRunner): void;
        restoreShellRunner(): void;
      }
    | undefined;
  /** @internal */
  readonly providerRegistry:
    | {
        readonly codeLensActive: boolean;
        readonly definitionActive: boolean;
        readonly diagnosticsActive: boolean;
        readonly completionActive: boolean;
        readonly tagCompletionActive: boolean;
        readonly hoverActive: boolean;
        readonly stepReferencesActive: boolean;
        readonly stepUsageIndexActive: boolean;
        readonly usageCodeLensActive: boolean;
        readonly unusedStepDiagnosticsActive: boolean;
        readonly literalPromotionActive: boolean;
        readonly tableFormattingActive: boolean;
        readonly outlineActive: boolean;
        readonly bddgenDiagnosticsActive: boolean;
        readonly stepsPanelActive: boolean;
        readonly stepPaths: readonly string[];
      }
    | undefined;
  /** @internal */
  readonly traceabilitySubsystem:
    | {
        readonly traceabilityPanelActive: boolean;
        applyCurrent(): Promise<void>;
      }
    | undefined;
  /** @internal */
  readonly traceabilityView:
    | {
        readonly clientReady: boolean;
        readonly acknowledgedFocusCount: number;
        readonly currentProjection: { readonly state: "ready" | "disconnected" | "empty" | "untrusted"; readonly total: number; readonly labels: readonly string[] };
        readonly onDidReceiveClientSignal: vscode.Event<TraceabilityClientSignal>;
      }
    | undefined;
  /** @internal — the sealed run artifacts the publish flow would offer. */
  readonly runArtifacts: Pick<ExecutionArtifactCatalog, "list" | "onDidChange"> | undefined;
  /** @internal */
  seedParallelProfilePrompted(value: boolean): Promise<void>;
}

function buildApi(
  provider: PlaywrightBddTestProvider | undefined,
  registry: ProviderRegistry | undefined,
  traceability: TraceabilitySubsystem | undefined,
  traceabilityView: TraceabilityViewProvider | undefined,
  artifacts: ExecutionArtifactCatalog | undefined,
  workspaceState: vscode.Memento | undefined
): ExtensionApi {
  const seedParallelProfilePrompted = async (value: boolean): Promise<void> => {
    if (!workspaceState) { return; }
    await workspaceState.update(PROMPTED_STATE_KEY, value);
  };
  const registryApi = registry
    ? {
        get codeLensActive() { return registry.codeLensActive; },
        get definitionActive() { return registry.definitionActive; },
        get diagnosticsActive() { return registry.diagnosticsActive; },
        get completionActive() { return registry.completionActive; },
        get tagCompletionActive() { return registry.tagCompletionActive; },
        get hoverActive() { return registry.hoverActive; },
        get stepReferencesActive() { return registry.stepReferencesActive; },
        get stepUsageIndexActive() { return registry.stepUsageIndexActive; },
        get usageCodeLensActive() { return registry.usageCodeLensActive; },
        get unusedStepDiagnosticsActive() { return registry.unusedStepDiagnosticsActive; },
        get literalPromotionActive() { return registry.literalPromotionActive; },
        get tableFormattingActive() { return registry.tableFormattingActive; },
        get outlineActive() { return registry.outlineActive; },
        get bddgenDiagnosticsActive() { return registry.bddgenDiagnosticsActive; },
        get stepsPanelActive() { return registry.stepsPanelActive; },
        get stepPaths() { return registry.stepPaths; },
      }
    : undefined;
  const traceabilityApi = traceability
    ? {
        get traceabilityPanelActive() { return traceability.traceabilityPanelActive; },
        applyCurrent: () => traceability.applyCurrent(),
      }
    : undefined;
  const runArtifactsApi = artifacts
    ? {
        list: () => artifacts.list(),
        onDidChange: artifacts.onDidChange,
      }
    : undefined;
  const traceabilityViewApi = traceabilityView
    ? {
        get clientReady() { return traceabilityView.clientReady; },
        get acknowledgedFocusCount() { return traceabilityView.acknowledgedFocusCount; },
        get currentProjection() { return traceabilityView.currentProjection; },
        onDidReceiveClientSignal: traceabilityView.onDidReceiveClientSignal,
      }
    : undefined;
  if (!provider) {
    return {
      testProvider: undefined,
      providerRegistry: registryApi,
      traceabilitySubsystem: traceabilityApi,
      traceabilityView: traceabilityViewApi,
      runArtifacts: runArtifactsApi,
      seedParallelProfilePrompted,
    };
  }
  return {
    testProvider: {
      get testIdToScenarioMap() { return provider.testIdToScenarioMap; },
      get registeredRunProfiles() { return provider.registeredRunProfiles; },
      get commandBuilder() { return provider.commandBuilder; },
      getFeatureItem: (filePath: string) => provider.getDiscoveredTests().get(filePath),
      getRootTestItem: (id: string) => provider.getRootTestItem(id),
      getItemStatus: (id: string) => provider.getItemStatus(id),
      overrideShellRunner: (runner: ShellRunner) => provider.overrideShellRunner(runner),
      restoreShellRunner: () => provider.restoreShellRunner(),
    },
    providerRegistry: registryApi,
    traceabilitySubsystem: traceabilityApi,
    traceabilityView: traceabilityViewApi,
    runArtifacts: runArtifactsApi,
    seedParallelProfilePrompted,
  };
}

// VS Code also disposes subscriptions immediately after calling deactivate.
function ownDisposal(context: vscode.ExtensionContext, owner: { dispose(): Promise<void> }): () => Promise<void> {
  let closing: Promise<void> | undefined;
  const dispose = (): Promise<void> => closing ??= (async () => {await owner.dispose();})();
  context.subscriptions.push({ dispose: () => dispose().catch(() => undefined) });
  return dispose;
}

export async function activate(context: vscode.ExtensionContext): Promise<ExtensionApi> {
  const activationStartedAt = Date.now();

  if (isActivated) {
    activationLogger?.warn("Extension already activated, skipping duplicate activation");
    return buildApi(testProvider, providerRegistry, traceabilitySubsystem, traceabilityViewProvider, runArtifactCatalog, context.workspaceState);
  }

  const diagnostics = new SupportDiagnostics();
  context.subscriptions.push(diagnostics);
  const logger = Logger.create(undefined, undefined, diagnostics);
  activationLogger = logger;
  await migrateFeaturePatternSettings(context.subscriptions);
  const config = ExtensionConfig.create();
  context.subscriptions.push(config);
  const featureParser = FeatureParser.create(logger);
  const discoveryManager = TestDiscoveryManager.create(logger, config);
  const commandBuilder = CommandBuilder.create(config, logger);
  const testExecutor = TestExecutor.create(
    undefined,
    undefined,
    undefined,
    config,
    logger,
    PlaywrightJsonParser.create(logger)
  );
  disposeTestExecutor = ownDisposal(context, testExecutor);
  workspaceTrust = new WorkspaceTrust(() => vscode.workspace.isTrusted);
  disposeWorkspaceTrust = ownDisposal(context, workspaceTrust);

  providerRegistry = new ProviderRegistry(config, featureParser, logger);
  context.subscriptions.push(providerRegistry);

  const credentialStore = new XrayCredentialStore(context.secrets, workspaceTrust);
  context.subscriptions.push(credentialStore);
  // One session-scoped store shared by the run seams (test executor + debug path) and the panel, so
  // Test Explorer run/debug outcomes feed live badges (§3.5).
  const runResultStore = new RunResultStore();
  context.subscriptions.push(runResultStore);
  const legacyIdentity: ExecutionIdentity = Object.freeze({
    engine: "legacy-direct",
    schemaProfile: LEGACY_SCHEMA_PROFILE,
  });
  const coreIdentity: ExecutionIdentity = Object.freeze({
    engine: "core-client",
    schemaProfile: CORE_SCHEMA_PROFILE,
  });
  const namespaceMigration = new ExecutionNamespaceMigration(context.workspaceState, legacyIdentity);
  const artifactStateKey = "specwright.runArtifacts";
  let legacyArtifactKey: string | undefined;
  try {
    await namespaceMigration.stateKeys([artifactStateKey]);
  } catch {
    logger.error("Execution namespace migration failed");
    legacyArtifactKey = artifactStateKey;
  }
  const defectsEnvironment = (root: string | undefined): string =>
    (root ? ExtensionConfig.create(vscode.workspace.getConfiguration("playwrightBddRunner", vscode.Uri.file(root)), false)
      .defectsEnvironment : config.defectsEnvironment);
  const defectHistory = new DefectHistory(context.workspaceState, featureParser, defectsEnvironment, {
      suite: () => trackingScope(config.defectsSuiteId, config.defectsProjects)?.suite,
      cases: (abort) => workspaceTrust?.run((signal) => readDefectCases(featureParser, signal), abort) ?? Promise.resolve(undefined),
    },
  );
  activeTestInsights = new TestInsights(context, config, defectHistory, logger, defectsEnvironment, workspaceTrust);
  context.subscriptions.push(activeTestInsights);
  // The publishable sibling of the badge store, fed at the same seams and persisted within the
  // selected engine and schema profile so preview engines cannot consume legacy artifacts.
  const runArtifactStore = new RunArtifactStore(
    new NamespacedStateStore(context.workspaceState, legacyIdentity, legacyArtifactKey),
    logger,
    observeRunCaptures(logger, { Defects: defectHistory, "Test Insights": activeTestInsights.capture })
  );
  const namespacedAdmission = FileAdmissionStore.create(
    executionStorageRoot(context.globalStorageUri.fsPath, legacyIdentity)
  );
  const legacyAdmission = FileAdmissionStore.create(context.globalStorageUri.fsPath);
  const executionAdmission = new ExecutionAdmission(new CompatibleAdmissionStore(
    namespacedAdmission,
    legacyAdmission
  ), { logger });
  try {
    await executionAdmission.recover();
  } catch (error) {
    logger.error(`Execution admission recovery failed: ${errMsg(error)}`);
  }
  const legacyGateway = new LegacyDirectExecutionGateway(
    testExecutor,
    featureParser,
    workspaceTrust,
    executionAdmission,
    legacyIdentity,
    new LegacyExecutionDiscovery(discoveryManager, featureParser)
  );
  const selectedDevelopmentEngine = (): ExecutionEngine | undefined => {
    return developmentHostEngine(
      context.extensionMode === vscode.ExtensionMode.Development,
      process.env["SPECWRIGHT_EXECUTION_ENGINE"]
    );
  };
  const executionSelection = new ExecutionSelectionOwner({
    developmentHostEnvironment: selectedDevelopmentEngine,
  });
  let standardPlaywright: StandardPlaywrightDiscovery | undefined;
  const executionGateway = new SelectedExecutionGateway(
    executionSelection,
    {
      "legacy-direct": new LegacyArtifactGateway(
        legacyGateway,
        runArtifactStore,
        logger,
        testExecutor,
        () => traceabilitySubsystem?.getSnapshot()?.links.map((link) => link.scenario) ?? []
      ),
      "core-client": new UnavailableCoreExecutionGateway(coreIdentity),
    },
    () => standardPlaywright?.ownsWorkspace === true
  );
  const artifactCatalog = new SelectedArtifactCatalog(executionSelection, new Map([
    [`${legacyIdentity.engine}:${legacyIdentity.schemaProfile}`, runArtifactStore],
  ]));
  runArtifactCatalog = artifactCatalog;
  context.subscriptions.push(artifactCatalog);
  disposeExecutionGateway = ownDisposal(context, executionGateway);
  const defects = new DefectsPanel(context, defectHistory, credentialStore, workspaceTrust, config, logger,
    (signal) => readDefectCases(featureParser, signal), {
      gateway: executionGateway,
      environment: (file) => defectsEnvironment(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath).trim().slice(0, 160) || undefined,
    });
  activeDefectsPanel = defects;
  context.subscriptions.push(defectHistory, defects);
  // The publish idempotency ledger (last few publishes, current-site scoped) — persisted alongside
  // the artifacts so the "already published" banner survives a reload.
  const publishLedger = new PublishLedger(context.workspaceState, logger);
  try {
    await publishLedger.ready();
  } catch {
    logger.error("Publish ledger recovery failed");
  }
  const traceabilityRegistry = new TraceabilityAdapterRegistry();
  // The setup panel and live adapter have independent cancellation owners. Keep their probes
  // independent so either lifecycle can abort and drain its own request without pinning the other.
  const probe = probeXrayConnection;
  const publishSupport: XrayPublishSupport = {
    createStepResolver: () => makeFeatureStepResolver(featureParser),
    workspaceRootFor: (filePath) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))?.uri.fsPath,
  };
  const xrayFactory = createXrayAdapterFactory(
    credentialStore,
    probe,
    context.globalState,
    publishSupport,
    workspaceTrust
  );
  traceabilityRegistry.register(xrayFactory);
  // Not in the public settings enum — resolved only from a hand-typed `traceability.provider`
  // value so the contract-test adapter can be driven in a dev window.
  traceabilityRegistry.register(createInMemoryAdapterFactory({
    connected: context.extensionMode !== vscode.ExtensionMode.Production,
  }));
  traceabilityViewProvider = new TraceabilityViewProvider(
    vscode.Uri.joinPath(context.extensionUri, "dist"),
    logger
  );
  const traceabilityView = traceabilityViewProvider;
  traceabilityView.setTrusted(vscode.workspace.isTrusted);
  context.subscriptions.push(
    traceabilityView,
    vscode.window.registerWebviewViewProvider(TRACEABILITY_VIEW_ID, traceabilityView, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  traceabilitySubsystem = new TraceabilitySubsystem(
    config,
    traceabilityRegistry,
    featureParser,
    TestDiscoveryManager.create(logger, config),
    PlaywrightJsonParser.create(logger),
    runResultStore,
    logger,
    context.workspaceState,
    () => providerRegistry?.hasTraceabilityTags() ?? Promise.resolve(false),
    () => XraySetupPanel.close(),
    traceabilityView
  );
  context.subscriptions.push(traceabilitySubsystem);
  // Thread scenario→testKey from the snapshot into every artifact capture (Test Explorer runs
  // included), so a mapped scenario's result carries its key for publishing.
  // The factory is invoked per batch, freezing one snapshot for the whole artifact.
  const subsystemForKeys = traceabilitySubsystem;
  runArtifactStore.setKeyResolver(() => subsystemForKeys.captureKeyResolver());

  // Commands need only offline grammar and browse URLs when the panel is off. The live adapter and
  // all of its subscriptions belong exclusively to TraceabilitySubsystem's reversible lifecycle.
  const traceabilityAdapter = new XrayAdapter(config);
  const connections = new ConnectionsPanel(
    context,
    config,
    credentialStore,
    workspaceTrust,
    logger,
    probe,
    () => traceabilitySubsystem?.knownTestKeys() ?? [],
    () => traceabilitySubsystem?.getActiveAdapter(),
    traceabilitySubsystem.onDidChangeSnapshot,
  );
  context.subscriptions.push(connections);
  providerRegistry.setConnections(connections);

  const sharedContext: PlaywrightBddExtensionContext = {
    logger,
    config,
    testExecutor,
    executionGateway,
    discoveryManager,
    organizationManager: TestOrganizationManager.create(logger),
    featureParser,
    playwrightJsonParser: PlaywrightJsonParser.create(logger),
    commandBuilder,
    workspaceTrust,
    attachmentSpoolRoot: context.storageUri?.fsPath,
    extensionUri: context.extensionUri,
    defects,
    testInsights: activeTestInsights,
    connections,
    bddgenDiagnostics: providerRegistry.bddgenDiagnostics,
    traceabilityAdapter,
    runResultStore,
    runArtifactStore: artifactCatalog,
    ...(context.storageUri?.scheme === "file" && { observationImports: new ObservationImportStore(context.storageUri.fsPath) }),
  };

  testExecutor.setContext(sharedContext);

  logger.info("🚀 Specwright is activating");

  try {
    if (!config.isValid()) {
      const errors = config.getValidationErrors();
      logger.warn("Configuration validation failed during activation", { errors });
      vscode.window.showWarningMessage(
        `Specwright configuration has issues: ${errors.join(", ")}`
      );
    }

    const controllerId = "playwrightBddRunner";
    testController = vscode.tests.createTestController(controllerId, "Specwright Tests");
    context.subscriptions.push(testController);

    testProvider = PlaywrightBddTestProvider.create(
      testController,
      sharedContext,
      context.workspaceState,
      () => executionSelection.begin().engine === "legacy-direct"
    );
    context.subscriptions.push(testProvider);

    const mapController = testController;
    const mapProvider = testProvider;
    const frameworkMap = new FrameworkMapPanel(context, config, featureParser, workspaceTrust,
      (folder) => (mapProvider.needsDiscoveryRefresh ? undefined : discoveredScenarios(folder, mapController, mapProvider)),
      () => mapProvider.overviewSnapshot(), logger);
    context.subscriptions.push(frameworkMap);
    sharedContext.frameworkMap = frameworkMap;
    standardPlaywright = new StandardPlaywrightDiscovery(
      executionGateway, workspaceTrust, executionAdmission, vscode.Uri.joinPath(context.extensionUri, "dist").fsPath, logger,
      new StandardPlaywrightResults(defectHistory, activeTestInsights, defectsEnvironment, logger),
    );
    sharedContext.standardPlaywright = standardPlaywright;
    const overview = new WorkspaceOverview(testProvider, providerRegistry, activeTestInsights, defectHistory);
    context.subscriptions.push(standardPlaywright, overview);
    sharedContext.overview = overview;
    const stories = new StoryPanel({
      context, shared: sharedContext, provider: testProvider, controller: testController,
      traceability: traceabilitySubsystem, defects: defectHistory, credentials: credentialStore,
      openSavedImpact: scope => commandManager?.openSavedImpact(scope),
    });
    const projectSearch = new ProjectPanel({ context, shared: sharedContext, credentials: credentialStore });
    sharedContext.projectSearch = projectSearch;
    context.subscriptions.push(projectSearch);
    sharedContext.stories = stories;
    context.subscriptions.push(stories);

    commandManager = CommandManager.create(sharedContext, {
      testProvider,
      testController,
      usageIndexHost: providerRegistry,
      credentialStore,
      xrayProbe: probe,
      publishLedger,
      traceabilitySubsystem,
    });
    commandManager.registerCommands(context);
    context.subscriptions.push(commandManager);
    commandManager.registerBoardSerializer(context);

    providerRegistry.applyCurrent();
    traceabilitySubsystem.applyCurrent().catch((error) => {
      logger.warn("Traceability activation failed", { error: errMsg(error) });
    });
    context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
      traceabilityView.setTrusted(true);
      providerRegistry?.applyCurrent();
      traceabilitySubsystem?.applyCurrent().catch((error) => {
        logger.warn("Traceability activation after granting workspace trust failed", {
          error: errMsg(error),
        });
      });
      testProvider?.onWorkspaceTrustGranted().catch((error) => {
        logger.warn("Test discovery after granting workspace trust failed", {
          error: errMsg(error),
        });
      });
    }));

    const statusBar = StatusBar.create(executionGateway);
    context.subscriptions.push(statusBar);

    isActivated = true;
    logger.info("✅ Specwright activated", { durationMs: Date.now() - activationStartedAt });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    logger.error("❌ Error during extension activation:", {
      error: errorMessage,
      durationMs: Date.now() - activationStartedAt,
    });
    vscode.window.showErrorMessage(
      `Failed to activate Specwright: ${errorMessage}`
    );
  }

  return buildApi(testProvider, providerRegistry, traceabilitySubsystem, traceabilityViewProvider, runArtifactCatalog, context.workspaceState);
}

// Leave time for VS Code's extension host after bounding the optional cleanup work.
const OPTIONAL_CLEANUP_BUDGET_MS = 4_000;

export async function deactivate(): Promise<void> {
  const logger = activationLogger;
  const failures: Array<{ owner: string; error: string }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), OPTIONAL_CLEANUP_BUDGET_MS);
    timer.unref?.();
  });
  const settleCleanup = async (
    owner: string,
    cleanup: (() => void | Promise<void>) | undefined,
    bounded = true
  ): Promise<void> => {
    try {
      const closing = cleanup?.();
      if (!bounded) {await closing;}
      else if (await Promise.race([closing, deadline]) === "timed out") {
        failures.push({ owner, error: "cleanup timed out" });
      }
    } catch (error) {
      failures.push({ owner, error: errMsg(error).slice(0, 500) });
    }
  };
  try {
    logger?.info("👋 Specwright is deactivating");
  } catch (error) {
    failures.push({ owner: "deactivation reporter", error: errMsg(error).slice(0, 500) });
  }

  try {
    // Start all cancellations before the host disposes subscriptions. Keep awaiting the gateway
    // until it has confirmed termination or durably recorded the unconfirmed stop.
    const execution = settleCleanup("execution gateway", disposeExecutionGateway, false);
    const executor = settleCleanup("test executor", disposeTestExecutor);
    const traceability = settleCleanup("traceability subsystem", () => traceabilitySubsystem?.shutdown());
    const trust = settleCleanup("workspace trust", disposeWorkspaceTrust);
    await execution;
    await settleCleanup("command manager", () => commandManager?.dispose());
    await settleCleanup("test provider", () => testProvider?.dispose());
    await settleCleanup("test controller", () => testController?.dispose());
    await settleCleanup("provider registry", () => providerRegistry?.dispose());
    await settleCleanup("Test Insights history", () => activeTestInsights?.dispose());
    await settleCleanup("Defects drafts", () => activeDefectsPanel?.dispose());
    await Promise.all([executor, traceability, trust]);

    if (failures.length === 0) {
      logger?.info("✅ Extension cleanup completed");
    } else {
      logger?.error("Extension deactivation completed with cleanup failures", {
        error: failures.map(({ owner, error }) => `${owner}: ${error}`).join("; "),
      });
    }
  } finally {
    // The logger must outlive every report above and is still attempted if reporting itself throws.
    await settleCleanup("logger", () => logger?.dispose());
    clearTimeout(timer);
    isActivated = false;
    testProvider = undefined;
    commandManager = undefined;
    disposeTestExecutor = undefined;
    testController = undefined;
    providerRegistry = undefined;
    traceabilitySubsystem = undefined;
    traceabilityViewProvider = undefined;
    activationLogger = undefined;
    workspaceTrust = undefined;
    disposeWorkspaceTrust = undefined;
    disposeExecutionGateway = undefined;
    runArtifactCatalog = undefined;
    activeDefectsPanel = undefined;
    activeTestInsights = undefined;
  }
}
