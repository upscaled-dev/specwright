import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as vscode from "vscode";
import { StepUsageIndex } from "../../providers/step-usage-index";
import { StepResolver, ParsedStepDefWithFile } from "../../providers/step-resolver";
import type { ExtensionConfig } from "../../core/extension-config";
import type { Logger } from "../../utils/logger";
import { FEATURE, stepWorkspace } from "./helpers/step-workspace";

const stubLogger = {
  info: (): void => {},
  warn: (): void => {},
  error: (): void => {},
  debug: (): void => {},
} as unknown as Logger;

function makeConfig(opts: {
  pattern?: string;
  stepPaths?: string[];
}): ExtensionConfig {
  return {
    testFilePattern: opts.pattern ?? "**/*.feature",
    stepDefinitionPaths: opts.stepPaths ?? ["features/steps/**/*.ts"],
  } as unknown as ExtensionConfig;
}

interface FakeWatcher {
  onDidCreate: (cb: (uri: vscode.Uri) => void) => { dispose: () => void };
  onDidChange: (cb: (uri: vscode.Uri) => void) => { dispose: () => void };
  onDidDelete: (cb: (uri: vscode.Uri) => void) => { dispose: () => void };
  dispose: () => void;
  triggerChange: (uri: vscode.Uri) => void;
  triggerCreate: (uri: vscode.Uri) => void;
  triggerDelete: (uri: vscode.Uri) => void;
  disposed: boolean;
  pattern: string;
}

function makeFakeWatcher(pattern: string): FakeWatcher {
  const changeHandlers: Array<(uri: vscode.Uri) => void> = [];
  const createHandlers: Array<(uri: vscode.Uri) => void> = [];
  const deleteHandlers: Array<(uri: vscode.Uri) => void> = [];
  const watcher: FakeWatcher = {
    pattern,
    onDidChange: (cb) => {
      changeHandlers.push(cb);
      return { dispose: () => {} };
    },
    onDidCreate: (cb) => {
      createHandlers.push(cb);
      return { dispose: () => {} };
    },
    onDidDelete: (cb) => {
      deleteHandlers.push(cb);
      return { dispose: () => {} };
    },
    dispose: () => {
      watcher.disposed = true;
    },
    triggerChange: (uri) => {
      for (const h of changeHandlers) {h(uri);}
    },
    triggerCreate: (uri) => {
      for (const h of createHandlers) {h(uri);}
    },
    triggerDelete: (uri) => {
      for (const h of deleteHandlers) {h(uri);}
    },
    disposed: false,
  };
  return watcher;
}

function encode(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf-8"));
}

