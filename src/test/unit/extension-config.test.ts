import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { ExtensionConfig, migrateFeaturePatternSettings } from "../../core/extension-config";

// A config stub that answers every get() with the getter's own fallback default, so each
// getter returns exactly the default hardcoded in ExtensionConfig, ready to compare against
// the default declared in package.json.
function defaultsOnlyConfig(): vscode.WorkspaceConfiguration {
  return {
    get: <T>(_key: string, defaultValue?: T): T | undefined => defaultValue,
    update: (): Promise<void> => Promise.resolve(),
    inspect: (key: string): { key: string } => ({ key }),
  } as unknown as vscode.WorkspaceConfiguration;
}

function declaredDefaults(): Record<string, unknown> {
  const packageJson = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")
  ) as {
    contributes: { configuration: Array<{ properties: Record<string, { default?: unknown }> }> };
  };
  const result: Record<string, unknown> = {};
  for (const group of packageJson.contributes.configuration) {
    for (const [key, schema] of Object.entries(group.properties)) {
      result[key.replace("playwrightBddRunner.", "")] = schema.default;
    }
  }
  return result;
}

// Maps each declared setting to the ExtensionConfig getter that reads it. A new setting in
// package.json without an entry here fails the completeness test below, by design.
const GETTER_FOR_SETTING: Record<string, (c: ExtensionConfig) => unknown> = {
  playwrightCommand: (c) => c.playwrightCommand,
  bddgenCommand: (c) => c.bddgenCommand,
  reuseGeneratedSpecs: (c) => c.reuseGeneratedSpecs,
  batchSelectedTests: (c) => c.batchSelectedTests,
  preRunCommand: (c) => c.preRunCommand,
  workingDirectory: (c) => c.workingDirectory,
  featuresGenDir: (c) => c.featuresGenDir,
  testFilePattern: (c) => c.testFilePattern,
  enableCodeLens: (c) => c.enableCodeLens,
  parallelExecution: (c) => c.parallelExecution,
  maxParallelProcesses: (c) => c.maxParallelProcesses,
  reporter: (c) => c.reporter,
  useConfigReporters: (c) => c.useConfigReporters,
  tags: (c) => c.tags,
  dryRun: (c) => c.dryRun,
  stepDefinitionPaths: (c) => c.stepDefinitionPaths,
  stepDefinitionExcludePaths: (c) => c.stepDefinitionExcludePaths,
  enableStepDefinitionNavigation: (c) => c.enableStepDefinitionNavigation,
  enableStepDiagnostics: (c) => c.enableStepDiagnostics,
  enableStepsPanel: (c) => c.enableStepsPanel,
  enableStepAutocomplete: (c) => c.stepAutocompleteMode,
  enableTagAutocomplete: (c) => c.tagAutocompleteMode,
  enableStepHover: (c) => c.stepHoverMode,
  enableStepReferences: (c) => c.stepReferencesMode,
  enableStepUsageCodeLens: (c) => c.stepUsageCodeLensMode,
  enableUnusedStepDiagnostics: (c) => c.unusedStepDiagnosticsMode,
  enableStepLiteralPromotion: (c) => c.stepLiteralPromotionMode,
  enableTableFormatting: (c) => c.tableFormattingMode,
  collapseMarkdownExportSections: (c) => c.collapseMarkdownExportSections,
  "defects.environment": (c) => c.defectsEnvironment,
  "defects.suiteId": (c) => c.defectsSuiteId,
  "defects.projects": (c) => c.defectsProjects,
  "testInsights.retentionDays": (c) => c.testInsightsRetentionDays,
  "testInsights.reportPaths": (c) => c.testInsightsReportPaths,
  "traceability.enablePanel": (c) => c.enableTraceabilityPanel,
  "traceability.provider": (c) => c.traceabilityProvider,
  "traceability.testTagPrefix": (c) => c.traceabilityTestTagPrefix,
  "traceability.reqTagPrefix": (c) => c.traceabilityReqTagPrefix,
  "stories.criteriaField": (c) => c.storyCriteriaField,
  "stories.criterionType": (c) => c.storyCriterionType,
  "xray.siteUrl": (c) => c.xraySiteUrl,
  "xray.apiRegion": (c) => c.xrayApiRegion,
  "xray.syncProjectKeys": (c) => c.xraySyncProjectKeys,
  "xray.cacheTtlMinutes": (c) => c.xrayCacheTtlMinutes,
  "xray.defaultProjectKey": (c) => c.xrayDefaultProjectKey,
  "xray.executionIssueType": (c) => c.xrayExecutionIssueType,
  "xray.reportGlob": (c) => c.xrayReportGlob,
  "xray.attachTo": (c) => c.xrayAttachTo,
};

