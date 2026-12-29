import * as vscode from "vscode";
import { indexScenarioEvidence, ScenarioSources } from "../core/scenario-evidence";
import * as path from "node:path";
import { missingStepSkipLines } from "../core/generated-test-target";
import { isOutlineExampleRow, scenarioDisplayName } from "../parsers/feature-parser";
import { countScenarios, groupScenariosByOutline } from "./group-scenarios";
import { OUTLINE_ID_SEPARATOR } from "./constants";
import {
  selectedSourceChangedFailure,
  sourceSnapshotsCurrent,
  type RunOutputResult,
  type ShellRunner,
} from "../core/test-executor";
import {
  Scenario,
  TestOrganizationStrategy,
  TestGroup,
  PlaywrightBddExtensionContext,
  SourceSnapshot,
} from "../types";
import { errMsg } from "../utils/text";
import { ExecutionAdmissionBlockedError } from "../core/execution-admission";
import type { TestDiscoveryManager } from "../core/test-discovery-manager";
import type { TestOrganizationManager } from "../core/test-organization";
import { normalizePathKey } from "../utils/playwright-json-parser";
import type { CommandBuilder } from "../core/command-builder";
import {
  ensureWorkerCount,
  resolveWorkerCountDetailed,
  WorkerCountResolution,
} from "../commands/prompt-worker-count";
import type { RunProgressSession } from "../core/run-progress";
import {
  beginExternalTestRun,
  LiveTestRunProgress,
} from "./live-test-run-progress";
import {
  requireExecutionAvailable,
  type ExecutionDefinition,
  type ExecutionDiagnostic,
  type RunIntent,
} from "../core/run-contracts";
import {
  requestedTestItems,
  testExplorerRunIntent,
} from "./test-explorer-run-plan";
import { TestRunProjection } from "./test-run-projection";
import { runGatewayTestRequest } from "./gateway-test-run";
import { featureDiscovery } from "../utils/feature-paths";
import { changedSource, unreadableSource } from "../core/legacy-discovery";
import { DiscoveryWarnings } from "../ui/discovery-warnings";
import { TestDiscoveryLifecycle } from "./test-discovery-lifecycle";
import { sourceFileVersion } from "../traceability/file-version";
import { CASE_TAG } from "../defects/execution-case";
import { readExecutionGit } from "../core/execution-git";

/**
 * Pull bddgen's "Missing step definitions" block (count + suggested snippets) out of captured
 * run output. bddgen runs before the Playwright runner, so the block is bounded by its own
 * trailing marker, or, defensively, by the first Playwright reporter line that follows.
 * Returns "" when the output contains no such block.
 */
export function extractMissingStepsBlock(combinedOutput: string): string {
  const lines = combinedOutput.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes("Missing step definitions:"));
  if (start === -1) {return "";}

  const block: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (i > start && (/^Running \d+ test/.test(line) || /^\s*\d+ (passed|failed|skipped)/.test(line))) {
      break;
    }
    block.push(line);
    if (line.includes("Use snippets above to create missing steps.")) {break;}
  }
  return block.join("\n").trim();
}

/**
 * The glob a user would add to playwright-bdd's `features` config to bring `featurePath` into
 * scope: its own directory (relative to the workspace) made recursive, with POSIX separators.
 */
export function suggestedFeatureGlob(featurePath: string, workspaceRoot?: string): string {
  const dir = path.dirname(featurePath);
  const relDir = workspaceRoot ? path.relative(workspaceRoot, dir) : dir;
  const prefix = relDir ? `${relDir}/` : "";
  return `${prefix}**/*.feature`.split(path.sep).join("/");
}

type RunStatus = "started" | "passed" | "failed";

/** workspaceState key under which the chosen organization strategy type is persisted. */
const ORG_STRATEGY_STATE_KEY = "playwrightBddRunner.organizationStrategyType";

interface FeaturePresentation {
  readonly filePath: string;
  readonly item: vscode.TestItem;
  readonly scenarios: ReadonlyMap<string, Scenario>;
  readonly source: SourceSnapshot;
}

// The palette prefixes commands with the "Specwright" category, so tips must name that form.
const GENERATE_STEPS_COMMAND = 'Specwright: Generate Missing Step Definitions';

/**
 * Bridges VS Code's Test Explorer to playwright-bdd.
 *
 * Discovery: parses .feature files with the framework-agnostic FeatureParser, then asks the
 * active TestOrganizationStrategy how to group them in the tree.
 *
 * Execution: runs Playwright with the JSON reporter, gets back a flat list of scenario
 * results keyed by scenario name (and feature path when annotations are present), then walks
 * the active TestRun's items to apply pass/fail. Mapping is name-based by default because
 * Playwright's reporter doesn't include the source .feature line number unless playwright-bdd
 * emits a source annotation we recognize.
 */
export class PlaywrightBddTestProvider {
  private readonly testController: vscode.TestController;
  private readonly discoveredTests: Map<string, vscode.TestItem>;
  private readonly context: PlaywrightBddExtensionContext;
  private readonly workspaceState: vscode.Memento | undefined;
  private statusScope = this.createStatusScope();
  private readonly discoveryWarnings = new DiscoveryWarnings();
  private overviewCounts: ReturnType<typeof countScenarios> | undefined;
  private readonly discoveryChanged = new vscode.EventEmitter<void>();
  public readonly onDidChangeDiscovery = this.discoveryChanged.event;
  private readonly scenarioByTestId = new Map<string, Scenario>();
  private evidenceByRun?: WeakMap<RunOutputResult, ReturnType<typeof indexScenarioEvidence>>;
  private readonly itemSources = new WeakMap<vscode.TestItem, SourceSnapshot>();
  private readonly discoveredSources = new Map<string, SourceSnapshot>();
  private readonly stableCaseFiles = new Set<string>();
  /** Feature file path → its `Feature:` title, used to grep runs precisely in any org strategy. */
  private readonly runProfiles: vscode.TestRunProfile[] = [];
  private fileWatcher: vscode.Disposable | undefined;
  private watchedDiscoveryKey: string | undefined;
  private watcherGeneration = 0;
  private configChangeSubscription: vscode.Disposable | undefined;
  private foldersChangeSubscription: vscode.Disposable | undefined;
  private readonly discoveryLifecycle: TestDiscoveryLifecycle;

  public static create(
    testController: vscode.TestController,
    context: PlaywrightBddExtensionContext,
    workspaceState?: vscode.Memento,
    canUseLocalFeaturePresentation: () => boolean = () => false
  ): PlaywrightBddTestProvider {
    return new PlaywrightBddTestProvider(
      testController,
      context,
      workspaceState,
      canUseLocalFeaturePresentation
    );
  }

