import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { FullConfig, Suite, TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIVE_REPORT_FILE_ENV } from "../../core/live-reporter-protocol";
import { RuntimeObservationCapture, runtimeObservationRequest } from "../../core/runtime-observation-capture";
import { RUNTIME_REPORT_ENV, runtimeAttemptLimit, runtimeLocationLimit, runtimeReportBytes,
  runtimeReportFooter } from "../../core/runtime-report-protocol";
import SpecwrightLiveReporter from "../../test-providers/specwright-live-reporter";
import type { Logger } from "../../utils/logger";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { renderRuntimeObservations } from "../../webview/impact-runtime";

const privateText = "do not retain: https://internal.example/secret";
const rows = [8, 9].map(line => ({ file: "checkout.feature", line }));
const testSource = "\n".repeat(20);
let root: string;
let spec: string;
let runtime: string;
let parser: PlaywrightJsonParser;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-runtime-"));
  spec = path.join(root, "checkout.feature.spec.ts");
  runtime = path.join(root, "runtime.jsonl");
  fs.writeFileSync(path.join(root, "checkout.feature"), testSource);
  fs.writeFileSync(spec, `// Generated from: checkout.feature
const bddFileData = [ // bdd-data-start
{ "pwTestLine": 10, "pickleLine": 8, "steps": [{ "pwStepLine": 11, "gherkinStepLine": 4 }] },
{ "pwTestLine": 20, "pickleLine": 9, "steps": [{ "pwStepLine": 21, "gherkinStepLine": 4 }] },
]; // bdd-data-end
`);
  vi.stubEnv(LIVE_REPORT_FILE_ENV, path.join(root, "live.jsonl"));
  vi.stubEnv(RUNTIME_REPORT_ENV, runtime);
  parser = PlaywrightJsonParser.create({ warn: vi.fn() } as unknown as Logger);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function test(project: string, line: number, repetition = 0): TestCase {
  return {
    title: privateText, titlePath: () => [privateText], id: `${project}:${line}:${repetition}`,
    location: { file: spec, line, column: 1 }, repeatEachIndex: repetition,
    retries: 1, expectedStatus: "passed", parent: { project: () => ({ name: project }) },
  } as TestCase;
}

function step(file: string, line: number, category: string, steps: TestStep[] = [], error?: { message: string }): TestStep {
  return {
    title: privateText, titlePath: () => [privateText], category, duration: 1, startTime: new Date(),
    location: { file, line, column: 1 }, steps, annotations: [], attachments: [],
    params: { value: privateText }, ...(error && { error }),
  };
}

function result(retry: number, workerIndex: number, start: number, status: TestResult["status"], steps: TestStep[]): TestResult {
  return { retry, workerIndex, startTime: new Date(1_700_000_000_000 + start), status, duration: 1, steps } as TestResult;
}

function reporter(tests: TestCase[]): SpecwrightLiveReporter {
  const reporter = new SpecwrightLiveReporter();
  reporter.onBegin({ rootDir: root } as FullConfig, { allTests: () => tests } as Suite);
  return reporter;
}

function rawReport(tests: readonly [TestCase, TestResult[]][]) {
  return { config: { rootDir: root }, suites: [{ specs: tests.map(([test, attempts]) => {
    const name = test.parent.project()?.name ?? "";
    return {
      file: path.basename(spec), line: test.location.line,
      title: privateText,
      tests: [{ projectId: name, projectName: name, expectedStatus: "passed",
        results: attempts.map(({ retry, status, startTime, workerIndex }) => ({ retry, status, startTime, workerIndex, duration: 1 })) }],
    };
  }) }] };
}

function report(tests: readonly [TestCase, TestResult[]][]) {
  return parser.inspect(JSON.stringify(rawReport(tests)), true);
}

function capture() {
  const sources = new Map(["checkout.feature", "pay.ts"].map(file => [file, { text: testSource }]));
  return new RuntimeObservationCapture(runtimeObservationRequest("local checkout", sources), root, rows);
}

function writeRuntimeLines(lines: readonly string[]): void {
  const payload = lines.map(line => `${line}\n`).join("");
  fs.writeFileSync(runtime, `${payload}${runtimeReportFooter(createHash("sha256").update(payload), lines.length, true)}\n`);
}