describe("Defects tracking settings", () => {
  it("uses repository workspace settings and ignores user-level tracking defaults", () => {
    const config = defaultsOnlyConfig();
    const inspect = vi.spyOn(config, "inspect");
    inspect.mockImplementation((key) => ({ key, globalValue: "unrelated-suite" } as never));
    const defects = ExtensionConfig.create(config, false);
    expect(defects.defectsSuiteId).toBe("");
    expect(defects.defectsProjects).toEqual([]);
    inspect.mockImplementation((key) => ({
      key, workspaceValue: key === "defects.suiteId" ? "checkout" : ["SHOP", "PAY"],
    } as never));
    expect(defects.defectsSuiteId).toBe("checkout");
    expect(defects.defectsProjects).toEqual(["SHOP", "PAY"]);
  });
});

describe("Test Insights retention", () => {
  it.each([[undefined, 30], [0, 0], [60, 60], [3650, 3650], [-1, 0], [3.5, 0], [3651, 0], ["30", 0]])(
    "reads the user policy %s while ignoring workspace overrides",
    (globalValue, expected) => {
      const config = defaultsOnlyConfig();
      vi.spyOn(config, "inspect").mockReturnValue({ globalValue, workspaceValue: 1, workspaceFolderValue: 2 } as never);
      expect(ExtensionConfig.create(config, false).testInsightsRetentionDays).toBe(expected);
    }
  );
});

describe("ExtensionConfig defaults vs package.json", () => {
  const declared = declaredDefaults();
  const config = ExtensionConfig.create(defaultsOnlyConfig(), false);

  it("covers every setting declared in package.json", () => {
    expect(Object.keys(GETTER_FOR_SETTING).sort()).toEqual(Object.keys(declared).sort());
  });

  it("uses the same six-format glob in each default step root", () => {
    expect(declared["stepDefinitionPaths"]).toEqual([
      "features/steps/**/*.{ts,mts,cts,js,mjs,cjs}",
      "tests/steps/**/*.{ts,mts,cts,js,mjs,cjs}",
      "steps/**/*.{ts,mts,cts,js,mjs,cjs}",
    ]);
    expect(config.stepDefinitionPaths).toEqual(declared["stepDefinitionPaths"]);
  });

  for (const [setting, getter] of Object.entries(GETTER_FOR_SETTING)) {
    it(`getter default for "${setting}" matches the declared default`, () => {
      if (setting === "xray.syncProjectKeys") {
        expect(declared[setting]).toEqual([]);
        expect(getter(config)).toBeUndefined();
        return;
      }
      expect(getter(config)).toEqual(declared[setting]);
    });
  }
});

