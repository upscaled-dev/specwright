/**
 * Integration tests for the discover → run → status seam, exercised through the REAL provider,
 * parser, organization, and command builder; only the shell (Playwright invocation) and file
 * discovery are faked. This is the layer unit tests couldn't reach: it catches report→tree
 * mapping regressions (a passing scenario showing as skipped, outline examples not mapping, and
 * out-of-scope features running the wrong file).
 */
import { withGeneratedRegistrations } from "./helpers/generated-spec";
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
import type { ScenarioRef } from "../../traceability/scenario-ref";
import type {
  ExecutionGateway,
} from "../../core/run-contracts";
import { LegacyDirectExecutionGateway } from "../../core/execution-gateway";
import { LegacyExecutionDiscovery } from "../../core/legacy-discovery";
import { LegacyArtifactGateway } from "../../ui/legacy-artifact-gateway";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { FakeTestController, FakeTestItem } from "./helpers/fake-test-controller";
import { parseExecutableCommand, runBoundedCommand } from "../../core/bounded-command-runner";
import { quoteExecutableArgument } from "../../utils/shell";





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
    try {
      fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* ignore */ }
  });

  function buildProvider(
    shell: ShellRunner,
    executionGateway?: ExecutionGateway,
    runBddgen = false,
    artifactOwnership: readonly ScenarioRef[] = [],
    options: {
      testFilePattern?: () => string;
      playwrightCommand?: () => string;
      localCapability?: () => boolean;
    } = {}
  ): {
    provider: PlaywrightBddTestProvider;
    controller: FakeTestController;
    executor: TestExecutor;
    artifactStore: RunArtifactStore;
    gateway: ExecutionGateway;
    config: ExtensionConfig;
    discoveryManager: { discoverTestFiles: ReturnType<typeof vi.fn>; clearCache: ReturnType<typeof vi.fn> };
  } {
    const logger = Logger.create();
    const config = ExtensionConfig.create({
      get: <T>(key: string, defaultValue?: T): T | undefined => {
        if (key === "bddgenCommand" && !runBddgen) {return "" as T;}
        if (key === "testFilePattern" && options.testFilePattern) {return options.testFilePattern() as T;}
        if (key === "playwrightCommand" && options.playwrightCommand) {return options.playwrightCommand() as T;}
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
    };
    executor.setContext(context);

    const controller = new FakeTestController();
    const provider = PlaywrightBddTestProvider.create(
      controller as never,
      context,
      undefined,
      () => options.localCapability?.() ?? executionGateway === undefined
    );
    return { provider, controller, executor, artifactStore, gateway, discoveryManager, config };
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

  async function buildLiveReporter(root: string): Promise<string> {
    const reporterPath = path.join(root, "specwright-live-reporter.cjs");
    await (await import("esbuild")).build({
      entryPoints: [path.resolve(__dirname, "../../test-providers/specwright-live-reporter.ts")],
      outfile: reporterPath,
      bundle: true,
      platform: "node",
      format: "cjs",
    });
    return reporterPath;
  }

  it.each(["Scenario", "Example"])("groups populated Examples beneath a %s in the Test Explorer", async (keyword) => {
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Checkout", `  ${keyword}: Pay with <method>`, "    Given a <method> payment",
      "    Examples: Payment methods", "      | method |", "      | cash   |", "      | card   |",
    ].join("\n"));
    const { provider, controller } = buildProvider(vi.fn());

    await provider.discoverTests();

    const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}2:Pay with <method>`);
    expect(outline).toMatchObject({ label: "Scenario Outline: Pay with <method>", range: { start: { line: 1 } } });
    expect(outline?.children.size).toBe(2);
    expect(outline?.children.get(`${fixture.featurePath}:6`)).toMatchObject({
      label: "Pay with cash", uri: { fsPath: fixture.featurePath }, range: { start: { line: 5 } },
    });
    expect(outline?.children.get(`${fixture.featurePath}:7`)).toMatchObject({
      label: "Pay with card", uri: { fsPath: fixture.featurePath }, range: { start: { line: 6 } },
    });
    expect(controller.find(`${fixture.featurePath}:2`)).toBeUndefined();
  });

  it("keeps escaped Examples cells aligned in both Test Explorer discovery paths", async () => {
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Checkout", "  Scenario Outline: Pay", "    Given a <method> payment in <currency>",
      "    Examples:", "      | method | currency | receipt |",
      String.raw`      | gift\|card | AUD | invoice\\receipt\ncopy |`,
    ].join("\n"));
    const { provider, controller } = buildProvider(vi.fn());
    const expected = {
      label: "1: Pay - method: gift|card, currency: AUD, receipt: invoice\\receipt\ncopy",
      uri: { fsPath: fixture.featurePath }, range: { start: { line: 5 } },
    };

    await provider.discoverTests();
    expect(controller.find(`${fixture.featurePath}:6`)).toMatchObject(expected);

    const uri = vscode.Uri.file(fixture.featurePath) as unknown as import("vscode").Uri;
    await provider.addFeatureFileToTestController(uri);
    expect(controller.find(`${fixture.featurePath}:6`)).toMatchObject(expected);
  });

  it("shows literal voucher codes in Examples labels in both Test Explorer discovery paths", async () => {
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Checkout", "  Example: Redeem <code>", "    Given voucher <code>",
      "    Examples: Printed", "      | code |",
      String.raw`      | sale\|$$ | # paper`, String.raw`      | sale\|$& |`,
    ].join("\n"));
    const { provider, controller } = buildProvider(vi.fn());
    const expectVouchers = (): void => {
      const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}2:Redeem <code>`);
      expect(outline?.children.size).toBe(2);
      expect(outline?.children.get(`${fixture.featurePath}:6`)).toMatchObject({
        label: "Redeem sale|$$", uri: { fsPath: fixture.featurePath }, range: { start: { line: 5 } },
      });
      expect(outline?.children.get(`${fixture.featurePath}:7`)).toMatchObject({
        label: "Redeem sale|$&", uri: { fsPath: fixture.featurePath }, range: { start: { line: 6 } },
      });
    };

    await provider.discoverTests();
    expectVouchers();
    const uri = vscode.Uri.file(fixture.featurePath) as unknown as import("vscode").Uri;
    await provider.addFeatureFileToTestController(uri);
    expectVouchers();
  });

  it("keeps Test Explorer row ordinals and source lines when Examples rows have trailing text", async () => {
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Checkout", "  Scenario Outline: Pay", "    Given a <method> payment",
      "    Examples:", "      | method |", "      | cash | # accepted at the counter",
      String.raw`      | gift\|card | # a following \| is escaped`, "      | coins |",
    ].join("\n"));
    const { provider, controller } = buildProvider(vi.fn());

    await provider.discoverTests();

    const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}2:Pay`);
    expect(outline?.children.size).toBe(3);
    for (const [line, label] of [[6, "1: Pay - method: cash"], [7, "2: Pay - method: gift|card"], [8, "3: Pay - method: coins"]] as const) {
      expect(outline?.children.get(`${fixture.featurePath}:${line}`)).toMatchObject({
        label, uri: { fsPath: fixture.featurePath }, range: { start: { line: line - 1 } },
      });
    }
  });

  function outlineProject(): string {
    fs.rmSync(fixture.root, { recursive: true, force: true });
    const root = fs.mkdtempSync(path.join(path.resolve(__dirname, "../../.."), ".specwright-outline-"));
    fixture = {
      root,
      featurePath: path.join(root, "features", "test.feature"),
      genSpecPath: path.join(root, ".features-gen", "features", "test.feature.spec.js"),
    };
    fs.mkdirSync(path.join(root, "features"));
    fs.mkdirSync(path.join(root, "steps"));
    return root;
  }

  it("maps custom Examples, # title-format and examplesTitleFormat titles to their exact outline rows", async () => {
    const root = outlineProject();
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Payments",
      "  Scenario Outline: Checkout",
      '    Given I pay by "<method>"',
      "    Examples: Pay with <method>",
      "      | method |",
      "      | Visa   |",
      "    # title-format: Charge <method>",
      "    Examples:",
      "      | method |",
      "      | Cash   |",
      "    Examples:",
      "      | method |",
      "      | Debit  |",
    ].join("\n"));
    fs.writeFileSync(path.join(root, "steps", "test.steps.ts"), [
      'import { createBdd } from "playwright-bdd";',
      'const { Given } = createBdd();',
      'Given("I pay by {string}", async ({}, method: string) => {',
      '  if (method === "Visa") {throw new Error("Visa declined");}',
      '});',
    ].join("\n"));
    fs.writeFileSync(path.join(root, "playwright.config.ts"), [
      'import { defineConfig } from "@playwright/test";',
      'import { defineBddConfig } from "playwright-bdd";',
      'const testDir = defineBddConfig({ features: "features/*.feature", steps: "steps/*.ts", examplesTitleFormat: "Configured <method>" });',
      'export default defineConfig({ testDir, workers: 1 });',
    ].join("\n"));
    const reporterPath = await buildLiveReporter(root);
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: root } }];
    const logger = Logger.create();
    const shell: ShellRunner = (command, workingDir, extraEnv, signal, onOutput) => runBoundedCommand({
      command, workingDir, logger,
      ...(extraEnv ? { extraEnv: { ...extraEnv, PW_TEST_REPORTER: reporterPath } } : {}),
      ...(signal ? { signal } : {}),
      ...(onOutput ? { onOutput } : {}),
    });
    try {
      const { provider, controller } = buildProvider(shell, undefined, true);
      await provider.discoverTests();
      const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}2:Checkout`);
      expect(outline).toBeTruthy();
      await runItem(controller, outline!);
      const outcome = controller.runs.at(-1)!.outcome;
      const output = outcome.output.join("");
      expect(outcome.failed, output).toContainEqual({
        id: `${fixture.featurePath}:6`, message: expect.stringContaining("Visa declined"),
      });
      expect(outcome.passed).toEqual(expect.arrayContaining([`${fixture.featurePath}:10`, `${fixture.featurePath}:13`]));
      expect(outcome.skipped).toEqual([]);
      expect(output).toMatch(/\[1 \/ 3\].*Visa.*failed/u);
      expect(output).toMatch(/\[2 \/ 3\].*Cash.*passed/u);
      expect(output).toMatch(/\[3 \/ 3\].*Debit.*passed/u);
      for (const title of ["Pay with Visa", "Charge Cash", "Configured Debit"]) {
        expect(output).toContain(title);
      }
    } finally {
      logger.dispose();
    }
  }, 60_000);

  it("finishes a retried outline run and debugs one failing attempt", async () => {
    const root = outlineProject();
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Outline completion",
      "",
      "  Scenario Outline: Add (<a>/<b>) widgets",
      "    Given <a> plus <b>",
      "",
      "    Examples:",
      "      | a | b |",
      "      | 2 | 2 |",
      "      | 3 | 3 |",
    ].join("\n"));
    fs.writeFileSync(path.join(root, "steps", "test.steps.ts"), [
      'import { createBdd } from "playwright-bdd";',
      'import * as fs from "node:fs";',
      "const { Given } = createBdd();",
      'Given("{int} plus {int}", async ({ $testInfo }, a: number, _b: number) => {',
      '  if (a !== 3) {return;}',
      '  if ($testInfo.retry === 0) {throw new Error("retry this row");}',
      `  const started = ${JSON.stringify(path.join(root, "retry-started"))};`,
      `  const release = ${JSON.stringify(path.join(root, "release-retry"))};`,
      '  fs.writeFileSync(started, "ready");',
      '  await new Promise<void>((resolve) => {',
      '    if (fs.existsSync(release)) {resolve(); return;}',
      '    const poll = setInterval(() => {',
      '      if (fs.existsSync(release)) {clearInterval(poll); resolve();}',
      '    }, 10);',
      '  });',
      '});',
    ].join("\n"));
    fs.writeFileSync(path.join(root, "playwright.config.ts"), [
      'import { defineConfig } from "@playwright/test";',
      'import { defineBddConfig } from "playwright-bdd";',
      'const testDir = defineBddConfig({ features: "features/*.feature", steps: "steps/*.ts" });',
      "export default defineConfig({ testDir, workers: 1, retries: 1 });",
    ].join("\n"));
    const reporterPath = await buildLiveReporter(root);
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
      { uri: { fsPath: root } },
    ];

    const commands: Array<{ command: string; success: boolean; output: string; error: string }> = [];
    const logger = Logger.create();
    const shell: ShellRunner = async (command, workingDir, extraEnv, signal, onOutput) => {
      const result = await runBoundedCommand({
        command, workingDir, logger,
        ...(extraEnv ? { extraEnv: { ...extraEnv, PW_TEST_REPORTER: reporterPath } } : {}),
        ...(signal ? { signal } : {}),
        ...(onOutput ? { onOutput } : {}),
      });
      commands.push({ command, success: result.success, output: result.output, error: result.error });
      return result;
    };
    try {
      let playwrightCommand = "npx playwright test";
      const { provider, controller, gateway, executor } = buildProvider(shell, undefined, true, [], {
        playwrightCommand: () => playwrightCommand,
      });
      await provider.discoverTests();
      const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}3:Add (<a>/<b>) widgets`);
      expect(outline, "the named outline is discovered").toBeTruthy();

      const firstToken = new vscode.CancellationTokenSource();
      const first = runItem(controller, outline!, firstToken.token);
      const retryStarted = path.join(root, "retry-started");
      const releaseRetry = path.join(root, "release-retry");
      let stopWaiting = (): void => undefined;
      try {
        const retryReady = new Promise<void>((resolve, reject) => {
          const poll = setInterval(() => {
            if (!fs.existsSync(retryStarted) ||
                !controller.runs.at(-1)?.outcome.output.join("").includes("[2 / 2]")) {return;}
            stopWaiting();
            resolve();
          }, 10);
          const timeout = setTimeout(() => {
            stopWaiting();
            reject(new Error(`retry progress did not arrive: ${JSON.stringify(commands)}`));
          }, 20_000);
          stopWaiting = () => {clearInterval(poll); clearTimeout(timeout);};
        });
        await Promise.race([
          retryReady,
          first.then(() => {throw new Error(`run ended before retry: ${JSON.stringify(commands)}`);}),
        ]);
        expect(controller.runs.at(-1)?.outcome.ended).toBe(false);
        expect(gateway.running).toBe(true);
        expect(commands.map((entry) => entry.success)).toEqual([true]);
        expect(controller.runs.at(-1)?.outcome.output.join(""))
          .toMatch(/\[2 \/ 2\].*failed/u);
      } catch (error) {
        firstToken.cancel();
        throw error;
      } finally {
        stopWaiting();
        fs.writeFileSync(releaseRetry, "go");
        await first;
      }
      expect(commands.map((entry) => entry.success), JSON.stringify(commands)).toEqual([true, true]);
      expect(controller.runs.at(-1)!.outcome.passed).toEqual(expect.arrayContaining([
        `${fixture.featurePath}:8`, `${fixture.featurePath}:9`,
      ]));
      expect(controller.runs.at(-1)!.outcome.ended).toBe(true);
      expect(gateway.running).toBe(false);

      await runItem(controller, outline!);
      expect(commands.map((entry) => entry.success), JSON.stringify(commands)).toEqual([
        true, true, true, true,
      ]);
      expect(controller.runs.at(-1)!.outcome.ended).toBe(true);

      fs.rmSync(retryStarted);
      playwrightCommand = "npx playwright test --retries=2";
      let debugCommand = "";
      let debugResult: Awaited<ReturnType<typeof runBoundedCommand>> | undefined;
      const startDebugging = vi.spyOn(vscode.debug, "startDebugging").mockImplementation(async (_folder, config) => {
        const launch = config as { runtimeExecutable: string; runtimeArgs: string[] };
        debugCommand = [launch.runtimeExecutable, ...launch.runtimeArgs].map(quoteExecutableArgument).join(" ");
        debugResult = await runBoundedCommand({ command: debugCommand, workingDir: root, logger });
        return true;
      });
      try {
        await executor.debugScenario({ filePath: fixture.featurePath, outlineName: "Add (<a>/<b>) widgets" });
      } finally {
        startDebugging.mockRestore();
      }
      expect(debugResult?.success).toBe(false);
      expect(debugCommand).toMatch(/--retries=2.*--retries=0/u);
      expect(`${debugResult?.output}\n${debugResult?.error}`).toContain("Add (3/3) widgets");
      expect(fs.existsSync(retryStarted), "Debug ran a retry").toBe(false);
    } finally {
      logger.dispose();
    }
  }, 60_000);

  it("runs only the selected same-titled outline's rows through installed Playwright", async () => {
    const root = outlineProject();
    fs.writeFileSync(fixture.featurePath, [
      "Feature: Same title",
      "",
      "  Scenario Outline: Record a row <row>",
      '    Given I record "<row>"',
      "",
      "    Examples:",
      "      | row |",
      "      | A1  |",
      "      | A2  |",
      "",
      "  Scenario Outline: Record a row <row>",
      '    Given I record "<row>"',
      "",
      "    Examples:",
      "      | row |",
      "      | B1  |",
      "      | B2  |",
    ].join("\n"));
    const marker = path.join(root, "executed.txt");
    fs.writeFileSync(path.join(root, "steps", "test.steps.ts"), [
      'import { createBdd } from "playwright-bdd";',
      'import * as fs from "node:fs";',
      'const { Given } = createBdd();',
      `Given("I record {string}", async ({}, row: string) => fs.appendFileSync(${JSON.stringify(marker)}, row + "\\n"));`,
    ].join("\n"));
    fs.writeFileSync(path.join(root, "playwright.config.ts"), [
      'import { defineConfig } from "@playwright/test";',
      'import { defineBddConfig } from "playwright-bdd";',
      'const testDir = defineBddConfig({ features: "features/*.feature", steps: "steps/*.ts" });',
      'export default defineConfig({ testDir, workers: 1 });',
    ].join("\n"));
    const reporterPath = await buildLiveReporter(root);
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
      { uri: { fsPath: root } },
    ];

    const commands: Array<{ command: string; success: boolean; output: string; error: string }> = [];
    const logger = Logger.create();
    const shell: ShellRunner = async (command, workingDir, extraEnv, signal, onOutput) => {
      const result = await runBoundedCommand({
        command, workingDir, logger,
        ...(extraEnv ? { extraEnv: { ...extraEnv, PW_TEST_REPORTER: reporterPath } } : {}),
        ...(signal ? { signal } : {}),
        ...(onOutput ? { onOutput } : {}),
      });
      commands.push({ command, success: result.success, output: result.output, error: result.error });
      return result;
    };
    try {
      const { provider, controller, gateway } = buildProvider(shell, undefined, true);
      await provider.discoverTests();
      const selected = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}3:Record a row <row>`);
      expect(selected, "the first outline is discovered").toBeTruthy();

      await runItem(controller, selected!);

      expect(fs.existsSync(marker), JSON.stringify(commands)).toBe(true);
      expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toEqual(["A1", "A2"]);
      expect(controller.runs.at(-1)?.outcome.passed).toEqual(expect.arrayContaining([
        `${fixture.featurePath}:8`, `${fixture.featurePath}:9`,
      ]));
      expect(controller.runs.at(-1)?.outcome.ended).toBe(true);
      expect(gateway.running).toBe(false);
      expect(commands.filter(({ command }) => command === "npx bddgen")).toHaveLength(1);
      expect(commands.some(({ command }) => command.includes("playwright test"))).toBe(true);
      expect(commands.filter(({ command }) => command.includes("playwright test"))).toHaveLength(1);
    } finally {
      logger.dispose();
    }
  }, 60_000);

  it.skipIf(process.env["SPECWRIGHT_BROWSER_OUTLINE_ACCEPTANCE"] !== "1")(
    "finishes a browser-video outline after teardown and admits a second named Run", async () => {
      fs.rmSync(fixture.root, { recursive: true, force: true });
      const root = fs.mkdtempSync(path.join(path.resolve(__dirname, "../../.."), ".specwright-outline-"));
      fixture = {
        root,
        featurePath: path.join(root, "features", "test.feature"),
        genSpecPath: path.join(root, ".features-gen", "features", "test.feature.spec.js"),
      };
      fs.mkdirSync(path.join(root, "features"));
      fs.mkdirSync(path.join(root, "steps"));
      fs.writeFileSync(fixture.featurePath, [
        "Feature: Browser video completion",
        "",
        "  Scenario Outline: Open browser <row>",
        '    Given I open browser row "<row>"',
        '    Then browser row "<row>" is visible',
        "",
        "    Examples:",
        "      | row   |",
        "      | alpha |",
        "      | beta  |",
      ].join("\n"));
      fs.writeFileSync(path.join(root, "steps", "test.steps.ts"), [
        'import { createBdd } from "playwright-bdd";',
        'import { expect } from "@playwright/test";',
        'import * as fs from "node:fs";',
        'const mark = (event: string, row: string) => fs.appendFileSync(process.env.SPECWRIGHT_OUTLINE_EVENTS!, `${Date.now()}:${event}:${row}\\n`);',
        'const { Given, Then, After } = createBdd();',
        'Given("I open browser row {string}", async ({ page }, row: string) => {',
        '  page.on("close", () => mark("page-close", row));',
        '  page.context().on("close", () => mark("context-close", row));',
        '  await page.setContent(`<main>${row}</main>`);',
        '});',
        'Then("browser row {string} is visible", async ({ page }, row: string) => {',
        '  await expect(page.locator("main")).toHaveText(row);',
        '  mark("step-end", row);',
        '});',
        'After(async ({ $testInfo }) => mark("after", $testInfo.title));',
      ].join("\n"));
      const workers = Number(process.env["SPECWRIGHT_OUTLINE_WORKERS"] ?? "2");
      expect([1, 2]).toContain(workers);
      fs.writeFileSync(path.join(root, "playwright.config.ts"), [
        'import { defineConfig } from "@playwright/test";',
        'import { defineBddConfig } from "playwright-bdd";',
        'const testDir = defineBddConfig({ features: "features/*.feature", steps: "steps/*.ts" });',
        `export default defineConfig({ testDir, outputDir: ${JSON.stringify(path.join(root, "test-results"))}, fullyParallel: true, workers: ${workers}, retries: 0, reporter: "list", use: { headless: true, video: "on", channel: process.env.SPECWRIGHT_CHANNEL === "chrome" ? "chrome" : undefined } });`,
      ].join("\n"));
      const reporterPath = await buildLiveReporter(root);
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
        { uri: { fsPath: root } },
      ];
      const events = path.join(root, "provider-events.txt");
      const directEvents = path.join(root, "direct-events.txt");
      const outputDir = path.join(root, "test-results");
      const logDir = process.env["SPECWRIGHT_OUTLINE_LOG_DIR"];
      if (logDir) {fs.mkdirSync(logDir, { recursive: true });}
      const logger = Logger.create();
      const commands: Array<{
        command: string; startedAt: number; endedAt: number; success: boolean;
        signalAtStart: boolean | undefined; signalAtEnd: boolean | undefined;
      }> = [];
      const shell: ShellRunner = async (command, workingDir, extraEnv, signal, onOutput) => {
        const startedAt = Date.now();
        const signalAtStart = signal?.aborted;
        const result = await runBoundedCommand({
          command, workingDir, logger,
          ...(extraEnv ? { extraEnv: {
            ...extraEnv,
            PW_TEST_REPORTER: reporterPath,
            SPECWRIGHT_OUTLINE_EVENTS: events,
          } } : {}),
          ...(signal ? { signal } : {}),
          ...(onOutput ? { onOutput } : {}),
        });
        commands.push({ command, startedAt, endedAt: Date.now(), success: result.success,
          signalAtStart, signalAtEnd: signal?.aborted });
        return result;
      };
      try {
        const { provider, controller, gateway } = buildProvider(shell, undefined, true);
        const createRun = controller.createTestRun.bind(controller);
        let endedAt = 0;
        vi.spyOn(controller, "createTestRun").mockImplementation((request) => {
          const run = createRun(request);
          const end = run.end.bind(run);
          vi.spyOn(run, "end").mockImplementation(() => {end(); endedAt = Date.now();});
          return run;
        });
        await provider.discoverTests();
        const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}3:Open browser <row>`);
        expect(outline, "the browser outline is discovered").toBeTruthy();

        await runItem(controller, outline!);

        const run = controller.runs.at(-1)!;
        const playwrightRun = commands.find(({ command }) => command.includes("playwright test"));
        expect(playwrightRun, "Playwright was launched").toBeTruthy();
        expect(commands).toHaveLength(2);
        const providerEvents = fs.readFileSync(events, "utf8").trim().split("\n");
        for (const event of ["step-end", "after", "page-close", "context-close"]) {
          expect(providerEvents.filter((entry) => entry.includes(`:${event}:`))).toHaveLength(2);
        }
        expect(run.outcome.passed).toEqual(expect.arrayContaining([
          `${fixture.featurePath}:9`, `${fixture.featurePath}:10`,
        ]));
        expect(run.outcome.failed).toEqual([]);
        expect(run.outcome.output.join("")).toContain("Open browser alpha");
        expect(run.outcome.output.join("")).toContain("Open browser beta");
        expect(run.outcome.output.join("")).toContain("2 passed");
        expect(run.outcome.ended).toBe(true);
        expect(endedAt).toBeGreaterThanOrEqual(playwrightRun!.endedAt);
        expect(gateway.running).toBe(false);
        const firstTestRunEndedAt = endedAt;
        const videos = fs.readdirSync(outputDir, { recursive: true }).filter((name): name is string =>
          typeof name === "string" && name.endsWith(".webm"));
        expect(videos).toHaveLength(2);
        for (const video of videos) {
          expect(fs.statSync(path.join(outputDir, video)).size).toBeGreaterThan(0);
        }

        const secondStartedAt = Date.now();
        await runItem(controller, outline!);
        const secondRun = controller.runs.at(-1)!;
        const secondPlaywrightRun = commands.at(-1)!;
        expect(secondPlaywrightRun.command).toContain("playwright test");
        expect(commands).toHaveLength(4);
        expect(commands.filter(({ command }) => command.includes("playwright test")).every(({ signalAtStart, signalAtEnd }) =>
          signalAtStart === false && signalAtEnd === false)).toBe(true);
        expect(secondRun.outcome.passed).toEqual(expect.arrayContaining([
          `${fixture.featurePath}:9`, `${fixture.featurePath}:10`,
        ]));
        expect(secondRun.outcome.output.join("")).toContain("2 passed");
        expect(secondRun.outcome.ended).toBe(true);
        expect(endedAt).toBeGreaterThanOrEqual(secondPlaywrightRun.endedAt);
        expect(gateway.running).toBe(false);
        const secondTestRunEndedAt = endedAt;
        const repeatedEvents = fs.readFileSync(events, "utf8").trim().split("\n");
        for (const event of ["step-end", "after", "page-close", "context-close"]) {
          expect(repeatedEvents.filter((entry) => entry.includes(`:${event}:`))).toHaveLength(4);
        }

        const directStartedAt = Date.now();
        const direct = await runBoundedCommand({
          command: playwrightRun!.command,
          workingDir: root,
          logger,
          signal: new AbortController().signal,
          extraEnv: {
            PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(root, "direct-report.json"),
            PW_TEST_REPORTER: reporterPath,
            SPECWRIGHT_OUTLINE_EVENTS: directEvents,
          },
        });
        const directEndedAt = Date.now();
        expect(direct.success, `${direct.output}\n${direct.error}`).toBe(true);
        expect(fs.readFileSync(directEvents, "utf8").match(/:context-close:/gu)).toHaveLength(2);

        if (logDir) {
          fs.copyFileSync(events, path.join(logDir, "provider-events.txt"));
          fs.copyFileSync(directEvents, path.join(logDir, "direct-events.txt"));
          fs.writeFileSync(path.join(logDir, "provider-output.log"), run.outcome.output.join(""));
          fs.writeFileSync(path.join(logDir, "second-provider-output.log"), secondRun.outcome.output.join(""));
          fs.writeFileSync(path.join(logDir, "direct-output.log"), `${direct.output}\n${direct.error}`);
          fs.writeFileSync(path.join(logDir, "timing.json"), JSON.stringify({
            workers,
            commands,
            firstTestRunEndedAt,
            secondStartedAt,
            secondTestRunEndedAt,
            directStartedAt,
            directEndedAt,
            videos: videos.length,
          }, null, 2));
        }
      } finally {
        logger.dispose();
      }
    }, 90_000
  );

  it("writes one run summary for a multi-root selection", async () => {
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      const out = reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }]);
      if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], out);}
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();
    const first = controller.find(`${fixture.featurePath}:4`)!;
    const second = controller.find(`${fixture.featurePath}:12`)!;

    await controller.profile("Run")!.runHandler(
      new vscode.TestRunRequest([first, second]),
      new vscode.CancellationTokenSource().token
    );

    const summaries = controller.runs.at(-1)!.outcome.output
      .filter((text) => text.includes("1 scenario"));
    expect(summaries).toHaveLength(1);
  });

  it("uses an empty request instead of selecting the whole tree when an external target is undiscovered", () => {
    const shell: ShellRunner = async () => ({
      success: true,
      output: "",
      error: "",
      returnCode: 0,
    });
    const { provider, controller } = buildProvider(shell);

    const session = provider.beginExternalRun(fixture.featurePath);
    const request = controller.runs.at(-1)!.request as vscode.TestRunRequest;
    expect(request.include).toEqual([]);
    session.end();
  });

  it("does not let one target's \"no tests found\" mask another target's empty failure", async () => {
    // Run-wide output: the first target is genuinely out of scope, the second fails outright. The
    // carve-out is only readable as one target's own when the run had exactly one.
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
        fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], JSON.stringify({ suites: [] }));
      }
      return { success: false, output: "", error: "Error: No tests found", returnCode: 1 };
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
    expect(run.outcome.failed.map((entry) => entry.id)).toContain(outline.id);
    expect(run.outcome.skipped).not.toContain(outline.id);
  });

  it("maps outline examples by their .feature line (Example #N → passed/failed)", async () => {
    // The report titles examples "Example #N" with the generated spec line; only the
    // bddFileData line-mapping connects them to the right .feature example row.
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      // bddgen runs first as its own step (no JSON env); succeed so the playwright run proceeds.
      if (!env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      const out = reportJson(fixture, [
        { title: "Example #1", line: 18, status: "passed" },
        { title: "Example #2", line: 24, status: "failed" },
      ]);
      fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], out);
      return { success: false, output: "", error: "", returnCode: 1 };
    };
    const { provider, controller } = buildProvider(shell);
    await provider.discoverTests();

    const ex1 = controller.find(`${fixture.featurePath}:12`);
    const ex2 = controller.find(`${fixture.featurePath}:13`);
    expect(ex1, "example #1 leaf").toBeTruthy();
    expect(ex2, "example #2 leaf").toBeTruthy();

    // Running each example resolves to its own .feature line via bddFileData.
    await runItem(controller, ex1!);
    expect(controller.runs.at(-1)!.outcome.passed).toContain(`${fixture.featurePath}:12`);

    await runItem(controller, ex2!);
    expect(controller.runs.at(-1)!.outcome.failed.map((f) => f.id))
      .toContain(`${fixture.featurePath}:13`);
  });

  it("flags an out-of-scope run (no results attributed) in the Test Results output", async () => {
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      // bddgen step (no JSON env) succeeds; the playwright run then matches nothing; Playwright
      // reports "no tests found" and writes an empty report.
      if (!env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], JSON.stringify({ suites: [] }));
      return { success: false, output: "", error: "Error: No tests found", returnCode: 1 };
    };
    const { provider, controller } = buildProvider(shell, undefined, true);
    await provider.discoverTests();

    const leaf = controller.find(`${fixture.featurePath}:4`);
    await runItem(controller, leaf!);

    const run = controller.runs.at(-1)!;
    const output = run.outcome.output.join("\n");
    expect(output).toContain("No results were attributed to");
    expect(output).toContain("**/*.feature");
  });

  it("scopes the run summary to the target when the report's featurePath differs only by Windows drive-letter case/separators", async () => {
    // The run targets one feature but the report attributes results to it AND another feature.
    // formatRunOutput must scope the summary to the target, comparing through normalizePathKey so a
    // VS Code lowercase-drive backslash path (c:\repo\…) folds onto the report's uppercase-drive
    // forward-slash path (C:/repo/…). A raw === would miss on Windows and render BOTH features.
    const shell: ShellRunner = async (_cmd, _dir, env) => {
      const report = JSON.stringify({
        suites: [{
          title: "Suite",
          specs: [
            {
              title: "Target scenario", file: "a.spec.js", line: 4,
              tests: [{
                annotations: [{ type: "C:/repo/features/a.feature:4" }],
                results: [{ status: "passed", duration: 5, steps: [] }],
              }],
            },
            {
              title: "Other scenario", file: "b.spec.js", line: 7,
              tests: [{
                annotations: [{ type: "C:/repo/features/b.feature:7" }],
                results: [{ status: "passed", duration: 5, steps: [] }],
              }],
            },
          ],
        }],
      });
      if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], report);}
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { controller } = buildProvider(shell);

    // A Windows-style feature item: VS Code lowercase drive + backslashes. No discovery needed;
    // the run path only reads the item's uri/id/label.
    const winPath = "c:\\repo\\features\\a.feature";
    fs.writeFileSync(fixture.genSpecPath,
      fs.readFileSync(fixture.genSpecPath, "utf8").replace("features/test.feature", winPath));
    const featureItem = controller.createTestItem(winPath, "A feature", { fsPath: winPath });
    controller.items.add(featureItem);

    await runItem(controller, featureItem);

    const output = controller.runs.at(-1)!.outcome.output.join("\n");
    expect(output).toContain("Target scenario");
    expect(output).not.toContain("Other scenario");
    // Scoped to one: the tally counts a single scenario, not both.
    expect(output).not.toContain("2 scenarios");
  });

  describe("outline run targets", () => {
    // The spec-line target is resolved against the run's working directory, so the fixture has to be
    // the workspace for a row target to reach bddFileData at all.
    beforeEach(() => {
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
        { uri: { fsPath: fixture.root } },
      ];
    });

    afterEach(() => {
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    });

    function recordingShell(commands: string[]): ShellRunner {
      return async (command, _dir, env) => {
        commands.push(command);
        if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
          fs.writeFileSync(
            env["PLAYWRIGHT_JSON_OUTPUT_NAME"],
            reportJson(fixture, [{ title: "Example #1", line: 18, status: "passed" }])
          );
        }
        return { success: true, output: "", error: "", returnCode: 0 };
      };
    }

    it("targets one example row by its own generated spec line", async () => {
      const commands: string[] = [];
      const warn = vi.spyOn(Logger.prototype, "warn");
      const { provider, controller } = buildProvider(recordingShell(commands));
      await provider.discoverTests();

      await runItem(controller, controller.find(`${fixture.featurePath}:12`)!);

      // pickleLine 12 maps to pwTestLine 18 in the fixture's bddFileData.
      expect(commands.at(-1)).toContain(":18");
      expect(commands.at(-1)).not.toContain("--grep");
      expect(warn.mock.calls.map(String).join("\n")).not.toContain("Could not target example row");
    });

    it("runs a whole outline in one invocation using its exact generated row lines", async () => {
      const commands: string[] = [];
      const warn = vi.spyOn(Logger.prototype, "warn");
      const { provider, controller } = buildProvider(recordingShell(commands));
      await provider.discoverTests();
      const node = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}7:Math`);
      expect(node, "outline node should be discovered").toBeTruthy();

      await runItem(controller, node!);

      expect(commands.at(-1)).toContain(":18");
      expect(commands.at(-1)).toContain(":24");
      expect(commands.at(-1)).not.toContain("--grep");
      expect(commands.filter((command) => command.includes("playwright test"))).toHaveLength(1);
      expect(warn.mock.calls.map(String).join("\n")).not.toContain("Could not target example row");
    });

    it("excludes a separately mapped Examples block from an ordinary Test Explorer outline run", async () => {
      const commands: string[] = [];
      const mappedBlock: ScenarioRef = {
        filePath: fixture.featurePath,
        line: 10,
        name: "Math examples",
        kind: "examplesBlock",
        outlineName: "Math",
      };
      const { provider, controller, artifactStore } = buildProvider(
        recordingShell(commands),
        undefined,
        false,
        [mappedBlock]
      );
      await provider.discoverTests();
      const outline = controller.find(`${fixture.featurePath}${OUTLINE_ID_SEPARATOR}7:Math`)!;

      await runItem(controller, outline);

      expect(commands).toEqual([]);
      expect(artifactStore.latest()).toMatchObject({ state: "partial", results: [] });
      expect(controller.runs.at(-1)?.outcome.output.join(""))
        .toContain("owns no parsed rows");
    });
  });

  describe("scenario outlines whose title contains <placeholders> (substituted report titles)", () => {
    // The user-reported bug: an outline titled with placeholders makes playwright-bdd generate
    // tests titled with the SUBSTITUTED values ("Add (2/2) widgets"), never "Example #N" and
    // never the tree's synthetic example label, so name-based mapping can only go through the
    // row's substitutedName.
    const SUBSTITUTED_FEATURE = [
      "Feature: Sample feature",
      "",
      "  Scenario Outline: Add (<a>/<b>) widgets", // line 3
      "    Given <a> plus <b>",
      "",
      "    Examples:",
      "      | a | b |",
      "      | 2 | 2 |", // line 8 → generated test "Add (2/2) widgets"
      "      | 3 | 3 |", // line 9 → generated test "Add (3/3) widgets"
    ].join("\n");

    beforeEach(() => {
      fs.writeFileSync(fixture.featurePath, SUBSTITUTED_FEATURE);
      (vscode.workspace.fs as { readFile: unknown }).readFile = async (): Promise<Uint8Array> =>
        new TextEncoder().encode(SUBSTITUTED_FEATURE);
      // The run target is resolved from the generated file before the report parser exercises its
      // own path and substituted-title fallbacks. Keep this map aligned with the feature above.
      fs.writeFileSync(
        fixture.genSpecPath,
        withGeneratedRegistrations([
          "// Generated from: features/test.feature",
          "const bddFileData = [ // bdd-data-start",
          '  {"pwTestLine":14,"pickleLine":8},',
          '  {"pwTestLine":20,"pickleLine":9},',
          "]; // bdd-data-end",
        ].join("\n"))
      );
    });

    function substitutedReport(rootDir: string): string {
      return JSON.stringify({
        config: { rootDir, configFile: path.join(fixture.root, "playwright.config.ts") },
        suites: [{
          title: "Sample feature",
          suites: [{
            title: "Add (<a>/<b>) widgets",
            specs: [
              {
                title: "Add (2/2) widgets", file: "features/test.feature.spec.js", line: 14,
                tests: [{ results: [{ status: "passed", duration: 5, steps: [] }] }],
              },
              {
                title: "Add (3/3) widgets", file: "features/test.feature.spec.js", line: 20,
                tests: [{ results: [{ status: "failed", duration: 5, steps: [] }] }],
              },
            ],
          }],
        }],
      });
    }

    function substitutedShell(rootDir: string): ShellRunner {
      return async (_cmd, _dir, env) => {
        if (!env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
          return { success: true, output: "", error: "", returnCode: 0 };
        }
        fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], substitutedReport(rootDir));
        return { success: false, output: "", error: "", returnCode: 1 };
      };
    }

    function outlineItem(controller: FakeTestController): FakeTestItem {
      const item = controller.find(
        `${fixture.featurePath}${OUTLINE_ID_SEPARATOR}3:Add (<a>/<b>) widgets`
      );
      expect(item, "outline item should be discovered").toBeTruthy();
      return item!;
    }

    it("maps the example rows to their real statuses when the report's spec path is unresolvable (the user's environment)", async () => {
      // The user's environment: a custom featuresGenDir / cleaned gen dir means the parser can't
      // read the generated spec, so source resolution fails and each result's featurePath
      // falls back to the relative spec path. Its feature and a unique substituted title still
      // identify the example row even without an exact line.
      const { provider, controller } = buildProvider(
        substitutedShell(path.join(fixture.root, "no-such-gen-dir"))
      );
      await provider.discoverTests();

      await runItem(controller, outlineItem(controller));

      const run = controller.runs.at(-1)!;
      expect(run.outcome.passed).toContain(`${fixture.featurePath}:8`);
      expect(run.outcome.failed.map((f) => f.id)).toContain(`${fixture.featurePath}:9`);
      expect(run.outcome.skipped).not.toContain(`${fixture.featurePath}:8`);
      expect(run.outcome.skipped).not.toContain(`${fixture.featurePath}:9`);
      // Results WERE attributed (by substituted title), so the out-of-scope warning must not fire.
      expect(run.outcome.output.join("\n")).not.toContain("No results were attributed");
    });

    it("still maps by .feature line when the generated spec is resolvable (substituted-name lookups don't interfere)", async () => {
      const { provider, controller } = buildProvider(
        substitutedShell(path.join(fixture.root, ".features-gen"))
      );
      await provider.discoverTests();

      await runItem(controller, outlineItem(controller));

      const run = controller.runs.at(-1)!;
      expect(run.outcome.passed).toContain(`${fixture.featurePath}:8`);
      expect(run.outcome.failed.map((f) => f.id)).toContain(`${fixture.featurePath}:9`);
      expect(run.outcome.output.join("\n")).not.toContain("No results were attributed");
    });
  });


});