it("keeps reached BDD, code and assertion locations on the matching example, project, repetition and retry", () => {
  const visa = test("checkout", 10);
  const amex = test("checkout", 20);
  const otherProject = test("mobile", 10);
  const repeat = test("checkout", 10, 1);
  const observer = reporter([visa, amex, otherProject, repeat]);
  const code = path.join(root, "pay.ts");
  const visaFailure = result(0, 1, 1, "failed", [step(spec, 11, "test.step", [step(code, 3, "test.step", [
    step(code, 4, "expect", [], { message: privateText }),
  ])])]);
  const amexFirst = result(0, 2, 1, "passed", [step(spec, 21, "test.step", [step(code, 7, "test.step"), step(code, 8, "expect")])]);
  const mobile = result(0, 3, 1, "passed", [step(code, 10, "expect")]);
  const visaRetry = result(1, 4, 2, "passed", [step(code, 5, "test.step", [step(code, 6, "expect")])]);
  const visaRepeat = result(0, 5, 1, "passed", [step(code, 15, "test.step")]);
  observer.onTestEnd(visa, visaFailure);
  observer.onTestEnd(amex, amexFirst);
  observer.onTestEnd(otherProject, mobile);
  observer.onTestEnd(visa, visaRetry);
  observer.onTestEnd(repeat, visaRepeat);
  observer.onEnd();

  expect(fs.readFileSync(runtime, "utf8")).not.toContain(privateText);
  const saved = capture();
  saved.collect(runtime, report([[visa, [visaFailure, visaRetry]], [amex, [amexFirst]], [otherProject, [mobile]], [repeat, [visaRepeat]]]));
  const observations = saved.snapshot(true);
  expect(observations).toMatchObject({ environment: "local checkout", incomplete: false });
  expect(observations.attempts.map(({ line, project, repetition, attempt, status, locations }) =>
    [line, project, repetition, attempt, status, locations.map(location => [location.kind, location.file, location.line,
      location.kind === "assertion" ? location.outcome : undefined])])).toEqual([
    [8, "checkout", 1, 1, "failed", [["bdd-step", "checkout.feature", 4, undefined], ["step", "pay.ts", 3, undefined],
      ["assertion", "pay.ts", 4, "failed"]]],
    [9, "checkout", 1, 1, "passed", [["bdd-step", "checkout.feature", 4, undefined], ["step", "pay.ts", 7, undefined],
      ["assertion", "pay.ts", 8, "passed"]]],
    [8, "mobile", 1, 1, "passed", [["assertion", "pay.ts", 10, "passed"]]],
    [8, "checkout", 1, 2, "passed", [["step", "pay.ts", 5, undefined], ["assertion", "pay.ts", 6, "passed"]]],
    [8, "checkout", 2, 1, "passed", [["step", "pay.ts", 15, undefined]]],
  ]);
});

it("rejects a reporter attempt without a matching report and leaves omitted locations unknown", () => {
  const visa = test("checkout", 10);
  const amex = test("checkout", 20);
  const observer = reporter([visa, amex]);
  const invalid = step(path.join(root, "other.ts"), 3, "expect");
  const valid = step(path.join(root, "pay.ts"), 7, "expect");
  const visaFirst = result(0, 1, 1, "failed", [invalid, ...Array<TestStep>(runtimeLocationLimit + 1).fill(valid)]);
  const amexFirst = result(0, 2, 1, "passed", [valid]);
  observer.onTestEnd(visa, visaFirst);
  observer.onTestEnd(amex, amexFirst);
  observer.onEnd();

  const saved = capture();
  const mismatched = result(0, 2, 3, "passed", [valid]);
  saved.collect(runtime, report([[visa, [visaFirst]], [amex, [mismatched]]]));
  const observations = saved.snapshot(true);
  expect(observations.incomplete).toBe(true);
  expect(observations.attempts).toHaveLength(1);
  expect(observations.attempts[0]).toMatchObject({ line: 8, truncated: true,
    locations: Array(runtimeLocationLimit - 1).fill({ file: "pay.ts", line: 7, kind: "assertion", outcome: "passed" }) });

  const missing = capture();
  missing.collect(undefined, report([[visa, [visaFirst]]]));
  expect(missing.snapshot(true)).toEqual({ environment: "local checkout", attempts: [], incomplete: true });
});

