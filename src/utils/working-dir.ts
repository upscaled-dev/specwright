import * as fs from "node:fs";
import * as path from "node:path";

export const PLAYWRIGHT_CONFIG_NAMES = [
  "playwright.config.ts",
  "playwright.config.js",
  "playwright.config.mts",
  "playwright.config.mjs",
  "playwright.config.cts",
  "playwright.config.cjs",
] as const;

interface FolderLike {
  uri: { fsPath: string };
}

/** A file must be strictly below the root. A sibling, the root itself and other drives are excluded. */
export function relativeChildPath(root: string, file: string, paths: path.PlatformPath = path): string | undefined {
  const relative = paths.relative(root, file);
  return relative && relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)
    ? relative : undefined;
}

function comparable(p: string, caseInsensitive: boolean): string {
  const normalized = path.normalize(p);
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * True when `child` is `root` itself or a directory nested inside it. Compares canonicalized
 * forms (case-insensitively on Windows) so a cwd that `canonicalCwd` uppercased the drive on still
 * matches the raw lowercase-drive `uri.fsPath` VS Code hands back; a case-sensitive `===` there
 * never matches on Windows, dropping multi-root runs back to folders[0].
 */
export function isSameOrInsideDir(
  child: string,
  root: string,
  caseInsensitive: boolean = process.platform === "win32"
): boolean {
  const c = comparable(child, caseInsensitive);
  const r = comparable(root, caseInsensitive);
  return c === r || c.startsWith(`${r}${path.sep}`);
}

/**
 * Canonicalize a path for use as a spawned process's working directory.
 *
 * VS Code's `Uri.fsPath` lowercases the Windows drive letter (`C:\repo` → `c:\repo`),
 * and every cwd the extension infers ultimately derives from a `uri.fsPath`. Node and
 * the filesystem, however, report absolute paths with an uppercase drive. playwright-bdd
 * decides whether each feature lives inside `featuresRoot` by string-comparing resolved
 * paths case-sensitively, so a lowercase-drive cwd makes every feature look "outside the
 * features scope", but only on Windows, where drive letters exist. `path.normalize`
 * fixes separators but never touches drive-letter case, so we uppercase it here to keep
 * the spawn cwd consistent with the paths bddgen resolves internally.
 */
export function canonicalCwd(
  dir: string,
  isWindows: boolean = process.platform === "win32"
): string {
  // Derive the path implementation from the flag rather than the host module. At runtime the
  // flag always matches the host, so production behavior is identical, but it makes the
  // function (and its unit tests) host-independent: the bare `path.normalize` rewrote the
  // POSIX test paths with backslashes on the windows-latest CI runner.
  const impl = isWindows ? path.win32 : path.posix;
  const normalized = impl.normalize(dir);
  if (isWindows && /^[a-z]:/.test(normalized)) {
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
  return normalized;
}

/** Root of the workspace folder containing the file (multi-root aware), or undefined. */
export function workspaceFolderRootFor(
  filePath: string,
  folders: readonly FolderLike[] | undefined,
  caseInsensitive: boolean = process.platform === "win32"
): string | undefined {
  if (!folders) {return undefined;}
  const file = comparable(filePath, caseInsensitive);
  for (const folder of folders) {
    const root = path.normalize(folder.uri.fsPath);
    const rootComparable = comparable(root, caseInsensitive);
    // A target that IS a workspace folder root belongs to that root, not to whichever folder
    // happens to be listed first.
    if (file === rootComparable || file.startsWith(`${rootComparable}${path.sep}`)) {
      return root;
    }
  }
  return undefined;
}

/** An explicit Playwright regex keeps path selection case-sensitive. */
export function toPathFilterRegex(workingDir: string, target: string, kind: "source" | "spec" = "source"): string {
  const windows = [workingDir, target].some((value) => path.win32.isAbsolute(value) && !path.posix.isAbsolute(value));
  const paths = windows ? path.win32 : path.posix;
  const absolute = canonicalCwd(paths.resolve(workingDir, target), windows);
  const relative = relativeChildPath(workingDir, absolute, paths);
  const base = relative ?? absolute;
  const separator = windows ? String.raw`[/\\]` : "/";
  const escaped = escapePath(base, paths.sep, separator);
  const start = relative === undefined ? "^" : `(?:^|${separator})`;

  // Source scopes match the mirrored paths inside generated roots.
  let end = base.endsWith(paths.sep) ? "" : separator;
  if (kind === "spec") {
    end = "$";
  } else if (absolute.endsWith(".feature") && !isDirectory(absolute)) {
    end = String.raw`\.spec\.[jt]s$`;
  }
  return `/${start}${escaped}${end}/`;
}

/** Match verified generated specs by their complete paths as Playwright sees them. */
export function generatedSpecFilter(root: string, specs: readonly string[]): string {
  const windows = process.platform === "win32";
  const separator = windows ? String.raw`[/\\]` : "/";
  const escape = (value: string): string => escapePath(value, path.sep, separator);
  const prefix = escape(canonicalCwd(root, windows));
  const suffixes = specs.map((spec) => escape(path.relative(root, spec)));
  return `/^${prefix}${root.endsWith(path.sep) ? "" : separator}(?:${suffixes.join("|")})$/`;
}

function escapePath(value: string, pathSeparator: string, regexSeparator: string): string {
  return value.split(pathSeparator)
    .map((component) => component.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(regexSeparator);
}

/**
 * Directory of the nearest `playwright.config.*` that owns the run target: the search starts at the
 * target itself when it is a folder (its own config owns it) or at the file's directory, and climbs
 * only through directories that contain the target, stopping at the workspace folder root
 * (inclusive). In a monorepo this finds the package that owns the playwright-bdd setup, the right
 * cwd for `npx` / `pnpm exec` to resolve the `bddgen` and `playwright` binaries, since pnpm links
 * binaries only into the `node_modules/.bin` of the package that declares them (no hoisting to the
 * workspace root). A target outside the workspace folder has no owning config here.
 */
export function findNearestPlaywrightConfigDir(
  target: string,
  stopDir: string,
  caseInsensitive: boolean = process.platform === "win32"
): string | undefined {
  let dir = searchStartDir(target);
  while (isSameOrInsideDir(dir, stopDir, caseInsensitive)) {
    if (PLAYWRIGHT_CONFIG_NAMES.some((name) => fs.existsSync(path.join(dir, name)))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {return undefined;}
    dir = parent;
  }
  return undefined;
}

function searchStartDir(target: string): string {
  const resolved = path.resolve(target);
  return isDirectory(resolved) ? resolved : path.dirname(resolved);
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