describe("Test File Pattern settings migration", () => {
  it("waits for trust and ignores removal-only changes in an empty workspace", async () => {
    const grant = vi.spyOn(vscode.workspace, "onDidGrantWorkspaceTrust");
    const changes = vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders");
    const update = vi.fn(async () => {});
    const config = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      ...defaultsOnlyConfig(), update, inspect: () => ({ key: "testFilePattern", globalValue: "checks/*.feature" }),
    } as vscode.WorkspaceConfiguration);
    const previous = Object.getOwnPropertyDescriptors(vscode.workspace);
    const subscriptions: vscode.Disposable[] = [];
    try {
      Object.assign(vscode.workspace, { isTrusted: false, workspaceFile: vscode.Uri.file("/tests.code-workspace"), workspaceFolders: undefined });
      await migrateFeaturePatternSettings(subscriptions);
      expect(config).not.toHaveBeenCalled();
      Object.assign(vscode.workspace, { isTrusted: true });
      await changes.mock.calls[0]![0]({ added: [], removed: [{ name: "tests", index: 0, uri: vscode.Uri.file("/tests") }] });
      expect(config).not.toHaveBeenCalled();
      await grant.mock.calls[0]![0]();
      expect(update).toHaveBeenCalledExactlyOnceWith("testFilePattern", ["checks/*.feature"], vscode.ConfigurationTarget.Global);
    } finally {
      subscriptions.forEach(subscription => subscription.dispose());
      if (!previous.workspaceFile) {Reflect.deleteProperty(vscode.workspace, "workspaceFile");}
      Object.defineProperties(vscode.workspace, previous);
      config.mockRestore();
      changes.mockRestore();
      grant.mockRestore();
    }
  });

  it("keeps failed globs at their saved scopes and retries on the next migration pass", async () => {
    const app = { name: "app", uri: vscode.Uri.file("/app"), index: 0 };
    const api = { name: "api", uri: vscode.Uri.file("/api"), index: 1 };
    const docs = { name: "docs", uri: vscode.Uri.file("/docs"), index: 2 };
    const workspaceGlob = "{ui,api}/**/*.feature";
    const appGlob = "features,more/**/*.feature";
    const globalGlob = "specs/*.feature";
    const docsGlob = "acceptance/**/*.feature";
    const values: { globalValue: unknown; workspaceValue: unknown } = { globalValue: globalGlob, workspaceValue: workspaceGlob };
    const folderValues = new Map<vscode.ConfigurationScope | null | undefined, unknown>([[app.uri, appGlob], [api.uri, " "], [docs.uri, docsGlob]]);
    let workspaceBlocked = true;
    const write = vi.fn(async (resource: vscode.ConfigurationScope | null | undefined, _key: string, value: unknown, target: vscode.ConfigurationTarget) => {
      if (target === vscode.ConfigurationTarget.Global) {values.globalValue = value;}
      else if (target === vscode.ConfigurationTarget.Workspace) {
        if (workspaceBlocked) {throw new Error("Unsaved workspace settings");}
        values.workspaceValue = value;
      } else {
        if (resource === docs.uri) {throw new Error("Read-only folder settings");}
        folderValues.set(resource, value);
      }
    });
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const folderChanges = vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders");
    const getConfiguration = vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((_section, resource) => ({
      ...defaultsOnlyConfig(),
      inspect: () => ({ key: "testFilePattern", ...values, workspaceFolderValue: folderValues.get(resource) }),
      update: (key: string, value: unknown, target: vscode.ConfigurationTarget) => write(resource, key, value, target),
    }) as vscode.WorkspaceConfiguration);
    const priorFile = Object.getOwnPropertyDescriptor(vscode.workspace, "workspaceFile");
    const priorFolders = Object.getOwnPropertyDescriptor(vscode.workspace, "workspaceFolders")!;
    Object.defineProperty(vscode.workspace, "workspaceFile", { configurable: true, value: vscode.Uri.file("/Products.code-workspace") });
    const folders = [app, api];
    Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: folders });
    const subscriptions: vscode.Disposable[] = [];
    try {
      await migrateFeaturePatternSettings(subscriptions);
      expect(write.mock.calls).toEqual([
        [undefined, "testFilePattern", [globalGlob], vscode.ConfigurationTarget.Global],
        [undefined, "testFilePattern", [workspaceGlob], vscode.ConfigurationTarget.Workspace],
        [app.uri, "testFilePattern", [appGlob], vscode.ConfigurationTarget.WorkspaceFolder],
      ]);
      expect(values).toEqual({ globalValue: [globalGlob], workspaceValue: workspaceGlob });
      expect(folderValues.get(app.uri)).toEqual([appGlob]);
      expect(folderValues.get(api.uri)).toBe(" ");
      expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Workspace settings.*reload.*before using Add Item/));

      workspaceBlocked = false;
      folders.push(docs);
      await folderChanges.mock.calls[0]![0]({ added: [docs], removed: [] });
      expect(write.mock.calls.slice(3)).toEqual([
        [undefined, "testFilePattern", [workspaceGlob], vscode.ConfigurationTarget.Workspace],
        [docs.uri, "testFilePattern", [docsGlob], vscode.ConfigurationTarget.WorkspaceFolder],
      ]);
      expect(values.workspaceValue).toEqual([workspaceGlob]);
      expect(folderValues.get(docs.uri)).toBe(docsGlob);
      expect(warning).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenLastCalledWith(expect.stringContaining("folder settings for docs"));
    } finally {
      subscriptions.forEach(subscription => subscription.dispose());
      warning.mockRestore();
      folderChanges.mockRestore();
      getConfiguration.mockRestore();
      if (priorFile) {Object.defineProperty(vscode.workspace, "workspaceFile", priorFile);}
      else {Reflect.deleteProperty(vscode.workspace, "workspaceFile");}
      Object.defineProperty(vscode.workspace, "workspaceFolders", priorFolders);
    }
  });
});