  constructor(
    testController: vscode.TestController,
    context: PlaywrightBddExtensionContext,
    workspaceState?: vscode.Memento,
    private readonly canUseLocalFeaturePresentation: () => boolean = () => false
  ) {
    this.testController = testController;
    this.discoveredTests = new Map();
    this.context = context;
    this.workspaceState = workspaceState;
    this.discoveryLifecycle = new TestDiscoveryLifecycle(() => this.performDiscovery(), () => this.presentationChanged());
    // Restore the persisted organization strategy before the first discovery so the tree is
    // built with the user's last choice instead of the default.
    this.restorePersistedStrategy();
    this.setupTestController();
    this.setupFileWatcher();
  }

  // --- VS Code wiring ---------------------------------------------------------

  private setupTestController(): void {
    this.testController.resolveHandler = async (test) => {
      if (!test) {await this.ensureDiscovered();}
    };

    // Without a refreshHandler the Test Explorer's refresh button and the
    // `testing.refreshTests` command are no-ops, leaving the tree stale.
    this.testController.refreshHandler = async () => {
      await this.refreshTests();
    };

    const runProfile = this.testController.createRunProfile(
      "Run",
      vscode.TestRunProfileKind.Run,
      async (request, token) => { await this.runTests(request, token); }
    );
    runProfile.configureHandler = () => { /* no-op */ };
    this.runProfiles.push(runProfile);

    const debugProfile = this.testController.createRunProfile(
      "Debug",
      vscode.TestRunProfileKind.Debug,
      async (request, token) => { await this.debugTests(request, token); }
    );
    debugProfile.configureHandler = () => { /* no-op */ };
    this.runProfiles.push(debugProfile);

    const parallelProfile = this.testController.createRunProfile(
      "Run in Parallel",
      vscode.TestRunProfileKind.Run,
      async (request, token) => {
        const resolution: WorkerCountResolution | undefined = this.workspaceState
          ? await ensureWorkerCount(this.workspaceState, this.context.config, this.context.logger)
          : resolveWorkerCountDetailed(this.context.config, this.context.logger);
        if (resolution === undefined) {return;}

        if (resolution.autoAdjusted) {
          vscode.window
            .showInformationMessage(
              `Using ${resolution.workers} workers (auto-adjusted from invalid maxParallelProcesses=${String(resolution.previousInvalid)}; defaults to CPU cores - 2). Adjust the setting to override.`
            )
            .then(undefined, () => { /* ignore */ });
        }

        await this.runTests(request, token, resolution.workers);
      },
      false
    );
    parallelProfile.configureHandler = () => { /* no-op */ };
    this.runProfiles.push(parallelProfile);
  }

  private setupFileWatcher(): void {
    this.createFileWatcher(featureDiscovery(this.context.config.testFilePattern));
    const rebind = (): void => {
      this.handleConfigurationChange().catch((error) => {
        this.context.logger.error(`Failed to update feature watcher: ${errMsg(error)}`);
      });
    };
    this.configChangeSubscription = this.context.config.addChangeListener(rebind);
    this.foldersChangeSubscription = vscode.workspace.onDidChangeWorkspaceFolders(rebind);
  }

  private handleConfigurationChange(): Promise<void> {
    const discovery = featureDiscovery(this.context.config.testFilePattern);
    if (discovery.key === this.watchedDiscoveryKey) {return Promise.resolve();}
    this.discoveryLifecycle.retireExact();
    // In-flight runs keep their own verdicts. A new scope may include sources that changed unobserved.
    this.statusScope = this.createStatusScope();
    const previous: vscode.TestItem[] = [];
    this.testController.items.forEach(item => previous.push(item));
    if (previous.length) {this.testController.invalidateTestResults(previous);}
    this.context.discoveryManager.clearCache();
    this.createFileWatcher(discovery);
    return this.discoveryLifecycle.invalidate().then(() => undefined);
  }

  private createFileWatcher(discovery: ReturnType<typeof featureDiscovery>): void {
    this.fileWatcher?.dispose();
    this.watchedDiscoveryKey = discovery.key;
    const generation = ++this.watcherGeneration;
    this.fileWatcher = discovery.watch((kind, uri) => {
      if (kind !== "change") {this.context.discoveryManager.clearCache();}
      const update = kind === "delete"
        ? this.onFeatureFileRemoved(generation, uri)
        : this.onFeatureFileTouched(generation, uri);
      return update.catch(() => { /* logged */ });
    });
  }

  /** Patch the feature-file presentation only when no grouped project state is involved. */
  private async onFeatureFileTouched(generation: number, uri: vscode.Uri): Promise<void> {
    if (generation !== this.watcherGeneration) {return Promise.resolve();}
    this.dropCachedStatusesFor(uri.fsPath);
    if (!this.canUpdateFeaturePresentationLocally(uri)) {
      return this.discoveryLifecycle.invalidate().then(() => undefined);
    }
    let retry = false;
    await this.discoveryLifecycle.runExact(
      normalizePathKey(uri.fsPath),
      () => this.supportsLocalFeaturePresentation(),
      () => this.prepareFeaturePresentation(uri),
      (presentation) => {
        if (presentation === "canonical") {retry = true; return;}
        this.applyFeaturePresentation(uri, presentation);
      }
    );
    if (retry) {await this.discoveryLifecycle.invalidate();}
  }

  private onFeatureFileRemoved(generation: number, uri: vscode.Uri): Promise<void> {
    if (generation !== this.watcherGeneration) {return Promise.resolve();}
    this.dropCachedStatusesFor(uri.fsPath);
    if (!this.canUpdateFeaturePresentationLocally(uri)) {
      return this.discoveryLifecycle.invalidate().then(() => undefined);
    }
    return this.discoveryLifecycle.runExact(
      normalizePathKey(uri.fsPath),
      () => this.supportsLocalFeaturePresentation(),
      () => Promise.resolve(undefined),
      () => {
        this.removeFeatureFileFromTestController(uri.fsPath);
        this.presentationChanged();
      }
    );
  }

  /**
   * Feature-based rows are one file per root, so a local parse can update only that presentation.
   * Grouped strategies continue through the execution gateway, which remains the
   * authority for cross-file and future Core discovery state.
   */
  private canUpdateFeaturePresentationLocally(uri: vscode.Uri): boolean {
    return !this.discoveryWarnings.message && !this.stableCaseFiles.has(uri.fsPath)
      && this.discoveryLifecycle.hasCanonicalPresentation && this.supportsLocalFeaturePresentation();
  }

