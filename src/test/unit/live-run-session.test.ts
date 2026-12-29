import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LiveReporterRecord, LiveTestEndRecord } from "../../core/live-reporter-protocol";
import { LIVE_REPORT_FILE_ENV } from "../../core/live-reporter-protocol";
import { DetailBudget } from "../../core/execution-limits";
import { LegacyDirectExecutionGateway } from "../../core/execution-gateway";
import { startExecution, type ExecutionCaseResult } from "../../core/run-contracts";
import { FeatureParser } from "../../parsers/feature-parser";
import { Logger } from "../../utils/logger";
import { normalizePathKey } from "../../utils/path-keys";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import { openLiveRunSession, type LiveRunHandle } from "../../core/live-run-session";
import type { ScenarioResult } from "../../utils/playwright-json-parser";
import type { RunProgress } from "../../core/run-progress";
import type { FullConfig, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import SpecwrightLiveReporter from "../../test-providers/specwright-live-reporter";
import type { RunOutputResult, ShellRunner, TestExecutor } from "../../core/test-executor";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";

describe("openLiveRunSession", () => {
  let root: string;
  let specPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "live-run-session-"));
    specPath = path.join(root, ".features-gen", "sample.feature.spec.js");
    fs.mkdirSync(path.dirname(specPath), { recursive: true });
    fs.writeFileSync(specPath, [
      "// Generated from: features/sample.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":7,"pickleLine":4,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("disables optional live reporting when its destination directory has disappeared", () => {
    const errors: Error[] = [];
    const result = openLiveRunSession({
      liveReportPath: path.join(root, "removed", "live.jsonl"), reporterPath: "/extension/reporter.js", progress: {},
      onError: (error) => errors.push(error),
    });
    expect(result).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "ENOENT" });
  });

  it("carries real reporter retry and end boundaries while optional stage consumers throw", async () => {
    const controller = new AbortController();
    const stages: RunProgress[] = [];
    const results: ScenarioResult[] = [];
    const errors: Error[] = [];
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"), reporterPath: "/extension/reporter.js",
      signal: controller.signal,
      progress: {
        onProgress: (progress) => {stages.push(progress); throw new Error("closed progress UI");},
        onTestEnd: (result) => results.push(result),
      },
      onError: (error) => errors.push(error),
    });
    expect(handle).toBeDefined();
    const previous = process.env[LIVE_REPORT_FILE_ENV];
    process.env[LIVE_REPORT_FILE_ENV] = handle!.env[LIVE_REPORT_FILE_ENV];
    try {
      const reporter = new SpecwrightLiveReporter();
      const test = {
        id: "row", title: "First title", titlePath: () => ["Sample", "First title"],
        location: { file: specPath, line: 7, column: 1 }, retries: 1, expectedStatus: "passed",
        parent: { project: () => ({ name: "chromium" }) },
      } as unknown as TestCase;
      reporter.onBegin({ rootDir: root, configFile: path.join(root, "playwright.config.ts") } as FullConfig,
        { allTests: () => [test] } as Suite);
      reporter.onTestEnd(test, { status: "failed", retry: 0, duration: 1 } as TestResult);
      reporter.onTestBegin(test, { status: "passed", retry: 1, duration: 0 } as TestResult);
      await vi.waitFor(() => expect(stages.at(-1)).toMatchObject({ phase: "running", completed: 1, total: 1, retrying: 1 }));
      reporter.onTestEnd(test, { status: "passed", retry: 1, duration: 2 } as TestResult);
      await vi.waitFor(() => expect(results.at(-1)?.status).toBe("passed"));
      expect(stages.some((stage) => stage.phase === "finishing")).toBe(false);
      reporter.onEnd();
      await vi.waitFor(() => expect(stages.at(-1)).toEqual({ phase: "finishing" }));
      expect(handle!.recoverResults([])).toMatchObject([{ status: "passed", attempts: 2 }]);
      const stagesBeforeAbort = stages.length;
      const resultsBeforeAbort = results.length;
      controller.abort();
      reporter.onBegin({ rootDir: root, configFile: path.join(root, "playwright.config.ts") } as FullConfig,
        { allTests: () => [test] } as Suite);
      reporter.onTestBegin(test, { status: "passed", retry: 1, duration: 0 } as TestResult);
      reporter.onTestEnd(test, { status: "passed", retry: 1, duration: 3 } as TestResult);
      reporter.onEnd();
      handle!.stream.finish();
      expect(stages).toHaveLength(stagesBeforeAbort);
      expect(results).toHaveLength(resultsBeforeAbort);
      expect(handle!.recoverResults([])).toMatchObject([{ status: "passed", durationMs: 3 }]);
      expect(errors).toEqual([]);
    } finally {
      if (previous === undefined) {delete process.env[LIVE_REPORT_FILE_ENV];}
      else {process.env[LIVE_REPORT_FILE_ENV] = previous;}
      handle!.stream.finish();
    }
  });

  interface ReportedTest { file: string; line: number; title: string; project: string; outlineName?: string }
  interface ReportedFinalTest extends ReportedTest { finalStatus?: "passed" | "failed" }
  type ReportedAttempt = readonly [test: ReportedTest, status: "passed" | "failed", retry: number, message?: string];

  /** One executor run whose shell drives the real reporter, then is cancelled or leaves a final report. */
  function reportedRun(
    attempts: readonly ReportedAttempt[],
    final?: { readonly tests: readonly ReportedFinalTest[]; readonly globalError?: string },
    afterAttempt?: (attempt: ReportedAttempt) => Promise<void>
  ) {
    fs.writeFileSync(path.join(root, "playwright.config.ts"), "export default {};");
    const config = { rootDir: root, configFile: path.join(root, "playwright.config.ts") };
    const controller = new AbortController();
    const shell: ShellRunner = async (_command, _workingDir, extraEnv) => {
      vi.stubEnv(LIVE_REPORT_FILE_ENV, extraEnv?.[LIVE_REPORT_FILE_ENV]);
      const reporter = new SpecwrightLiveReporter();
      const cases = new Map([...new Set(attempts.map(([test]) => test))].map((test, index) => [test, {
        id: String(index), title: test.title, titlePath: () => [test.outlineName ?? "Sample", test.title],
        location: { file: test.file, line: test.line, column: 1 }, retries: 1, expectedStatus: "passed",
        parent: { project: () => ({ name: test.project }) },
      } as unknown as TestCase]));
      reporter.onBegin(config as FullConfig, { allTests: () => [...cases.values()] } as Suite);
      for (const attempt of attempts) {
        const [test, status, retry, message = `${test.project} timed out`] = attempt;
        reporter.onTestEnd(cases.get(test)!, {
          status, retry, duration: 1,
          ...(status === "failed" ? { error: { message, stack: "at step (steps.ts:4:1)" } } : {}),
        } as TestResult);
        await afterAttempt?.(attempt);
      }
      if (final === undefined) {
        controller.abort();
      } else {
        fs.writeFileSync(extraEnv!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, JSON.stringify({
          config,
          ...(final.globalError ? { errors: [{ message: final.globalError }] } : {}),
          suites: final.tests.map((test) => ({
            title: test.outlineName ?? "Sample",
            specs: [{
              title: test.title, file: path.relative(root, test.file), line: test.line,
              tests: [{ projectName: test.project, expectedStatus: "passed", results: [{ status: test.finalStatus ?? "passed" }] }],
            }],
          })),
        }));
      }
      const success = final !== undefined && final.globalError === undefined && !final.tests.some(({ finalStatus }) => finalStatus === "failed");
      return { success, output: "", error: "", returnCode: success ? 0 : 1 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", workingDirectory: root }), shell);
    return { executor, signal: controller.signal, cancel: () => controller.abort() };
  }

  async function runReported(...args: Parameters<typeof reportedRun>): Promise<RunOutputResult> {
    const { executor, signal } = reportedRun(...args);
    try {return await executor.runSuiteWithOutput(signal, undefined, {});}
    finally {vi.unstubAllEnvs();}
  }

  function runGateway(executor: TestExecutor, signal: AbortSignal, onCase: (result: ExecutionCaseResult) => void) {
    const gateway = new LegacyDirectExecutionGateway(executor, FeatureParser.create(Logger.create()), trustedWorkspace());
    return startExecution(gateway, { mode: "run", targets: [{ kind: "suite" }] }, {
      signal,
      onEvent: (event) => {if (event.kind === "case-finished") {onCase(event.result);}},
    });
  }

  it("reports a cancelled run as passed after the failing project changed between retries", async () => {
    const chromium = { file: specPath, line: 7, title: "First title", project: "chromium" };
    const firefox = { ...chromium, project: "firefox" };
    const result = await runReported([
      [chromium, "failed", 0], [firefox, "failed", 0], [chromium, "passed", 1], [firefox, "passed", 1],
    ]);
    expect(result.scenarioDetails?.map(({ scenarioName, status }) => [scenarioName, status]))
      .toEqual([["First title", "passed"]]);
  });

  it.each(["identical", "distinct"])("replaces %s project failures through retries in gateway events and cancellation", async (errors) => {
    const chromium = { file: specPath, line: 7, title: "First title", project: "chromium" };
    const firefox = { ...chromium, project: "firefox" };
    const chromiumMessage = "chromium timed out";
    const firefoxMessage = errors === "identical" ? chromiumMessage : "firefox timed out";
    const cases: ExecutionCaseResult[] = [];
    const { executor, signal } = reportedRun([
      [chromium, "failed", 0, chromiumMessage], [firefox, "failed", 0, firefoxMessage],
      [chromium, "passed", 1], [firefox, "passed", 1],
    ], undefined, async ([test, status]) => {
      if (test === firefox && status === "failed") {
        await vi.waitFor(() => expect(cases.at(-1)).toMatchObject({
          outcome: "failed", project: "chromium", errorMessage: chromiumMessage,
        }));
      }
      if (test === firefox && status === "passed") {
        await vi.waitFor(() => expect(cases.at(-1)?.outcome).toBe("passed"));
      }
    });
    const run = vi.spyOn(executor, "runSuiteWithOutput");
    try {
      const completion = await runGateway(executor, signal, (result) => cases.push(result));

      expect(await run.mock.results[0]?.value).toMatchObject({
        scenarioDetails: [{ scenarioName: "First title", status: "passed", attempts: 2 }],
      });
      expect(cases.map(({ scenario, outcome, project, errorMessage }) => [scenario.name, outcome, project, errorMessage])).toEqual([
        ["First title", "failed", "chromium", chromiumMessage],
        ["First title", "failed", "firefox", firefoxMessage],
        ["First title", "passed", "chromium", undefined],
      ]);
      expect(completion).toMatchObject({ state: "cancelled", passed: 1, failed: 0, results: [
        { scenario: { name: "First title", line: 4 }, outcome: "passed", attempts: 2 },
      ] });
    } finally {vi.unstubAllEnvs();}
  });

  it.each(["complete", "partial"])("reconciles the latest live project with a %s JSON report", async (report) => {
    const chromium = { file: specPath, line: 7, title: "First title", project: "chromium" };
    const firefox = { ...chromium, project: "firefox" };
    const complete = report === "complete";
    const cases: ExecutionCaseResult[] = [];
    const { executor, signal } = reportedRun([
      [chromium, "failed", 0, "same timeout"], [firefox, "failed", 0, "same timeout"], [chromium, "passed", 1],
    ], complete ? { tests: [chromium, firefox] } : { tests: [chromium], globalError: "worker teardown failed" },
    async ([test, status]) => {
      if (test === chromium && status === "passed") {
        await vi.waitFor(() => expect(cases.at(-1)).toMatchObject({ outcome: "failed", project: "firefox" }));
      }
    });

    try {
      const execution = runGateway(executor, signal, (result) => cases.push(result));
      if (complete) {
        await expect(execution).resolves.toMatchObject({
          state: "complete", passed: 1, failed: 0,
          results: [{ scenario: { name: "First title" }, outcome: "passed", multipleProjects: true }],
        });
        expect(cases.at(-1)).toMatchObject({ outcome: "passed", multipleProjects: true });
      } else {
        await expect(execution).rejects.toMatchObject({ completion: {
          state: "partial", failure: "Playwright reported a global error: worker teardown failed", passed: 0, failed: 1,
          results: [{ scenario: { name: "First title" }, outcome: "failed", errorMessage: "same timeout", multipleProjects: true }],
        } });
        expect(cases.every(({ outcome }) => outcome === "failed")).toBe(true);
      }
    } finally {vi.unstubAllEnvs();}
  });

  it.each(["cancelled", "partial"])("reconciles project-specific titles for one mapped row in a %s run", async (state) => {
    const firefoxPath = path.join(path.dirname(specPath), "firefox", "sample.feature.spec.js");
    fs.mkdirSync(path.dirname(firefoxPath), { recursive: true });
    fs.copyFileSync(specPath, firefoxPath);
    const chromium = { file: specPath, line: 7, title: "Example #1", project: "chromium" };
    const firefox = { file: firefoxPath, line: 7, title: "Card Visa", project: "firefox" };
    const message = "same timeout";
    const cases: ExecutionCaseResult[] = [];
    const { executor, signal } = reportedRun([
      [chromium, "failed", 0, message], [firefox, "failed", 0, message],
      [chromium, "passed", 1], [firefox, "passed", 1],
    ], state === "cancelled" ? undefined : { tests: [chromium], globalError: "worker teardown failed" },
    async ([test, status]) => {
      if (test === chromium && status === "passed") {
        await vi.waitFor(() => expect(cases.at(-1)).toMatchObject({
          scenario: { name: "Card Visa", line: 4 }, outcome: "failed",
        }));
      }
    });
    const run = vi.spyOn(executor, "runSuiteWithOutput");
    try {
      const execution = runGateway(executor, signal, (result) => cases.push(result));
      const expected = {
        state, passed: 1, failed: 0, results: [{ scenario: { name: "Example #1", line: 4 }, outcome: "passed" }],
      };
      if (state === "cancelled") {await expect(execution).resolves.toMatchObject(expected);}
      else {await expect(execution).rejects.toMatchObject({ completion: expected });}
      expect((await run.mock.results[0]?.value)?.scenarioDetails).toMatchObject([
        { lineNumber: 4, scenarioName: "Example #1", status: "passed" },
      ]);
      expect(cases.at(-1)).toMatchObject({ scenario: { name: "Example #1", line: 4 }, outcome: "passed" });
    } finally {vi.unstubAllEnvs();}
  });

  it.each([
    ["chromium", "passed"], ["chromium", "failed"], ["firefox", "passed"], ["firefox", "failed"],
  ] as const)("reconciles a partial %s report with the other project's %s retry", async (reportedProject, status) => {
    const firefoxPath = path.join(path.dirname(specPath), "firefox", "sample.feature.spec.js");
    fs.mkdirSync(path.dirname(firefoxPath), { recursive: true });
    fs.copyFileSync(specPath, firefoxPath);
    const chromium = { file: specPath, line: 7, title: "Example #1", project: "chromium" };
    const firefox = { file: firefoxPath, line: 7, title: "Card Visa", project: "firefox" };
    const [reported, missing] = reportedProject === "chromium" ? [chromium, firefox] : [firefox, chromium];
    const message = "same timeout";
    const cases: ExecutionCaseResult[] = [];
    const { executor, signal } = reportedRun([
      [missing, "failed", 0, message], [reported, "failed", 0, message],
      [reported, "passed", 1], [missing, status, 1, message],
    ], { tests: [reported], globalError: "worker teardown failed" });

    try {
      const verdict = {
        scenario: { name: reported.title, line: 4 }, outcome: status, attempts: 2, multipleProjects: true,
        ...(status === "failed" ? { errorMessage: message, errorStack: "at step (steps.ts:4:1)" } : {}),
      };
      await expect(runGateway(executor, signal, (result) => cases.push(result))).rejects.toMatchObject({ completion: {
        state: "partial", passed: Number(status === "passed"), failed: Number(status === "failed"), results: [verdict],
      } });
      expect(cases.at(-1)).toMatchObject(verdict);
    } finally {vi.unstubAllEnvs();}
  });

  it.each(["no live result", "a replaced live result", "an unreconciled live result"])(
    "preserves contradictory final identities at one source location with %s", async (live) => {
      const chromium = { file: specPath, line: 7, title: "Original payment", project: "chromium" };
      const firefox = { ...chromium, title: "Alternate payment", project: "firefox", finalStatus: "failed" as const };
      const unreconciled = live === "an unreconciled live result";
      const attempts: ReportedAttempt[] = live === "no live result" ? [] : [
        [{ ...chromium, title: "Live payment", project: unreconciled ? "webkit" : chromium.project }, "failed", 0],
      ];
      const cases: ExecutionCaseResult[] = [];
      const { executor, signal } = reportedRun(attempts, { tests: [chromium, firefox] });
      try {
        const completion = await runGateway(executor, signal, (result) => cases.push(result));
        expect(completion).toMatchObject({ state: "complete", passed: 1, failed: unreconciled ? 2 : 1, results: [
          ...(unreconciled ? [{ scenario: { name: "Live payment", line: 4 }, outcome: "failed", project: "webkit" }] : []),
          { scenario: { name: "Original payment", line: 4 }, outcome: "passed", project: "chromium" },
          { scenario: { name: "Alternate payment", line: 4 }, outcome: "failed", project: "firefox" },
        ] });
        expect(cases.slice(-2).map(({ scenario, outcome }) => [scenario.name, outcome])).toEqual([
          ["Original payment", "passed"], ["Alternate payment", "failed"],
        ]);
      } finally {vi.unstubAllEnvs();}
    });

  it.each(["chromium", "firefox"])("preserves distinct final outlines at one mapped row with %s first", async (first) => {
    const featurePath = path.join(root, "features", "sample.feature");
    fs.mkdirSync(path.dirname(featurePath), { recursive: true });
    fs.writeFileSync(featurePath, "Feature: Payment\nScenario Outline: Checkout\n  Given <card>\n  Examples:\n    | card |\n    | Visa |\n");
    fs.writeFileSync(specPath, fs.readFileSync(specPath, "utf8").replace('"pickleLine":4', '"pickleLine":6'));

    const chromium = { file: specPath, line: 7, title: "Example #1", outlineName: "Charge invoice", project: "chromium" };
    const firefox = { ...chromium, outlineName: "Cancel invoice", project: "firefox" };
    const webkit = { ...chromium, title: "Pay Visa", outlineName: "Checkout", project: "webkit" };
    const tests = first === "chromium" ? [chromium, firefox] : [firefox, chromium];
    const { executor, signal } = reportedRun([[webkit, "failed", 0, "card declined"]], { tests });
    const cases: ExecutionCaseResult[] = [];
    try {
      const completion = await runGateway(executor, signal, (result) => cases.push(result));
      expect(completion).toMatchObject({ state: "complete", passed: 2, failed: 1, results: [
        { scenario: { name: "Pay Visa", outlineName: "Checkout", line: 6 }, outcome: "failed", project: "webkit", errorMessage: "card declined" },
        ...tests.map(({ outlineName, project }) => ({
          scenario: { name: "Example #1", outlineName, line: 6 }, outcome: "passed", project,
        })),
      ] });
      expect(cases.slice(-2).map(({ scenario, outcome }) => [scenario.outlineName, outcome])).toEqual(
        tests.map(({ outlineName }) => [outlineName, "passed"]),
      );
    } finally {vi.unstubAllEnvs();}
  });

  it("publishes the project's recovered failure when cancellation interrupts the live correction", async () => {
    const chromium = { file: specPath, line: 7, title: "First title", project: "chromium" };
    const firefox = { ...chromium, project: "firefox" };
    const message = "same timeout";
    const cases: ExecutionCaseResult[] = [];
    const { executor, signal, cancel } = reportedRun([
      [chromium, "failed", 0, message], [firefox, "failed", 0, message], [chromium, "passed", 1],
    ], undefined, async ([test]) => {
      if (test === firefox) {await vi.waitFor(() => expect(signal.aborted).toBe(true));}
    });
    try {
      const completion = await runGateway(executor, signal, (result) => {
        cases.push(result);
        if (cases.length === 1) {cancel();}
      });
      expect(completion).toMatchObject({
        state: "cancelled", failed: 1, results: [{ outcome: "failed", project: "firefox", errorMessage: message }],
      });
      expect(cases.map(({ outcome, project }) => [outcome, project])).toEqual([["failed", "chromium"], ["failed", "firefox"]]);
    } finally {vi.unstubAllEnvs();}
  });

  describe("without a feature line map", () => {
    const unmapped = (relative: string, line: number, project: string): ReportedTest => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, relative.includes(".feature.") ? "// Generated from: features/sample.feature\n" : "");
      return { file, line, title: "Pay", project };
    };

    it.each(["cancelled run", "global-error report holding only the passing project"])(
      "keeps one project's failure beside another project's pass in a %s", async (ending) => {
        const chromium = unmapped(".features-gen/chromium/sample.feature.spec.js", 7, "chromium");
        const firefox = unmapped(".features-gen/firefox/sample.feature.spec.js", 7, "firefox");
        const result = await runReported(
          [[chromium, "failed", 0], [firefox, "passed", 0]],
          ending === "cancelled run" ? undefined : { tests: [firefox], globalError: "worker teardown failed" }
        );
        expect(result.scenarioDetails?.map(({ projectName, status }) => [projectName, status]))
          .toEqual([["chromium", "failed"], ["firefox", "passed"]]);
        expect(new Set(Object.values(result.scenarioResults ?? {}))).toEqual(new Set(["failed"]));
      }
    );

    it.each(["cancelled run", "global-error report holding only the passing line"])(
      "keeps a failure beside a repeated title that passes on another line in a %s", async (ending) => {
        const [chromium5, firefox5, chromium20, firefox20] = [
          unmapped("tests/plain.spec.ts", 5, "chromium"), unmapped("tests/plain.spec.ts", 5, "firefox"),
          unmapped("tests/plain.spec.ts", 20, "chromium"), unmapped("tests/plain.spec.ts", 20, "firefox"),
        ] as const;
        const result = await runReported(
          [[chromium5, "passed", 0], [firefox5, "failed", 0], [chromium20, "passed", 0], [firefox20, "passed", 0]],
          ending === "cancelled run" ? undefined : { tests: [chromium20, firefox20], globalError: "worker teardown failed" }
        );
        expect(result.scenarioDetails?.filter(({ status }) => status === "failed"))
          .toMatchObject([{ projectName: "firefox", errorMessage: "firefox timed out" }]);
        expect(new Set(Object.values(result.scenarioResults ?? {}))).toEqual(new Set(["failed"]));
      }
    );

    it("retires the relative report's live setup copy without losing another setup at the same line", async () => {
      const reported = unmapped("tests/auth.setup.ts", 5, "setup");
      const missing = unmapped("tests/data.setup.ts", 5, "setup");
      const { executor, signal } = reportedRun(
        [[reported, "passed", 0], [missing, "failed", 0]],
        { tests: [reported], globalError: "worker teardown failed" },
      );
      const cases: ExecutionCaseResult[] = [];
      try {
        await expect(runGateway(executor, signal, (result) => cases.push(result))).rejects.toMatchObject({ completion: {
          state: "partial", passed: 1, failed: 1, results: [
            { scenario: { filePath: normalizePathKey(missing.file), name: "Pay" }, outcome: "failed" },
            { scenario: { filePath: "tests/auth.setup.ts", name: "Pay" }, outcome: "passed" },
          ],
        } });
      } finally {vi.unstubAllEnvs();}
    });

    it("lets a complete final report replace every live copy", async () => {
      const tests = [
        unmapped(".features-gen/chromium/sample.feature.spec.js", 7, "chromium"),
        unmapped(".features-gen/firefox/sample.feature.spec.js", 7, "firefox"),
      ];
      const result = await runReported(tests.map((test) => [test, "passed", 0] as const), { tests });
      expect(result.scenarioDetails).toHaveLength(2);
      expect(result.success).toBe(true);
    });
  });

  it("keeps a zero-case invocation running so exact-target regeneration cannot falsely finish", async () => {
    const stages: RunProgress[] = [];
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"), reporterPath: "/extension/reporter.js",
      progress: { onProgress: (stage) => stages.push(stage) }, onError: () => undefined,
    });
    expect(handle).toBeDefined();
    try {
      const file = handle!.env[LIVE_REPORT_FILE_ENV]!;
      fs.appendFileSync(file, [
        JSON.stringify({ kind: "run-begin", rootDir: root, total: 0 }),
        JSON.stringify({ kind: "run-end" }),
      ].join("\n") + "\n");
      await vi.waitFor(() => expect(stages).toHaveLength(1));
      expect(stages).toEqual([{ phase: "running", completed: 0, total: 0, retrying: 0 }]);
      fs.appendFileSync(file, [
        JSON.stringify({ kind: "run-begin", rootDir: root, total: 1 }),
        JSON.stringify({ kind: "run-end" }),
      ].join("\n") + "\n");
      await vi.waitFor(() => expect(stages.at(-1)).toEqual({ phase: "finishing" }));
      expect(stages.filter((stage) => stage.phase === "finishing")).toHaveLength(1);
    } finally {handle!.stream.finish();}
  });

  it("recovers the final unexpected pass as a logical failure when the JSON report omits it", () => {
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"), reporterPath: "/extension/reporter.js",
      progress: {}, onError: () => undefined,
    })!;
    const caseRecord: LiveTestEndRecord = {
      kind: "test-end", file: specPath, line: 7, title: "Checkout should fail", titlePath: [],
      status: "passed", expectedStatus: "failed", retry: 1, retries: 1, durationMs: 10, projectName: "chromium",
      completed: 1, total: 1,
    };
    fs.writeFileSync(handle.env[LIVE_REPORT_FILE_ENV]!, [
      { kind: "run-begin", rootDir: root, total: 1 },
      { ...caseRecord, retry: 0 },
      caseRecord,
      { kind: "run-end" },
    ].map((entry) => JSON.stringify(entry)).join("\n"));
    handle.stream.finish();
    const recovered = handle.recoverResults([]);
    expect(recovered).toMatchObject([{ status: "failed", unexpectedPass: true, attempts: 2, projectName: "chromium" }]);
    expect(recovered[0]?.finalAttempt).toBeUndefined();
    expect(recovered[0]?.finalAttachmentPaths).toBeUndefined();
  });

  it("keeps only the latest result when the same logical scenario reports again", () => {
    const results: ScenarioResult[] = [];
    const errors: Error[] = [];
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"),
      reporterPath: "/extension/specwright-live-reporter.js",
      progress: { onTestEnd: (result) => results.push(result) },
      onError: (error) => errors.push(error),
    });
    expect(handle).toBeDefined();

    const record = (overrides: Partial<LiveTestEndRecord>): LiveTestEndRecord => ({
      kind: "test-end",
      file: specPath,
      line: 7,
      title: "First title",
      titlePath: ["chromium", "sample.feature.spec.js", "Sample", "First title"],
      status: "failed",
      durationMs: 4,
      retry: 0,
      retries: 1,
      expectedStatus: "passed",
      projectName: "chromium",
      completed: 1,
      total: 1,
      ...overrides,
    });
    const records: LiveReporterRecord[] = [
      {
        kind: "run-begin",
        rootDir: path.dirname(specPath),
        configFile: path.join(root, "playwright.config.ts"),
        total: 1,
      },
      record({}),
      record({ status: "passed", retry: 1 }),
      record({ status: "skipped", retry: 1 }),
      record({ status: "passed", retry: 1 }),
      record({
        status: "failed",
        retry: 0,
        projectName: "firefox",
        titlePath: ["firefox", "sample.feature.spec.js", "Sample", "First title"],
      }),
    ];
    const livePath = handle!.env[LIVE_REPORT_FILE_ENV]!;
    fs.appendFileSync(livePath, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

    handle!.stream.finish();

    expect(results.map((result) => result.status)).toEqual(["failed", "passed", "skipped", "passed", "failed"]);
    expect(handle!.recoverResults([])).toEqual([results[4]]);
    const chromiumFinal = {
      ...results[3]!,
      featurePath: results[3]!.featurePath.replaceAll("/", "\\"),
    };
    expect(handle!.recoverResults([chromiumFinal])).toEqual([results[4], chromiumFinal]);
    const finalResults = [chromiumFinal, { ...results[4]!, status: "passed" as const }];
    expect(handle!.recoverResults(finalResults)).toEqual(finalResults);
    expect(errors).toEqual([]);
  });

  it("folds a few hundred cases with work linear in the case count", () => {
    // Retention serializes the landing case and its compact twin, nothing else. Re-serializing or
    // re-walking what is already retained would square this count.
    const stringify = vi.spyOn(JSON, "stringify");
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"),
      reporterPath: "/extension/specwright-live-reporter.js",
      progress: {},
      onError: () => {},
    });
    const cases = 300;
    const records: LiveReporterRecord[] = [
      {
        kind: "run-begin",
        rootDir: path.dirname(specPath),
        configFile: path.join(root, "playwright.config.ts"),
        total: cases,
      },
      ...Array.from({ length: cases }, (_, index): LiveTestEndRecord => ({
        kind: "test-end",
        file: specPath,
        line: 7 + index,
        title: `Scenario ${index}`,
        titlePath: ["chromium", "sample.feature.spec.js", "Sample", `Scenario ${index}`],
        status: index % 10 === 0 ? "failed" : "passed",
        durationMs: 1,
        retry: 0,
        retries: 0,
        expectedStatus: "passed",
        projectName: "chromium",
        completed: index + 1,
        total: cases,
      })),
    ];
    const payload = `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    const baseline = stringify.mock.calls.length;
    fs.appendFileSync(handle!.env[LIVE_REPORT_FILE_ENV]!, payload);

    handle!.stream.finish();

    expect(stringify.mock.calls.length - baseline).toBeLessThanOrEqual(3 * cases);
    stringify.mockRestore();
    expect(handle!.recoverResults([])).toHaveLength(cases);
  });

  it("retains every case while dropping the bulky payload past the per-run budget", () => {
    const errors: Error[] = [];
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"),
      reporterPath: "/extension/specwright-live-reporter.js",
      progress: {},
      onError: (error) => errors.push(error),
    });
    const cases = 200;
    const stack = "at step (/ws/steps.ts:1:1)\n".repeat(2000);
    const records: LiveReporterRecord[] = [
      {
        kind: "run-begin",
        rootDir: path.dirname(specPath),
        configFile: path.join(root, "playwright.config.ts"),
        total: cases,
      },
      ...Array.from({ length: cases }, (_, index): LiveTestEndRecord => ({
        kind: "test-end",
        file: specPath,
        line: 7 + index,
        title: `Scenario ${index}`,
        titlePath: ["chromium", "sample.feature.spec.js", "Sample", `Scenario ${index}`],
        status: "failed",
        durationMs: 4,
        retry: 0,
        retries: 0,
        expectedStatus: "passed",
        projectName: "chromium",
        errorMessage: "expected true",
        errorStack: stack,
        completed: index + 1,
        total: cases,
      })),
    ];
    fs.appendFileSync(
      handle!.env[LIVE_REPORT_FILE_ENV]!,
      `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`
    );
    handle!.stream.finish();

    const recovered = handle!.recoverResults([]);
    expect(recovered).toHaveLength(cases);
    expect(recovered.every((result) => result.status === "failed")).toBe(true);
    expect(recovered.every((result) => result.errorMessage?.startsWith("expected true"))).toBe(true);
    expect(recovered.filter((result) => result.errorStack !== undefined).length)
      .toBeLessThan(cases);
    expect(errors).toEqual([]);
  });

  it("refunds a near-limit live copy when a separate final report takes ownership", () => {
    const budget = new DetailBudget(4096);
    const observed: ScenarioResult[] = [];
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"), reporterPath: "/extension/reporter.js",
      detailBudget: budget, progress: { onTestEnd: (result) => observed.push(result) },
      onError: (error) => {throw error;},
    })!;
    const record: LiveTestEndRecord = {
      kind: "test-end", file: specPath, line: 7, title: "Login", titlePath: ["Login"],
      status: "failed", expectedStatus: "passed", durationMs: 1, retry: 0, retries: 0,
      projectName: "chromium", completed: 1, total: 1,
      errorMessage: "é".repeat(1500), errorStack: "s".repeat(1000),
    };
    fs.appendFileSync(handle.env[LIVE_REPORT_FILE_ENV]!, JSON.stringify(record) + "\n");
    handle.stream.finish();
    const live = observed[0]!;
    expect(budget.retain(live).detailBytes).toBe(0);
    expect(budget.take(97)).toBe("refused");
    const final = { ...live, errorStack: "f".repeat(1000) };
    expect(handle.recoverResults([final])).toEqual([final]);
    expect(budget.retain(final)).toEqual({ result: final, detailBytes: 4000 });
    handle.recoverResults([final]);
    expect(budget.take(97)).toBe("refused");
    expect(budget.take(96)).toBe("charged");
  });

  it("gives back the bytes of a replaced result so the next copy keeps its stack", () => {
    const stack = "s".repeat(3000);
    const observed: ScenarioResult[] = [];
    const handle = openLiveRunSession({
      liveReportPath: path.join(root, "live.jsonl"), reporterPath: "/extension/reporter.js",
      detailBudget: new DetailBudget(4096), progress: { onTestEnd: (result) => observed.push(result) },
      onError: (error) => {throw error;},
    })!;
    const record: LiveTestEndRecord = {
      kind: "test-end", file: specPath, line: 7, title: "Login", titlePath: ["Login"],
      status: "failed", expectedStatus: "passed", durationMs: 1, retry: 0, retries: 1,
      projectName: "chromium", completed: 1, total: 1, errorStack: stack,
    };
    const records = [record, { ...record, retry: 1 }];
    fs.appendFileSync(handle.env[LIVE_REPORT_FILE_ENV]!, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    handle.stream.finish();
    expect(observed.map((result) => result.errorStack)).toEqual([stack, stack]);
  });

  it("spends one detail budget across every session a run opens", () => {
    // Sized so the first case fits and a second copy cannot: with a budget per session instead of
    // per run, the second invocation would retain its stack too.
    const stack = "at step (/ws/steps.ts:1:1)\n".repeat(150);
    const budget = new DetailBudget(6000);
    const errors: Error[] = [];
    const openSession = (name: string): LiveRunHandle => {
      const handle = openLiveRunSession({
        liveReportPath: path.join(root, `${name}.jsonl`),
        reporterPath: "/extension/specwright-live-reporter.js",
        progress: {},
        detailBudget: budget,
        onError: (error) => errors.push(error),
      });
      expect(handle).toBeDefined();
      return handle!;
    };
    const report = (handle: LiveRunHandle, title: string): void => {
      const records: LiveReporterRecord[] = [
        {
          kind: "run-begin",
          rootDir: path.dirname(specPath),
          configFile: path.join(root, "playwright.config.ts"),
          total: 1,
        },
        {
          kind: "test-end",
          file: specPath,
          line: 7,
          title,
          titlePath: ["chromium", "sample.feature.spec.js", "Sample", title],
          status: "failed",
          durationMs: 4,
          retry: 0,
          retries: 0,
          expectedStatus: "passed",
          projectName: "chromium",
          errorMessage: "expected true",
          errorStack: stack,
          completed: 1,
          total: 1,
        },
      ];
      fs.appendFileSync(
        handle.env[LIVE_REPORT_FILE_ENV]!,
        `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`
      );
      handle.stream.finish();
    };
    const first = openSession("first");
    const second = openSession("second");

    report(first, "First case");
    report(second, "Second case");

    expect(first.recoverResults([])[0]?.errorStack).toBe(stack);
    expect(second.recoverResults([])[0]).toMatchObject({
      scenarioName: "Second case",
      status: "failed",
      errorMessage: "expected true",
    });
    expect(second.recoverResults([])[0]?.errorStack).toBeUndefined();
    expect(errors).toEqual([]);
  });
});
