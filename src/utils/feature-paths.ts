import * as vscode from "vscode";
import { buildExcludeGlob, excludedDirFragments, isUnderDirFragment, isUnderExcludedDir } from "./discovery-excludes";
import { DEFAULT_FEATURE_PATTERN, MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../webview/glob-limits";
import { nativePathCaseKey } from "./path-keys";
import { relativeChildPath } from "./working-dir";

export type FeaturePatternSetting = string | readonly string[];

export { DEFAULT_FEATURE_PATTERN };
const SETTING = "testFilePattern";

export function featurePatterns(
  folder: vscode.WorkspaceFolder | undefined,
  fallback: FeaturePatternSetting = DEFAULT_FEATURE_PATTERN
): readonly string[] {
  const configured: unknown = folder
    ? vscode.workspace.getConfiguration("playwrightBddRunner", folder.uri).get(SETTING, fallback)
    : fallback;
  const patterns = typeof configured === "string" ? [configured] : configured;
  if (Array.isArray(patterns) && patterns.length > 0 && patterns.length <= MAX_ONE_SHOT_GLOBS
    && patterns.every((value: unknown): value is string =>
      typeof value === "string" && value.trim() !== "" && value.length <= MAX_ONE_SHOT_GLOB_LENGTH)) {
    return [...new Set(patterns)].sort();
  }
  const location = folder ? ` for ${folder.name ?? folder.uri.fsPath}` : "";
  throw new Error(`Invalid playwrightBddRunner.${SETTING}${location}. Use a non-empty glob or a list of 1 to ${MAX_ONE_SHOT_GLOBS} non-empty globs, up to ${MAX_ONE_SHOT_GLOB_LENGTH} characters each.`);
}

function uriKey(uri: vscode.Uri): string {
  return JSON.stringify([uri.scheme ?? "file", uri.authority ?? "", nativePathCaseKey(uri.fsPath)]);
}

function sameOrigin(first: vscode.Uri, second: vscode.Uri): boolean {
  return (first.scheme ?? "file") === (second.scheme ?? "file") && (first.authority ?? "") === (second.authority ?? "");
}

function discoveryTarget(folder: vscode.WorkspaceFolder | undefined, patterns: readonly string[]) {
  const fragments = excludedDirFragments(folder?.uri);
  const folderKey = folder && uriKey(folder.uri);
  const nestedRoots = folder ? (vscode.workspace.workspaceFolders ?? []).filter((candidate) =>
    sameOrigin(folder.uri, candidate.uri) && relativeChildPath(folder.uri.fsPath, candidate.uri.fsPath) !== undefined
  ) : [];
  return {
    folderKey,
    fragments,
    exclude: buildExcludeGlob(fragments),
    includes(uri: vscode.Uri): boolean {
      if (!folder) {return !isUnderExcludedDir(uri.fsPath, fragments);}
      if (!sameOrigin(folder.uri, uri)) {return false;}
      const relative = relativeChildPath(folder.uri.fsPath, uri.fsPath);
      if (!relative || isUnderDirFragment(relative, fragments)) {return false;}
      const owner = vscode.workspace.getWorkspaceFolder(uri);
      return owner ? uriKey(owner.uri) === folderKey
        : nestedRoots.every((candidate) => !relativeChildPath(candidate.uri.fsPath, uri.fsPath));
    },
    globs: patterns.map((glob) => (folder ? new vscode.RelativePattern(folder, glob) : glob)),
  };
}

type FeatureTarget = ReturnType<typeof discoveryTarget>;

function orderedFiles(files: Map<string, vscode.Uri>): vscode.Uri[] {
  return [...files].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, file]) => file);
}

