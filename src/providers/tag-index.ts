import * as vscode from "vscode";
import { ExtensionConfig } from "../core/extension-config";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { collectTagNames } from "../parsers/tag-regex";
import { featureDiscovery } from "../utils/feature-paths";

export class TagIndex implements vscode.Disposable {
  private readonly logger: Logger;
  private readonly config: ExtensionConfig;
  private readonly tagsByFile = new Map<string, Set<string>>();
  private flattenedMemo: string[] | undefined;
  private scanPromise: Promise<void> | undefined;
  private watcher: vscode.Disposable | undefined;
  private readonly reads = new Map<string, symbol>();
  private disposed = false;

  constructor(logger: Logger, config: ExtensionConfig) {
    this.logger = logger;
    this.config = config;
  }

  public async getAllTags(): Promise<string[]> {
    this.scanPromise ??= this.scanWorkspace();
    await this.scanPromise;
    if (this.disposed) {return [];}
    if (this.flattenedMemo) {return this.flattenedMemo;}
    const union = new Set<string>();
    for (const set of this.tagsByFile.values()) {
      for (const tag of set) {union.add(tag);}
    }
    const sorted = Array.from(union).sort((a, b) => a.localeCompare(b));
    this.flattenedMemo = sorted;
    return sorted;
  }

  public dispose(): void {
    this.disposed = true;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.reads.clear();
    this.tagsByFile.clear();
    this.flattenedMemo = undefined;
  }

  private async scanWorkspace(): Promise<void> {
    if (this.disposed) {return;}
    const discovery = featureDiscovery(this.config.testFilePattern);
    let changes: Map<string, vscode.Uri | undefined> | undefined = new Map();
    this.watcher = discovery.watch((kind, uri) => {
      if (changes) {
        changes.set(uri.fsPath, kind === "delete" ? undefined : uri);
      } else if (kind !== "delete") {
        return this.indexFile(uri);
      } else {
        this.reads.delete(uri.fsPath);
        if (this.tagsByFile.delete(uri.fsPath)) {this.flattenedMemo = undefined;}
      }
      return undefined;
    });
    let uris: vscode.Uri[];
    try {
      uris = await discovery.find((message) => this.logger.warn(message));
    } catch (error) {
      this.logger.warn("TagIndex: findFiles failed", {
        error: errMsg(error),
      });
      uris = [];
    }
    if (this.disposed) {return;}
    const files = new Map(uris.map((uri) => [uri.fsPath, uri]));
    for (const [path, uri] of changes) {
      if (uri) {files.set(path, uri);}
      else {files.delete(path);}
    }
    changes = undefined;
    await Promise.all(Array.from(files.values(), (uri) => this.indexFile(uri)));
  }

  private async indexFile(uri: vscode.Uri): Promise<void> {
    const ticket = Symbol();
    this.reads.set(uri.fsPath, ticket);
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (this.reads.get(uri.fsPath) !== ticket) {return;}
      const content = Buffer.from(bytes).toString("utf-8");
      this.tagsByFile.set(uri.fsPath, collectTagNames(content.split("\n")));
      this.flattenedMemo = undefined;
    } catch (error) {
      this.logger.warn(`TagIndex: could not read ${uri.fsPath}`, {
        error: errMsg(error),
      });
    } finally {
      if (this.reads.get(uri.fsPath) === ticket) {this.reads.delete(uri.fsPath);}
    }
  }
}
