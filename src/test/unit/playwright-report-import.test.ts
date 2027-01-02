import * as fs from "node:fs/promises";
import { Hash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ExtensionConfig } from "../../core/extension-config";
import { DefectHistory } from "../../defects/defect-history";
import { TestInsightsHistory } from "../../test-insights/history";
import { TestInsights } from "../../test-insights/panel";
import { legacyReportFingerprint, parseImportedPlaywrightReport, readImportedPlaywrightReport } from "../../test-insights/playwright-report-import";
import { FeatureParser } from "../../parsers/feature-parser";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { Logger } from "../../utils/logger";
import { insightsCsv } from "../../webview/test-insights-csv";
import { PLAYWRIGHT_IMPORT_COMMAND } from "../../webview/test-insights-protocol";

function report(root = "/agent-one/work") {
  return {
    config: { rootDir: root, configFile: `${root === "/" ? "" : root}/playwright.config.ts`,
      projects: [{ id: "webkit", name: "WebKit", repeatEach: 1, metadata: { environment: "CI" } }] },
    errors: [],
    stats: { startTime: "2026-12-23T01:57:38.450Z", duration: 1244.383, expected: 1, unexpected: 1, flaky: 1, skipped: 1 },
    suites: [{ title: "checkout.spec.ts", specs: [{ title: "Approve", file: `${root}/checkout.spec.ts`, line: 4, tests: [{
      projectId: "webkit", projectName: "WebKit", expectedStatus: "passed", results: [{ status: "failed", duration: 5 }, { status: "passed", duration: 3 }],
    }] }, { title: "Decline", file: `${root}/checkout.spec.ts`, line: 7, tests: [{
      projectId: "webkit", projectName: "WebKit", expectedStatus: "passed", results: [{ status: "failed", duration: 3 }],
    }] }, { title: "Disabled", file: `${root}/checkout.spec.ts`, line: 9, tests: [{
      projectId: "webkit", projectName: "WebKit", expectedStatus: "skipped", results: [{ status: "skipped", duration: 0 }],
    }] }, { title: "Account", file: `${root}/checkout.spec.ts`, line: 10, tests: [{
      projectId: "webkit", projectName: "WebKit", expectedStatus: "passed", results: [{ status: "passed", duration: 1 }],
    }] }] }],
  };
}

it("imports standard Playwright JSON without resolving report paths and keeps CI-root-stable case identities", () => {
  const one = parseImportedPlaywrightReport(report());
  const two = parseImportedPlaywrightReport(report("/agent-two/work"));
  expect(one).toMatchObject({ origin: "imported", startedAt: Date.parse("2026-12-23T01:57:38.450Z"), elapsedMs: 1244.383, count: 4 });
  expect(one.results.map(({ status, attempts, durationMs }) => [status, attempts, durationMs]))
    .toEqual([["R", 2, 8], ["F", 1, 3], ["S", 0, null], ["P", 1, 1]]);
  expect(one.results.map(({ id, source }) => [id, source])).toEqual(two.results.map(({ id, source }) => [id, source]));
  expect(one.results.every(row => !row.historyLimit)).toBe(true);
  expect(JSON.stringify(one)).not.toContain("agent-one");
  const unixRoot = report("/");
  unixRoot.suites[0]!.specs[0]!.file = "/tests/checkout.spec.ts";
  expect(parseImportedPlaywrightReport(unixRoot).results[0]?.source).toBe("tests/checkout.spec.ts:4");
});

it.each(["passed", "skipped"])("validates reporter counts separately when a retry skips and expected status is %s", expected => {
  const input = report();
  const test = input.suites[0]!.specs[0]!.tests[0]!;
  test.expectedStatus = expected;
  test.results[1]!.status = "skipped";
  if (expected === "passed") {input.stats.flaky--; input.stats.unexpected++;}
  expect(parseImportedPlaywrightReport(input).results[0]?.status).toBe("S");
  input.stats.skipped++;
  input.stats.unexpected--;
  expect(() => parseImportedPlaywrightReport(input)).toThrow(/contradictory outcome/);
});

