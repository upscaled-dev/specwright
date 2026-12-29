import * as path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../core/extension-config";
import { captureDefectFile, readDefectFile, type DefectFile } from "../defects/defect-evidence";
import type { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import { dropStructuralCopies, findStepFilesInFolder, isStepSourceFile } from "../providers/step-resolver";
import type { Scenario } from "../types";
import { buildExcludeGlob, DISCOVERY_SCRATCH_DIRS, excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../utils/path-keys";
import { PLAYWRIGHT_CONFIG_NAMES } from "../utils/working-dir";
import { frameworkSourceInspector } from "./calls";
import { pathTags } from "./matching";
import { portablePath, serializeGraph } from "./storage";
import { graphInWorker, matchingDefinitionSize } from "./worker-client";

const maxFiles = 3000;
const maxFileBytes = 2 * 1024 * 1024;
const maxTotalBytes = 32 * 1024 * 1024;
const maxFeatureExpansion = 16 * 1024 * 1024;
const fileLimit = `${maxFiles.toLocaleString("en-US")} source files`;
const fileLimitExceeded = `Framework Map exceeds the limit of ${fileLimit}.`;
const narrowFeatures = "Narrow playwrightBddRunner.testFilePattern in Workspace settings.";
const narrowStepPaths = "Narrow playwrightBddRunner.stepDefinitionPaths for the selected workspace folder.";
const narrowSources = `${narrowFeatures} ${narrowStepPaths}`;
const setupExclude = buildExcludeGlob(["node_modules", ...DISCOVERY_SCRATCH_DIRS]);

async function missingSource(root: string, file: string): Promise<boolean> {
  const parent = path.dirname(file);
  try {
    const resolvedRoot = await realpath(root);
    const resolvedParent = await realpath(parent);
    if (path.relative(path.join(resolvedRoot, path.relative(root, parent)), resolvedParent) !== "") {return false;}
    await lstat(file);
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export async function scanFramework(folder: vscode.WorkspaceFolder, config: ExtensionConfig, parser: FeatureParser, signal: AbortSignal,
  options: { includeScenarios?: boolean; captureUnavailable?: boolean } = {}) {
  signal.throwIfAborted();
  const root = folder.uri.fsPath;
  const excluded = excludedDirFragments(folder.uri);
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner", folder.uri);
  const sources = new Map<string, { ref: DefectFile; text: string }>();
  const unavailable = new Set<string>();
  const unavailableSource = (file: string) => {if (options.captureUnavailable) {unavailable.add(file);}};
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
      const missing = await missingSource(root, absolute);
      signal.throwIfAborted();
      return missing ? undefined : null;
    }
    const tooManyFiles = sources.size >= maxFiles;
    if (required && tooManyFiles) {throw new Error(`${fileLimitExceeded} ${narrowSources}`);}
    if (tooManyFiles || bytes + ref.size > maxTotalBytes || ref.size > maxFileBytes) {
      if (required === "source") {throw new Error("Framework Map exceeds the source file or size limit.");}
      unavailableSource(file);
      return null;
    }
    const data = await readDefectFile(ref, maxFileBytes, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (!data) {unavailableSource(file); return null;}
    bytes += ref.size;
    const text = data.toString("utf8");
    sources.set(file, { ref, text });
    return text;
  };
  const cancellation = new vscode.CancellationTokenSource();
  const abort = () => cancellation.cancel();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const pattern = settings.get<string>("testFilePattern", config.testFilePattern);
    const features = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern),
      buildExcludeGlob(excluded), maxFiles + 1, cancellation.token);
    signal.throwIfAborted();
    if (features.length > maxFiles) {throw new Error(`${fileLimitExceeded} ${narrowFeatures}`);}
    const own = (file: string) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath === root;
    const files = features.filter((uri) => uri.scheme === "file" && own(uri.fsPath) && uri.fsPath.endsWith(".feature"));
    const steps = await findStepFilesInFolder(folder, config.stepDefinitionPaths, maxFiles, cancellation.token);
    signal.throwIfAborted();
    if (!steps) {
      throw new Error(`Framework Map exceeds the source file or step glob limit. The scan allows up to ${fileLimit}. `
        + `${narrowStepPaths} Simplify playwrightBddRunner.stepDefinitionExcludePaths. `
        + `Use up to ${MAX_ONE_SHOT_GLOBS} globs per setting and ${MAX_ONE_SHOT_GLOB_LENGTH.toLocaleString("en-US")} characters per glob.`);
    }
    if (files.length + steps.length > maxFiles) {throw new Error(`${fileLimitExceeded} ${narrowSources}`);}
    const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
    const required = async (file: string) => {
      const text = await read(file, "source");
      if (typeof text !== "string") {throw new Error("Cannot read a source file safely.");}
      return text;
    };
    const scenarios: Scenario[] = [];
    const expansionBudget = { remaining: maxFeatureExpansion };
    for (const { fsPath } of files) {
      const parsed = parser.parseFeatureContent(await required(relative(fsPath)), {
        captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true, expansionBudget,
      });
      if (expansionBudget.remaining < 0) {throw new Error("Framework Map exceeds the feature expansion limit.");}
      if (!parsed) {throw new Error("A feature file could not be parsed.");}
      for (const scenario of parsed.scenarios) {
        scenario.filePath = fsPath;
        scenarios.push(scenario);
        if (scenarios.length > 50000) {throw new Error("Framework Map exceeds the scenario limit.");}
      }
    }
    const code = frameworkSourceInspector(async (file, requiredConfig) =>
      (isStepSourceFile(file) ? read(file, requiredConfig ? "config" : undefined) : undefined));
    const perFile = [];
    for (const file of steps) {
      const local = relative(file);
      const defs = extractStepDefsFromSource(await required(local));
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
    const graph = await graphInWorker({ root, scenarios, definitions, matchKeywords, hooks }, signal);
    await code.addCalls(graph);
    signal.throwIfAborted();
    return { root, graph, sources, unavailable, ...(options.includeScenarios && { scenarios }), json: serializeGraph(graph) };
  } finally {
    signal.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}

export type FrameworkScan = Awaited<ReturnType<typeof scanFramework>>;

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
