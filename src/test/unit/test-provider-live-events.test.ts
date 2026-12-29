/**
 * Integration tests for the discover → run → status seam, exercised through the REAL provider,
 * parser, organization, and command builder; only the shell (Playwright invocation) and file
 * discovery are faked. This is the layer unit tests couldn't reach: it catches report→tree
 * mapping regressions (a passing scenario showing as skipped, outline examples not mapping, and
 * out-of-scope features running the wrong file).
 */
import { fakeMemento, makeFixture, reportJson } from "./helpers/test-provider-fixture";
import type { Fixture } from "./helpers/test-provider-fixture";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "../__mocks__/vscode";
import { PlaywrightBddTestProvider } from "../../test-providers/playwright-bdd-test-provider";
import { OUTLINE_ID_SEPARATOR } from "../../test-providers/constants";
import { TestExecutor, ShellRunner } from "../../core/test-executor";
import { CommandBuilder } from "../../core/command-builder";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { FeatureParser } from "../../parsers/feature-parser";
import { TestOrganizationManager } from "../../core/test-organization";
import { ExtensionConfig } from "../../core/extension-config";
import { Logger } from "../../utils/logger";
import { PlaywrightBddExtensionContext } from "../../types";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import { RunResultStore } from "../../traceability/run-result-store";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import type {
  ExecutionEvent,
  ExecutionDefinition,
  ExecutionGateway,
  ExecutionOptions,
  RunCompletion,
  RunIntent,
} from "../../core/run-contracts";
import { LegacyDirectExecutionGateway } from "../../core/execution-gateway";
import { LegacyExecutionDiscovery } from "../../core/legacy-discovery";
import { LegacyArtifactGateway } from "../../ui/legacy-artifact-gateway";
import { executionClientContext, withExecutionClientContext } from "../../ui/execution-client-context";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { FakeTestController, FakeTestItem } from "./helpers/fake-test-controller";
import { captureHandlers } from "./helpers/command-manager-harness";
import { runGatewayWithProgress } from "../../commands/captured-run-progress";
import { parseExecutableCommand } from "../../core/bounded-command-runner";
import { fixtureGit, recordFixtureHead } from "./helpers/git-worktree-fixture";
import {
  LIVE_REPORT_FILE_ENV,
  type LiveRunBeginRecord,
  type LiveTestEndRecord,
} from "../../core/live-reporter-protocol";

const EXECUTION_IDENTITY = { engine: "legacy-direct", schemaProfile: "legacy.v1" } as const;

function testGateway(
  execute: (intent: RunIntent, options?: ExecutionOptions) => Promise<RunCompletion>,
  cases: readonly ExecutionDefinition[] = []
): ExecutionGateway {
  return {
    running: false,
    diagnose: vi.fn(() => Promise.resolve([])),
    discover: vi.fn(() => Promise.resolve({ cases, diagnostics: [] })),
    prepare: vi.fn(async (intent) => ({ operationId: "provider-test", identity: EXECUTION_IDENTITY, intent })),
    run: vi.fn((prepared, options) => execute(prepared.intent, options)),
    debug: vi.fn((prepared, options) => execute(prepared.intent, options)),
    cancel: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(),
  };
}

function passingLiveResult(fixture: Fixture, total: number): LiveTestEndRecord {
  return {
    kind: "test-end",
    file: fixture.genSpecPath,
    line: 6,
    title: "Passing scenario",
    titlePath: ["chromium", "test.feature.spec.js", "Sample feature", "Passing scenario"],
    status: "passed",
    durationMs: 5,
    retry: 0,
    retries: 0,
    expectedStatus: "passed",
    projectName: "chromium",
    completed: 1,
    total,
  };
}

function liveRecords(fixture: Fixture, result: LiveTestEndRecord): string {
  const begin: LiveRunBeginRecord = {
    kind: "run-begin",
    rootDir: path.dirname(fixture.genSpecPath),
    configFile: path.join(fixture.root, "playwright.config.ts"),
    total: result.total,
  };
  return `${JSON.stringify(begin)}\n${JSON.stringify(result)}\n`;
}

function passingLiveRecords(fixture: Fixture, total = 3): string {
  return liveRecords(fixture, passingLiveResult(fixture, total));
}