  private supportsLocalFeaturePresentation(): boolean {
    return this.context.organizationManager.getStrategy().strategyType === "FeatureBasedOrganization"
      && this.canUseLocalFeaturePresentation();
  }

  /**
   * A cached verdict is only as durable as its file: an edit can move, rename, or rewrite the
   * scenario behind a `filePath:line` id, and restoring the old verdict onto whatever now sits
   * at that line would be confidently wrong. Dropping the file's entries before the refresh
   * keeps restoration honest; untouched files keep theirs.
   */
  private dropCachedStatusesFor(fileFsPath: string): void {
    const file = normalizePathKey(fileFsPath);
    // `${file}:` covers scenario ids (`file:line`) and outline ids (`file:outline:...`) alike.
    for (const id of this.statusScope.statuses.keys()) {
      const key = normalizePathKey(id);
      if (key === file || key.startsWith(`${file}:`)) {
        this.statusScope.statuses.delete(id);
      }
    }
  }

  // --- Discovery --------------------------------------------------------------

  public discoverTests(): Promise<void> {
    return this.discoveryLifecycle.refresh().then(() => undefined);
  }

  /** A presentation change already has fresh counts, even when execution discovery is dirty. */
  public async overviewSnapshot(source: "ensure" | "presentation" = "ensure") {
    const failed = source === "ensure" ? !await this.ensureDiscovered() : this.discoveryLifecycle.discoveryFailed;
    if (failed) {throw new Error("Local discovery is unavailable.");}
    this.overviewCounts ??= countScenarios(this.scenarioByTestId.values());
    const warning = this.discoveryWarnings.message;
    return { ...this.overviewCounts, ...(warning ? { warning } : {}) };
  }

  private presentationChanged(): void {
    this.overviewCounts = undefined;
    this.discoveryChanged.fire();
  }

  private ensureDiscovered(): Promise<boolean> {
    return this.discoveryLifecycle.ensure();
  }

  public onWorkspaceTrustGranted(): Promise<void> {
    return this.discoveryLifecycle.retryAfterTrustGrant().then(() => undefined);
  }

  private async performDiscovery(): Promise<boolean> {
    const ticket = this.discoveryLifecycle.beginCanonical();
    try {
      await requireExecutionAvailable(this.context.executionGateway);
      const discovery = await this.context.executionGateway.discover({ refresh: true });
      const definitions = discovery.cases;
      const strategy = this.context.organizationManager.getStrategy().strategyType;
      const organized = strategy === "FeatureBasedOrganization" ? undefined :
        this.context.organizationManager.organizeTests(definitions.map((definition) => this.scenarioFromDefinition(definition)));

      return await this.discoveryLifecycle.commitCanonical(ticket, () => {
        this.testController.items.replace([]);
        this.discoveredTests.clear();
        this.scenarioByTestId.clear();
        this.discoveredSources.clear();
        this.stableCaseFiles.clear();
        for (const definition of definitions) {
          const filePath = definition.source.path;
          if (definition.tags.some((tag) => tag.startsWith(CASE_TAG))) {this.stableCaseFiles.add(filePath);}
          if (definition.sourceVersion !== undefined) {
            this.discoveredSources.set(filePath, Object.freeze({
              filePath, version: definition.sourceVersion,
              ...(definition.sourceBinding ? { sourceBinding: definition.sourceBinding } : {}),
            }));
          }
        }
        if (!organized) {
          this.buildHierarchicalFeatureView(definitions);
        } else {
          this.buildGroupItems(organized);
        }
        this.discoveryWarnings.update(discovery.diagnostics);
        this.restoreCachedStatuses();
        this.presentationChanged();
      });
    } catch (error) {
      const msg = errMsg(error);
      this.context.logger.error(`Failed to discover tests: ${msg}`);
      vscode.window.showErrorMessage(error instanceof ExecutionAdmissionBlockedError
        ? `${error.message} ${error.recovery}`
        : `Test discovery failed: ${msg}`);
      return false;
    }
  }

  /**
   * Statuses live on TestItem instances, so every rebuild (a watcher event, an organization
   * strategy switch) forgets them while the cache still knows the verdicts. Leaf ids are
   * `filePath:line` under every strategy, which lets the last known result ride onto the
   * rebuilt tree in one short unpersisted run scoped to exactly the restored items. A verdict
   * stays valid only while its file is untouched (the watcher drops a changed file's entries),
   * and an active run owns its own statuses, so restoration stands down for it. Failure detail
   * died with the old run, so the restored message says to re-run for it; parents need nothing,
   * the Explorer derives their aggregate from descendants.
   */
  private restoreCachedStatuses(): void {
    const { statuses } = this.statusScope;
    if (statuses.size === 0 || this.context.executionGateway.running) {return;}
    const restorable: Array<{ item: vscode.TestItem; status: "passed" | "failed" }> = [];
    const visit = (item: vscode.TestItem): void => {
      if (item.children.size > 0) {
        item.children.forEach(visit);
        return;
      }
      const status = statuses.get(item.id);
      if (status === "passed" || status === "failed") {restorable.push({ item, status });}
    };
    this.testController.items.forEach(visit);
    if (restorable.length === 0) {return;}
    const run = this.testController.createTestRun(
      new vscode.TestRunRequest(restorable.map(({ item }) => item)),
      "Restored results",
      false
    );
    try {
      for (const { item, status } of restorable) {
        if (status === "passed") {run.passed(item);}
        else {
          run.failed(item, new vscode.TestMessage(
            "Failed in the last run before the tree was rebuilt. Re-run for details."
          ));
        }
      }
    } finally {
      run.end();
    }
  }

  private scenarioFromDefinition(definition: ExecutionDefinition): Scenario {
    const line = definition.source.line;
    const common = {
      name: definition.name,
      line,
      lineNumber: line,
      range: new vscode.Range(Math.max(0, line - 1), 0, Math.max(0, line - 1), 0),
      steps: [],
      tags: [...definition.tags],
      filePath: definition.source.path,
      featureLineNumber: definition.suites[0]?.source?.line,
      ...(definition.caseIdentity ? { caseIdentity: definition.caseIdentity } : {}),
      ...(definition.sourceVersion ? { sourceVersion: definition.sourceVersion } : {}),
      ...(definition.sourceBinding ? { sourceBinding: definition.sourceBinding } : {}),
      ...(definition.suites[1] ? { ruleName: definition.suites[1].name } : {}),
    };
    const parameterized = definition.parameterized;
    if (!parameterized) {return { ...common, isScenarioOutline: false };}
    const outline = {
      ...common,
      isScenarioOutline: true as const,
      outlineLineNumber: parameterized.groupLine,
      outlineName: parameterized.groupName,
    };
    return parameterized.blockLine === undefined
      ? outline
      : {
          ...outline,
          examplesBlockLineNumber: parameterized.blockLine,
          ...(parameterized.blockTags ? { examplesBlockTags: [...parameterized.blockTags] } : {}),
          ...(parameterized.blockName ? { examplesBlockName: parameterized.blockName } : {}),
          ...(parameterized.substitutedName ? { substitutedName: parameterized.substitutedName } : {}),
        };
  }

