import * as vscode from "vscode";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionConfig } from "../core/extension-config";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import { usableDefectFile } from "../defects/defect-evidence";
import type { FeatureParser } from "../parsers/feature-parser";
import { mapAction, type MapAction, type MapMessage, type MapNode } from "../webview/framework-map-protocol";
import { MapBrowser, diagramSvg } from "./browser";
import { sharedFactoryReadFailure } from "./calls";
import { mapDocument } from "./document";
import { scanFramework, sourceSnippet, type FrameworkScan } from "./scan";
import { clearCachedGraph, GraphLockError, graphJson, graphPath, inspectSnapshot, saveSnapshot, type Snapshot } from "./storage";

const unavailable: Snapshot = { status: "unavailable" };
const folders = () => vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file") ?? [];
// The workspace folder may be opened through a link. Storage refuses links from there down.
const realRoot = (root: string) => fs.realpath(root).catch(() => root);

const sourceMissing = (node: MapNode) => (node.type === "Hook" || node.type === "Fixture")
  && node.id.endsWith(":unread");

function scanFailureReason(error: unknown): string | undefined {
  if (error instanceof Error && (error.message.startsWith("Framework Map exceeds")
    || error.message === "Framework Map could not read the root Playwright config."
    || error.message === "Framework Map could not parse a step definition file."
    || error.message === sharedFactoryReadFailure)) {return error.message;}
  return undefined;
}

