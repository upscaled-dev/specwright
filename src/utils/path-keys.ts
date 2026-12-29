import * as path from "node:path";

export { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../webview/glob-limits";

/**
 * Canonical form for status-map keys: forward slashes on every platform, so keys built from
 * Windows fsPaths (backslashes) and the Playwright JSON report (forward slashes) always agree.
 * Consumers must normalize their lookups the same way.
 */
export function normalizePathKey(p: string): string {
  const slashed = p.replaceAll("\\", "/");
  // VS Code's uri.fsPath lowercases the Windows drive letter (`c:/repo`) while Playwright's
  // JSON report keeps it uppercase (`C:/repo`). Canonicalize the drive so keys/comparisons
  // built from either source agree; otherwise every Windows lookup misses and scenarios
  // show as skipped (and the "outside features scope" warning fires falsely).
  return /^[a-z]:\//.test(slashed)
    ? slashed.charAt(0).toUpperCase() + slashed.slice(1)
    : slashed;
}

/** Apply native case rules without changing path components. */
export function nativePathCaseKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** Compare the lexical paths resolved against the current working directory. */
export function samePath(first: string, second: string): boolean {
  return nativePathCaseKey(path.resolve(first)) === nativePathCaseKey(path.resolve(second));
}
