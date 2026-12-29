import * as vscode from "vscode";
import { relativeChildPath } from "./working-dir";

const CONFIG_NAMESPACE = "playwrightBddRunner";
const FEATURES_GEN_KEY = "featuresGenDir";
const DEFAULT_FEATURES_GEN_DIR = ".features-gen";

/**
 * Output directories whose files must never be scanned, for step definitions,
 * feature files, usages, or tags. bddgen's generated specs and the Playwright
 * report/results contain step invocations and copies of executed feature content
 * that mirror the real sources, so scanning them produces phantom step
 * definitions, inflated usage counts, duplicate tests, and stray tags.
 */
export const ALWAYS_EXCLUDED_DIRS = ["node_modules", "playwright-report", "test-results"];
export const DISCOVERY_SCRATCH_DIRS = [".vscode-test", ".claude/worktrees"] as const;

export function normalizeDirFragment(dir: string): string {
  return dir.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+$/, "");
}

export function readFeaturesGenDir(resource: vscode.Uri | undefined): string {
  const value = vscode.workspace
    .getConfiguration(CONFIG_NAMESPACE, resource)
    .get<string>(FEATURES_GEN_KEY, DEFAULT_FEATURES_GEN_DIR);
  return value.trim() === "" ? DEFAULT_FEATURES_GEN_DIR : value;
}

/** Built-in excluded directory fragments for one config scope (folder or global). */
export function excludedDirFragments(resource: vscode.Uri | undefined): string[] {
  const gen = normalizeDirFragment(readFeaturesGenDir(resource));
  const dirs = [...ALWAYS_EXCLUDED_DIRS, ...DISCOVERY_SCRATCH_DIRS];
  if (gen && !dirs.includes(gen)) {dirs.push(gen);}
  return dirs;
}

// Brace-glob for findFiles' exclude parameter (one "**/<dir>/**" entry per fragment).
export function buildExcludeGlob(fragments: string[], extraGlobs: string[] = []): string {
  const patterns = [...fragments.map((d) => `**/${d}/**`), ...extraGlobs];
  return `{${patterns.join(",")}}`;
}

/**
 * True when a path sits under one of the excluded directories (slash-agnostic). Only the part below
 * its workspace folder counts, as in findFiles: the folder itself may live under such a name.
 */
export function isUnderExcludedDir(fsPath: string, fragments: string[]): boolean {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  const relative = folder && relativeChildPath(folder.uri.fsPath, fsPath);
  return isUnderDirFragment(relative ?? fsPath, fragments);
}

export function isUnderDirFragment(path: string, fragments: readonly string[]): boolean {
  const normalized = `/${path.replaceAll("\\", "/")}`;
  return fragments.some((frag) => normalized.includes(`/${frag}/`));
}