  public async refreshTests(): Promise<void> {
    try {
      await this.discoverTests();
    } catch (error) {
      const msg = errMsg(error);
      this.context.logger.error(`Failed to refresh tests: ${msg}`);
      vscode.window.showErrorMessage(`Failed to refresh tests: ${msg}`);
    }
  }

  public async forceRefreshTestExplorer(): Promise<void> {
    await this.refreshTests();
  }

  private removeFeatureFileFromTestController(fileFsPath: string): void {
    const normalizedFilePath = normalizePathKey(fileFsPath);
    for (const [knownPath, item] of this.discoveredTests) {
      if (normalizePathKey(knownPath) !== normalizedFilePath) {continue;}
      this.testController.items.delete(item.id);
      this.discoveredTests.delete(knownPath);
    }
    for (const [testId, scenario] of this.scenarioByTestId) {
      if (normalizePathKey(scenario.filePath) === normalizedFilePath) {
        this.scenarioByTestId.delete(testId);
      }
    }
  }

  public async addFeatureFileToTestController(file: vscode.Uri): Promise<void> {
    const presentation = await this.prepareFeaturePresentation(file);
    if (presentation === "canonical") {
      await this.discoverTests();
    } else {
      this.applyFeaturePresentation(file, presentation);
    }
  }

  private applyFeaturePresentation(file: vscode.Uri, result: FeaturePresentation | ExecutionDiagnostic): void {
    this.discoveryWarnings.updateFile(file.fsPath, "code" in result ? result : undefined);
    if ("item" in result) {
      this.removeFeatureFileFromTestController(file.fsPath);
      this.installFeaturePresentation(result);
    }
    this.presentationChanged();
  }

  private async prepareFeaturePresentation(file: vscode.Uri): Promise<FeaturePresentation | "canonical" | ExecutionDiagnostic> {
    try {
      if (!file?.fsPath) {throw new Error("Invalid file URI provided");}
      const before = this.readSourceVersion(file.fsPath);
      const content = await vscode.workspace.fs.readFile(file);
      const text = new TextDecoder().decode(content);
      // Stable IDs can conflict with owners in other files. Canonical discovery resolves them together.
      if (text.includes(CASE_TAG)) {return "canonical";}
      const bindings = this.context.workspaceTrust.available
        ? (await this.context.workspaceTrust.run((signal) => readExecutionGit([file.fsPath], signal, "binding"))).bindings
        : undefined;
      const after = this.readSourceVersion(file.fsPath);
      if (before === undefined || before !== after) {
        this.context.logger.warn(`Feature changed while discovery read it: ${file.fsPath}`);
        return changedSource(file.fsPath);
      }
      const parsed = this.context.featureParser.parseFeatureContent(text);
      if (!parsed) {
        this.context.logger.warn(`Unparsable feature file: ${file.fsPath}`);
        return unreadableSource(file.fsPath);
      }

      for (const scenario of parsed.scenarios) {
        scenario.filePath = file.fsPath;
      }

      const scenariosByTestId = new Map<string, Scenario>();
      const featureItem = this.testController.createTestItem(file.fsPath, parsed.feature, file);
      featureItem.canResolveChildren = true;
      if (parsed.featureLineNumber && parsed.featureLineNumber > 0) {
        featureItem.range = new vscode.Range(
          parsed.featureLineNumber - 1, 0, parsed.featureLineNumber - 1, 0
        );
      }

      const groups = groupScenariosByOutline(parsed.scenarios);
      for (const scenarios of groups.values()) {
        const first = scenarios[0];
        if (!first) {continue;}
        if (scenarios.length === 1 && !first.isScenarioOutline) {
          featureItem.children.add(this.createScenarioTestItem(file, first, scenariosByTestId));
        } else if (first.isScenarioOutline) {
          // The outline line keeps the id unique when two outlines share a title in one file.
          const outlineItem = this.createOutlineTestItem(
            file,
            first.outlineName,
            scenarios,
            `${file.fsPath}${OUTLINE_ID_SEPARATOR}${first.outlineLineNumber}:${first.outlineName}`,
            scenariosByTestId
          );
          featureItem.children.add(outlineItem);
        }
      }

      const sourceBinding = bindings?.get(file.fsPath);
      const source = Object.freeze({ filePath: file.fsPath, version: after, ...(sourceBinding ? { sourceBinding } : {}) });
      this.bindSource(featureItem, source);
      return { filePath: file.fsPath, item: featureItem, scenarios: scenariosByTestId, source };
    } catch (error) {
      this.context.logger.error(
        `Failed to add feature file to test controller: ${errMsg(error)}`,
        { filePath: file.fsPath }
      );
      return unreadableSource(file.fsPath);
    }
  }

  private installFeaturePresentation(presentation: FeaturePresentation): void {
    this.testController.items.add(presentation.item);
    this.discoveredTests.set(presentation.filePath, presentation.item);
    for (const [testId, scenario] of presentation.scenarios) {
      this.scenarioByTestId.set(testId, scenario);
    }
    this.discoveredSources.set(presentation.filePath, presentation.source);
  }

  private createOutlineTestItem(
    file: vscode.Uri,
    outlineName: string,
    examples: Scenario[],
    testId: string,
    scenariosByTestId: Map<string, Scenario> = this.scenarioByTestId
  ): vscode.TestItem {
    const item = this.testController.createTestItem(testId, `Scenario Outline: ${outlineName}`, file);
    item.canResolveChildren = false;
    item.description = `${examples.length} example(s)`;
    const first = examples[0];
    const outlineLine = first?.isScenarioOutline ? first.outlineLineNumber : undefined;
    if (outlineLine && outlineLine > 0) {
      item.range = new vscode.Range(outlineLine - 1, 0, outlineLine - 1, 0);
    }
    if (first) {scenariosByTestId.set(testId, first);}
    for (const example of examples) {
      item.children.add(this.createScenarioTestItem(file, example, scenariosByTestId));
    }
    this.bindKnownSourceVersion(item, file.fsPath);
    return item;
  }

