import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";
import { makeFixture, reportJson, type Fixture } from "./helpers/test-provider-fixture";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { parseExecutableCommand } from "../../core/bounded-command-runner";
import { TestExecutor, ShellRunner } from "../../core/test-executor";
import { Logger } from "../../utils/logger";
import { normalizePathKey, PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { LIVE_REPORT_FILE_ENV } from "../../core/live-reporter-protocol";
import { EXECUTION_LIMITS } from "../../core/execution-limits";
import { fileVersion } from "../../traceability/file-version";

interface ShellCall {
  command: string;
  workingDir: string;
  extraEnv?: NodeJS.ProcessEnv | undefined;
}

describe("TestExecutor tagged batch execution", () => {
  let fixture: Fixture;

  beforeEach(() => { fixture = makeFixture(); });
  afterEach(() => { fs.rmSync(fixture.root, { recursive: true, force: true }); });

  it("generates for the exact tag expression and returns the matching report result", async () => {
    const calls: string[] = [];
    const shell: ShellRunner = async (command, _workingDir, env) => {
      calls.push(command);
      if (env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"]) {
        fs.writeFileSync(env["PLAYWRIGHT_JSON_OUTPUT_NAME"], reportJson(fixture, [
          { title: "Passing scenario", line: 6, status: "passed" },
        ]));
      }
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "npx bddgen", workingDirectory: fixture.root }),
      shell
    );

    const result = await executor.runAllTestsWithTagsOutput("@smoke and not @wip");

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("--tags");
    expect(calls[0]).toContain("@smoke and not @wip");
    expect(calls[1]).toContain("playwright test");
    expect(result.success).toBe(true);
    expect(result.scenarioResults).toMatchObject({ [`${normalizePathKey(fixture.featurePath)}:4`]: "passed" });
  });

  it.each(["", "SyntaxError in checkout.steps.ts"])("surfaces a generator failure with stderr %j and runs no tests", async (stderr) => {
    const calls: string[] = [];
    const streamed: string[] = [];
    const shell: ShellRunner = async (command, _workingDir, _env, _signal, onOutput) => {
      calls.push(command);
      onOutput?.("stderr", "SyntaxError in checkout.steps.ts");
      return {
        success: false, output: "SyntaxError in checkout.steps.ts", error: stderr, returnCode: 1,
        outputStreamed: true,
      };
    };
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "npx bddgen", workingDirectory: fixture.root }),
      shell
    );

    const result = await executor.runAllTestsWithTagsOutput("@smoke", undefined, undefined, {
      onOutput: (_stream, chunk) => streamed.push(chunk),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("--tags");
    expect(result.infrastructureFailure).toContain("SyntaxError in checkout.steps.ts");
    expect(result.outputStreamed).toBe(true);
    expect(streamed).toEqual(["SyntaxError in checkout.steps.ts"]);
  });

  it("returns cancellation while generation is stopping and never starts Playwright", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      controller.abort(new Error("Stop tagged run"));
      return { success: false, output: "Generating steps", error: "terminated", returnCode: 1 };
    };
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "npx bddgen", workingDirectory: fixture.root }),
      shell
    );

    const result = await executor.runAllTestsWithTagsOutput("@smoke", controller.signal);

    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ success: false, error: "Cancelled" });
  });

  it.each(["suite", "tag", "path"] as const)("records one failed bddgen shard for a %s run", async (scope) => {
    const shell = vi.fn<ShellRunner>().mockResolvedValue({
      success: false, output: "", error: "Missing steps in the payment feature", returnCode: 17,
    });
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "npx bddgen", workingDirectory: fixture.root }), shell
    );
    const contributeShard = vi.fn();
    executor.registerArtifactSink(12, { contributeShard });
    const runs = {
      suite: () => executor.runSuiteWithOutput(undefined, 12),
      tag: () => executor.runAllTestsWithTagsOutput("@payment", undefined, 12),
      path: () => executor.runPathFilterWithOutput(fixture.featurePath, undefined, 12),
    };

    const result = await runs[scope]();

    expect(shell).toHaveBeenCalledOnce();
    expect(result.infrastructureFailure).toBe("bddgen failed (exit code 17): Missing steps in the payment feature");
    expect(contributeShard).toHaveBeenCalledExactlyOnceWith(12, expect.objectContaining({
      command: scope === "tag" ? 'npx bddgen --tags "@payment"' : "npx bddgen",
      success: false,
      exitCode: 17,
      details: [],
    }));
  });

  it("preserves configured reporters while still parsing the JSON report they write", async () => {
    const config = makeConfig({ bddgenCommand: "", workingDirectory: fixture.root });
    vi.spyOn(config, "useConfigReporters", "get").mockReturnValue(true);
    const commands: string[] = [];
    const shell: ShellRunner = async (command, _workingDir, env) => {
      commands.push(command);
      fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson(fixture, [
        { title: "Passing scenario", line: 6, status: "passed" },
      ]));
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(config, shell);

    const result = await executor.runSuiteWithOutput();

    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain("--reporter");
    expect(result.scenarioResults).toMatchObject({ [`${normalizePathKey(fixture.featurePath)}:4`]: "passed" });
  });

  it("explains a missing JSON report when the project owns its reporter configuration", async () => {
    const config = makeConfig({ bddgenCommand: "", workingDirectory: fixture.root });
    vi.spyOn(config, "useConfigReporters", "get").mockReturnValue(true);
    const warning = vi.spyOn(Logger.prototype, "warn");
    const { executor } = makeExecutor(config, async () => ({
      success: true, output: "Playwright finished", error: "", returnCode: 0,
    }));

    try {
      const result = await executor.runSuiteWithOutput();
      expect(result.scenarioDetails).toEqual([]);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(
        "useConfigReporters is on but no JSON report was produced"
      ));
    } finally {
      warning.mockRestore();
    }
  });

  it("keeps configured reporters for an exact scenario run as well", async () => {
    const config = makeConfig({ bddgenCommand: "", workingDirectory: fixture.root });
    vi.spyOn(config, "useConfigReporters", "get").mockReturnValue(true);
    const commands: string[] = [];
    const shell: ShellRunner = async (command, _workingDir, env) => {
      commands.push(command);
      fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson(fixture, [
        { title: "Passing scenario", line: 6, status: "passed" },
      ]));
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(config, shell);

    const result = await executor.runScenarioWithOutput({
      filePath: fixture.featurePath,
      lineNumber: 4,
      scenarioName: "Passing scenario",
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain("--reporter");
    expect(commands[0]).toContain(":6");
    expect(result.scenarioResults).toMatchObject({ [`${normalizePathKey(fixture.featurePath)}:4`]: "passed" });
  });

  it("applies and releases the requested worker count across suite runs", async () => {
    const commands: string[] = [];
    const shell: ShellRunner = async (command, _workingDir, env) => {
      commands.push(command);
      fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, JSON.stringify({ suites: [] }));
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "", workingDirectory: fixture.root }),
      shell
    );

    executor.setForceParallel(true, 3);
    await executor.runSuiteWithOutput();
    executor.setForceParallel(false);
    await executor.runSuiteWithOutput();

    expect(commands[0]).toContain("--workers=3");
    expect(commands[1]).not.toContain("--workers=");
  });
});