describe("package.json setting organization", () => {
  interface SettingSchema {
    order?: number;
    enum?: unknown[];
    enumDescriptions?: string[];
  }
  const groups = (JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")
  ) as {
    contributes: { configuration: Array<{
      title: string;
      order?: number;
      properties: Record<string, SettingSchema>;
    }> };
  }).contributes.configuration;

  it("uses the stable Execution, Authoring, Compatibility, Defects, Test Insights, Story Explorer, and Xray order", () => {
    expect(groups.map(({ title, order }) => [title, order])).toEqual([
      ["Specwright: Execution", 10],
      ["Specwright: Authoring", 20],
      ["Specwright: Compatibility", 30],
      ["Specwright: Defects", 35],
      ["Specwright: Test Insights", 36],
      ["Specwright: Story Explorer", 37],
      ["Specwright: Xray", 40],
    ]);
  });

  it("gives every property an explicit increasing order within its group", () => {
    for (const group of groups) {
      const orders = Object.values(group.properties).map(({ order }) => order);
      expect(orders.every((order) => typeof order === "number"), group.title).toBe(true);
      expect(orders, group.title).toEqual([...orders].sort((a, b) => a! - b!));
      expect(new Set(orders).size, group.title).toBe(orders.length);
    }
  });

  it("aligns enum descriptions with every enum value", () => {
    for (const group of groups) {
      for (const [setting, schema] of Object.entries(group.properties)) {
        if (!schema.enum) {continue;}
        expect(schema.enumDescriptions, setting).toHaveLength(schema.enum.length);
      }
    }
  });
});