it("keeps project and expected-failure identities stable when Playwright reorders projects", () => {
  const base = report();
  const spec = base.suites[0]!.specs[0]!;
  base.suites[0]!.specs = [spec];
  spec.tests = [
    { projectId: "webkit", projectName: "WebKit", expectedStatus: "passed", results: [{ status: "failed", duration: 4 }] },
    { projectId: "chromium", projectName: "Chromium", expectedStatus: "passed", results: [{ status: "passed", duration: 2 }] },
    { projectId: "firefox", projectName: "Firefox", expectedStatus: "failed", results: [{ status: "failed", duration: 2 }] },
  ] as unknown as typeof spec.tests;
  base.config.projects = spec.tests.map(({ projectId, projectName }) => ({ id: projectId, name: projectName,
    repeatEach: 1, metadata: { environment: "CI" } }));
  base.stats = { ...base.stats, expected: 2, unexpected: 1, flaky: 0, skipped: 0 };
  const reordered = structuredClone(base);
  reordered.suites[0]!.specs[0]!.tests.reverse();
  const first = parseImportedPlaywrightReport(base), second = parseImportedPlaywrightReport(reordered);
  expect(new Set(first.results.map(({ id }) => id))).toEqual(new Set(second.results.map(({ id }) => id)));
  expect(new Set(first.results.map(({ id }) => id)).size).toBe(3);
  expect(first.results.map(({ status }) => status).sort()).toEqual(["F", "P", "P"]);
});

it("uses test-dir-relative sources and distinguishes full config, project, and environment provenance", () => {
  const original = report("/agent-one/work/tests");
  original.config.configFile = "/agent-one/work/playwright.config.ts";
  const clone = report("C:\\another\\checkout\\tests");
  clone.config.configFile = "C:\\another\\checkout\\playwright.config.ts";
  const first = parseImportedPlaywrightReport(original);
  expect(first.results[0]).toMatchObject({ configuration: "../playwright.config.ts · tests", source: "checkout.spec.ts:4" });
  expect(parseImportedPlaywrightReport(clone).results[0]?.id).toBe(first.results[0]?.id);
  const sibling = report("/agent-one/work/other-tests");
  sibling.config.configFile = original.config.configFile;
  const siblingRow = parseImportedPlaywrightReport(sibling).results[0];
  expect(siblingRow?.source).toBe("checkout.spec.ts:4");
  expect(siblingRow?.id).not.toBe(first.results[0]?.id);

  const mutations = [
    (next: typeof original) => {next.config.configFile = "/agent-one/work/new.config.ts";},
    (next: typeof original) => {next.config.projects[0]!.metadata.environment = "CI ";},
    (next: typeof original) => {next.config.projects[0]!.name = "WebKit "; next.suites[0]!.specs[0]!.tests[0]!.projectName = "WebKit ";},
    (next: typeof original) => {next.suites[0]!.specs[0]!.file = `paths/${"X".repeat(4096)}B/checkout.spec.ts`;},
  ];
  for (const mutate of mutations) {
    const next = structuredClone(original);
    mutate(next);
    const row = parseImportedPlaywrightReport(next).results[0];
    expect(row?.id).not.toBe(first.results[0]?.id);
    expect(row?.historyLimit).toBeUndefined();
  }
});

it("normalizes verified Windows file suites while keeping literal describe titles exact", () => {
  const run = (root: string, windows: boolean, title: string) => {
    const input = report(root);
    const file = "payments/checkout.spec.ts";
    const specs = input.suites[0]!.specs.map(spec => ({ ...spec, file }));
    const suite = { title: windows ? "payments\\checkout.spec.ts" : file, file, line: 0, column: 0, specs: [],
      suites: [{ title, specs }] };
    input.suites = [suite];
    return parseImportedPlaywrightReport(input).results[0];
  };
  const linux = run("/ci/shop", false, "bank\\account");
  const windows = run("C:\\ci\\shop", true, "bank\\account");
  const mac = run("/Users/ci/shop", false, "bank\\account");
  expect(linux).toMatchObject({ source: "payments/checkout.spec.ts:4", context: "payments/checkout.spec.ts / bank\\account" });
  expect(windows).toEqual(linux);
  expect(mac).toEqual(linux);
  expect(run("C:\\ci\\shop", true, "bank/account")?.id).not.toBe(windows?.id);
});

it("does bounded path work for short absolute sources outside an oversized report root", () => {
  const root = `/job/${"x".repeat(512 * 1024)}`;
  const input = report(root);
  const spec = input.suites[0]!.specs[3]!;
  input.suites[0]!.specs = Array.from({ length: 250 }, (_, i) => ({ ...spec, file: `/outside/${i}.spec.ts` }));
  input.stats = { ...input.stats, expected: 250, unexpected: 0, flaky: 0, skipped: 0 };
  const relative = path.posix.relative;
  let pathWork = 0;
  const paths = vi.spyOn(path.posix, "relative").mockImplementation((from, to) => {
    pathWork += from.length + to.length;
    return relative(from, to);
  });
  try {
    const parsed = parseImportedPlaywrightReport(input);
    expect(parsed.count).toBe(250);
    expect(parsed.results.every(result => result.historyLimit === "source")).toBe(true);
    expect(pathWork).toBeLessThan(6 * root.length);
    const modernPathWork = pathWork;
    expect(legacyReportFingerprint(input, parsed)).toMatch(/^[a-f\d]{64}$/u);
    expect(pathWork).toBe(modernPathWork);
  } finally {paths.mockRestore();}
});

