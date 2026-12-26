import * as fs from "node:fs";
import { open, realpath } from "node:fs/promises";
import * as path from "node:path";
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
  | { readonly reason: string };

export function generatedSpecPaths(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string
): string[] {
  return resolveGeneratedSpecPaths(workingDir, featuresGenDir, featurePath);
}

/** Scope a feature or folder using the source identities in the current generated directory. */
export async function scopedGeneratedSpecFilter(workingDir: string, featuresGenDir: string, target: string, signal?: AbortSignal): Promise<string> {
  const root = path.resolve(workingDir, featuresGenDir);
  const candidates = await listGeneratedSpecs(root, signal);
  if (candidates === undefined) {
    throw new Error(`Could not scan generated specs in ${root}. Run bddgen and check playwrightBddRunner.featuresGenDir before retrying.`);
  }
  const newest = new Map<string, string>();
  for (const spec of candidates) {
    signal?.throwIfAborted();
    const stem = spec.match(/^(.*\.feature)\.spec\.[jt]s$/u)?.[1];
    if (stem === undefined) {continue;}
    const selected = newest.has(stem) ? newestGeneratedSpecPath(stem) : spec;
    if (selected === undefined) {throw new Error(`Generated specs for ${stem} changed during selection. Run bddgen and retry.`);}
    newest.set(stem, selected);
  }
  const specs: string[] = [];
  const header = Buffer.alloc(8192);
  for (const spec of newest.values()) {
    const source = parseBddSourcePath(await readGeneratedHeader(spec, header, signal), workingDir);
    if (source === undefined) {
      throw new Error(`Generated spec ${spec} has no readable source identity. Run bddgen and retry.`);
    }
    if (isSameOrInsideDir(source, target)) {specs.push(spec);}
  }
  if (specs.length === 0) {
    throw new Error(`No generated specs match ${target}. Run bddgen and check playwrightBddRunner.featuresGenDir before retrying.`);
  }
  const physicalRoot = path.resolve(await realpath(workingDir), featuresGenDir);
  signal?.throwIfAborted();
  return generatedSpecFilter(physicalRoot, specs.sort().map((spec) => path.join(physicalRoot, path.relative(root, spec))));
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

function samePath(first: string, second: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(first) === normalize(second);
}

interface VerifiedGeneratedSpec {
  readonly path: string;
  readonly content: string;
}

function readVerifiedGeneratedSpecs(
  workingDir: string,
  featuresGenDir: string,
  featurePath: string,
  specPaths = generatedSpecPaths(workingDir, featuresGenDir, featurePath)
): { specs: VerifiedGeneratedSpec[] } | { reason: string } {
  const specs: VerifiedGeneratedSpec[] = [];
  const foreignSources: string[] = [];
  for (const specPath of specPaths) {
    let content: string;
    try {content = fs.readFileSync(specPath, "utf8");}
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
    specs.push({ path: specPath, content });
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
  const verified = readVerifiedGeneratedSpecs(workingDir, featuresGenDir, featureFsPath);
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
  for (const { path: specPath, content } of verified.specs) {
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
    return "reason" in exactGeneratedTargets(
      workingDir,
      featuresGenDir,
      featurePath,
      sourceLineNumbers,
      verified.paths
    );
  }
  if (outlineName === undefined) {return false;}
  const verified = verifiedGeneratedSpecPaths(workingDir, featuresGenDir, featurePath);
  return "paths" in verified && verified.paths.length === 0;
}
