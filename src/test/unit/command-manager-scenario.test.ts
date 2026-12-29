import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as vscode from "vscode";
import { CommandManager } from "../../commands/command-manager";
import { FeatureParser } from "../../parsers/feature-parser";
import type {
  ExecutionGateway,
  ExecutionOptions,
  RunCompletion,
  RunIntent,
} from "../../core/run-contracts";
import type { ClientRunIntent } from "../../ui/execution-client-context";
import { Logger } from "../../utils/logger";
import { TestExecutor } from "../../core/test-executor";
import { ExtensionConfig } from "../../core/extension-config";
import {
  ArtifactCaptureTarget,
  RunArtifactStore,
  scopeArtifactDetails,
} from "../../traceability/run-artifact-store";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import { captureHandlers, fakeDoc, fakeTestProvider, makeCommandManager, makeContext, memento, writeTempFeature } from "./helpers/command-manager-harness";
import {
  ExecutionFailure,
  LegacyDirectExecutionGateway,
} from "../../core/execution-gateway";
import { runOutputFromCompletion } from "../../ui/execution-adapter";
import { ExecutionAdmission } from "../../core/execution-admission";
import { ProviderRegistry } from "../../core/provider-registry";

const EXECUTION_IDENTITY = { engine: "legacy-direct", schemaProfile: "legacy.v1" } as const;

function testGateway(
  execute: (intent: RunIntent, options?: ExecutionOptions) => Promise<RunCompletion>
): ExecutionGateway {
  return {
    running: false,
    diagnose: vi.fn(() => Promise.resolve([])),
    discover: vi.fn(() => Promise.resolve({ cases: [], diagnostics: [] })),
    prepare: vi.fn(async (intent) => ({
      operationId: "command-manager-test",
      identity: EXECUTION_IDENTITY,
      intent,
    })),
    run: vi.fn((prepared, options) => execute(prepared.intent, options)),
    debug: vi.fn((prepared, options) => execute(prepared.intent, options)),
    cancel: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(),
  };
}