it("preserves all rows and withholds identity when report paths, projects, or repeats are ambiguous", () => {
  const unsupported = [
    ["config", (next: ReturnType<typeof report>) => {next.config.configFile = "/outside/config.ts";}],
    ["source", (next: ReturnType<typeof report>) => {next.suites[0]!.specs[0]!.file = "../outside/checkout.spec.ts";}],
    ["source", (next: ReturnType<typeof report>) => {delete (next.suites[0]!.specs[0] as {file?: string}).file;}],
    ["duplicateProject", (next: ReturnType<typeof report>) => {
      next.config.projects.push({ ...next.config.projects[0]!, id: "webkit1" });
    }],
    ["repeats", (next: ReturnType<typeof report>) => {next.config.projects[0]!.repeatEach = 2;}],
  ] as const;
  for (const [reason, mutate] of unsupported) {
    const next = report();
    mutate(next);
    const parsed = parseImportedPlaywrightReport(next);
    expect(parsed).toMatchObject({ state: "complete", count: 4 });
    expect(parsed.results[0]?.historyLimit).toBe(reason);
    expect(parsed.results.map(({ status }) => status)).toEqual(["R", "F", "S", "P"]);
  }
  const repeated = report();
  const spec = repeated.suites[0]!.specs[0]!;
  spec.tests.push(structuredClone(spec.tests[0]!));
  repeated.stats.flaky++;
  const observations = parseImportedPlaywrightReport(repeated).results;
  expect(observations.filter(row => row.historyLimit === "repeats")).toHaveLength(2);
  expect(observations).toHaveLength(5);
});

it("hashes a 6 MiB shared spec title once per owner and bounds the saved report for 10,000 results", () => {
  const input = report();
  const spec = input.suites[0]!.specs[0]!;
  const count = 10_000;
  const titleBytes = 6 * 1024 * 1024;
  spec.title = "x".repeat(titleBytes) + "-bank";
  input.suites[0]!.specs = [spec];
  spec.tests = Array.from({ length: count }, () => structuredClone(spec.tests[0]!));
  input.stats = { ...input.stats, expected: 0, unexpected: 0, flaky: count, skipped: 0 };
  let hashedBytes = 0, largeInputs = 0;
  const update = Hash.prototype.update;
  const instrumentation = vi.spyOn(Hash.prototype, "update").mockImplementation(function (this: Hash, value, encoding) {
    const bytes = typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
    hashedBytes += bytes;
    if (bytes >= titleBytes) {largeInputs++;}
    return typeof value === "string" ? update.call(this, value, encoding ?? "utf8") : update.call(this, value);
  });
  try {
    const parsed = parseImportedPlaywrightReport(input);
    expect(parsed.count).toBe(count);
    expect(parsed.results[0]?.name.endsWith("-bank")).toBe(true);
    expect(parsed.results[0]?.historyLimit).toBe("repeats");
    expect(largeInputs).toBe(2);
    expect(hashedBytes).toBeLessThan(20 * 1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify(parsed))).toBeLessThan(32 * 1024 * 1024);
  } finally {instrumentation.mockRestore();}
});

it("keeps a case identity when its expected status changes", () => {
  const base = report();
  base.suites[0]!.specs = [base.suites[0]!.specs[0]!];
  base.suites[0]!.specs[0]!.tests = [{ projectId: "webkit", projectName: "WebKit", expectedStatus: "passed",
    results: [{ status: "failed", duration: 2 }] }];
  base.stats = { ...base.stats, expected: 0, unexpected: 1, flaky: 0, skipped: 0 };
  const expectedFailure = structuredClone(base);
  expectedFailure.suites[0]!.specs[0]!.tests[0]!.expectedStatus = "failed";
  expectedFailure.stats = { ...expectedFailure.stats, expected: 1, unexpected: 0 };
  const failed = parseImportedPlaywrightReport(base), passed = parseImportedPlaywrightReport(expectedFailure);
  expect(failed.results[0]).toMatchObject({ id: passed.results[0]?.id, status: "F" });
  expect(passed.results[0]?.status).toBe("P");
});

it("uses a canonical report fingerprint to skip renamed or reformatted imports across history restarts", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-history-"));
  const raw = report();
  const reordered = { suites: raw.suites, stats: raw.stats, errors: raw.errors, config: raw.config };
  const one = parseImportedPlaywrightReport(raw), two = parseImportedPlaywrightReport(reordered);
  const history = new TestInsightsHistory(directory, () => 0, vi.fn());
  try {
    expect(one.id).toBe(two.id);
    expect(await history.record(one)).toBe("recorded");
    await history.dispose();
    const restarted = new TestInsightsHistory(directory, () => 0, vi.fn());
    expect(await restarted.record(two)).toBe("duplicate");
    await restarted.dispose();
  } finally {await fs.rm(directory, { recursive: true, force: true });}
});

