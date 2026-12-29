import * as vscode from "vscode";
import * as fs from "node:fs";
import { errorMessage } from "../utils/text";
import { relativeChildPath } from "../utils/working-dir";
import { Logger } from "../utils/logger";
import {
  extractStepDefsFromSource,
  ParsedStepDef,
} from "./step-definition-provider";
import { FEATURE_LINE_RE, RULE_LINE_RE, SCENARIO_BOUNDARY_RE, STEP_KEYWORDS } from "../parsers/gherkin-keywords";
import { computeSkipRanges } from "./feature-skip-ranges";
import { buildExcludeGlob, excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../utils/path-keys";
import { toWorkspaceRelative } from "../utils/workspace-path";
import { findStepMatches } from "./match-step-definitions";
import { collectOutlines, OutlineBlock, indexOutlinesByStepLine, stepCandidates } from "./outline-blocks";
import { docStringMask } from "../parsers/gherkin-slice";

export interface UnmatchedStep {
  line: number;
  keyword: string;
  effectiveKeyword: "Given" | "When" | "Then";
  text: string;
}

export interface ParsedFeatureStep extends UnmatchedStep {
  /** The texts this step runs as: one per distinct Examples row, or just `text` outside an outline. */
  candidates: string[];
}

export interface ParsedStepDefWithFile extends ParsedStepDef {
  filePath: string;
}

const STEP_LINE_WITH_KEYWORD_RE = new RegExp(`^\\s*(${STEP_KEYWORDS})\\s+(.+?)\\s*$`);

const CONFIG_NAMESPACE = "playwrightBddRunner";
const STEP_PATHS_KEY = "stepDefinitionPaths";
const STEP_EXCLUDE_PATHS_KEY = "stepDefinitionExcludePaths";

interface DiscoveryTarget {
  folder: vscode.WorkspaceFolder | undefined;
  globs: readonly string[];
  // Brace-glob of directories excluded from findFiles (node_modules, generated/output dirs).
  exclude: string;
  // Directory names (slash-normalized) used to filter watcher events.
  excludeFragments: string[];
}

/**
 * Step definitions only ever live in TypeScript/JavaScript sources. Whatever the
 * configured globs match, anything else (report logs, .html/.txt/.json attachments
 * that echo `Given("...")` calls) must never be parsed as a step-definition file.
 */
const STEP_FILE_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

export function isStepSourceFile(fsPath: string): boolean {
  const dot = fsPath.lastIndexOf(".");
  if (dot === -1) {return false;}
  return STEP_FILE_EXTENSIONS.has(fsPath.slice(dot).toLowerCase());
}

export function stepPatterns(folder: vscode.WorkspaceFolder, fallback: readonly string[]): readonly string[] {
  return discoverySettings(folder, fallback).globs;
}

function discoverySettings(folder: vscode.WorkspaceFolder | undefined, fallbackGlobs: readonly string[]) {
  const config = vscode.workspace.getConfiguration(CONFIG_NAMESPACE, folder?.uri);
  return {
    globs: folder ? config.get<readonly string[]>(STEP_PATHS_KEY, fallbackGlobs) : fallbackGlobs,
    extraExcludes: config.get<string[]>(STEP_EXCLUDE_PATHS_KEY, []),
    excludeFragments: excludedDirFragments(folder?.uri),
  };
}

function discoveryTarget(folder: vscode.WorkspaceFolder | undefined, settings: ReturnType<typeof discoverySettings>): DiscoveryTarget {
  const { globs, extraExcludes, excludeFragments } = settings;
  const exclude = buildExcludeGlob(excludeFragments, extraExcludes.map((g) => g.trim()).filter((g) => g.length > 0));
  return { folder, globs, exclude, excludeFragments };
}

/**
 * Resolve where to scan for step definitions, scoped per workspace folder.
 * `stepDefinitionPaths` is a `resource`-scoped setting, so in a multi-root / monorepo
 * workspace each folder can declare its own step directories. We read the folder-scoped
 * value and bind discovery to that folder via RelativePattern, so a folder's globs only
 * ever match inside that folder — discovery never reaches outside the directories a
 * folder declares. Each folder's generated `featuresGenDir` (plus the Playwright
 * report/results dirs) is excluded, so even a broad glob can't mistake generated
 * Given/When/Then invocations for definitions; users can exclude additional
 * directories via `stepDefinitionExcludePaths`. Falls back to the caller-supplied
 * globs when there are no workspace folders (unit tests, loose-file windows).
 */
function resolveDiscoveryTargets(fallbackGlobs: readonly string[]): DiscoveryTarget[] {
  const folders = vscode.workspace.workspaceFolders;
  return (folders?.length ? folders : [undefined]).map((folder) => discoveryTarget(folder, discoverySettings(folder, fallbackGlobs)));
}

function discoveryKey(targets: DiscoveryTarget[]): string {
  return targets
    .map((t) => `${t.folder?.uri.toString() ?? ""}\x01${[...t.globs].sort().join("\0")}|${t.exclude}`)
    .sort()
    .join("\x02");
}

function stepPattern(target: DiscoveryTarget, glob: string): vscode.GlobPattern {
  return target.folder ? new vscode.RelativePattern(target.folder, glob) : glob;
}

function watchTargets(
  targets: DiscoveryTarget[],
  invalidate: (membershipChanged: boolean) => void,
  watchChanges: boolean,
): vscode.FileSystemWatcher[] {
  return targets.flatMap((target) => {
    const onEvent = (uri: vscode.Uri, membershipChanged: boolean): void => {
      if (!isUnderExcludedDir(uri.fsPath, target.excludeFragments)) {invalidate(membershipChanged);}
    };
    return [...new Set(target.globs)].map((glob) => {
      const watcher = vscode.workspace.createFileSystemWatcher(stepPattern(target, glob));
      watcher.onDidCreate(uri => onEvent(uri, true));
      watcher.onDidDelete(uri => onEvent(uri, true));
      if (watchChanges) {watcher.onDidChange(uri => onEvent(uri, false));}
      return watcher;
    });
  });
}

interface FileDefs<T> {
  file: string;
  defs: T[];
}

function comparableRelPath(file: string): string {
  return toWorkspaceRelative(file).replaceAll("\\", "/").toLowerCase();
}

type StepPattern = Pick<ParsedStepDef, "line" | "isRegex" | "pattern">;

function signatureOf({ defs }: FileDefs<StepPattern>): string {
  return defs
    .map((d) => `${d.line}\0${d.isRegex ? "r" : "s"}\0${d.pattern}`)
    .join("\n");
}

/**
 * Drop structural copies of step-definition files. Report tools (e.g. Playwright's
 * HTML report attaching test sources) mirror the source tree into their output
 * folder, producing `reports/.../e2e/steps/login.steps.ts` next to the real
 * `e2e/steps/login.steps.ts`. Such copies are textually identical to real
 * definitions, so no content check can reject them — but they betray themselves
 * structurally: identical definitions at identical lines AND a path that ends with
 * the original's workspace-relative path. Only the nested duplicate is dropped;
 * two files that merely share patterns (a genuine runtime ambiguity) are both kept.
 */
export function dropStructuralCopies<T extends StepPattern>(
  entries: FileDefs<T>[],
  signature: (entry: FileDefs<T>) => string = signatureOf,
): FileDefs<T>[] {
  const bySignature = new Map<string, FileDefs<T>[]>();
  for (const entry of entries) {
    if (entry.defs.length === 0) {continue;}
    const sig = signature(entry);
    const group = bySignature.get(sig);
    if (group) {group.push(entry);} else {bySignature.set(sig, [entry]);}
  }

  const copies = new Set<string>();
  for (const group of bySignature.values()) {
    if (group.length < 2) {continue;}
    for (const file of findNestedCopies(group)) {copies.add(file);}
  }
  if (copies.size === 0) {return entries;}
  return entries.filter((e) => !copies.has(e.file));
}

/** Within a same-signature group, files whose relative path nests another's are copies. */
function findNestedCopies(group: readonly { file: string }[]): string[] {
  const rels = group.map((g) => ({ file: g.file, rel: comparableRelPath(g.file) }));
  return rels
    .filter((candidate) =>
      rels.some(
        (original) =>
          original !== candidate &&
          candidate.rel.length > original.rel.length &&
          candidate.rel.endsWith(`/${original.rel}`)
      )
    )
    .map((c) => c.file);
}

/** A bounded folder scan for callers that own cancellation and do not need live discovery. */
export async function findStepFilesInFolder(
  folder: vscode.WorkspaceFolder,
  fallbackGlobs: readonly string[],
  maxFiles: number,
  token: vscode.CancellationToken,
  selected?: readonly string[],
): Promise<string[] | undefined> {
  if (token.isCancellationRequested || maxFiles < 0 || !Number.isSafeInteger(maxFiles + 1)) {return undefined;}
  const settings = discoverySettings(folder, fallbackGlobs);
  if ([settings.globs, settings.extraExcludes, settings.excludeFragments].some((globs) =>
    !Array.isArray(globs) || globs.length > MAX_ONE_SHOT_GLOBS
    || globs.some((glob) => typeof glob !== "string" || glob.length > MAX_ONE_SHOT_GLOB_LENGTH))) {return undefined;}

  if (selected?.some(glob => !settings.globs.includes(glob))) {return undefined;}
  const target = discoveryTarget(folder, settings);
  const root = folder.uri.fsPath;
  const folderKey = folder.uri.toString();
  const files = new Set<string>();
  for (const glob of new Set(target.globs)) {
    if (selected && !selected.includes(glob)) {continue;}
    const uris = await vscode.workspace.findFiles(stepPattern(target, glob), target.exclude, maxFiles + 1, token);
    if (token.isCancellationRequested || uris.length > maxFiles) {return undefined;}
    for (const uri of uris) {
      if (uri.scheme !== folder.uri.scheme || !isStepSourceFile(uri.fsPath)) {continue;}
      const relative = relativeChildPath(root, uri.fsPath);
      if (!relative
        || isUnderExcludedDir(`/${relative}`, target.excludeFragments)
        || vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folderKey) {continue;}
      if (files.has(uri.fsPath)) {continue;}
      if (files.size >= maxFiles) {return undefined;}
      files.add(uri.fsPath);
    }
  }
  return [...files];
}

export class StepResolver implements vscode.Disposable {
  private readonly logger: Logger;
  private readonly cache = new Map<string, { mtimeMs: number; defs: ParsedStepDef[] }>();
  private searchRevision = 0;
  private fileListCache: { globsKey: string; files: string[] } | undefined;
  private fsWatchers: vscode.FileSystemWatcher[] = [];

  constructor(logger?: Logger) {
    this.logger = logger ?? Logger.create();
  }

  public async loadAllStepDefs(globs: string[], onIncomplete?: () => void): Promise<ParsedStepDefWithFile[]> {
    const files = await this.findStepFiles(globs, onIncomplete);
    const perFile = files.map((file) => ({ file, defs: this.parseStepFile(file, onIncomplete) }));
    const all: ParsedStepDefWithFile[] = [];
    for (const { file, defs } of dropStructuralCopies(perFile)) {
      for (const def of defs) {
        all.push({ ...def, filePath: file });
      }
    }
    return all;
  }

  public parseStepFile(filePath: string, onIncomplete?: () => void): ParsedStepDef[] {
    if (!isStepSourceFile(filePath)) {return [];}
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      onIncomplete?.();
      return [];
    }
    const cached = this.cache.get(filePath);
    if (cached?.mtimeMs === stat.mtimeMs) {return cached.defs;}

    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch (error) {
      onIncomplete?.();
      this.logger.warn(`Could not read step file: ${filePath}`, {
        error: errorMessage(error),
      });
      return [];
    }

    const defs = extractStepDefsFromSource(content);
    this.cache.set(filePath, { mtimeMs: stat.mtimeMs, defs });
    return defs;
  }

  public discoveryKey(globs: string[]): string {
    return discoveryKey(resolveDiscoveryTargets(globs));
  }

  public stepFileSelector(globs: readonly string[]): vscode.DocumentSelector {
    return resolveDiscoveryTargets(globs).flatMap((target) =>
      target.globs.map((glob) => ({ scheme: "file", pattern: stepPattern(target, glob) })),
    );
  }

  public watchStepFiles(globs: readonly string[], onChange: () => void, watchChanges = true): vscode.Disposable {
    const watchers = watchTargets(resolveDiscoveryTargets(globs), membershipChanged => {
      // A diagnostics watcher can run before the resolver's own file-list watcher.
      if (membershipChanged) {this.invalidateFileList();}
      onChange();
    }, watchChanges);
    return { dispose: () => {for (const watcher of watchers) {watcher.dispose();}} };
  }

  public async findStepFiles(globs: string[], onIncomplete?: () => void): Promise<string[]> {
    const targets = resolveDiscoveryTargets(globs);
    const globsKey = discoveryKey(targets);
    if (this.fileListCache?.globsKey === globsKey) {
      return this.fileListCache.files;
    }

    const revision = ++this.searchRevision;
    let uriArrays: vscode.Uri[][];
    try {
      uriArrays = await Promise.all(
        targets.flatMap((t) =>
          t.globs.map((glob) => vscode.workspace.findFiles(stepPattern(t, glob), t.exclude))
        )
      );
    } catch (error) {
      onIncomplete?.();
      this.logger.warn("Failed to find step files", {
        error: errorMessage(error),
      });
      return [];
    }
    const seen = new Set<string>();
    for (const uris of uriArrays) {
      for (const uri of uris) {
        if (isStepSourceFile(uri.fsPath)) {seen.add(uri.fsPath);}
      }
    }
    const files = Array.from(seen);
    if (revision !== this.searchRevision) {return files;}
    this.fileListCache = { globsKey, files };
    this.disposeWatchers();
    this.fsWatchers = watchTargets(targets, () => this.invalidateFileList(), false);
    return files;
  }

  public invalidateFileList(): void {
    this.searchRevision++;
    this.fileListCache = undefined;
  }

  public disposeWatchers(): void {
    for (const w of this.fsWatchers) {
      try { w.dispose(); } catch { /* ignore */ }
    }
    this.fsWatchers.length = 0;
  }

  public dispose(): void {
    this.disposeWatchers();
    this.invalidateFileList();
    this.cache.clear();
  }

  public parseFeatureSteps(
    text: string,
    outlines: OutlineBlock[] = collectOutlines(text.split("\n"), computeSkipRanges(text)),
  ): ParsedFeatureStep[] {
    const lines = text.split("\n");
    const fenced = docStringMask(lines);
    const outlineByStepLine = indexOutlinesByStepLine(outlines);
    const steps: ParsedFeatureStep[] = [];
    let lastConcreteKeyword: "Given" | "When" | "Then" = "Given";
    // Under a Feature or Rule heading, even `* a bullet` is description until a block opens.
    let inDescription: boolean | undefined;

    for (let i = 0; i < lines.length; i++) {
      if (fenced[i]) {continue;}
      const raw = lines[i] ?? "";
      if (FEATURE_LINE_RE.test(raw)) {
        inDescription ??= true;
        continue;
      }
      if (SCENARIO_BOUNDARY_RE.test(raw)) {
        lastConcreteKeyword = "Given";
        inDescription = RULE_LINE_RE.test(raw);
        continue;
      }
      if (inDescription) {continue;}
      const m = STEP_LINE_WITH_KEYWORD_RE.exec(raw);
      if (!m) {continue;}
      const keyword = m[1] as "Given" | "When" | "Then" | "And" | "But" | "*";
      const text = m[2] ?? "";

      if (keyword === "Given" || keyword === "When" || keyword === "Then") {
        lastConcreteKeyword = keyword;
      }

      const candidates = stepCandidates(text, outlineByStepLine.get(i));
      steps.push({ line: i, keyword, effectiveKeyword: lastConcreteKeyword, text, candidates });
    }

    return steps;
  }

  public findUnmatchedSteps(featureText: string, defs: ParsedStepDef[]): UnmatchedStep[] {
    const skipRanges = computeSkipRanges(featureText);
    const unmatched: UnmatchedStep[] = [];
    for (const step of this.parseFeatureSteps(featureText)) {
      if (skipRanges.has(step.line)) {continue;}
      if (!this.matchFeatureStep(step, defs).unmatched) {continue;}
      unmatched.push({
        line: step.line,
        keyword: step.keyword,
        effectiveKeyword: step.effectiveKeyword,
        text: step.text,
      });
    }
    return unmatched;
  }

  public findStepMatches<T extends ParsedStepDef>(stepText: string, defs: T[]): T[] {
    return findStepMatches(stepText, defs);
  }

  /**
   * Definitions any row of the step reaches, in the order given, and whether some row reaches none. An outline
   * without Examples values yet is matched on its written text.
   */
  public matchFeatureStep<T extends ParsedStepDef>(step: ParsedFeatureStep, defs: T[]): { matches: T[]; unmatched: boolean } {
    const texts = step.candidates.length > 0 ? step.candidates : [step.text];
    const matchesByText = texts.map((text) => findStepMatches(text, defs));
    const reached = new Set(matchesByText.flat());
    return {
      matches: defs.filter((def) => reached.has(def)),
      unmatched: matchesByText.some((matches) => matches.length === 0),
    };
  }

  public invalidate(filePath: string): void {
    this.cache.delete(filePath);
  }
}