describe("CommandManager scenario intents: one parse per invocation", () => {
  let tmpFiles: string[] = [];

  const OUTLINE = [
    "Feature: F",
    "",
    "  Scenario Outline: Adding",
    "    Given <x>",
    "",
    "    Examples:",
    "      | x |",
    "      | 1 |",
  ].join("\n");

  interface IntentSeam {
    runCommands: {
      scenarioIntent: (
        filePath: string,
        lineNumber: number | undefined,
        scenarioName: string | undefined,
        outlineName: string | undefined,
        mode: "run" | "debug",
        initiatedBy: string
      ) => ClientRunIntent;
    };
  }

  function seam(parser: FeatureParser): IntentSeam["runCommands"] {
    const mgr = makeCommandManager(makeContext({ featureParser: parser }));
    return (mgr as unknown as IntentSeam).runCommands;
  }

  beforeEach(() => {
    tmpFiles = [];
  });

  afterEach(() => {
    for (const f of tmpFiles) {
      try { fs.rmSync(path.dirname(f), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it("parses the file once for two runs of the same unchanged file", () => {
    const filePath = writeTempFeature(OUTLINE);
    tmpFiles.push(filePath);
    const parser = FeatureParser.create(Logger.create());
    const parseSpy = vi.spyOn(parser, "parseFeatureContent");
    const runCommands = seam(parser);

    const first = runCommands.scenarioIntent(filePath, 8, "1: Adding - x: 1", undefined, "run", "palette");
    const second = runCommands.scenarioIntent(filePath, 8, "1: Adding - x: 1", undefined, "run", "palette");

    expect(first.selection).toEqual(second.selection);
    expect(first.selection).toMatchObject({
      kind: "scenario",
      scenario: { kind: "outline", outlineName: "Adding" },
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("re-parses when the file's mtimeMs changes", () => {
    const filePath = writeTempFeature(OUTLINE);
    tmpFiles.push(filePath);
    const parser = FeatureParser.create(Logger.create());
    const parseSpy = vi.spyOn(parser, "parseFeatureContent");
    const runCommands = seam(parser);

    runCommands.scenarioIntent(filePath, 8, "1: Adding - x: 1", undefined, "run", "palette");
    const futureMs = Date.now() + 5000;
    fs.utimesSync(filePath, new Date(futureMs), new Date(futureMs));
    runCommands.scenarioIntent(filePath, 8, "1: Adding - x: 1", undefined, "run", "palette");

    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps row and declaration lines distinct from a title-only outline", () => {
    const filePath = writeTempFeature(OUTLINE);
    tmpFiles.push(filePath);
    const runCommands = seam(FeatureParser.create(Logger.create()));
    const outline = { filePath, name: "Adding", kind: "outline" as const, outlineName: "Adding" };

    const row = runCommands.scenarioIntent(filePath, 8, "1: Adding - x: 1", undefined, "run", "palette");
    const header = runCommands.scenarioIntent(filePath, undefined, "Adding", "Adding", "run", "palette");
    const declaration = runCommands.scenarioIntent(filePath, 3, "Adding", undefined, "run", "code-lens");

    expect(row.targets).toEqual([{ kind: "scenario", scenario: { ...outline, line: 8 } }]);
    expect(header.targets).toEqual([{ kind: "scenario", scenario: { ...outline, line: 0 } }]);
    expect(declaration.targets).toEqual([{ kind: "scenario", scenario: { ...outline, line: 3 } }]);
  });

  it("checks a saved editor outline and its row against the same source version", () => {
    const filePath = writeTempFeature(OUTLINE);
    tmpFiles.push(filePath);
    const commands = seam(FeatureParser.create(Logger.create()));
    const header = commands.scenarioIntent(filePath, undefined, "Adding", "Adding", "run", "editor");
    const row = commands.scenarioIntent(filePath, 8, undefined, "Adding", "run", "editor");
    expect(header.sourceSnapshots).toEqual([{ filePath, version: expect.any(String) }]);
    expect(row.sourceSnapshots).toEqual(header.sourceSnapshots);
    expect(row.targets).toMatchObject([{ scenario: { line: 8, outlineName: "Adding" } }]);
    expect(() => commands.scenarioIntent(filePath, 8, undefined, "Removed", "run", "editor"))
      .toThrow("selected scenario changed");
  });

  it("refuses an editor outline whose saved path is now a directory", () => {
    const filePath = writeTempFeature(OUTLINE);
    tmpFiles.push(filePath);
    const commands = seam(FeatureParser.create(Logger.create()));
    expect(() => commands.scenarioIntent(path.dirname(filePath), undefined, "Adding", "Adding", "run", "editor"))
      .toThrow("Could not read the saved feature");
  });

  it("discards a parse interrupted by a save and re-reads the new declaration", () => {
    const filePath = writeTempFeature(OUTLINE);
    tmpFiles.push(filePath);
    const parser = FeatureParser.create(Logger.create());
    const parse = parser.parseFeatureContent.bind(parser);
    vi.spyOn(parser, "parseFeatureContent").mockImplementationOnce((content) => {
      fs.writeFileSync(filePath, OUTLINE.replace("Adding", "Subtracting"));
      return parse(content);
    });
    const commands = seam(parser);
    expect(() => commands.scenarioIntent(filePath, 3, "Adding", undefined, "run", "code-lens"))
      .toThrow("selected scenario changed");
    const fresh = commands.scenarioIntent(filePath, 3, "Subtracting", undefined, "run", "code-lens");
    expect(fresh.targets).toMatchObject([{ scenario: { line: 3, outlineName: "Subtracting" } }]);
  });

  it("drops an unverified line when the file no longer parses but the name is known", () => {
    const runCommands = seam(FeatureParser.create(Logger.create()));

    const intent = runCommands.scenarioIntent(
      "/ws/gone.feature", 42, "Vanished", undefined, "run", "palette"
    );

    // Line 42 cannot be confirmed, and capture scoped to it would discard the run's own results.
    expect(intent.targets).toEqual([{
      kind: "scenario",
      scenario: { filePath: "/ws/gone.feature", line: 0, name: "Vanished", kind: "scenario" },
    }]);
  });

  it("refuses a nameless target the file does not contain instead of grepping the suite", () => {
    const filePath = writeTempFeature("Feature: F\n  Scenario: x\n");
    tmpFiles.push(filePath);
    const runCommands = seam(FeatureParser.create(Logger.create()));

    expect(() => runCommands.scenarioIntent(filePath, 99, undefined, undefined, "run", "palette"))
      .toThrow(`No scenario was found at ${filePath}:99`);
  });
});

describe("CommandManager run commands: single execution (no double-run)", () => {
  function makeExecutorSpy() {
    return {
      runScenario: vi.fn().mockResolvedValue(undefined),
      runScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      runFeatureFile: vi.fn().mockResolvedValue(undefined),
      runFeatureFileWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      runPathFilterWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
    };
  }

  type Handlers = {
    runScenario: (...a: unknown[]) => Promise<void>;
    runFeature: (...a: unknown[]) => Promise<void>;
    runScenarioWithContext: (...a: unknown[]) => Promise<void>;
    runFeatureWithContext: (...a: unknown[]) => Promise<void>;
  };

  const handlers = (manager: CommandManager): Handlers =>
    (manager as unknown as { runCommands: Handlers }).runCommands;

  it("runScenario executes only the captured (WithOutput) path once, never the terminal path", async () => {
    const exec = makeExecutorSpy();
    const mgr = makeCommandManager(makeContext({ testExecutor: exec as unknown as TestExecutor }));
    const filePath = writeTempFeature("Feature: F\n\nScenario: S");
    try {
      await handlers(mgr).runScenario(filePath, 3, "S");
      expect(exec.runScenarioWithOutput).toHaveBeenCalledTimes(1);
      expect(exec.runScenario).not.toHaveBeenCalled();
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it("runFeature executes only the captured (WithOutput) path once, never the terminal path", async () => {
    const exec = makeExecutorSpy();
    const mgr = makeCommandManager(makeContext({ testExecutor: exec as unknown as TestExecutor }));
    await handlers(mgr).runFeature("/abs/x.feature");
    expect(exec.runPathFilterWithOutput).toHaveBeenCalledTimes(1);
    expect(exec.runFeatureFile).not.toHaveBeenCalled();
  });

  it("routes Run All output through the shared Specwright output log", async () => {
    const logger = Logger.create();
    const info = vi.spyOn(logger, "info");
    const showOutput = vi.spyOn(logger, "showOutput");
    const exec = {
      ...makeExecutorSpy(),
      runSuiteWithOutput: vi.fn().mockResolvedValue({
        success: true,
        output: "runner output\n",
        duration: 1,
        scenarioDetails: [],
      }),
    };
    const registered = captureHandlers(makeContext({
      logger,
      testExecutor: exec as unknown as TestExecutor,
    }));

    await registered.get("playwrightBddRunner.runAllTests")!();

    expect(info).toHaveBeenCalledWith(expect.stringContaining("All tests output:\nrunner output"));
    expect(showOutput).toHaveBeenCalledOnce();
  });

  it("projects a partial gateway completion before reporting one command failure", async () => {
    const logger = Logger.create();
    const info = vi.spyOn(logger, "info");
    const showOutput = vi.spyOn(logger, "showOutput");
    const completion = {
      identity: EXECUTION_IDENTITY,
      state: "partial" as const,
      results: [{
        scenario: { filePath: "/abs/x.feature", line: 3, name: "S", kind: "scenario" as const },
        outcome: "passed" as const,
        durationMs: 7,
        attempts: 1,
        flaky: false,
      }],
      output: "completed before worker teardown\n",
      passed: 1,
      failed: 0,
      durationMs: 9,
      failure: "worker teardown failed",
    };
    const executionGateway = testGateway(
      vi.fn(() => Promise.reject(new ExecutionFailure(completion)))
    );
    const context = makeContext({ logger, executionGateway });
    const complete = vi.fn();
    const end = vi.fn();
    const manager = makeCommandManager(context, {
      testProvider: fakeTestProvider({ beginExternalRun: () => ({ progress: {}, complete, end }) }),
    });

    await expect(handlers(manager).runFeature("/abs/x.feature"))
      .rejects.toThrow("Test failed: worker teardown failed");

    const explorerProjection = runOutputFromCompletion(
      completion,
      context.playwrightJsonParser,
      "/abs"
    );
    expect(complete).toHaveBeenCalledWith(explorerProjection);
    expect(end).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.stringContaining(
      "Feature output:\ncompleted before worker teardown"
    ));
    expect(showOutput).toHaveBeenCalledOnce();
  });

  it("logs the retained output of a cancelled run so post-abort teardown text survives", async () => {
    const logger = Logger.create();
    const info = vi.spyOn(logger, "info");
    const showOutput = vi.spyOn(logger, "showOutput");
    const executionGateway = testGateway(vi.fn(() => Promise.resolve({
        identity: EXECUTION_IDENTITY,
        state: "cancelled" as const,
        results: [],
        output: "teardown after stop\n",
        passed: 0,
        failed: 0,
        durationMs: 4,
      })));
    const registered = captureHandlers(makeContext({ logger, executionGateway }));

    await registered.get("playwrightBddRunner.runAllTests")!();

    expect(info).toHaveBeenCalledWith("All tests cancelled", { duration: 4 });
    expect(info).toHaveBeenCalledWith(expect.stringContaining(
      "All tests output:\nteardown after stop"
    ));
    expect(showOutput).toHaveBeenCalledOnce();
  });

  it("captures every populated outline row from its declaration CodeLens", async () => {
    const content = [
      "Feature: Calculator",
      "",
      "Scenario Outline: Divide",
      "  Given <n>",
      "",
      "  Examples:",
      "    | n |",
      "    | 1 |",
      "    | 2 |",
    ].join("\n");
    const filePath = writeTempFeature(content);
    const parser = FeatureParser.create();
    const store = new RunArtifactStore(memento(), Logger.create());
    const details = [8, 9].map((lineNumber, index) => ({
      featurePath: filePath,
      lineNumber,
      scenarioName: `Example #${index + 1}`,
      outlineName: "Divide",
      status: "passed" as const,
    }));
    const runScenarioWithOutput = vi.fn((options: { artifactBatch?: number }, target: ArtifactCaptureTarget) => {
      store.contributeShard(options.artifactBatch!, {
        workingDir: path.dirname(filePath),
        command: "npx playwright test --grep Divide",
        success: true,
        exitCode: 0,
        details: scopeArtifactDetails(details, target, path.dirname(filePath)),
        workspaceRoot: path.dirname(filePath),
        invocation: target.scenario,
      });
      return Promise.resolve({ success: true, output: "", duration: 1, scenarioDetails: details });
    });
    const registerArtifactSink = vi.fn(() => ({ dispose: () => undefined }));
    const manager = makeCommandManager(makeContext({
      featureParser: parser,
      runArtifactStore: store,
      testExecutor: { runScenarioWithOutput, registerArtifactSink } as unknown as TestExecutor,
    }));
    const lens = parser.provideScenarioCodeLenses(content, filePath)
      .find((candidate) => candidate.command?.command === "playwrightBddRunner.runScenario" &&
        candidate.command.arguments?.[1] === 3)!;

    try {
      await handlers(manager).runScenario(...lens.command!.arguments!);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }

    // A declaration line expands its parsed rows into exact targets rather than title-grepping.
    expect(runScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ sourceLineTargets: [8, 9] }),
      expect.objectContaining({
        scenario: expect.objectContaining({ kind: "outline", name: "Divide", line: 3 }),
        resultLines: [8, 9],
      })
    );
    expect(store.latest()?.selection).toEqual({
      kind: "scenario",
      scenario: {
        filePath,
        line: 3,
        name: "Divide",
        kind: "outline",
        outlineName: "Divide",
      },
    });
    expect(store.latest()?.results[0]?.iterations).toEqual([
      { name: "Example #1", sourceLine: 8, outcome: "passed", durationMs: 0, attempts: 1 },
      { name: "Example #2", sourceLine: 9, outcome: "passed", durationMs: 0, attempts: 1 },
    ]);
  });

  it("keeps an ordinary CodeLens outline run out of a separately mapped Examples block", async () => {
    const content = [
      "Feature: Calculator",
      "",
      "Scenario Outline: Divide",
      "  Given <n>",
      "",
      "  Examples: common",
      "    | n |",
      "    | 1 |",
      "",
      "  Examples: edge",
      "    | n |",
      "    | 0 |",
    ].join("\n");
    const filePath = writeTempFeature(content);
    const parser = FeatureParser.create();
    const store = new RunArtifactStore(memento(), Logger.create());
    const mappedBlock: ScenarioRef = {
      filePath,
      line: 10,
      name: "Divide · edge",
      kind: "examplesBlock",
      outlineName: "Divide",
      examplesBlockName: "edge",
    };
    const details = [8, 12].map((lineNumber) => ({
      featurePath: filePath,
      lineNumber,
      scenarioName: `Example #${lineNumber}`,
      outlineName: "Divide",
      status: "passed" as const,
    }));
    const runScenarioWithOutput = vi.fn((options: { artifactBatch?: number }, target: ArtifactCaptureTarget) => {
      store.contributeShard(options.artifactBatch!, {
        workingDir: path.dirname(filePath),
        command: "npx playwright test --grep Divide",
        success: true,
        exitCode: 0,
        details: scopeArtifactDetails(details, target, path.dirname(filePath)),
        workspaceRoot: path.dirname(filePath),
        invocation: target.scenario,
      });
      return Promise.resolve({ success: true, output: "", duration: 1, scenarioDetails: details });
    });
    const manager = makeCommandManager(makeContext({
      featureParser: parser,
      runArtifactStore: store,
      mappedScenarios: [mappedBlock],
      testExecutor: {
        runScenarioWithOutput,
        registerArtifactSink: vi.fn(() => ({ dispose: () => undefined })),
      } as unknown as TestExecutor,
    }));
    const lens = parser.provideScenarioCodeLenses(content, filePath)
      .find((candidate) => candidate.command?.command === "playwrightBddRunner.runScenario" &&
        candidate.command.arguments?.[1] === 3)!;

    try {
      await handlers(manager).runScenario(...lens.command!.arguments!);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }

    expect(runScenarioWithOutput).toHaveBeenCalledOnce();
    expect(runScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ outlineName: "Divide" }),
      expect.objectContaining({ resultLines: [8] })
    );
    expect(store.latest()?.results[0]?.iterations).toEqual([
      { name: "Example #8", sourceLine: 8, outcome: "passed", durationMs: 0, attempts: 1 },
    ]);
  });

  it("context-menu run commands execute only once each", async () => {
    const exec = makeExecutorSpy();
    const mgr = makeCommandManager(makeContext({ testExecutor: exec as unknown as TestExecutor }));
    const filePath = writeTempFeature("Feature: F\n\nScenario: S");
    try {
      await handlers(mgr).runScenarioWithContext(filePath, 3, "S");
      await handlers(mgr).runFeatureWithContext(filePath);
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
    expect(exec.runScenarioWithOutput).toHaveBeenCalledTimes(1);
    expect(exec.runPathFilterWithOutput).toHaveBeenCalledTimes(1);
    expect(exec.runScenario).not.toHaveBeenCalled();
    expect(exec.runFeatureFile).not.toHaveBeenCalled();
  });

  it("context-menu commands accept a vscode.Uri arg and pass its fsPath, not the Uri object", async () => {
    const exec = makeExecutorSpy();
    const mgr = makeCommandManager(makeContext({ testExecutor: exec as unknown as TestExecutor }));
    // VS Code invokes resource context-menu commands with a Uri (has .fsPath), not a string.
    const uri = { fsPath: "/abs/login.feature", scheme: "file" };
    await handlers(mgr).runFeatureWithContext(uri);
    expect(exec.runPathFilterWithOutput).toHaveBeenCalledWith(
      "/abs/login.feature",
      expect.any(AbortSignal),
      undefined,
      expect.anything(),
      undefined,
      undefined
    );
  });

  it("wires editor-run cancellation through the executor and its open TestRun session", async () => {
    const cancelled = { success: false, output: "", error: "Cancelled", duration: 1 };
    const runPathFilterWithOutput = vi.fn(async (_target: string, signal?: AbortSignal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return cancelled;
    });
    const exec = {
      ...makeExecutorSpy(),
      runPathFilterWithOutput,
    };
    const complete = vi.fn();
    const end = vi.fn();
    const beginExternalRun = vi.fn(() => ({ progress: {}, complete, end }));
    const registered = captureHandlers(
      makeContext({ testExecutor: exec as unknown as TestExecutor }),
      { testProvider: fakeTestProvider({ beginExternalRun }) }
    );
    const progressSpy = vi.spyOn(vscode.window, "withProgress").mockImplementation((
      _options,
      task
    ) => Promise.resolve(task(
      { report: () => undefined },
      {
        isCancellationRequested: false,
        onCancellationRequested: (listener) => {
          queueMicrotask(() => listener(undefined));
          return { dispose: () => undefined };
        },
      } as vscode.CancellationToken
    )));

    try {
      await registered.get("playwrightBddRunner.runFeatureFile")!("/abs/x.feature");
    } finally {
      progressSpy.mockRestore();
    }

    expect(beginExternalRun).toHaveBeenCalledWith("/abs/x.feature", undefined, undefined);
    expect(runPathFilterWithOutput).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      ...cancelled, duration: expect.any(Number),
    }));
    expect(end).not.toHaveBeenCalled();

    runPathFilterWithOutput.mockResolvedValueOnce({ success: true, output: "ok", error: "", duration: 1 });
    await registered.get("playwrightBddRunner.runFeatureFile")!("/abs/x.feature");
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ success: true }));
  });
});

describe("CommandManager palette run commands", () => {
  const window = vscode.window as unknown as { activeTextEditor: unknown };

  afterEach(() => {
    window.activeTextEditor = undefined;
    vi.restoreAllMocks();
  });

  it("resolves the active feature and cursor for zero-argument run and debug commands", async () => {
    const exec = {
      runScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      runPathFilterWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      debugScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
    };
    // A real file on disk: the intent parses it to resolve the exact scenario the cursor is in.
    const content = "Feature: Palette\n\nScenario: chosen\n  Given a step\n";
    const filePath = writeTempFeature(content);
    window.activeTextEditor = {
      document: fakeDoc(content, filePath),
      selection: { active: { line: 3 } },
    };
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("@smoke");
    const handlers = captureHandlers(makeContext({ testExecutor: exec as unknown as TestExecutor }));

    await handlers.get("playwrightBddRunner.runScenario")!();
    await handlers.get("playwrightBddRunner.debugScenario")!();
    await handlers.get("playwrightBddRunner.runFeatureFile")!();
    await handlers.get("playwrightBddRunner.runScenarioWithTags")!();
    await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!();

    expect(exec.runScenarioWithOutput).toHaveBeenCalledTimes(2);
    expect(exec.runScenarioWithOutput.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ filePath, lineNumber: 3, scenarioName: "chosen" }),
      expect.objectContaining({ filePath, lineNumber: 3, scenarioName: "chosen", tags: "@smoke" }),
    ]);
    expect(exec.debugScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ filePath, lineNumber: 3, scenarioName: "chosen" }),
      expect.anything()
    );
    expect(exec.runPathFilterWithOutput.mock.calls.map(([target, _signal, _batch, _progress, tags]) => ({ target, tags }))).toEqual([
      { target: filePath, tags: undefined },
      { target: filePath, tags: "@smoke" },
    ]);
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  });

  it.each([
    ["debugScenario", "debug", undefined, "Payment"],
    ["runScenarioWithTags", "run", "@smoke", "Payment"],
    ["debugScenarioWithContext", "debug", undefined, "Payment"],
    ["debugScenario", "debug", undefined, undefined],
  ] as const)("runs explicit scenario arguments through %s in %s mode", async (command, mode, tags, name) => {
    const filePath = writeTempFeature("Feature: Checkout\nScenario: Payment\n  Given a basket\n");
    const exec = {
      runScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      debugScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
    };
    const prompt = vi.spyOn(vscode.window, "showInputBox");
    const handlers = captureHandlers(makeContext({ testExecutor: exec as unknown as TestExecutor }));
    try {
      await handlers.get(`playwrightBddRunner.${command}`)!(filePath, 2, name, tags);
      const run = mode === "debug" ? exec.debugScenarioWithOutput : exec.runScenarioWithOutput;
      expect(run).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ filePath, lineNumber: 2, scenarioName: "Payment", ...(tags ? { tags } : {}) }), expect.anything());
      expect(prompt).not.toHaveBeenCalled();
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it("rejects an explicitly tagged scenario command whose tag expression is missing", async () => {
    const execute = vi.fn();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));
    await handlers.get("playwrightBddRunner.runScenarioWithTags")!("/ws/checkout.feature", 2, "Payment", "");
    expect(execute).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Tags are required"));
  });

  it("keeps tagged scenario and feature runs intersected when routing through the gateway", async () => {
    const execute = vi.fn().mockResolvedValue({
      identity: EXECUTION_IDENTITY,
      state: "complete",
      results: [],
      passed: 0,
      failed: 0,
      durationMs: 1,
    });
    const exec = {
      runScenarioWithOutput: vi.fn(),
      runFeatureFileWithOutput: vi.fn(),
    };
    window.activeTextEditor = {
      document: fakeDoc("Feature: Palette\n\nScenario: chosen\n  Given a step\n"),
      selection: { active: { line: 3 } },
    };
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("@smoke and not @wip");
    const handlers = captureHandlers(makeContext({
      testExecutor: exec as unknown as TestExecutor,
      executionGateway: testGateway(execute),
    }));

    await handlers.get("playwrightBddRunner.runScenarioWithTags")!();
    await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!();

    expect(execute.mock.calls.map(([intent]) => intent)).toEqual([
      expect.objectContaining({
        selection: expect.objectContaining({
          kind: "scenario",
          tagExpression: "@smoke and not @wip",
        }),
        targets: [expect.objectContaining({
          kind: "scenario",
          tagExpression: "@smoke and not @wip",
        })],
      }),
      expect.objectContaining({
        selection: {
          kind: "feature",
          filePath: "/ws/a.feature",
          tagExpression: "@smoke and not @wip",
        },
        targets: [{
          kind: "path",
          path: "/ws/a.feature",
          tagExpression: "@smoke and not @wip",
        }],
      }),
    ]);
    expect(execute.mock.calls.flatMap(([intent]) => intent.targets))
      .not.toContainEqual(expect.objectContaining({ kind: "tag-expression" }));
    expect(exec.runScenarioWithOutput).not.toHaveBeenCalled();
    expect(exec.runFeatureFileWithOutput).not.toHaveBeenCalled();
  });

  it("prompts for a tag expression when a CodeLens supplies only the feature path", async () => {
    const execute = vi.fn().mockResolvedValue({
      identity: EXECUTION_IDENTITY,
      state: "complete",
      results: [],
      passed: 0,
      failed: 0,
      durationMs: 1,
    });
    const input = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("@smoke");
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));

    await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!("/ws/a.feature");

    expect(input).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[0]).toEqual({
      mode: "run",
      targets: [{ kind: "path", path: "/ws/a.feature", tagExpression: "@smoke" }],
    });

    input.mockClear();
    execute.mockClear();
    await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!(
      "/ws/a.feature",
      "@critical"
    );
    expect(input).not.toHaveBeenCalled();
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      targets: [{ kind: "path", path: "/ws/a.feature", tagExpression: "@critical" }],
    });
  });

  it("preserves admission recovery through a registered run command", async () => {
    const admission = new ExecutionAdmission(undefined, {
      processTable: () => Promise.resolve([{ pid: 4242, parentPid: 1, creationDate: 1_000 }]),
    });
    await admission.block({
      kind: "windows-tree",
      survivors: [{ pid: 4242, creationDate: 1_000 }],
      failure: "the previous process tree did not terminate",
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const context = makeContext();
    const execute = vi.spyOn(context.testExecutor, "runSuiteWithOutput");
    context.executionGateway = new LegacyDirectExecutionGateway(
      context.testExecutor,
      context.featureParser,
      context.workspaceTrust,
      admission
    );
    const handlers = captureHandlers(context);

    await handlers.get("playwrightBddRunner.runAllTests")!();

    expect(execute).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    const message = String(error.mock.calls[0]?.[0]);
    expect(message).toContain("the previous process tree did not terminate");
    expect(message).toContain("End the leftover processes in Task Manager");
    expect(message).not.toContain("Failed to execute Run All Tests");
  });

  it("picks a discovered feature and scenario when no feature editor is active", async () => {
    const filePath = writeTempFeature("Feature: Palette\n\nScenario: picked\n  Given a step\n");
    const exec = {
      runScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
    };
    const discoveryManager = { discoverTestFiles: vi.fn().mockResolvedValue([filePath]) };
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((items) =>
      Promise.resolve((items as Array<unknown>)[0] as never)
    );
    const handlers = captureHandlers(makeContext({
      discoveryManager: discoveryManager as never,
      testExecutor: exec as unknown as TestExecutor,
    }));

    try {
      await handlers.get("playwrightBddRunner.runScenario")!();
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }

    expect(discoveryManager.discoverTestFiles).toHaveBeenCalledOnce();
    expect(exec.runScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ filePath, lineNumber: 3, scenarioName: "picked" }),
      expect.anything()
    );
  });

  it("treats target and tag prompt cancellation as a quiet no-op", async () => {
    const filePath = writeTempFeature("Feature: Palette\n\nScenario: picked\n  Given a step\n");
    const exec = {
      runScenarioWithOutput: vi.fn(),
      runFeatureFileWithOutput: vi.fn(),
    };
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    const handlers = captureHandlers(makeContext({
      discoveryManager: { discoverTestFiles: vi.fn().mockResolvedValue([filePath]) } as never,
      testExecutor: exec as unknown as TestExecutor,
    }));

    try {
      await handlers.get("playwrightBddRunner.runScenario")!();

      window.activeTextEditor = {
        document: fakeDoc("Feature: Palette\n\nScenario: chosen\n  Given a step\n"),
        selection: { active: { line: 3 } },
      };
      vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined);
      await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!();
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }

    expect(exec.runScenarioWithOutput).not.toHaveBeenCalled();
    expect(exec.runFeatureFileWithOutput).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("does not run when palette feature or scenario selection is dismissed", async () => {
    const filePath = writeTempFeature("Feature: Login\nScenario: accepted\n  Given credentials\n");
    const execute = vi.fn();
    const quickPick = vi.spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined);
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const gateway = testGateway(execute);
    gateway.discover = vi.fn().mockResolvedValue({
      cases: [{ id: `${filePath}:2`, name: "accepted", source: { path: filePath, line: 2 }, suites: [], tags: [] }],
      diagnostics: [],
    });
    const handlers = captureHandlers(makeContext({
      executionGateway: gateway,
    }));

    try {
      await handlers.get("playwrightBddRunner.runFeatureFile")!();
      await handlers.get("playwrightBddRunner.debugScenario")!();
      await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!();
      await handlers.get("playwrightBddRunner.runScenarioWithTags")!();
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }

    expect(quickPick).toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("does not run a tagged scenario when its tag prompt is dismissed", async () => {
    const execute = vi.fn();
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    const input = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined);
    window.activeTextEditor = {
      document: fakeDoc("Feature: Login\nScenario: accepted\n  Given credentials\n"),
      selection: { active: { line: 1 } },
    };
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));

    await handlers.get("playwrightBddRunner.runScenarioWithTags")!();

    expect(input).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("passes a palette outline target through to execution", async () => {
    const exec = {
      runScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      debugScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
    };
    const feature = writeTempFeature([
      "Feature: Palette",
      "Scenario Outline: Divide",
      "  Given <n>",
      "  Examples:",
      "    | n |",
      "    | 1 |",
    ].join("\n"));
    window.activeTextEditor = {
      document: fakeDoc(fs.readFileSync(feature, "utf8"), feature),
      selection: { active: { line: 2 } },
    };
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("@smoke");
    const handlers = captureHandlers(makeContext({ testExecutor: exec as unknown as TestExecutor }));

    await handlers.get("playwrightBddRunner.runScenario")!();
    await handlers.get("playwrightBddRunner.debugScenario")!();
    await handlers.get("playwrightBddRunner.runScenarioWithTags")!();

    // Palette commands pass the outline declaration through to the shared execution boundary.
    expect(exec.runScenarioWithOutput.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ outlineName: "Divide" }),
      expect.objectContaining({ outlineName: "Divide", tags: "@smoke" }),
    ]);
    expect(exec.runScenarioWithOutput.mock.calls.map(([options]) => options.lineNumber))
      .toEqual([undefined, undefined]);
    expect(exec.debugScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ outlineName: "Divide" }),
      expect.anything()
    );
    expect(exec.debugScenarioWithOutput.mock.calls[0]?.[0].lineNumber).toBeUndefined();
    fs.rmSync(path.dirname(feature), { recursive: true, force: true });
  });

  it("surfaces selected-file and empty-tag errors through the command handler", async () => {
    const exec = { runFeatureFileWithOutput: vi.fn() };
    const errors = vi.spyOn(vscode.window, "showErrorMessage");
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((items) =>
      Promise.resolve((items as Array<unknown>)[0] as never)
    );
    const handlers = captureHandlers(makeContext({
      discoveryManager: { discoverTestFiles: vi.fn().mockResolvedValue(["/ws/missing.feature"]) } as never,
      testExecutor: exec as unknown as TestExecutor,
    }));

    await handlers.get("playwrightBddRunner.runFeatureFile")!();

    window.activeTextEditor = {
      document: fakeDoc("Feature: Palette\nScenario: chosen\n"),
      selection: { active: { line: 1 } },
    };
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("  ");
    await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!();

    expect(exec.runFeatureFileWithOutput).not.toHaveBeenCalled();
    expect(errors.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringContaining("Could not parse /ws/missing.feature"),
      expect.stringContaining("Tags are required"),
    ]);
  });
});

