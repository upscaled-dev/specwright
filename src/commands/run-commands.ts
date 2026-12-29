import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { discoveryWarning } from "../ui/discovery-warnings";
import type { RunIntent } from "../core/run-contracts";
import type { RunProgressSession } from "../core/run-progress";
import type { RunOutputResult } from "../core/test-executor";
import type {
  CommandArguments,
  ParsedFeature,
  PlaywrightBddExtensionContext,
  SourceSnapshot,
} from "../types";
import { outlineNameForScenario } from "../parsers/feature-parser";
import { fileVersion, sourceTextFingerprint } from "../traceability/file-version";
import {
  promptPaletteTags, resolveContextScenario, resolvePaletteFeature, resolvePaletteScenario,
} from "./palette-target-resolver";
import { logCapturedRunOutput, runGatewayWithProgress } from "./captured-run-progress";
import { pathRunIntent, scenarioRunIntent, suiteRunIntent } from "./run-intent";
import type { ClientRunIntent, RunInitiator } from "../ui/execution-client-context";
import { resolveWorkerCount } from "./prompt-worker-count";
import { requireIdleGateway, withRunUiReservation } from "../ui/run-ui-reservation";

const SCENARIO_CHANGED = "The selected scenario changed. Refresh the editor and run the current scenario again.";

/**
 * Commands wired into editor/explorer context menus are invoked by VS Code with a `vscode.Uri` as the
 * first argument; programmatic/CodeLens callers pass a string path. Normalize both to an fsPath so
 * downstream path operations don't receive a Uri object.
 */
function commandArgFsPath(arg: unknown): string | undefined {
  if (typeof arg === "string") {return arg;}
  const fsPath = (arg as { fsPath?: unknown } | undefined)?.fsPath;
  return typeof fsPath === "string" ? fsPath : undefined;
}

export function singleContextFsPath(arg: unknown, selected: unknown): string | undefined {
  const filePath = commandArgFsPath(arg);
  if (Array.isArray(selected) && selected.some((resource) => !filePath || commandArgFsPath(resource) !== filePath)) {
    throw new Error("Select one file or folder in Explorer and try again.");
  }
  return filePath;
}

function matchesFile(document: vscode.TextDocument | undefined, filePath: string): document is vscode.TextDocument {
  return document?.uri.scheme === "file" && document.uri.fsPath === filePath;
}

function requireSavedScenarioDocument(filePath: string): void {
  const isDirtyFile = (document: vscode.TextDocument | undefined) => matchesFile(document, filePath) && document.isDirty;
  if (isDirtyFile(vscode.window.activeTextEditor?.document) || vscode.workspace.textDocuments.some(isDirtyFile)) {
    throw new Error("Save the feature, refresh the editor, and try again.");
  }
}

interface ParsedFeatureState {
  version: string;
  parsed: ParsedFeature;
  fingerprint: string;
}

interface ExternalRunProvider {
  refreshExternalRunSource: (filePath: string) => Promise<void>;
  applyExternalRunResult: (
    filePath: string,
    result: RunOutputResult,
    target?: { lineNumber?: number }
  ) => void;
  beginExternalRun: (
    filePath: string,
    target?: { lineNumber?: number },
    sourceSnapshots?: readonly SourceSnapshot[]
  ) => RunProgressSession;
}

export class RunCommands {
  private readonly parsedFeatureCache = new Map<string, ParsedFeatureState>();

  public constructor(
    private readonly context: PlaywrightBddExtensionContext,
    private readonly provider: () => ExternalRunProvider | undefined
  ) {}

  public readonly runScenario = this.singleRun((...args) => this.runScenarioCommand("run", args));
  public readonly debugScenario = this.singleRun((...args) => this.runScenarioCommand("debug", args));

