import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LiveReporterRecord, LiveTestEndRecord } from "../../core/live-reporter-protocol";
import { LIVE_REPORT_FILE_ENV } from "../../core/live-reporter-protocol";
import { DetailBudget } from "../../core/execution-limits";
import { openLiveRunSession, type LiveRunHandle } from "../../core/live-run-session";
import type { ScenarioResult } from "../../utils/playwright-json-parser";
import type { RunProgress } from "../../core/run-progress";
import type { FullConfig, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import SpecwrightLiveReporter from "../../test-providers/specwright-live-reporter";
import type { ShellRunner } from "../../core/test-executor";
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

  interface ReportedTest { file: string; line: number; title: string; project: string }
  type ReportedAttempt = readonly [test: ReportedTest, status: "passed" | "failed", retry: number];

  /** One executor run whose shell drives the real reporter, then is cancelled or leaves a final report. */
  async function runReported(
    attempts: readonly ReportedAttempt[],
    final?: { readonly tests: readonly ReportedTest[]; readonly globalError?: string }
  ) {
    fs.writeFileSync(path.join(root, "playwright.config.ts"), "export default {};");
    const config = { rootDir: root, configFile: path.join(root, "playwright.config.ts") };
    const controller = new AbortController();
    const shell: ShellRunner = async (_command, _workingDir, extraEnv) => {
      vi.stubEnv(LIVE_REPORT_FILE_ENV, extraEnv?.[LIVE_REPORT_FILE_ENV]);
      const reporter = new SpecwrightLiveReporter();
      const cases = new Map([...new Set(attempts.map(([test]) => test))].map((test, index) => [test, {
        id: String(index), title: test.title, titlePath: () => ["Sample", test.title],
        location: { file: test.file, line: test.line, column: 1 }, retries: 1, expectedStatus: "passed",
        parent: { project: () => ({ name: test.project }) },
      } as unknown as TestCase]));
      reporter.onBegin(config as FullConfig, { allTests: () => [...cases.values()] } as Suite);
      for (const [test, status, retry] of attempts) {
        reporter.onTestEnd(cases.get(test)!, {
          status, retry, duration: 1,
          ...(status === "failed" ? { error: { message: `${test.project} timed out` } } : {}),
        } as TestResult);
      }
      if (final === undefined) {
        controller.abort();
      } else {
        fs.writeFileSync(extraEnv!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, JSON.stringify({
          config,
          ...(final.globalError ? { errors: [{ message: final.globalError }] } : {}),
          suites: [{ title: "Sample", specs: final.tests.map((test) => ({
            title: test.title, file: path.relative(root, test.file), line: test.line,
            tests: [{ projectName: test.project, expectedStatus: "passed", results: [{ status: "passed" }] }],
          })) }],
        }));
      }
      return { success: final !== undefined && final.globalError === undefined, output: "", error: "", returnCode: 1 };
    };
    try {
      const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", workingDirectory: root }), shell);
      return await executor.runSuiteWithOutput(controller.signal, undefined, {});
    } finally {vi.unstubAllEnvs();}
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
        line: 7,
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
        line: 7,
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