describe("ExtensionConfig.validate", () => {
  function configReturning(values: Record<string, unknown>): vscode.WorkspaceConfiguration {
    return {
      get: <T>(key: string, defaultValue?: T): T | undefined =>
        key in values ? (values[key] as T) : defaultValue,
      update: (): Promise<void> => Promise.resolve(),
      inspect: (key: string): { key: string } => ({ key }),
    } as unknown as vscode.WorkspaceConfiguration;
  }

  it.each(["on", "off", "invalid"])("honors explicit authoring modes and safely defaults unknown values: %s", (mode) => {
    const settings = ["enableStepAutocomplete", "enableTagAutocomplete", "enableStepHover", "enableStepReferences",
      "enableStepUsageCodeLens", "enableUnusedStepDiagnostics", "enableStepLiteralPromotion", "enableTableFormatting"];
    const config = ExtensionConfig.create(configReturning(Object.fromEntries(settings.map((key) => [key, mode]))), false);
    for (const setting of settings) { expect(GETTER_FOR_SETTING[setting]!(config)).toBe(mode === "invalid" ? "auto" : mode); }
  });

  it("reports every empty required command or traceability prefix and keeps a usable generation directory", () => {
    const config = ExtensionConfig.create(configReturning({ playwrightCommand: " ", "traceability.testTagPrefix": " ",
      "traceability.reqTagPrefix": "", featuresGenDir: "   " }), false);
    expect(config.featuresGenDir).toBe(".features-gen");
    expect(config.isValid()).toBe(false);
    const errors = config.getValidationErrors().join("\n");
    expect(errors).toContain("playwrightCommand");
    expect(errors).toContain("traceability.testTagPrefix cannot be empty");
    expect(errors).toContain("traceability.reqTagPrefix cannot be empty");
  });

  it("refreshes cached values before notifying listeners for relevant workspace changes", () => {
    const changed = new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
    const subscription = vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation(changed.event);
    const read = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(configReturning({ featuresGenDir: "generated-new" }));
    const config = ExtensionConfig.create(configReturning({ featuresGenDir: "generated-old" }));
    const seen: string[] = []; config.addChangeListener(() => seen.push(config.featuresGenDir));
    changed.fire({ affectsConfiguration: () => false } as unknown as vscode.ConfigurationChangeEvent);
    expect(seen).toEqual([]);
    changed.fire({ affectsConfiguration: (name: string) => name === "playwrightBddRunner" } as vscode.ConfigurationChangeEvent);
    expect(seen).toEqual(["generated-new"]);
    config.dispose(); changed.dispose(); read.mockRestore(); subscription.mockRestore();
  });

  it("accepts the declared defaults", () => {
    expect(() => ExtensionConfig.create(defaultsOnlyConfig(), false).validate()).not.toThrow();
  });

  it("rejects maxParallelProcesses outside 1..16", () => {
    expect(() =>
      ExtensionConfig.create(configReturning({ maxParallelProcesses: 0 }), false).validate()
    ).toThrow(/maxParallelProcesses/);
    expect(() =>
      ExtensionConfig.create(configReturning({ maxParallelProcesses: 17 }), false).validate()
    ).toThrow(/maxParallelProcesses/);
  });

  it("rejects an empty testFilePattern and an unknown reporter", () => {
    expect(() =>
      ExtensionConfig.create(configReturning({ testFilePattern: " " }), false).validate()
    ).toThrow(/testFilePattern/);
    expect(() =>
      ExtensionConfig.create(configReturning({ reporter: "tap" }), false).validate()
    ).toThrow(/reporter/);
  });

  it("accepts a feature glob array and validates both setting shapes", () => {
    const patterns = ["apps/ui/**/*.feature", "apps/api/**/*.feature"];
    const config = ExtensionConfig.create(configReturning({ testFilePattern: patterns }), false);
    expect(config.testFilePattern).toEqual(patterns);
    expect(() => config.validate()).not.toThrow();

    for (const testFilePattern of [[], ["valid", 10], Array(65).fill("*.feature"), "a".repeat(2049), ["a".repeat(2049)]]) {
      expect(() => ExtensionConfig.create(configReturning({ testFilePattern }), false).validate()).toThrow(/testFilePattern/);
    }
  });

  it("accepts extra built-ins, module paths, and comma-separated reporter lists", () => {
    for (const reporter of ["github", "blob", "null", "list,json", "./my-reporter.ts", "reporters/custom.js"]) {
      expect(() =>
        ExtensionConfig.create(configReturning({ reporter }), false).validate()
      ).not.toThrow();
    }
  });

  it("rejects a non-positive xray.cacheTtlMinutes", () => {
    expect(() =>
      ExtensionConfig.create(configReturning({ "xray.cacheTtlMinutes": 0 }), false).validate()
    ).toThrow(/cacheTtlMinutes/);
    expect(() =>
      ExtensionConfig.create(configReturning({ "xray.cacheTtlMinutes": -5 }), false).validate()
    ).toThrow(/cacheTtlMinutes/);
  });

  it("rejects a reporter list with an empty or unknown token", () => {
    expect(() =>
      ExtensionConfig.create(configReturning({ reporter: "list," }), false).validate()
    ).toThrow(/reporter/);
    expect(() =>
      ExtensionConfig.create(configReturning({ reporter: "list,tap" }), false).validate()
    ).toThrow(/reporter/);
  });
});

