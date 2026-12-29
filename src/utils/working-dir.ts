import * as fs from "node:fs";
import * as path from "node:path";
import { quoteExecutableArgument, tokenizeExecutableCommand } from "./shell";
import { escapeRegex } from "./text";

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
export function relativeChildPath(root: string, file: string, paths: typeof path.posix = path): string | undefined {
  const relative = paths.relative(root, file);
  return relative && relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)
    ? relative : undefined;
}

/** Resolve a file through its workspace root while rejecting links below that root. */
export async function fileInFolder(
  file: string, root: string | undefined, resolveRoot: (root: string) => Promise<string> = fs.promises.realpath,
): Promise<string | undefined> {
  if (!path.isAbsolute(file)) {return undefined;}
  if (!root) {return file;}
  const relative = relativeChildPath(root, file);
  if (relative === undefined) {return undefined;}
  const resolvedRoot = await resolveRoot(root);
  const resolvedFile = await fs.promises.realpath(file);
  const expected = path.join(resolvedRoot, relative);
  return path.relative(expected, resolvedFile) === "" ? resolvedFile : undefined;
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

function matchingWorkspaceRoot(
  normalizedFile: string,
  folders: readonly FolderLike[],
  caseInsensitive: boolean,
  includeRoot: boolean
): string | undefined {
  const file = caseInsensitive ? normalizedFile.toLowerCase() : normalizedFile;
  for (const folder of folders) {
    const root = path.normalize(folder.uri.fsPath);
    const rootComparable = caseInsensitive ? root.toLowerCase() : root;
    if ((includeRoot && file === rootComparable) || file.startsWith(`${rootComparable}${path.sep}`)) {
      return root;
    }
  }
  return undefined;
}

/** A run target can be a workspace root or a path inside the first matching folder. */
export function workspaceFolderRootFor(
  filePath: string,
  folders: readonly FolderLike[] | undefined,
  caseInsensitive: boolean = process.platform === "win32"
): string | undefined {
  return folders && matchingWorkspaceRoot(path.normalize(filePath), folders, caseInsensitive, true);
}

/** Display the native path below the first workspace folder that strictly contains the file. */
export function workspaceRelativePath(
  filePath: string,
  folders: readonly FolderLike[] | undefined,
  caseInsensitive: boolean
): string {
  if (!folders) {return filePath;}
  const file = path.normalize(filePath);
  const root = matchingWorkspaceRoot(file, folders, caseInsensitive, false);
  return root === undefined ? filePath : file.slice(root.length + 1);
}

/** Display the shortest workspace-relative path with forward slashes. */
export function shortestWorkspaceRelativePath(filePath: string, roots: readonly string[]): string {
  let best: string | undefined;
  for (const root of roots) {
    const relative = relativeChildPath(root, filePath);
    if (relative !== undefined && !relative.startsWith("..") && (best === undefined || relative.length < best.length)) {
      best = relative;
    }
  }
  return (best ?? filePath).replaceAll("\\", "/");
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
 * grow with the number of features. The root spellings refer to the scanned directory. Elsewhere,
 * any `.feature` spec matching `elsewhere` is selected.
 */
export function generatedSpecFilter(
  root: string, scopes: ReadonlyMap<string, string | undefined>, elsewhere: string, ...alternateRoots: string[]
): string {
  const syntax = pathSyntax([root]);
  const { paths } = syntax;
  const prefixes = [root, ...alternateRoots].map((directory) => {
    const normalized = canonicalCwd(directory, syntax.windows);
    return pathPattern(normalized.endsWith(paths.sep) ? normalized : normalized + paths.sep, syntax);
  });
  const prefix = anyOf([...new Set(prefixes)]);
  const alternatives = [".js", ".ts"].flatMap((extension) => {
    const ending = `.feature.spec${extension}`;
    const specs = [...scopes].filter(([spec]) => spec.endsWith(ending)).map(([spec, scope]) => {
      const relativeSpec = paths.relative(root, spec);
      return {
        parts: relativeSpec.slice(0, -ending.length).split(paths.sep),
        coveredFrom: scope === undefined ? undefined : (relativeChildPath(root, scope, paths)?.split(paths.sep).length ?? 0),
      };
    });
    return specs.some(isSelected) ? [specPattern(specs, 0, syntax) + escapeRegex(ending)] : [];
  });
  // With no spec known in `root` there is nothing to keep out, and a later generation may still fill it.
  const notInRoot = scopes.size === 0 ? "" : `(?!${prefix})`;
  const outside = String.raw`${notInRoot}(?=.*\.feature\.spec\.[jt]s$).*?${elsewhere.slice(1, -1)}`;
  const inside = alternatives.length ? [`${prefix}${anyOf(alternatives)}$`] : [];
  return `/^${anyOf([...inside, outside])}/`;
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

const WINDOWS_PATH_SEPARATOR = String.raw`[/\\]`;

/** The path's own shape decides, so Windows filters can be checked on any host. */
function pathSyntax(values: readonly string[]) {
  return values.some((value) => path.win32.isAbsolute(value) && !path.posix.isAbsolute(value))
    ? { windows: true, paths: path.win32, separator: WINDOWS_PATH_SEPARATOR, nameCharacter: String.raw`[^/\\]` }
    : { windows: false, paths: path.posix, separator: "/", nameCharacter: "[^/]" };
}

function pathPattern(value: string, { paths, separator }: PathSyntax): string {
  return value.split(paths.sep).map(escapeRegex).join(separator);
}

const PATH_OPTIONS = new Set([
  "-c", "--config", "--tsconfig", "--output", "--last-failed-file", "--test-list", "--test-list-invert",
]);
const REPORTER_OPTIONS = new Set(["--reporter", "--add-reporter"]);
const TEXT_OPTIONS = new Set(["-g", "--grep", "-G", "--grep-invert", "-e", "--eval", "-p", "--print"]);

// A group or alternative can introduce an absolute path, optionally after a start anchor.
const UNESCAPED = String.raw`(?<!\\)(?:\\\\)*`;
const SELECTOR_BRANCH = String.raw`(?:^/\^?|${UNESCAPED}(?:(?:\((?:\?[:!=])?|\|)\^?|\.\*\?\^))`;
const ENCODED_WINDOWS_SEPARATOR = escapeRegex(WINDOWS_PATH_SEPARATOR);
const ABSOLUTE_SELECTOR_PATH = String.raw`(?:\\?/(?!\))|\\\\|[a-z]:(?:\\?/|\\\\|${ENCODED_WINDOWS_SEPARATOR})|${ENCODED_WINDOWS_SEPARATOR.repeat(2)})`;
const SELECTOR_PATH_OR_CLASS = new RegExp(
  String.raw`(${SELECTOR_BRANCH})${ABSOLUTE_SELECTOR_PATH}|${UNESCAPED}\[(?:\\.|[^\\\]])*(?:\]|$)`,
  "gi"
);

/** Redact workspace paths in argv. A null physical root means workspace resolution failed. */
export function redactWorkspaceCommand(command: string, root?: string, physicalRoot?: string | null): string {
  let tokens: ReturnType<typeof tokenizeExecutableCommand>;
  try {tokens = tokenizeExecutableCommand(command);}
  catch {return "[Command unavailable]";}

  const roots = new Set([root, physicalRoot].filter((value) => typeof value === "string"));
  let end = 0;
  let display = "";
  let projects = false;
  const argumentsInOrder = tokens.values();
  for (const token of argumentsInOrder) {
    const attachedConfig = token.value.startsWith("-c") && token.value.length > 2;
    const equals = token.value.indexOf("=");
    const option = attachedConfig ? "-c" : equals === -1 ? token.value : token.value.slice(0, equals);
    const selector = token !== tokens[0] && /^\/.*\/[gi]*(?::\d+(?::\d*)?)?$/.test(token.value);
    const generatedSelector = selector && (token.value.startsWith("/^") || token.value.startsWith("/(?:^|")) &&
      token.value.includes(String.raw`\.feature\.spec\.`);
    if (option.startsWith("-")) {projects = option === "--project" && equals === -1;}
    else if (projects && !generatedSelector) {continue;}
    if (TEXT_OPTIONS.has(option) && equals === -1) {argumentsInOrder.next(); continue;}
    const isReporter = REPORTER_OPTIONS.has(option);
    const isPathOption = PATH_OPTIONS.has(option) || isReporter;
    const inline = isPathOption && (attachedConfig || equals !== -1);
    const argument = isPathOption && !inline ? argumentsInOrder.next().value : token;
    if (!argument || (!isPathOption && token.value.startsWith("-"))) {continue;}
    if (generatedSelector && physicalRoot === null) {return "[Command unavailable]";}

    const prefix = inline ? token.value.slice(0, attachedConfig ? 2 : equals + 1) : "";
    const value = argument.value.slice(prefix.length);
    const redacted = isReporter ? value.split(",").map((part) => {
      const reporter = part.trim();
      return part.replace(reporter, () => redactWorkspaceArgument(reporter, roots));
    }).join(",") : selector && !isPathOption ? redactWorkspaceSelector(value, roots) : redactWorkspaceArgument(value, roots);
    if (redacted === value) {continue;}
    display += command.slice(end, argument.start) + prefix + quoteExecutableArgument(redacted);
    end = argument.end;
  }
  return display + command.slice(end);
}

function redactWorkspaceSelector(value: string, roots: ReadonlySet<string>): string {
  const prefixes = [...roots].map((root) => {
    const syntax = pathSyntax([root]);
    const canonical = canonicalCwd(root, syntax.windows);
    return pathPattern(canonical, syntax) + (canonical.endsWith(syntax.paths.sep) ? "" : syntax.separator);
  }).sort((left, right) => right.length - left.length);
  let start = 0;
  let display = "";
  for (const branch of value.matchAll(SELECTOR_PATH_OR_CLASS)) {
    const [, opening] = branch;
    if (opening === undefined) {continue;}
    const branchStart = branch.index + opening.length;
    const prefix = prefixes.find((candidate) => value.startsWith(candidate, branchStart));
    if (prefix === undefined) {return "[Path unavailable]";}
    display += value.slice(start, branchStart);
    start = branchStart + prefix.length;
  }
  return display + value.slice(start);
}

function redactWorkspaceArgument(value: string, roots: ReadonlySet<string>): string {
  for (const root of roots) {
    const { paths, windows } = pathSyntax([root]);
    if (!paths.isAbsolute(value)) {continue;}
    const canonical = canonicalCwd(root, windows);
    const relative = relativeChildPath(canonical, value, paths);
    if (relative !== undefined) {
      return windows && value.includes("/") ? relative.replaceAll("\\", "/") : relative;
    }
    if (paths.relative(canonical, value) === "") {return ".";}
  }
  // A workspace link can change during the run. An unmatched absolute path might point to its old target.
  return pathSyntax([value]).paths.isAbsolute(value) ? "[Path unavailable]" : value;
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