it("keeps the primary reporter running if the runtime channel is absent, unwritable or malformed", () => {
  const visa = test("checkout", 10);
  const visaFirst = result(0, 1, 1, "failed", [step(path.join(root, "pay.ts"), 6, "expect")]);
  vi.stubEnv(RUNTIME_REPORT_ENV, undefined);
  const untraced = reporter([visa]);
  untraced.onTestEnd(visa, visaFirst);
  untraced.onEnd();
  expect(fs.existsSync(runtime)).toBe(false);

  vi.stubEnv(RUNTIME_REPORT_ENV, runtime);
  const traced = reporter([visa]);
  fs.rmSync(runtime);
  fs.mkdirSync(runtime);
  traced.onTestEnd(visa, visaFirst);
  traced.onEnd();
  const liveFile = fs.readFileSync(path.join(root, "live.jsonl"), "utf8");
  expect(liveFile.split("\n").filter(line => line.includes('"status":"failed"'))).toHaveLength(2);
  fs.rmdirSync(runtime);

  const parsed = report([[visa, [visaFirst]]]);
  const saved = capture();
  for (const content of ["invalid json\n", "{}\ncomplete\n", "x".repeat(256 * 1024)]) {
    fs.writeFileSync(runtime, content);
    saved.collect(runtime, parsed);
  }
  fs.rmSync(runtime);
  saved.collect(runtime, parsed);
  expect(saved.snapshot(true)).toEqual({ environment: "local checkout", attempts: [], incomplete: true });
});

