import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLLECTION_CONFIG_ENV, COLLECTION_LIMITS, COLLECTION_REPORT_ENV,
} from "../../core/standard-playwright/collection-report";
import CollectionReporter from "../../core/standard-playwright/collection-reporter";
import * as evidence from "../../core/standard-playwright/evidence";
import { jsonFrom, PROOF_DEBUG, PROOF_LIMITS, PROOF_VERSION,
  type ProofCase, type ProofManifest,
} from "../../core/standard-playwright/evidence";
import ProofReporter from "../../core/standard-playwright/reporter";
import { readProofReports } from "../../core/standard-playwright/result";
import { operationFixture } from "./helpers/standard-playwright-operation";

type PreprocessInput = Parameters<NonNullable<Reporter["preprocess"]>>[0];
type Project = FullConfig["projects"][number];

const passed: FullResult = { status: "passed", startTime: new Date(0), duration: 1 };

function project(manifest: ProofManifest, changes: Partial<Project> = {}): Project {
  return { name: "", testDir: manifest.mirrorRoot, repeatEach: manifest.repeats,
    retries: manifest.retries, dependencies: [], ...changes } as Project;
}

function config(manifest: ProofManifest, changes: Partial<FullConfig> = {}): FullConfig {
  const reporter: FullConfig["reporter"] = [[manifest.reporter]];
  if (manifest.selection) {reporter.push(["json"]);}
  return { version: PROOF_VERSION, configFile: manifest.mirrorConfig, rootDir: manifest.mirrorRoot, workers: 1,
    reporter, projects: [project(manifest)], ...changes } as FullConfig;
}

function testOf(item: ProofCase, file: string, changes: Partial<TestCase> = {}): TestCase {
  return { type: "test", id: item.id, location: { file: item.file, line: item.line, column: item.column },
    titlePath: () => ["", item.project, file, ...item.titlePath], repeatEachIndex: item.repeat, expectedStatus: "passed",
    parent: { project: () => ({ name: item.project }) }, ...changes } as TestCase;
}

function suiteOf(tests: TestCase[]): Suite {
  return { allTests: () => tests } as Suite;
}

function treeOf(tests: TestCase[], file: string, depth = 1): Suite {
  let entry = { type: "file", location: { file, line: 1, column: 1 }, entries: () => tests } as Suite;
  for (let index = 0; index < depth; index++) {
    const child = entry;
    entry = { type: "describe", entries: () => [child] } as Suite;
  }
  return entry;
}

function attempt(retry: number, status: TestResult["status"] = "passed"): TestResult {
  return { retry, status, workerIndex: retry + 3, parallelIndex: 0, attachments: [] } as unknown as TestResult;
}

let directory: string;

