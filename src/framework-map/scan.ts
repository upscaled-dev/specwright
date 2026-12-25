import * as path from "node:path";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../core/extension-config";
import { captureDefectFile, readDefectFile, type DefectFile } from "../defects/defect-evidence";
import type { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import { dropStructuralCopies, findStepFilesInFolder, isStepSourceFile } from "../providers/step-resolver";
import type { Scenario } from "../types";
import { buildExcludeGlob, excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import { frameworkSourceInspector } from "./calls";
import { portablePath, serializeGraph } from "./storage";
import { graphInWorker } from "./worker-client";

const maxFiles = 3000;
const maxFileBytes = 2 * 1024 * 1024;
const maxTotalBytes = 32 * 1024 * 1024;
const maxFeatureExpansion = 16 * 1024 * 1024;

export async function scanFramework(folder: vscode.WorkspaceFolder, config: ExtensionConfig, parser: FeatureParser, signal: AbortSignal) {
  signal.throwIfAborted();
  const root = folder.uri.fsPath;
  const excluded = excludedDirFragments(folder.uri);
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner", folder.uri);
  const sources = new Map<string, { ref: DefectFile; text: string }>();
  let bytes = 0;
  const read = async (file: string, required = false): Promise<string | undefined> => {
    signal.throwIfAborted();
    const known = sources.get(file);
    if (known) {return known.text;}
    if (!portablePath(file) || isUnderExcludedDir(`/${file}`, excluded)) {return undefined;}
    const absolute = path.join(root, file);
    const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(absolute));
    if (owner?.uri.fsPath !== root) {return undefined;}
    const ref = await captureDefectFile(absolute, root);
    if (!ref) {return undefined;}
    if (sources.size >= maxFiles || bytes + ref.size > maxTotalBytes || ref.size > maxFileBytes) {
      if (required) {throw new Error("Framework Map exceeds the source file or size limit.");}
      return undefined;
    }
    const data = await readDefectFile(ref, maxFileBytes, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (!data) {return undefined;}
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
    if (features.length > maxFiles) {throw new Error("Framework Map exceeds the source file limit.");}
    const own = (file: string) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath === root;
    const files = features.filter((uri) => uri.scheme === "file" && own(uri.fsPath) && uri.fsPath.endsWith(".feature"));
    const steps = await findStepFilesInFolder(folder, config.stepDefinitionPaths, maxFiles, cancellation.token);
    signal.throwIfAborted();
    if (!steps || files.length + steps.length > maxFiles) {throw new Error("Framework Map exceeds the source file or step glob limit.");}
    const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
    const required = async (file: string) => {
      const text = await read(file, true);
      if (text === undefined) {throw new Error("Cannot read a source file safely.");}
      return text;
    };
    const scenarios: Scenario[] = [];
    const expansionBudget = { remaining: maxFeatureExpansion };
    for (const { fsPath } of files) {
      const parsed = parser.parseFeatureContent(await required(relative(fsPath)), {
        captureStepLocations: true, deferExampleSubstitution: true, expansionBudget,
      });
      if (expansionBudget.remaining < 0) {throw new Error("Framework Map exceeds the feature expansion limit.");}
      if (!parsed) {throw new Error("A feature file could not be parsed.");}
      for (const scenario of parsed.scenarios) {
        scenario.filePath = fsPath;
        scenarios.push(scenario);
        if (scenarios.length > 50000) {throw new Error("Framework Map exceeds the scenario limit.");}
      }
    }
    const code = frameworkSourceInspector((file) => (isStepSourceFile(file) ? read(file) : Promise.resolve(undefined)));
    const perFile = [];
    for (const file of steps) {
      const local = relative(file);
      const defs = extractStepDefsFromSource(await required(local));
      perFile.push({ file, defs: await code.registrations(local, defs) });
    }
    const definitions = dropStructuralCopies(perFile).flatMap(({ file, defs }) => defs.map((def) => ({ ...def, filePath: file })));
    const graph = await graphInWorker({ root, scenarios, definitions }, signal);
    await code.addCalls(graph);
    signal.throwIfAborted();
    return { root, graph, sources, json: serializeGraph(graph) };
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