  private async runScenarioCommand(mode: RunIntent["mode"], args: CommandArguments): Promise<void> {
    let [filePath, lineNumber, scenarioName] = args as [string | undefined, number | undefined, string | undefined];
    const sourceFingerprint = typeof args[3] === "string" ? args[3] : undefined;
    const initiatedBy: RunInitiator = filePath ? "code-lens" : "palette";
    let outlineName: string | undefined;
    if (!filePath) {
      const target = await resolvePaletteScenario(this.context);
      if (!target) {return;}
      ({ filePath, lineNumber, scenarioName, outlineName } = target);
    }
    if (mode === "debug") {
      this.context.logger.info(`Debugging scenario: ${scenarioName ?? "unnamed"}`, { filePath, lineNumber });
    }
    await this.runCaptured(
      mode === "debug" ? "Debug scenario" : "Scenario",
      filePath,
      lineNumber,
      this.scenarioIntent(filePath, lineNumber, scenarioName, outlineName, mode, initiatedBy, { sourceFingerprint })
    );
  }

  public readonly runFeature = this.singleRun(async (...args) => {
    let [filePath] = args as [string | undefined];
    const initiatedBy: RunInitiator = filePath ? "code-lens" : "palette";
    filePath ??= await resolvePaletteFeature(this.context);
    if (!filePath) {return;}
    await this.runCaptured(
      "Feature",
      filePath,
      undefined,
      pathRunIntent(filePath, "feature", "run", initiatedBy)
    );
  });

  public readonly runAllTests = this.singleRun(() => {
    this.context.logger.info("Running all playwright-bdd tests");
    return this.runSuite("All tests");
  });

  public readonly runFeatureWithTags = this.singleRun(async (...args) => {
    let [filePath, tags] = args as [string | undefined, string | undefined];
    const initiatedBy: RunInitiator = filePath ? "code-lens" : "palette";
    if (!filePath) {
      filePath = await resolvePaletteFeature(this.context);
      if (!filePath) {return;}
    }
    if (tags === undefined) {
      tags = await promptPaletteTags();
      if (tags === undefined) {return;}
    }
    if (!tags) {throw new Error("Tags are required");}
    await this.runCaptured(
      "Feature with tags",
      filePath,
      undefined,
      pathRunIntent(filePath, "feature", "run", initiatedBy, tags)
    );
  });

  public readonly runScenarioWithTags = this.singleRun(async (...args) => {
    let [filePath, lineNumber, scenarioName, tags] = args as [string | undefined, number | undefined, string | undefined, string | undefined];
    const initiatedBy: RunInitiator = filePath ? "code-lens" : "palette";
    let outlineName: string | undefined;
    if (!filePath) {
      const target = await resolvePaletteScenario(this.context);
      if (!target) {return;}
      ({ filePath, lineNumber, scenarioName, outlineName } = target);
      tags = await promptPaletteTags();
      if (tags === undefined) {return;}
    }
    if (!tags) {throw new Error("Tags are required");}
    await this.runCaptured(
      "Scenario with tags",
      filePath,
      lineNumber,
      this.scenarioIntent(filePath, lineNumber, scenarioName, outlineName, "run", initiatedBy, { tagExpression: tags })
    );
  });

  public readonly runAllTestsParallel = this.singleRun(async () => {
    this.context.logger.info("Running all playwright-bdd tests in parallel");
    const discovery = await this.context.executionGateway.discover();
    const warning = discoveryWarning(discovery.diagnostics);
    if (warning) {vscode.window.showWarningMessage(warning);}
    if (discovery.cases.length === 0) {
      if (!warning) {vscode.window.showWarningMessage("No feature files found to run");}
      return;
    }
    await this.runSuite("All tests in parallel", resolveWorkerCount(this.context.config, this.context.logger));
  });

  private async runSuite(label: string, workers?: number): Promise<void> {
    requireIdleGateway(this.context.executionGateway);
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const result = await runGatewayWithProgress(
      `Running ${label.toLowerCase()}`,
      undefined,
      this.context.executionGateway,
      suiteRunIntent("run", "palette", workers),
      this.context.playwrightJsonParser,
      root,
      this.context.logger
    );
    this.finishGatewayRun(label, result);
  }