function defOf(
  pattern: string,
  filePath: string,
  line: number,
  isRegex = false
): ParsedStepDefWithFile {
  return {
    pattern,
    filePath,
    line,
    isRegex,
    regex: isRegex
      ? new RegExp(`^${pattern}$`)
      : new RegExp(`^${pattern.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  };
}

function makeResolverWithDefs(defs: ParsedStepDefWithFile[]): StepResolver {
  const resolver = new StepResolver();
  resolver.loadAllStepDefs = async (): Promise<ParsedStepDefWithFile[]> => defs;
  return resolver;
}

describe("StepUsageIndex", () => {
  const originalFindFiles = vscode.workspace.findFiles;
  const originalCreateWatcher = vscode.workspace.createFileSystemWatcher;
  const originalReadFile = vscode.workspace.fs.readFile;
  let findFilesMock: ReturnType<typeof vi.fn>;
  let readFileMock: ReturnType<typeof vi.fn>;
  let watchers: FakeWatcher[];
  let featureContents: Map<string, string>;

  beforeEach(() => {
    featureContents = new Map();
    findFilesMock = vi.fn(async (pattern: string) => {
      if (pattern.endsWith(".feature") || pattern.includes("feature")) {
        return Array.from(featureContents.keys()).map((p) => vscode.Uri.file(p));
      }
      return [];
    });
    readFileMock = vi.fn(async (uri: { fsPath: string }) => {
      const content = featureContents.get(uri.fsPath);
      if (content === undefined) {throw new Error(`no content for ${uri.fsPath}`);}
      return encode(content);
    });
    watchers = [];
    (vscode.workspace as { findFiles: unknown }).findFiles = findFilesMock;
    (vscode.workspace.fs as { readFile: unknown }).readFile = readFileMock;
    (vscode.workspace as { createFileSystemWatcher: unknown }).createFileSystemWatcher = (
      pattern: string
    ): FakeWatcher => {
      const w = makeFakeWatcher(pattern);
      watchers.push(w);
      return w;
    };
  });

  afterEach(() => {
    (vscode.workspace as { findFiles: unknown }).findFiles = originalFindFiles;
    (vscode.workspace.fs as { readFile: unknown }).readFile = originalReadFile;
    (vscode.workspace as { createFileSystemWatcher: unknown }).createFileSystemWatcher = originalCreateWatcher;
  });

  it.each(["definitions", "discovery"] as const)("does not continue a scan disposed during %s", async (stage) => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const resolver = makeResolverWithDefs([def]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    if (stage === "definitions") {
      resolver.loadAllStepDefs = async () => { entered(); await held; return [def]; };
    } else {
      findFilesMock.mockImplementation(async () => { entered(); await held; return [vscode.Uri.file("/ws/a.feature")]; });
    }
    const index = new StepUsageIndex(makeConfig({}), resolver, stubLogger);
    const pending = index.getAllUsages();
    await started;
    index.dispose();
    release();
    expect(await pending).toEqual(new Map());
    expect(readFileMock).not.toHaveBeenCalled();
    if (stage === "definitions") { expect(findFilesMock).not.toHaveBeenCalled(); }
  });

  function holdFirstBatch() {
    const source = "Feature: Cart\nScenario: Order\nGiven a basket";
    for (let i = 0; i < 70; i++) {featureContents.set(`/ws/cart-${i}.feature`, source);}
    let release!: () => void;
    const held = new Promise<void>((resolve) => {release = resolve;});
    let start!: () => void;
    const started = new Promise<void>((resolve) => {start = resolve;});
    readFileMock.mockImplementationOnce(async () => {start(); await held; return encode(source);});
    return { started, release };
  }

  it("bounds initial reads and gives watcher updates priority over queued files", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const changed = vscode.Uri.file("/ws/cart-68.feature");
    const removed = vscode.Uri.file("/ws/cart-69.feature");
    const { started, release } = holdFirstBatch();
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([def]), stubLogger);
    const completed = vi.fn();
    const usages = index.getUsagesForDef(def).then((result) => {completed(); return result;});
    const summary = index.cachedSummary();
    await started;
    expect(readFileMock).toHaveBeenCalledTimes(32);
    expect(completed).not.toHaveBeenCalled();

    featureContents.set(changed.fsPath, "Feature: Cart\nScenario: Order\nWhen I pay");
    featureContents.delete(removed.fsPath);
    watchers[0]!.triggerChange(changed);
    watchers[0]!.triggerDelete(removed);
    release();

    const found = await usages;
    expect(found).toHaveLength(68);
    expect(found.map(({ featurePath }) => featurePath)).not.toContain(changed.fsPath);
    expect(readFileMock.mock.calls.filter(([uri]) => uri.fsPath === changed.fsPath)).toHaveLength(1);
    expect(readFileMock.mock.calls.filter(([uri]) => uri.fsPath === removed.fsPath)).toHaveLength(0);
    expect((await index.getUnmatchedSteps()).get(changed.fsPath)?.map(({ text }) => text)).toEqual(["I pay"]);
    expect(await summary).toEqual({ definitions: 1, unmatched: 1 });
    index.dispose();
  });

  it.each(["refresh", "dispose"] as const)("drops queued reads on %s", async (retire) => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const { started, release } = holdFirstBatch();
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([def]), stubLogger);
    const pending = index.getUsagesForDef(def);
    await started;
    expect(readFileMock).toHaveBeenCalledTimes(32);
    const replacement = "/ws/replacement.feature";
    featureContents.clear();
    featureContents.set(replacement, "Feature: Cart\nScenario: Order\nGiven a basket");
    if (retire === "refresh") {await index.refresh();}
    else {index.dispose();}
    release();

    expect((await pending).map(({ featurePath }) => featurePath)).toEqual(retire === "refresh" ? [replacement] : []);
    expect(readFileMock).toHaveBeenCalledTimes(retire === "refresh" ? 33 : 32);
    index.dispose();
  });

  it.each(["success", "error"] as const)("ignores late %s from retired definition scans", async (result) => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const resolver = makeResolverWithDefs([def]);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {finish = resolve;});
    vi.spyOn(resolver, "loadAllStepDefs").mockImplementationOnce(async () => {
      await held;
      if (result === "error") {throw new Error("old scan");}
      return [];
    });
    const index = new StepUsageIndex(makeConfig({}), resolver, stubLogger);
    const old = index.getAllUsages();
    const earlier = index.cachedSummary();
    await index.refresh();
    finish();
    await old;
    expect(await earlier).toBeUndefined();
    expect(await index.cachedSummary()).toEqual({ definitions: 1, unmatched: 0 });
    index.dispose();
  });

  it("keeps active queries on the replacement scan when a retired scan finishes first", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const resolver = makeResolverWithDefs([def]);
    let retire!: (defs: ParsedStepDefWithFile[]) => void;
    vi.spyOn(resolver, "loadAllStepDefs").mockReturnValueOnce(new Promise((resolve) => {retire = resolve;}));
    const feature = "/ws/a.feature";
    featureContents.set(feature, "Feature: Cart\nScenario: Order\nGiven a basket\nWhen I pay");
    let finishRead!: (bytes: Uint8Array) => void;
    readFileMock.mockReturnValueOnce(new Promise<Uint8Array>((resolve) => {finishRead = resolve;}));
    const index = new StepUsageIndex(makeConfig({}), resolver, stubLogger);
    const all = index.getAllUsages();
    const usages = index.getUsagesForDef(def);
    const count = index.countUsagesForDef(def);
    const unmatched = index.getUnmatchedSteps();
    const stale = index.cachedSummary();
    const refresh = index.refresh();
    await vi.waitFor(() => expect(readFileMock).toHaveBeenCalledOnce());
    retire([]);
    expect(await stale).toBeUndefined();
    finishRead(encode(featureContents.get(feature)!));
    await refresh;
    const expected = [{ featurePath: feature, keyword: "Given", line: 2, stepText: "a basket" }];
    expect((await all).get(def)).toEqual(expected);
    expect(await usages).toEqual(expected);
    expect(await count).toBe(1);
    expect((await unmatched).get(feature)?.map((step) => step.text)).toEqual(["I pay"]);
    expect(readFileMock).toHaveBeenCalledOnce();
    index.dispose();
  });

  it("waits for a watcher read that supersedes the initial feature read", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const feature = vscode.Uri.file("/ws/cart.feature");
    featureContents.set(feature.fsPath, "Given the original");
    let finishOriginal!: (bytes: Uint8Array) => void;
    let finishReplacement!: (bytes: Uint8Array) => void;
    readFileMock
      .mockReturnValueOnce(new Promise<Uint8Array>((resolve) => {finishOriginal = resolve;}))
      .mockReturnValueOnce(new Promise<Uint8Array>((resolve) => {finishReplacement = resolve;}));
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([def]), stubLogger);
    const all = index.getAllUsages();
    const count = index.countUsagesForDef(def);
    const usages = index.getUsagesForDef(def);
    const unmatched = index.getUnmatchedSteps();
    await vi.waitFor(() => expect(readFileMock).toHaveBeenCalledOnce());
    watchers[0]!.triggerChange(feature);
    finishOriginal(encode("Given the original"));
    expect(await index.cachedSummary()).toBeUndefined();
    finishReplacement(encode("Given a basket\nWhen I pay"));
    const expected = [{ featurePath: feature.fsPath, keyword: "Given", line: 0, stepText: "a basket" }];
    expect((await all).get(def)).toEqual(expected);
    expect(await count).toBe(1);
    expect(await usages).toEqual(expected);
    expect((await unmatched).get(feature.fsPath)?.map((step) => step.text)).toEqual(["I pay"]);
    expect(await index.cachedSummary()).toEqual({ definitions: 1, unmatched: 1 });
    index.dispose();
  });

  it.each(["delete", "dispose", "refresh"] as const)("releases a query when %s retires a pending edit", async (action) => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const feature = vscode.Uri.file("/ws/cart.feature");
    featureContents.set(feature.fsPath, "Given a basket");
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([def]), stubLogger);
    await index.refresh();
    let finish!: (bytes: Uint8Array) => void;
    readFileMock.mockReturnValueOnce(new Promise<Uint8Array>((resolve) => {finish = resolve;}));
    watchers[0]!.triggerChange(feature);
    const count = index.countUsagesForDef(def);
    expect(await index.cachedSummary()).toBeUndefined();
    if (action === "delete") {watchers[0]!.triggerDelete(feature);}
    if (action === "dispose") {index.dispose();}
    if (action === "refresh") {await index.refresh();}
    expect(await count).toBe(action === "refresh" ? 1 : 0);
    finish(encode("Given a basket\nAnd a basket"));
    expect(await index.countUsagesForDef(def)).toBe(action === "refresh" ? 1 : 0);
    index.dispose();
  });

  it("projects warm queries before a refresh can clear the validated scan", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    const feature = "/ws/cart.feature";
    featureContents.set(feature, "Given a basket\nWhen I pay");
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([def]), stubLogger);
    await index.refresh();
    const all = index.getAllUsages();
    const count = index.countUsagesForDef(def);
    const usages = index.getUsagesForDef(def);
    const unmatched = index.getUnmatchedSteps();
    await Promise.resolve();
    featureContents.set(feature, "When I leave");
    const refresh = index.refresh();
    expect((await all).get(def)?.map((usage) => usage.stepText)).toEqual(["a basket"]);
    expect(await count).toBe(1);
    expect((await usages).map((usage) => usage.stepText)).toEqual(["a basket"]);
    expect((await unmatched).get(feature)?.map((step) => step.text)).toEqual(["I pay"]);
    await refresh;
    expect(await index.countUsagesForDef(def)).toBe(0);
    index.dispose();
  });

  it("prevents a retired search from replacing a newer file list and its watchers", async () => {
    const resolver = new StepResolver(stubLogger);
    const globs = ["steps/*.ts"];
    let finish!: (uris: vscode.Uri[]) => void;
    findFilesMock.mockReturnValueOnce(new Promise<vscode.Uri[]>((resolve) => {finish = resolve;}));
    const old = resolver.findStepFiles(globs);
    resolver.invalidateFileList();
    findFilesMock.mockResolvedValueOnce([vscode.Uri.file("/ws/new.ts")]);
    expect(await resolver.findStepFiles(globs)).toEqual(["/ws/new.ts"]);
    finish([vscode.Uri.file("/ws/old.ts")]);
    await old;
    expect(await resolver.findStepFiles(globs)).toEqual(["/ws/new.ts"]);
    expect(watchers).toHaveLength(1);
    resolver.dispose();
  });

  it("discards late listing errors and late reads from replaced feature scans", async () => {
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([]), stubLogger);
    let reject!: (error: Error) => void;
    findFilesMock.mockReturnValueOnce(new Promise<vscode.Uri[]>((_resolve, fail) => {reject = fail;}));
    const older = index.getUnmatchedSteps();
    await vi.waitFor(() => expect(findFilesMock).toHaveBeenCalledOnce());
    const uri = vscode.Uri.file("/ws/a.feature");
    featureContents.set(uri.fsPath, "Feature: Cart\nScenario: Order\nGiven a basket");
    let failRead!: (error: Error) => void;
    readFileMock.mockReturnValueOnce(new Promise<Uint8Array>((_resolve, fail) => {failRead = fail;}));
    const intermediate = index.refresh();
    await vi.waitFor(() => expect(readFileMock).toHaveBeenCalledOnce());
    await index.refresh();
    const changed = vi.fn();
    index.onDidChangeUsages(changed);
    reject(new Error("retired search"));
    failRead(new Error("retired read"));
    await Promise.all([older, intermediate]);
    expect(await index.cachedSummary()).toEqual({ definitions: 0, unmatched: 1 });
    expect(changed).not.toHaveBeenCalled();
    index.dispose();
  });

  it("keeps useful definitions during file errors and distinguishes empty searches from failed ones", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "step-index-"));
    const resolver = new StepResolver(stubLogger);
    const index = new StepUsageIndex(makeConfig({ stepPaths: ["steps/*.ts"] }), resolver, stubLogger);
    const step = vscode.Uri.file(path.join(directory, "basket.ts"));
    const missing = vscode.Uri.file(path.join(directory, "missing.ts"));
    const unreadable = vscode.Uri.file(path.join(directory, "folder.ts"));
    try {
      fs.writeFileSync(step.fsPath, 'Given("a basket", async () => {});');
      fs.mkdirSync(unreadable.fsPath);
      featureContents.set("/ws/a.feature", "Feature: Cart\nScenario: Order\nGiven a basket");
      findFilesMock.mockRejectedValueOnce(new Error("search failed"));
      await index.refresh();
      expect(await index.cachedSummary()).toBeUndefined();
      for (const badFile of [missing, unreadable]) {
        findFilesMock.mockResolvedValueOnce([step, badFile]);
        await index.refresh();
        expect([...(await index.getAllUsages()).values()][0]).toHaveLength(1);
        expect(await index.cachedSummary()).toBeUndefined();
      }
      await index.refresh();
      expect(await index.cachedSummary()).toEqual({ definitions: 0, unmatched: 1 });
      findFilesMock.mockResolvedValueOnce([step]);
      await index.refresh();
      expect(await index.cachedSummary()).toEqual({ definitions: 1, unmatched: 0 });
    } finally {
      index.dispose();
      resolver.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("applies creates and deletes that arrive while listing and ignores superseded reads", async () => {
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([]), stubLogger);
    const removed = vscode.Uri.file("/ws/removed.feature");
    const added = vscode.Uri.file("/ws/added.feature");
    const step = "Feature: Cart\nScenario: Order\nGiven a basket";
    featureContents.set(added.fsPath, step);
    findFilesMock.mockResolvedValueOnce([removed]);
    const first = index.getUnmatchedSteps();
    const watcher = watchers[0]!;
    watcher.triggerDelete(removed);
    watcher.triggerCreate(added);
    expect([...(await first).keys()]).toEqual([added.fsPath]);
    expect(readFileMock).toHaveBeenCalledOnce();

    const changed = vi.fn();
    index.onDidChangeUsages(changed);
    let finish!: (bytes: Uint8Array) => void;
    readFileMock.mockReturnValueOnce(new Promise<Uint8Array>((resolve) => {finish = resolve;}));
    watcher.triggerChange(added);
    expect(await index.cachedSummary()).toBeUndefined();
    watcher.triggerDelete(added);
    finish(encode(step));
    expect((await index.getUnmatchedSteps()).size).toBe(0);
    expect(changed).toHaveBeenCalledOnce();
    readFileMock.mockRejectedValueOnce(new Error("read failed"));
    watcher.triggerCreate(added);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(await index.cachedSummary()).toBeUndefined();
    watcher.triggerChange(added);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
    expect(await index.cachedSummary()).toEqual({ definitions: 0, unmatched: 1 });
    index.dispose();
    watcher.triggerChange(added);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("ignores excluded step-file watcher events without invalidating cached usages", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    featureContents.set("/ws/a.feature", "Feature: Checkout\nScenario: Pay\nGiven a basket");
    const resolver = makeResolverWithDefs([def]);
    const load = vi.spyOn(resolver, "loadAllStepDefs");
    const index = new StepUsageIndex(makeConfig({}), resolver, stubLogger);
    expect(await index.countUsagesForDef(def)).toBe(1);
    const stepWatcher = watchers.find((watcher) => watcher.pattern.includes("steps"))!;
    const excluded = vscode.Uri.file("/ws/node_modules/steps/foreign.ts");
    stepWatcher.triggerCreate(excluded);
    stepWatcher.triggerChange(excluded);
    stepWatcher.triggerDelete(excluded);
    expect(await index.countUsagesForDef(def)).toBe(1);
    expect(load).toHaveBeenCalledOnce();
    index.dispose();
  });

  it("is lazy: does not scan until first getUsagesForDef()", () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);
    expect(findFilesMock).toHaveBeenCalledTimes(0);
    idx.dispose();
  });

  it("returns usages across multiple feature files for a def", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 3);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
      ].join("\n")
    );
    featureContents.set(
      "/ws/b.feature",
      [
        "Feature: B",
        "  Scenario: T",
        "    Given I have a thing",
      ].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    const usages = await idx.getUsagesForDef(def);
    expect(usages).toHaveLength(2);
    expect(usages.map((u) => u.featurePath).sort()).toEqual(["/ws/a.feature", "/ws/b.feature"]);
    for (const u of usages) {
      expect(u.line).toBe(2);
      expect(u.stepText).toBe("I have a thing");
      expect(u.keyword).toBe("Given");
    }
    idx.dispose();
  });

  it("keeps counts and references distinct for unrelated definitions", async () => {
    const first = defOf("a basket", "/ws/steps/a.ts", 0);
    const second = defOf("a payment", "/ws/steps/a.ts", 1);
    featureContents.set("/ws/checkout.feature", "Feature: Checkout\nScenario: Pay\nGiven a basket\nWhen a payment\n");
    const idx = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([first, second]), stubLogger);
    expect((await idx.getUsagesForDef(first)).map((usage) => usage.stepText)).toEqual(["a basket"]);
    expect(await idx.countUsagesForDef(second)).toBe(1);
    idx.dispose();
  });

  it("returns empty queries and ignores rescan after disposal", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    featureContents.set("/ws/checkout.feature", "Feature: Checkout\nScenario: Pay\nGiven a basket\n");
    const idx = new StepUsageIndex(makeConfig({}), makeResolverWithDefs([def]), stubLogger);
    expect(await idx.countUsagesForDef(def)).toBe(1);
    const reads = readFileMock.mock.calls.length;
    idx.dispose(); idx.rescan();
    expect(await idx.getAllUsages()).toEqual(new Map());
    expect(await idx.getUnmatchedSteps()).toEqual(new Map());
    expect(await idx.getUsagesForDef(def)).toEqual([]);
    expect(await idx.countUsagesForDef(def)).toBe(0);
    expect(readFileMock).toHaveBeenCalledTimes(reads);
  });

  it("does not discover or watch features for a blank pattern", async () => {
    const def = defOf("a basket", "/ws/steps/a.ts", 0);
    featureContents.set("/ws/checkout.feature", "Feature: Checkout\nScenario: Pay\nGiven a basket\n");
    const idx = new StepUsageIndex(makeConfig({ pattern: "  ", stepPaths: [] }), makeResolverWithDefs([def]), stubLogger);
    expect(await idx.countUsagesForDef(def)).toBe(0);
    expect(watchers).toEqual([]);
    expect(readFileMock).not.toHaveBeenCalled();
    idx.dispose();
  });

  it("counts all definitions in one file from one stable snapshot, including ambiguous usages", async () => {
    const file = "/ws/steps/a.ts";
    const defs = [defOf("a basket", file, 0), defOf("a basket", file, 2),
      defOf("paid", file, 5), defOf("a basket", "/ws/steps/b.ts", 5)];
    const uri = vscode.Uri.file("/ws/shop.feature");
    featureContents.set(uri.fsPath, "Feature: Shop\nScenario: Order\nGiven a basket\nAnd a basket\nThen paid");
    const index = new StepUsageIndex(makeConfig({}), makeResolverWithDefs(defs), stubLogger);
    const before = await index.usageCountsForFile(file);
    expect(before).toEqual(new Map([["/^a basket$/", 2], ["/^paid$/", 1]]));
    featureContents.set(uri.fsPath, "Feature: Shop\nScenario: Order\nGiven a basket");
    watchers[0]!.triggerChange(uri);
    expect(await index.usageCountsForFile(file)).toEqual(new Map([["/^a basket$/", 1], ["/^paid$/", 0]]));
    expect(before.get("/^paid$/")).toBe(1);
    index.dispose();
  });

  it("countUsagesForDef returns the total across feature files", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
        "    And I have a thing",
      ].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    const count = await idx.countUsagesForDef(def);
    expect(count).toBe(2);
    idx.dispose();
  });

  it("getAllUsages includes defs with zero usages", async () => {
    const usedDef = defOf("I have a thing", "/ws/steps/a.ts", 0);
    const unusedDef = defOf("I am never called", "/ws/steps/a.ts", 5);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
      ].join("\n")
    );
    const resolver = makeResolverWithDefs([usedDef, unusedDef]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    const all = await idx.getAllUsages();
    expect(all.get(usedDef)).toHaveLength(1);
    expect(all.get(unusedDef)).toEqual([]);
    idx.dispose();
  });

  it("memoizes the scan: a second call does not re-read", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
      ].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    await idx.getUsagesForDef(def);
    const firstReadCount = readFileMock.mock.calls.length;
    await idx.getUsagesForDef(def);
    expect(readFileMock.mock.calls.length).toBe(firstReadCount);
    idx.dispose();
  });

  it("per-feature invalidation: onDidChange re-indexes only that file", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    featureContents.set(
      "/ws/b.feature",
      ["Feature: B", "  Scenario: T", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    expect(await idx.countUsagesForDef(def)).toBe(2);

    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
        "    And I have a thing",
      ].join("\n")
    );
    const featureWatcher = watchers.find((w) => w.pattern.endsWith(".feature"));
    expect(featureWatcher).toBeDefined();
    featureWatcher!.triggerChange(vscode.Uri.file("/ws/a.feature"));
    await new Promise((r) => setTimeout(r, 0));

    expect(await idx.countUsagesForDef(def)).toBe(3);
    idx.dispose();
  });

  it("onDidDelete removes that feature file's usages", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    featureContents.set(
      "/ws/b.feature",
      ["Feature: B", "  Scenario: T", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    expect(await idx.countUsagesForDef(def)).toBe(2);

    const featureWatcher = watchers.find((w) => w.pattern.endsWith(".feature"));
    featureWatcher!.triggerDelete(vscode.Uri.file("/ws/a.feature"));

    expect(await idx.countUsagesForDef(def)).toBe(1);
    idx.dispose();
  });

  it("step-def watcher invalidates the whole index on change", async () => {
    let defs = [defOf("I have a thing", "/ws/steps/a.ts", 0)];
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = new StepResolver();
    resolver.loadAllStepDefs = async (): Promise<ParsedStepDefWithFile[]> => defs;

    const idx = new StepUsageIndex(
      makeConfig({ stepPaths: ["features/steps/**/*.ts"] }),
      resolver,
      stubLogger
    );

    expect(await idx.countUsagesForDef(defs[0]!)).toBe(1);
    const readsBefore = readFileMock.mock.calls.length;

    const newDef = defOf("I have a thing", "/ws/steps/b.ts", 0);
    defs = [newDef];
    const stepDefWatcher = watchers.find((w) => !w.pattern.endsWith(".feature"));
    expect(stepDefWatcher).toBeDefined();
    stepDefWatcher!.triggerChange(vscode.Uri.file("/ws/steps/b.ts"));

    expect(await idx.countUsagesForDef(newDef)).toBe(1);
    expect(readFileMock.mock.calls.length).toBeGreaterThan(readsBefore);
    idx.dispose();
  });

  it("invalidation disposes old watchers and the rescan does not stack a second set", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(
      makeConfig({ stepPaths: ["features/steps/**/*.ts"] }),
      resolver,
      stubLogger
    );

    await idx.countUsagesForDef(def);
    const firstBatch = [...watchers];
    expect(firstBatch.length).toBeGreaterThanOrEqual(2);

    const stepDefWatcher = watchers.find((w) => !w.pattern.endsWith(".feature"));
    stepDefWatcher!.triggerChange(vscode.Uri.file("/ws/steps/a.ts"));
    for (const w of firstBatch) {
      expect(w.disposed).toBe(true);
    }

    await idx.countUsagesForDef(def);
    const live = watchers.filter((w) => !w.disposed);
    expect(live.length).toBe(firstBatch.length);
    idx.dispose();
  });

  it("rescan() drops cached defs so the next query reflects new globs", async () => {
    let defs = [defOf("I have a thing", "/ws/steps/a.ts", 0)];
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = new StepResolver();
    resolver.loadAllStepDefs = async (): Promise<ParsedStepDefWithFile[]> => defs;
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    expect(await idx.countUsagesForDef(defs[0]!)).toBe(1);

    const newDef = defOf("I have a thing", "/ws/steps/b.ts", 0);
    defs = [newDef];
    idx.rescan();

    expect(await idx.countUsagesForDef(newDef)).toBe(1);
    idx.dispose();
  });

  it("dispose() disposes all watchers and clears state", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(
      makeConfig({ stepPaths: ["features/steps/**/*.ts"] }),
      resolver,
      stubLogger
    );

    await idx.getUsagesForDef(def);
    expect(watchers.length).toBeGreaterThanOrEqual(2);

    idx.dispose();
    for (const w of watchers) {
      expect(w.disposed).toBe(true);
    }
    const internal = idx as unknown as {
      usagesByFeature: Map<string, unknown[]>;
    };
    expect(internal.usagesByFeature.size).toBe(0);
  });

  it("ignores readFile resolution after dispose()", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    let releaseRead: (() => void) | undefined;
    readFileMock.mockImplementation(async () => {
      await new Promise<void>((resolve) => { releaseRead = resolve; });
      return encode(featureContents.get("/ws/a.feature") ?? "");
    });

    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);
    const pending = idx.getUsagesForDef(def);
    await new Promise((r) => setTimeout(r, 0));

    idx.dispose();
    releaseRead?.();
    const usages = await pending;

    expect(usages).toEqual([]);
    const internal = idx as unknown as {
      usagesByFeature: Map<string, unknown[]>;
    };
    expect(internal.usagesByFeature.size).toBe(0);
  });

  it("fires onDidChangeUsages on step-def watcher invalidations", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(
      makeConfig({ stepPaths: ["features/steps/**/*.ts"] }),
      resolver,
      stubLogger
    );

    await idx.getUsagesForDef(def);

    let fireCount = 0;
    idx.onDidChangeUsages(() => { fireCount += 1; });

    const stepDefWatcher = watchers.find((w) => !w.pattern.endsWith(".feature"));
    expect(stepDefWatcher).toBeDefined();
    stepDefWatcher!.triggerChange(vscode.Uri.file("/ws/steps/a.ts"));

    expect(fireCount).toBe(1);
    idx.dispose();
  });

  it("fires onDidChangeUsages on per-feature watcher invalidations", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    await idx.getUsagesForDef(def);

    let fireCount = 0;
    idx.onDidChangeUsages(() => { fireCount += 1; });

    const featureWatcher = watchers.find((w) => w.pattern.endsWith(".feature"));
    expect(featureWatcher).toBeDefined();
    featureWatcher!.triggerChange(vscode.Uri.file("/ws/a.feature"));
    await new Promise((r) => setTimeout(r, 0));

    expect(fireCount).toBeGreaterThanOrEqual(1);

    featureWatcher!.triggerDelete(vscode.Uri.file("/ws/a.feature"));
    expect(fireCount).toBeGreaterThanOrEqual(2);
    idx.dispose();
  });

  it("skips doc-string lines so steps inside them are not counted as usages", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given some setup",
        `    """`,
        "    Given I have a thing",
        `    """`,
        "    Given I have a thing",
      ].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    expect(await idx.countUsagesForDef(def)).toBe(1);
    idx.dispose();
  });

  it("getUnmatchedSteps groups undefined steps per file and excludes matched ones", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
        "    Given I have no definition",
      ].join("\n")
    );
    featureContents.set(
      "/ws/b.feature",
      ["Feature: B", "  Scenario: T", "    Given also undefined"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    const unmatched = await idx.getUnmatchedSteps();
    expect([...unmatched.keys()].sort()).toEqual(["/ws/a.feature", "/ws/b.feature"]);
    const a = unmatched.get("/ws/a.feature")!;
    expect(a).toHaveLength(1);
    expect(a[0]!.text).toBe("I have no definition");
    expect(a[0]!.line).toBe(3);
    const b = unmatched.get("/ws/b.feature")!;
    expect(b.map((s) => s.text)).toEqual(["also undefined"]);
    idx.dispose();
  });

  it("getUnmatchedSteps omits files whose steps all match", async () => {
    const def = defOf("I have a thing", "/ws/steps/a.ts", 0);
    featureContents.set(
      "/ws/a.feature",
      ["Feature: A", "  Scenario: S", "    Given I have a thing"].join("\n")
    );
    const resolver = makeResolverWithDefs([def]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    const unmatched = await idx.getUnmatchedSteps();
    expect(unmatched.has("/ws/a.feature")).toBe(false);
    expect(unmatched.size).toBe(0);
    idx.dispose();
  });

  it("getUnmatchedSteps resolves And/But to the effective keyword in file order", async () => {
    const thing = defOf("I have a thing", "/ws/steps/a.ts", 0);
    const click = defOf("I click", "/ws/steps/a.ts", 1);
    featureContents.set(
      "/ws/a.feature",
      [
        "Feature: A",
        "  Scenario: S",
        "    Given I have a thing",
        "    And still undefined",
        "    When I click",
        "    But also undefined",
      ].join("\n")
    );
    const resolver = makeResolverWithDefs([thing, click]);
    const idx = new StepUsageIndex(makeConfig({}), resolver, stubLogger);

    const steps = (await idx.getUnmatchedSteps()).get("/ws/a.feature")!;
    expect(steps.map((s) => [s.line, s.keyword, s.effectiveKeyword, s.text])).toEqual([
      [3, "And", "Given", "still undefined"],
      [5, "But", "When", "also undefined"],
    ]);
    idx.dispose();
  });
});

describe("StepUsageIndex outline steps", () => {
  afterEach(() => vi.restoreAllMocks());

  const STEP_SOURCE = "Given('I have {int} items', async () => {});";
  const table = (keyword: string, ...rows: string[]): string => [
    "Feature: Shop", "  Scenario Outline: Order", "    Given I have <count> items",
    `    ${keyword}`, "      | count |", ...rows.map((row) => `      | ${row} |`),
  ].join("\n");

  it.each(["Examples:", "Scenarios:"])("counts a typed definition reached only through %s values", async (keyword) => {
    const ws = stepWorkspace(STEP_SOURCE, table(keyword, "5", "6"));
    try {
      const [usages] = [...(await ws.index.getAllUsages()).values()];
      expect(usages).toEqual([
        { featurePath: ws.document(FEATURE).uri.fsPath, line: 2, stepText: "I have <count> items", keyword: "Given" },
      ]);
      expect(await ws.index.getUnmatchedSteps()).toEqual(new Map());
    } finally {
      ws.dispose();
    }
  });

  it.each(["Examples:", "Scenarios:"])("lists an undefined step as unmatched while its %s table has no rows", async (keyword) => {
    const ws = stepWorkspace("Given('a basket', async () => {});", table(keyword));
    try {
      expect([...(await ws.index.getUnmatchedSteps()).values()].flat()).toMatchObject([{ text: "I have <count> items" }]);
    } finally {
      ws.dispose();
    }
  });

  it("lists an outline step as unmatched when one row has no definition", async () => {
    const ws = stepWorkspace(STEP_SOURCE, table("Examples:", "5", "many"));
    try {
      const [usages] = [...(await ws.index.getAllUsages()).values()];
      expect(usages).toHaveLength(1);
      expect([...(await ws.index.getUnmatchedSteps()).values()].flat()).toMatchObject([{ text: "I have <count> items" }]);
    } finally {
      ws.dispose();
    }
  });
});
