import * as vscode from "vscode";
import { Logger } from "../utils/logger";
import { ExtensionConfig } from "../core/extension-config";
import { TestExecutor } from "../core/test-executor";
import { TestDiscoveryManager } from "../core/test-discovery-manager";
import { TestOrganizationManager } from "../core/test-organization";
import { FeatureParser } from "../parsers/feature-parser";
import { PlaywrightJsonParser } from "../utils/playwright-json-parser";
import type { RunProgressObserver } from "../core/run-progress";
import type { ExecutionSourceBinding, ExecutionSourceEvidence } from "../core/execution-source";

/**
 * Represents a parsed feature file with its scenarios
 */
export interface ParsedFeature {
  feature: string;
  scenarios: Scenario[];
  filePath: string;
  featureLineNumber?: number;
}

interface ScenarioBase extends ExecutionSourceEvidence {
  name: string;
  line: number;
  range: vscode.Range;
  lineNumber: number;
  steps: string[];
  /** Source lines captured on request by the feature parser, in step order. */
  stepLines?: readonly number[] | undefined;
  /**
   * The scenario's verbatim source slice (`scenarioGherkinSlice`), captured at parse time because the
   * raw lines are only in hand there. This is the local text every remote comparison uses: the drift
   * badge, the create path, and the push path all read the same string, so they cannot contradict each
   * other on an outline, a data table, or a doc-string. Optional only so hand-built test fixtures need
   * not spell it out; the parser always sets it, and a scenario without it is simply never compared.
   * Outline rows share their outline's slice by reference, so a parse retains about one copy of the
   * file's text, not one per example row.
   */
  gherkin?: string | undefined;
  tags?: string[] | undefined;
  scenarioTags?: string[] | undefined;
  filePath: string;
  featureLineNumber?: number | undefined;
  ruleName?: string | undefined;
  backgroundSteps?: string[] | undefined;
  backgroundStepLines?: readonly number[] | undefined;
}

export interface RegularScenario extends ScenarioBase {
  isScenarioOutline: false;
}

export interface OutlineExampleRow extends ScenarioBase {
  isScenarioOutline: true;
  outlineLineNumber: number;
  outlineName: string;
  examplesBlockLineNumber: number;
  examplesBlockName?: string | undefined;
  examplesBlockTags?: string[] | undefined;
  /**
   * The outline title with this row's example values substituted for its `<placeholder>` tokens:
   * the exact test title playwright-bdd generates when the outline title carries placeholders.
   * Unset when the title has none (those generated tests are titled "Example #N" instead).
   */
  substitutedName?: string | undefined;
  exampleValues?: { readonly headers: readonly string[]; readonly values: readonly string[] } | undefined;
}

export interface OutlineStub extends ScenarioBase {
  isScenarioOutline: true;
  outlineLineNumber: number;
  outlineName: string;
}

export type Scenario = RegularScenario | OutlineExampleRow | OutlineStub;

/**
 * Result of running a test
 */
export interface TestRunResult {
  success: boolean;
  output: string;
  error?: string;
  duration: number;
}

/** A concrete Test Explorer item's source file as it existed when discovery parsed it. */
export interface SourceSnapshot {
  readonly filePath: string;
  readonly version: string;
  readonly sourceBinding?: ExecutionSourceBinding | undefined;
}

/**
 * Test execution options
 */
export interface TestExecutionOptions {
  filePath: string;
  lineNumber?: number;
  scenarioName?: string;
  outlineName?: string;
  /**
   * Precise `<generatedSpec>:<pwTestLine>` filters, one per applicable BDD project. They select the
   * same exact generated test in every project and replace `--grep`, which cannot isolate one
   * Scenario Outline example row after playwright-bdd substitutes its title placeholders.
   */
  specLineTargets?: readonly string[];
  /** Source example-row lines selected as one outline invocation after bddgen refreshes its maps. */
  sourceLineTargets?: readonly number[];
  /** Exact source rows from compatible selected feature files, resolved after one fresh bddgen run. */
  sourceTargets?: readonly { readonly filePath: string; readonly lines: readonly number[] }[];
  /** Test Explorer discovery snapshots, separate from Verify Fix's single-case sourceVersion. */
  sourceSnapshots?: readonly SourceSnapshot[];
  sourceVersion?: string;
  /**
   * Regex positional filters scoping a name-based `--grep` to the feature's generated specs.
   */
  specFileFilters?: readonly string[];
  debug?: boolean;
  waitForSessionEnd?: boolean | undefined;
  /**
   * When set, a debug run writes Playwright's JSON report to this file (the debugged command
   * runs in a terminal, so stdout capture isn't available). Unset → no JSON reporter is added.
   */
  jsonReportPath?: string | undefined;
  tags?: string;
  parallel?: boolean;
  reporter?: string;
  dryRun?: boolean;
  /** Aborts the spawned run when the Test Explorer stop button is pressed. */
  signal?: AbortSignal | undefined;
  /** Receives scenario result updates while Playwright is still running. */
  progress?: RunProgressObserver | undefined;
  /** Open run-artifact batch this invocation's shard belongs to; unset → no artifact is captured. */
  artifactBatch?: number | undefined;
}

