import * as vscode from "vscode";
import { ConfigurationChangeListener } from "../types";
import { DEFAULT_FEATURE_PATTERN, featurePatterns, type FeaturePatternSetting } from "../utils/feature-paths";

const CONFIG_NAMESPACE = "playwrightBddRunner";
const TEST_FILE_PATTERN = "testFilePattern";
const TRACEABILITY_PANEL_SETTING = "traceability.enablePanel";
const XRAY_CONFIGURATION_SETTINGS = [
  "traceability.provider",
  "traceability.testTagPrefix",
  "traceability.reqTagPrefix",
  "xray.siteUrl",
  "xray.apiRegion",
  "xray.syncProjectKeys",
  "xray.cacheTtlMinutes",
  "xray.defaultProjectKey",
  "xray.executionIssueType",
  "xray.reportGlob",
  "xray.attachTo",
] as const;

export const TEST_INSIGHTS_RETENTION_SETTING = "testInsights.retentionDays";
export const TEST_INSIGHTS_REPORT_PATHS_SETTING = "testInsights.reportPaths";

export const MAX_PARALLEL_PROCESSES_MIN = 1;
export const MAX_PARALLEL_PROCESSES_MAX = 16;

export function configurationTarget(
  config: vscode.WorkspaceConfiguration,
  setting: string
): vscode.ConfigurationTarget {
  return config.inspect(setting)?.workspaceValue !== undefined
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
}

export function migrateFeaturePatternSettings(subscriptions: vscode.Disposable[]): Promise<void> {
  let pending = Promise.resolve();
  const migrate = (): Promise<void> => {
    pending = pending.then(async () => {
      if (!vscode.workspace.isTrusted) {return;}
      const scopes: {
        label: string;
        target: vscode.ConfigurationTarget;
        value: "globalValue" | "workspaceValue" | "workspaceFolderValue";
        resource?: vscode.Uri;
      }[] = [
        { label: "User settings", target: vscode.ConfigurationTarget.Global, value: "globalValue" },
        { label: "Workspace settings", target: vscode.ConfigurationTarget.Workspace, value: "workspaceValue" },
      ];
      if (vscode.workspace.workspaceFile) {
        for (const { name, uri } of vscode.workspace.workspaceFolders ?? []) {
          scopes.push({ label: `folder settings for ${name}`, target: vscode.ConfigurationTarget.WorkspaceFolder,
            value: "workspaceFolderValue", resource: uri });
        }
      }
      const failed: string[] = [];
      for (const { label, target, value, resource } of scopes) {
        const config = vscode.workspace.getConfiguration(CONFIG_NAMESPACE, resource);
        const pattern = config.inspect<unknown>(TEST_FILE_PATTERN)?.[value];
        if (typeof pattern !== "string") {continue;}
        try {featurePatterns(undefined, pattern);}
        catch {continue;}
        try {await config.update(TEST_FILE_PATTERN, [pattern], target);}
        catch {failed.push(label);}
      }
      if (failed.length) {
        vscode.window.showWarningMessage(`Could not convert Test File Pattern to a list in ${failed.join(", ")}. ` +
          "Resolve the settings write error and reload the window before using Add Item.");
      }
    });
    return pending;
  };
  subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(migrate),
    vscode.workspace.onDidChangeWorkspaceFolders(({ added }) => (added.length ? migrate() : undefined)));
  return migrate();
}

export class ExtensionConfig {
  private config: vscode.WorkspaceConfiguration;
  private changeListeners: ConfigurationChangeListener[] = [];
  private configChangeSubscription: vscode.Disposable | undefined;

  constructor(
    workspaceConfig?: vscode.WorkspaceConfiguration,
    setupChangeListener = true
  ) {
    this.config = workspaceConfig ?? vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
    if (setupChangeListener) {this.setupConfigurationChangeListener();}
  }

  public static create(
    workspaceConfig?: vscode.WorkspaceConfiguration,
    setupChangeListener = true
  ): ExtensionConfig {
    return new ExtensionConfig(workspaceConfig, setupChangeListener);
  }

