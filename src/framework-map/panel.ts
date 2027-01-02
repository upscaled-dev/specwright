import * as vscode from "vscode";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionConfig } from "../core/extension-config";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import type { Logger } from "../utils/logger";
import { usableDefectFile } from "../defects/defect-evidence";
import type { FeatureParser } from "../parsers/feature-parser";
import { mapAction, type MapAction, type MapMessage, type MapNode, type ScanPaths } from "../webview/framework-map-protocol";
import { MapBrowser, diagramSvg } from "./browser";
import { sharedFactoryReadFailure } from "./calls";
import { mapDocument } from "./document";
import { FeatureIndex } from "./feature-index";
import { focusUnavailable, type FocusTarget } from "./focus";
import { redactFrameworkMapText } from "./presentation";
import { changedPaths, invalidPaths, invalidPlaywrightPath, mapPaths, playwrightSourceText, SourceSizeError, scanPanel, sourceSnippet } from "./scan";
import { clearCachedGraph, exportFullGraph, GraphLockError, graphJson, graphPath, inspectSnapshot, saveSnapshot, type Snapshot } from "./storage";

const unavailable: Snapshot = { status: "unavailable" };
const trustNotice = "Open a trusted local workspace folder to build a framework map.";
const folders = () => vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file") ?? [];
// The workspace folder may be opened through a link. Storage refuses links from there down.
const realRoot = (root: string) => fs.realpath(root).catch(() => root);

const sourceMissing = (node: MapNode) => (node.type === "Hook" || node.type === "Fixture")
  && node.id.endsWith(":unread");

function safeSnippet(node: MapNode, text: string, scan: Pick<Awaited<ReturnType<typeof scanPanel>>, "graph">): string {
  if (node.file.endsWith(".feature") || scan.graph.nodes.some((definition) =>
    definition.file === node.file && definition.type === "Step definition"
    && /^(?:(?:Given|When|Then|Step) )?step definition$/i.test(definition.title))) {return "";}
  const count = node.type === "Step definition" || node.type === "Handler" || node.type === "Method"
    || node.type === "Hook" || node.type === "Fixture" ? 5 : 1;
  const snippet = sourceSnippet(text, node.line, count);
  return redactFrameworkMapText(snippet) === snippet.replace(/[\s\x00-\x1f\x7f]+/g, " ").trim() ? snippet : "";
}

function scanFailureReason(error: unknown): string | undefined {
  if (error instanceof Error && error.message.startsWith("Invalid playwrightBddRunner.testFilePattern")) {return invalidPaths;}
  if (error instanceof Error && (error.message.startsWith("Framework Map exceeds")
    || error.message === invalidPlaywrightPath || error instanceof SourceSizeError || error.message === changedPaths || error.message === invalidPaths
    || error.message === focusUnavailable
    || error.message === "Framework Map could not read the root Playwright config."
    || error.message === "Framework Map could not parse a step definition file."
    || error.message === sharedFactoryReadFailure)) {return error.message;}
  return undefined;
}

function loggedScanFailure(error: unknown): string {
  if (error instanceof SourceSizeError) {
    return `Source size limit exceeded. ${error.bytes} bytes, limit ${error.limit} bytes.`;
  }
  const detail = scanFailureReason(error) ?? "Scan failed.";
  if (!detail.startsWith("Framework Map exceeds")) {return detail;}
  if (/^Framework Map exceeds the limit of [\d,]+ source files\./.test(detail)) {return "Source file count limit exceeded.";}
  const limit = [
    "code inspection", "feature expansion", "matching input", "matching time", "node", "node or connection",
    "scenario", "snapshot size", "source file or step glob", "step definition", "step matching", "step text",
  ].find((kind) => detail.startsWith(`Framework Map exceeds the ${kind} limit.`));
  return limit ? `Scan exceeded the ${limit} limit.` : "Scan limit exceeded.";
}