describe("CommandManager run command admission", () => {
  const discovered = {
    cases: [{
      id: "/ws/a.feature:3",
      name: "Scenario A",
      source: { path: "/ws/a.feature", line: 3 },
      suites: [],
      tags: [],
    }],
    diagnostics: [],
  };
  const completed = {
    identity: EXECUTION_IDENTITY,
    state: "complete",
    results: [],
    passed: 0,
    failed: 0,
    durationMs: 1,
  } as const;

  afterEach(() => vi.restoreAllMocks());

  it("warns without launching for empty discovery and allows a retry while the warning remains open", async () => {
    const execute = vi.fn().mockResolvedValue(completed);
    const gateway = testGateway(execute);
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(() => new Promise(() => {}));
    const handlers = captureHandlers(makeContext({ executionGateway: gateway }));

    await handlers.get("playwrightBddRunner.runAllTestsParallel")!();

    expect(gateway.discover).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith("No feature files found to run");
    expect(execute).not.toHaveBeenCalled();

    vi.mocked(gateway.discover).mockResolvedValueOnce(discovered);
    await handlers.get("playwrightBddRunner.runAllTestsParallel")!();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("explains the skipped source instead of claiming no files were found", async () => {
    const execute = vi.fn();
    const gateway = testGateway(execute);
    gateway.discover = vi.fn().mockResolvedValue({
      cases: [],
      diagnostics: [
        { severity: "info", message: "Reading features" },
        { severity: "warning", message: "Could not parse payments.feature." },
      ],
    });
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: gateway }));
    await handlers.get("playwrightBddRunner.runAllTestsParallel")!();
    expect(warning).toHaveBeenCalledExactlyOnceWith("Test discovery is incomplete. Could not parse payments.feature.");
    expect(execute).not.toHaveBeenCalled();
  });

  it("runs the discovered suite with the configured worker count", async () => {
    const execute = vi.fn().mockResolvedValue(completed);
    const gateway = testGateway(execute);
    vi.mocked(gateway.discover).mockResolvedValueOnce(discovered);
    const config = ExtensionConfig.create({
      get: (key: string, fallback: unknown) => key === "maxParallelProcesses" ? 3 : fallback,
    } as vscode.WorkspaceConfiguration, false);
    const handlers = captureHandlers(makeContext({ executionGateway: gateway, config }));

    await handlers.get("playwrightBddRunner.runAllTestsParallel")!();

    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![0]).toMatchObject({
      mode: "run",
      targets: [{ kind: "suite" }],
      maxWorkers: 3,
    });
  });

  it("reserves before discovery and declines every competing run and debug command", async () => {
    const execute = vi.fn().mockResolvedValue(completed);
    const gateway = testGateway(execute);
    let releaseDiscovery!: (value: typeof discovered) => void;
    const discovery = new Promise<typeof discovered>((resolve) => {releaseDiscovery = resolve;});
    vi.mocked(gateway.discover).mockReturnValue(discovery);
    const beginExternalRun = vi.fn();
    const progress = vi.spyOn(vscode.window, "withProgress");
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const handlers = captureHandlers(
      makeContext({ executionGateway: gateway }),
      { testProvider: fakeTestProvider({ beginExternalRun }) }
    );
    const filePath = writeTempFeature("Feature: F\n\nScenario: S\n  Given a step");
    const uri = vscode.Uri.file(filePath);
    const commands = [
      ["runAllTests"],
      ["runAllTestsParallel"],
      ["runFeatureFile", filePath],
      ["runFeatureFileWithTags", filePath, "@smoke"],
      ["runScenario", filePath, 3, "S"],
      ["runScenarioWithTags", filePath, 3, "S", "@smoke"],
      ["debugScenario", filePath, 3, "S"],
      ["runFeatureFileWithContext", uri],
      ["runScenarioWithContext", uri, 3, "S"],
      ["debugScenarioWithContext", uri, 3, "S"],
    ] as const;

    try {
      const first = handlers.get("playwrightBddRunner.runAllTestsParallel")!();
      const competing = commands.map(([name, ...args]) => handlers.get(`playwrightBddRunner.${name}`)!(...args));
      releaseDiscovery(discovered);
      await Promise.all([first, ...competing]);

      expect(gateway.discover).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        targets: [{ kind: "suite" }],
        maxWorkers: expect.any(Number),
      }), expect.anything());
      expect(warning.mock.calls).toEqual(commands.map(() => ["A test run is already in progress."]));
      expect(beginExternalRun).not.toHaveBeenCalled();
      expect(progress).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it("checks gateway admission again after discovery before opening progress", async () => {
    const execute = vi.fn().mockResolvedValue(completed);
    const gateway = testGateway(execute);
    let externalRun = false;
    Object.defineProperty(gateway, "running", { get: () => externalRun });
    vi.mocked(gateway.discover).mockImplementationOnce(async () => {
      externalRun = true;
      return discovered;
    });
    const progress = vi.spyOn(vscode.window, "withProgress");
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: gateway }));

    await handlers.get("playwrightBddRunner.runAllTestsParallel")!();
    expect(warning).toHaveBeenCalledWith("A test run is already in progress.");
    expect(progress).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    externalRun = false;
    await handlers.get("playwrightBddRunner.runAllTests")!();
    expect(execute).toHaveBeenCalledOnce();
    expect(progress).toHaveBeenCalledOnce();
  });

  it("releases the slot when a tag prompt is dismissed and when execution fails", async () => {
    const execute = vi.fn().mockRejectedValueOnce(new Error("Runner unavailable")).mockResolvedValue(completed);
    const gateway = testGateway(execute);
    const prompt = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined);
    const error = vi.spyOn(vscode.window, "showErrorMessage").mockImplementation(() => new Promise(() => {}));
    const handlers = captureHandlers(makeContext({ executionGateway: gateway }));

    await handlers.get("playwrightBddRunner.runFeatureFileWithTags")!("/ws/a.feature");
    expect(prompt).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();

    const runAll = handlers.get("playwrightBddRunner.runAllTests")!;
    await runAll();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Runner unavailable"));

    await runAll();
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe("context-menu run boundaries", () => {
  const window = vscode.window as unknown as { activeTextEditor: unknown };
  const documents = vscode.workspace.textDocuments;
  const outline = [
    "Feature: Payments",
    "Scenario Outline: Pay with <card>",
    "  Given I pay with <card>",
    "  Examples:",
    "    | card |",
    "    | visa |",
    "    | amex |",
    "",
    "Scenario: Refund",
    "  Given I request a refund",
  ].join("\n");

  afterEach(() => {
    window.activeTextEditor = undefined;
    Reflect.set(vscode.workspace, "textDocuments", documents);
    vi.restoreAllMocks();
  });

  it.each([
    "playwrightBddRunner.runScenarioWithContext",
    "playwrightBddRunner.debugScenarioWithContext",
    "playwrightBddRunner.runFeatureFileWithContext",
  ])("explains a missing feature path for %s without running tests", async (command) => {
    const execute = vi.fn();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));

    await handlers.get(command)!();

    expect(error).toHaveBeenCalledWith(expect.stringContaining("File path is required"));
    expect(execute).not.toHaveBeenCalled();
  });

  it("marks an editor context run as editor-initiated and preserves a selected scenario", async () => {
    const execute = vi.fn().mockResolvedValue({
      identity: EXECUTION_IDENTITY,
      state: "complete",
      results: [],
      passed: 0,
      failed: 0,
      durationMs: 1,
    });
    const filePath = writeTempFeature("Feature: F\n\nScenario: Scenario A");
    (vscode.window as unknown as { activeTextEditor: unknown }).activeTextEditor = {
      document: { uri: vscode.Uri.file(filePath), isDirty: false },
    };
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));

    try {
      await handlers.get("playwrightBddRunner.runScenarioWithContext")!(
        vscode.Uri.file(filePath), 3, "Scenario A"
      );

      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]![0]).toMatchObject({
        targets: [{ kind: "scenario", scenario: { filePath, name: "Scenario A" } }],
        sourceSnapshots: [expect.objectContaining({ filePath })],
        metadata: { initiatedBy: "editor" },
      });
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it("refuses a dirty editor scenario before creating an execution", async () => {
    const execute = vi.fn();
    const filePath = writeTempFeature("Feature: F\n\nScenario: Scenario A");
    (vscode.window as unknown as { activeTextEditor: unknown }).activeTextEditor = {
      document: { uri: vscode.Uri.file(filePath), isDirty: true },
    };
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));

    try {
      await handlers.get("playwrightBddRunner.runScenarioWithContext")!(
        vscode.Uri.file(filePath), 3, "Scenario A"
      );
      expect(execute).not.toHaveBeenCalled();
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it("refuses an old editor scenario name at the same line", async () => {
    const execute = vi.fn();
    const filePath = writeTempFeature("Feature: F\n\nScenario: Current");
    (vscode.window as unknown as { activeTextEditor: unknown }).activeTextEditor = {
      document: { uri: vscode.Uri.file(filePath), isDirty: false },
    };
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));

    try {
      await handlers.get("playwrightBddRunner.runScenarioWithContext")!(
        vscode.Uri.file(filePath), 3, "Previous"
      );
      expect(execute).not.toHaveBeenCalled();
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it.each(["debugScenario", "debugScenarioWithContext", "runScenarioWithContext"])(
    "%s checks the dirty file when a Git comparison with that path is open",
    async (command) => {
      const filePath = writeTempFeature(outline);
      const execute = vi.fn();
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));
      const document = fakeDoc(outline, filePath);
      const comparison = { ...document, uri: { ...document.uri, scheme: "git" }, isDirty: false };
      Reflect.set(vscode.workspace, "textDocuments", [comparison, { ...document, isDirty: true }]);
      window.activeTextEditor = { document: fakeDoc("Feature: Other") };

      try {
        const target = command === "debugScenario" ? filePath : document.uri;
        await handlers.get(`playwrightBddRunner.${command}`)!(target, 9, "Refund");
        expect(execute).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("Save the feature"));
      } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
    },
  );

  it("validates explicit context arguments against the saved feature when focus moves", async () => {
    const filePath = writeTempFeature(outline);
    const execute = vi.fn().mockResolvedValue({
      identity: EXECUTION_IDENTITY, state: "complete", results: [], passed: 0, failed: 0, durationMs: 1,
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));
    const debug = handlers.get("playwrightBddRunner.debugScenarioWithContext")!;
    window.activeTextEditor = { document: fakeDoc("Feature: Other") };

    try {
      await debug(vscode.Uri.file(filePath), 9, "Previous scenario");
      expect(execute).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("selected scenario changed"));

      await debug(vscode.Uri.file(filePath), 9, "Refund");
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        mode: "debug",
        targets: [{ kind: "scenario", scenario: { filePath, line: 9, name: "Refund", kind: "scenario" } }],
      }), expect.anything());
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it("refuses to resolve a file menu's URI-only command from a Git comparison of that path", async () => {
    const filePath = writeTempFeature(outline);
    const execute = vi.fn();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));
    const document = fakeDoc(outline, filePath);
    const comparisonUri = { ...document.uri, scheme: "git" };
    const selection = { active: { line: 6 } };
    window.activeTextEditor = {
      document: { ...document, uri: comparisonUri },
      selection,
    };

    try {
      const debug = handlers.get("playwrightBddRunner.debugScenarioWithContext")!;
      await debug(document.uri);
      window.activeTextEditor = { document, selection };
      await debug(comparisonUri);
      expect(execute).not.toHaveBeenCalled();
      expect(error.mock.calls).toEqual([
        [expect.stringContaining("Open the feature")],
        [expect.stringContaining("Open the feature")],
      ]);
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it.each(["runScenario", "debugScenario"])(
    "%s from a registered CodeLens refuses a same-titled outline replacing the scenario on disk",
    async (command) => {
      const plain = "Feature: Payments\nScenario: Pay with <card>\n  Given I pay with visa";
      const filePath = writeTempFeature(`\uFEFF${plain.replaceAll("\n", "\r\n")}`);
      const execute = vi.fn().mockResolvedValue({
        identity: EXECUTION_IDENTITY, state: "complete", results: [], passed: 0, failed: 0, durationMs: 1,
      });
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const register = vi.spyOn(vscode.languages, "registerCodeLensProvider");
      const context = makeContext({ executionGateway: testGateway(execute) });
      const registry = new ProviderRegistry(context.config, context.featureParser, context.logger);
      const handlers = captureHandlers(context);
      const id = `playwrightBddRunner.${command}`;
      const cancellation = new vscode.CancellationTokenSource();

      try {
        registry.applyCurrent();
        const provider = register.mock.calls[0]![1];
        const lenses = await provider.provideCodeLenses(fakeDoc(plain, filePath), cancellation.token);
        const lens = lenses?.find((item) => item.command?.command === id)?.command;
        expect(lens?.arguments).toBeDefined();
        if (!lens?.arguments) {return;}
        await handlers.get(id)!(...lens.arguments);
        expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          targets: [{ kind: "scenario", scenario: { filePath, line: 2, name: "Pay with <card>", kind: "scenario" } }],
        }), expect.anything());

        fs.writeFileSync(filePath, outline);
        await handlers.get(id)!(...lens.arguments);
        expect(execute).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledWith(expect.stringContaining("selected scenario changed"));
      } finally {
        cancellation.dispose();
        registry.dispose();
        fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
      }
    },
  );

  it.each(["runScenarioWithContext", "debugScenarioWithContext"])(
    "%s targets the current row with the URI-only context menu arguments",
    async (command) => {
      const filePath = writeTempFeature(outline);
      const executor = {
        runScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
        debugScenarioWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
        runPathFilterWithOutput: vi.fn().mockResolvedValue({ success: true, output: "ok", duration: 1 }),
      };
      const handlers = captureHandlers(makeContext({ testExecutor: executor as unknown as TestExecutor }));
      const execute = command.startsWith("debug") ? executor.debugScenarioWithOutput : executor.runScenarioWithOutput;

      try {
        window.activeTextEditor = { document: fakeDoc(outline, filePath), selection: { active: { line: 6 } } };
        await handlers.get(`playwrightBddRunner.${command}`)!(vscode.Uri.file(filePath));
        expect(execute).toHaveBeenCalledOnce();
        expect(execute).toHaveBeenCalledWith(
          expect.objectContaining({ filePath, lineNumber: 7, outlineName: "Pay with <card>" }),
          expect.objectContaining({ resultLines: [7] }),
        );
        expect(executor.runPathFilterWithOutput).not.toHaveBeenCalled();
      } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
    },
  );

  it.each(["runScenarioWithContext", "debugScenarioWithContext"])(
    "%s refuses a URI-only invocation with no matching editor or scenario under the cursor",
    async (command) => {
      const filePath = writeTempFeature(outline);
      const execute = vi.fn();
      const error = vi.spyOn(vscode.window, "showErrorMessage");
      const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));
      const uri = vscode.Uri.file(filePath);

      try {
        window.activeTextEditor = { document: fakeDoc(outline), selection: { active: { line: 6 } } };
        await handlers.get(`playwrightBddRunner.${command}`)!(uri, [uri]);
        expect(error).toHaveBeenLastCalledWith(expect.stringContaining("Open the feature and place the cursor inside a scenario"));

        window.activeTextEditor = { document: fakeDoc(outline, filePath), selection: { active: { line: 0 } } };
        await handlers.get(`playwrightBddRunner.${command}`)!(uri);
        expect(error).toHaveBeenLastCalledWith(expect.stringContaining("Place the cursor inside a scenario"));
        expect(execute).not.toHaveBeenCalled();
      } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
    },
  );

  it.each([
    ["CodeLens", 5],
    ["context menu", 5],
  ] as const)("debug from the %s refuses an example moved onto its neighbor's saved line", async (entry, oldCursorLine) => {
    const filePath = writeTempFeature(outline);
    const shifted = outline.replace("    | visa |", "\n    | visa |");
    const execute = vi.fn();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const parser = FeatureParser.create();
    const handlers = captureHandlers(makeContext({ featureParser: parser, executionGateway: testGateway(execute) }));
    const lens = parser.provideScenarioCodeLenses(outline, filePath).find(({ command }) =>
      command?.command === "playwrightBddRunner.debugScenario" && command.arguments?.[1] === oldCursorLine + 2)!.command!;
    const invoke = entry === "CodeLens"
      ? () => handlers.get(lens.command)!(...lens.arguments!)
      : () => handlers.get("playwrightBddRunner.debugScenarioWithContext")!(
          vscode.Uri.file(filePath), ...lens.arguments!.slice(1)
        );

    try {
      window.activeTextEditor = {
        document: { ...fakeDoc(shifted, filePath), isDirty: true },
        selection: { active: { line: oldCursorLine + 2 } },
      };
      await invoke();
      expect(error).toHaveBeenLastCalledWith(expect.stringContaining("Save the feature"));

      fs.writeFileSync(filePath, shifted);
      window.activeTextEditor = { document: fakeDoc(shifted, filePath), selection: { active: { line: oldCursorLine + 2 } } };
      await invoke();
      expect(error).toHaveBeenLastCalledWith(expect.stringContaining("selected scenario changed"));
      expect(execute).not.toHaveBeenCalled();
    } finally {fs.rmSync(path.dirname(filePath), { recursive: true, force: true });}
  });

  it("runs the one selected Explorer feature and refuses a larger selection", async () => {
    const execute = vi.fn().mockResolvedValue({
      identity: EXECUTION_IDENTITY,
      state: "complete",
      results: [],
      passed: 0,
      failed: 0,
      durationMs: 1,
    });
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const handlers = captureHandlers(makeContext({ executionGateway: testGateway(execute) }));
    const uri = vscode.Uri.file("/ws/login.feature");
    const run = handlers.get("playwrightBddRunner.runFeatureFileWithContext")!;

    await run(uri, [uri, vscode.Uri.file("/ws/refund.feature")]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Select one file or folder in Explorer"));
    expect(execute).not.toHaveBeenCalled();

    await run(uri, [vscode.Uri.file(uri.fsPath)]);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![0]).toMatchObject({
      targets: [{ kind: "path", path: uri.fsPath }],
      metadata: { initiatedBy: "explorer" },
    });
  });

  it("does not open a Test Results session while another execution owns the gateway", async () => {
    const execute = vi.fn();
    const gateway = testGateway(execute);
    Object.defineProperty(gateway, "running", { value: true });
    const beginExternalRun = vi.fn();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const handlers = captureHandlers(
      makeContext({ executionGateway: gateway }),
      { testProvider: fakeTestProvider({ beginExternalRun }) }
    );

    await handlers.get("playwrightBddRunner.runFeatureFileWithContext")!(vscode.Uri.file("/ws/a.feature"));

    expect(warning).toHaveBeenCalledWith("A test run is already in progress.");
    expect(beginExternalRun).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("reports an external command result to a provider without a live-session hook", async () => {
    const completed = {
      identity: EXECUTION_IDENTITY,
      state: "complete" as const,
      results: [],
      passed: 1,
      failed: 0,
      durationMs: 3,
      output: "",
    };
    const applyExternalRunResult = vi.fn();
    const handlers = captureHandlers(
      makeContext({ executionGateway: testGateway(async () => completed) }),
      { testProvider: fakeTestProvider({ beginExternalRun: vi.fn(), applyExternalRunResult }) }
    );

    await handlers.get("playwrightBddRunner.runFeatureFileWithContext")!(vscode.Uri.file("/ws/a.feature"));

    expect(applyExternalRunResult).toHaveBeenCalledWith(
      "/ws/a.feature",
      expect.objectContaining({ success: true }),
      undefined
    );
  });
});