async function collectFiles(
  target: FeatureTarget,
  files: Map<string, vscode.Uri>,
  limit?: { maxFiles: number; token: vscode.CancellationToken }
): Promise<boolean> {
  for (const glob of target.globs) {
    if (limit?.token.isCancellationRequested) {return false;}
    const found = limit
      ? await vscode.workspace.findFiles(glob, target.exclude, limit.maxFiles + 1, limit.token)
      : await vscode.workspace.findFiles(glob, target.exclude);
    // A truncated result may omit owned files, even if some returned paths are filtered below.
    if (limit && (limit.token.isCancellationRequested || found.length > limit.maxFiles)) {return false;}
    for (const uri of found) {
      if (target.includes(uri)) {files.set(uriKey(uri), uri);}
    }
    if (limit && files.size > limit.maxFiles) {return false;}
  }
  return true;
}

/** A bounded scan for one workspace folder using its resolved feature patterns. */
export async function findFeatureFilesInFolder(
  folder: vscode.WorkspaceFolder,
  patterns: readonly string[],
  maxFiles: number,
  token: vscode.CancellationToken
): Promise<vscode.Uri[] | undefined> {
  if (token.isCancellationRequested || maxFiles < 0 || !Number.isSafeInteger(maxFiles + 1)) {
    return undefined;
  }
  const files = new Map<string, vscode.Uri>();
  const complete = await collectFiles(discoveryTarget(folder, patterns), files, { maxFiles, token });
  return complete ? orderedFiles(files) : undefined;
}

type FeatureFileEvent = "create" | "change" | "delete";

/** Capture the same folder settings for discovery, watcher registration and cache invalidation. */
export function featureDiscovery(fallback: FeaturePatternSetting, override?: string) {
  const folders = vscode.workspace.workspaceFolders;
  const targets: FeatureTarget[] = [];
  const errors: string[] = [];
  const keys = (folders?.length ? folders : [undefined]).map((folder) => {
    try {
      const patterns = override === undefined ? featurePatterns(folder, fallback) : featurePatterns(undefined, override);
      const target = discoveryTarget(folder, patterns);
      targets.push(target);
      return JSON.stringify([target.folderKey, patterns, target.fragments]);
    } catch (error) {
      errors.push(String(error));
      return JSON.stringify([folder && uriKey(folder.uri), String(error)]);
    }
  });

  return {
    key: JSON.stringify(keys.sort()),
    async find(onInvalid: (message: string) => void): Promise<vscode.Uri[]> {
      errors.forEach(onInvalid);
      const files = new Map<string, vscode.Uri>();
      for (const target of targets) {await collectFiles(target, files);}
      // Keep Testing and traceability in workspace and discovery order.
      return [...files.values()];
    },
    watch(onEvent: (kind: FeatureFileEvent, uri: vscode.Uri) => unknown): vscode.Disposable {
      let disposed = false;
      const watchers = targets.flatMap((target) => {
        // Overlapping watchers can receive the same event in one delivery.
        const emitted = new Map<string, { kind: FeatureFileEvent; result: unknown }>();
        const dispatch = (kind: FeatureFileEvent, uri: vscode.Uri): unknown => {
          if (disposed || !target.includes(uri)) {return;}
          if (target.globs.length === 1) {return onEvent(kind, uri);}
          const key = uriKey(uri);
          const previous = emitted.get(key);
          if (previous?.kind === kind) {return previous.result;}
          const event = { kind, result: onEvent(kind, uri) };
          emitted.set(key, event);
          queueMicrotask(() => {
            if (emitted.get(key) === event) {emitted.delete(key);}
          });
          return event.result;
        };
        return target.globs.map((glob) => {
          const watcher = vscode.workspace.createFileSystemWatcher(glob);
          watcher.onDidCreate((uri) => dispatch("create", uri));
          watcher.onDidChange((uri) => dispatch("change", uri));
          watcher.onDidDelete((uri) => dispatch("delete", uri));
          return watcher;
        });
      });
      return {
        dispose: () => {
          disposed = true;
          watchers.forEach((watcher) => watcher.dispose());
        },
      };
    },
  };
}
