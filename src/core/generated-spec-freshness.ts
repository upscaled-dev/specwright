import * as fs from "node:fs/promises";
import type { Dir } from "node:fs";
import * as path from "node:path";
import { fileVersion } from "../traceability/file-version";
import { ALWAYS_EXCLUDED_DIRS } from "../utils/discovery-excludes";
import { isSameOrInsideDir } from "../utils/working-dir";

const MAX_FILES = 12_000;
const MAX_DEPTH = 32;
const STAT_CONCURRENCY = 32;
const MAX_SCAN_MS = 200;
export const GENERATED_SPEC_REUSE_IGNORED_DIRECTORIES = new Set([
  ".git",
  ...ALWAYS_EXCLUDED_DIRS,
  "coverage",
  ".cache",
  ".local",
  ".vscode-test",
  "allure-report",
  "allure-results",
  "blob-report",
  ".nyc_output",
  "reports",
]);
const SOURCE_EXTENSIONS = new Set([
  ".feature", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".json", ".yaml", ".yml",
]);

export interface GeneratedSpecFreshness {
  readonly inputs: readonly string[];
  readonly generatedSpecs: readonly string[];
}

function isRelevantInput(relativePath: string): boolean {
  const name = path.basename(relativePath);
  const extension = path.extname(name).toLowerCase();
  return SOURCE_EXTENSIONS.has(extension) ||
    name === "yarn.lock" ||
    name === "bun.lockb" ||
    name.startsWith(".env") ||
    /(?:^|[.-])(?:config|rc)(?:[.-]|$)/i.test(name);
}

function isGeneratedSpec(relativePath: string): boolean {
  return /\.spec\.(?:[cm]?[jt]s|jsx|tsx)$/i.test(relativePath);
}

async function listTree(
  root: string,
  include: (relativePath: string) => boolean,
  signal: AbortSignal | undefined,
  ignoredDirectories: ReadonlySet<string>,
  skipDirectory: ((relativePath: string) => boolean) | undefined,
  deadline: number
): Promise<Array<{ absolute: string; relative: string }> | undefined> {
  const pending: Array<{ directory: string; relative: string; depth: number }> = [{
    directory: root,
    relative: "",
    depth: 0,
  }];
  const files: Array<{ absolute: string; relative: string }> = [];
  let visited = 0;
  while (pending.length > 0) {
    if (signal?.aborted || Date.now() > deadline) {return undefined;}
    const current = pending.pop();
    if (current === undefined) {return undefined;}
    if (current.depth > MAX_DEPTH) {return undefined;}
    let directory: Dir;
    try {directory = await fs.opendir(current.directory);}
    catch {return undefined;}
    try {
      for await (const entry of directory) {
        if (signal?.aborted || Date.now() > deadline || ++visited > MAX_FILES) {return undefined;}
        const relative = current.relative === "" ? entry.name : path.join(current.relative, entry.name);
        const absolute = path.join(root, relative);
        if (entry.isSymbolicLink()) {return undefined;}
        if (entry.isDirectory()) {
          if (!ignoredDirectories.has(entry.name) && !skipDirectory?.(relative)) {
            pending.push({ directory: absolute, relative, depth: current.depth + 1 });
          }
          continue;
        }
        if (!entry.isFile()) {return undefined;}
        if (!include(relative)) {continue;}
        files.push({ absolute, relative });
      }
    } catch {return undefined;}
  }
  return files;
}

/** Use the same bounded traversal when a path run needs the generated source headers. */
export async function listGeneratedSpecs(root: string, signal?: AbortSignal): Promise<string[] | undefined> {
  // The short deadline is for the optional cache lookup. A scoped run needs the full result.
  const files = await listTree(root, isGeneratedSpec, signal, new Set(), undefined, Number.POSITIVE_INFINITY);
  return files?.map(({ absolute }) => absolute);
}