describe("ExtensionConfig xray publish settings", () => {
  function configReturning(values: Record<string, unknown>): vscode.WorkspaceConfiguration {
    return {
      get: <T>(key: string, defaultValue?: T): T | undefined => (key in values ? (values[key] as T) : defaultValue),
      update: (): Promise<void> => Promise.resolve(),
      inspect: (key: string): { key: string } => ({ key }),
    } as unknown as vscode.WorkspaceConfiguration;
  }

  it("keeps a valid reportGlob and attachTo", () => {
    const config = ExtensionConfig.create(
      configReturning({ "xray.reportGlob": ["reports/**"], "xray.attachTo": "both" }),
      false
    );
    expect(config.xrayReportGlob).toEqual(["reports/**"]);
    expect(config.xrayAttachTo).toBe("both");
  });

  it("falls back to the default reportGlob for a non-array or all-empty value", () => {
    const dflt = ["playwright-report/**", "test-results/**/*.zip"];
    expect(ExtensionConfig.create(configReturning({ "xray.reportGlob": "nope" }), false).xrayReportGlob).toEqual(dflt);
    expect(ExtensionConfig.create(configReturning({ "xray.reportGlob": ["", "  "] }), false).xrayReportGlob).toEqual(dflt);
  });

  it("drops non-string reportGlob entries", () => {
    const config = ExtensionConfig.create(configReturning({ "xray.reportGlob": ["ok/**", 42, null] }), false);
    expect(config.xrayReportGlob).toEqual(["ok/**"]);
  });

  it("falls back to 'evidence' for an unknown attachTo value", () => {
    expect(ExtensionConfig.create(configReturning({ "xray.attachTo": "elsewhere" }), false).xrayAttachTo).toBe("evidence");
  });

  it("trims the execution issue type and reads a blank one as the default", () => {
    const configured = configReturning({ "xray.executionIssueType": "  Sub-Test Execution  " });
    expect(ExtensionConfig.create(configured, false).xrayExecutionIssueType).toBe("Sub-Test Execution");
    const blank = configReturning({ "xray.executionIssueType": "   " });
    expect(ExtensionConfig.create(blank, false).xrayExecutionIssueType).toBe("Test Execution");
  });
});