  public readonly runScenarioWithContext = this.singleRun((...args) => this.runContextScenario("run", args));
  public readonly debugScenarioWithContext = this.singleRun((...args) => this.runContextScenario("debug", args));

  private async runContextScenario(mode: RunIntent["mode"], args: CommandArguments): Promise<void> {
    const [resource, line, name] = args;
    const filePath = singleContextFsPath(resource, line);
    if (!filePath) {throw new Error("File path is required");}
    let lineNumber = typeof line === "number" ? line : undefined;
    let scenarioName = typeof name === "string" ? name : undefined;
    let sourceFingerprint: string | undefined;
    if (lineNumber === undefined) {
      const editor = vscode.window.activeTextEditor;
      const scheme = typeof resource === "string" ? "file" : (resource as Partial<vscode.Uri>)?.scheme;
      if (scheme !== "file" || !editor || !matchesFile(editor.document, filePath)) {
        throw new Error("Open the feature and place the cursor inside a scenario.");
      }
      requireSavedScenarioDocument(filePath);
      const target = resolveContextScenario(editor, this.context.featureParser);
      if (target?.lineNumber === undefined) {
        throw new Error("Place the cursor inside a scenario in the feature.");
      }
      ({ lineNumber, scenarioName, sourceFingerprint } = target);
    }
    await this.runCaptured(
      mode === "debug" ? "Debug scenario" : "Scenario with context",
      filePath,
      lineNumber,
      this.scenarioIntent(filePath, lineNumber, scenarioName, undefined, mode, "editor", { sourceFingerprint })
    );
  }

  public readonly runFeatureWithContext = this.singleRun(async (...args) => {
    const filePath = singleContextFsPath(args[0], args[1]);
    if (!filePath) {throw new Error("File path is required");}
    await this.runCaptured(
      "Feature with context",
      filePath,
      undefined,
      pathRunIntent(filePath, "feature", "run", this.contextInitiator(filePath))
    );
  });

  private singleRun(
    run: (...args: CommandArguments) => Promise<void>
  ): (...args: CommandArguments) => Promise<void> {
    return (...args) => withRunUiReservation(this.context.executionGateway, () => run(...args));
  }

