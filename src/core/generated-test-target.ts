import * as fs from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import { samePath } from "../utils/path-keys";
import { generatedSpecFilter, isSameOrInsideDir, toPathFilterRegex } from "../utils/working-dir";
import { listGeneratedSpecs } from "./generated-spec-freshness";
import { duplicateTitleAdvice, inspectGeneratedTests } from "./generated-test-titles";
import {
  parseBddFileData,
  parseBddSourcePath,
  newestGeneratedSpecPath,
  resolveGeneratedSpecPaths,
} from "../parsers/bdd-file-data-parser";

export type ExactGeneratedTargets =
  | { readonly targets: string[] }
  | { readonly reason: string; readonly tooLarge?: true };

// Checking a row parses the whole spec on the extension host. 8 MiB holds thousands of outline rows; larger files block it for seconds.
const MAX_EXACT_SPEC_BYTES = 8 * 1024 * 1024;

export function generatedSpecPaths(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string
): string[] {
  return resolveGeneratedSpecPaths(workingDir, featuresGenDir, featurePath);
}

/**
 * Scope a feature or folder. The configured directory is read, so its specs are chosen by the source
 * they record. Other projects can generate anywhere, so their specs are matched by path alone.
 */
export async function scopedGeneratedSpecFilter(workingDir: string, featuresGenDir: string, target: string, signal?: AbortSignal): Promise<string> {
  const root = path.resolve(workingDir, featuresGenDir);
  const candidates = await listGeneratedSpecs(root, signal);
  if (candidates === undefined && !(await isMissing(root))) {
    throw new Error(`Could not scan generated specs in ${root}. Run bddgen and check playwrightBddRunner.featuresGenDir before retrying.`);
  }
  const aliases = candidates?.length ? await generatedRootAliases(root, workingDir, featuresGenDir) : [];
  const scopes = new Map<string, string | undefined>();
  const newest = new Map<string, string>();
  for (const spec of candidates ?? []) {
    signal?.throwIfAborted();
    const stem = spec.match(/^(.*\.feature)\.spec\.[jt]s$/u)?.[1];
    if (stem === undefined) {continue;}
    scopes.set(spec, undefined);
    const selected = newest.has(stem) ? newestGeneratedSpecPath(stem) : spec;
    if (selected === undefined) {throw new Error(`Generated specs for ${stem} changed during selection. Run bddgen and retry.`);}
    newest.set(stem, selected);
  }
  let matched = false;
  const header = Buffer.alloc(8192);
  for (const [stem, spec] of newest) {
    const source = parseBddSourcePath(await readGeneratedHeader(spec, header, signal), workingDir);
    if (source === undefined) {
      throw new Error(`Generated spec ${spec} has no readable source identity. Run bddgen and retry.`);
    }
    if (isSameOrInsideDir(source, target)) {
      matched = true;
      scopes.set(spec, mirroredDirectory(stem, path.relative(target, source)) ?? spec);
    }
  }
  // Another project may still generate a feature of this project, so Playwright decides whether anything matches.
  if (!matched && !isSameOrInsideDir(target, workingDir)) {
    throw new Error(`No generated specs match ${target}. Run bddgen and check playwrightBddRunner.featuresGenDir before retrying.`);
  }
  signal?.throwIfAborted();
  // A target that holds the whole project has no path of its own to look for in another output directory.
  const elsewhere = isSameOrInsideDir(workingDir, target) ? "//" : toPathFilterRegex(workingDir, target);
  return generatedSpecFilter(root, scopes, elsewhere, ...aliases);
}

async function generatedRootAliases(root: string, workingDir: string, featuresGenDir: string): Promise<string[]> {
  const physicalRoot = await realpath(root);
  if (physicalRoot === root) {return [];}
  if (path.isAbsolute(featuresGenDir)) {return [physicalRoot];}

  // Playwright may resolve outputDir from a physical working directory and retain the output link.
  const physicalWorkspace = await realpath(workingDir).catch(() => undefined);
  if (physicalWorkspace === undefined) {return [physicalRoot];}
  const fromPhysicalWorkspace = path.resolve(physicalWorkspace, featuresGenDir);
  if (fromPhysicalWorkspace === root || fromPhysicalWorkspace === physicalRoot) {return [physicalRoot];}
  const resolved = await realpath(fromPhysicalWorkspace).catch(() => undefined);
  return resolved !== undefined && samePath(resolved, physicalRoot)
    ? [physicalRoot, fromPhysicalWorkspace]
    : [physicalRoot];
}

