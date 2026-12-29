import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as vscode from "vscode";
import { __fireFileWatcher, __fireFileWatcherAt, __resetFileWatchers } from "../__mocks__/vscode";
import { ProviderRegistry, shouldRegisterCompletion } from "../../core/provider-registry";
import type { ExtensionConfig } from "../../core/extension-config";
import type { FeatureParser } from "../../parsers/feature-parser";
import { StepResolver } from "../../providers/step-resolver";
import { StepUsageIndex } from "../../providers/step-usage-index";
import { StepDiagnosticsProvider } from "../../providers/step-diagnostics-provider";
import { UnusedStepDiagnosticsProvider } from "../../providers/unused-step-diagnostics-provider";
import type { Logger } from "../../utils/logger";

interface MockableLanguages {
  __counters: {
    codeLensRegisterCount: number;
    codeLensDisposeCount: number;
    definitionRegisterCount: number;
    definitionDisposeCount: number;
    codeActionRegisterCount: number;
    codeActionDisposeCount: number;
    diagnosticCollectionCreateCount: number;
    diagnosticCollectionDisposeCount: number;
    completionRegisterCount: number;
    completionDisposeCount: number;
    hoverRegisterCount: number;
    hoverDisposeCount: number;
    referenceRegisterCount: number;
    referenceDisposeCount: number;
    usageCodeLensRegisterCount: number;
    usageCodeLensDisposeCount: number;
    documentFormattingRegisterCount: number;
    documentFormattingDisposeCount: number;
  };
  __resetCounters: () => void;
}

const lang = vscode.languages as unknown as MockableLanguages;

interface MockableExtensions {
  getExtension: (id: string) => unknown;
  onDidChange: () => { dispose: () => void };
}

const ext = vscode.extensions as unknown as MockableExtensions;

interface FakeConfigOptions {
  enableCodeLens: boolean;
  enableStepDefinitionNavigation: boolean;
  enableStepDiagnostics: boolean;
  stepDefinitionPaths: string[];
  stepAutocompleteMode: "auto" | "on" | "off";
  tagAutocompleteMode: "auto" | "on" | "off";
  unusedStepDiagnosticsMode: "auto" | "on" | "off";
  stepLiteralPromotionMode: "auto" | "on" | "off";
  stepUsageCodeLensMode: "auto" | "on" | "off";
  stepReferencesMode: "auto" | "on" | "off";
  stepHoverMode: "auto" | "on" | "off";
  tableFormattingMode: "auto" | "on" | "off";
  enableStepsPanel: boolean;
  testFilePattern: string;
}

function makeFakeConfig(opts: Partial<FakeConfigOptions> & Pick<FakeConfigOptions, "enableCodeLens" | "enableStepDefinitionNavigation" | "stepDefinitionPaths">): {
  config: ExtensionConfig;
  set: (next: Partial<FakeConfigOptions>) => void;
  fireChange: () => void;
} {
  const state: FakeConfigOptions = {
    enableStepDiagnostics: false,
    stepAutocompleteMode: "off",
    tagAutocompleteMode: "off",
    unusedStepDiagnosticsMode: "off",
    stepLiteralPromotionMode: "off",
    stepUsageCodeLensMode: "off",
    stepReferencesMode: "off",
    stepHoverMode: "off",
    tableFormattingMode: "off",
    enableStepsPanel: false,
    testFilePattern: "**/*.feature",
    ...opts,
  };
  let listener: (() => void) | undefined;
  const config = {
    get enableCodeLens(): boolean { return state.enableCodeLens; },
    get enableStepDefinitionNavigation(): boolean { return state.enableStepDefinitionNavigation; },
    get enableStepDiagnostics(): boolean { return state.enableStepDiagnostics; },
    get stepDefinitionPaths(): string[] { return state.stepDefinitionPaths; },
    get stepAutocompleteMode(): "auto" | "on" | "off" { return state.stepAutocompleteMode; },
    get tagAutocompleteMode(): "auto" | "on" | "off" { return state.tagAutocompleteMode; },
    get unusedStepDiagnosticsMode(): "auto" | "on" | "off" { return state.unusedStepDiagnosticsMode; },
    get stepLiteralPromotionMode(): "auto" | "on" | "off" { return state.stepLiteralPromotionMode; },
    get stepUsageCodeLensMode(): "auto" | "on" | "off" { return state.stepUsageCodeLensMode; },
    get stepReferencesMode(): "auto" | "on" | "off" { return state.stepReferencesMode; },
    get stepHoverMode(): "auto" | "on" | "off" { return state.stepHoverMode; },
    get tableFormattingMode(): "auto" | "on" | "off" { return state.tableFormattingMode; },
    get enableStepsPanel(): boolean { return state.enableStepsPanel; },
    get testFilePattern(): string { return state.testFilePattern; },
    addChangeListener(cb: () => void): { dispose: () => void } {
      listener = cb;
      return { dispose: () => { listener = undefined; } };
    },
  } as unknown as ExtensionConfig;

  return {
    config,
    set: (next) => { Object.assign(state, next); },
    fireChange: () => { listener?.(); },
  };
}

function setCucumberAutocompletePresent(present: boolean): void {
  ext.getExtension = (id: string): unknown =>
    present && id === "alexkrechik.cucumberautocomplete" ? { id, isActive: true } : undefined;
}

const stubFeatureParser = {
  provideScenarioCodeLenses: (): unknown[] => [],
} as unknown as FeatureParser;