it("writes concurrent imports atomically and does not mistake a damaged matching ID for a duplicate", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-race-"));
  const imported = parseImportedPlaywrightReport(report());
  const first = new TestInsightsHistory(directory, () => 0, vi.fn());
  const second = new TestInsightsHistory(directory, () => 0, vi.fn());
  try {
    expect((await Promise.all([first.record(imported), second.record(imported)])).sort()).toEqual(["duplicate", "recorded"]);
    const conflict = { ...imported, importFingerprint: "f".repeat(64) };
    expect(await first.record(conflict)).toBe("rejected");
    await first.dispose();
    await second.dispose();
    await fs.writeFile(path.join(directory, `${imported.id}.json`), "corrupt");
    const failure = vi.fn();
    const damaged = new TestInsightsHistory(directory, () => 0, failure);
    expect(await damaged.record(imported)).toBe("rejected");
    expect(await fs.readFile(path.join(directory, `${imported.id}.json`), "utf8")).toBe("corrupt");
    expect(failure).toHaveBeenCalledWith("Test Insights could not save the imported report.", expect.anything());
    await damaged.dispose();
  } finally {await fs.rm(directory, { recursive: true, force: true });}
});

it("rejects misleading input and marks global errors or unavailable results partial", async () => {
  expect(() => parseImportedPlaywrightReport({ ...report(), stats: { ...report().stats, expected: 4 } })).toThrow("contradictory");
  expect(() => parseImportedPlaywrightReport({ ...report(), stats: { ...report().stats, startTime: "2026-12-23" } })).toThrow("stats.startTime");
  const partial = parseImportedPlaywrightReport({ ...report(), errors: [{ message: "worker crashed" }] });
  expect(partial.state).toBe("partial");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-empty-"));
  try {
    const file = path.join(directory, "empty.json");
    await fs.writeFile(file, "");
    await expect(readImportedPlaywrightReport(file)).rejects.toThrow();
    await expect(readImportedPlaywrightReport(directory)).rejects.toThrow("regular file");
  } finally {await fs.rm(directory, { recursive: true, force: true });}
});