it("renders a location independently from assertion outcomes and shows missing attempts as unknown", () => {
  const dom = new JSDOM("<main></main>");
  vi.stubGlobal("document", dom.window.document);
  try {
    const parent = dom.window.document.querySelector("main")!;
    const approval = rows.map((row, index) => ({ ...row, label: index === 0 ? "Visa" : "Amex", reason: "Mapped" }));
    renderRuntimeObservations(parent, approval, undefined, "complete");
    expect(parent.textContent).toContain("Runtime observations are unknown for this run.");
    parent.replaceChildren();
    renderRuntimeObservations(parent, approval, { environment: "local checkout", incomplete: false, attempts: [{
      file: "checkout.feature", line: 8, project: "checkout", projectId: "checkout", invocation: 1, repetition: 1,
      attempt: 1, status: "failed", truncated: true, locations: [
        { file: "checkout.feature", line: 4, kind: "bdd-step" }, { file: "pay.ts", line: 11, kind: "step" },
        { file: "pay.ts", line: 12, kind: "assertion", outcome: "unknown" },
      ],
    }, {
      file: "checkout.feature", line: 8, project: "", projectId: "", invocation: 1, repetition: 2,
      attempt: 1, status: "skipped", truncated: false, locations: [],
    }] }, "partial");
    const observed = parent.querySelector('[data-project="checkout"]')!;
    expect(observed.querySelector('[data-evidence="reached"]')?.textContent).toBe("Reached step locationscheckout.feature:4 · BDD steppay.ts:11");
    expect(observed.querySelector('[data-evidence="assertions"]')?.textContent).toBe("Assertion evidencepay.ts:12 · unknown");
    expect(parent.querySelector('[data-project=""]')?.textContent).toContain("Default project · Attempt 1 · Skipped · Repetition 2");
    expect(parent.querySelector('[data-runtime-row="checkout.feature:9"]')?.textContent).toContain("Runtime observations are unknown for this test.");
    expect(parent.textContent).toContain("Some runtime observations are unavailable.");
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
});

it("retains recorded locations from an incomplete attempt while skipped and unknown locations stay absent", () => {
  const visa = test("", 10);
  vi.spyOn(visa.parent, "project").mockReturnValue(undefined);
  const unmapped = test("", 99);
  const observer = reporter([visa, unmapped]);
  const source = path.join(root, "pay.ts");
  const open = { ...step(source, 7, "expect"), duration: -1 };
  Reflect.deleteProperty(open, "annotations");
  const unlocated = step(source, 9, "expect");
  delete unlocated.location;
  const skipped = step(source, 10, "test.step");
  skipped.annotations = [{ type: "skip" }];
  const overAnnotated = step(source, 11, "test.step");
  overAnnotated.annotations = Array<{ type: string }>(2049).fill({ type: "other" });
  const outside = step(path.join(root, "..", "outside.ts"), 13, "expect");
  const deep = Array.from({ length: 34 }).reduce<TestStep>(
    child => step(source, 12, "hook", [child]), step(source, 14, "test.step")
  );
  const wrongOwner = step(spec, 21, "test.step");
  const first = result(0, 1, 1, "timedOut", [open, unlocated, skipped, overAnnotated, outside, deep, wrongOwner]);
  const second = result(1, 1, 2, "skipped", []);
  const third = result(2, 1, 3, "interrupted", []);
  const malformed = result(3, 1, NaN, "interrupted", []);
  for (const attempt of [first, second, third, malformed]) {observer.onTestEnd(visa, attempt);}
  observer.onTestEnd(unmapped, first);
  observer.onEnd();
  const saved = capture();
  const json = rawReport([[visa, [first, second, third]], [unmapped, [first]]]);
  Reflect.deleteProperty(json.suites[0]?.specs[0]?.tests[0] ?? {}, "projectName");
  saved.collect(runtime, parser.inspect(JSON.stringify(json), true));
  expect(saved.snapshot(false)).toMatchObject({ incomplete: true, attempts: [
    { status: "timedOut", project: "", attempt: 1, truncated: true,
      locations: [{ file: "pay.ts", line: 7, kind: "assertion", outcome: "unknown" }] },
    { status: "skipped", project: "", attempt: 2, truncated: false, locations: [] },
    { status: "interrupted", project: "", attempt: 3, truncated: false, locations: [] },
  ] });
});

it.each([["Default project", "Default project"], ["", "1"]])("distinguishes project %s with ID %s from the unnamed default and marks missing results", (name, id) => {
  const first = test("checkout", 10);
  const second = { ...test("checkout", 10), id: "checkout1:10:0" } as TestCase;
  const unnamed = test("", 10);
  const namedDefault = { ...test(name, 10), id: id + ":10:0" } as TestCase;
  const missing = test("mobile", 10);
  const observer = reporter([first, second, unnamed, namedDefault, missing]);
  const attempt = (worker: number) => result(0, worker, 1, "passed", [step(path.join(root, "pay.ts"), 7, "test.step")]);
  const staging = attempt(1);
  const production = attempt(2);
  observer.onTestEnd(first, staging);
  observer.onTestEnd(second, production);
  const defaultAttempt = attempt(3);
  const namedAttempt = attempt(4);
  observer.onTestEnd(unnamed, defaultAttempt);
  observer.onTestEnd(namedDefault, namedAttempt);
  observer.onEnd();
  const json = rawReport([[first, [staging]], [second, [production]], [unnamed, [defaultAttempt]], [namedDefault, [namedAttempt]], [missing, []]]);
  const productionReport = json.suites[0]?.specs[1]?.tests[0];
  if (productionReport) {productionReport.projectId = "checkout1";}
  const secondDefault = json.suites[0]?.specs[3]?.tests[0];
  if (secondDefault) {secondDefault.projectId = id;}
  const config = { ...json.config, projects: [
    { id: "checkout", metadata: { environment: "staging" } },
    { id: "checkout1", metadata: { environment: "production" } },
    { id: "", metadata: { environment: "default staging" } },
  ] };
  const saved = new RuntimeObservationCapture(runtimeObservationRequest("local checkout", new Map([["pay.ts", { text: testSource }]])),
    root, rows.slice(0, 1));
  saved.collect(runtime, parser.inspect(JSON.stringify({ ...json, config }), true));
  const evidence = saved.snapshot(true);
  expect(evidence).toMatchObject({ incomplete: true, attempts: [
    { project: "checkout", projectId: "checkout", environment: "staging" },
    { project: "checkout", projectId: "checkout1", environment: "production" },
    { project: "", projectId: "", environment: "default staging" },
    { project: name, projectId: id },
  ] });
  expect(evidence.attempts).toHaveLength(4);

  const dom = new JSDOM("<main></main>");
  vi.stubGlobal("document", dom.window.document);
  try {
    const parent = dom.window.document.querySelector("main")!;
    renderRuntimeObservations(parent, [{ file: "checkout.feature", line: 8, label: "Visa" }], evidence, "complete");
    expect(parent.textContent).toContain("Environment local checkout (run label)");
    expect(parent.querySelector('[data-project-id="checkout"]')?.textContent).toContain("checkout (checkout) · Attempt 1 · Passed · Environment staging");
    expect(parent.querySelector('[data-project-id="checkout1"]')?.textContent).toContain("checkout (checkout1) · Attempt 1 · Passed · Environment production");
    expect(parent.querySelector('[data-project-id=""]')?.textContent).toContain("Default project (default ID) · Attempt 1 · Passed · Environment default staging");
    expect(parent.querySelector(`[data-project-id="${id}"]`)?.textContent).toContain(`Default project (${id}) · Attempt 1 · Passed`);
    expect(parent.textContent).toContain("Some runtime observations are unavailable.");
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
});

it("rejects duplicate, unbound and malformed records before attributing observations", () => {
  const visa = test("checkout", 10);
  const amex = test("checkout", 20);
  const observer = reporter([visa, amex]);
  const first = result(0, 1, 1, "failed", [step(path.join(root, "pay.ts"), 7, "expect")]);
  const second = result(0, 2, 1, "passed", [step(path.join(root, "pay.ts"), 8, "expect")]);
  observer.onTestEnd(visa, first);
  observer.onTestEnd(amex, second);
  observer.onEnd();
  const original = fs.readFileSync(runtime, "utf8");
  const [firstLine, secondLine] = original.trim().split("\n");
  if (!firstLine || !secondLine) {throw new Error("Runtime reporter did not retain both attempts.");}
  const duplicated = capture();
  writeRuntimeLines([firstLine, firstLine, secondLine]);
  const duplicateReport = report([[visa, [first]], [visa, [first]], [amex, [second]]]);
  duplicated.collect(runtime, duplicateReport);
  expect(duplicated.snapshot(true).attempts.map(({ line }) => line)).toEqual([9]);

  writeRuntimeLines([firstLine, secondLine]);
  const metadata = rawReport([[visa, [first]], [amex, [second]]]);
  const visaReport = metadata.suites[0]?.specs[0]?.tests[0];
  const amexReport = metadata.suites[0]?.specs[1]?.tests[0];
  Reflect.deleteProperty(visaReport ?? {}, "projectId");
  Reflect.deleteProperty(amexReport?.results[0] ?? {}, "startTime");
  const unbound = capture();
  unbound.collect(runtime, parser.inspect(JSON.stringify(metadata), true));
  unbound.collect(runtime, parser.inspect(JSON.stringify(rawReport([[visa, [first]]]))));
  expect(unbound.snapshot(true)).toMatchObject({ incomplete: true, attempts: [] });

  const malformed = capture();
  const entry = JSON.parse(firstLine) as Record<string, unknown>;
  for (const location of [null, { file: path.join(root, "pay.ts"), line: 1, kind: "unsupported" }]) {
    writeRuntimeLines([JSON.stringify({ ...entry, locations: [location] })]);
    malformed.collect(runtime, report([[visa, [first]]]));
  }
  expect(malformed.snapshot(true)).toMatchObject({ incomplete: true, attempts: [] });

  const tampered = capture();
  const changedLocation = { file: path.join(root, "pay.ts"), line: 20, kind: "assertion", outcome: "passed" };
  fs.writeFileSync(runtime, original.replace(firstLine, JSON.stringify({ ...entry, repetition: 32, locations: [changedLocation] })));
  tampered.collect(runtime, report([[visa, [first]], [amex, [second]]]));
  expect(tampered.snapshot(true)).toMatchObject({ incomplete: true, attempts: [] });
});

it("bounds both temporary bytes and retained attempts across runner invocations", () => {
  const visa = test("checkout", 10);
  const longFile = path.join(root, "x".repeat(160), "x".repeat(160), "x".repeat(85) + ".ts");
  const expensive = Array<TestStep>(runtimeLocationLimit).fill(step(longFile, 7, "expect"));
  const trials = Array.from({ length: 9 }, (_, i) => result(i, i + 1, i + 1, "passed", expensive));
  const saved = new RuntimeObservationCapture({ environment: "local checkout", hasLine: () => true }, root, rows.slice(0, 1));
  for (let invocation = 0; invocation < 3; invocation++) {
    fs.rmSync(runtime, { force: true });
    const observer = reporter([visa]);
    for (const trial of trials) {observer.onTestEnd(visa, trial);}
    observer.onEnd();
    expect(fs.statSync(runtime).size).toBeLessThanOrEqual(runtimeReportBytes);
    expect(fs.readFileSync(runtime, "utf8")).toMatch(/\nincomplete:\d+:[a-f0-9]{64}\n$/u);
    saved.collect(runtime, report([[visa, trials]]));
  }
  expect(saved.snapshot(true)).toMatchObject({ incomplete: true });
  expect(saved.accepting).toBe(false);
  expect(saved.snapshot(true).attempts.length).toBeLessThan(trials.length);
  expect(saved.snapshot(true).attempts.length).toBeGreaterThan(0);

  fs.rmSync(runtime);
  const observer = reporter([visa]);
  const short = [step(path.join(root, "pay.ts"), 1, "test.step")];
  const repetitions = Array.from({ length: runtimeAttemptLimit + 1 }, (_, i) => result(i, i + 1, i + 1, "passed", short));
  for (const trial of repetitions) {observer.onTestEnd(visa, trial);}
  observer.onEnd();
  expect(fs.readFileSync(runtime, "utf8").trim().split("\n")).toHaveLength(runtimeAttemptLimit + 1);
  const counted = capture();
  counted.collect(runtime, report([[visa, repetitions]]));
  expect(counted.snapshot(true).attempts).toHaveLength(runtimeAttemptLimit);
  expect(counted.accepting).toBe(false);
});