export class FrameworkMapPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel | undefined;
  private folder: vscode.WorkspaceFolder | undefined;
  private scan: Awaited<ReturnType<typeof scanPanel>> | undefined;
  private root = "";
  private browser: MapBrowser | undefined;
  private hidden: Extract<MapAction, { type: "diagram-filters" }>["hidden"] = [];
  private paths: ScanPaths | undefined;
  private focus: FocusTarget | undefined;
  private candidates: { targets: Map<string, FocusTarget>; browser: MapBrowser } | undefined;
  private readonly features = new FeatureIndex();
  private snapshot = unavailable;
  private saved = false;
  private stale = false;
  private revision = 0;
  private testingPatternChanged = false;
  private operation: { controller: AbortController; scan: Extract<MapMessage, { type: "busy" }>["scan"] } | undefined;
  private testLoad: AbortController | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly config: ExtensionConfig,
    private readonly parser: FeatureParser,
    private readonly trust: WorkspaceTrust,
    private readonly discover?: (folder: vscode.WorkspaceFolder) => readonly FocusTarget[] | undefined,
    private readonly loadTests?: () => Promise<unknown>,
    private readonly logger?: Pick<Logger, "info" | "warn" | "showOutput">,
  ) {}

  public open(): void {
    if (this.panel) {this.panel.reveal(); return;}
    const panel = vscode.window.createWebviewPanel("playwrightBddRunner.frameworkMap", "Framework Map", vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    });
    this.panel = panel;
    this.folder = folders()[0];
    this.hidden = [];
    this.logger?.info("Framework Map opened.");
    this.revision = 0;
    const changed = (uri: vscode.Uri) => {
      if (vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== this.folder?.uri.fsPath) {return;}
      if (this.folder && !isUnderExcludedDir(uri.fsPath, excludedDirFragments(this.folder.uri))) {this.invalidate();}
    };
    const watcher = vscode.workspace.createFileSystemWatcher("**/*.{feature,js,ts,mjs,mts,cjs,cts}");
    const subscriptions = [
      watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("playwrightBddRunner.testFilePattern")) {
          this.testingPatternChanged = true;
          this.invalidate();
        } else if (["stepDefinitionPaths", "stepDefinitionExcludePaths", "featuresGenDir"]
          .some((key) => event.affectsConfiguration(`playwrightBddRunner.${key}`))) {this.invalidate();}
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.dispose()),
      panel.webview.onDidReceiveMessage((message: unknown) => {
        if (!mapAction(message)) {return;}
        return this.receive(message);
      }),
    ];
    panel.onDidDispose(() => {
      for (const item of subscriptions) {item.dispose();}
      this.operation?.controller.abort();
      this.operation = undefined;
      this.panel = undefined;
      this.reset();
    });
    panel.webview.html = mapDocument(panel.webview, this.context.extensionUri);
  }

  public dispose(): void {this.panel?.dispose();}

  private send(message: MapMessage): void {
    this.panel?.webview.postMessage(message).then(undefined, () => undefined);
  }

  private sendBusy(): void {
    const scan = this.operation?.scan;
    this.send({ type: "busy", busy: !!this.operation, ...(scan && { scan }) });
  }

  private reset(): void {
    this.root = "";
    this.scan = this.browser = this.focus = this.paths = this.candidates = undefined;
    this.snapshot = unavailable;
    this.saved = this.stale = false;
    this.features.clear();
    this.testLoad?.abort();
    this.testLoad = undefined;
  }

  private get scope(): Extract<MapMessage, { type: "view" }>["scope"] {
    if (this.paths && "playwright" in this.paths) {return "playwright";}
    if (!this.scan) {return this.browser ? "cache" : "empty";}
    return this.focus ? "focus" : this.paths ? "paths" : "full";
  }

  private invalidate(): void {
    this.revision++;
    if (this.stale || !this.scan) {return;}
    this.stale = true;
    this.render("Project files changed. Refresh before opening source or saving.");
  }

  private indexCandidates(folder: vscode.WorkspaceFolder): boolean {
    // Empty means no candidates. Undefined means Testing has changed since its last complete discovery.
    const discovered = this.discover ? this.discover(folder) : [];
    const targets = new Map(discovered?.map((target) => [target.node.id, target]));
    const browser = new MapBrowser({ schemaVersion: 2, scope: "full",
      nodes: [...targets.values()].map((target) => target.node), edges: [] });
    this.candidates = { targets, browser };
    return discovered !== undefined;
  }

  private searchCandidates(search: Extract<MapAction, { type: "search" }>): void {
    const browser = this.candidates?.browser;
    if (browser) {this.send({ ...browser.search(search), canLoad: !!this.loadTests && !browser.scenarios.length });}
  }

  private async showCandidates(folder: vscode.WorkspaceFolder): Promise<void> {
    const search = { type: "search", query: "", page: 0, filter: "candidates" } as const;
    try {
      const current = this.indexCandidates(folder);
      this.searchCandidates(search);
      if (this.testLoad) {this.send({ type: "test-discovery", state: "loading" });}
      else if (!current) {await this.loadCandidates(folder);}
    } catch (error) {
      this.candidates = undefined;
      this.send({ ...search, type: "results", rows: [], total: 0, pages: 1,
        summary: scanFailureReason(error) ?? "Could not read the scenarios from Testing. Try again or scan the folder." });
    }
  }

  private async loadCandidates(folder: vscode.WorkspaceFolder): Promise<void> {
    const loadTests = this.loadTests;
    if (!loadTests || this.testLoad || this.candidates?.targets.size !== 0) {return;}
    const controller = new AbortController();
    this.testLoad = controller;
    this.send({ type: "test-discovery", state: "loading" });
    try {
      await this.trust.run(async (signal) => {
        await loadTests();
        signal.throwIfAborted();
      }, controller.signal);
      if (this.testLoad !== controller) {return;}
      if (!this.trust.available) {this.reset(); this.render(trustNotice); return;}
      this.indexCandidates(folder);
      this.send({ type: "test-discovery", state: "ready" });
    } catch {
      if (this.testLoad !== controller) {return;}
      if (!this.trust.available) {this.reset(); this.render(trustNotice); return;}
      this.send({ type: "test-discovery", state: "failed" });
    } finally {
      if (this.testLoad === controller) {this.testLoad = undefined;}
    }
  }

  private async receive(action: MapAction): Promise<void> {
    if (action.type === "show-logs") {this.logger?.showOutput(); return;}
    if (action.type === "cancel") {
      if (this.operation?.scan) {this.operation.controller.abort();}
      return;
    }
    if (this.operation) {
      if (action.type === "ready") {
        if (this.trust.available) {this.render();}
        else {this.operation.controller.abort(); this.reset(); this.render(trustNotice);}
        this.sendBusy();
      }
      return;
    }
    if (action.type === "root") {
      const folder = folders()[action.index];
      if (!folder) {return;}
      this.folder = folder;
      this.reset();
    }
    const folder = this.folder;
    if (!folder || !this.trust.available) {
      this.reset();
      this.render(trustNotice);
      return;
    }
    if (action.type === "paths" || action.type === "scan-paths") {
      const index = folders().findIndex(root => root.uri.fsPath === folder.uri.fsPath);
      if (action.type === "paths") {
        try {
          const available = mapPaths(folder, this.config);
          this.send({ type: "paths", index, available, selected: this.paths ?? available });
        } catch {
          if (this.scope !== "playwright") {this.render(invalidPaths);}
          this.send({ type: "paths", index, ...(this.paths && { selected: this.paths }) });
        }
        return;
      }
      if (action.index !== index) {return;}
    }
    const playwright = this.scope === "playwright";
    if (playwright) {
      if (action.type === "check" || action.type === "save" || action.type === "cache" || action.type === "export") {
        this.render("Playwright Test maps are live only. Storage and exports are unavailable.");
        return;
      }
      if (action.type === "discover" || action.type === "load-tests" || action.type === "focus"
        || action.type === "search" && (action.filter === "candidates" || action.filter === "evidence")) {return;}
      if (this.stale && (action.type === "select" || action.type === "usage" || action.type === "flow")) {return;}
    }
    if (action.type === "discover") {
      await this.showCandidates(folder);
      return;
    }
    if (action.type === "load-tests") {await this.loadCandidates(folder); return;}
    if (action.type === "diagram-filters") {
      this.hidden = action.hidden;
      this.render();
      return;
    }
    const full = this.scope === "full";
    const canStore = full && !!this.scan?.snapshot;
    if (action.type === "search") {
      if (this.focus && (action.filter === "usage" || action.filter === "evidence")) {return;}
      if (action.filter === "candidates") {this.searchCandidates(action);}
      else if (this.browser) {this.send(this.browser.search(action));}
      return;
    }
    if (action.type === "select" || action.type === "usage" || action.type === "flow") {
      if (action.type === "usage" && this.focus) {return;}
      if (action.type === "select") {
        const previous = this.browser?.scenario?.id;
        this.browser?.select(action.id, action.stepId);
        const next = this.browser?.scenario?.id;
        if (canStore && this.cached && !this.saved && !this.stale && next && previous !== next) {
          this.context.workspaceState.update(this.cacheKey, next).then(undefined, () => undefined);
        }
      }
      else {this.browser?.mode(action.type === "usage");}
      this.render();
      return;
    }
    if (action.type === "live" || action.type === "saved") {
      if (!full) {return;}
      const graph = action.type === "live" || this.snapshot.status === "current" ? this.scan?.graph : this.snapshot.graph;
      if (!graph) {return;}
      this.saved = action.type === "saved";
      this.browser = new MapBrowser(graph, this.browser?.scenario?.id);
      this.render();
      return;
    }
    // A hidden webview reloads when shown. The watcher already marks the held scan stale.
    if (action.type === "ready" && (this.browser || playwright)) {this.render(); return;}
    const focus = action.type === "focus" ? this.candidates?.targets.get(action.id)
      : action.type === "refresh" ? this.focus : undefined;
    if (action.type === "focus" && !focus) {
      this.render(focusUnavailable);
      return;
    }
    if ((this.paths && action.type === "cache") || (!full && (action.type === "check" || action.type === "export"))
      || (!canStore && (action.type === "save" || (action.type === "cache" && action.enabled)))) {return;}
    const panel = this.panel;
    const controller = new AbortController();
    const paths = action.type === "scan-paths" ? action.paths : action.type === "refresh" ? this.paths : undefined;
    const scan = focus ? "focus" : paths ? "paths" : action.type === "scan" || action.type === "refresh" ? "folder" : undefined;
    if (action.type === "scan-paths" && "playwright" in action.paths
      && (!this.paths || !("playwright" in this.paths) || this.paths.playwright !== action.paths.playwright)) {
      this.reset();
      this.paths = action.paths;
      this.render();
    }
    this.operation = { controller, scan };
    this.sendBusy();
    const startedAt = performance.now();
    if (scan) {this.logger?.info("Framework Map scan started.", { scope: scan });}
    try {
      if (action.type === "root") {this.render();}
      await this.trust.run((signal) => (scan ? this.build(folder, signal, focus, paths, startedAt) : this.perform(action, signal)), controller.signal);
    } catch (error) {
      if (scan) {
        const durationMs = Math.round(performance.now() - startedAt);
        if (controller.signal.aborted || !this.trust.available) {this.logger?.info("Framework Map scan canceled.", { scope: scan, durationMs });}
        else {this.logger?.warn("Framework Map scan failed.", { scope: scan, durationMs, reason: loggedScanFailure(error) });}
      } else if (action.type === "cache") {
        this.logger?.warn("Framework Map local cache could not be updated.");
      }
      if (this.panel !== panel) {return;}
      if (!this.trust.available) {
        this.reset();
        this.render(trustNotice);
      } else if (controller.signal.aborted) {
        this.render("Scan canceled.");
      } else if (action.type === "save" && this.scan?.snapshot) {
        const snapshot = await inspectSnapshot(this.root, this.scan.snapshot);
        if (this.panel !== panel) {return;}
        this.snapshot = snapshot;
        this.render(error instanceof GraphLockError ? error.message
          : "Save could not be verified. Check for external changes and refresh before retrying.");
      } else if (action.type === "export") {
        this.render("Could not export. Choose a new file in a writable folder. Existing files are preserved.");
      } else {
        if ((action.type === "refresh" || (action.type === "scan" && full)) && this.scan) {this.stale = true;}
        const reason = error instanceof GraphLockError ? error.message : action.type === "cache" ? "Could not update the local cache. Check workspace storage for a .graph.lock file and retry after other writers finish."
          : scanFailureReason(error) ?? (scan && this.scope === "cache" ? "Scan failed."
            : "Could not finish this action. Check workspace access, file sizes and feature syntax, then try again.");
        this.render(scan && this.scope === "cache" ? `${reason} Showing the last local cache read-only. Refresh to retry.` : reason);
      }
    } finally {
      if (this.panel === panel) {
        this.operation = undefined;
        this.sendBusy();
      }
    }
  }

  private async build(folder: vscode.WorkspaceFolder, signal: AbortSignal, focus: FocusTarget | undefined,
    paths: ScanPaths | undefined, startedAt: number): Promise<void> {
    const revision = this.revision;
    if (focus) {
      let targets = this.testingPatternChanged ? undefined : this.discover?.(folder);
      if (!targets) {
        if (!this.loadTests) {throw new Error(focusUnavailable);}
        await this.loadTests();
        signal.throwIfAborted();
        if (revision !== this.revision) {throw new Error(focusUnavailable);}
        this.testingPatternChanged = false;
        targets = this.discover?.(folder);
      }
      if (!targets?.some(({ node, version }) => node.id === focus.node.id && version === focus.version)) {
        throw new Error(focusUnavailable);
      }
    }
    const scan = await scanPanel(folder, this.config, this.parser, signal, { features: this.features, ...(focus && { focus }), ...(paths && { paths }) });
    const root = focus || paths ? "" : await realRoot(folder.uri.fsPath);
    const snapshot = focus || paths ? unavailable : await inspectSnapshot(root, scan.snapshot ?? "", signal);
    signal.throwIfAborted();
    this.snapshot = snapshot;
    this.saved = false;
    const initial = scan.graph.scope === "playwright" ? !this.stale ? this.browser?.scenario?.id : undefined
      : this.browser?.scenario?.id ?? this.context.workspaceState.get<string>(this.cacheKey);
    this.stale = revision !== this.revision;
    this.browser = new MapBrowser(scan.graph, initial);
    this.scan = scan;
    this.focus = focus;
    this.paths = paths;
    this.root = root;
    this.logger?.info("Framework Map scan completed.", {
      scope: this.operation?.scan, durationMs: Math.round(performance.now() - startedAt),
      snapshotBytes: scan.snapshot?.snapshotBytes, storedBytes: scan.snapshot?.storedBytes, sourceFiles: scan.sources.size,
      featureFiles: [...scan.sources.keys()].filter((file) => file.endsWith(".feature")).length,
      scenarios: this.browser.scenarios.length, nodes: scan.graph.nodes.length, edges: scan.graph.edges.length,
    });
    if (!focus && scan.snapshot && this.cached && !this.stale && this.operation) {
      this.operation.scan = undefined;
      this.sendBusy();
      try {await this.cache(true, signal);}
      catch {
        signal.throwIfAborted();
        this.logger?.warn("Framework Map local cache could not be updated.");
        this.render("Map refreshed. Could not update the local cache.");
        return;
      }
    }
    this.render();
  }

  private async perform(action: MapAction, signal: AbortSignal): Promise<void> {
    if (action.type === "ready" || action.type === "root") {
      const root = this.cacheRoot;
      if (this.cached && root) {
        const cached = await inspectSnapshot(root, "", signal);
        signal.throwIfAborted();
        if (cached.graph) {
          this.browser = new MapBrowser(cached.graph, this.context.workspaceState.get<string>(this.cacheKey));
        }
        this.logger?.info(cached.graph ? "Framework Map opened the local cache." : "Framework Map local cache unavailable.");
      }
      this.render();
      return;
    }
    if (action.type === "cache" && !action.enabled) {
      await this.cache(false, signal);
      if (!this.scan) {this.browser = undefined;}
      this.render("Local cache cleared.");
      return;
    }
    const { scan, browser } = this;
    const folder = this.folder;
    if (!scan || !browser || !folder) {return;}
    if (action.type === "check") {
      const snapshot = await inspectSnapshot(this.root, scan.snapshot ?? "", signal);
      signal.throwIfAborted();
      this.snapshot = snapshot;
      this.render();
      return;
    }
    if (this.saved || this.stale) {this.render("Return to the live graph and refresh first."); return;}
    const assertCurrent = () => {
      if (this.stale) {throw new Error("Refresh to review the latest graph before saving.");}
    };
    switch (action.type) {
      case "save": {
        const plan = scan.snapshot;
        if (!plan || !browser.scenarios.length) {return;}
        const fresh = await scanPanel(folder, this.config, this.parser, signal);
        if (fresh.snapshot?.fingerprint !== plan.fingerprint || this.stale || await realRoot(scan.root) !== this.root) {
          this.invalidate(); this.render("Refresh to review the latest graph before saving."); return;
        }
        signal.throwIfAborted();
        const snapshot = await saveSnapshot(this.root, plan, this.snapshot, action.replace, signal, assertCurrent);
        signal.throwIfAborted();
        this.snapshot = snapshot;
        this.render(`Saved and verified ${graphPath}.`);
        break;
      }
      case "cache":
        await this.cache(true, signal);
        this.render("Local cache enabled.");
        break;
      case "source": {
        const playwright = scan.graph.scope === "playwright";
        const node = browser.selected;
        const source = node && scan.sources.get(node.file);
        if (node && !source && sourceMissing(node)) {return;}
        if (!node || !source || !await usableDefectFile(source.ref)
          || playwright && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(source.ref.file))?.uri.fsPath !== scan.root) {
          this.invalidate();
          return;
        }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(source.ref.file));
        signal.throwIfAborted();
        if (this.stale || document.isDirty || document.lineCount < node.line) {
          this.render("Source changed. Save any open changes and refresh the map.");
          return;
        }
        if (playwright && (!node.span || document.getText() !== playwrightSourceText(source.text) || !await usableDefectFile(source.ref))) {
          this.invalidate();
          return;
        }
        signal.throwIfAborted();
        if (this.stale || document.isDirty) {return;}
        const selection = node.span ? new vscode.Range(document.positionAt(node.span.start), document.positionAt(node.span.end))
          : document.lineAt(node.line - 1).range;
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection });
        break;
      }
      case "export": {
        if (scan.graph.scope !== "full") {return;}
        if (action.format === "full" && !scan.snapshot) {return;}
        const evidence = action.format === "evidence" ? browser.evidence : undefined;
        if (action.format === "evidence" && !evidence?.results.length) {return;}
        const slice = browser.slice();
        if (!slice) {return;}
        const svg = action.format === "svg";
        const ext = svg ? "svg" : "json";
        const name = `framework-map-${evidence ? "evidence" : action.format === "full" ? "full" : "view"}.${ext}`;
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(folder.uri, name),
          filters: { [ext.toUpperCase()]: [ext] }, title: "Export framework map to a new file" });
        if (!uri) {return;}
        signal.throwIfAborted();
        if (this.stale || uri.scheme !== "file" || !uri.fsPath.endsWith(`.${ext}`)
          || uri.fsPath.split(path.sep).some((part) => part.toLowerCase() === ".specwright")) {
          this.render("Refresh if needed and choose a new export file outside .specwright.");
          return;
        }
        if (action.format === "full") {await exportFullGraph(uri.fsPath, scan.graph, signal, assertCurrent);}
        else {
          const data = svg ? diagramSvg(slice, false) : graphJson(evidence ?? slice.view);
          await fs.writeFile(uri.fsPath, data, { flag: "wx", mode: 0o600 });
        }
        this.render(`Exported ${path.basename(uri.fsPath)}.`);
        break;
      }
    }
  }

  private get cacheKey(): string {
    return `framework-map.${createHash("sha256").update(this.folder?.uri.fsPath ?? "").digest("hex")}`;
  }

  private get cached(): boolean {
    return this.context.workspaceState.get<string>(this.cacheKey) !== undefined;
  }

  private get cacheRoot(): string | undefined {
    const root = this.context.storageUri;
    return root?.scheme === "file" ? path.join(root.fsPath, this.cacheKey) : undefined;
  }

  private async cache(enabled: boolean, signal: AbortSignal): Promise<void> {
    const root = this.cacheRoot;
    if (!root) {throw new Error("Local storage unavailable.");}
    const key = this.cacheKey;
    if (!enabled) {
      await clearCachedGraph(root, signal);
      await this.context.workspaceState.update(key, undefined);
      this.logger?.info("Framework Map local cache cleared.");
      return;
    }
    const plan = this.scan?.snapshot;
    if (!plan || this.focus) {return;}
    // Persist consent before writing any graph data.
    const selection = this.browser?.scenario?.id ?? "";
    if (this.context.workspaceState.get<string>(key) !== selection) {
      await this.context.workspaceState.update(key, selection);
    }
    signal.throwIfAborted();
    await fs.mkdir(root, { recursive: true });
    const previous = await inspectSnapshot(root, plan, signal);
    if (previous.status !== "current") {
      await saveSnapshot(root, plan, previous, true, signal, () => {
        if (this.stale) {throw new Error("Refresh before updating the local cache.");}
      });
    }
    this.logger?.info("Framework Map local cache is current.");
  }

  private render(notice = ""): void {
    const { browser, snapshot, scan, folder } = this;
    const setupNotice = scan?.incompleteSetup ? "Automatic fixture setup is incomplete. Some setup from other tests in this feature could not be shown." : "";
    const slice = browser?.slice(this.hidden);
    const selected = slice?.selected;
    const source = selected && !this.saved && !this.stale ? scan?.sources.get(selected.file) : undefined;
    const playwright = this.scope === "playwright";
    const snippet = source && selected && scan && !playwright && !scan.hasProtectedExamples
      ? safeSnippet(selected, source.text, scan) : "";
    const roots = folders();
    this.send({
      type: "view", roots: roots.map((root) => root.name), index: roots.findIndex((root) => root.uri.fsPath === folder?.uri.fsPath),
      notice: [notice, setupNotice].filter(Boolean).join(" "), snapshot: snapshot.status, saved: this.saved, cached: !playwright && this.cached, stale: this.stale,
      scope: this.scope, canFocus: !playwright && !!this.discover && !!folder && this.trust.available, hidden: this.hidden,
      canStore: !!scan?.snapshot,
      ...(scan && "skippedFiles" in scan && { skippedFiles: scan.skippedFiles }),
      ...(scan?.snapshot?.compact && { compactStorage: { bytes: scan.snapshot.snapshotBytes, storedBytes: scan.snapshot.storedBytes } }),
      total: browser?.scenarios.length ?? 0, nodes: browser?.graph.nodes.length ?? 0, edges: browser?.graph.edges.length ?? 0,
      ...(slice ? { diagram: { ...(selected && !this.saved && !this.stale && !source && sourceMissing(selected)
          && { sourceUnavailable: "Source was unavailable during the scan." }),
        svg: diagramSvg(slice, true), heading: slice.heading, summary: slice.summary,
        usage: slice.usage, selected: slice.selected, scenario: slice.scenario, snippet, steps: slice.steps, stepCount: slice.stepCount,
        ...(slice.traceStepId && { traceStepId: slice.traceStepId,
          tracedRows: [...slice.setup, ...slice.related].filter(({ id }) => slice.traced.has(id)).map(({ id }) => id) }),
        setup: slice.setup, setupCount: slice.setupCount, related: slice.related, relatedCount: slice.relatedCount } } : {}),
    });
  }
}