it("rejects malformed report shapes and does not invent skipped results for missing attempts", () => {
  const base = report();
  expect(() => parseImportedPlaywrightReport({})).toThrow("stats.startTime");
  expect(() => parseImportedPlaywrightReport({ ...base, config: undefined })).toThrow("not a Playwright");
  expect(() => parseImportedPlaywrightReport({ ...base, errors: {} })).toThrow("global errors");
  expect(() => parseImportedPlaywrightReport({ ...base, suites: [{ specs: [{}] }] })).toThrow("invalid test specification");
  const unavailable = {
    ...base,
    stats: { ...base.stats, expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [{ title: "one", specs: [{ title: "Missing", file: "/outside/private.spec.ts", line: 1,
      tests: [{ expectedStatus: "passed", results: [] }] }] }],
  };
  const parsed = parseImportedPlaywrightReport(unavailable);
  expect(parsed).toMatchObject({ state: "partial" });
  expect(parsed.results[0]).toMatchObject({ status: "U", attempts: 0, source: "private.spec.ts:1" });
  const unsupported = structuredClone(base);
  ((unsupported.suites[0] as { specs: { tests: { results: { status: string }[] }[] }[] }).specs[0]!.tests[0]!.results[0]!).status = "unknown";
  expect(() => parseImportedPlaywrightReport(unsupported)).toThrow("unsupported test result status");
  const unsafe = structuredClone(base);
  ((unsafe.suites[0] as { specs: { tests: { results: { duration: number }[] }[] }[] }).specs[0]!.tests[0]!.results[0]!).duration = -1;
  expect(() => parseImportedPlaywrightReport(unsafe)).toThrow("unsafe test duration");
});

it("keeps timed out, interrupted, skipped, and expected timeout outcomes distinct", () => {
  const raw = report();
  const spec = raw.suites[0]!.specs[0]!;
  raw.suites[0]!.specs = [spec];
  spec.tests = [
    { expectedStatus: "timedout", results: [{ status: "timedout", duration: 1 }] },
    { expectedStatus: "passed", results: [{ status: "timedout", duration: 1 }] },
    { expectedStatus: "passed", results: [{ status: "interrupted", duration: 1 }] },
    { expectedStatus: "skipped", results: [{ status: "skipped", duration: 0 }] },
  ] as unknown as typeof spec.tests;
  raw.stats = { ...raw.stats, expected: 1, unexpected: 2, flaky: 0, skipped: 1 };
  const parsed = parseImportedPlaywrightReport(raw);
  expect(parsed).toMatchObject({ state: "partial" });
  expect(parsed.results.map(({ status }) => status)).toEqual(["P", "T", "I", "S"]);
});

it("shares retry interpretation while keeping import and live-report display distinctions", () => {
  const raw = report();
  const templates = raw.suites[0]!.specs;
  const attempts = [
    ["Recovered failure", "passed", ["failed", "passed"]],
    ["Expected failure", "failed", ["passed", "failed"]],
    ["Expected timeout", "timedout", ["failed", "timedout"]],
    ["Interrupted", "passed", ["interrupted"]],
    ["Pending", "passed", []],
  ] as const;
  raw.suites[0]!.specs = attempts.map(([title, expectedStatus, statuses], i) => ({
    ...templates[0]!,
    title,
    line: i + 1,
    tests: [{
      ...templates[0]!.tests[0]!,
      expectedStatus,
      results: statuses.map((status) => ({ status, duration: 1 })),
    }],
  }));
  raw.stats = { ...raw.stats, expected: 0, unexpected: 0, flaky: 3, skipped: 2 };

  const live = PlaywrightJsonParser.create(Logger.create()).parse(JSON.stringify(raw));
  expect(live.map(({ scenarioName, status, outcome, flaky }) => [scenarioName, status, outcome, flaky])).toEqual([
    ["Recovered failure", "passed", undefined, true],
    ["Expected failure", "passed", undefined, true],
    ["Expected timeout", "passed", "timed-out", true],
    ["Interrupted", "skipped", "interrupted", undefined],
    ["Pending", "skipped", undefined, undefined],
  ]);
  expect(parseImportedPlaywrightReport(raw).results.map(({ name, status }) => [name, status])).toEqual([
    ["Recovered failure", "R"], ["Expected failure", "R"], ["Expected timeout", "P"], ["Interrupted", "I"], ["Pending", "U"],
  ]);

  raw.suites[0]!.specs[0]!.tests[0]!.results[0]!.status = "unknown";
  expect(() => parseImportedPlaywrightReport(raw)).toThrow("unsupported test result status");
});

it("rejects invalid timing, nesting, suite, result, and outcome shapes", () => {
  const base = report();
  expect(() => parseImportedPlaywrightReport({ ...base, stats: { ...base.stats, startTime: "2026-99-99T00:00:00.000Z" } })).toThrow("stats.startTime");
  expect(() => parseImportedPlaywrightReport({ ...base, stats: { ...base.stats, duration: Number.POSITIVE_INFINITY } })).toThrow("stats.startTime");
  expect(() => parseImportedPlaywrightReport({ ...base, suites: [null] })).toThrow("invalid suite");
  expect(() => parseImportedPlaywrightReport({ ...base, suites: [{ title: "bad", specs: "no" }] })).toThrow("invalid suite specs");
  expect(() => parseImportedPlaywrightReport({ ...base, suites: [{ title: "bad", suites: "no" }] })).toThrow("invalid child suites");
  const invalidAttempts = structuredClone(base);
  ((invalidAttempts.suites[0] as { specs: { tests: { results: unknown[] }[] }[] }).specs[0]!.tests[0]!).results = [null];
  expect(() => parseImportedPlaywrightReport(invalidAttempts)).toThrow("invalid test results");
  const outcomeMismatch = structuredClone(base);
  outcomeMismatch.stats = { ...outcomeMismatch.stats, expected: 4, unexpected: 0, flaky: 0, skipped: 0 };
  expect(() => parseImportedPlaywrightReport(outcomeMismatch)).toThrow("outcome counts");
  let nested: Record<string, unknown> = { title: "leaf", specs: [] };
  for (let i = 0; i < 101; i += 1) {nested = { title: "nested", suites: [nested] };}
  expect(() => parseImportedPlaywrightReport({ ...base, suites: [nested] })).toThrow("nesting limit");
});

it("accepts a bare no-config Playwright report with relative source and missing duration", () => {
  const raw = report();
  const spec = raw.suites[0]!.specs[0]!;
  raw.config = {} as unknown as typeof raw.config;
  raw.suites = [{ specs: [spec] }] as unknown as typeof raw.suites;
  spec.line = 0;
  spec.tests = [{ results: [{ status: "passed" }] }] as unknown as typeof spec.tests;
  raw.stats = { ...raw.stats, expected: 1, unexpected: 0, flaky: 0, skipped: 0 };
  const parsed = parseImportedPlaywrightReport(raw);
  expect(parsed).toMatchObject({ state: "complete", count: 1 });
  expect(parsed.results[0]).toMatchObject({ source: "checkout.spec.ts", context: "", project: "", environment: "", durationMs: null });
  expect(insightsCsv([parsed])).toContain('"Imported"');
});

it("rejects empty reports and reports above the result limit", () => {
  const empty = report();
  empty.suites = [{ title: "empty", specs: [] }];
  empty.stats = { ...empty.stats, expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  expect(() => parseImportedPlaywrightReport(empty)).toThrow("does not contain any test results");
  const oversized = report();
  const spec = oversized.suites[0]!.specs[0]!;
  oversized.suites[0]!.specs = [spec];
  spec.tests = Array.from({ length: 50_001 }, () => ({ projectId: "p", projectName: "P", expectedStatus: "passed",
    results: [{ status: "passed", duration: 0 }] })) as unknown as typeof spec.tests;
  oversized.stats = { ...oversized.stats, expected: 50_001, unexpected: 0, flaky: 0, skipped: 0 };
  expect(() => parseImportedPlaywrightReport(oversized)).toThrow("result limit");
});

it("does not keep the import action busy while its notification is unresolved", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-panel-"));
  const first = path.join(directory, "first.json");
  const second = path.join(directory, "second.json");
  const malformed = path.join(directory, "malformed.json");
  const expiredOne = path.join(directory, "expired-one.json");
  const expiredTwo = path.join(directory, "expired-two.json");
  const oversized = path.join(directory, "oversized.json");
  const future = path.join(directory, "future.json");
  const at = (startedAt: string) => ({ ...report(), stats: { ...report().stats, startTime: startedAt } });
  await fs.writeFile(first, JSON.stringify(at(new Date().toISOString())));
  await fs.writeFile(second, JSON.stringify(at(new Date(Date.now() + 1).toISOString())));
  await fs.writeFile(malformed, "PRIVATE_RAW_REPORT_CONTENT");
  await fs.writeFile(expiredOne, JSON.stringify(at("2000-01-01T00:00:00.000Z")));
  await fs.writeFile(expiredTwo, JSON.stringify(at("2001-01-01T00:00:00.000Z")));
  await fs.writeFile(future, JSON.stringify(at("2999-01-01T00:00:00.000Z")));
  await fs.writeFile(oversized, "");
  await fs.truncate(oversized, 16 * 1024 * 1024 + 1);
  let receive: ((value: unknown) => void) | undefined;
  const catalog = vi.fn();
  const panel = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({ webview: {
    html: "", asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (callback: (value: unknown) => void) => {receive = callback; return { dispose() {} };},
    postMessage: async (message: { type: string }) => {if (message.type === "catalog") {catalog(message);} return true;},
  }, dispose() {}, onDidDispose: () => ({ dispose() {} }) } as unknown as vscode.WebviewPanel);
  const opaque = Array.from({ length: 92 }, () => vscode.Uri.parse("untitled:report.json"));
  const picker = vi.spyOn(vscode.window, "showOpenDialog")
    .mockResolvedValueOnce([vscode.Uri.file(first), vscode.Uri.file(second), vscode.Uri.file(first), vscode.Uri.file(second),
      vscode.Uri.file(expiredOne), vscode.Uri.file(expiredTwo), vscode.Uri.file(oversized), vscode.Uri.file(malformed), vscode.Uri.file(future), ...opaque])
    .mockResolvedValue([vscode.Uri.file(first)]);
  const notice = vi.spyOn(vscode.window, "showInformationMessage").mockImplementation(() => new Promise(() => undefined));
  const warning = vi.spyOn(vscode.window, "showWarningMessage");
  const values = new Map<string, unknown>();
  const state = { keys: () => [...values.keys()], get: (key: string) => values.get(key), update: async () => undefined } as unknown as vscode.Memento;
  const view = new TestInsights({ storageUri: vscode.Uri.file(directory), extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext,
    ExtensionConfig.create(undefined, false), new DefectHistory(state, FeatureParser.create(Logger.create())), Logger.create(), () => "");
  try {
    await view.overview();
    view.open();
    receive?.({ type: "ready" });
    await vi.waitFor(() => expect(catalog).toHaveBeenCalledOnce());
    receive?.({ type: "import" });
    await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(catalog).toHaveBeenCalledTimes(2));
    expect(catalog.mock.calls[1]?.[0].selected).toBeTruthy();
    expect(warning.mock.calls[0]?.[0]).toContain("Imported 2 reports with 8 results. skipped 2 duplicates. skipped 2 expired reports. rejected 95 files");
    expect(warning.mock.calls[0]?.[0]).toContain("first.json: Already imported");
    expect(warning.mock.calls[0]?.[0]).toContain("expired-one.json: Outside your retention period");
    expect(warning.mock.calls[0]?.[0]).toContain("oversized.json: Exceeds the 16 MiB import limit");
    expect(warning.mock.calls[0]?.[0]).toContain("malformed.json: Could not be read as a Playwright JSON report");
    expect(warning.mock.calls[0]?.[0]).toContain("future.json: Has a start or end time in the future");
    expect(warning.mock.calls[0]?.[0]).not.toContain("PRIVATE_RAW_REPORT_CONTENT");
    expect(warning.mock.calls[0]?.[0]).toContain("1 additional files: import is limited to 100 files");
    expect(await fs.readdir(path.join(directory, "test-insights", "v1"))).toHaveLength(2);
    receive?.({ type: "import" });
    await vi.waitFor(() => expect(notice).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(picker).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(catalog).toHaveBeenCalledTimes(3));
  } finally {
    await view.dispose();
    panel.mockRestore();
    picker.mockRestore();
    notice.mockRestore();
    warning.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("copies the fixed import command without accepting webview text", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-copy-"));
  let receive: ((value: unknown) => void) | undefined;
  const posted: unknown[] = [];
  const panel = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({ webview: {
    html: "", asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (callback: (value: unknown) => void) => {receive = callback; return { dispose() {} };},
    postMessage: async (message: unknown) => {posted.push(message); return true;},
  }, dispose() {}, onDidDispose: () => ({ dispose() {} }) } as unknown as vscode.WebviewPanel);
  const clipboard = vi.spyOn(vscode.env.clipboard, "writeText");
  const values = new Map<string, unknown>();
  const state = { keys: () => [...values.keys()], get: (key: string) => values.get(key), update: async () => undefined } as unknown as vscode.Memento;
  const view = new TestInsights({ storageUri: vscode.Uri.file(directory), extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext,
    ExtensionConfig.create(undefined, false), new DefectHistory(state, FeatureParser.create(Logger.create())), Logger.create(), () => "");
  try {
    view.open();
    receive?.({ type: "ready" });
    receive?.({ type: "copyImportCommand", text: "untrusted clipboard value" });
    await vi.waitFor(() => expect(clipboard).toHaveBeenCalledWith(PLAYWRIGHT_IMPORT_COMMAND));
    await vi.waitFor(() => expect(posted).toContainEqual({ type: "copyImportCommand", copied: true }));
    clipboard.mockRejectedValueOnce(new Error("clipboard unavailable"));
    receive?.({ type: "copyImportCommand", text: "another untrusted value" });
    await vi.waitFor(() => expect(posted).toContainEqual({ type: "copyImportCommand", copied: false }));
  } finally {
    await view.dispose();
    clipboard.mockRestore();
    panel.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("reports a parsed import that workspace storage cannot save", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-no-storage-"));
  const input = path.join(directory, "report.json");
  await fs.writeFile(input, JSON.stringify({ ...report(), stats: { ...report().stats, startTime: new Date().toISOString() } }));
  let receive: ((value: unknown) => void) | undefined;
  const panel = vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue({ webview: { html: "", asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (callback: (value: unknown) => void) => {receive = callback; return { dispose() {} };}, postMessage: async () => true,
  }, dispose() {}, onDidDispose: () => ({ dispose() {} }) } as unknown as vscode.WebviewPanel);
  const picker = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValueOnce([vscode.Uri.file(input)]).mockResolvedValue(undefined);
  const warning = vi.spyOn(vscode.window, "showWarningMessage");
  const values = new Map<string, unknown>();
  const state = { keys: () => [...values.keys()], get: (key: string) => values.get(key), update: async () => undefined } as unknown as vscode.Memento;
  const view = new TestInsights({ extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext,
    ExtensionConfig.create(undefined, false), new DefectHistory(state, FeatureParser.create(Logger.create())), Logger.create(), () => "");
  try {
    view.open();
    receive?.({ type: "ready" });
    receive?.({ type: "import" });
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining("report.json: Could not be saved")));
    receive?.({ type: "import" });
    await vi.waitFor(() => expect(picker).toHaveBeenCalledTimes(2));
  } finally {
    await view.dispose();
    panel.mockRestore();
    picker.mockRestore();
    warning.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("rejects a report that starts in the future and keeps loading one saved earlier", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-import-future-"));
  const file = path.join(directory, "report.json");
  const save = (startedAt: number) => fs.writeFile(file, JSON.stringify({ ...report(),
    stats: { ...report().stats, startTime: new Date(startedAt).toISOString() } }));
  const history = new TestInsightsHistory(path.join(directory, "history"), () => 30, vi.fn());
  try {
    await save(Date.now() + 60_000);
    const run = await readImportedPlaywrightReport(file);
    expect(run.count).toBe(4);
    await save(Date.now() + 24 * 60 * 60 * 1000);
    await expect(readImportedPlaywrightReport(file)).rejects.toThrow("has a start or end time in the future");
    const ending = (minutesAhead: number) => ({ ...report(), stats: { ...report().stats,
      startTime: new Date(Date.now() - 60 * 60_000).toISOString(), duration: (60 + minutesAhead) * 60_000 } });
    expect(parseImportedPlaywrightReport(ending(-30)).count).toBe(4);
    expect(parseImportedPlaywrightReport(ending(4)).count).toBe(4);
    expect(() => parseImportedPlaywrightReport(ending(10))).toThrow("has a start or end time in the future");
    const saved = { ...run, startedAt: Date.now() + 24 * 60 * 60 * 1000 };
    await history.record(saved);
    await expect(history.catalog()).resolves.toMatchObject([{ id: run.id, startedAt: saved.startedAt }]);
  } finally {
    await history.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("warns once per session when full history rejects new runs and keeps every saved run", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-insights-full-"));
  const saved = path.join(directory, "test-insights", "v1");
  await fs.mkdir(saved, { recursive: true });
  const startedAt = Date.now();
  await Promise.all(Array.from({ length: 2_000 }, (_, index) => {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    return fs.writeFile(path.join(saved, `${id}.json`), JSON.stringify({ id, title: "Checkout", startedAt, elapsedMs: 1,
      state: "missing", count: 0, results: [] }));
  }));
  const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
  const state = { keys: () => [], get: () => undefined, update: async () => undefined } as unknown as vscode.Memento;
  const view = new TestInsights({ storageUri: vscode.Uri.file(directory), extensionUri: vscode.Uri.file(directory) } as vscode.ExtensionContext,
    ExtensionConfig.create(undefined, false), new DefectHistory(state, FeatureParser.create(Logger.create())), Logger.create(), () => "");
  try {
    for (const handle of [1, 2, 3]) {
      view.capture.begin(handle);
      await view.capture.seal(handle, { id: `10000000-0000-4000-8000-00000000000${handle}`, createdAt: startedAt, results: [], shards: [],
        preflight: [], selection: { kind: "suite" }, state: "complete" });
    }
    expect(warning.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("reached its storage limit")]);
    expect((await view.overview()).notice).toContain("reached its storage limit");
    expect(await fs.readdir(saved)).toHaveLength(2_000);
  } finally {
    await view.dispose();
    warning.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it("matches legacy summaries across CI roots while distinguishing nested suites and repeated attempts", () => {
  const nested = (root: string, title = "Payments") => {
    const input = report(root);
    return { ...input, suites: [{ title, suites: input.suites }] };
  };
  const legacy = (input: unknown) => legacyReportFingerprint(input, parseImportedPlaywrightReport(input));
  const first = legacy(nested("/ci/one"));
  expect(first).toMatch(/^[a-f\d]{64}$/u);
  expect(legacy(nested("/ci/two"))).toBe(first);
  expect(legacy(nested("/ci/one", "Refunds"))).not.toBe(first);

  const input = nested("/ci/one");
  const spec = input.suites[0]!.suites[0]!.specs[3]!;
  spec.tests.push(structuredClone(spec.tests[0]!));
  input.stats.expected++;
  expect(legacy(input)).not.toBe(first);
  const parsed = parseImportedPlaywrightReport(input);
  expect(legacyReportFingerprint(input, { ...parsed, results: parsed.results.slice(1) })).toBeUndefined();
});

it("handles incomplete legacy provenance without attributing results to the wrong source", () => {
  const input = report();
  const test = { results: [{ status: "passed", duration: 4 }] };
  const partial = { ...input, config: {}, stats: { ...input.stats, flaky: 0, unexpected: 0, skipped: 0 },
    suites: [{ specs: [{ title: "Approve", file: "checkout.spec.ts", tests: [test] }] }] };
  const run = parseImportedPlaywrightReport(partial);
  expect(run.results[0]).toMatchObject({ historyLimit: "config", source: "checkout.spec.ts" });
  expect(legacyReportFingerprint(partial, run)).toMatch(/^[a-f\d]{64}$/u);
  const noFile = { ...partial, suites: [{ specs: [{ title: "Approve", tests: [test] }] }] };
  expect(legacyReportFingerprint(noFile, parseImportedPlaywrightReport(noFile))).toBeUndefined();
  expect(legacyReportFingerprint({ ...partial, suites: [null] }, run)).toBeUndefined();
  expect(legacyReportFingerprint({}, run)).toBeUndefined();
});

it("rejects invalid report structure and retry durations that overflow only in aggregate", () => {
  expect(() => parseImportedPlaywrightReport([])).toThrow("not a JSON object");
  const input = report();
  const test = input.suites[0]!.specs[0]!.tests[0]!;
  test.results[0]!.duration = Number.MAX_SAFE_INTEGER;
  expect(() => parseImportedPlaywrightReport(input)).toThrow("unsafe test duration");
  Object.assign(test, { results: {} });
  expect(() => parseImportedPlaywrightReport(input)).toThrow("invalid test results");
});
