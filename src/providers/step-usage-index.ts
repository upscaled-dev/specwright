import * as vscode from "vscode";
import { ExtensionConfig } from "../core/extension-config";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { ParsedStepDefWithFile, StepResolver, UnmatchedStep } from "./step-resolver";
import { computeSkipRanges } from "./feature-skip-ranges";
import {
  isUnderExcludedDir,
  workspaceExcludeFragments,
  workspaceExcludeGlob,
} from "../utils/discovery-excludes";

const DEFAULT_FEATURE_PATTERN = "**/*.feature";

export interface StepUsage {
  featurePath: string;
  line: number;
  stepText: string;
  keyword: "Given" | "When" | "Then";
}

export interface CachedStepUsageSummary {
  readonly definitions: number;
  readonly unmatched: number;
}

interface FeatureUsageEntry extends StepUsage {
  defKey: string;
}

function usageOf({ featurePath, line, stepText, keyword }: FeatureUsageEntry): StepUsage {
  return { featurePath, line, stepText, keyword };
}

function defKeyOf(def: ParsedStepDefWithFile): string {
  return `${def.filePath}:${def.line}`;
}

export class StepUsageIndex implements vscode.Disposable {
  private readonly usagesByFeature = new Map<string, FeatureUsageEntry[]>();
  private readonly unmatchedByFeature = new Map<string, UnmatchedStep[]>();
  private readonly defsByKey = new Map<string, ParsedStepDefWithFile>();
  private scanPromise: Promise<void> | undefined;
  private scanFailed = false;
  private generation = 0;
  private readonly reads = new Map<string, symbol>();
  private readonly readWaiters: Array<() => void> = [];
  private readonly unreadable = new Set<string>();
  private readonly watchers: vscode.Disposable[] = [];
  private readonly foldersChanged: vscode.Disposable;
  private discoveryKey: string;
  private disposed = false;
  private readonly _onDidChangeUsages = new vscode.EventEmitter<void>();
  public readonly onDidChangeUsages = this._onDidChangeUsages.event;

  constructor(
    private readonly config: ExtensionConfig,
    private readonly stepResolver: StepResolver,
    private readonly logger: Logger,
    private readonly onReadPending?: () => void,
  ) {
    this.discoveryKey = this.currentDiscoveryKey();
    this.foldersChanged = vscode.workspace.onDidChangeWorkspaceFolders(() => this.reconcileDiscovery());
  }

  private currentDiscoveryKey(): string {
    return JSON.stringify([this.resolveFeaturePattern(), this.stepResolver.discoveryKey(this.config.stepDefinitionPaths)]);
  }

  public reconcileDiscovery(): void {
    const key = this.currentDiscoveryKey();
    if (key === this.discoveryKey) {return;}
    this.discoveryKey = key;
    this.rescan();
  }

  public getUsagesForDef(def: ParsedStepDefWithFile): Promise<StepUsage[]> {
    return this.query(() => {
      const key = defKeyOf(def);
      const out: StepUsage[] = [];
      for (const entry of this.entries()) {
        if (entry.defKey === key) {out.push(usageOf(entry));}
      }
      return out;
    });
  }

  public getAllUsages(): Promise<Map<ParsedStepDefWithFile, StepUsage[]>> {
    return this.query(() => {
      const result = new Map<ParsedStepDefWithFile, StepUsage[]>();
      for (const def of this.defsByKey.values()) {result.set(def, []);}
      for (const entry of this.entries()) {
        const def = this.defsByKey.get(entry.defKey);
        if (def) {result.get(def)?.push(usageOf(entry));}
      }
      return result;
    });
  }

  /** Gherkin steps with no matching definition, keyed by feature path, in file order. */
  public getUnmatchedSteps(): Promise<Map<string, UnmatchedStep[]>> {
    return this.query(() => new Map(this.unmatchedByFeature));
  }

  private *entries(): Iterable<FeatureUsageEntry> {
    for (const entries of this.usagesByFeature.values()) {yield* entries;}
  }