  private async runCaptured(
    label: string,
    filePath: string,
    lineNumber: number | undefined,
    intent: RunIntent
  ): Promise<void> {
    const provider = this.provider();
    if (intent.mode === "run" && intent.sourceSnapshots?.length) {
      await provider?.refreshExternalRunSource(filePath);
    }
    requireIdleGateway(this.context.executionGateway);
    const target = lineNumber === undefined ? undefined : { lineNumber };
    const session = provider?.beginExternalRun(filePath, target, intent.sourceSnapshots);
    const title = `Running ${label.toLowerCase()}: ${path.basename(filePath)}`;
    const result = await runGatewayWithProgress(
      title,
      session,
      this.context.executionGateway,
      intent,
      this.context.playwrightJsonParser,
      vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))?.uri.fsPath ?? path.dirname(filePath),
      this.context.logger
    );
    if (!session && result.error !== "Cancelled") {
      provider?.applyExternalRunResult(filePath, result, lineNumber === undefined ? undefined : { lineNumber });
    }
    this.finishGatewayRun(label, result);
  }

  private finishGatewayRun(label: string, result: RunOutputResult): void {
    this.logResult(label, result);
    if (!result.success && result.error !== "Cancelled") {
      throw new Error(`Test failed: ${result.error ?? "Unknown error"}`);
    }
  }

  private logResult(label: string, result: RunOutputResult): void {
    if (result.error === "Cancelled") {
      this.context.logger.info(`${label} cancelled`, { duration: result.duration });
      logCapturedRunOutput(this.context.logger, label, result.output);
      return;
    }
    if (result.success) {
      this.context.logger.info(`${label} completed`, { duration: result.duration, outputLength: result.output.length });
    } else {
      this.context.logger.error(`${label} failed`, { error: result.error, duration: result.duration });
    }
    logCapturedRunOutput(this.context.logger, label, result.output, result.error);
  }

  private contextInitiator(filePath: string): RunInitiator {
    return matchesFile(vscode.window.activeTextEditor?.document, filePath) ? "editor" : "explorer";
  }

  // One parse per invocation feeds both the outline lookup and the scenario ref the intent carries.
  private scenarioIntent(
    filePath: string,
    lineNumber: number | undefined,
    scenarioName: string | undefined,
    outlineName: string | undefined,
    mode: RunIntent["mode"],
    initiatedBy: RunInitiator,
    { tagExpression, sourceFingerprint }: { tagExpression?: string; sourceFingerprint?: string | undefined } = {},
  ): ClientRunIntent {
    if (lineNumber === undefined && outlineName === undefined) {
      return pathRunIntent(filePath, "feature", mode, initiatedBy, tagExpression);
    }
    const parsedState = this.parsedFeature(filePath);
    const parsed = parsedState?.parsed;
    const sourceSnapshots = parsedState === undefined
      ? undefined
      : [{ filePath, version: parsedState.version }];
    const fromEditor = initiatedBy === "editor" || initiatedBy === "code-lens";
    if (fromEditor) {
      this.requireCurrentEditorScenario(filePath, lineNumber, scenarioName, outlineName, parsed);
      if (parsedState === undefined) {
        throw new Error("Could not read the saved feature. Save it, refresh the editor, and run the scenario again.");
      }
      if (sourceFingerprint !== undefined && sourceFingerprint !== parsedState.fingerprint) {
        throw new Error(SCENARIO_CHANGED);
      }
    }
    return scenarioRunIntent(
      parsed,
      filePath,
      lineNumber,
      scenarioName,
      outlineName ?? outlineNameForScenario(parsed, lineNumber, scenarioName),
      mode,
      initiatedBy,
      tagExpression,
      fromEditor && mode === "run" ? sourceSnapshots : undefined
    );
  }

  private parsedFeature(filePath: string): ParsedFeatureState | undefined {
    let before: fs.BigIntStats;
    try {
      before = fs.statSync(filePath, { bigint: true });
    } catch {
      return undefined;
    }
    if (!before.isFile()) {return undefined;}
    const version = fileVersion(before);
    const cached = this.parsedFeatureCache.get(filePath);
    if (cached?.version === version) {return cached;}
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const parsed = this.context.featureParser.parseFeatureContent(content);
      if (!parsed) {return undefined;}
      const after = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (!after?.isFile() || fileVersion(after) !== version) {return undefined;}
      const state = { version, parsed, fingerprint: sourceTextFingerprint(content) };
      this.parsedFeatureCache.set(filePath, state);
      return state;
    } catch {
      return undefined;
    }
  }

  private requireCurrentEditorScenario(
    filePath: string,
    lineNumber: number | undefined,
    scenarioName: string | undefined,
    outlineName: string | undefined,
    parsed: ParsedFeature | undefined
  ): void {
    requireSavedScenarioDocument(filePath);
    if (lineNumber === undefined) {return;}
    const onLine = parsed?.scenarios.find((scenario) => scenario.lineNumber === lineNumber);
    const expected = outlineName ?? scenarioName;
    const matchesLine = onLine !== undefined &&
      (expected === undefined || onLine.name === expected ||
        (onLine.isScenarioOutline && onLine.outlineName === expected));
    const matchingOutline = parsed?.scenarios.find((scenario) => scenario.isScenarioOutline &&
      scenario.outlineLineNumber === lineNumber &&
      (expected === undefined || scenario.outlineName === expected));
    if (!matchesLine && !matchingOutline) {
      throw new Error(SCENARIO_CHANGED);
    }
  }
}