describe("ExtensionConfig traceability preference", () => {
  function inspectedConfig(
    effective: boolean,
    inspection: Record<string, unknown>
  ): vscode.WorkspaceConfiguration {
    return {
      get: <T>(key: string, fallback?: T): T | undefined =>
        key === "traceability.enablePanel" ? (effective as T) : fallback,
      update: (): Promise<void> => Promise.resolve(),
      inspect: (key: string): Record<string, unknown> =>
        key === "traceability.enablePanel" ? { key, ...inspection } : { key },
    } as unknown as vscode.WorkspaceConfiguration;
  }

  it("distinguishes the clean-install default from explicit false at supported scopes", () => {
    const clean = ExtensionConfig.create(inspectedConfig(false, {}), false);
    const globalFalse = ExtensionConfig.create(
      inspectedConfig(false, { globalValue: false }),
      false
    );
    const workspaceFalse = ExtensionConfig.create(
      inspectedConfig(false, { workspaceValue: false }),
      false
    );

    expect(clean.traceabilityPanelPreference).toBeUndefined();
    expect(globalFalse.traceabilityPanelPreference).toBe(false);
    expect(workspaceFalse.traceabilityPanelPreference).toBe(false);
  });

  it("detects existing Xray configuration without treating defaults as user settings", () => {
    const configured = {
      get: <T>(_key: string, fallback?: T): T | undefined => fallback,
      update: (): Promise<void> => Promise.resolve(),
      inspect: (key: string): Record<string, unknown> =>
        key === "xray.siteUrl" ? { key, workspaceValue: "acme.atlassian.net" } : { key },
    } as unknown as vscode.WorkspaceConfiguration;

    expect(ExtensionConfig.create(defaultsOnlyConfig(), false).hasExplicitXrayConfiguration)
      .toBe(false);
    expect(ExtensionConfig.create(configured, false).hasExplicitXrayConfiguration).toBe(true);
  });
});

describe("ExtensionConfig sync project list", () => {
  function syncProjectConfig(
    effective: string[],
    inspection: Record<string, unknown>
  ): vscode.WorkspaceConfiguration {
    return {
      get: <T>(key: string, fallback?: T): T | undefined =>
        key === "xray.syncProjectKeys" ? effective as T : fallback,
      update: (): Promise<void> => Promise.resolve(),
      inspect: (key: string): Record<string, unknown> =>
        key === "xray.syncProjectKeys" ? { key, ...inspection } : { key },
    } as unknown as vscode.WorkspaceConfiguration;
  }

  it("derives the sync scope when the default empty list was never saved", () => {
    expect(ExtensionConfig.create(syncProjectConfig([], {}), false).xraySyncProjectKeys).toBeUndefined();
  });

  it.each(["globalValue", "workspaceValue", "workspaceFolderValue"])(
    "keeps an explicitly cleared list at the %s scope as an empty sync selection",
    (scope) => {
      expect(
        ExtensionConfig.create(syncProjectConfig([], { [scope]: [] }), false).xraySyncProjectKeys
      ).toEqual([]);
    }
  );

  it("keeps selected projects even when the inspection value is unavailable", () => {
    expect(
      ExtensionConfig.create(syncProjectConfig(["CALC"], {}), false).xraySyncProjectKeys
    ).toEqual(["CALC"]);
  });

  it("keeps a confirmed clear after reload, then derives again when the setting is reset", () => {
    let current = syncProjectConfig(["CALC"], { workspaceValue: ["CALC"] });
    const getConfiguration = vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(
      () => current
    );
    const config = ExtensionConfig.create(current, false);

    try {
      expect(config.xraySyncProjectKeys).toEqual(["CALC"]);

      current = syncProjectConfig([], { workspaceValue: [] });
      config.reload();
      expect(config.xraySyncProjectKeys).toEqual([]);

      current = syncProjectConfig([], {});
      config.reload();
      expect(config.xraySyncProjectKeys).toBeUndefined();
    } finally {
      getConfiguration.mockRestore();
    }
  });
});

describe("ExtensionConfig change listeners", () => {
  it("notifies on reload and stops after the listener subscription is disposed", () => {
    const config = ExtensionConfig.create(defaultsOnlyConfig(), false);
    let calls = 0;
    const subscription = config.addChangeListener(() => {
      calls += 1;
    });

    config.reload();
    expect(calls).toBe(1);

    subscription.dispose();
    config.reload();
    expect(calls).toBe(1);
  });

  it("drops all listeners on dispose()", () => {
    const config = ExtensionConfig.create(defaultsOnlyConfig(), false);
    let calls = 0;
    config.addChangeListener(() => {
      calls += 1;
    });

    config.dispose();
    config.reload();

    expect(calls).toBe(0);
  });
});