describe("TestExecutor temporary report lifetime", () => {
  let fixture: Fixture;

  beforeEach(() => {fixture = makeFixture();});
  afterEach(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

  type Mode = "normal" | "scenario";
  type Outcome = "success" | "runner failure" | "spawn failure" | "cancellation" | "parse failure";

  const cases: Array<[Mode, Outcome]> = [
    ["normal", "success"],
    ["normal", "runner failure"],
    ["normal", "spawn failure"],
    ["normal", "cancellation"],
    ["normal", "parse failure"],
    ["scenario", "success"],
    ["scenario", "runner failure"],
    ["scenario", "spawn failure"],
    ["scenario", "cancellation"],
    ["scenario", "parse failure"],
  ];

  it.each(cases)("removes the %s report directory after %s", async (mode, outcome) => {
    let jsonPath: string | undefined;
    let livePath: string | undefined;
    const controller = new AbortController();
    const shell: ShellRunner = async (_command, _workingDir, env) => {
      jsonPath = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
      livePath = env?.[LIVE_REPORT_FILE_ENV];
      if (outcome === "cancellation") {controller.abort();}
      if (outcome === "spawn failure") {
        throw new Error("spawn failed");
      }
      if (jsonPath !== undefined) {
        const report = outcome === "success" || outcome === "cancellation"
          ? reportJson(fixture, [{ title: "Passing scenario", line: 6, status: "passed" }])
          : outcome === "parse failure" ? "{broken" : JSON.stringify({ suites: [] });
        fs.writeFileSync(jsonPath, report);
      }
      return outcome === "runner failure"
        ? { success: false, output: "", error: "runner failed", returnCode: 1 }
        : { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", workingDirectory: fixture.root }), shell);
    const options = { filePath: fixture.featurePath, signal: controller.signal, progress: {} };

    const result = mode === "normal"
      ? await executor.runPathFilterWithOutput(options.filePath, options.signal, undefined, options.progress)
      : await executor.runScenarioWithOutput(options);

    expect(jsonPath).toBeDefined();
    expect(livePath).toBeDefined();
    expect(nodePath.dirname(jsonPath!)).toBe(nodePath.dirname(livePath!));
    expect(fs.existsSync(nodePath.dirname(jsonPath!))).toBe(false);
    if (outcome === "success") {
      expect(result.scenarioDetails).toMatchObject([
        { scenarioName: "Passing scenario", lineNumber: 4, status: "passed", durationMs: 5 },
      ]);
    } else if (outcome === "spawn failure") {
      expect(result.error).toContain("spawn failed");
    } else if (outcome === "cancellation") {
      expect(result.error).toBe("Cancelled");
      expect(result.scenarioDetails).toBeUndefined();
    } else if (outcome === "runner failure") {
      expect(result.error).toBe("runner failed");
    }
  });

  it("keeps a live case when an oversized report fails optional enrichment", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "oversized-live-report-"));
    const featurePath = nodePath.join(root, "features", "x.feature");
    const specPath = nodePath.join(root, ".features-gen", "x.feature.spec.js");
    fs.mkdirSync(nodePath.dirname(specPath), { recursive: true });
    fs.writeFileSync(specPath, [
      `// Generated from: ${featurePath}`,
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":7,"pickleLine":4,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    const shell: ShellRunner = async (_command, _workingDir, env) => {
      const jsonPath = env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"];
      const livePath = env?.[LIVE_REPORT_FILE_ENV];
      if (jsonPath && livePath) {
        fs.appendFileSync(livePath, [
          JSON.stringify({
            kind: "run-begin",
            rootDir: nodePath.dirname(specPath),
            configFile: nodePath.join(root, "playwright.config.ts"),
            total: 1,
          }),
          JSON.stringify({
            kind: "test-end",
            file: specPath,
            line: 7,
            title: "Completed first",
            titlePath: ["chromium", "x.feature.spec.js", "Feature", "Completed first"],
            status: "passed",
            durationMs: 4,
            retry: 0,
            retries: 0,
            expectedStatus: "passed",
            projectName: "chromium",
            completed: 1,
            total: 1,
          }),
          "",
        ].join("\n"));
        fs.writeFileSync(jsonPath, "");
        fs.truncateSync(jsonPath, EXECUTION_LIMITS.reportBytesPerRun + 1);
      }
      return { success: false, output: "", error: "process exited 1", returnCode: 1 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", workingDirectory: root }), shell);

    const result = await executor.runPathFilterWithOutput(featurePath, undefined, undefined, {});

    expect(result).toMatchObject({
      success: false,
      error:
        `Playwright JSON report exceeds the ${EXECUTION_LIMITS.reportBytesPerRun}-byte limit ` +
        `(received ${EXECUTION_LIMITS.reportBytesPerRun + 1} bytes).`,
      infrastructureFailure:
        `Playwright JSON report exceeds the ${EXECUTION_LIMITS.reportBytesPerRun}-byte limit ` +
        `(received ${EXECUTION_LIMITS.reportBytesPerRun + 1} bytes).`,
      scenarioDetails: [expect.objectContaining({
        featurePath,
        lineNumber: 4,
        status: "passed",
      })],
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("forwards run cancellation to an admitted report parse", async () => {
    const logger = Logger.create();
    const parser = PlaywrightJsonParser.create(logger);
    const controller = new AbortController();
    let parsedWith: AbortSignal | undefined;
    let admitParse: (() => void) | undefined;
    const parseAdmitted = new Promise<void>((resolve) => {admitParse = resolve;});
    vi.spyOn(parser, "inspectFromFileAsync").mockImplementation(async (_path, signal) => {
      parsedWith = signal;
      admitParse?.();
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const shell: ShellRunner = async (_command, _workingDir, env) => {
      fs.writeFileSync(env?.["PLAYWRIGHT_JSON_OUTPUT_NAME"] ?? "", "{}");
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", workingDirectory: fixture.root }), shell, {
      playwrightJsonParser: parser,
    });

    const running = executor.runPathFilterWithOutput(fixture.featurePath, controller.signal);
    await parseAdmitted;
    controller.abort(new Error("stop parsing"));

    await expect(running).resolves.toMatchObject({ success: false, error: "Cancelled" });
    expect(parsedWith).toBe(controller.signal);
  });

  it("uses the final report when an uncancelled run proves a surviving group", async () => {
    const failure = "Process group survived termination.";
    const lease = { kind: "posix-group", pgid: 42, failure } as const;
    const shell: ShellRunner = async (_command, _workingDir, env) => {
      fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson(fixture, [
        { title: "Reported only in final JSON", line: 6, status: "passed" },
      ]));
      return {
        success: false, output: "", error: failure, returnCode: 1,
        terminationFailure: failure, terminationLease: lease,
      };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", workingDirectory: fixture.root }), shell);

    await expect(executor.runSuiteWithOutput()).resolves.toMatchObject({
      success: false,
      infrastructureFailure: failure,
      terminationLease: lease,
      scenarioDetails: [{ scenarioName: "Reported only in final JSON", lineNumber: 4, status: "passed" }],
    });
  });
});

describe("TestExecutor preRunCommand", () => {
  let calls: ShellCall[];
  let recordingShell: ShellRunner;

  beforeEach(() => {
    calls = [];
    recordingShell = async (command, workingDir, extraEnv) => {
      calls.push({ command, workingDir, ...(extraEnv ? { extraEnv } : {}) });
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
  });

  it("cancels during a failed pre-run command before launching generation or Playwright", async () => {
    const controller = new AbortController();
    const invoked: string[] = [];
    const shell: ShellRunner = async (command) => {
      invoked.push(command);
      controller.abort(new Error("Stop preparation"));
      return { success: false, output: "Preparing fixtures", error: "terminated", returnCode: 1 };
    };
    const { executor } = makeExecutor(
      makeConfig({ preRunCommand: "prepare fixtures", bddgenCommand: "npx bddgen" }),
      shell
    );

    const result = await executor.runSuiteWithOutput(controller.signal);

    expect(invoked).toEqual(["prepare fixtures"]);
    expect(result).toMatchObject({ success: false, error: "Cancelled" });
  });

  it("does not exec a pre-run command when the setting is empty", async () => {
    // bddgen disabled so this stays focused on pre-run sequencing (bddgen-first is covered separately).
    const config = makeConfig({ preRunCommand: "", bddgenCommand: "" });
    const { executor } = makeExecutor(config, recordingShell);

    await executor.runScenarioWithOutput({ filePath: "/tmp/x.feature", lineNumber: 1 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toContain("--reporter=list,json");
  });

  it("execs the configured pre-run command before the playwright run", async () => {
    const config = makeConfig({ preRunCommand: "npm run build:fixtures", bddgenCommand: "" });
    const { executor } = makeExecutor(config, recordingShell);

    await executor.runScenarioWithOutput({ filePath: "/tmp/x.feature", lineNumber: 1 });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.command).toBe("npm run build:fixtures");
    expect(calls[1]!.command).toContain("--reporter=list,json");
  });

  it("aborts the test run when the pre-run command exits non-zero", async () => {
    const preRunCommand = "echo preparing && false";
    const config = makeConfig({ preRunCommand });
    const failingShell: ShellRunner = async (command, workingDir, extraEnv) => {
      calls.push({ command, workingDir, ...(extraEnv ? { extraEnv } : {}) });
      if (command === preRunCommand) {
        return { success: false, output: "", error: "boom", returnCode: 17 };
      }
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const contributeShard = vi.fn();
    const runArtifactStore: Parameters<TestExecutor["registerArtifactSink"]>[1] = { contributeShard };
    const { executor } = makeExecutor(config, failingShell);
    const sink = executor.registerArtifactSink(5, runArtifactStore);
    const scenario = { filePath: "/tmp/x.feature", line: 1, name: "S", kind: "scenario" as const };

    const result = await executor.runScenarioWithOutput(
      { filePath: "/tmp/x.feature", lineNumber: 1, artifactBatch: 5 },
      { scenario, resultLines: [1] }
    );
    sink.dispose();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe(preRunCommand);
    expect(result.success).toBe(false);
    expect(result.error).toContain("preRunCommand");
    expect(result.error).toContain("17");
    expect(contributeShard).toHaveBeenCalledOnce();
    expect(contributeShard).toHaveBeenCalledWith(5, expect.objectContaining({
      success: false,
      details: [],
      invocation: scenario,
    }));
  });

  it("continues to playwright when the pre-run command exits zero", async () => {
    const config = makeConfig({ preRunCommand: "echo ok", bddgenCommand: "" });
    const { executor } = makeExecutor(config, recordingShell);

    await executor.runScenarioWithOutput({ filePath: "/tmp/x.feature", lineNumber: 1 });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.command).toBe("echo ok");
    expect(calls[1]!.command).toContain("--reporter=list,json");
  });
});

describe("TestExecutor runScenarioWithOutput bddgen-first", () => {
  let calls: Array<{ command: string }>;
  let recordingShell: ShellRunner;

  beforeEach(() => {
    calls = [];
    recordingShell = async (command) => {
      calls.push({ command });
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
  });

  it("runs bddgen as its own step before playwright, so the spec line map is fresh", async () => {
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "npx bddgen" }), recordingShell);

    await executor.runScenarioWithOutput({ filePath: "/tmp/x.feature", lineNumber: 5 });

    // Two separate shell calls (not one `bddgen && playwright` chain): bddgen, then playwright.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.command).toBe("npx bddgen");
    expect(calls[1]!.command).not.toContain("bddgen");
    expect(calls[1]!.command).toContain("--reporter=list,json");
  });

  it("aborts before playwright and reports failure when bddgen fails", async () => {
    const failingBddgen: ShellRunner = async (command) => {
      calls.push({ command });
      if (command === "npx bddgen") {
        return { success: false, output: "Missing step definitions", error: "", returnCode: 1 };
      }
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const contributeShard = vi.fn();
    const runArtifactStore: Parameters<TestExecutor["registerArtifactSink"]>[1] = { contributeShard };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "npx bddgen" }), failingBddgen);
    const sink = executor.registerArtifactSink(7, runArtifactStore);
    const target = {
      scenario: { filePath: "/tmp/x.feature", line: 5, name: "S", kind: "scenario" as const },
      resultLines: [5],
    };

    const result = await executor.runScenarioWithOutput(
      { filePath: "/tmp/x.feature", lineNumber: 5, artifactBatch: 7 },
      target
    );
    sink.dispose();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("npx bddgen");
    expect(result.success).toBe(false);
    expect(result.error).toContain("bddgen failed");
    expect(contributeShard).toHaveBeenCalledOnce();
    expect(contributeShard).toHaveBeenCalledWith(7, expect.objectContaining({
      success: false,
      details: [],
      invocation: target.scenario,
    }));
  });

  it("returns a generation infrastructure failure when bddgen cannot start", async () => {
    const shell: ShellRunner = async (command) => {
      calls.push({ command });
      throw new Error("spawn denied");
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "npx bddgen" }), shell);

    const result = await executor.runScenarioWithOutput({ filePath: "/tmp/x.feature", lineNumber: 5 });

    expect(calls.map(({ command }) => command)).toEqual(["npx bddgen"]);
    expect(result.success).toBe(false);
    expect(result.infrastructureFailure).toContain("spawn denied");
  });

  it("returns cancellation when bddgen throws after the run was stopped", async () => {
    const controller = new AbortController();
    const shell: ShellRunner = async (command) => {
      calls.push({ command });
      controller.abort();
      throw new Error("process closed during cancellation");
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "npx bddgen" }), shell);

    const result = await executor.runScenarioWithOutput({
      filePath: "/tmp/x.feature", lineNumber: 5, signal: controller.signal,
    });

    expect(calls.map(({ command }) => command)).toEqual(["npx bddgen"]);
    expect(result.error).toBe("Cancelled");
    expect(result.infrastructureFailure).toBeUndefined();
  });

  it("skips code generation when the run does not need an exact generated target", async () => {
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell);

    await executor.runScenarioWithOutput({ filePath: "/tmp/x.feature", lineNumber: 5 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toContain("--reporter=list,json");
  });

  it("does not widen a tagged scenario when no generator has produced an exact line map", async () => {
    const expression = "@smoke and not (@wip or @slow)";
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell);

    const result = await executor.runScenarioWithOutput({
      filePath: "/tmp/x.feature",
      lineNumber: 5,
      scenarioName: "A",
      tags: expression,
    });

    expect(calls).toHaveLength(0);
    expect(result.infrastructureFailure).toContain("No broader target was executed");
  });

  // The parse-miss shape: a stale ref keeps its name but loses its line. A name grep for it would
  // search the whole suite, so the run must refuse instead.
  it("fails a plain scenario with no resolvable line instead of a suite-wide name grep", async () => {
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell);

    const result = await executor.runScenarioWithOutput({
      filePath: "/tmp/x.feature",
      lineNumber: 0,
      scenarioName: "A",
    });

    expect(calls).toHaveLength(0);
    expect(result.infrastructureFailure).toContain("No broader target was executed");
  });

  it("keeps a whole-outline run on its title grep, scoped to its own generated spec", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "delegated-outline-"));
    const featurePath = nodePath.join(root, "x.feature");
    const specPath = nodePath.join(root, ".features-gen", "x.feature.spec.js");
    const calls: ShellCall[] = [];
    fs.mkdirSync(nodePath.dirname(specPath), { recursive: true });
    fs.writeFileSync(specPath, "// Generated from: x.feature");
    const shell: ShellRunner = async (command, workingDir) => {
      calls.push({ command, workingDir });
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "", workingDirectory: root }),
      shell
    );

    await executor.runScenarioWithOutput({
      filePath: featurePath,
      outlineName: "Divide",
    });

    expect(calls).toHaveLength(1);
    // Every row of THIS outline runs, and only in this feature's spec: the positional filter pins
    // the grep to the generated file, so a same-titled outline elsewhere cannot join.
    expect(calls[0]!.command).toContain("--grep");
    expect(calls[0]!.command).toContain(".features-gen");
    const { args } = parseExecutableCommand(calls[0]!.command);
    const selector = args[args.indexOf("test") + 1]!;
    expect(selector).toMatch(/^\/.*\/$/);
    const filter = new RegExp(selector.slice(1, -1));
    expect(filter.test(specPath)).toBe(true);
    expect(filter.test(`${specPath}.backup.js`)).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("requires generation for verification even when a stale spec has a matching line", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "verify-exact-target-"));
    const featurePath = nodePath.join(root, "checkout.feature");
    const specPath = nodePath.join(root, ".features-gen", "checkout.feature.spec.js");
    try {
      fs.writeFileSync(featurePath, [
        "Feature: Checkout", "@SW_CASE_pay-card", "Scenario Outline: Pay with <card>", "  Given I enter <card>",
        "  Examples:", "    | card | sw_example_id |", "    | Visa | visa |", "    | Amex | amex |",
      ].join("\n"));
      const sourceVersion = fileVersion(fs.lstatSync(featurePath, { bigint: true }));
      fs.mkdirSync(nodePath.dirname(specPath), { recursive: true });
      fs.writeFileSync(specPath, [
        "// Generated from: checkout.feature", 'test("Pay with Amex", () => {});', 'test("Pay with Visa", () => {});',
        "const bddFileData = [ // bdd-data-start",
        '  {"pwTestLine":2,"pickleLine":7,"steps":[]},',
        '  {"pwTestLine":3,"pickleLine":8,"steps":[]},',
        "]; // bdd-data-end",
      ].join("\n"));
      const shell = vi.fn<ShellRunner>();
      const { executor } = makeExecutor(makeConfig({
        bddgenCommand: "", preRunCommand: "prepare fixtures", workingDirectory: root,
      }), shell);
      const result = await executor.runScenarioWithOutput({
        filePath: featurePath, outlineName: "Pay with <card>", sourceLineTargets: [7], sourceVersion,
      });
      expect(result.infrastructureFailure).toContain("Verify fix requires test generation for this run");
      expect(shell).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a changed verification source before either fixture preparation or generation", async () => {
    const fixture = makeFixture();
    try {
      const sourceVersion = fileVersion(fs.lstatSync(fixture.featurePath, { bigint: true }));
      fs.appendFileSync(fixture.featurePath, "\n# Source changed during verification setup\n");
      const shell = vi.fn<ShellRunner>();
      const { executor } = makeExecutor(makeConfig({
        bddgenCommand: "npx bddgen", preRunCommand: "prepare fixtures", workingDirectory: fixture.root,
      }), shell);
      await expect(executor.runScenarioWithOutput({
        filePath: fixture.featurePath, scenarioName: "Pay with Visa", sourceLineTargets: [4], sourceVersion,
      })).resolves.toMatchObject({ infrastructureFailure: expect.stringContaining("feature changed") });
      expect(shell).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("refuses a whole-outline run whose feature cannot map to a generated spec", async () => {
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "", workingDirectory: "/tmp/elsewhere" }),
      recordingShell
    );

    const result = await executor.runScenarioWithOutput({
      filePath: "/tmp/x.feature",
      outlineName: "Divide",
    });

    expect(calls).toHaveLength(0);
    expect(result.infrastructureFailure).toContain("No broader target was executed");
  });

  it("uses the missing-generation diagnosis when bddgen produces no whole-outline spec", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "outline-empty-bddgen-"));
    const featurePath = nodePath.join(root, "features/a.feature");
    const shell: ShellRunner = async () => ({
      success: true,
      output: "",
      error: "",
      returnCode: 0,
    });
    const { executor } = makeExecutor(
      makeConfig({ bddgenCommand: "npx bddgen", workingDirectory: root }),
      shell
    );

    const result = await executor.runScenarioWithOutput({
      filePath: featurePath,
      outlineName: "Divide",
    });

    expect(result.infrastructureFailure).toContain(`Could not find generated specs for ${featurePath} after bddgen`);
    expect(result.infrastructureFailure).toContain("featuresGenDir");
    expect(result.infrastructureFailure).toContain("No broader target was executed");
    fs.rmSync(root, { recursive: true, force: true });
  });
});