async function isMissing(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** bddgen mirrors source folders. Drop the shared tail to find the directory generated from the target folder. */
function mirroredDirectory(stem: string, sourceBelowTarget: string): string | undefined {
  if (sourceBelowTarget === "") {return undefined;}
  let directory = stem;
  let rest = sourceBelowTarget;
  while (rest !== "." && path.basename(directory) === path.basename(rest)) {
    directory = path.dirname(directory);
    rest = path.dirname(rest);
  }
  return directory;
}

async function readGeneratedHeader(spec: string, buffer: Buffer, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const handle = await open(spec, "r");
  try {
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) {return buffer.toString("utf8", 0, offset);}
      offset += bytesRead;
    }
    const lastCompleteLine = buffer.lastIndexOf(10);
    return lastCompleteLine === -1 ? "" : buffer.toString("utf8", 0, lastCompleteLine);
  } finally {
    await handle.close();
  }
}

interface VerifiedGeneratedSpec {
  readonly path: string;
  /** Only the start of the file when it is too large. */
  readonly content: string;
  readonly tooLarge: boolean;
}

function readStart(file: string): string {
  const descriptor = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(8192);
    return buffer.toString("utf8", 0, fs.readSync(descriptor, buffer));
  } finally {
    fs.closeSync(descriptor);
  }
}

function readVerifiedGeneratedSpecs(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string,
  specPaths = generatedSpecPaths(workingDir, featuresGenDir, featurePath),
  maxBytes = MAX_EXACT_SPEC_BYTES
): { specs: VerifiedGeneratedSpec[] } | { reason: string } {
  const specs: VerifiedGeneratedSpec[] = [];
  const foreignSources: string[] = [];
  for (const specPath of specPaths) {
    let content: string;
    let tooLarge: boolean;
    try {
      tooLarge = fs.statSync(specPath).size > maxBytes;
      content = tooLarge ? readStart(specPath) : fs.readFileSync(specPath, "utf8");
    }
    catch {return { reason: `generated spec ${specPath} could not be read` };}
    const source = parseBddSourcePath(content, workingDir);
    if (source === undefined) {
      return {
        reason: `generated spec ${specPath} has no "Generated from" source identity; regenerate it before running`,
      };
    }
    if (!samePath(source, featurePath)) {
      foreignSources.push(`${specPath} belongs to ${source}`);
      continue;
    }
    specs.push({ path: specPath, content, tooLarge });
  }
  if (specs.length === 0 && foreignSources.length > 0) {
    return {
      reason: `no generated spec belongs to ${path.resolve(featurePath)}; ${foreignSources.join("; ")}. ` +
        "Check the bddgen features configuration and regenerate it",
    };
  }
  return { specs };
}

/** Verify each generated spec declares the requested source feature before it can be targeted. */
export function verifiedGeneratedSpecPaths(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string,
  specPaths = generatedSpecPaths(workingDir, featuresGenDir, featurePath)
): { paths: string[] } | { reason: string } {
  const verified = readVerifiedGeneratedSpecs(
    workingDir,
    featuresGenDir,
    featurePath,
    specPaths
  );
  return "reason" in verified
    ? verified
    : { paths: verified.specs.map((spec) => spec.path) };
}

/**
 * Feature lines whose generated test bddgen skipped for undefined steps (skip-scenario mode),
 * unioned across every verified generated spec of the feature. Specs belonging to another
 * feature contribute nothing; an unreadable or unidentified spec fails the verification as a
 * unit (readVerifiedGeneratedSpecs's contract), which empties the whole union.
 */
export function missingStepSkipLines(
  workingDir: string,
  featuresGenDir: string,
  featureFsPath: string
): ReadonlySet<number> {
  const lines = new Set<number>();
  const verified = readVerifiedGeneratedSpecs(workingDir, featuresGenDir, featureFsPath, undefined, Number.POSITIVE_INFINITY);
  if ("reason" in verified) {return lines;}
  for (const { content } of verified.specs) {
    for (const line of parseBddFileData(content)?.missingStepPickleLines ?? []) {
      lines.add(line);
    }
  }
  return lines;
}

