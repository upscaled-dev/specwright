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
  const syntax = pathSyntax([workingDir, target]);
  const { windows, paths, separator } = syntax;
  const absolute = canonicalCwd(paths.resolve(workingDir, target), windows);
  const relative = relativeChildPath(workingDir, absolute, paths);
  const base = relative ?? absolute;
  const start = relative === undefined ? "^" : `(?:^|${separator})`;

  // Source scopes match the mirrored paths inside generated roots.
  let end = base.endsWith(paths.sep) ? "" : separator;
  if (kind === "spec") {
    end = "$";
  } else if (absolute.endsWith(".feature") && !isDirectory(absolute)) {
    end = String.raw`\.spec\.[jt]s$`;
  }
  return `/${start}${pathPattern(base, syntax)}${end}/`;
}

/**
 * Match the selected generated specs by their complete paths as Playwright sees them. `scopes` holds
 * every known `.feature` spec. An unselected spec maps to undefined. A selected spec maps to the
 * directory whose contents all belong to the run, or to its own path when it stands alone. Such a
 * directory becomes one wildcard unless an unselected spec sits inside it, so the command does not
 * grow with the number of features. Outside `root`, any `.feature` spec matching `elsewhere` is selected.
 */
export function generatedSpecFilter(root: string, scopes: ReadonlyMap<string, string | undefined>, elsewhere: string): string {
  const syntax = pathSyntax([root]);
  const alternatives = [".js", ".ts"].flatMap((extension) => {
    const ending = `.feature.spec${extension}`;
    const specs = [...scopes].filter(([spec]) => spec.endsWith(ending)).map(([spec, scope]) => ({
      parts: canonicalCwd(spec.slice(0, -ending.length), syntax.windows).split(syntax.paths.sep),
      coveredFrom: scope === undefined ? undefined : scope.split(syntax.paths.sep).length,
    }));
    return specs.some(isSelected) ? [specPattern(specs, 0, syntax) + escapeRegex(ending)] : [];
  });
  // With no spec known in `root` there is nothing to keep out, and a later generation may still fill it.
  const notInRoot = scopes.size === 0 ? "" : `(?!${pathPattern(canonicalCwd(root, syntax.windows), syntax)}${syntax.separator})`;
  const outside = String.raw`${notInRoot}(?=.*\.feature\.spec\.[jt]s$).*?${elsewhere.slice(1, -1)}`;
  return `/^${anyOf([...alternatives.map((alternative) => `${alternative}$`), outside])}/`;
}

interface SpecNode {
  readonly parts: readonly string[];
  /** Number of leading path components after which everything belongs to the run. */
  readonly coveredFrom: number | undefined;
}

function isSelected(spec: SpecNode): boolean {
  return spec.coveredFrom !== undefined;
}

function specPattern(specs: readonly SpecNode[], depth: number, syntax: PathSyntax): string {
  const covered = (spec: SpecNode): boolean => spec.coveredFrom !== undefined && depth >= spec.coveredFrom;
  if (specs.every(covered)) {return ".*";}
  const files: SpecNode[] = [];
  const directories = new Map<string, SpecNode[]>();
  for (const spec of specs) {
    const name = spec.parts[depth] ?? "";
    if (depth === spec.parts.length - 1) {files.push(spec);}
    else if (directories.has(name)) {directories.get(name)?.push(spec);}
    else {directories.set(name, [spec]);}
  }
  const alternatives = files.length > 0 && files.every(covered)
    ? [`${syntax.nameCharacter}*`]
    : files.filter(isSelected).map((spec) => escapeRegex(spec.parts[depth] ?? ""));
  for (const [name, children] of directories) {
    if (children.some(isSelected)) {
      alternatives.push(escapeRegex(name) + syntax.separator + specPattern(children, depth + 1, syntax));
    }
  }
  return anyOf(alternatives);
}

function anyOf(alternatives: readonly string[]): string {
  return alternatives.length === 1 ? alternatives.join("") : `(?:${alternatives.join("|")})`;
}

type PathSyntax = ReturnType<typeof pathSyntax>;

/** The path's own shape decides, so Windows filters can be checked on any host. */
function pathSyntax(values: readonly string[]) {
  return values.some((value) => path.win32.isAbsolute(value) && !path.posix.isAbsolute(value))
    ? { windows: true, paths: path.win32, separator: String.raw`[/\\]`, nameCharacter: String.raw`[^/\\]` }
    : { windows: false, paths: path.posix, separator: "/", nameCharacter: "[^/]" };
}

function pathPattern(value: string, { paths, separator }: PathSyntax): string {
  return value.split(paths.sep).map(escapeRegex).join(separator);
}

function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