beforeEach(() => {directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sw-pw-reporter-")));});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

function proof(options: { selection?: boolean; debug?: boolean } = { selection: true }) {
  const fixture = operationFixture(directory, options);
  const { manifest, selected, sibling } = fixture;
  const test = testOf(selected, manifest.titleFile);
  const other = testOf(sibling, manifest.titleFile);
  const reporter = new ProofReporter({ manifestPath: fixture.manifestPath, binding: fixture.binding });
  const exclude = vi.fn();
  const effective = config(manifest);
  const input: PreprocessInput = { config: effective, suite: suiteOf([test, other]),
    testRun: { exclude, fail: vi.fn(), fixme: vi.fn(), skip: vi.fn(), skipSharding: vi.fn() },
  };
  return { ...fixture, reporter, input, effective, test, other, exclude };
}

describe("Playwright selection reporter", () => {
  it("writes the collected inventory without an execution permit or attempted test", async () => {
    const { reporter, effective, input, inventory, manifest, exclude } = proof({});
    expect(reporter.printsToStdio()).toBe(false);
    await reporter.preprocess(input);
    reporter.onBegin(effective, input.suite);
    reporter.onEnd(passed);
    expect(exclude).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(directory, "permit.json"))).toBe(false);
    await expect(readProofReports(directory, manifest, new AbortController().signal)).resolves.toEqual({
      cases: inventory.cases, attempts: [], status: "passed",
    });
  });

  it("excludes the sibling and records only the selected test's ordered attempts", async () => {
    const { reporter, effective, input, selected, test, other, exclude, inventory, manifest } = proof();
    await reporter.preprocess(input);
    expect(exclude.mock.calls).toEqual([[other]]);
    expect(jsonFrom(path.join(directory, "permit.json"))).toEqual({ token: manifest.token, selected });
    reporter.onBegin(effective, suiteOf([test]));
    const failed = attempt(0, "failed");
    failed.attachments.push({ name: "details", contentType: "text/plain", body: Buffer.from("first attempt") });
    failed.attachments.push({ name: "source", contentType: "text/plain", path: selected.file });
    const retried = attempt(1);
    for (const result of [failed, retried]) {
      reporter.onTestBegin(test, result);
      reporter.onStepBegin();
      reporter.onTestEnd(test, result);
    }
    reporter.onEnd(passed);
    expect(jsonFrom(path.join(directory, "reporter.json"))).toEqual({ token: manifest.token, status: "passed",
      cases: inventory.cases, attempts: [
        { retry: 0, worker: 3, parallel: 0, status: "failed" }, { retry: 1, worker: 4, parallel: 0, status: "passed" },
      ],
    });
  });

  it("writes debug completion only for the selected attempt", async () => {
    const { reporter, effective, input, test, manifest, selected } = proof({ selection: true, debug: true });
    await reporter.preprocess(input);
    reporter.onBegin(effective, suiteOf([test]));
    const result = attempt(0);
    reporter.onTestBegin(test, result);
    expect(fs.existsSync(path.join(directory, PROOF_DEBUG.completed))).toBe(false);
    reporter.onTestEnd(test, result);
    expect(jsonFrom(path.join(directory, PROOF_DEBUG.completed))).toEqual({ token: manifest.token, selected });
    expect(fs.existsSync(path.join(directory, `${PROOF_DEBUG.completed}.incoming`))).toBe(false);
  });

  it.each<[string, (manifest: ProofManifest) => Partial<FullConfig>]>([
    ["another Playwright version", () => ({ version: "1.63.0" })],
    ["a different config", (m) => ({ configFile: m.configFile })],
    ["a different root", (m) => ({ rootDir: path.dirname(m.configFile) })],
    ["extra workers", () => ({ workers: 2 })],
    ["a shard", () => ({ shard: { current: 1, total: 2 } })],
    ["global setup", () => ({ globalSetup: "/setup" })],
    ["global teardown", () => ({ globalTeardown: "/teardown" })],
    ["a web server", () => ({ webServer: { command: "node server.js" } })],
    ["an extra reporter", (m) => ({ reporter: [[m.reporter], ["json"], ["dot"]] })],
    ["a different selection reporter", () => ({ reporter: [["dot"], ["json"]] })],
    ["no JSON result", (m) => ({ reporter: [[m.reporter], ["dot"]] })],
    ["an extra project", (m) => ({ projects: [project(m), project(m)] })],
    ["another project name", (m) => ({ projects: [project(m, { name: "unexpected" })] })],
    ["another project test directory", (m) => ({ projects: [project(m, { testDir: m.specFile })] })],
    ["another repeat count", (m) => ({ projects: [project(m, { repeatEach: 2 })] })],
    ["another retry count", (m) => ({ projects: [project(m, { retries: 1 })] })],
    ["project dependencies", (m) => ({ projects: [project(m, { dependencies: ["setup"] })] })],
    ["project teardown", (m) => ({ projects: [project(m, { teardown: "teardown" })] })],
  ])("rejects %s before issuing a permit", (_name, change) => {
    const { reporter, input, manifest } = proof();
    expect(() => reporter.preprocess({ ...input, config: config(manifest, change(manifest)) })).toThrow(/effective Playwright configuration/u);
    expect(fs.existsSync(path.join(directory, "permit.json"))).toBe(false);
  });

  it("rejects missing operation binding and unexpected controller title paths", () => {
    const { reporter, input, test, other, manifest, selected } = proof();
    expect(() => new ProofReporter().preprocess(input)).toThrow(/no operation binding/u);
    for (const titlePath of [
      ["different root", "", manifest.titleFile, ...selected.titlePath],
      ["", "different project", manifest.titleFile, ...selected.titlePath],
      ["", "", "different.spec.cjs", ...selected.titlePath],
    ]) {
      expect(() => reporter.preprocess({ ...input, suite: suiteOf([{ ...test, titlePath: () => titlePath }, other]) }))
        .toThrow(/unexpected title path/u);
    }
  });

  it.each(["changed inventory", "unmatched selection"])("rejects a %s", (scenario) => {
    const { manifest, manifestPath, input, selected, inventory, bind } = proof();
    const changed = { ...selected, id: `${"b".repeat(20)}-${"b".repeat(20)}` };
    const selection = scenario === "changed inventory"
      ? { inventory: { ...inventory, cases: [changed, inventory.cases[1]!] }, selected }
      : { inventory, selected: changed };
    const binding = bind({ ...manifest, selection });
    expect(() => new ProofReporter({ manifestPath, binding }).preprocess(input)).toThrow(
      scenario === "changed inventory" ? /controller inventory changed/u : /must match exactly one case/u,
    );
  });

  it.each(["extra case", "empty suite", "different case", "late retry", "unrelated start", "unrelated end", "mismatched attempt",
    "unfinished attempt", "out-of-order finish", "unexpected expected status", "controller error"])("does not report success for %s", async (scenario) => {
    const { reporter, effective, input, test, other } = proof();
    await reporter.preprocess(input);
    const cases = scenario === "extra case" ? [test, other] : scenario === "empty suite" ? [] : scenario === "different case" ? [other] : [test];
    reporter.onBegin(effective, suiteOf(cases));
    if (scenario === "extra case" || scenario === "empty suite" || scenario === "different case") {
      expect(fs.existsSync(path.join(directory, "active"))).toBe(false);
    }
    const result = attempt(scenario === "late retry" || scenario === "out-of-order finish" ? 1 : 0);
    if (scenario === "out-of-order finish") {reporter.onTestBegin(test, attempt(0, "failed"));}
    reporter.onTestBegin(scenario === "unrelated start" ? other : test, result);
    if (scenario !== "unfinished attempt") {
      const ended = scenario === "unrelated end" ? other : scenario === "unexpected expected status" ? { ...test, expectedStatus: "failed" as const } : test;
      reporter.onTestEnd(ended, scenario === "mismatched attempt" ? attempt(0) : result);
    }
    if (scenario === "controller error") {reporter.onError();}
    reporter.onEnd(passed);
    expect(fs.existsSync(path.join(directory, "reporter.json"))).toBe(false);
  });

  it.each(["output", "steps"])("revokes an active operation at its %s budget", async (budget) => {
    const { reporter, input } = proof();
    await reporter.preprocess(input);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {throw new Error("Reporter terminated");});
    const diagnostic = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    if (budget === "output") {
      reporter.onStdOut(Buffer.alloc(PROOF_LIMITS.outputBytes - 2));
      reporter.onStdErr("é");
    } else {
      for (let index = 0; index < PROOF_LIMITS.steps; index++) {reporter.onStepBegin();}
    }
    expect(fs.existsSync(path.join(directory, "active"))).toBe(true);
    expect(() => budget === "output" ? reporter.onStdOut("x") : reporter.onStepBegin()).toThrow("Reporter terminated");
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("output or step limit"));
    expect(fs.existsSync(path.join(directory, "active"))).toBe(false);
  });
});