export class FrameworkMapPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel | undefined;
  private folder: vscode.WorkspaceFolder | undefined;
  private scan: FrameworkScan | undefined;
  private root = "";
  private browser: MapBrowser | undefined;
  private snapshot = unavailable;
  private saved = false;
  private stale = false;
  private busy = false;
  private revision = 0;
  private lifetime = new AbortController();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly config: ExtensionConfig,
    private readonly parser: FeatureParser,
    private readonly trust: WorkspaceTrust,
  ) {}

  public open(): void {
    if (this.panel) {this.panel.reveal(); return;}
    const panel = vscode.window.createWebviewPanel("playwrightBddRunner.frameworkMap", "Framework Map", vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    });
    this.panel = panel;
    this.folder = folders()[0];
    this.revision = 0;
    this.lifetime = new AbortController();
    const changed = (uri: vscode.Uri) => {
      if (vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== this.folder?.uri.fsPath) {return;}
      if (this.folder && !isUnderExcludedDir(uri.fsPath, excludedDirFragments(this.folder.uri))) {this.invalidate();}
    };
    const watcher = vscode.workspace.createFileSystemWatcher("**/*.{feature,js,ts,mjs,mts,cjs,cts}");
    const subscriptions = [
      watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (["testFilePattern", "stepDefinitionPaths", "stepDefinitionExcludePaths", "featuresGenDir"]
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
      this.lifetime.abort();
      this.panel = undefined;
      this.scan = this.browser = undefined;
      this.snapshot = unavailable;
      this.busy = this.saved = this.stale = false;
    });
    panel.webview.html = mapDocument(panel.webview, this.context.extensionUri);
  }

  public dispose(): void {this.panel?.dispose();}

  private send(message: MapMessage): void {
    this.panel?.webview.postMessage(message).then(undefined, () => undefined);
  }

  private invalidate(): void {
    this.revision++;
    if (this.stale || !this.scan) {return;}
    this.stale = true;
    this.render("Project files changed. Refresh before opening source or saving.");
  }

  private async receive(action: MapAction): Promise<void> {
    if (this.busy) {
      if (action.type === "ready") {this.render(); this.send({ type: "busy", busy: true });}
      return;
    }
    if (action.type === "root") {
      const folder = folders()[action.index];
      if (!folder) {return;}
      this.saved = false;
      this.folder = folder;
      this.browser = this.scan = undefined;
      this.snapshot = unavailable;
    }
    const folder = this.folder;
    if (!folder || !this.trust.available) {
      this.render("Open a trusted local workspace folder to build a framework map.");
      return;
    }
    if (action.type === "search") {
      if (this.browser) {this.send(this.browser.search(action));}
      return;
    }
    if (action.type === "select" || action.type === "usage" || action.type === "flow") {
      if (action.type === "select") {
        const previous = this.browser?.scenario?.id;
        this.browser?.select(action.id);
        const next = this.browser?.scenario?.id;
        if (this.cached && !this.saved && !this.stale && next && previous !== next) {
          this.context.workspaceState.update(this.cacheKey, next).then(undefined, () => undefined);
        }
      }
      else {this.browser?.mode(action.type === "usage");}
      this.render();
      return;
    }
    if (action.type === "live" || action.type === "saved") {
      const graph = action.type === "live" || this.snapshot.status === "current" ? this.scan?.graph : this.snapshot.graph;
      if (!graph) {return;}
      this.saved = action.type === "saved";
      this.browser = new MapBrowser(graph, this.browser?.scenario?.id);
      this.render();
      return;
    }
    // A hidden webview reloads when shown. The watcher already marks the held scan stale.
    if (action.type === "ready" && this.scan) {this.render(); return;}
    const panel = this.panel;
    this.busy = true;
    this.send({ type: "busy", busy: true });
    try {
      await this.trust.run((signal) => this.perform(action, folder, signal), this.lifetime.signal);
    } catch (error) {
      if (this.panel !== panel) {return;}
      if (action.type === "save" && this.scan) {
        const snapshot = await inspectSnapshot(this.root, this.scan.json);
        if (this.panel !== panel) {return;}
        this.snapshot = snapshot;
        this.render(error instanceof GraphLockError ? error.message
          : "Save could not be verified. Check for external changes and refresh before retrying.");
      } else if (action.type === "export") {
        this.render("Could not export. Choose a new file in a writable folder. Existing files are preserved.");
      } else {
        const reason = error instanceof GraphLockError ? error.message : action.type === "cache" ? "Could not update the local cache. Check workspace storage for a .graph.lock file and retry after other writers finish."
          : scanFailureReason(error) ?? "Could not finish this action. Check workspace access, file sizes and feature syntax, then refresh.";
        this.render(reason);
      }
    } finally {
      if (this.panel === panel) {
        this.busy = false;
        this.send({ type: "busy", busy: false });
      }
    }
  }

  private async perform(action: MapAction, folder: vscode.WorkspaceFolder, signal: AbortSignal): Promise<void> {
    if (action.type === "ready" || action.type === "refresh" || action.type === "root") {
      const revision = this.revision;
      this.stale = true;
      const resolving = realRoot(folder.uri.fsPath);
      const scan = await scanFramework(folder, this.config, this.parser, signal).catch(async (error: unknown) => {
        signal.throwIfAborted();
        if (!this.scan && this.cached && this.cacheRoot) {
          const cached = await inspectSnapshot(this.cacheRoot, "");
          signal.throwIfAborted();
          if (cached.graph) {
            this.browser = new MapBrowser(cached.graph, this.context.workspaceState.get<string>(this.cacheKey));
            const reason = scanFailureReason(error) ?? "Scan failed.";
            this.render(`${reason} Showing the last local cache read-only. Refresh to retry.`);
            return undefined;
          }
        }
        throw error;
      });
      if (!scan) {return;}
      const root = await resolving;
      const snapshot = await inspectSnapshot(root, scan.json);
      signal.throwIfAborted();
      this.snapshot = snapshot;
      this.saved = false;
      this.stale = revision !== this.revision;
      this.browser = new MapBrowser(scan.graph, this.browser?.scenario?.id ?? this.context.workspaceState.get<string>(this.cacheKey));
      this.scan = scan;
      this.root = root;
      if (this.cached && !this.stale) {
        try {await this.cache(true, signal);}
        catch {
          signal.throwIfAborted();
          this.render("Map refreshed. Could not update the local cache.");
          return;
        }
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
    if (!scan || !browser) {return;}
    if (action.type === "check") {
      const snapshot = await inspectSnapshot(this.root, scan.json);
      signal.throwIfAborted();
      this.snapshot = snapshot;
      this.render();
      return;
    }
    if (this.saved || this.stale) {this.render("Return to the live graph and refresh first."); return;}
    switch (action.type) {
      case "save": {
        if (!browser.scenarios.length) {return;}
        const fresh = await scanFramework(folder, this.config, this.parser, signal);
        if (fresh.json !== scan.json || this.stale || await realRoot(scan.root) !== this.root) {this.invalidate(); this.render("Refresh to review the latest graph before saving."); return;}
        signal.throwIfAborted();
        const snapshot = await saveSnapshot(this.root, scan.json, this.snapshot, action.replace, signal);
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
        const node = browser.selected;
        const source = node && scan.sources.get(node.file);
        if (node && !source && sourceMissing(node)) {return;}
        if (!node || !source || !await usableDefectFile(source.ref)) {this.invalidate(); return;}
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(source.ref.file));
        signal.throwIfAborted();
        if (this.stale || document.isDirty || document.lineCount < node.line) {
          this.render("Source changed. Save any open changes and refresh the map.");
          return;
        }
        const line = document.lineAt(node.line - 1);
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, selection: line.range });
        break;
      }
      case "export": {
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
        const data = svg ? diagramSvg(slice, false) : action.format === "full" ? scan.json : graphJson(evidence ?? slice.view);
        await fs.writeFile(uri.fsPath, data, { flag: "wx", mode: 0o600 });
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
    if (enabled && this.scan) {
      const json = this.scan.json;
      // Persist consent before writing any graph data, including on a cancelled first scan.
      if (!this.cached) {await this.context.workspaceState.update(key, this.browser?.scenario?.id ?? "");}
      signal.throwIfAborted();
      await fs.mkdir(root, { recursive: true });
      const previous = await inspectSnapshot(root, json);
      if (previous.status !== "current") {await saveSnapshot(root, json, previous, true, signal);}
    } else {
      await clearCachedGraph(root, signal);
      await this.context.workspaceState.update(key, undefined);
    }
  }

  private render(notice = ""): void {
    const { browser, snapshot, scan, folder } = this;
    const slice = browser?.slice();
    const selected = slice?.selected;
    const source = selected && !this.saved && !this.stale ? scan?.sources.get(selected.file) : undefined;
    const snippet = source && selected ? sourceSnippet(source.text, selected.line,
      selected.type === "Step definition" || selected.type === "Handler" || selected.type === "Method"
        || selected.type === "Hook" || selected.type === "Fixture" ? 5 : 1) : "";
    const roots = folders();
    this.send({
      type: "view", roots: roots.map((root) => root.name), index: roots.findIndex((root) => root.uri.fsPath === folder?.uri.fsPath),
      notice, snapshot: snapshot.status, saved: this.saved, cached: this.cached, stale: this.stale,
      total: browser?.scenarios.length ?? 0, nodes: browser?.graph.nodes.length ?? 0, edges: browser?.graph.edges.length ?? 0,
      ...(slice ? { diagram: { ...(selected && !this.saved && !this.stale && !source && sourceMissing(selected)
          && { sourceUnavailable: "Source was unavailable during the scan." }),
        svg: diagramSvg(slice, true), heading: slice.heading, summary: slice.summary,
        usage: slice.usage, selected: slice.selected, scenario: slice.scenario, snippet, steps: slice.steps, stepCount: slice.stepCount,
        setup: slice.setup, setupCount: slice.setupCount, related: slice.related, relatedCount: slice.relatedCount } } : {}),
    });
  }
}