  /**
   * One stable index snapshot for every definition in the requested editor, keyed by `String(def.regex)`.
   * Lines would only hold for the saved file; definitions sharing a regex share their usages.
   */
  public usageCountsForFile(filePath: string): Promise<ReadonlyMap<string, number>> {
    return this.query(() => {
      const usesByDefKey = new Map<string, number>();
      for (const { defKey } of this.entries()) {usesByDefKey.set(defKey, (usesByDefKey.get(defKey) ?? 0) + 1);}
      const counts = new Map<string, number>();
      for (const [defKey, def] of this.defsByKey) {
        if (def.filePath === filePath) {counts.set(String(def.regex), usesByDefKey.get(defKey) ?? 0);}
      }
      return counts;
    });
  }

  public async countUsagesForDef(def: ParsedStepDefWithFile): Promise<number> {
    return (await this.usageCountsForFile(def.filePath)).get(String(def.regex)) ?? 0;
  }

  /** Reuse a running scan without starting one or reporting partial counts. */
  public async cachedSummary(): Promise<CachedStepUsageSummary | undefined> {
    const scan = this.scanPromise;
    if (!scan) {return undefined;}
    await scan;
    if (this.scanPromise !== scan || this.scanFailed || this.unreadable.size || this.reads.size) {return undefined;}
    let unmatched = 0;
    for (const steps of this.unmatchedByFeature.values()) {unmatched += steps.length;}
    return { definitions: this.defsByKey.size, unmatched };
  }

  public dispose(): void {
    this.disposed = true;
    this.foldersChanged.dispose();
    this.clearScan();
    this._onDidChangeUsages.dispose();
  }

  /** Drop all cached state and watchers; the next query re-scans with current config. */
  public rescan(): void {
    this.invalidateAll();
  }

  /** A command-palette refresh must work even if the tree has never been visible. */
  public refresh(): Promise<void> {
    this.rescan();
    return this.query(() => undefined);
  }

  private disposeWatchers(): void {
    for (const w of this.watchers) {
      try { w.dispose(); } catch { /* ignore */ }
    }
    this.watchers.length = 0;
  }

  /** Project in the same turn that verifies the scan. Disposal leaves all maps empty. */
  private async query<T>(project: () => T): Promise<T> {
    while (!this.disposed) {
      const scan = this.scanPromise ??= this.scanWorkspace(this.generation);
      await scan;
      if (this.scanPromise !== scan) {continue;}
      if (!this.reads.size) {break;}
      await new Promise<void>((resolve) => this.readWaiters.push(resolve));
    }
    return project();
  }

  private finishRead(path?: string): void {
    if (path === undefined) {this.reads.clear();}
    else {this.reads.delete(path);}
    if (this.reads.size) {return;}
    for (const resolve of this.readWaiters) {resolve();}
    this.readWaiters.length = 0;
  }

  private async scanWorkspace(generation: number): Promise<void> {
    const featurePattern = this.resolveFeaturePattern();
    // Apply changes during enumeration before reading any feature against the new definitions.
    const changes = new Map<string, vscode.Uri | undefined>();
    let listing = true;
    this.installFeatureWatcher(featurePattern, (path, uri) => {
      if (generation !== this.generation) {return;}
      if (listing) {changes.set(path, uri); return;}
      if (uri) {
        this.indexFeatureFile(uri, true).catch((error: unknown) => this.logger.warn(errMsg(error)));
      } else {
        this.finishRead(path);
        this.unreadable.delete(path);
        this.usagesByFeature.delete(path);
        this.unmatchedByFeature.delete(path);
        this._onDidChangeUsages.fire();
      }
    });
    this.watchers.push(this.stepResolver.watchStepFiles(this.config.stepDefinitionPaths, () => {
      if (generation === this.generation) {this.invalidateAll();}
    }));

    let incomplete = false;
    try {
      const defs = await this.stepResolver.loadAllStepDefs(this.config.stepDefinitionPaths, () => {incomplete = true;});
      if (generation !== this.generation) {return;}
      this.scanFailed = incomplete;
      for (const def of defs) {this.defsByKey.set(defKeyOf(def), def);}
    } catch (error) {
      if (generation !== this.generation) {return;}
      this.scanFailed = true;
      this.logger.warn("StepUsageIndex: failed to load step defs", { error: errMsg(error) });
    }

    let uris: vscode.Uri[] = [];
    try {
      uris = await vscode.workspace.findFiles(featurePattern, workspaceExcludeGlob());
    } catch (error) {
      if (generation !== this.generation) {return;}
      this.scanFailed = true;
      this.logger.warn("StepUsageIndex: findFiles failed", { error: errMsg(error) });
    }
    if (generation !== this.generation) {return;}
    listing = false;
    const files = new Map(uris.map((uri) => [uri.fsPath, uri]));
    for (const [path, uri] of changes) {
      if (uri) {files.set(path, uri);}
      else {files.delete(path);}
    }
    changes.clear();
    await Promise.all(Array.from(files.values(), (uri) => this.indexFeatureFile(uri, false)));
    if (generation === this.generation) {this._onDidChangeUsages.fire();}
  }