  private createScenarioTestItem(
    file: vscode.Uri,
    scenario: Scenario,
    scenariosByTestId: Map<string, Scenario> = this.scenarioByTestId
  ): vscode.TestItem {
    const id = `${scenario.filePath}:${scenario.lineNumber}`;
    const item = this.testController.createTestItem(id, scenarioDisplayName(scenario), file);
    if (scenario.lineNumber > 0) {
      item.range = new vscode.Range(scenario.lineNumber - 1, 0, scenario.lineNumber - 1, 0);
    }
    item.canResolveChildren = false;
    item.description = `Line ${scenario.lineNumber}`;
    if (scenario.tags && scenario.tags.length > 0) {
      item.description += ` | Tags: ${scenario.tags.join(", ")}`;
    }
    scenariosByTestId.set(id, scenario);
    this.bindKnownSourceVersion(item, file.fsPath);
    return item;
  }

  private readSourceVersion(filePath: string): string | undefined {
    return sourceFileVersion(filePath);
  }

  private bindKnownSourceVersion(item: vscode.TestItem, filePath: string): void {
    const source = this.discoveredSources.get(filePath);
    if (source !== undefined) {this.bindSource(item, source);}
  }

  private bindSource(item: vscode.TestItem, source: SourceSnapshot): void {
    this.itemSources.set(item, source);
    item.children.forEach((child) => this.bindSource(child, source));
  }

  // Group ids come prefixed from the organization strategies (`tag:` / `group:`), which is what
  // runSingleTopLevelItem dispatches on; an unprefixed id would make the node silently unrunnable.
  private buildGroupItems(groups: TestGroup[]): void {
    for (const group of groups) {
      if (group.scenarios.length === 0) {continue;}
      const groupItem = this.testController.createTestItem(group.id, group.label, undefined);
      groupItem.canResolveChildren = true;
      groupItem.description = group.description;
      for (const scenario of group.scenarios) {
        groupItem.children.add(
          this.createScenarioTestItem(vscode.Uri.file(scenario.filePath), scenario)
        );
      }
      this.testController.items.add(groupItem);
    }
  }

  private buildHierarchicalFeatureView(definitions: readonly ExecutionDefinition[]): void {
    const byFile = new Map<string, { definition: ExecutionDefinition; scenarios: Scenario[] }>();
    for (const definition of definitions) {
      const filePath = definition.source.path;
      const group = byFile.get(filePath) ?? { definition, scenarios: [] };
      group.scenarios.push(this.scenarioFromDefinition(definition));
      byFile.set(filePath, group);
    }
    for (const [filePath, { definition, scenarios: fileScenarios }] of byFile) {
      const file = vscode.Uri.file(filePath);
      const suite = definition.suites[0];
      const featureItem = this.testController.createTestItem(filePath, suite?.name ?? path.basename(filePath), file);
      featureItem.canResolveChildren = true;
      if (suite?.source?.line) {
        featureItem.range = new vscode.Range(suite.source.line - 1, 0, suite.source.line - 1, 0);
      }
      for (const group of groupScenariosByOutline(fileScenarios).values()) {
        const first = group[0];
        if (!first) {continue;}
        featureItem.children.add(first.isScenarioOutline
          ? this.createOutlineTestItem(
              file,
              first.outlineName,
              group,
              `${filePath}${OUTLINE_ID_SEPARATOR}${first.outlineLineNumber}:${first.outlineName}`
            )
          : this.createScenarioTestItem(file, first));
      }
      this.testController.items.add(featureItem);
      this.discoveredTests.set(filePath, featureItem);
      this.bindKnownSourceVersion(featureItem, filePath);
    }
  }

  // --- Execution --------------------------------------------------------------

  private async runTests(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    maxWorkers?: number
  ): Promise<void> {
    await this.executeGatewayRequest(request, token, "run", maxWorkers);
  }

  private executeGatewayRequest(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    mode: RunIntent["mode"],
    maxWorkers?: number
  ): Promise<void> {
    return runGatewayTestRequest(this.context.executionGateway, async () => {
      if (!await this.ensureDiscovered()) {return undefined;}
      const statusScope = this.statusScope;
      const roots = requestedTestItems(request, this.testController);
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
      const intent = testExplorerRunIntent({
        request,
        roots,
        mode,
        scenarioFor: (id) => this.scenarioByTestId.get(id),
        sourceSnapshotFor: (item) => this.itemSources.get(item),
        isFeatureFile: (id) => this.isFeatureFileTest(id),
        ...(maxWorkers !== undefined ? { maxWorkers } : {}),
      });
      // Captured output is run-wide, so only a run with one target can read it as that target's own.
      const singleTarget = intent.targets.length === 1;
      return {
        controller: this.testController,
        request,
        token,
        intent,
        roots,
        parser: this.context.playwrightJsonParser,
        workingDir: workspaceRoot,
        logger: this.context.logger,
        createLive: (run) => this.createLiveProgress(run, roots, statusScope.statuses),
        start: (root, run) => {
          run.started(root);
          this.markDescendantsStarted(root, run);
        },
        summarize: (run, result, targets) => {
          const only = targets.length === 1 ? targets[0] : undefined;
          this.appendRunOutput(run, result, only, only?.uri?.fsPath);
        },
        apply: (root, run, live, result) => {
          if (root.children.size > 0) {
            this.applyResultsToChildren(root, run, result, singleTarget, root.uri?.fsPath, live, statusScope);
          } else if (root.uri) {
            this.applyStatusToItem(root, run, result, singleTarget, root.uri.fsPath, live, statusScope);
          }
        },
        cancel: (root, run, live) =>
          this.markSubtreeSkipped(root, run, (item) => live.hasResult(item)),
      };
    });
  }

  private markSubtreeSkipped(
    item: vscode.TestItem,
    run: vscode.TestRun,
    hasResult: (item: vscode.TestItem) => boolean = () => false
  ): void {
    if (!hasResult(item)) {run.skipped(item);}
    item.children.forEach((child) => this.markSubtreeSkipped(child, run, hasResult));
  }

  private createLiveProgress(
    run: vscode.TestRun,
    roots: readonly vscode.TestItem[],
    statuses: Map<string, RunStatus>,
    fallbackTarget?: vscode.TestItem
  ): LiveTestRunProgress {
    return LiveTestRunProgress.create({
      run,
      roots,
      scenarioFor: (id) => {
        const scenario = this.scenarioByTestId.get(id);
        if (!scenario) {return undefined;}
        return {
          source: { filePath: scenario.filePath, lineNumber: scenario.lineNumber },
          name: scenario.name,
          substitutedName: isOutlineExampleRow(scenario) ? scenario.substitutedName : undefined,
          outlineName: scenario.isScenarioOutline ? scenario.outlineName : undefined,
        };
      },
      ...(fallbackTarget ? { fallbackTarget } : {}),
      onStatus: (item, status) => {
        if (status === "passed" || status === "failed") {
          statuses.set(item.id, status);
        } else {statuses.delete(item.id);}
      },
    });
  }