function collection(typescript = true) {
  const fixture = operationFixture(directory, { typescript });
  const { manifest, selected, sibling, root } = fixture;
  const report = path.join(directory, "inventory.json");
  vi.stubEnv(COLLECTION_CONFIG_ENV, manifest.configFile);
  vi.stubEnv(COLLECTION_REPORT_ENV, report);
  const effective = config(manifest, { configFile: manifest.configFile, projects: [project(manifest, { testDir: root })] });
  const reporter = new CollectionReporter();
  const test = testOf(selected, manifest.titleFile);
  const other = testOf(sibling, manifest.titleFile);
  const tree = treeOf([test, other], manifest.specFile);
  return { ...fixture, report, effective, reporter, test, other, tree };
}

describe("Playwright collection reporter", () => {
  it.each([true, false])("writes positions and case identity for an admitted suite (TypeScript: %s)", (typescript) => {
    vi.spyOn(evidence, "supportsProofRuntime").mockReturnValue(true);
    const { reporter, effective, tree, report, inventory, manifest } = collection(typescript);
    expect(reporter.version()).toBe("v2");
    expect(reporter.printsToStdio()).toBe(true);
    reporter.onConfigure(effective);
    reporter.onBegin(tree);
    expect(reporter.onEnd(passed)).toBeUndefined();
    expect(jsonFrom(report)).toEqual({ cases: inventory.cases, supportedRuntime: true,
      ...(typescript ? { runnable: { configDigest: manifest.configDigest,
        specs: [{ file: manifest.specFile, digest: manifest.specDigest }],
      } } : {}),
    });
  });

  it("keeps unsupported suites and runtimes navigable without runnable source hints", () => {
    const runtime = vi.spyOn(evidence, "supportsProofRuntime").mockReturnValue(false);
    const { reporter, effective, tree, report, manifest, inventory } = collection();
    reporter.onConfigure(effective);
    reporter.onBegin(tree);
    reporter.onEnd(passed);
    expect(jsonFrom(report)).toEqual({ cases: inventory.cases, supportedRuntime: false });
    fs.rmSync(report);
    runtime.mockReturnValue(true);
    fs.appendFileSync(manifest.specFile, "\ntest.skip('read only', () => {});\n");
    reporter.onEnd(passed);
    expect(jsonFrom(report)).toEqual({ cases: inventory.cases, supportedRuntime: true,
      runnable: { configDigest: manifest.configDigest, specs: [] },
    });
    fs.rmSync(report);
    fs.appendFileSync(manifest.configFile, "\nexport const otherConfiguration = true;\n");
    reporter.onEnd(passed);
    expect(jsonFrom(report)).toEqual({ cases: inventory.cases, supportedRuntime: true });
  });

  it.each(["wrong version", "wrong config", "missing config binding", "too many projects", "colliding visible names",
    "invisible name", "outside test directory"])("fails configuration for %s before collection", (scenario) => {
    const { reporter, effective, manifest, root, report } = collection();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {throw new Error("Collection terminated");});
    if (scenario === "wrong version") {effective.version = "1.63.0";}
    if (scenario === "wrong config") {effective.configFile = manifest.mirrorConfig;}
    if (scenario === "missing config binding") {vi.stubEnv(COLLECTION_CONFIG_ENV, undefined);}
    const local = { testDir: root };
    if (scenario === "too many projects") {effective.projects = Array.from({ length: 33 }, (_, index) => project(manifest, { ...local, name: String(index) }));}
    if (scenario === "colliding visible names") {effective.projects = [project(manifest, local), project(manifest, { ...local, name: "Default project" })];}
    if (scenario === "invisible name") {effective.projects = [project(manifest, { ...local, name: "\u200d" })];}
    if (scenario === "outside test directory") {effective.projects = [project(manifest, { testDir: directory })];}
    expect(() => reporter.onConfigure(effective)).toThrow("Collection terminated");
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(fs.existsSync(report)).toBe(false);
  });

  it.each(["unconfigured", "oversized identity", "helper registration", "missing file suite", "deep suite", "too many cases",
    "reported error", "missing error message", "unexpected execution", "failed run", "missing report path"])("does not publish inventory for %s", async (scenario) => {
    const { reporter, effective, manifest, test, tree, report } = collection();
    const diagnostic = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    if (scenario !== "unconfigured") {reporter.onConfigure(effective);}
    if (scenario === "oversized identity") {reporter.onBegin(treeOf([{ ...test, id: "x".repeat(COLLECTION_LIMITS.titleBytes + 1) }], manifest.specFile));}
    else if (scenario === "helper registration") {reporter.onBegin(treeOf([test], manifest.configFile));}
    else if (scenario === "missing file suite") {reporter.onBegin({ type: "root", entries: () => [test] } as Suite);}
    else if (scenario === "deep suite") {reporter.onBegin(treeOf([test], manifest.specFile, COLLECTION_LIMITS.titleDepth + 2));}
    else if (scenario === "too many cases") {reporter.onBegin(treeOf(Array.from({ length: COLLECTION_LIMITS.cases + 1 }, () => test), manifest.specFile));}
    else {reporter.onBegin(tree);}
    if (scenario === "reported error") {
      reporter.onError({ message: "x".repeat(2_048) });
      reporter.onError({ message: "second error" });
    }
    if (scenario === "missing error message") {reporter.onError({});}
    if (scenario === "unexpected execution") {reporter.onTestBegin();}
    if (scenario === "missing report path") {vi.stubEnv(COLLECTION_REPORT_ENV, undefined);}
    await expect(reporter.onEnd(scenario === "failed run" ? { ...passed, status: "failed" } : passed)).resolves.toEqual({ status: "failed" });
    expect(fs.existsSync(report)).toBe(false);
    if (scenario === "reported error") {expect(diagnostic).toHaveBeenCalledExactlyOnceWith(`${"x".repeat(1_024)}\n`);}
    if (scenario === "missing error message") {expect(diagnostic).toHaveBeenCalledWith("Playwright reported a collection error.\n");}
  });
});
