import * as path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../core/extension-config";
import { captureDefectFile, readDefectFile, type DefectFile } from "../defects/defect-evidence";
import { deliberatelySkipped } from "../parsers/bdd-file-data-parser";
import type { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import { dropStructuralCopies, findStepFilesInFolder, isStepSourceFile, stepPatterns } from "../providers/step-resolver";
import { buildExcludeGlob, DISCOVERY_SCRATCH_DIRS, excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import { DEFAULT_FEATURE_PATTERN, featurePatterns, findFeatureFilesInFolder } from "../utils/feature-paths";
import { validPlaywrightPath, type LivePlaywrightGraph, type MapPaths, type ScanPaths } from "../webview/framework-map-protocol";
import { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../utils/path-keys";
import { PLAYWRIGHT_CONFIG_NAMES } from "../utils/working-dir";
import { frameworkSourceInspector, narrowStepPaths } from "./calls";
import { parseFeatures, type FeatureIndex } from "./feature-index";
import { focusUnavailable, type FocusTarget } from "./focus";
import { protectedLabelRedactor, redactFocusedCodeLabels } from "./graph";
import { scenarioNodeId } from "./presentation";
import { pathTags } from "./matching";
import { portablePath, prepareSnapshot, serializeGraph } from "./storage";
import { graphInWorker, matchingDefinitionSize, setupSourcesInWorker } from "./worker-client";

const maxFiles = 30_000;
const maxFileBytes = 2 * 1024 * 1024;
const maxTotalBytes = 32 * 1024 * 1024;
const fileLimit = `${maxFiles.toLocaleString("en-US")} source files`;
const fileLimitExceeded = `Framework Map exceeds the limit of ${fileLimit}.`;
const narrowFeatures = "Narrow playwrightBddRunner.testFilePattern in Workspace settings.";
const narrowSources = `${narrowFeatures} ${narrowStepPaths}`;
const setupExclude = buildExcludeGlob(["node_modules", ...DISCOVERY_SCRATCH_DIRS]);

export const invalidPaths = "Check playwrightBddRunner.testFilePattern and stepDefinitionPaths in Settings, then reopen Scan paths.";
export const changedPaths = "Scan paths changed. Open Scan paths and choose again.";

export function mapPaths(folder: vscode.WorkspaceFolder, config: ExtensionConfig): MapPaths {
  const steps = stepPatterns(folder, config.stepDefinitionPaths);
  if (!Array.isArray(steps) || steps.length > MAX_ONE_SHOT_GLOBS
    || steps.some(value => typeof value !== "string" || !value.trim() || value.length > MAX_ONE_SHOT_GLOB_LENGTH)) {
    throw new Error(invalidPaths);
  }
  return { features: featurePatterns(folder, config.testFilePattern), steps: [...new Set(steps)], folders: [] };
}

function selectedFeatures(folder: vscode.WorkspaceFolder, config: ExtensionConfig, paths: MapPaths) {
  const available = mapPaths(folder, config);
  if (!paths.features.every(glob => available.features.includes(glob))
    || (available.steps.length && !paths.steps.length) || !paths.steps.every(glob => available.steps.includes(glob))) {
    throw new Error(changedPaths);
  }
  if (!paths.folders.length) {return paths.features;}
  if (paths.features.length !== 1 || paths.features[0] !== DEFAULT_FEATURE_PATTERN) {throw new Error(changedPaths);}
  return paths.folders.map(dir => `${dir}/${DEFAULT_FEATURE_PATTERN}`);
}

export class SourceSizeError extends Error {
  constructor(file: string, readonly bytes: number, readonly limit: number) {
    const size = `${bytes.toLocaleString("en-US")} bytes`;
    const maximum = `${limit / (1024 * 1024)} MiB`;
    super(limit === maxFileBytes
      ? `${file} is ${size}, above the ${maximum} per-file limit. Split the file or exclude it with Scan paths.`
      : `Adding ${file} would bring the scan to ${size}, above the ${maximum} combined source limit. Choose fewer paths in Scan paths.`);
  }
}

async function missingSource(root: string, file: string, required: boolean): Promise<boolean> {
  const parent = path.dirname(file);
  try {
    const resolvedRoot = await realpath(root);
    const resolvedParent = await realpath(parent);
    if (path.relative(path.join(resolvedRoot, path.relative(root, parent)), resolvedParent) !== "") {return false;}
    const stat = await lstat(file);
    if (required && stat.isFile() && stat.size > maxFileBytes) {
      throw new SourceSizeError(path.relative(root, file), stat.size, maxFileBytes);
    }
    return false;
  } catch (error) {
    if (error instanceof SourceSizeError) {throw error;}
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

type ScanOptions = { includeScenarios?: boolean; captureUnavailable?: boolean; features?: FeatureIndex; focus?: FocusTarget };

function scanSources(root: string, excluded: string[], signal: AbortSignal, features?: FeatureIndex, captureUnavailable = false) {
  const sources = new Map<string, { ref: DefectFile; text: string }>();
  const unavailable = new Set<string>();
  const unavailableSource = (file: string) => {if (captureUnavailable) {unavailable.add(file);}};
  let bytes = 0;
  const read = async (file: string, required?: "source" | "config"): Promise<string | null | undefined> => {
    signal.throwIfAborted();
    const known = sources.get(file);
    if (known) {return known.text;}
    if (!portablePath(file) || isUnderExcludedDir(`/${file}`, excluded)) {return null;}
    const absolute = path.join(root, file);
    const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(absolute));
    if (owner?.uri.fsPath !== root) {return null;}
    const ref = await captureDefectFile(absolute, root);
    if (!ref) {
      unavailableSource(file);
      const missing = await missingSource(root, absolute, !!required);
      signal.throwIfAborted();
      return missing ? undefined : null;
    }
    const tooManyFiles = sources.size >= maxFiles;
    if (required && tooManyFiles) {throw new Error(`${fileLimitExceeded} ${narrowSources}`);}
    if (tooManyFiles || bytes + ref.size > maxTotalBytes || ref.size > maxFileBytes) {
      if (required) {
        throw ref.size > maxFileBytes ? new SourceSizeError(file, ref.size, maxFileBytes)
          : new SourceSizeError(file, bytes + ref.size, maxTotalBytes);
      }
      unavailableSource(file);
      return null;
    }
    // Reserve before awaiting the read so a batch cannot overspend the shared budget.
    bytes += ref.size;
    let text = features?.lookup(ref)?.text;
    if (text === undefined) {
      const data = await readDefectFile(ref, maxFileBytes, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (!data) {bytes -= ref.size; unavailableSource(file); return null;}
      text = data.toString("utf8");
    }
    unavailable.delete(file);
    sources.set(file, { ref, text });
    return text;
  };
  return { read, sources, unavailable };
}

async function scanGraph(folder: vscode.WorkspaceFolder, config: ExtensionConfig, parser: FeatureParser, signal: AbortSignal,
  options: ScanOptions & { paths?: MapPaths }, live: boolean) {
  signal.throwIfAborted();
  const root = folder.uri.fsPath;
  const { read, sources, unavailable } = scanSources(root, excludedDirFragments(folder.uri), signal, options.features, options.captureUnavailable);
  const cancellation = new vscode.CancellationTokenSource();
  const abort = () => cancellation.cancel();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const patterns = options.paths ? selectedFeatures(folder, config, options.paths) : featurePatterns(folder, config.testFilePattern);
    const focus = options.focus?.node;
    if (focus && ((focus.type !== "Scenario" && focus.type !== "Example") || !portablePath(focus.file) || !focus.file.endsWith(".feature")
      || focus.id !== scenarioNodeId(focus.file, focus.line))) {throw new Error(focusUnavailable);}
    // The live panel rechecks the selection against current folder discovery before entering the scan.
    const target = focus && path.join(root, focus.file);
    const features = target && live
      ? [vscode.Uri.file(target)]
      : await findFeatureFilesInFolder(folder, patterns, maxFiles, cancellation.token);
    signal.throwIfAborted();
    if (!features) {throw new Error(`${fileLimitExceeded} ${narrowFeatures}`);}
    const own = (file: string) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath === root;
    const files = features.filter((uri) => uri.scheme === "file" && (!target || target === uri.fsPath)
      && own(uri.fsPath) && uri.fsPath.endsWith(".feature"));
    if (target && files.length !== 1) {throw new Error(focusUnavailable);}
    const steps = await findStepFilesInFolder(folder, config.stepDefinitionPaths, maxFiles, cancellation.token, options.paths?.steps);
    signal.throwIfAborted();
    if (!steps) {
      throw new Error(`Framework Map exceeds the source file or step glob limit. The scan allows up to ${fileLimit}. `
        + `${narrowStepPaths} Simplify playwrightBddRunner.stepDefinitionExcludePaths. `
        + `Use up to ${MAX_ONE_SHOT_GLOBS} globs per setting and ${MAX_ONE_SHOT_GLOB_LENGTH.toLocaleString("en-US")} characters per glob.`);
    }
    if (files.length + steps.length > maxFiles) {throw new Error(`${fileLimitExceeded} ${narrowSources}`);}
    const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
    const required = async (file: string) => {
      await read(file, "source");
      const source = sources.get(file);
      if (!source) {throw new Error(focus?.file === file ? focusUnavailable : "Cannot read a source file safely.");}
      return source;
    };
    const { scenarios, siblings, entries, hasProtectedExamples } = await parseFeatures(files.map(uri => relative(uri.fsPath)),
      required, parser, signal, options.features, options.focus);
    const code = frameworkSourceInspector(async (file, requirement) => (isStepSourceFile(file) ? read(file, requirement) : undefined));
    const perFile = [];
    for (const file of steps) {
      const local = relative(file);
      const defs = extractStepDefsFromSource((await required(local)).text);
      const registrations = await code.registrations(local, defs);
      perFile.push({ file, defs: registrations.map((def) => ({ ...def, filePath: file })) });
    }
    // A single createBdd option can be repeated by every registration in the file.
    matchingDefinitionSize(perFile.flatMap(({ defs }) => defs));
    const uniqueFiles = dropStructuralCopies(perFile, ({ file, defs }) =>
      JSON.stringify([pathTags(relative(file)), defs.map(({ line, keyword, pattern, isRegex, flags, tags, defaultTags }) =>
        [line, keyword, pattern, isRegex, flags, tags, defaultTags])]));
    const definitions = uniqueFiles.flatMap(({ defs }) => defs);
    let remainingSetupMatches = maxFiles;
    const { matchKeywords, hooks } = await code.setupSources(PLAYWRIGHT_CONFIG_NAMES, async (pattern) => {
      const local = path.isAbsolute(pattern) ? relative(pattern) : pattern.replace(/^\.\//, "");
      if (remainingSetupMatches < 0 || !local || local.split("/").includes("..")) {return undefined;}
      try {
        const matches = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, local),
          setupExclude, remainingSetupMatches + 1, cancellation.token);
        signal.throwIfAborted();
        remainingSetupMatches -= matches.length;
        if (remainingSetupMatches < 0 || matches.some(uri => uri.scheme !== "file" || !own(uri.fsPath))) {return undefined;}
        return matches.map((uri) => relative(uri.fsPath)).sort();
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
    });
    const job = { root, scenarios, definitions, matchKeywords, hooks, live };
    const { graph, incomplete: incompleteMatching } = await graphInWorker(job, signal);
    let incompleteSetup = false;
    const matchSiblingSources = focus ? async () => {
      if (!siblings.length) {return { ids: [], incomplete: false };}
      try {return await setupSourcesInWorker({ ...job, scenarios: siblings }, signal);}
      catch {
        signal.throwIfAborted();
        incompleteSetup = true;
        return { ids: [], incomplete: true };
      }
    } : undefined;
    const redactionRows = siblings.length ? [...scenarios, ...siblings] : scenarios;
    const redactRequest = protectedLabelRedactor(redactionRows);
    const skippedFeatures = new Set(redactionRows.filter(scenario => deliberatelySkipped(scenario.tags)).map(scenario => relative(scenario.filePath)));
    const setupGraphLimit = await code.addCalls(graph, { matchSiblingSources, redactRequest, skippedFeatures, incompleteMatching });
    signal.throwIfAborted();
    if (focus && redactRequest) {redactFocusedCodeLabels(graph, redactRequest);}
    options.features?.replace(entries);
    return { root, graph, sources, unavailable, hasProtectedExamples, incompleteSetup: incompleteSetup || setupGraphLimit,
      ...(options.includeScenarios && { scenarios }) };
  } finally {
    signal.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}

export const invalidPlaywrightPath = "Enter a workspace-relative Playwright test folder or glob. Use forward slashes and omit parent paths.";
const defaultSpecGlob = "**/*.{spec,test}.{js,ts,mjs,mts,cjs,cts}";

export const playwrightSourceText = (text: string): string => text.replace(/^\uFEFF/, "");

async function scanPlaywrightPaths(folder: vscode.WorkspaceFolder, selection: string, signal: AbortSignal) {
  if (!validPlaywrightPath(selection)) {throw new Error(invalidPlaywrightPath);}
  signal.throwIfAborted();
  const pattern = selection === "." ? defaultSpecGlob
    : /[*?{}[\]]/.test(selection) || isStepSourceFile(selection) ? selection : `${selection}/${defaultSpecGlob}`;
  const root = folder.uri.fsPath;
  const excluded = excludedDirFragments(folder.uri);
  const { read, sources, unavailable } = scanSources(root, excluded, signal);
  const cancellation = new vscode.CancellationTokenSource();
  const abort = () => cancellation.cancel();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const matches = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), buildExcludeGlob(excluded),
      maxFiles + 1, cancellation.token);
    signal.throwIfAborted();
    if (matches.length > maxFiles) {throw new Error(`${fileLimitExceeded} Choose narrower Playwright test paths.`);}
    const files = new Set<string>();
    for (const uri of matches) {
      if (uri.scheme !== "file" || vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== root
        || !isStepSourceFile(uri.fsPath)) {continue;}
      const file = path.relative(root, uri.fsPath).split(path.sep).join("/");
      if (portablePath(file) && !isUnderExcludedDir(`/${file}`, excluded)) {files.add(file);}
    }
    const graph: LivePlaywrightGraph = { scope: "playwright", nodes: [], edges: [], requestCallers: new Map() };
    const code = frameworkSourceInspector(async file => {
      if (!isStepSourceFile(file)) {return undefined;}
      const text = await read(file);
      return typeof text === "string" ? playwrightSourceText(text) : text;
    });
    const skippedFiles = await code.playwrightTests(graph, [...files].sort(), signal);
    signal.throwIfAborted();
    return { root, graph, sources, unavailable, skippedFiles, hasProtectedExamples: false, incompleteSetup: false, snapshot: undefined };
  } finally {
    signal.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}

export type FrameworkScan = Awaited<ReturnType<typeof scanGraph>>;

export async function scanPanel(folder: vscode.WorkspaceFolder, config: ExtensionConfig, parser: FeatureParser,
  signal: AbortSignal, { paths, ...options }: ScanOptions & { paths?: ScanPaths } = {}) {
  if (paths && "playwright" in paths) {return scanPlaywrightPaths(folder, paths.playwright, signal);}
  const scan = await scanGraph(folder, config, parser, signal, { ...options, ...(paths && { paths }) }, true);
  if (paths) {return { ...scan, snapshot: undefined };}
  try {return { ...scan, snapshot: prepareSnapshot(scan.graph, signal) };}
  catch {
    signal.throwIfAborted();
    return { ...scan, snapshot: undefined };
  }
}

// Impact Analysis retains its strict portable snapshot budget.
export async function scanFramework(folder: vscode.WorkspaceFolder, config: ExtensionConfig, parser: FeatureParser,
  signal: AbortSignal, options: ScanOptions = {}) {
  const scan = await scanGraph(folder, config, parser, signal, options, false);
  return { ...scan, json: serializeGraph(scan.graph) };
}

export function sourceSnippet(text: string, line: number, lineCount: number): string {
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(lineCount) || lineCount < 1) {return "";}
  let start = 0;
  for (let current = 1; current < line; current++) {
    const newline = text.indexOf("\n", start);
    if (newline < 0) {return "";}
    start = newline + 1;
  }
  const lines: string[] = [];
  for (let current = 0; current < Math.min(lineCount, 5); current++) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const contentEnd = text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    lines.push(text.slice(start, Math.min(contentEnd, start + 300)));
    if (newline < 0) {break;}
    start = newline + 1;
  }
  return lines.join("\n");
}