async function fingerprintTree(
  root: string,
  include: (relativePath: string) => boolean,
  signal: AbortSignal | undefined,
  ignoredDirectories: ReadonlySet<string>,
  skipDirectory: ((relativePath: string) => boolean) | undefined,
  deadline: number
): Promise<string[] | undefined> {
  const files = await listTree(root, include, signal, ignoredDirectories, skipDirectory, deadline);
  if (!files) {return undefined;}
  const fingerprints = new Array<string>(files.length);
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, files.length) }, async () => {
    while (!failed) {
      if (signal?.aborted || Date.now() > deadline) {failed = true; return;}
      const index = next++;
      if (index >= files.length) {return;}
      const file = files[index];
      if (file === undefined) {failed = true; return;}
      try {
        const stat = await fs.lstat(file.absolute, { bigint: true });
        if (!stat.isFile() || Date.now() > deadline) {failed = true; return;}
        fingerprints[index] = `${file.relative.split(path.sep).join("/")}:${fileVersion(stat)}`;
      } catch {failed = true; return;}
    }
  }));
  return failed ? undefined : fingerprints.sort();
}

/**
 * A bounded metadata fingerprint for the self-contained inputs bddgen reads and its generated
 * specs. It intentionally avoids file contents: mtime, ctime, size and file identity make this
 * a cheap freshness guard, not a cryptographic integrity check. Any unsupported layout or I/O
 * uncertainty returns undefined so callers regenerate.
 */
export async function captureGeneratedSpecFreshness(
  workingDir: string,
  featuresGenDir: string,
  signal?: AbortSignal
): Promise<GeneratedSpecFreshness | undefined> {
  const root = path.resolve(workingDir);
  const generatedRoot = path.resolve(root, featuresGenDir);
  if (!isSameOrInsideDir(generatedRoot, root) || signal?.aborted) {return undefined;}
  const deadline = Date.now() + MAX_SCAN_MS;
  const inputs = await captureGenerationInputsAt(root, generatedRoot, signal, deadline);
  if (inputs === undefined) {return undefined;}
  try {
    const generatedStat = await fs.lstat(generatedRoot);
    if (!generatedStat.isDirectory() || generatedStat.isSymbolicLink()) {return undefined;}
  } catch {return undefined;}
  const generatedSpecs = await fingerprintTree(generatedRoot, isGeneratedSpec, signal, new Set(), undefined, deadline);
  if (generatedSpecs === undefined || signal?.aborted) {return undefined;}
  return { inputs, generatedSpecs };
}

/** Capture only bddgen's source inputs before a cold generation, avoiding an unnecessary output walk. */
export async function captureGenerationInputs(
  workingDir: string,
  featuresGenDir: string,
  signal?: AbortSignal
): Promise<readonly string[] | undefined> {
  const root = path.resolve(workingDir);
  const generatedRoot = path.resolve(root, featuresGenDir);
  if (!isSameOrInsideDir(generatedRoot, root) || signal?.aborted) {return undefined;}
  return captureGenerationInputsAt(root, generatedRoot, signal, Date.now() + MAX_SCAN_MS);
}

function captureGenerationInputsAt(
  root: string,
  generatedRoot: string,
  signal: AbortSignal | undefined,
  deadline: number
): Promise<readonly string[] | undefined> {
  const generatedRelative = path.relative(root, generatedRoot);
  return fingerprintTree(
    root,
    isRelevantInput,
    signal,
    GENERATED_SPEC_REUSE_IGNORED_DIRECTORIES,
    (relative) => relative === generatedRelative,
    deadline
  );
}

export function sameGeneratedSpecFreshness(
  first: GeneratedSpecFreshness,
  second: GeneratedSpecFreshness
): boolean {
  return sameFingerprints(first.inputs, second.inputs) &&
    sameFingerprints(first.generatedSpecs, second.generatedSpecs);
}

export function sameFingerprints(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((value, index) => value === second[index]);
}