const stubLogger = {
  info: (): void => {},
  warn: (): void => {},
  error: (): void => {},
  debug: (): void => {},
} as unknown as Logger;

describe("ProviderRegistry", () => {
  beforeEach(() => {
    lang.__resetCounters();
    setCucumberAutocompletePresent(false);
  });

  afterEach(() => vi.restoreAllMocks());

  it("invalidates cached health when the feature glob changes and reports panel availability", async () => {
    const ctx = makeFakeConfig({ enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [], enableStepsPanel: true });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    const changed = vi.fn();
    registry.onDidChangeStepHealth(changed);
    try {
      registry.applyCurrent();
      await registry.getUsageIndex().getAllUsages();
      expect(await registry.cachedStepUsageSummary()).toEqual({ definitions: 0, unmatched: 0 });
      changed.mockClear();
      ctx.set({ testFilePattern: "other/**/*.feature" });
      ctx.fireChange();
      expect(changed).toHaveBeenCalledOnce();
      expect(await registry.cachedStepUsageSummary()).toBeUndefined();
      changed.mockClear();
      ctx.set({ enableStepsPanel: false });
      ctx.fireChange();
      expect(changed).toHaveBeenCalled();
      expect(registry.stepsPanelActive).toBe(false);
    } finally {registry.dispose();}
  });

  it("withdraws warm health once while incremental feature reads overlap and restores it on completion", async () => {
    __resetFileWatchers();
    const feature = vscode.Uri.file("/ws/cart.feature");
    vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([feature]);
    const read = vi.spyOn(vscode.workspace.fs, "readFile").mockResolvedValue(Buffer.from("Given a basket"));
    const { config } = makeFakeConfig({ enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [], enableStepsPanel: true });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    try {
      registry.applyCurrent();
      const index = registry.getUsageIndex();
      await index.getAllUsages();
      expect(await registry.cachedStepUsageSummary()).toEqual({ definitions: 0, unmatched: 1 });
      const health = vi.fn();
      const usages = vi.fn();
      registry.onDidChangeStepHealth(health);
      index.onDidChangeUsages(usages);
      let finish!: (bytes: Uint8Array) => void;
      read.mockReturnValue(new Promise<Uint8Array>((resolve) => {finish = resolve;}));
      await __fireFileWatcher("change", feature);
      await __fireFileWatcher("change", feature);
      expect(health).toHaveBeenCalledOnce();
      expect(usages).not.toHaveBeenCalled();
      expect(await registry.cachedStepUsageSummary()).toBeUndefined();
      finish(Buffer.from("Given a basket\nWhen I pay"));
      await vi.waitFor(() => expect(health).toHaveBeenCalledTimes(2));
      expect(usages).toHaveBeenCalledOnce();
      expect(await registry.cachedStepUsageSummary()).toEqual({ definitions: 0, unmatched: 2 });
    } finally {registry.dispose();}
  });

  it("reconciles warm health with folder-specific step paths, exclusions and workspace roots", async () => {
    __resetFileWatchers();
    const previous = vscode.workspace.workspaceFolders;
    const app = { name: "app", uri: vscode.Uri.file("/app"), index: 0 };
    const lib = { name: "lib", uri: vscode.Uri.file("/lib"), index: 1 };
    const folders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
    vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders").mockImplementation(folders.event);
    Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [app, lib] });
    const settings = { stepDefinitionPaths: ["custom/*.ts"], stepDefinitionExcludePaths: [] as string[] };
    const defaults = vscode.workspace.getConfiguration();
    vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((_section, resource) =>
      resource === lib.uri ? {
        ...defaults,
        get: (key: string, fallback: unknown) => settings[key as keyof typeof settings] ?? fallback,
      } as vscode.WorkspaceConfiguration : defaults);
    const watch = vi.spyOn(vscode.workspace, "createFileSystemWatcher");
    const file = vscode.Uri.file("/lib/custom/cart.ts");
    const find = vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (include, exclude) => {
      if (typeof include === "string") {return [];}
      if (include.baseUri.fsPath === "/app" && include.pattern === "**/*.feature") {
        return [vscode.Uri.file("/app/cart.feature")];
      }
      return include.baseUri.fsPath === "/lib" && include.pattern === "custom/*.ts" &&
        !String(exclude).includes("**/custom/**") ? [file] : [];
    });
    vi.spyOn(vscode.workspace.fs, "readFile").mockResolvedValue(Buffer.from("Given a basket"));
    vi.spyOn(StepResolver.prototype, "parseStepFile").mockReturnValue([
      { pattern: "a basket", line: 0, regex: /^a basket$/, isRegex: false },
    ]);
    const ctx = makeFakeConfig({ enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["steps/*.ts"], enableStepsPanel: true });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    try {
      registry.applyCurrent();
      expect(find).not.toHaveBeenCalled();
      const index = registry.getUsageIndex();
      const summary = async () => {
        await index.getAllUsages();
        return registry.cachedStepUsageSummary();
      };
      expect(await summary()).toEqual({ definitions: 1, unmatched: 0 });
      const watcher = watch.mock.calls.findIndex(([pattern]) =>
        typeof pattern !== "string" && pattern.baseUri.fsPath === "/lib" && pattern.pattern === "custom/*.ts");
      await __fireFileWatcherAt(watcher, "change", file);
      expect(await registry.cachedStepUsageSummary()).toBeUndefined();
      expect(await summary()).toEqual({ definitions: 1, unmatched: 0 });
      settings.stepDefinitionExcludePaths = ["**/custom/**"];
      ctx.fireChange();
      expect(await summary()).toEqual({ definitions: 0, unmatched: 1 });
      settings.stepDefinitionExcludePaths = [];
      settings.stepDefinitionPaths = ["other/*.ts"];
      ctx.fireChange();
      expect(await summary()).toEqual({ definitions: 0, unmatched: 1 });
      settings.stepDefinitionPaths = ["custom/*.ts"];
      ctx.fireChange();
      expect(await summary()).toEqual({ definitions: 1, unmatched: 0 });
      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [app] });
      folders.fire({ added: [], removed: [lib] });
      expect(await summary()).toEqual({ definitions: 0, unmatched: 1 });
    } finally {
      registry.dispose();
      folders.dispose();
      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: previous });
    }
  });

  it("exposes only the existing cached Steps summary to Workspace Overview", async () => {
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [],
      enableStepsPanel: true,
    });
    const cached = vi.spyOn(StepUsageIndex.prototype, "cachedSummary").mockResolvedValue({ definitions: 4, unmatched: 1 });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    try {
      registry.applyCurrent();
      await expect(registry.cachedStepUsageSummary()).resolves.toEqual({ definitions: 4, unmatched: 1 });
      expect(cached).toHaveBeenCalledOnce();
    } finally {
      registry.dispose();
    }
  });

  it("keeps a concrete Steps summary unavailable until its first scan has completed", async () => {
    const resolver = new StepResolver(stubLogger);
    vi.spyOn(resolver, "loadAllStepDefs").mockResolvedValue([
      { pattern: "a basket", filePath: "/ws/steps/cart.ts", line: 2, regex: /^a basket$/, isRegex: false },
    ]);
    const index = new StepUsageIndex({
      get testFilePattern(): string {return "**/*.feature";},
      get stepDefinitionPaths(): string[] {return ["steps/**/*.ts"];},
    } as ExtensionConfig, resolver, stubLogger);
    try {
      await expect(index.cachedSummary()).resolves.toBeUndefined();
      await index.getAllUsages();
      await expect(index.cachedSummary()).resolves.toEqual({ definitions: 1, unmatched: 0 });
    } finally {
      index.dispose();
    }
  });

  it("keeps cached Steps health unavailable after a scan error until Refresh Steps retries", async () => {
    const resolver = new StepResolver(stubLogger);
    vi.spyOn(resolver, "loadAllStepDefs").mockResolvedValue([]);
    const find = vi.spyOn(vscode.workspace, "findFiles").mockRejectedValueOnce(new Error("unavailable"));
    const index = new StepUsageIndex({
      get testFilePattern(): string {return "**/*.feature";},
      get stepDefinitionPaths(): string[] {return [];},
    } as ExtensionConfig, resolver, stubLogger);
    try {
      await index.getAllUsages();
      await expect(index.cachedSummary()).resolves.toBeUndefined();
      index.rescan();
      await index.getAllUsages();
      await expect(index.cachedSummary()).resolves.toEqual({ definitions: 0, unmatched: 0 });
    } finally {
      find.mockRestore();
      index.dispose();
    }
  });

  it("keeps cached Steps health unavailable after an unreadable feature until Refresh Steps retries", async () => {
    const resolver = new StepResolver(stubLogger);
    vi.spyOn(resolver, "loadAllStepDefs").mockResolvedValue([]);
    const feature = vscode.Uri.file("/ws/checkout.feature");
    const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([feature]);
    const read = vi.spyOn(vscode.workspace.fs, "readFile").mockRejectedValueOnce(new Error("denied"));
    const index = new StepUsageIndex({
      get testFilePattern(): string {return "**/*.feature";},
      get stepDefinitionPaths(): string[] {return [];},
    } as ExtensionConfig, resolver, stubLogger);
    try {
      await index.getAllUsages();
      await expect(index.cachedSummary()).resolves.toBeUndefined();
      index.rescan();
      await index.getAllUsages();
      await expect(index.cachedSummary()).resolves.toEqual({ definitions: 0, unmatched: 0 });
    } finally {
      find.mockRestore();
      read.mockRestore();
      index.dispose();
    }
  });

  it.each([undefined, [], [{ uri: vscode.Uri.file("/ws"), name: "shop", index: 0 }]])(
    "reports project capabilities from discovered features and step definitions for %j", async (folders) => {
      const previous = vscode.workspace.workspaceFolders;
      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: folders });
      const { config } = makeFakeConfig({ enableCodeLens: false, enableStepDefinitionNavigation: false, stepDefinitionPaths: ["steps/*.ts"] });
      vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([vscode.Uri.file("/ws/checkout.feature")]);
      vi.spyOn(StepResolver.prototype, "loadAllStepDefs").mockResolvedValue([
        { pattern: "a basket", filePath: "/ws/steps/cart.ts", line: 2, regex: /^a basket$/, isRegex: false },
      ]);
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      try {
        expect(await registry.projectCapabilities()).toEqual({
          workspace: (folders?.length ?? 0) > 0, featureFiles: 1, stepDefinitions: 1, stepDefinitionPaths: ["steps/*.ts"],
        });
      } finally {
        registry.dispose();
        Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: previous });
      }
    },
  );

  it("rebinds diagnostic watchers on a root change even with the Steps panel disabled", () => {
    const folders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
    vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders").mockImplementation(folders.event);
    const before = vscode.workspace.workspaceFolders;
    const lib = { name: "lib", uri: vscode.Uri.file("/lib"), index: 1 };
    const watch = vi.spyOn(vscode.workspace, "createFileSystemWatcher");
    const ctx = makeFakeConfig({
      enableStepDiagnostics: true, enableStepsPanel: false, stepDefinitionPaths: ["steps/*.ts"],
      unusedStepDiagnosticsMode: "on", enableStepDefinitionNavigation: false, enableCodeLens: false,
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    try {
      registry.applyCurrent();
      watch.mockClear();
      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [...before ?? [], lib] });
      folders.fire({ added: [lib], removed: [] });
      const watchers = watch.mock.calls.filter(([pattern]) => typeof pattern !== "string" && pattern.baseUri.fsPath === "/lib");
      expect(watchers.length).toBeGreaterThanOrEqual(2);
    } finally {
      registry.dispose();
      folders.dispose();
      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: before });
    }
  });

  it("refreshes enabled providers with changed step paths while reusing unchanged registrations", () => {
    vi.spyOn(StepResolver.prototype, "loadAllStepDefs").mockResolvedValue([]);
    const diagnosticsPaths = vi.spyOn(StepDiagnosticsProvider.prototype, "setStepGlobs");
    const unusedPaths = vi.spyOn(UnusedStepDiagnosticsProvider.prototype, "setStepGlobs");
    const ctx = makeFakeConfig({
      enableCodeLens: false, enableStepDefinitionNavigation: true, enableStepDiagnostics: true,
      stepDefinitionPaths: ["steps/*.ts"], stepAutocompleteMode: "on", tagAutocompleteMode: "on",
      stepLiteralPromotionMode: "on", stepReferencesMode: "on", stepHoverMode: "on",
      unusedStepDiagnosticsMode: "on", enableStepsPanel: true,
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    try {
      registry.applyCurrent();
      const initial = { ...lang.__counters };
      registry.applyCurrent();
      expect(lang.__counters).toEqual(initial);
      expect(diagnosticsPaths).not.toHaveBeenCalled();
      expect(unusedPaths).not.toHaveBeenCalled();

      ctx.set({ stepDefinitionPaths: ["steps/*.ts", "support/*.ts"] });
      ctx.fireChange();
      expect(diagnosticsPaths).toHaveBeenCalledWith(["steps/*.ts", "support/*.ts"]);
      expect(unusedPaths).toHaveBeenCalledWith(["steps/*.ts", "support/*.ts"]);
      expect(lang.__counters.completionRegisterCount).toBe(initial.completionRegisterCount + 1);
      expect(lang.__counters.codeActionRegisterCount).toBe(initial.codeActionRegisterCount + 1);
      expect(registry.stepPaths).toEqual(["steps/*.ts", "support/*.ts"]);
      const updated = { ...lang.__counters };
      ctx.fireChange();
      expect(lang.__counters).toEqual(updated);

      ctx.set({ stepLiteralPromotionMode: "off", enableStepDefinitionNavigation: false });
      ctx.fireChange();
      expect(lang.__counters.codeActionDisposeCount).toBe(updated.codeActionDisposeCount + 1);
      expect(registry.stepPaths).toEqual([]);
    } finally { registry.dispose(); }
  });

  it("updates navigation providers when step paths change and removes them when disabled", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"], stepReferencesMode: "on", stepHoverMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    expect(registry.stepReferencesActive).toBe(true);
    expect(registry.hoverActive).toBe(true);
    expect(lang.__counters.referenceRegisterCount).toBe(1);
    expect(lang.__counters.hoverRegisterCount).toBe(1);

    ctx.set({ stepDefinitionPaths: ["tests/steps/**/*.ts"] });
    ctx.fireChange();
    expect(lang.__counters.referenceRegisterCount).toBe(2);
    expect(lang.__counters.referenceDisposeCount).toBe(1);
    expect(lang.__counters.hoverRegisterCount).toBe(2);
    expect(lang.__counters.hoverDisposeCount).toBe(1);

    ctx.set({ stepReferencesMode: "off", stepHoverMode: "off" });
    ctx.fireChange();
    expect(registry.stepReferencesActive).toBe(false);
    expect(registry.hoverActive).toBe(false);
    expect(lang.__counters.referenceDisposeCount).toBe(2);
    expect(lang.__counters.hoverDisposeCount).toBe(2);
    registry.dispose();
  });

  it("scopes references and usage lenses to each folder's current step paths", () => {
    const previous = vscode.workspace.workspaceFolders;
    const app = { name: "app", uri: vscode.Uri.file("/app"), index: 0 };
    const lib = { name: "lib", uri: vscode.Uri.file("/lib"), index: 1 };
    const folders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
    vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders").mockImplementation(folders.event);
    Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [] });
    const fallback = "features/steps/**/*.ts";
    let libGlob = "custom/*.ts";
    const defaults = vscode.workspace.getConfiguration();
    vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((_section, resource) =>
      resource === lib.uri ? {
        ...defaults,
        get: (key: string, fallback: unknown) => key === "stepDefinitionPaths" ? [libGlob] : fallback,
      } as vscode.WorkspaceConfiguration : defaults);
    const references = vi.spyOn(vscode.languages, "registerReferenceProvider");
    const lenses = vi.spyOn(vscode.languages, "registerCodeLensProvider");
    const ctx = makeFakeConfig({
      enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [fallback], stepReferencesMode: "on", stepUsageCodeLensMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    const assertSelectors = (patterns: vscode.GlobPattern[]): void => {
      const expected = patterns.map((pattern) => ({ scheme: "file", pattern }));
      expect(references.mock.lastCall?.[0]).toEqual(expected);
      expect(lenses.mock.lastCall?.[0]).toEqual(expected);
    };
    const appPattern = new vscode.RelativePattern(app, fallback);
    try {
      registry.applyCurrent();
      assertSelectors([fallback]);

      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [app, lib] });
      folders.fire({ added: [app, lib], removed: [] });
      assertSelectors([appPattern, new vscode.RelativePattern(lib, libGlob)]);

      libGlob = "support/*.ts";
      ctx.fireChange();
      assertSelectors([appPattern, new vscode.RelativePattern(lib, libGlob)]);

      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [app] });
      folders.fire({ added: [], removed: [lib] });
      assertSelectors([appPattern]);
      expect(lang.__counters.referenceDisposeCount).toBe(3);
      expect(lang.__counters.usageCodeLensDisposeCount).toBe(3);
    } finally {
      registry.dispose();
      folders.dispose();
      Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: previous });
    }
  });

  it("keeps formatting and usage CodeLens registered only while enabled", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"], tableFormattingMode: "on", stepUsageCodeLensMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    registry.applyCurrent();
    expect(registry.tableFormattingActive).toBe(true);
    expect(registry.usageCodeLensActive).toBe(true);
    expect(registry.stepUsageIndexActive).toBe(true);
    expect(lang.__counters.documentFormattingRegisterCount).toBe(1);
    expect(lang.__counters.usageCodeLensRegisterCount).toBe(1);

    ctx.set({ stepDefinitionPaths: ["tests/steps/**/*.ts"] });
    ctx.fireChange();
    expect(lang.__counters.usageCodeLensRegisterCount).toBe(2);
    expect(lang.__counters.usageCodeLensDisposeCount).toBe(1);

    ctx.set({ tableFormattingMode: "off", stepUsageCodeLensMode: "off" });
    ctx.fireChange();
    expect(registry.tableFormattingActive).toBe(false);
    expect(registry.usageCodeLensActive).toBe(false);
    expect(registry.stepUsageIndexActive).toBe(false);
    expect(lang.__counters.documentFormattingDisposeCount).toBe(1);
    expect(lang.__counters.usageCodeLensDisposeCount).toBe(2);
    registry.dispose();
  });

  it("reuses the shared usage index while unused-step diagnostics changes paths", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false, enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"], unusedStepDiagnosticsMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    const index = registry.getUsageIndex();
    const rescan = vi.spyOn(index, "rescan");
    expect(registry.unusedStepDiagnosticsActive).toBe(true);
    expect(registry.stepUsageIndexActive).toBe(true);

    ctx.set({ stepDefinitionPaths: ["tests/steps/**/*.ts"] });
    ctx.fireChange();
    expect(registry.getUsageIndex()).toBe(index);
    expect(rescan).toHaveBeenCalledTimes(1);
    expect(registry.unusedStepDiagnosticsActive).toBe(true);

    ctx.set({ unusedStepDiagnosticsMode: "off" });
    ctx.fireChange();
    expect(registry.unusedStepDiagnosticsActive).toBe(false);
    expect(registry.stepUsageIndexActive).toBe(false);
    registry.dispose();
  });

  it("short-circuits traceability evidence with sequential, case-insensitive reads", async () => {
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [],
      testFilePattern: "features/**/*.feature",
    });
    Object.defineProperties(config, {
      traceabilityTestTagPrefix: { get: () => "test_" },
      traceabilityReqTagPrefix: { get: () => "req_" },
    });
    const files = ["a.feature", "b.feature", "c.feature"].map((file) =>
      vscode.Uri.file(`/workspace/features/${file}`)
    );
    const findFiles = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue(files);
    let activeReads = 0;
    let maxActiveReads = 0;
    const readFile = vi.spyOn(vscode.workspace.fs, "readFile").mockImplementation(async (uri) => {
      activeReads += 1;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      await Promise.resolve();
      activeReads -= 1;
      return Buffer.from(uri.fsPath.endsWith("b.feature")
        ? "@TeSt_APP-1\nScenario: tagged"
        : "Scenario: untagged");
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);

    await expect(registry.hasTraceabilityTags()).resolves.toBe(true);

    expect(findFiles).toHaveBeenCalledWith(
      "features/**/*.feature",
      expect.stringContaining("node_modules")
    );
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(maxActiveReads).toBe(1);
    registry.dispose();
  });

  it("registers both providers when both settings are initially enabled", () => {
    const { config } = makeFakeConfig({
      enableCodeLens: true,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.codeLensRegisterCount).toBe(1);
    expect(lang.__counters.definitionRegisterCount).toBe(1);
    expect(lang.__counters.codeLensDisposeCount).toBe(0);
    expect(lang.__counters.definitionDisposeCount).toBe(0);
    expect(registry.codeLensActive).toBe(true);
    expect(registry.definitionActive).toBe(true);
    expect(registry.stepPaths).toEqual(["features/steps/**/*.ts"]);
  });

  it("registers nothing when both settings are initially disabled", () => {
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [],
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.codeLensRegisterCount).toBe(0);
    expect(lang.__counters.definitionRegisterCount).toBe(0);
    expect(registry.codeLensActive).toBe(false);
    expect(registry.definitionActive).toBe(false);
  });

  it("disposes the CodeLens registration when enableCodeLens flips to false", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: true,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ enableCodeLens: false });
    ctx.fireChange();

    expect(lang.__counters.codeLensRegisterCount).toBe(1);
    expect(lang.__counters.codeLensDisposeCount).toBe(1);
    expect(registry.codeLensActive).toBe(false);
  });

  it("registers a new CodeLens provider when enableCodeLens flips back to true", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: [],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ enableCodeLens: true });
    ctx.fireChange();

    expect(lang.__counters.codeLensRegisterCount).toBe(1);
    expect(lang.__counters.codeLensDisposeCount).toBe(0);
    expect(registry.codeLensActive).toBe(true);
  });

  it("disposes and re-registers the definition provider when navigation toggles off then on", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["a/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    expect(lang.__counters.definitionRegisterCount).toBe(1);

    ctx.set({ enableStepDefinitionNavigation: false });
    ctx.fireChange();
    expect(lang.__counters.definitionDisposeCount).toBe(1);
    expect(registry.definitionActive).toBe(false);

    ctx.set({ enableStepDefinitionNavigation: true });
    ctx.fireChange();
    expect(lang.__counters.definitionRegisterCount).toBe(2);
    expect(registry.definitionActive).toBe(true);
  });

  it("re-registers the definition provider when stepDefinitionPaths changes", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: true,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["a/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ stepDefinitionPaths: ["b/**/*.ts"] });
    ctx.fireChange();

    expect(lang.__counters.definitionDisposeCount).toBe(1);
    expect(lang.__counters.definitionRegisterCount).toBe(2);
    expect(registry.stepPaths).toEqual(["b/**/*.ts"]);
    expect(lang.__counters.codeLensRegisterCount).toBe(1);
    expect(lang.__counters.codeLensDisposeCount).toBe(0);
  });

  it("does not re-register when stepDefinitionPaths is a new array with identical contents", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["a/**/*.ts", "b/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ stepDefinitionPaths: ["a/**/*.ts", "b/**/*.ts"] });
    ctx.fireChange();

    expect(lang.__counters.definitionRegisterCount).toBe(1);
    expect(lang.__counters.definitionDisposeCount).toBe(0);
  });

  it("handles simultaneous codelens-off and paths-change in a single change event", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: true,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["a/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ enableCodeLens: false, stepDefinitionPaths: ["b/**/*.ts"] });
    ctx.fireChange();

    expect(lang.__counters.codeLensDisposeCount).toBe(1);
    expect(lang.__counters.definitionDisposeCount).toBe(1);
    expect(lang.__counters.definitionRegisterCount).toBe(2);
    expect(registry.codeLensActive).toBe(false);
    expect(registry.definitionActive).toBe(true);
    expect(registry.stepPaths).toEqual(["b/**/*.ts"]);
  });

  it("applyCurrent() is a no-op after dispose()", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: true,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["a/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.dispose();

    const codeLensBefore = lang.__counters.codeLensRegisterCount;
    const definitionBefore = lang.__counters.definitionRegisterCount;

    registry.applyCurrent();

    expect(lang.__counters.codeLensRegisterCount).toBe(codeLensBefore);
    expect(lang.__counters.definitionRegisterCount).toBe(definitionBefore);
    expect(registry.codeLensActive).toBe(false);
    expect(registry.definitionActive).toBe(false);
  });

  it("starts diagnostics + code action provider when enableStepDiagnostics is true", () => {
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      enableStepDiagnostics: true,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
    });
    const before = lang.__counters.diagnosticCollectionCreateCount;
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.diagnosticCollectionCreateCount).toBeGreaterThanOrEqual(before + 1);
    expect(lang.__counters.codeActionRegisterCount).toBe(1);
    expect(registry.diagnosticsActive).toBe(true);
  });

  it("disposes diagnostics + code action provider when enableStepDiagnostics flips to false", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      enableStepDiagnostics: true,
      stepDefinitionPaths: ["a/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ enableStepDiagnostics: false });
    ctx.fireChange();

    expect(lang.__counters.diagnosticCollectionDisposeCount).toBe(1);
    expect(lang.__counters.codeActionDisposeCount).toBe(1);
    expect(registry.diagnosticsActive).toBe(false);
  });

  it("registers the completion provider when mode=auto and cucumberautocomplete is absent", () => {
    setCucumberAutocompletePresent(false);
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
      stepAutocompleteMode: "auto",
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.completionRegisterCount).toBe(1);
    expect(registry.completionActive).toBe(true);
  });

  it("does NOT register the completion provider when mode=auto and cucumberautocomplete is present", () => {
    setCucumberAutocompletePresent(true);
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
      stepAutocompleteMode: "auto",
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.completionRegisterCount).toBe(0);
    expect(registry.completionActive).toBe(false);
  });

  it("does NOT register the completion provider when mode=off, even if cucumberautocomplete is absent", () => {
    setCucumberAutocompletePresent(false);
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
      stepAutocompleteMode: "off",
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.completionRegisterCount).toBe(0);
    expect(registry.completionActive).toBe(false);
  });

  it("registers the completion provider when mode=on, even if cucumberautocomplete is present", () => {
    setCucumberAutocompletePresent(true);
    const { config } = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
      stepAutocompleteMode: "on",
    });
    const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    expect(lang.__counters.completionRegisterCount).toBe(1);
    expect(registry.completionActive).toBe(true);
  });

  it("disposes the completion provider when mode flips from on to off at runtime", () => {
    setCucumberAutocompletePresent(false);
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
      stepAutocompleteMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    expect(lang.__counters.completionRegisterCount).toBe(1);

    ctx.set({ stepAutocompleteMode: "off" });
    ctx.fireChange();

    expect(lang.__counters.completionDisposeCount).toBe(1);
    expect(registry.completionActive).toBe(false);
  });

  it("re-registers the completion provider when mode flips from off back to on", () => {
    setCucumberAutocompletePresent(false);
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["features/steps/**/*.ts"],
      stepAutocompleteMode: "off",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    expect(lang.__counters.completionRegisterCount).toBe(0);

    ctx.set({ stepAutocompleteMode: "on" });
    ctx.fireChange();

    expect(lang.__counters.completionRegisterCount).toBe(1);
    expect(registry.completionActive).toBe(true);
  });

  it("re-registers the completion provider when stepDefinitionPaths changes", () => {
    setCucumberAutocompletePresent(false);
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["a/**/*.ts"],
      stepAutocompleteMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    ctx.set({ stepDefinitionPaths: ["b/**/*.ts"] });
    ctx.fireChange();

    expect(lang.__counters.completionDisposeCount).toBe(1);
    expect(lang.__counters.completionRegisterCount).toBe(2);
  });

  it("disposes the completion provider on dispose()", () => {
    setCucumberAutocompletePresent(false);
    const ctx = makeFakeConfig({
      enableCodeLens: false,
      enableStepDefinitionNavigation: false,
      stepDefinitionPaths: ["a/**/*.ts"],
      stepAutocompleteMode: "on",
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();
    expect(lang.__counters.completionRegisterCount).toBe(1);

    registry.dispose();

    expect(lang.__counters.completionDisposeCount).toBe(1);
    expect(registry.completionActive).toBe(false);
  });

  describe("step literal promotion lifecycle", () => {
    it("registers the literal-promotion code-action provider when mode=on", () => {
      setCucumberAutocompletePresent(false);
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: ["features/steps/**/*.ts"],
        stepLiteralPromotionMode: "on",
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      expect(lang.__counters.codeActionRegisterCount).toBe(1);
      expect(registry.literalPromotionActive).toBe(true);
    });

    it("does NOT register when mode=off", () => {
      setCucumberAutocompletePresent(false);
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: ["features/steps/**/*.ts"],
        stepLiteralPromotionMode: "off",
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      expect(registry.literalPromotionActive).toBe(false);
    });

    it("does NOT register when mode=auto and cucumberautocomplete is present", () => {
      setCucumberAutocompletePresent(true);
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: ["features/steps/**/*.ts"],
        stepLiteralPromotionMode: "auto",
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      expect(registry.literalPromotionActive).toBe(false);
    });

    it("disposes on dispose()", () => {
      setCucumberAutocompletePresent(false);
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: ["features/steps/**/*.ts"],
        stepLiteralPromotionMode: "on",
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      const before = lang.__counters.codeActionDisposeCount;
      registry.dispose();
      expect(lang.__counters.codeActionDisposeCount).toBe(before + 1);
      expect(registry.literalPromotionActive).toBe(false);
    });
  });

  describe("step usage index globs", () => {
    interface UsageIndexInternals {
      stepUsageIndex: { rescan: () => void } | undefined;
    }

    it("rescans the shared StepUsageIndex when stepDefinitionPaths changes", () => {
      setCucumberAutocompletePresent(false);
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: ["a/**/*.ts"],
        stepUsageCodeLensMode: "on",
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();

      const index = (registry as unknown as UsageIndexInternals).stepUsageIndex;
      expect(index).toBeDefined();
      let rescans = 0;
      const original = index!.rescan.bind(index);
      index!.rescan = (): void => {
        rescans += 1;
        original();
      };

      ctx.fireChange();
      expect(rescans).toBe(0);

      ctx.set({ stepDefinitionPaths: ["b/**/*.ts"] });
      ctx.fireChange();
      expect(rescans).toBe(1);
      registry.dispose();
    });
  });

  describe("shouldRegisterCompletion decision matrix", () => {
    it("returns true for mode=on regardless of cucumberautocomplete", () => {
      expect(shouldRegisterCompletion("on", true)).toBe(true);
      expect(shouldRegisterCompletion("on", false)).toBe(true);
    });

    it("returns false for mode=off regardless of cucumberautocomplete", () => {
      expect(shouldRegisterCompletion("off", true)).toBe(false);
      expect(shouldRegisterCompletion("off", false)).toBe(false);
    });

    it("returns true for mode=auto only when cucumberautocomplete is absent", () => {
      expect(shouldRegisterCompletion("auto", false)).toBe(true);
      expect(shouldRegisterCompletion("auto", true)).toBe(false);
    });
  });

  it("disposes both providers and the change listener on dispose()", () => {
    const ctx = makeFakeConfig({
      enableCodeLens: true,
      enableStepDefinitionNavigation: true,
      stepDefinitionPaths: ["a/**/*.ts"],
    });
    const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
    registry.applyCurrent();

    registry.dispose();

    expect(lang.__counters.codeLensDisposeCount).toBe(1);
    expect(lang.__counters.definitionDisposeCount).toBe(1);

    ctx.set({ enableCodeLens: false });
    ctx.fireChange();
    expect(lang.__counters.codeLensRegisterCount).toBe(1);
    expect(lang.__counters.codeLensDisposeCount).toBe(1);
  });

  describe("tag completion lifecycle", () => {
    interface RegistryInternals {
      tagIndex: { dispose: () => void; disposed?: boolean } | undefined;
    }

    function patchTagIndex(registry: ProviderRegistry): { current: () => RegistryInternals["tagIndex"]; lastDisposed: () => boolean } {
      const internals = registry as unknown as RegistryInternals;
      let lastDisposedFlag = false;
      const wrap = (): void => {
        const ti = internals.tagIndex;
        if (!ti) {return;}
        if ((ti as { __wrapped?: boolean }).__wrapped) {return;}
        const originalDispose = ti.dispose.bind(ti);
        ti.dispose = (): void => {
          lastDisposedFlag = true;
          originalDispose();
        };
        (ti as { __wrapped?: boolean }).__wrapped = true;
      };
      return {
        current: () => { wrap(); return internals.tagIndex; },
        lastDisposed: () => lastDisposedFlag,
      };
    }

    it("disposes tagIndex when mode flips to off", () => {
      setCucumberAutocompletePresent(false);
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        tagAutocompleteMode: "on",
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      const probe = patchTagIndex(registry);
      expect(probe.current()).toBeDefined();

      ctx.set({ tagAutocompleteMode: "off" });
      ctx.fireChange();

      expect(probe.lastDisposed()).toBe(true);
      expect((registry as unknown as RegistryInternals).tagIndex).toBeUndefined();
      expect(registry.tagCompletionActive).toBe(false);
    });

    it("re-instantiates tagIndex when testFilePattern changes", () => {
      setCucumberAutocompletePresent(false);
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        tagAutocompleteMode: "on",
        testFilePattern: "features/**/*.feature",
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      const probe = patchTagIndex(registry);
      const first = probe.current();
      expect(first).toBeDefined();

      ctx.set({ testFilePattern: "tests/**/*.feature" });
      ctx.fireChange();

      expect(probe.lastDisposed()).toBe(true);
      const second = (registry as unknown as RegistryInternals).tagIndex;
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
    });

    it("creates a fresh tagIndex on off->on re-toggle (watcher-leak fix supersedes reuse)", () => {
      setCucumberAutocompletePresent(false);
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        tagAutocompleteMode: "on",
        testFilePattern: "**/*.feature",
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      const firstIndex = (registry as unknown as RegistryInternals).tagIndex;
      expect(firstIndex).toBeDefined();

      ctx.set({ tagAutocompleteMode: "off" });
      ctx.fireChange();
      expect((registry as unknown as RegistryInternals).tagIndex).toBeUndefined();

      ctx.set({ tagAutocompleteMode: "on" });
      ctx.fireChange();
      const secondIndex = (registry as unknown as RegistryInternals).tagIndex;
      expect(secondIndex).toBeDefined();
      expect(secondIndex).not.toBe(firstIndex);
    });
  });

  describe("steps panel lifecycle", () => {
    interface MockableWindow {
      __treeViewCounters: { createCount: number; disposeCount: number };
      __resetTreeViewCounters: () => void;
    }
    const win = vscode.window as unknown as MockableWindow;

    beforeEach(() => {
      win.__resetTreeViewCounters();
    });

    it("creates the tree view and the shared usage index when enableStepsPanel is true", () => {
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        enableStepsPanel: true,
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();

      expect(win.__treeViewCounters.createCount).toBe(1);
      expect(registry.stepsPanelActive).toBe(true);
      expect(registry.stepUsageIndexActive).toBe(true);
      registry.dispose();
    });

    it("stays inactive when enableStepsPanel is false", () => {
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        enableStepsPanel: false,
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();

      expect(win.__treeViewCounters.createCount).toBe(0);
      expect(registry.stepsPanelActive).toBe(false);
      expect(registry.stepUsageIndexActive).toBe(false);
      registry.dispose();
    });

    it("disposes the view and reclaims the usage index when toggled off with no other consumers", () => {
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        enableStepsPanel: true,
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      expect(registry.stepsPanelActive).toBe(true);

      ctx.set({ enableStepsPanel: false });
      ctx.fireChange();

      expect(win.__treeViewCounters.disposeCount).toBe(1);
      expect(registry.stepsPanelActive).toBe(false);
      expect(registry.stepUsageIndexActive).toBe(false);
      registry.dispose();
    });

    it("keeps the usage index alive when another consumer still needs it", () => {
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: ["a/**/*.ts"],
        stepUsageCodeLensMode: "on",
        enableStepsPanel: true,
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();
      expect(registry.stepsPanelActive).toBe(true);
      expect(registry.usageCodeLensActive).toBe(true);

      ctx.set({ enableStepsPanel: false });
      ctx.fireChange();

      expect(registry.stepsPanelActive).toBe(false);
      expect(registry.stepUsageIndexActive).toBe(true);
      registry.dispose();
    });

    it("re-creates the view on off->on re-toggle", () => {
      const ctx = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        enableStepsPanel: true,
      });
      const registry = new ProviderRegistry(ctx.config, stubFeatureParser, stubLogger);
      registry.applyCurrent();

      ctx.set({ enableStepsPanel: false });
      ctx.fireChange();
      ctx.set({ enableStepsPanel: true });
      ctx.fireChange();

      expect(win.__treeViewCounters.createCount).toBe(2);
      expect(registry.stepsPanelActive).toBe(true);
      registry.dispose();
    });

    it("disposes the tree view on dispose()", () => {
      const { config } = makeFakeConfig({
        enableCodeLens: false,
        enableStepDefinitionNavigation: false,
        stepDefinitionPaths: [],
        enableStepsPanel: true,
      });
      const registry = new ProviderRegistry(config, stubFeatureParser, stubLogger);
      registry.applyCurrent();

      registry.dispose();

      expect(win.__treeViewCounters.disposeCount).toBe(1);
      expect(registry.stepsPanelActive).toBe(false);
    });
  });
});