  private setupConfigurationChangeListener(): void {
    this.configChangeSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(CONFIG_NAMESPACE)) {
        this.config = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
        this.notifyChangeListeners();
      }
    });
  }

  public addChangeListener(listener: ConfigurationChangeListener): vscode.Disposable {
    this.changeListeners.push(listener);
    return {
      dispose: () => {
        const index = this.changeListeners.indexOf(listener);
        if (index > -1) {this.changeListeners.splice(index, 1);}
      },
    };
  }

  private notifyChangeListeners(): void {
    this.changeListeners.forEach((listener) => listener());
  }

  public get playwrightCommand(): string {
    return this.config.get<string>("playwrightCommand", "npx playwright test");
  }

  public get bddgenCommand(): string {
    return this.config.get<string>("bddgenCommand", "npx bddgen");
  }

  public get reuseGeneratedSpecs(): boolean {
    return this.config.get<boolean>("reuseGeneratedSpecs", true);
  }

  public get batchSelectedTests(): boolean {
    return this.config.get<boolean>("batchSelectedTests", true);
  }

  public get preRunCommand(): string {
    return this.config.get<string>("preRunCommand", "");
  }

  public get workingDirectory(): string {
    return this.config.get<string>("workingDirectory", "");
  }

  public get featuresGenDir(): string {
    const value = this.config.get<string>("featuresGenDir", ".features-gen");
    return value.trim() === "" ? ".features-gen" : value;
  }

  public get enableCodeLens(): boolean {
    return this.config.get<boolean>("enableCodeLens", true);
  }

  public get testFilePattern(): FeaturePatternSetting {
    return this.config.get<FeaturePatternSetting>(TEST_FILE_PATTERN, [DEFAULT_FEATURE_PATTERN]);
  }

  public get parallelExecution(): boolean {
    return this.config.get<boolean>("parallelExecution", false);
  }

  public get maxParallelProcesses(): number {
    return this.config.get<number>("maxParallelProcesses", 4);
  }

  public get reporter(): string {
    return this.config.get<string>("reporter", "list");
  }

  public get useConfigReporters(): boolean {
    return this.config.get<boolean>("useConfigReporters", false);
  }

  public get tags(): string {
    return this.config.get<string>("tags", "");
  }

  public get dryRun(): boolean {
    return this.config.get<boolean>("dryRun", false);
  }

  public get stepDefinitionPaths(): string[] {
    return this.config.get<string[]>("stepDefinitionPaths", [
      "features/steps/**/*.{ts,mts,cts,js,mjs,cjs}",
      "tests/steps/**/*.{ts,mts,cts,js,mjs,cjs}",
      "steps/**/*.{ts,mts,cts,js,mjs,cjs}",
    ]);
  }

  public get stepDefinitionExcludePaths(): string[] {
    return this.config.get<string[]>("stepDefinitionExcludePaths", []);
  }

  public get enableStepDefinitionNavigation(): boolean {
    return this.config.get<boolean>("enableStepDefinitionNavigation", true);
  }

  public get enableStepDiagnostics(): boolean {
    return this.config.get<boolean>("enableStepDiagnostics", true);
  }

  public get enableStepsPanel(): boolean {
    return this.config.get<boolean>("enableStepsPanel", true);
  }

  public get stepAutocompleteMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableStepAutocomplete", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get tagAutocompleteMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableTagAutocomplete", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get stepHoverMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableStepHover", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get stepReferencesMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableStepReferences", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get stepUsageCodeLensMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableStepUsageCodeLens", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get unusedStepDiagnosticsMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableUnusedStepDiagnostics", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get stepLiteralPromotionMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableStepLiteralPromotion", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get tableFormattingMode(): "auto" | "on" | "off" {
    const raw = this.config.get<string>("enableTableFormatting", "auto");
    return raw === "on" || raw === "off" ? raw : "auto";
  }

  public get collapseMarkdownExportSections(): boolean {
    return this.config.get<boolean>("collapseMarkdownExportSections", false);
  }

  public get enableTraceabilityPanel(): boolean {
    return this.config.get<boolean>(TRACEABILITY_PANEL_SETTING, false);
  }

  public get traceabilityPanelPreference(): boolean | undefined {
    return this.hasExplicitValue(TRACEABILITY_PANEL_SETTING)
      ? this.config.get<boolean>(TRACEABILITY_PANEL_SETTING, false)
      : undefined;
  }

  public get hasExplicitXrayConfiguration(): boolean {
    return XRAY_CONFIGURATION_SETTINGS.some((setting) => this.hasExplicitValue(setting));
  }

  public get traceabilityProvider(): string {
    return this.config.get<string>("traceability.provider", "xray");
  }

  public get traceabilityTestTagPrefix(): string {
    return this.config.get<string>("traceability.testTagPrefix", "TEST_");
  }

  public get traceabilityReqTagPrefix(): string {
    return this.config.get<string>("traceability.reqTagPrefix", "REQ_");
  }

  public get storyCriteriaField(): string {
    return this.config.get<string>("stories.criteriaField", "description");
  }

  public get storyCriterionType(): string {
    return this.config.get<string>("stories.criterionType", "Acceptance Criterion");
  }

  public get xraySiteUrl(): string {
    return this.config.get<string>("xray.siteUrl", "");
  }

  public get defectsEnvironment(): string {
    return this.config.get<string>("defects.environment", "");
  }

  public get defectsSuiteId(): string {
    return this.config.inspect?.<string>("defects.suiteId")?.workspaceValue ?? "";
  }

  public get defectsProjects(): readonly string[] {
    return this.config.inspect?.<string[]>("defects.projects")?.workspaceValue ?? [];
  }

  public get testInsightsRetentionDays(): number {
    const value = this.config.inspect?.<number>(TEST_INSIGHTS_RETENTION_SETTING)?.globalValue ?? 30;
    return Number.isSafeInteger(value) && value >= 0 && value <= 3650 ? value : 0;
  }

  public get testInsightsReportPaths(): readonly string[] {
    return this.config.get<readonly string[]>(TEST_INSIGHTS_REPORT_PATHS_SETTING, []);
  }

  public get xrayApiRegion(): string {
    return this.config.get<string>("xray.apiRegion", "global");
  }

  public get xraySyncProjectKeys(): string[] | undefined {
    const keys = this.config.get<string[]>("xray.syncProjectKeys", []);
    return keys.length > 0 || this.hasExplicitValue("xray.syncProjectKeys") ? keys : undefined;
  }

  public get xrayCacheTtlMinutes(): number {
    return this.config.get<number>("xray.cacheTtlMinutes", 15);
  }

  public get xrayDefaultProjectKey(): string {
    return this.config.get<string>("xray.defaultProjectKey", "").trim();
  }

  private static readonly EXECUTION_ISSUE_TYPE_DEFAULT = "Test Execution";

  // An empty or whitespace-only value means "left unset", not "no work type", so it reads as the default.
  public get xrayExecutionIssueType(): string {
    const fallback = ExtensionConfig.EXECUTION_ISSUE_TYPE_DEFAULT;
    const configured = this.config.get<string>("xray.executionIssueType", fallback).trim();
    return configured === "" ? fallback : configured;
  }

  private static readonly REPORT_GLOB_DEFAULT = ["playwright-report/**", "test-results/**/*.zip"];

  public get xrayReportGlob(): string[] {
    const raw = this.config.get<unknown>("xray.reportGlob", ExtensionConfig.REPORT_GLOB_DEFAULT);
    if (!Array.isArray(raw)) {
      return [...ExtensionConfig.REPORT_GLOB_DEFAULT];
    }
    const globs = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
    return globs.length > 0 ? globs : [...ExtensionConfig.REPORT_GLOB_DEFAULT];
  }

  public get xrayAttachTo(): "evidence" | "issue" | "both" {
    const raw = this.config.get<string>("xray.attachTo", "evidence");
    return raw === "issue" || raw === "both" ? raw : "evidence";
  }

  public validate(): void {
    const errors: string[] = [];
    try {featurePatterns(undefined, this.testFilePattern);}
    catch (error) {errors.push(String(error));}
    if (!this.playwrightCommand || this.playwrightCommand.trim() === "") {
      errors.push("playwrightCommand cannot be empty");
    }
    if (
      this.maxParallelProcesses < MAX_PARALLEL_PROCESSES_MIN ||
      this.maxParallelProcesses > MAX_PARALLEL_PROCESSES_MAX
    ) {
      errors.push(
        `maxParallelProcesses must be between ${MAX_PARALLEL_PROCESSES_MIN} and ${MAX_PARALLEL_PROCESSES_MAX}`
      );
    }
    // `reporter` maps onto Playwright's `--reporter`, which accepts a comma-separated list of
    // built-ins and/or custom reporter module paths (the debug command builder even appends
    // ",json" itself). Validate each token, not the whole string, so those legitimate values
    // don't trip a spurious activation warning.
    const builtinReporters = [
      "list", "line", "dot", "html", "json", "junit", "github", "blob", "null",
    ];
    const isReporterModulePath = (token: string): boolean =>
      token.includes("/") || token.includes("\\") || /\.(js|ts|mjs|cjs|mts|cts)$/.test(token);
    const reporterTokens = this.reporter.split(",").map((t) => t.trim());
    if (reporterTokens.some((t) => !builtinReporters.includes(t) && !isReporterModulePath(t))) {
      errors.push(
        `reporter must be a comma-separated list of built-ins (${builtinReporters.join(", ")}) or reporter module paths; got "${this.reporter}"`
      );
    }
    if (!this.traceabilityTestTagPrefix.trim()) {
      errors.push("traceability.testTagPrefix cannot be empty");
    }
    if (!this.traceabilityReqTagPrefix.trim()) {
      errors.push("traceability.reqTagPrefix cannot be empty");
    }
    if (!Number.isFinite(this.xrayCacheTtlMinutes) || this.xrayCacheTtlMinutes <= 0) {
      errors.push("xray.cacheTtlMinutes must be a positive number");
    }
    if (errors.length > 0) {
      throw new Error(`Configuration validation failed: ${errors.join(", ")}`);
    }
  }

  public isValid(): boolean {
    try {
      this.validate();
      return true;
    } catch {
      return false;
    }
  }

  public getValidationErrors(): string[] {
    try {
      this.validate();
      return [];
    } catch (error) {
      return error instanceof Error ? [error.message] : [];
    }
  }

  public reload(): void {
    this.config = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
    this.notifyChangeListeners();
  }

  public dispose(): void {
    this.configChangeSubscription?.dispose();
    this.configChangeSubscription = undefined;
    this.changeListeners = [];
  }

  private hasExplicitValue(setting: string): boolean {
    const inspected = this.config.inspect(setting);
    return inspected?.globalValue !== undefined ||
      inspected?.workspaceValue !== undefined ||
      inspected?.workspaceFolderValue !== undefined;
  }
}