/** Resolve each selected source row in all BDD projects that generated it. */
export function exactGeneratedTargets(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string,
  sourceLineNumbers: number | readonly number[] | undefined,
  specPaths = generatedSpecPaths(workingDir, featuresGenDir, featurePath),
  strictSelectors = false
): ExactGeneratedTargets {
  const sourceLines = typeof sourceLineNumbers === "number" ? [sourceLineNumbers] : sourceLineNumbers;
  if (!sourceLines?.length || sourceLines.some((line) => !Number.isInteger(line) || line <= 0)) {
    return { reason: "the test item has no line number" };
  }
  if (specPaths.length === 0) {
    return { reason: `no generated spec exists for the feature under ${workingDir}` };
  }
  const verified = readVerifiedGeneratedSpecs(
    workingDir,
    featuresGenDir,
    featurePath,
    specPaths
  );
  if ("reason" in verified) {return verified;}
  const targets: string[] = [];
  const unmatched = new Set(sourceLines);
  for (const { path: specPath, content, tooLarge } of verified.specs) {
    if (tooLarge) {
      return {
        reason: `generated spec ${specPath} is larger than the ${MAX_EXACT_SPEC_BYTES / 1024 / 1024} MiB limit for running single rows or scenarios. Run the whole feature, or split it into smaller features`,
        tooLarge,
      };
    }
    const mapping = parseBddFileData(content);
    if (mapping === undefined) {
      return { reason: `invalid bddFileData mapping in ${specPath}. Regenerate it before running` };
    }
    if (!sourceLines.some((line) => mapping.testLines.has(line))) {continue;}
    const registrations = inspectGeneratedTests(content, mapping.pickleLines);
    if (registrations?.duplicate !== undefined) {
      return { reason: `duplicate Playwright test title at feature lines ${registrations.duplicate.join(" and ")}. ${duplicateTitleAdvice}` };
    }
    // Require a one-to-one match. A shifted row can land on another test's actual registration.
    for (const line of mapping.pickleLines.keys()) {
      if (registrations?.testLines.get(line) !== true) {
        return { reason: `${specPath}:${line}: line ${line} does not identify a generated test registration. Regenerate it before running` };
      }
    }
    if (registrations?.testLines.size !== mapping.pickleLines.size) {
      return { reason: `Generated spec ${specPath} contains test registrations missing from bddFileData. Regenerate it before running` };
    }
    const relative = path.relative(workingDir, specPath);
    const specArg = relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
      ? specPath
      : relative;
    const selector = strictSelectors ? toPathFilterRegex(workingDir, specPath, "spec") : specArg.split(path.sep).join("/");
    for (const sourceLine of sourceLines) {
      const pwTestLine = mapping.testLines.get(sourceLine);
      if (pwTestLine === undefined) {continue;}
      unmatched.delete(sourceLine);
      targets.push(`${selector}:${pwTestLine}`);
    }
  }
  const missing = unmatched.values().next().value;
  if (missing !== undefined) {
    return { reason: `line ${missing} has no bddFileData mapping in any verified generated spec (tag filter, stale spec or feature/spec drift)` };
  }
  return { targets };
}

export function needsGeneratedSpecs(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string,
  sourceLineNumbers: number | readonly number[] | undefined,
  outlineName: string | undefined,
  scenarioName: string | undefined,
  hasProvidedTargets: boolean
): boolean {
  if (hasProvidedTargets) {return false;}
  const relative = path.relative(workingDir, featurePath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  if (
    sourceLineNumbers !== undefined &&
    (typeof sourceLineNumbers !== "number" || sourceLineNumbers > 0) &&
    (scenarioName !== undefined || outlineName !== undefined)
  ) {
    const verified = verifiedGeneratedSpecPaths(
      workingDir,
      featuresGenDir,
      featurePath
    );
    if ("reason" in verified) {return false;}
    const exact = exactGeneratedTargets(
      workingDir,
      featuresGenDir,
      featurePath,
      sourceLineNumbers,
      verified.paths
    );
    return "reason" in exact && exact.tooLarge !== true;
  }
  if (outlineName === undefined) {return false;}
  const verified = verifiedGeneratedSpecPaths(workingDir, featuresGenDir, featurePath);
  return "paths" in verified && verified.paths.length === 0;
}