  private async indexFeatureFile(uri: vscode.Uri, notify: boolean): Promise<void> {
    const path = uri.fsPath;
    const ticket = Symbol();
    const firstPending = notify && this.reads.size === 0;
    this.reads.set(path, ticket);
    if (firstPending) {this.onReadPending?.();}
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (this.reads.get(path) !== ticket) {return;}
      const { entries, unmatched } = this.computeUsagesForFeature(path, Buffer.from(bytes).toString("utf-8"));
      this.usagesByFeature.set(path, entries);
      if (unmatched.length) {this.unmatchedByFeature.set(path, unmatched);}
      else {this.unmatchedByFeature.delete(path);}
      this.unreadable.delete(path);
    } catch (error) {
      if (this.reads.get(path) !== ticket) {return;}
      this.unreadable.add(path);
      this.logger.warn(`StepUsageIndex: could not read ${path}`, { error: errMsg(error) });
    } finally {
      if (this.reads.get(path) === ticket) {
        this.finishRead(path);
        if (notify) {this._onDidChangeUsages.fire();}
      }
    }
  }

  private computeUsagesForFeature(
    featurePath: string,
    content: string,
  ): { entries: FeatureUsageEntry[]; unmatched: UnmatchedStep[] } {
    const skipRanges = computeSkipRanges(content);
    const steps = this.stepResolver.parseFeatureSteps(content);
    const defs = Array.from(this.defsByKey.values());
    const entries: FeatureUsageEntry[] = [];
    const unmatchedSteps: UnmatchedStep[] = [];
    for (const step of steps) {
      if (skipRanges.has(step.line)) {continue;}
      const { matches, unmatched } = this.stepResolver.matchFeatureStep(step, defs);
      if (unmatched) {
        unmatchedSteps.push({
          line: step.line,
          keyword: step.keyword,
          effectiveKeyword: step.effectiveKeyword,
          text: step.text,
        });
      }
      for (const match of matches) {
        entries.push({
          defKey: defKeyOf(match),
          featurePath,
          line: step.line,
          stepText: step.text,
          keyword: step.effectiveKeyword,
        });
      }
    }
    return { entries, unmatched: unmatchedSteps };
  }

  private installFeatureWatcher(pattern: string, update: (path: string, uri?: vscode.Uri) => void): void {
    if (this.disposed) {return;}
    const excluded = workspaceExcludeFragments();
    const isIgnored = (uri: vscode.Uri): boolean =>
      isUnderExcludedDir(uri.fsPath, excluded);
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const refresh = (uri: vscode.Uri): void => {
      if (isIgnored(uri)) {return;}
      update(uri.fsPath, uri);
    };
    watcher.onDidChange(refresh);
    watcher.onDidCreate(refresh);
    watcher.onDidDelete((uri) => {
      if (isIgnored(uri)) {return;}
      update(uri.fsPath);
    });
    this.watchers.push(watcher);
  }

  private invalidateAll(): void {
    if (this.disposed) {return;}
    this.stepResolver.invalidateFileList();
    this.clearScan();
    this._onDidChangeUsages.fire();
  }

  private clearScan(): void {
    this.generation++;
    this.finishRead();
    this.unreadable.clear();
    // The next scan reinstalls watchers; without disposing first every
    // invalidation would stack another set and multiply refresh events.
    this.disposeWatchers();
    this.usagesByFeature.clear();
    this.unmatchedByFeature.clear();
    this.defsByKey.clear();
    this.scanPromise = undefined;
    this.scanFailed = false;
  }

  private resolveFeaturePattern(): string {
    const raw = this.config.testFilePattern;
    return raw && raw.trim() !== "" ? raw : DEFAULT_FEATURE_PATTERN;
  }
}