  private createStatusScope() {
    const statuses = new Map<string, RunStatus>();
    const projection = new TestRunProjection(
      statuses,
      (item, result, filePath) => this.evidenceForItem(item, result, filePath),
      (run, items) => this.appendSkipReasons(run, items)
    );
    return { statuses, projection };
  }

  /**
   * Write a legible run summary into the Test Explorer's "Test Results" output panel: the parsed
   * per-scenario results (status icons, durations, error text) plus what the transcript alone would
   * not tell the user. The raw stdout/stderr is not repeated here; the run's transcript reaches this
   * same panel once already (see `projectCompletionOutput`). VS Code's terminal renderer requires
   * CRLF line endings.
   */
  private appendRunOutput(
    run: vscode.TestRun,
    result: RunOutputResult,
    test?: vscode.TestItem,
    targetFeaturePath?: string
  ): void {
    if (typeof run.appendOutput !== "function") {return;}

    const warning = test ? this.outOfScopeWarning(result, test, targetFeaturePath) : "";
    const parts = [
      warning + this.formatRunOutput(result, targetFeaturePath),
      this.missingStepsSection(result),
    ].filter((s) => s.trim() !== "");
    const text = parts.join("\n\n");
    if (text === "") {return;}
    run.appendOutput(text.replace(/\r?\n/g, "\r\n"), undefined, test);
  }

  /**
   * Point at bddgen's "Missing step definitions" block. With `missingSteps: "skip-scenario"` the run
   * still exits 0, so the block and its suggested snippets only live in stdout/stderr; the summary
   * adds the way out of it rather than printing the block the transcript already carries.
   */
  private missingStepsSection(result: RunOutputResult): string {
    const combined = [result.output, result.error]
      .filter((s): s is string => typeof s === "string")
      .join("\n");
    if (extractMissingStepsBlock(combined) === "") {return "";}
    return `Tip: run "${GENERATE_STEPS_COMMAND}" to scaffold these.`;
  }

  /**
   * Flag a feature that the run couldn't attribute any results to: either it's outside
   * playwright-bdd's `features` glob (so bddgen never generates it; Playwright then reports "no
   * tests found") or the run matched a different feature. We require a positive signal (other
   * features produced results, or Playwright explicitly found no tests) so a genuine build/parse
   * failure, which leaves no results for a different reason, isn't mislabelled as out-of-scope.
   */
  private outOfScopeWarning(
    result: RunOutputResult,
    test: vscode.TestItem,
    targetFeaturePath?: string
  ): string {
    if (!targetFeaturePath) {return "";}
    const details = result.scenarioDetails ?? [];
    const attributed = (item: vscode.TestItem): boolean => {
      if (!item.children.size) {return this.evidenceForItem(item, result, targetFeaturePath) !== undefined;}
      let found = false;
      item.children.forEach((child) => {found ||= attributed(child);});
      return found;
    };
    if (attributed(test)) {return "";}

    const combined = `${result.output ?? ""}\n${result.error ?? ""}`;
    const noTestsFound = /no tests found/i.test(combined);
    if (details.length === 0 && !noTestsFound) {return "";}

    this.context.logger.warn(
      `Run produced no results for ${targetFeaturePath}; it may be outside the configured test scope.`
    );
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const glob = suggestedFeatureGlob(targetFeaturePath, workspaceRoot);

    return (
      `⚠  No results were attributed to ${path.basename(targetFeaturePath)}, so its scenarios are ` +
      "shown as skipped. It is likely outside the playwright-bdd `features` scope (so bddgen " +
      "can't generate it) or the run matched a different feature.\n" +
      "   To include it, add its path to defineBddConfig({ features: [...] }) in your Playwright " +
      `config, e.g.:\n       "${glob}"\n\n`
    );
  }

  private formatRunOutput(result: RunOutputResult, targetFeaturePath?: string): string {
    let details = result.scenarioDetails ?? [];
    // When a single feature/scenario was targeted, scope the summary to that file. A name-based
    // `--grep` can over-match a different feature whose title shares this one's title prefix; the
    // status mapping already ignores those, so narrow the summary too (only when at least one
    // result belongs to the target; otherwise keep all, which aids diagnosing a mis-targeted run).
    if (targetFeaturePath && details.length > 0) {
      // Compare through normalizePathKey: targetFeaturePath comes from VS Code (lowercase Windows
      // drive) while d.featurePath is resolved from the report (uppercase drive), so a raw === here
      // never scopes on Windows (see outOfScopeWarning).
      const target = normalizePathKey(targetFeaturePath);
      const scoped = details.filter((d) => normalizePathKey(d.featurePath) === target);
      if (scoped.length > 0) {details = scoped;}
    }
    if (details.length === 0) {
      // No parsed scenarios (a pre-run hook or bddgen failure): the raw output and the failure line
      // that say why are already in this panel, so there is no summary to add.
      return "";
    }
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    // Prefer the executor's measured wall time; summing per-scenario durations double-counts
    // multi-project/retry entries and overstates elapsed time.
    return this.context.playwrightJsonParser.formatResults(details, workspaceRoot, result.duration);
  }

  /** Mark every descendant of a parent item as started, so a feature/outline run shows all the
   *  scenarios it actually executes as running, not just the clicked parent node. */
  private markDescendantsStarted(parent: vscode.TestItem, run: vscode.TestRun): void {
    parent.children.forEach((child) => {
      run.started(child);
      this.markDescendantsStarted(child, run);
    });
  }

  private applyResultsToChildren(
    parent: vscode.TestItem,
    run: vscode.TestRun,
    result: RunOutputResult,
    singleTarget: boolean,
    fallbackFeaturePath?: string,
    live?: LiveTestRunProgress,
    { statuses, projection } = this.statusScope
  ): void {
    if (this.sourceChangedDuringRun(result)) {
      if (result.sourceInvalidated) {this.markSourceChanged(parent, run, result.error, statuses);}
      else {this.markChangedItems(parent, run, result.error, statuses);}
      return;
    }
    projection.applyResultsToChildren(parent, run, result, singleTarget, fallbackFeaturePath, live);
  }