export type CommandArguments = unknown[];

export type CommandHandler = (
  ...args: CommandArguments
) => Promise<void> | void;

export type LogData =
  | Record<string, unknown>
  | unknown[]
  | string
  | number
  | boolean
  | null
  | undefined;

export interface TestOrganizationStrategy {
  readonly strategyType: string;
  organizeTests(scenarios: Scenario[]): TestGroup[];
  getGroupLabel(group: TestGroup): string;
  getGroupDescription(group: TestGroup): string;
  getDescription(): string;
}

export interface TestGroup {
  id: string;
  label: string;
  description: string;
  scenarios: Scenario[];
}

export interface CacheEntry<T> {
  timestamp: number;
  data: T;
}

export interface DiscoveryOptions {
  pattern?: string;
  maxCacheAge?: number;
  forceRefresh?: boolean;
}

export type ConfigurationChangeListener = () => void;

/**
 * Context object containing all dependencies for the Specwright extension
 */
export interface PlaywrightBddExtensionContext {
  logger: Logger;
  config: ExtensionConfig;
  testExecutor: TestExecutor;
  executionGateway: import("../core/run-contracts").ExecutionGateway;
  discoveryManager: TestDiscoveryManager;
  organizationManager: TestOrganizationManager;
  featureParser: FeatureParser;
  playwrightJsonParser: PlaywrightJsonParser;
  commandBuilder: import("../core/command-builder").CommandBuilder;
  workspaceTrust: import("../core/workspace-trust").WorkspaceTrust;
  attachmentSpoolRoot?: string | undefined;
  extensionUri?: import("vscode").Uri | undefined;
  defects?: Pick<import("../defects/defects-panel").DefectsPanel, "open"> | undefined;
  testInsights?: Pick<import("../test-insights/panel").TestInsights, "open"> | undefined;
  projectSearch?: Pick<import("../stories/project-panel").ProjectPanel, "open">;
  stories?: Pick<import("../stories/story-panel").StoryPanel, "open" | "linkFromBoard"> | undefined;
  frameworkMap?: Pick<import("../framework-map/panel").FrameworkMapPanel, "open">;
  overview?: Pick<import("../workspace-overview/workspace-overview").WorkspaceOverview, "open"> | undefined;
  standardPlaywright?: Pick<import("../test-providers/standard-playwright-discovery").StandardPlaywrightDiscovery,
    "load" | "openSource" | "run" | "debug" | "defectTarget"> | undefined;
  connections?: Pick<import("../connections/connections-panel").ConnectionsPanel, "open"> | undefined;
  bddgenDiagnostics?: import("../providers/bddgen-diagnostics-provider").BddgenDiagnosticsProvider | undefined;
  traceabilityAdapter: import("../traceability/contracts").TraceabilityAdapter;
  // Badge-feeding subset of the run-artifact seam (§3.5): the ephemeral JSON report parsed after an
  // extension-launched run lands here so the traceability tree updates without a report on disk.
  runResultStore?: import("../traceability/run-result-store").RunResultStore | undefined;
  // The richer sibling fed at the same capture seams: a Test Explorer batch opens a builder, each
  // executor invocation contributes a shard, and the batch seals one immutable, publishable artifact.
  runArtifactStore?: import("../ui/execution-artifacts").ExecutionArtifactCatalog | undefined;
  observationImports?: import("../impact-analysis/observation-import-store").ObservationImportStore | undefined;
}