describe("PlaywrightBddTestProvider: discover → run → status (integration)", () => {
  let fixture: Fixture;
  let origReadFile: typeof vscode.workspace.fs.readFile;

  beforeEach(() => {
    vscode.debug.__resetDebug();
    vscode.__resetFileWatchers();
    fixture = makeFixture();
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
      { uri: { fsPath: fixture.root } },
    ];
    origReadFile = vscode.workspace.fs.readFile;
    // The watcher path reads the touched file through the vscode fs seam.
    (vscode.workspace.fs as { readFile: unknown }).readFile = async (uri: { fsPath: string }): Promise<Uint8Array> =>
      new Uint8Array(fs.readFileSync(uri.fsPath));
  });

  afterEach(() => {
    (vscode.workspace.fs as { readFile: unknown }).readFile = origReadFile;
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    try { fs.rmSync(fixture.root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function buildProvider(
    shell: ShellRunner,
    executionGateway?: ExecutionGateway,
    runBddgen = false,
    artifactOwnership: readonly ScenarioRef[] = [],
    options: { testFilePattern?: () => string; localCapability?: () => boolean } = {}
  ): {
    provider: PlaywrightBddTestProvider;
    controller: FakeTestController;
    executor: TestExecutor;
    artifactStore: RunArtifactStore;
    badgeStore: RunResultStore;
    gateway: ExecutionGateway;
    config: ExtensionConfig;
    context: PlaywrightBddExtensionContext;
    discoveryManager: { discoverTestFiles: ReturnType<typeof vi.fn>; clearCache: ReturnType<typeof vi.fn> };
  } {
    const logger = Logger.create();
    const config = ExtensionConfig.create({
      get: <T>(key: string, defaultValue?: T): T | undefined => {
        if (key === "bddgenCommand" && !runBddgen) {return "" as T;}
        if (key === "testFilePattern" && options.testFilePattern) {return options.testFilePattern() as T;}
        return defaultValue;
      },
      update: (): Promise<void> => Promise.resolve(),
    } as unknown as import("vscode").WorkspaceConfiguration, false);
    const parser = PlaywrightJsonParser.create(logger);
    const commandBuilder = CommandBuilder.create(config, logger);
    const executor = TestExecutor.create(
      vscode.workspace as never,
      vscode.window as never,
      vscode.debug as never,
      config,
      logger,
      parser,
      shell,
      undefined,
      parseExecutableCommand
    );
    const discoveryManager = {
      discoverTestFiles: vi.fn().mockResolvedValue([fixture.featurePath]),
      clearCache: vi.fn(),
    };
    const artifactStore = new RunArtifactStore(fakeMemento(), logger);
    const badgeStore = new RunResultStore();
    const featureParser = FeatureParser.create(logger);
    const workspaceTrust = new WorkspaceTrust(() => true);
    const gateway = executionGateway ?? new LegacyArtifactGateway(
      new LegacyDirectExecutionGateway(
        executor,
        featureParser,
        workspaceTrust,
        undefined,
        undefined,
        new LegacyExecutionDiscovery(discoveryManager as never, featureParser)
      ),
      artifactStore,
      logger,
      executor,
      () => artifactOwnership
    );
    const context: PlaywrightBddExtensionContext = {
      logger,
      config,
      testExecutor: executor,
      executionGateway: gateway,
      discoveryManager: discoveryManager as never,
      organizationManager: TestOrganizationManager.create(logger),
      featureParser,
      playwrightJsonParser: parser,
      commandBuilder,
      workspaceTrust,
      traceabilityAdapter: {} as PlaywrightBddExtensionContext["traceabilityAdapter"],
      runArtifactStore: artifactStore,
      runResultStore: badgeStore,
    };
    executor.setContext(context);

    const controller = new FakeTestController();
    const provider = PlaywrightBddTestProvider.create(
      controller as never,
      context,
      undefined,
      () => options.localCapability?.() ?? executionGateway === undefined
    );
    return { provider, controller, executor, artifactStore, badgeStore, gateway, discoveryManager, config, context };
  }

  async function runItem(
    controller: FakeTestController,
    item: FakeTestItem,
    token = new vscode.CancellationTokenSource().token
  ): Promise<void> {
    const runProfile = controller.profile("Run");
    if (!runProfile) {throw new Error("Run profile not registered");}
    await runProfile.runHandler(
      new vscode.TestRunRequest([item]),
      token
    );
  }

  it("routes a Test Explorer scenario through the gateway and projects its live result", async () => {
    const execute = vi.fn(async (_intent: RunIntent, options?: ExecutionOptions) => {
      const result = {
        scenario: {
          filePath: fixture.featurePath,
          line: 4,
          name: "Passing scenario",
          kind: "scenario" as const,
        },
        outcome: "passed" as const,
        durationMs: 5,
        attempts: 1,
        flaky: false,
        evidenceRefs: [],
      };
      options?.onEvent?.({ kind: "case-finished", result, completed: 1, total: 1 });
      return {
        identity: EXECUTION_IDENTITY,
        state: "complete" as const,
        results: [result],
        passed: 1,
        failed: 0,
        durationMs: 5,
        output: "",
      };
    });
    const discoveryCases = [{
      id: `${fixture.featurePath}:4`,
      name: "Passing scenario",
      source: { path: fixture.featurePath, line: 4 },
      suites: [{ name: "Sample feature", source: { path: fixture.featurePath, line: 1 } }],
      tags: [],
    }];
    const gateway = testGateway(execute, discoveryCases);
    const shell: ShellRunner = async () => ({
      success: true,
      output: "",
      error: "",
      returnCode: 0,
    });
    const { provider, controller } = buildProvider(shell, gateway);
    await provider.discoverTests();
    const leaf = controller.find(`${fixture.featurePath}:4`)!;

    await runItem(controller, leaf);

    const preparedIntent = vi.mocked(gateway.prepare).mock.calls[0]![0];
    expect(preparedIntent).toEqual(expect.objectContaining({
      mode: "run",
      targets: [expect.objectContaining({ kind: "scenario" })],
    }));
    expect(executionClientContext(preparedIntent)).toEqual(expect.objectContaining({
      selection: expect.objectContaining({ kind: "scenario" }),
      initiatedBy: "test-explorer",
    }));
    expect(execute).toHaveBeenCalledWith(
      preparedIntent,
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(controller.runs.at(-1)!.outcome.passed).toContain(`${fixture.featurePath}:4`);
    expect(controller.runs.at(-1)!.outcome.ended).toBe(true);
  });

  async function passingScenarioRun() {
    const shell = vi.fn<ShellRunner>(async (_command, _workingDir, env) => {
      const reportPath = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
      if (!reportPath) {throw new Error("JSON report path was not provided");}
      fs.writeFileSync(reportPath, reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }]));
      return { success: true, output: "", error: "", returnCode: 0 };
    });
    const { provider, controller, context, gateway } = buildProvider(shell);
    await provider.discoverTests();
    const handlers = captureHandlers(context, { testProvider: provider });
    const { featurePath } = fixture;
    const text = fs.readFileSync(featurePath, "utf8");
    const lens = context.featureParser.provideScenarioCodeLenses(text, featurePath).find(({ command }) =>
      command?.command === "playwrightBddRunner.runScenario" && command.arguments?.[1] === 4
    )!.command!;
    const click = () => handlers.get(lens.command)!(...lens.arguments!);
    return { provider, controller, gateway, click, shell };
  }

  it("shows one populated Test Explorer result when the same CodeLens is clicked twice during source refresh", async () => {
    const { provider, controller, click, shell } = await passingScenarioRun();
    const { featurePath } = fixture;
    const refresh = provider.refreshExternalRunSource.bind(provider);
    let releaseRefresh!: () => void;
    const refreshReady = new Promise<void>((resolve) => {releaseRefresh = resolve;});
    const pausedRefresh = vi.spyOn(provider, "refreshExternalRunSource").mockImplementation(async (filePath) => {
      await refreshReady;
      await refresh(filePath);
    });
    const progress = vi.spyOn(vscode.window, "withProgress");
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(() => new Promise(() => {}));

    try {
      const first = click();
      const duplicate = click();
      releaseRefresh();
      await Promise.all([first, duplicate]);

      expect(controller.runs).toHaveLength(1);
      expect(controller.runs[0]?.request).toMatchObject({
        include: [expect.objectContaining({ id: `${featurePath}:4`, label: "Passing scenario" })],
      });
      expect(controller.runs[0]?.outcome).toMatchObject({
        passed: [`${featurePath}:4`, featurePath], failed: [], skipped: [], ended: true,
      });
      expect(shell).toHaveBeenCalledOnce();
      expect(progress).toHaveBeenCalledOnce();
      expect(pausedRefresh).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledExactlyOnceWith("A test run is already in progress.");

      await click();
      expect(controller.runs.at(-1)?.outcome).toMatchObject({ passed: [`${featurePath}:4`, featurePath], ended: true });
      expect(shell).toHaveBeenCalledTimes(2);
      expect(progress).toHaveBeenCalledTimes(2);
    } finally {
      pausedRefresh.mockRestore();
      progress.mockRestore();
      warning.mockRestore();
      provider.dispose();
    }
  });

  it.each([
    ["CodeLens", "Test Explorer"],
    ["Test Explorer", "CodeLens"],
  ] as const)("%s has the only run and %s can retry after competing during availability checks", async (first, second) => {
    const { provider, controller, gateway, click, shell } = await passingScenarioRun();
    const scenario = controller.find(`${fixture.featurePath}:4`)!;
    const start = { CodeLens: click, "Test Explorer": () => runItem(controller, scenario) };
    const diagnose = gateway.diagnose.bind(gateway);
    let finishChecks!: () => void;
    let firstCheckStarted!: () => void;
    let secondCheckStarted!: () => void;
    const checksReleased = new Promise<void>((resolve) => {finishChecks = resolve;});
    const firstChecking = new Promise<void>((resolve) => {firstCheckStarted = resolve;});
    const secondChecking = new Promise<void>((resolve) => {secondCheckStarted = resolve;});
    const availability = vi.spyOn(gateway, "diagnose")
      .mockImplementationOnce(async () => {
        firstCheckStarted();
        await checksReleased;
        return diagnose();
      })
      .mockImplementationOnce(async () => {
        secondCheckStarted();
        await checksReleased;
        return diagnose();
      });
    const progress = vi.spyOn(vscode.window, "withProgress");
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(() => new Promise(() => {}));

    try {
      const accepted = start[first]();
      await firstChecking;
      const overlapping = start[second]();
      await Promise.race([overlapping, secondChecking]);
      finishChecks();
      await Promise.all([accepted, overlapping]);

      expect(controller.runs).toHaveLength(1);
      expect(controller.runs[0]?.request).toMatchObject({
        include: [expect.objectContaining({ id: scenario.id, label: "Passing scenario" })],
      });
      expect(controller.runs[0]?.outcome).toMatchObject({
        passed: expect.arrayContaining([scenario.id]), failed: [], skipped: [], ended: true,
      });
      expect(shell).toHaveBeenCalledOnce();
      expect(progress).toHaveBeenCalledTimes(first === "CodeLens" ? 1 : 0);
      expect(warning).toHaveBeenCalledExactlyOnceWith("A test run is already in progress.");

      await start[second]();
      expect(controller.runs).toHaveLength(2);
      expect(controller.runs[1]?.outcome).toMatchObject({
        passed: expect.arrayContaining([scenario.id]), failed: [], skipped: [], ended: true,
      });
      expect(shell).toHaveBeenCalledTimes(2);
    } finally {
      finishChecks();
      availability.mockRestore();
      progress.mockRestore();
      warning.mockRestore();
      provider.dispose();
    }
  });

  it("allows a CodeLens retry after the competing Test Explorer run is cancelled", async () => {
    const { provider, controller, click, shell } = await passingScenarioRun();
    const scenario = controller.find(`${fixture.featurePath}:4`)!;
    const cancellation = new vscode.CancellationTokenSource();
    let launched!: () => void;
    const shellStarted = new Promise<void>((resolve) => {launched = resolve;});
    shell.mockImplementationOnce(async (_command, _cwd, _env, signal) => {
      if (!signal) {throw new Error("Run signal was not provided");}
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        launched();
      });
      return { success: false, output: "", error: "Cancelled", returnCode: 130 };
    });
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(() => new Promise(() => {}));

    try {
      const pending = runItem(controller, scenario, cancellation.token);
      await shellStarted;
      await click();
      cancellation.cancel();
      await pending;
      expect(controller.runs).toHaveLength(1);
      expect(controller.runs[0]?.outcome).toMatchObject({
        passed: [], failed: [], skipped: [scenario.id], ended: true,
      });
      expect(warning).toHaveBeenCalledExactlyOnceWith("A test run is already in progress.");

      await click();
      expect(controller.runs).toHaveLength(2);
      expect(controller.runs[1]?.outcome).toMatchObject({
        passed: expect.arrayContaining([scenario.id]), skipped: [], ended: true,
      });
      expect(shell).toHaveBeenCalledTimes(2);
    } finally {
      cancellation.cancel();
      cancellation.dispose();
      warning.mockRestore();
      provider.dispose();
    }
  });

  it("reports one failed Test Explorer leaf after its live event and final result agree", async () => {
    const caseResult = {
      scenario: { filePath: fixture.featurePath, line: 4, name: "Passing scenario", kind: "scenario" as const },
      outcome: "failed" as const,
      durationMs: 5, attempts: 1, flaky: false,
      errorMessage: "Expected total 12, received 10",
    };
    const gateway = testGateway(async (_intent, options) => {
      options?.onEvent?.({ kind: "case-finished", result: caseResult, completed: 1, total: 1 });
      return {
        identity: EXECUTION_IDENTITY, state: "complete", results: [caseResult],
        passed: 0, failed: 1, durationMs: 5, output: "1 failed",
      };
    }, [{
      id: `${fixture.featurePath}:4`, name: "Passing scenario",
      source: { path: fixture.featurePath, line: 4 },
      suites: [{ name: "Sample feature", source: { path: fixture.featurePath, line: 2 } }], tags: [],
    }]);
    const { provider, controller } = buildProvider(
      async () => ({ success: true, output: "", error: "", returnCode: 0 }), gateway
    );
    await provider.discoverTests();

    await runItem(controller, controller.find(`${fixture.featurePath}:4`)!);

    const failures = controller.runs.at(-1)!.outcome.failed
      .filter(({ id }) => id === `${fixture.featurePath}:4`);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain("Expected total 12, received 10");
    expect(controller.runs.at(-1)!.outcome.ended).toBe(true);
  });

  it.each(["checkout", "feature"])("withholds all pass credit when the %s changes after a streamed pass", async (change) => {
    const tagged = fs.readFileSync(fixture.featurePath, "utf8").replace("Sample feature\n\n", "Sample feature\n@SW_CASE_checkout\n");
    fs.writeFileSync(fixture.featurePath, tagged);
    if (change === "checkout") {
      fixtureGit(fixture.root, ["init", "--quiet"]);
      recordFixtureHead(fixture.root, tagged, "initial");
    }
    let finishShell: (() => void) | undefined;
    const shell: ShellRunner = (_command, _cwd, env) => new Promise((resolve) => {
      const reportPath = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
      const livePath = env?.[LIVE_REPORT_FILE_ENV];
      if (!reportPath || !livePath) {throw new Error("Missing report paths");}
      fs.appendFileSync(livePath, passingLiveRecords(fixture, 1));
      finishShell = () => {
        fs.writeFileSync(reportPath, reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }]));
        resolve({ success: true, output: "", error: "", returnCode: 0 });
      };
    });
    const { provider, controller, gateway, artifactStore, badgeStore } = buildProvider(shell);
    const events: ExecutionEvent[] = [];
    if (!(gateway instanceof LegacyArtifactGateway)) {throw new Error("Expected the production gateway");}
    const sub = gateway.onEvent((event) => events.push(event));
    await provider.discoverTests();
    const id = `${fixture.featurePath}:4`;
    expect(provider.testIdToScenarioMap.get(id)?.caseIdentity).toEqual({ id: "checkout" });
    const pending = runItem(controller, controller.find(id)!);
    try {
      await vi.waitFor(() => expect(events.find((event) => event.kind === "case-finished" && event.provisional))
        .toMatchObject({ result: { outcome: "passed" } }));
      expect(controller.runs.at(-1)?.outcome.output.join("")).toContain("[1 / 1] Passing scenario: passed");
      expect(controller.runs.at(-1)?.outcome.passed).toEqual([]);
      expect(badgeStore.statusMap()).toEqual({});
      if (change === "checkout") {recordFixtureHead(fixture.root, tagged, "changed during Playwright");}
      else {fs.appendFileSync(fixture.featurePath, "\n# updated while executing\n");}
    } finally {
      finishShell?.();
      await pending;
      sub.dispose();
      provider.dispose();
    }
    const caseEvents = events.filter((event) => event.kind === "case-finished");
    expect(caseEvents).toHaveLength(1);
    expect(caseEvents[0]).toMatchObject({ provisional: true });
    expect(caseEvents[0]).not.toHaveProperty("result.caseIdentity");
    expect(caseEvents[0]).not.toHaveProperty("result.sourceBinding");
    expect(events.at(-1)).toMatchObject({ kind: "finished", completion: { state: "partial", sourceInvalidated: true, results: [] } });
    expect(controller.runs.at(-1)?.outcome.passed).toEqual([]);
    expect(controller.runs.at(-1)?.outcome.output.join("").match(/\[1 \/ 1\] Passing scenario: passed/g)).toHaveLength(1);
    expect(controller.runs.at(-1)?.outcome.failed).toEqual([{ id, message: expect.stringContaining(change === "checkout" ? "Git checkout" : "selected source") }]);
    expect(badgeStore.statusMap()).toEqual({});
    expect(artifactStore.latest()).toMatchObject({ state: "partial", results: [] });
  });

  it("recovers a completed live case into one partial completion and artifact", async () => {
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      const reportPath = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
      const livePath = env?.[LIVE_REPORT_FILE_ENV];
      if (reportPath && livePath) {
        fs.appendFileSync(livePath, passingLiveRecords(fixture, 1));
        fs.writeFileSync(reportPath, "{broken");
      }
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { provider, controller, artifactStore, gateway } = buildProvider(shell);
    const events: ExecutionEvent[] = [];
    const subscription = gateway instanceof LegacyArtifactGateway
      ? gateway.onEvent((event) => events.push(event))
      : undefined;
    await provider.discoverTests();

    try {
      await runItem(controller, controller.find(fixture.featurePath)!);
    } finally {
      subscription?.dispose();
    }

    const caseEvents = events.filter((event) => event.kind === "case-finished");
    const finished = events.find((event) => event.kind === "finished");
    expect(caseEvents).toHaveLength(1);
    expect(finished).toMatchObject({
      kind: "finished",
      completion: {
        state: "partial",
        passed: 1,
        failed: 0,
        results: [expect.objectContaining({ outcome: "passed" })],
      },
    });
    const artifact = artifactStore.latest();
    expect(artifact).toMatchObject({
      state: "partial",
      results: [expect.objectContaining({ outcome: "passed" })],
    });
    expect(finished?.kind === "finished" && finished.completion.artifactId).toBe(artifact?.id);
    expect(caseEvents[0]?.kind === "case-finished" && caseEvents[0].result)
      .toEqual(finished?.kind === "finished" && finished.completion.results[0]);
    expect(finished?.kind === "finished" && finished.completion.results[0]?.scenario)
      .toEqual(artifact?.results[0]?.scenario);
  });

  it("keeps an editor-triggered TestRun open for live results and final reconciliation", async () => {
    const shell: ShellRunner = async () => ({
      success: true,
      output: "",
      error: "",
      returnCode: 0,
    });
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();

    const session = provider.beginExternalRun(fixture.featurePath);
    const run = controller.runs.at(-1)!;
    expect(run.outcome.ended).toBe(false);
    expect(run.outcome.started).toEqual([fixture.featurePath]);

    const detail = {
      featurePath: fixture.featurePath,
      lineNumber: 4,
      scenarioName: "Passing scenario",
      status: "passed" as const,
      durationMs: 5,
      attempts: 2,
      flaky: true,
    };
    session.progress.onTestEnd?.(detail, 1, 3);
    expect(run.outcome.passed).toContain(`${fixture.featurePath}:4`);
    expect(run.outcome.ended).toBe(false);

    session.complete({
      success: true,
      output: "",
      duration: 10,
      scenarioResults: { [`${fixture.featurePath}:4`]: "passed" },
      scenarioDetails: [detail],
    });
    expect(run.outcome.passed.filter((id) => id === `${fixture.featurePath}:4`)).toHaveLength(1);
    expect(run.outcome.passed).toContain(fixture.featurePath);
    expect(run.outcome.ended).toBe(true);
    const summaries = run.outcome.output.filter((text) => text.includes("Passed on attempt 2"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("Scenario: Passing scenario");
  });

  it("cancels an editor-run gateway from its Testing Stop token and disposes the listener", async () => {
    const source = new vscode.CancellationTokenSource();
    const subscribed = source.token.onCancellationRequested.bind(source.token);
    const dispose = vi.fn();
    vi.spyOn(source.token, "onCancellationRequested").mockImplementation((listener) => {
      const subscription = subscribed(listener);
      return { dispose: () => {subscription.dispose(); dispose();} };
    });
    let reportReady!: () => void;
    const ready = new Promise<void>((resolve) => {reportReady = resolve;});
    const shell: ShellRunner = (_cmd, _dir, env, signal) => new Promise((resolve) => {
      const live = env?.[LIVE_REPORT_FILE_ENV];
      if (!live || !signal) {throw new Error("Missing live run context");}
      signal.addEventListener("abort", () => {
        fs.appendFileSync(live, liveRecords(fixture, { ...passingLiveResult(fixture, 1), status: "interrupted" }));
        resolve({ success: false, output: "", error: "Cancelled", returnCode: 130 });
      }, { once: true });
      reportReady();
    });
    const { provider, controller, gateway, context, artifactStore } = buildProvider(shell);
    const create = controller.createTestRun.bind(controller);
    vi.spyOn(controller, "createTestRun").mockImplementation((request) => Object.assign(create(request), { token: source.token }));
    await provider.discoverTests();
    const session = provider.beginExternalRun(fixture.featurePath);
    const scenario: ScenarioRef = { filePath: fixture.featurePath, line: 4, name: "Passing scenario", kind: "scenario" };
    const intent = withExecutionClientContext({ mode: "run", targets: [{ kind: "scenario", scenario }] }, {
      selection: { kind: "scenario", scenario },
    });
    const running = runGatewayWithProgress("Running feature", session, gateway, intent,
      context.playwrightJsonParser, fixture.root, context.logger);
    try {
      await ready;
      source.cancel();
      await expect(running).resolves.toMatchObject({ error: "Cancelled" });
      expect(controller.runs.at(-1)?.outcome).toMatchObject({
        ended: true, failed: [], skipped: expect.arrayContaining([`${fixture.featurePath}:4`]),
      });
      expect(artifactStore.latest()).toMatchObject({ state: "cancelled", results: [{ outcome: "interrupted" }] });
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      source.dispose();
      provider.dispose();
    }
  });

  it("keeps an all-skipped live feature skipped when the final report is empty", async () => {
    const shell: ShellRunner = async () => ({
      success: true,
      output: "",
      error: "",
      returnCode: 0,
    });
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();
    const session = provider.beginExternalRun(fixture.featurePath);
    const run = controller.runs.at(-1)!;

    for (const [lineNumber, scenarioName, completed] of [
      [4, "Passing scenario", 1],
      [12, "Example #1", 2],
      [13, "Example #2", 3],
    ] as const) {
      session.progress.onTestEnd?.({
        featurePath: fixture.featurePath,
        lineNumber,
        scenarioName,
        outlineName: lineNumber === 4 ? undefined : "Math",
        status: "skipped",
      }, completed, 3);
    }

    session.complete({ success: true, output: "", duration: 10, scenarioResults: {} });

    expect(run.outcome.skipped).toContain(fixture.featurePath);
    expect(run.outcome.passed).not.toContain(fixture.featurePath);
    expect(run.outcome.failed).toEqual([]);
    expect(provider.getItemStatus(`${fixture.featurePath}:4`)).toBeUndefined();
  });

  it("keeps a streamed pass and rolls the feature up from live results when final JSON is empty", async () => {
    const shell: ShellRunner = async () => ({ success: true, output: "", error: "", returnCode: 0 });
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();
    const session = provider.beginExternalRun(fixture.featurePath);
    const run = controller.runs.at(-1)!;

    session.progress.onTestEnd?.({
      featurePath: fixture.featurePath, lineNumber: 4,
      scenarioName: "Passing scenario", status: "passed", durationMs: 4,
    }, 1, 3);
    session.progress.onTestEnd?.({
      featurePath: fixture.featurePath, lineNumber: 12,
      scenarioName: "Example #1", outlineName: "Math", status: "skipped",
    }, 2, 3);
    session.progress.onTestEnd?.({
      featurePath: fixture.featurePath, lineNumber: 13,
      scenarioName: "Example #2", outlineName: "Math", status: "skipped",
    }, 3, 3);
    session.complete({ success: true, output: "", duration: 8, scenarioResults: {} });

    expect(run.outcome.passed.filter((id) => id === `${fixture.featurePath}:4`)).toHaveLength(1);
    expect(run.outcome.passed).toContain(fixture.featurePath);
    expect(run.outcome.skipped).toContain(`${fixture.featurePath}:12`);
    expect(run.outcome.skipped).toContain(`${fixture.featurePath}:13`);
    expect(run.outcome.failed).toEqual([]);
  });

  it("holds a streamed failure until final reconciliation and reports its assertion once", async () => {
    const shell: ShellRunner = async () => ({ success: true, output: "", error: "", returnCode: 0 });
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();
    const session = provider.beginExternalRun(fixture.featurePath);
    const run = controller.runs.at(-1)!;
    const detail = {
      featurePath: fixture.featurePath,
      lineNumber: 4,
      scenarioName: "Passing scenario",
      status: "failed" as const,
      errorMessage: "Expected basket total 12, received 10",
      durationMs: 5,
    };

    session.progress.onTestEnd?.(detail, 1, 3);
    expect(run.outcome.failed).toEqual([]);
    session.complete({
      success: false,
      output: "1 failed",
      error: "Playwright reported a failed test",
      duration: 8,
      scenarioResults: { [`${fixture.featurePath}:4`]: "failed" },
      scenarioDetails: [detail],
    });

    const leafFailures = run.outcome.failed.filter(({ id }) => id === `${fixture.featurePath}:4`);
    expect(leafFailures).toHaveLength(1);
    expect(leafFailures[0]?.message).toContain("Expected basket total 12, received 10");
    expect(run.outcome.failed.map(({ id }) => id)).toContain(fixture.featurePath);
    expect(run.outcome.ended).toBe(true);
  });

  it("shows a cancelled scenario as skipped while retaining completed and timed-out results", async () => {
    const source = new vscode.CancellationTokenSource();
    const shell: ShellRunner = (_cmd, _dir, env, signal) => new Promise((resolve) => {
      const livePath = env?.[LIVE_REPORT_FILE_ENV];
      if (!livePath) {throw new Error("Live report path was not provided");}
      fs.appendFileSync(livePath, passingLiveRecords(fixture));
      signal?.addEventListener("abort", () => {
        const firstAttempt = passingLiveResult(fixture, 3);
        const endingAttempts = [
          { line: 18, row: 1, status: "timedOut", errorMessage: "The genuine test timeout" },
          { line: 24, row: 2, status: "interrupted", errorMessage: "Test was interrupted" },
        ];
        for (const { line, row, status, errorMessage } of endingAttempts) {
          const title = `Example #${row}`;
          fs.appendFileSync(livePath, `${JSON.stringify({ ...firstAttempt, line, title, status, errorMessage,
            titlePath: [...firstAttempt.titlePath.slice(0, -1), "Math", title], completed: row + 1 })}\n`);
        }
        resolve({ success: false, output: "", error: "Cancelled", returnCode: 130 });
      }, { once: true });
    });
    const { provider, controller, artifactStore, gateway } = buildProvider(shell);
    const events: ExecutionEvent[] = [];
    const subscription = gateway instanceof LegacyArtifactGateway
      ? gateway.onEvent((event) => events.push(event))
      : undefined;
    await provider.discoverTests();

    const feature = controller.find(fixture.featurePath)!;
    const runProfile = controller.profile("Run")!;
    const pending = runProfile.runHandler(new vscode.TestRunRequest([feature]), source.token);
    await vi.waitFor(() => expect(controller.runs).toHaveLength(1));
    const run = controller.runs.at(-1)!;
    await vi.waitFor(() =>
      expect(run.outcome.passed).toContain(`${fixture.featurePath}:4`)
    );

    source.cancel();
    try {
      await pending;
    } finally {
      subscription?.dispose();
    }
    expect(run.outcome.skipped).not.toContain(`${fixture.featurePath}:4`);
    expect(run.outcome.failed).toEqual([{ id: `${fixture.featurePath}:12`, message: "The genuine test timeout" }]);
    expect(run.outcome.skipped).toContain(`${fixture.featurePath}:13`);
    expect(run.outcome.passed).not.toContain(`${fixture.featurePath}:13`);
    expect(run.outcome.output.join("")).toContain(`${controller.find(`${fixture.featurePath}:13`)!.label}: interrupted`);
    expect(provider.getItemStatus(`${fixture.featurePath}:13`)).toBeUndefined();
    expect(run.outcome.ended).toBe(true);
    expect(events.at(-1)).toMatchObject({
      kind: "finished",
      completion: {
        state: "cancelled",
        passed: 1,
        failed: 1,
        results: [expect.objectContaining({ outcome: "passed" }), expect.objectContaining({ outcome: "timed-out" }),
          expect.objectContaining({ outcome: "interrupted" })],
      },
    });
    expect(artifactStore.latest()).toMatchObject({
      state: "cancelled",
      results: [{ outcome: "passed", scenario: { line: 4 } }, { outcome: "timed-out", scenario: { line: 12 } },
        { outcome: "interrupted", scenario: { line: 13 } }],
    });
  });

  it.each(["feature", "bound row"] as const)("keeps a cancelled %s retry unconfirmed and retires its earlier pass", async (selection) => {
    if (selection === "bound row") {
      fixtureGit(fixture.root, ["init", "--quiet"]);
      recordFixtureHead(fixture.root, fs.readFileSync(fixture.featurePath, "utf8"), "initial");
    }
    const source = new vscode.CancellationTokenSource();
    let runningRetry = false;
    const shell: ShellRunner = async (_cmd, _dir, env, signal) => {
      if (!runningRetry) {
        const report = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
        if (!report) {throw new Error("Missing report path");}
        fs.writeFileSync(report, reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }]));
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      const live = env?.[LIVE_REPORT_FILE_ENV];
      if (!live || !signal) {throw new Error("Missing live runner context");}
      const attempt: LiveTestEndRecord = {
        ...passingLiveResult(fixture, 1), status: "failed", errorMessage: "An attempt failed", retries: 1,
      };
      fs.appendFileSync(live, liveRecords(fixture, attempt));
      return await new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          fs.appendFileSync(live, `${JSON.stringify({ ...attempt, retry: 1, status: "interrupted" })}\n`);
          resolve({ success: false, output: "", error: "Cancelled", returnCode: 130 });
        }, { once: true });
      });
    };
    const { provider, controller, artifactStore } = buildProvider(shell);
    await provider.discoverTests();
    const id = `${fixture.featurePath}:4`;
    const leaf = controller.find(id)!;
    if (selection === "bound row") {expect(provider.testIdToScenarioMap.get(id)?.sourceBinding).toBeDefined();}
    await runItem(controller, leaf);
    expect(provider.getItemStatus(id)).toBe("passed");
    runningRetry = true;
    const item = selection === "feature" ? controller.find(fixture.featurePath)! : leaf;
    const pending = runItem(controller, item, source.token);
    try {
      await vi.waitFor(() => expect(controller.runs.at(-1)?.outcome.output.join("")).toContain("Passing scenario: failed"));
    } finally {
      source.cancel();
      await pending;
      source.dispose();
      provider.dispose();
    }
    const run = controller.runs.at(-1)!;
    expect(run.outcome.passed).toEqual([]);
    expect(run.outcome.failed).toEqual([]);
    expect(run.outcome.skipped).toContain(id);
    expect(run.outcome.output.join("")).toContain("Passing scenario: interrupted");
    expect(provider.getItemStatus(id)).toBeUndefined();
    expect(artifactStore.latest()).toMatchObject({ state: "cancelled", results: [{ outcome: "interrupted" }] });
  });

  it("reports a JSON interruption as incomplete even when the runner exits successfully", async () => {
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      const report = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
      if (!report) {throw new Error("Missing report path");}
      fs.writeFileSync(report, reportJson(fixture, [
        { title: "Passing scenario", line: 6, status: "passed" },
        { title: "Example #1", line: 18, status: "interrupted" },
        { title: "Example #2", line: 24, status: "skipped" },
      ]));
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { provider, controller, artifactStore, gateway } = buildProvider(shell);
    if (!(gateway instanceof LegacyArtifactGateway)) {throw new Error("Expected the production gateway");}
    const events: ExecutionEvent[] = [];
    const subscription = gateway.onEvent((event) => events.push(event));
    await provider.discoverTests();
    try {
      await runItem(controller, controller.find(fixture.featurePath)!);
    } finally {
      subscription.dispose();
      provider.dispose();
    }
    expect(events.at(-1)).toMatchObject({ kind: "finished", completion: { state: "partial", failed: 0, passed: 1 } });
    const run = controller.runs.at(-1)!;
    expect(run.outcome.failed).toEqual([]);
    expect(run.outcome.passed).toEqual([`${fixture.featurePath}:4`]);
    expect(run.outcome.skipped).toContain(`${fixture.featurePath}:12`);
    expect(run.outcome.skipped).toContain(fixture.featurePath);
    expect(run.outcome.output.join("")).toContain("1 interrupted");
    expect(artifactStore.latest()).toMatchObject({ state: "partial", results: [
      { outcome: "passed" }, { outcome: "interrupted" }, { outcome: "skipped" },
    ] });
  });

  it("passes the parsed scenario duration to run.passed", async () => {
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      const out = reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }]);
      if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], out);}
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();

    const leaf = controller.find(`${fixture.featurePath}:4`);
    await runItem(controller, leaf!);

    const run = controller.runs.at(-1)!;
    // reportJson stamps duration: 5 on each result; it must reach the VS Code run API.
    expect(run.outcome.durations[`${fixture.featurePath}:4`]).toBe(5);
  });

  it("renders the scenario's step lines in the run summary", async () => {
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
        fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], reportJson(fixture, [{
          title: "Passing scenario",
          line: 6,
          status: "passed",
          steps: [{ title: "Given I am on the test page", duration: 3 }],
        }]));
      }
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();

    await runItem(controller, controller.find(`${fixture.featurePath}:4`)!);

    expect(controller.runs.at(-1)!.outcome.output.join("")).toContain("Given I am on the test page");
  });

  it("reports the synthesized failure guidance once, under the streamed output", async () => {
    // The guidance (bddgen failure, missing-binary hint) never crossed the stream, so the run's
    // output projection carries it; the summary must not print the same line a second time.
    const shell: ShellRunner = async () => ({
      success: false,
      output: "raw streamed tail",
      error: "spawn npx ENOENT",
      returnCode: 1,
      missingExecutable: "npx",
      outputStreamed: true,
    });
    const { controller } = buildProvider(shell);
    const { featurePath } = fixture;
    const featureItem = controller.createTestItem(featurePath, "A feature", { fsPath: featurePath });
    controller.items.add(featureItem);

    await runItem(controller, featureItem);

    const output = controller.runs.at(-1)!.outcome.output.join("\n");
    expect(output.match(/The command "npx" was not found/g)).toHaveLength(1);
    expect(output).not.toContain("raw streamed tail");
  });

  it("publishes a scenario result before the Playwright process finishes", async () => {
    let releaseShell: (() => void) | undefined;
    let signalShellStarted: (() => void) | undefined;
    const shellStarted = new Promise<void>((resolve) => { signalShellStarted = resolve; });
    const shell: ShellRunner = (_cmd, _dir, env) => new Promise((resolve) => {
      const livePath = env?.[LIVE_REPORT_FILE_ENV];
      if (!livePath) {throw new Error("Live report path was not provided");}
      fs.appendFileSync(livePath, passingLiveRecords(fixture));
      releaseShell = () => {
        const reportPath = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
        if (reportPath) {
          fs.writeFileSync(
            reportPath,
            reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }])
          );
        }
        resolve({ success: true, output: "", error: "", returnCode: 0 });
      };
      signalShellStarted?.();
    });
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();

    const feature = controller.find(fixture.featurePath)!;
    const pending = runItem(controller, feature);
    await shellStarted;
    const run = controller.runs.at(-1)!;
    await vi.waitFor(() =>
      expect(run.outcome.passed).toContain(`${fixture.featurePath}:4`)
    );

    expect(run.outcome.ended).toBe(false);
    expect(run.outcome.passed).not.toContain(fixture.featurePath);
    expect(run.outcome.output.join("")).toContain("[1 / 3] Passing scenario: passed");

    releaseShell?.();
    await pending;
    expect(run.outcome.ended).toBe(true);
    expect(run.outcome.passed).toContain(fixture.featurePath);
  });

  it("cancelling mid-run skips the started and not-yet-run items, fails none, and fires no failure event", async () => {
    // Two top-level items. The first item's run cancels the token (user hits Stop); its process is
    // killed (exit 130) but must NOT paint the tree red (it's skipped), and the second, never-run
    // item is skipped too. No failure event reaches the status bar.
    const source = new vscode.CancellationTokenSource();
    let calls = 0;
    const shell: ShellRunner = async () => {
      calls += 1;
      if (calls === 1) {source.cancel();}
      return { success: false, output: "", error: "killed", returnCode: 130 };
    };
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();

    const first = controller.find(`${fixture.featurePath}:4`)!;
    const second = controller.find(`${fixture.featurePath}:12`)!;
    const runProfile = controller.profile("Run")!;
    await runProfile.runHandler(new vscode.TestRunRequest([first, second]), source.token);

    const run = controller.runs.at(-1)!;
    expect(run.outcome.skipped).toContain(`${fixture.featurePath}:4`);
    expect(run.outcome.skipped).toContain(`${fixture.featurePath}:12`);
    expect(run.outcome.failed).toEqual([]);
    expect(run.outcome.ended).toBe(true);
  });

  describe("run-artifact capture (wiring)", () => {
    it("a command-driven executor run during an open batch injects no shard into it", async () => {
      const shell: ShellRunner = async (_cmd, _dir, env) => {
        if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
          fs.writeFileSync(
            env["PLAYWRIGHT_JSON_OUTPUT_NAME"],
            reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }])
          );
        }
        return { success: true, output: "", error: "", returnCode: 0 };
      };
      const { executor, artifactStore } = buildProvider(shell);
      // The Test Explorer opened a batch; a codelens/palette run then fires at the shared seam with
      // no handle. Its parsed results must not land in the open Explorer artifact.
      const batch = artifactStore.beginBatch({ kind: "all-mapped" });
      await executor.runPathFilterWithOutput(fixture.featurePath);
      const sealed = artifactStore.sealBatch(batch, "complete");

      expect(sealed?.shards).toEqual([]);
      expect(sealed?.results).toEqual([]);
      expect(sealed?.state).toBe("complete");
    });

    it("a throwing invocation seals the batch partial through the provider run path", async () => {
      const shell: ShellRunner = async () => { throw new Error("spawn failed"); };
      const { provider, controller, artifactStore } = buildProvider(shell);
      await provider.discoverTests();

      const feature = controller.find(fixture.featurePath)!;
      await runItem(controller, feature);

      const latest = artifactStore.latest();
      expect(latest?.state).toBe("partial");
      expect(latest?.shards).toHaveLength(1);
      expect(latest?.shards[0]?.success).toBe(false);
    });

    it("cancelling the run seals the batch cancelled through the provider run path", async () => {
      const source = new vscode.CancellationTokenSource();
      const shell: ShellRunner = async () => {
        source.cancel();
        return { success: false, output: "", error: "killed", returnCode: 130 };
      };
      const { provider, controller, artifactStore } = buildProvider(shell);
      await provider.discoverTests();

      const leaf = controller.find(`${fixture.featurePath}:4`)!;
      const runProfile = controller.profile("Run")!;
      await runProfile.runHandler(new vscode.TestRunRequest([leaf]), source.token);

      expect(artifactStore.latest()?.state).toBe("cancelled");
    });
  });

  it("leaves a root the stopped run never reached skipped, not failed", async () => {
    let runs = 0;
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      if (!env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      runs += 1;
      if (runs === 1) {
        fs.writeFileSync(
          env["PLAYWRIGHT_JSON_OUTPUT_NAME"],
          reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }])
        );
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      // The second invocation dies before writing anything, which stops the run.
      return { success: false, output: "", error: "worker crashed", returnCode: 1 };
    };
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();
    const scenario = controller.find(`${fixture.featurePath}:4`)!;
    const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}7:Math`)!;

    await controller.profile("Run")!.runHandler(
      new vscode.TestRunRequest([scenario, outline]),
      new vscode.CancellationTokenSource().token
    );

    const run = controller.runs.at(-1)!;
    expect(run.outcome.passed).toContain(`${fixture.featurePath}:4`);
    expect(run.outcome.failed).toEqual([]);
    expect(run.outcome.skipped).toContain(outline.id);
  });


});