  private applyStatusToItem(
    item: vscode.TestItem,
    run: vscode.TestRun,
    result: RunOutputResult,
    singleTarget: boolean,
    featurePath: string,
    live?: LiveTestRunProgress,
    { statuses, projection } = this.statusScope
  ): void {
    if (this.sourceChangedDuringRun(result)) {
      if (result.sourceInvalidated) {this.markSourceChanged(item, run, result.error, statuses);}
      else {this.markChangedItems(item, run, result.error, statuses);}
      return;
    }
    projection.applyStatusToItem(item, run, result, singleTarget, featurePath, live);
  }

  private sourceChangedDuringRun(result: RunOutputResult): boolean {
    return result.sourceInvalidated === true || selectedSourceChangedFailure(result.error);
  }

  /** A streamed pass belongs to the old source when the final snapshot check rejects it. */
  private markSourceChanged(
    item: vscode.TestItem,
    run: vscode.TestRun,
    message: string | undefined,
    statuses: Map<string, RunStatus>
  ): void {
    if (item.children.size > 0) {
      item.children.forEach((child) => this.markSourceChanged(child, run, message, statuses));
    }
    run.failed(item, new vscode.TestMessage(message ??
      "The selected source changed while the test was running. Refresh Testing and run it again."));
    statuses.delete(item.id);
  }

  private markChangedItems(
    item: vscode.TestItem,
    run: vscode.TestRun,
    message: string | undefined,
    statuses: Map<string, RunStatus>
  ): void {
    const version = this.sourceVersionFor(item);
    if (version !== undefined && item.uri && this.readSourceVersion(item.uri.fsPath) !== version) {
      this.markSourceChanged(item, run, message, statuses);
      return;
    }
    item.children.forEach((child) => this.markChangedItems(child, run, message, statuses));
  }

  /**
   * A scenario with an undefined step is generated as a skipped test under bddgen's
   * `missingSteps: "skip-scenario"`, so Playwright reports it skipped with no reason attached
   * and the tree shows a bare gray icon. The generated spec marks those entries, so a skip that
   * matches one gets its explanation written to the Test Results output, tied to the item.
   * Deliberate @skip/@fixme skips carry no message; they need no explaining.
   */
  private appendSkipReasons(run: vscode.TestRun, skipped: readonly vscode.TestItem[]): void {
    if (typeof run.appendOutput !== "function") {return;}
    const skipLinesByFile = new Map<string, ReadonlySet<number>>();
    for (const item of skipped) {
      const filePath = item.uri?.fsPath;
      const line = this.lineFromId(item.id);
      if (!filePath || line === undefined) {continue;}
      let skipLines = skipLinesByFile.get(filePath);
      if (skipLines === undefined) {
        skipLines = missingStepSkipLines(
          this.context.testExecutor.workingDirectoryFor(filePath),
          this.context.config.featuresGenDir,
          filePath
        );
        skipLinesByFile.set(filePath, skipLines);
      }
      if (!skipLines.has(line)) {continue;}
      run.appendOutput(
        `"${item.label}" was skipped by bddgen: a step has no matching definition. ` +
          `Tip: run "${GENERATE_STEPS_COMMAND}" to scaffold it.\r\n`,
        undefined,
        item
      );
    }
  }

  private evidenceForItem(item: vscode.TestItem, result: RunOutputResult, fallbackFeaturePath?: string) {
    this.evidenceByRun ??= new WeakMap();
    let evidence = this.evidenceByRun.get(result);
    if (!evidence) {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
      const sources = new ScenarioSources(normalizePathKey(cwd));
      for (const scenario of this.scenarioByTestId.values()) {
        sources.add(scenario.filePath, scenario.lineNumber, scenario.name,
          isOutlineExampleRow(scenario) ? scenario.substitutedName : undefined,
          scenario.isScenarioOutline ? scenario.outlineName : undefined);
      }
      evidence = indexScenarioEvidence(sources, result.scenarioResults ?? {}, result.scenarioDetails);
      this.evidenceByRun.set(result, evidence);
    }
    const file = item.uri?.fsPath ?? fallbackFeaturePath;
    const line = this.lineFromId(item.id);
    const match = file && line ? evidence.get(`${normalizePathKey(file)}:${line}`) : undefined;
    if (match?.detail && !this.scenarioByTestId.has(item.id) &&
        (match.detail.outlineName !== undefined || match.detail.scenarioName !== item.label)) {return undefined;}
    return match;
  }

  /**
   * Apply the per-scenario outcome of a run that was triggered OUTSIDE the Test Explorer (a
   * CodeLens "Run", an editor/explorer context-menu action) to the tree, so the gutter and Test
   * Explorer icons match what an in-explorer run would show.
   *
   * The parsed JSON report is the source of truth for which scenarios actually ran: every tree
   * item belonging to `filePath` that appears in the result map gets its real pass/fail/skip
   * status, and items absent from the map are left untouched (so running a single scenario never
   * blanket-marks its siblings). File-owned parents, the feature node and outline nodes, are
   * rolled up from their children. This replaces the old command-side logic that marked an item
   * and all its descendants with one status derived solely from the process exit code.
   */
  public beginExternalRun(
    filePath: string,
    target?: { lineNumber?: number },
    sourceSnapshots?: readonly SourceSnapshot[]
  ): RunProgressSession {
    const statusScope = this.statusScope;
    return beginExternalTestRun({
      controller: this.testController,
      filePath,
      lineNumber: target?.lineNumber,
      lineFor: (item) => this.scenarioByTestId.get(item.id)?.lineNumber,
      createProgress: (run, roots, fallback) => this.createLiveProgress(run, roots, statusScope.statuses, fallback),
      ...(sourceSnapshots ? { isSourceCurrent: () => sourceSnapshotsCurrent(sourceSnapshots) } : {}),
      applyFinal: (run, result, live, roots) =>
        this.applyExternalRunResultTo(run, filePath, result, target, live, roots, statusScope),
    });
  }

  /** Bring a saved CodeLens source into the Testing tree before its external run starts. */
  public async refreshExternalRunSource(filePath: string): Promise<void> {
    const uri = vscode.Uri.file(filePath);
    if (this.discoveredSources.get(filePath)?.version === this.readSourceVersion(filePath)) {return;}
    if (this.discoveredSources.has(filePath) && this.canUpdateFeaturePresentationLocally(uri)) {
      await this.onFeatureFileTouched(this.watcherGeneration, uri);
    } else if (this.discoveryLifecycle.hasCanonicalPresentation) {
      await this.discoverTests();
    }
  }

  public applyExternalRunResult(
    filePath: string,
    result: RunOutputResult,
    target?: { lineNumber?: number }
  ): void {
    const run = this.testController.createTestRun(new vscode.TestRunRequest());
    try {
      this.applyExternalRunResultTo(run, filePath, result, target);
    } finally {
      run.end();
    }
  }

