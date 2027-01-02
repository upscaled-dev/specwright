import type { TestInfo } from "@playwright/test";
import type { Suite } from "@playwright/test/reporter";
import * as fs from "node:fs";
import * as inspector from "node:inspector";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProofConfig, loadProofSpec } from "../../core/standard-playwright/bridge";
import * as evidence from "../../core/standard-playwright/evidence";
import { readProofReports, reconcileProof } from "../../core/standard-playwright/result";
import { operationFixture, proofReportFixture } from "./helpers/standard-playwright-operation";

vi.mock(import("node:inspector"), async (original) => ({
  ...await original(), open: vi.fn(), url: vi.fn(), waitForDebugger: vi.fn(),
}));

const inspectorUrl = "ws://127.0.0.1:12345/fd786582-270c-4d05-88c2-94257830503e";
let directory: string;

beforeEach(() => {directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sw-pw-evidence-")));});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the Playwright proof bridge", () => {
  beforeEach(() => {vi.spyOn(evidence, "supportsProofRuntime").mockReturnValue(true);});

  it.each([false, true])("loads verified config bytes and replaces runner-controlled settings (TypeScript: %s)", (typescript) => {
    const { manifest, manifestPath, binding } = operationFixture(directory, { typescript });
    expect(loadProofConfig(manifestPath, manifest.mirrorConfig, binding)).toMatchObject({
      retries: 2, testDir: manifest.mirrorRoot, testMatch: typescript ? "**/*.spec.ts" : "**/*.spec.cjs",
      workers: 1, timeout: 5_000, globalTimeout: evidence.PROOF_LIMITS.runMs - 1_000,
      outputDir: path.join(directory, "output"), preserveOutput: "never", updateSnapshots: "none",
      captureGitInfo: { commit: false, diff: false }, reporter: [[manifest.reporter, { manifestPath, binding }]],
    });
  });

  it("uses the debug budget and requires the selection and JSON reporters", () => {
    const { manifest, manifestPath, binding } = operationFixture(directory, { selection: true, debug: true });
    expect(loadProofConfig(manifestPath, manifest.mirrorConfig, binding)).toMatchObject({
      retries: 0, timeout: evidence.PROOF_DEBUG.runMs, globalTimeout: evidence.PROOF_DEBUG.runMs,
      reporter: [[manifest.reporter, { manifestPath, binding }], ["json", { outputFile: path.join(directory, "report.json") }]],
    });
  });

  it.each(["unsupported runtime", "wrong mirror", "wrong binding", "inactive", "changed mirror", "changed source", "invalid config export", "changed tsconfig"])(
    "refuses to load a config with %s", (scenario) => {
      const { manifest, manifestPath, binding, bind } = operationFixture(directory, { typescript: scenario === "changed tsconfig" });
      const mirror = scenario === "wrong mirror" ? manifest.mirrorSpec : manifest.mirrorConfig;
      let key = binding;
      let expected: string;
      switch (scenario) {
        case "unsupported runtime":
          vi.mocked(evidence.supportsProofRuntime).mockReturnValue(false);
          expected = "outside the proof";
          break;
        case "wrong mirror": expected = "unexpected location"; break;
        case "wrong binding": key = "other operation"; expected = "manifest differs"; break;
        case "inactive": fs.writeFileSync(path.join(directory, "active"), "revoked token"); expected = "no longer active"; break;
        case "changed mirror": fs.appendFileSync(manifest.mirrorSpec, "// changed\n"); expected = "bridge changed"; break;
        case "changed source": fs.appendFileSync(manifest.specFile, "// changed\n"); expected = "changed after admission"; break;
        case "changed tsconfig": fs.writeFileSync(path.join(directory, "tsconfig.json"), '{"compilerOptions":{}}\n'); expected = "private TypeScript config changed"; break;
        default: {
          const invalid = "module.exports = [];\n";
          fs.writeFileSync(manifest.configFile, invalid);
          fs.writeFileSync(path.join(directory, "config.source"), invalid);
          key = bind({ ...manifest, configDigest: evidence.proofDigest(invalid) });
          expected = "did not load a config object";
        }
      }
      expect(() => loadProofConfig(manifestPath, mirror, key)).toThrow(expected);
    },
  );

  function prepareWorker(options: { debug?: boolean; selection?: boolean } = { selection: true }) {
    const fixture = operationFixture(directory, options);
    const { manifest, selected, manifestPath, binding } = fixture;
    const fromTest = createRequire(manifest.testPackage);
    const runner = path.dirname(fromTest.resolve("playwright/package.json"));
    type FileSuite = Suite & { _hooks: Array<{ type: string; fn: (fixtures: object, info: TestInfo) => void }> };
    const { test: { Suite: FileSuite } } = fromTest("playwright/lib/common") as {
      test: { Suite: new (title: string, type: "file") => FileSuite };
    };
    const { setCurrentlyLoadingFileSuite } = fromTest(path.join(runner, "lib", "globals.js")) as {
      setCurrentlyLoadingFileSuite: (suite: FileSuite | undefined) => void;
    };
    const loaded = new FileSuite(manifest.titleFile, "file");
    setCurrentlyLoadingFileSuite(loaded);
    try {loadProofSpec(manifestPath, manifest.mirrorSpec, binding);}
    finally {setCurrentlyLoadingFileSuite(undefined);}
    expect(loaded.allTests().map((test) => test.title)).toEqual(["pays for the order", "leaves the cart unchanged"]);
    expect(loaded._hooks.map(({ type }) => type)).toEqual(["beforeEach"]);
    const [hook] = loaded._hooks;
    if (!hook) {throw new Error("Expected the worker permission hook.");}
    const info = { testId: selected.id, project: { name: selected.project }, file: selected.file,
      titlePath: [manifest.titleFile, ...selected.titlePath], line: selected.line, column: selected.column,
      repeatEachIndex: selected.repeat, retry: 0, workerIndex: 3, parallelIndex: 0,
    } as TestInfo;
    const permit = { token: manifest.token, selected };
    evidence.writeEvidence(path.join(directory, "permit.json"), permit);
    return { ...fixture, runHook: (changes: Partial<TestInfo> = {}) => hook.fn({}, { ...info, ...changes }), permit };
  }

  it("records a permitted worker before the selected body would run", () => {
    const { runHook, permit } = prepareWorker();
    runHook();
    expect(evidence.jsonFrom(path.join(directory, "receipts", "0.json"))).toEqual({ permit, retry: 0, worker: 3, parallel: 0 });
    expect(inspector.open).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<TestInfo>]>([
    ["a different case", { testId: `${"f".repeat(20)}-${"f".repeat(20)}` }],
    ["a different file suite", { titlePath: ["other.spec.cjs", "checkout", "pays for the order"] }],
    ["negative retry", { retry: -1 }],
    ["retry outside the budget", { retry: 3 }],
    ["negative worker index", { workerIndex: -1 }],
    ["parallel worker", { parallelIndex: 1 }],
  ])("withholds the worker receipt for %s", (_name, changes) => {
    const { runHook } = prepareWorker();
    expect(() => runHook(changes)).toThrow(/no matching operation permit/u);
    expect(fs.readdirSync(path.join(directory, "receipts"))).toEqual([]);
  });

  it("rejects a receipt when collection had no selection", () => {
    const { runHook } = prepareWorker({});
    expect(() => runHook()).toThrow(/no matching operation permit/u);
    expect(fs.readdirSync(path.join(directory, "receipts"))).toEqual([]);
  });

  it("rejects a worker spec resolved outside the prepared package identity", () => {
    const { manifest, manifestPath, bind } = operationFixture(directory);
    expect(() => loadProofSpec(manifestPath, manifest.mirrorConfig, bind())).toThrow(/unexpected location/u);
    const binding = bind({ ...manifest, testPackage: path.join(directory, "alternate-playwright.js") });
    expect(() => loadProofSpec(manifestPath, manifest.mirrorSpec, binding)).toThrow(/different Playwright installation/u);
  });

  it.each(["resumes", "revoked while paused", "non-loopback inspector"])("checks debug worker permission when it %s", (scenario) => {
    const { runHook, permit } = prepareWorker({ selection: true, debug: true });
    const badEndpoint = scenario === "non-loopback inspector";
    vi.mocked(inspector.url).mockReturnValue(badEndpoint ? inspectorUrl.replace("127.0.0.1", "192.0.2.1") : inspectorUrl);
    vi.mocked(inspector.waitForDebugger).mockImplementation(() => {
      expect(evidence.jsonFrom(path.join(directory, evidence.PROOF_DEBUG.endpoint))).toEqual({ ...permit, url: inspectorUrl });
      if (scenario === "revoked while paused") {fs.writeFileSync(path.join(directory, "active"), "revoked");}
    });
    if (scenario === "resumes") {
      runHook();
      expect(evidence.jsonFrom(path.join(directory, evidence.PROOF_DEBUG.resumed))).toEqual(permit);
      expect(evidence.jsonFrom(path.join(directory, "receipts", "0.json"))).toMatchObject({ permit });
    } else {
      expect(() => runHook()).toThrow(badEndpoint ? /loopback debugger/u : /no longer active/u);
      expect(fs.readdirSync(path.join(directory, "receipts"))).toEqual([]);
      expect(fs.existsSync(path.join(directory, evidence.PROOF_DEBUG.resumed))).toBe(false);
    }
    expect(inspector.open).toHaveBeenCalledWith(0, "127.0.0.1");
  });
});

describe("Playwright proof report reconciliation", () => {
  function reports(statuses: evidence.ProofAttempt["status"][]) {
    const { manifest } = operationFixture(directory, { selection: true });
    const passed = statuses.at(-1) === "passed";
    const proof = { ...manifest, retries: passed ? manifest.retries : statuses.length - 1 };
    const fixture = proofReportFixture(directory, proof, statuses);
    const read = async () => {
      fixture.publish();
      return readProofReports(directory, proof, new AbortController().signal);
    };
    const reconcile = async (exitCode = passed ? 0 : 1) => reconcileProof(directory, proof, await read(), exitCode);
    return { ...fixture, read, reconcile };
  }

  it.each<[evidence.ProofAttempt["status"][], string]>([
    [["passed"], "passed"], [["failed", "passed"], "passed"], [["failed", "timedOut"], "failed"],
  ])("reconciles exactly the selected source and its attempts (%j)", async (statuses, status) => {
    const { selected, attempts, reconcile } = reports(statuses);
    await expect(reconcile()).resolves.toEqual({ selected, attempts, status, ...(status === "failed" ? { error: "Checkout rejected" } : {}) });
  });

  it.each<[evidence.ProofAttempt["status"], { message?: string; value?: unknown }, string]>([
    ["failed", { value: " A rejected value " }, "A rejected value"],
    ["failed", { value: 42 }, "No error message was recorded."],
    ["timedOut", { message: "  " }, "The test timed out."],
  ])("reports a usable diagnostic for a %s attempt with %j", async (status, error, diagnostic) => {
    const { results, reconcile } = reports([status]);
    results[0]!.error = error;
    await expect(reconcile()).resolves.toMatchObject({ status: "failed", error: diagnostic });
  });

  it.each(["contradictory file", "wrong final case", "extra test", "different project", "missing suite", "extra receipt", "different worker",
    "invalid permit", "invalid exit code", "JSON errors", "missing attempt error envelope", "wrong outcome", "wrong aggregate"])("rejects a completed report with %s", async (scenario) => {
    const candidate = reports(["failed", "passed"]);
    const { report, group, spec, test, results, reconcile } = candidate;
    if (scenario === "contradictory file") {spec.file = "alternate.spec.ts";}
    if (scenario === "wrong final case") {spec.id = "alternate id";}
    if (scenario === "extra test") {spec.tests.push(test);}
    if (scenario === "different project") {test.projectId = "another project";}
    if (scenario === "missing suite") {group.title = "another suite";}
    if (scenario === "extra receipt") {fs.writeFileSync(path.join(directory, "receipts", "2.json"), "{}");}
    if (scenario === "different worker") {results[0]!.workerIndex++;}
    if (scenario === "invalid permit") {fs.writeFileSync(path.join(directory, "permit.json"), '{"token":"wrong operation"}');}
    if (scenario === "JSON errors") {results[1]!.errors.push({ message: "Contradicts a pass" });}
    if (scenario === "missing attempt error envelope") {Reflect.deleteProperty(results[0]!, "errors");}
    if (scenario === "wrong outcome") {test.status = "expected";}
    if (scenario === "wrong aggregate") {report.stats.skipped = 1;}
    await expect(reconcile(scenario === "invalid exit code" ? 1 : 0)).rejects.toThrow(/Standard Playwright proof refused/u);
  });

  it.each(["incorrect reporter token", "too many attempts", "wrong config", "reported collection errors"])("refuses report inputs with %s", async (scenario) => {
    const { controller, report, read } = reports(["passed"]);
    if (scenario === "incorrect reporter token") {controller.token = "another operation";}
    if (scenario === "too many attempts") {controller.attempts.push(...Array.from({ length: 3 }, () => controller.attempts[0]!));}
    if (scenario === "wrong config") {report.config.configFile = "another.config.ts";}
    if (scenario === "reported collection errors") {report.errors.push({ message: "Unexpected loader error" });}
    await expect(read()).rejects.toThrow(/reporter evidence is incomplete|JSON report is incomplete/u);
  });
});