  private applyExternalRunResultTo(
    run: vscode.TestRun,
    filePath: string,
    result: RunOutputResult,
    target?: { lineNumber?: number },
    live?: LiveTestRunProgress,
    originalRoots?: readonly vscode.TestItem[],
    statusScope = this.statusScope
  ): void {
    this.appendRunOutput(run, result, undefined, filePath);
    if (this.sourceChangedDuringRun(result)) {
      this.markExternalSourceChanged(originalRoots, filePath, target?.lineNumber, run, result.error, statusScope.statuses);
      return;
    }
    if (statusScope === this.statusScope) {
      statusScope.projection.applyExternalResult(this.testController.items, run, filePath, result, target, live);
    }
  }

  /** Fail only the external exact target, never unrelated leaves that happened to retain a live pass. */
  private markExternalSourceChanged(
    originalRoots: readonly vscode.TestItem[] | undefined,
    filePath: string,
    lineNumber: number | undefined,
    run: vscode.TestRun,
    message: string | undefined,
    statuses: Map<string, RunStatus>
  ): void {
    if (originalRoots !== undefined) {
      for (const item of originalRoots) {this.markSourceChanged(item, run, message, statuses);}
      return;
    }
    const visit = (item: vscode.TestItem): boolean => {
      if (item.uri?.fsPath === filePath &&
        (lineNumber === undefined || this.lineFromId(item.id) === lineNumber ||
          item.range?.start.line === lineNumber - 1)) {
        this.markSourceChanged(item, run, message, statuses);
        return true;
      }
      let matched = false;
      item.children.forEach((child) => {matched ||= visit(child);});
      return matched;
    };
    this.testController.items.forEach((item) => {visit(item);});
  }

  private async debugTests(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    await this.executeGatewayRequest(request, token, "debug");
  }

  // --- Helpers ----------------------------------------------------------------

  private lineFromId(testId: string): number | undefined {
    const match = testId.match(/:(\d+)$/);
    if (!match) {return undefined;}
    const n = parseInt(match[1] ?? "0", 10);
    return n > 0 ? n : undefined;
  }

  private isFeatureFileTest(testId: string): boolean {
    if (!testId.includes(":")) {return true;}
    if (testId.includes(OUTLINE_ID_SEPARATOR) || testId.startsWith("group:") || testId.startsWith("tag:")) {
      return false;
    }
    return !/:(\d+)$/.test(testId);
  }

  // --- Public surface used by CommandManager ----------------------------------

  public get organizationManager(): TestOrganizationManager {
    return this.context.organizationManager;
  }

  public get discoveryManager(): TestDiscoveryManager {
    return this.context.discoveryManager;
  }

  public getDiscoveredTests(): Map<string, vscode.TestItem> {
    return this.discoveredTests;
  }

  public getRootTestItem(id: string): vscode.TestItem | undefined {
    return this.testController.items.get(id);
  }

  public get testIdToScenarioMap(): ReadonlyMap<string, Scenario> {
    return this.scenarioByTestId;
  }

  /** A local Testing tree patch leaves execution discovery dirty until the next consumer requests it. */
  public get needsDiscoveryRefresh(): boolean {
    return this.discoveryLifecycle.hasCanonicalPresentation && !this.discoveryLifecycle.discoveryFailed && !this.hasCurrentDiscovery;
  }

  public get hasCurrentDiscovery(): boolean {
    return this.discoveryLifecycle.hasCanonicalSnapshot
      && this.watchedDiscoveryKey === featureDiscovery(this.context.config.testFilePattern).key;
  }

  public sourceVersionFor(item: vscode.TestItem): string | undefined {
    return this.itemSources.get(item)?.version;
  }

  public get registeredRunProfiles(): readonly vscode.TestRunProfile[] {
    return this.runProfiles;
  }

  public get commandBuilder(): CommandBuilder {
    return this.context.commandBuilder;
  }

  /** Last applied status for a test item id. Exposed for integration tests. */
  public getItemStatus(id: string): RunStatus | undefined {
    return this.statusScope.statuses.get(id);
  }

  /**
   * Integration-test seam: swap the shell runner on the shared executor (e.g. to return a canned
   * report) and restore it. Lets the real run→status path be exercised in a VS Code host without
   * launching a browser.
   */
  public overrideShellRunner(runner: ShellRunner): void {
    this.context.testExecutor.setShellRunner(runner);
  }

  public restoreShellRunner(): void {
    this.context.testExecutor.resetShellRunner();
  }

  public setOrganizationStrategy(strategy: TestOrganizationStrategy): void {
    try {
      this.context.organizationManager.setStrategy(strategy);
      this.persistOrganizationStrategy(strategy.strategyType);
    } catch (error) {
      this.context.logger.error(`Failed to set organization strategy: ${errMsg(error)}`);
    }
  }

  /** Persist the chosen strategy so it survives window reloads (per-workspace). */
  public persistOrganizationStrategy(strategyType: string): void {
    this.workspaceState
      ?.update(ORG_STRATEGY_STATE_KEY, strategyType)
      .then(undefined, (error) =>
        this.context.logger.error(`Failed to persist organization strategy: ${errMsg(error)}`)
      );
  }

  /** Re-apply the last persisted strategy on startup, if any. */
  private restorePersistedStrategy(): void {
    try {
      const saved = this.workspaceState?.get<string>(ORG_STRATEGY_STATE_KEY);
      if (!saved) {return;}
      const match = this.context.organizationManager
        .getAvailableStrategies()
        .find((s) => s.strategy.strategyType === saved);
      if (match) {this.context.organizationManager.setStrategy(match.strategy);}
    } catch (error) {
      this.context.logger.error(`Failed to restore organization strategy: ${errMsg(error)}`);
    }
  }

  public getOrganizationStrategy(): TestOrganizationStrategy {
    return this.context.organizationManager.getStrategy();
  }

  public getAvailableOrganizationStrategies(): ReturnType<
    typeof this.context.organizationManager.getAvailableStrategies
  > {
    return this.context.organizationManager.getAvailableStrategies();
  }

  public dispose(): void {
    try {
      this.discoveryWarnings.dispose();
      this.discoveryChanged.dispose();
      this.discoveryLifecycle.dispose();
      this.watcherGeneration += 1;
      this.fileWatcher?.dispose();
      this.fileWatcher = undefined;
      this.configChangeSubscription?.dispose();
      this.configChangeSubscription = undefined;
      this.foldersChangeSubscription?.dispose();
      this.foldersChangeSubscription = undefined;
      this.discoveredTests.clear();
      this.testController.dispose();
    } catch (error) {
      this.context.logger.error("Failed to dispose test provider", { error });
    }
  }
}
