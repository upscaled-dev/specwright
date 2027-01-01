import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ExecutionAdmission } from "../../core/execution-admission";
import { supportsProofRuntime, type ProofCase } from "../../core/standard-playwright/evidence";
import type * as Proof from "../../core/standard-playwright/proof";
import { admitSpec } from "../../core/standard-playwright/source-policy";
import { attachStandardPlaywrightDebugger } from "../../test-providers/standard-playwright-debug";
import { debug as mockDebug } from "../__mocks__/vscode";
import { FakeTestController } from "./helpers/fake-test-controller";

const TEST_IMPORT = "const { test } = require('@playwright/test');";
const TYPESCRIPT_IMPORT = "import { test, expect, type TestInfo } from '@playwright/test';";
const repo = path.resolve(__dirname, "../../..");
const fromRepo = createRequire(path.join(repo, "package.json"));

describe.skipIf(!supportsProofRuntime())("standard Playwright execution proof with the installed CLI", () => {
  let built: string;
  let proof: typeof Proof;
  let request: Proof.ProofRequest;
  let bodies: string;

  beforeAll(async () => {
    built = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-proof-entries-"));
    await (await import("esbuild")).build({
      absWorkingDir: repo,
      entryPoints: {
        "standard-playwright-proof": "src/core/standard-playwright/proof.ts",
        "standard-playwright-proof-bridge": "src/core/standard-playwright/bridge.ts",
        "standard-playwright-proof-reporter": "src/core/standard-playwright/reporter.ts",
      },
      outdir: built,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["vscode"],
    });
    proof = fromRepo(path.join(built, "standard-playwright-proof.js")) as typeof Proof;
  });

  afterAll(() => {if (built) {fs.rmSync(built, { force: true, recursive: true });}});

  beforeEach(() => {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "specwright-proof-spec-")));
    request = {
      workspace,
      configFile: path.join(workspace, "playwright.config.cjs"),
      specFile: path.join(workspace, "specs", "checkout › (pay).spec.cjs"),
    };
    fs.mkdirSync(path.dirname(request.specFile));
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(workspace, "node_modules"), "dir");
    fs.writeFileSync(request.configFile, "module.exports = { testDir: 'specs', workers: 1 };");
    bodies = path.join(workspace, "body.jsonl");
  });

  afterEach(() => {if (request) {fs.rmSync(request.workspace, { force: true, recursive: true });}});

  function spec(...lines: string[]): void {
    fs.writeFileSync(request.specFile, [TEST_IMPORT, ...lines].join("\n"));
  }

  function typescriptSpec(...lines: string[]): void {
    request = {
      ...request,
      configFile: request.configFile.replace(/\.cjs$/u, ".ts"),
      specFile: request.specFile.replace(/\.cjs$/u, ".ts"),
    };
    fs.writeFileSync(path.join(request.workspace, "package.json"), '{"type":"commonjs"}');
    fs.writeFileSync(request.configFile, "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({testDir:'specs',projects:[{name:'desktop'},{name:' mobile* '}],repeatEach:2});");
    fs.writeFileSync(request.specFile, [TYPESCRIPT_IMPORT, ...lines].join("\n"));
  }

  function marker(label: string): string {
    return [
      `require('node:fs').appendFileSync(${JSON.stringify(bodies)}, JSON.stringify({ label: ${JSON.stringify(label)},`,
      "file: __filename, titlePath: info.titlePath.slice(1), id: info.testId, project: info.project.name,",
      "line: info.line, column: info.column, repeat: info.repeatEachIndex, retry: info.retry }) + '\\n');",
    ].join(" ");
  }

  function markers(): unknown[] {
    return fs.existsSync(bodies) ? fs.readFileSync(bodies, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown) : [];
  }

  function selected(cases: readonly ProofCase[], project: string, repeat: number, ...titles: string[]): ProofCase {
    const found = cases.find((item) => item.project === project && item.repeat === repeat &&
      JSON.stringify(item.titlePath) === JSON.stringify(titles));
    if (!found) {throw new Error("Fixture case was not collected.");}
    return found;
  }

  async function whileReadingReport<T>(beforeOpen: (file: string) => void, run: () => Promise<T>): Promise<T> {
    const nodeFs = fromRepo("node:fs") as typeof fs;
    const open = nodeFs.promises.open;
    const spy = vi.spyOn(nodeFs.promises, "open").mockImplementation((file, flags, mode) => {
      if (typeof file === "string" && path.basename(file) === "report.json") {beforeOpen(file);}
      return open(file, flags, mode);
    });
    try {return await run();}
    finally {spy.mockRestore();}
  }

  it("runs one same-line, title-prefix declaration at the original location in the exact project and repeat", async () => {
    fs.writeFileSync(request.configFile,
      "module.exports = {testDir:'specs',projects:[{name:'desktop'},{name:' mobile* '}],repeatEach:2};");
    spec(
      `test(' Buy › ', ({}, info) => { ${marker("PAY")} }); test('Refund', ({}, info) => { ${marker("WRONG")} });`,
      `test.describe(' Buy › ', () => { test('Return', ({}, info) => { ${marker("WRONG PREFIX")} }); });`,
    );
    fs.writeFileSync(path.join(path.dirname(request.specFile), "unselected.spec.cjs"),
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', 'sibling-evaluated'), 'wrong');");
    const inventory = await proof.collectStandardPlaywrightProof(request);
    expect(inventory.cases).toHaveLength(12);
    const pay = selected(inventory.cases, " mobile* ", 1, " Buy › ");
    const refund = selected(inventory.cases, " mobile* ", 1, "Refund");
    expect(pay).toMatchObject({ file: request.specFile, line: 2, column: 1 });
    expect(refund.line).toBe(pay.line);
    expect(refund.column).toBeGreaterThan(pay.column);
    expect(refund.id).not.toBe(pay.id);
    expect(markers()).toEqual([]);
    expect(fs.existsSync(path.join(request.workspace, "sibling-evaluated"))).toBe(false);

    // Independent ordinary Playwright collection from the original path verifies the mirrored ID.
    const baseline = JSON.parse(execFileSync(process.execPath, [
      fromRepo.resolve("@playwright/test/cli"), "test", "--config", request.configFile, "--list", "--reporter=json", request.specFile.replace(/[.*+?^$${}()|[\]\\]/g, "\\$&"),
    ], { cwd: request.workspace, encoding: "utf8" })) as {
      suites: Array<{ specs: Array<{ id: string; file: string; line: number; column: number }> }>;
    };
    expect(baseline.suites.flatMap((suite) => suite.specs)).toContainEqual(expect.objectContaining({
      id: pay.id, file: path.basename(request.specFile), line: pay.line, column: pay.column,
    }));

    const result = await proof.runStandardPlaywrightProof(request, inventory, pay);
    expect(result).toEqual({ selected: pay, attempts: [{ retry: 0, worker: 0, parallel: 0, status: "passed" }], status: "passed" });
    expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }]);
    expect(fs.existsSync(path.join(request.workspace, "test-results"))).toBe(false);
  });

  it("matches ordinary TypeScript CLI identity and runs just the selected typed body", async () => {
    typescriptSpec(
      "test.describe('Checkout › card', () => {",
      `  test   ('Visa', ({ browserName }, info: TestInfo): void => { const selectedBrowser: string = browserName; expect(selectedBrowser).toBe('chromium'); ${marker("VISA")} }); test('Amex', ({}, info: TestInfo) => { ${marker("AMEX")} });`,
      "});",
    );
    const baselineReporter = path.join(request.workspace, "baseline.cjs");
    fs.writeFileSync(baselineReporter, `module.exports = class {
      printsToStdio() { return true; }
      onBegin(config, suite) {
        const cases = suite.allTests().map(test => ({
          ...test.location, titlePath: test.titlePath().slice(3), id: test.id,
          project: test.parent.project().name, repeat: test.repeatEachIndex,
        }));
        process.stdout.write(JSON.stringify(cases));
      }
    };`);
    const baseline = JSON.parse(execFileSync(process.execPath, [
      fromRepo.resolve("@playwright/test/cli"), "test", "--config", request.configFile, "--list", "--reporter", baselineReporter,
    ], { cwd: request.workspace, encoding: "utf8" })) as ProofCase[];
    const inventory = await proof.collectStandardPlaywrightProof(request);
    expect(inventory.cases).toHaveLength(8);
    expect(inventory.cases).toEqual(baseline);
    expect(markers()).toEqual([]);
    const visa = selected(inventory.cases, " mobile* ", 1, "Checkout › card", "Visa");
    const amex = selected(inventory.cases, " mobile* ", 1, "Checkout › card", "Amex");
    expect(visa).toMatchObject({ file: request.specFile, line: 3, column: 7 });
    expect(amex.line).toBe(visa.line);
    expect(amex.column).toBeGreaterThan(visa.column);
    expect(amex.id).not.toBe(visa.id);

    const tsconfig = { compilerOptions: { paths: { "@playwright/test": ["./wrong.ts"] } } };
    const diverted = path.join(request.workspace, "wrong-import");
    fs.writeFileSync(path.join(request.workspace, "tsconfig.json"), JSON.stringify(tsconfig));
    fs.writeFileSync(path.join(request.workspace, "wrong.ts"),
      `require('node:fs').writeFileSync(${JSON.stringify(diverted)}, 'wrong')`);
    const result = await proof.runStandardPlaywrightProof(request, inventory, visa);
    expect(result).toEqual({ selected: visa, attempts: [{ retry: 0, worker: 0, parallel: 0, status: "passed" }], status: "passed" });
    expect(markers()).toEqual([{ ...visa, label: "VISA", retry: 0 }]);
    expect(fs.existsSync(diverted)).toBe(false);
  });

  it("refuses the typed worker with a permit for its same-line sibling before any body runs", async () => {
    typescriptSpec(`test('Visa', ({}, info: TestInfo) => { ${marker("VISA")} }); test('Amex', ({}, info: TestInfo) => { ${marker("AMEX")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const visa = selected(inventory.cases, "desktop", 0, "Visa");
    const amex = selected(inventory.cases, "desktop", 0, "Amex");
    const reporter = path.join(built, "standard-playwright-proof-reporter.js");
    const original = fs.readFileSync(reporter);
    fs.appendFileSync(reporter, `{
      const prototype = module.exports.default.prototype;
      const preprocess = prototype.preprocess;
      prototype.preprocess = async function(data) {
        await preprocess.call(this, data);
        const fs = require('node:fs');
        const path = require('node:path');
        const permit = path.join(path.dirname(process.env.SPECWRIGHT_PLAYWRIGHT_PROOF), 'permit.json');
        const original = JSON.parse(fs.readFileSync(permit));
        fs.writeFileSync(permit, JSON.stringify({ ...original, selected: ${JSON.stringify(amex)} }));
      };
    }\n`);
    let workerRefused = false;
    try {
      await expect(whileReadingReport((file) => {
        workerRefused = fs.readFileSync(file, "utf8").includes("the worker's case has no matching operation permit");
      }, () => proof.runStandardPlaywrightProof(request, inventory, visa))).rejects.toThrow("final selection permit is invalid");
    } finally {
      fs.writeFileSync(reporter, original);
    }
    expect(workerRefused).toBe(true);
    expect(markers()).toEqual([]);
  });

  it("attaches only to the selected worker and reconciles one debug attempt", async () => {
    typescriptSpec(
      `test('Visa', ({ browserName }, info: TestInfo) => { ${marker("VISA")} expect(browserName).toBe('chromium'); expect(info.retry).toBe(1); }); test('Amex', ({}, info: TestInfo) => { ${marker("AMEX")} });`,
    );
    fs.writeFileSync(request.configFile, "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({testDir:'specs', retries:1});");
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const visa = selected(inventory.cases, "", 0, "Visa");
    const attach: Proof.ProofDebugAttach = (target, signal) => {
      expect(target.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/u);
      expect(markers()).toEqual([]);
      const socket = new WebSocket(target.url);
      return new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => {
          socket.close();
          resolve();
        }, { once: true });
        socket.addEventListener("open", () => {
          socket.send(JSON.stringify({ id: 1, method: "Runtime.runIfWaitingForDebugger" }));
        }, { once: true });
        socket.addEventListener("error", () => reject(new Error("The fixture could not attach to the selected worker.")), { once: true });
      });
    };
    const result = await proof.runStandardPlaywrightProof({
      ...request, extension: { admission: new ExecutionAdmission(), directory: built, debug: attach },
    }, inventory, visa);
    expect(result).toEqual({ selected: visa, attempts: [{ retry: 0, worker: 0, parallel: 0, status: "failed" }], status: "failed",
      error: expect.stringContaining("expect(received).toBe(expected)") });
    expect(markers()).toEqual([{ ...visa, label: "VISA", retry: 0 }]);
  }, 30_000);

  it("withholds the selected body when debugger attachment is declined", async () => {
    typescriptSpec(`test('Pay', ({}, info: TestInfo) => { ${marker("PAY")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "desktop", 0, "Pay");
    const debug = vi.fn(() => Promise.reject(new Error("Debugger unavailable.")));
    await expect(proof.runStandardPlaywrightProof({
      ...request, extension: { admission: new ExecutionAdmission(), directory: built, debug },
    }, inventory, pay)).rejects.toThrow("Debugger unavailable.");
    expect(debug).toHaveBeenCalledOnce();
    expect(markers()).toEqual([]);
  }, 30_000);

  it("expires debugger startup when VS Code configures only the root", async () => {
    typescriptSpec(`test('Pay', ({}, info: TestInfo) => { ${marker("PAY")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "desktop", 0, "Pay");
    let factory: vscode.DebugAdapterTrackerFactory | undefined;
    const track = vi.spyOn(vscode.debug, "registerDebugAdapterTrackerFactory").mockImplementation((_type, tracker) => {
      factory = tracker;
      return { dispose() {} };
    });
    const now = performance.now.bind(performance);
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const start = vi.spyOn(vscode.debug, "startDebugging").mockImplementation((_folder, configuration) => {
      const root = { id: "configured-root", configuration } as vscode.DebugSession;
      mockDebug.__fireStart(root);
      const tracker = factory?.createDebugAdapterTracker(root) as vscode.DebugAdapterTracker | undefined;
      tracker?.onWillReceiveMessage?.({ type: "request", command: "configurationDone" });
      elapsed = 21_000;
      return Promise.resolve(true);
    });
    const stop = vi.spyOn(vscode.debug, "stopDebugging").mockImplementation((session) => {
      mockDebug.__fireTerminate(session);
      return Promise.resolve();
    });
    try {
      const run = new FakeTestController().createTestRun({}) as unknown as vscode.TestRun;
      const debug = attachStandardPlaywrightDebugger(undefined, run, vi.fn());
      await expect(proof.runStandardPlaywrightProof({
        ...request, extension: { admission: new ExecutionAdmission(), directory: built, debug },
      }, inventory, pay)).rejects.toThrow("The selected Playwright worker did not resume from debugger startup");
      expect(start).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "configured-root" }));
      expect(markers()).toEqual([]);
    } finally {
      for (const spy of [track, clock, start, stop]) {spy.mockRestore();}
    }
  }, 10_000);

  it("prevents debugger resume from entering the paused body on cancellation", async () => {
    typescriptSpec(`test('Pay', ({}, info: TestInfo) => { debugger; ${marker("WRONG")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "desktop", 0, "Pay");
    const cancel = new AbortController();
    let paused = false;
    const attach: Proof.ProofDebugAttach = ({ url }, signal) => {
      const socket = new WebSocket(url);
      return new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => {socket.close(); resolve();}, { once: true });
        socket.addEventListener("error", () => reject(new Error("The fixture could not attach.")), { once: true });
        socket.addEventListener("open", () => {
          socket.send(JSON.stringify({ id: 1, method: "Debugger.enable" }));
          socket.send(JSON.stringify({ id: 2, method: "Runtime.runIfWaitingForDebugger" }));
        }, { once: true });
        socket.addEventListener("message", ({ data }) => {
          const message = JSON.parse(String(data)) as { method?: string };
          if (message.method === "Debugger.paused" && !paused) {
            paused = true;
            cancel.abort(new Error("Stopped at the breakpoint."));
            socket.send(JSON.stringify({ id: 3, method: "Debugger.resume" }));
          }
        });
      });
    };
    await expect(proof.runStandardPlaywrightProof({
      ...request,
      signal: cancel.signal,
      extension: { admission: new ExecutionAdmission(), directory: built, debug: attach },
    }, inventory, pay)).rejects.toThrow("Stopped at the breakpoint.");
    expect(paused).toBe(true);
    expect(markers()).toEqual([]);
  }, 30_000);

  it("ignores a valid substitute cache entry placed between TypeScript worker attempts", async () => {
    const cacheName = path.join(request.workspace, "cache-entry-name");
    const substitute = path.join(request.workspace, "substitute.js");
    typescriptSpec(`test('Pay', ({}, info: TestInfo) => {
      const fs = require('node:fs'), path = require('node:path');
      const state: string = "RIGHT";
      fs.appendFileSync(${JSON.stringify(bodies)}, state + info.retry + '\\n');
      if (info.retry === 0) {
        const target = path.join(process.env.PWTEST_CACHE_DIR, fs.readFileSync(${JSON.stringify(cacheName)}, 'utf8'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(${JSON.stringify(substitute)}, target);
        fs.appendFileSync(${JSON.stringify(bodies)}, 'cache replaced\\n');
        throw Error('retry the selected case');
      }
    });`);
    fs.writeFileSync(request.configFile, "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({testDir:'specs', retries:1});");
    const source = fs.readFileSync(request.specFile, "utf8");
    for (const state of ["OTHER", "RIGHT"]) {
      fs.writeFileSync(request.specFile, source.replace('"RIGHT"', JSON.stringify(state)));
      const cache = path.join(request.workspace, `cache-${state}`);
      execFileSync(process.execPath, [
        fromRepo.resolve("@playwright/test/cli"), "test", "--config", request.configFile, "--list",
      ], { cwd: request.workspace, env: { ...process.env, PWTEST_CACHE_DIR: cache } });
      const name = fs.readdirSync(cache, { recursive: true }).find(
        (file): file is string => typeof file === "string" && file.endsWith("_checkoutpayspec.js"),
      );
      if (!name) {throw new Error("The ordinary CLI did not cache the TypeScript spec.");}
      if (state === "OTHER") {fs.copyFileSync(path.join(cache, name), substitute);}
      else {fs.writeFileSync(cacheName, name);}
    }
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    const result = await proof.runStandardPlaywrightProof(request, inventory, pay);
    expect(result).toEqual({
      selected: pay,
      attempts: [
        { retry: 0, worker: 0, parallel: 0, status: "failed" },
        { retry: 1, worker: 1, parallel: 0, status: "passed" },
      ],
      status: "passed",
    });
    expect(fs.readFileSync(bodies, "utf8").trim().split("\n")).toEqual(["RIGHT0", "cache replaced", "RIGHT1"]);
  }, 15_000);

  it.each([
    ["config", "//# sourceMappingURL=../outside.map"],
    ["spec", "/*@ sourceMappingURL=../outside.map */"],
    ["config", "/*# sourceMappingURL=data:application/json;base64,e30= */"],
    ["spec", "//@ sourceMappingURL=data:application/json;base64,e30="],
    ["spec", "//# sourceURL=other-file.ts"],
  ])("refuses a TypeScript %s with a source map directive (%s)", async (file, directive) => {
    typescriptSpec(`test('Pay', ({}, info: TestInfo) => { ${marker("PAY")} });`);
    fs.appendFileSync(file === "config" ? request.configFile : request.specFile, `\n${directive}\n`);
    await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow("TypeScript source map directives");
    expect(markers()).toEqual([]);
  });

  it("admits a TypeScript case after an ordinary block comment near the source byte limit", () => {
    const source = `${TYPESCRIPT_IMPORT}\n/*${"\n".repeat(65_000)}ordinary comment*/\ntest('Pay', () => {});`;
    expect(admitSpec(Buffer.from(source), true)).toEqual([{ titlePath: ["Pay"], line: 65_003, column: 5 }]);
  });

  it("rejects a typed body change or a module scope change after collection", async () => {
    typescriptSpec(`test('Visa', ({}, info: TestInfo) => { ${marker("VISA")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const visa = selected(inventory.cases, "desktop", 0, "Visa");
    const packageFile = path.join(request.workspace, "specs", "package.json");
    fs.writeFileSync(packageFile, '{"type":"module"}');
    await expect(proof.runStandardPlaywrightProof(request, inventory, visa)).rejects.toThrow("CommonJS package scope");
    fs.unlinkSync(packageFile);
    fs.appendFileSync(request.specFile, "\n// stale\n");
    await expect(proof.runStandardPlaywrightProof(request, inventory, visa)).rejects.toThrow("different config or spec bytes");
    expect(markers()).toEqual([]);
  });

  it.each([
    { case: "worker-dependent title", declaration: "test(process.env.TEST_WORKER_INDEX ? 'Refund' : 'Pay', ({}, info: TestInfo) => {});",
      diagnostic: "string literals" },
    { case: "extra runtime import", declaration: "import fs from 'node:fs'; test('Pay', () => {});",
      diagnostic: "only named imports from @playwright/test" },
    { case: "aliased test", declaration: "import { test as run } from '@playwright/test'; run('Pay', () => {});",
      diagnostic: "unaliased names" },
    ...[
      ["unknown fixture", "{ account }"],
      ["defaulted fixture", "{ browserName = 'chromium' }"],
      ["computed fixture", "{ ['page']: page }"],
      ["rest fixture", "{ ...fixtures }"],
      ["aliased fixture", "{ browserName: browser }"],
    ].map(([label, fixtures]) => ({
      case: label, declaration: `test('Pay', (${fixtures}) => {});`, diagnostic: "supported shorthand fixtures",
    })),
  ])("refuses a TypeScript spec with $case before a valid sibling can run", async ({ declaration, diagnostic }) => {
    typescriptSpec(declaration, `test('Unselected', ({}, info: TestInfo) => { ${marker("WRONG")} });`);
    await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow(diagnostic);
    expect(markers()).toEqual([]);
  });

  it("keeps the CommonJS fixture pattern empty", async () => {
    spec(`test('Pay', ({ browserName }, info) => { ${marker("WRONG")} });`);
    await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow("CommonJS tests require an empty fixture pattern.");
    expect(markers()).toEqual([]);
  });

  it("refuses mixed extensions and TypeScript configs with an unsafe option", async () => {
    const commonJsConfig = request.configFile;
    typescriptSpec(`test('Visa', ({}, info: TestInfo) => { ${marker("VISA")} });`);
    await expect(proof.collectStandardPlaywrightProof({ ...request, configFile: commonJsConfig }))
      .rejects.toThrow("choose a matching");
    fs.writeFileSync(request.configFile, "import { defineConfig } from '@playwright/test';\n" +
      "export default defineConfig({testDir:'specs',globalSetup:'./module.ts'});");
    await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow('config option "globalSetup" is unsupported');
    expect(markers()).toEqual([]);
  });

  it("reconciles ordinary retries in replacement workers and keeps the same declaration identity", async () => {
    fs.writeFileSync(request.configFile, "module.exports = {testDir:'specs', retries: 1};");
    spec(`test('Pay', ({}, info) => { ${marker("PAY")} if (!info.retry) { throw Error('retry'); } });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    const result = await proof.runStandardPlaywrightProof(request, inventory, pay);
    expect(result.attempts).toEqual([
      { retry: 0, worker: 0, parallel: 0, status: "failed" },
      { retry: 1, worker: 1, parallel: 0, status: "passed" },
    ]);
    expect(result.status).toBe("passed");
    expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }, { ...pay, label: "PAY", retry: 1 }]);
  });

  it("refuses a substituted same-line selection before any body runs", async () => {
    spec(`test('Visa', ({}, info) => { ${marker("VISA")} }); test('Amex', ({}, info) => { ${marker("AMEX")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const visa = selected(inventory.cases, "", 0, "Visa");
    const amex = selected(inventory.cases, "", 0, "Amex");
    expect(amex.line).toBe(visa.line);
    expect(amex.column).not.toBe(visa.column);
    const nodeFs = fromRepo("node:fs") as typeof fs;
    const writeFileSync = nodeFs.writeFileSync;
    let replacements = 0;
    const spy = vi.spyOn(nodeFs, "writeFileSync").mockImplementation((file, data, options) => {
      if (typeof file === "string" && path.basename(file) === "operation.json" && typeof data === "string") {
        const manifest = JSON.parse(data) as { selection: { selected: ProofCase } };
        manifest.selection.selected = amex;
        data = JSON.stringify(manifest);
        replacements++;
      }
      writeFileSync(file, data, options);
    });
    try {
      await expect(proof.runStandardPlaywrightProof(request, inventory, visa)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(replacements).toBe(1);
    expect(markers()).toEqual([]);
  });

  it("snapshots the requested selection and inventory before releasing control to the caller", async () => {
    spec(`test('Visa', ({}, info) => { ${marker("VISA")} }); test('Amex', ({}, info) => { ${marker("AMEX")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const visa = selected(inventory.cases, "", 0, "Visa");
    const callerSelection = { ...visa, titlePath: ["Visa"] };
    const callerInventory = { ...inventory, cases: inventory.cases.map((item) => ({ ...item, titlePath: [...item.titlePath] })) };
    const pending = proof.runStandardPlaywrightProof(request, callerInventory, callerSelection);
    callerSelection.titlePath[0] = "Amex";
    callerInventory.cases[0]?.titlePath.push("unexpected");
    callerInventory.cases.pop();
    await expect(pending).resolves.toMatchObject({ selected: visa, status: "passed" });
    expect(markers()).toEqual([{ ...visa, label: "VISA", retry: 0 }]);
  });

  it("collects from the literal declarations and mandatory reporter without the lossy list JSON", async () => {
    spec(`test('Pay', ({}, info) => { ${marker("PAY")} });`);
    const inventory = await whileReadingReport(() => {throw new Error("Unexpected list JSON read");},
      () => proof.collectStandardPlaywrightProof(request));
    expect(inventory.cases).toHaveLength(1);
    expect(selected(inventory.cases, "", 0, "Pay")).toMatchObject({ file: request.specFile, line: 2, column: 1 });
    expect(markers()).toEqual([]);
  });

  it("refuses a syntactically valid but truncated collection from the reporter", async () => {
    spec(`test('Visa', ({}, info) => { ${marker("VISA")} }); test('Amex', ({}, info) => { ${marker("AMEX")} });`);
    const nodeFs = fromRepo("node:fs") as typeof fs;
    const openSync = nodeFs.openSync;
    let replaced = false;
    const spy = vi.spyOn(nodeFs, "openSync").mockImplementation((file, flags, mode) => {
      if (!replaced && typeof flags === "number" && typeof file === "string" && path.basename(file) === "reporter.json") {
        replaced = true;
        const evidence = JSON.parse(fs.readFileSync(file, "utf8")) as { cases: ProofCase[] };
        evidence.cases.pop();
        fs.writeFileSync(file, JSON.stringify(evidence));
      }
      return openSync(file, flags, mode);
    });
    try {
      await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow("inventory is incomplete");
    } finally {
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(markers()).toEqual([]);
  });

  it.each(["spec failed", "unexpected error on pass", "missing attempt errors"])(
    "refuses a completed result with contradictory JSON (%s)", async (corruption) => {
      spec(`test('Pay', ({}, info) => { ${marker("PAY")} });`);
      const inventory = await proof.collectStandardPlaywrightProof(request);
      const pay = selected(inventory.cases, "", 0, "Pay");
      await expect(whileReadingReport((file) => {
        type FixtureReport = { suites: [{ specs: [{ ok: boolean; tests: [{ results: [{ errors?: unknown[] }] }] }] }] };
        const report = JSON.parse(fs.readFileSync(file, "utf8")) as FixtureReport;
        const [suite] = report.suites;
        const [item] = suite.specs;
        const [test] = item.tests;
        const [result] = test.results;
        if (corruption === "spec failed") {item.ok = false;}
        else if (corruption === "unexpected error on pass") {result.errors = [{ message: "contradictory error" }];}
        else {delete result.errors;}
        fs.writeFileSync(file, JSON.stringify(report));
      }, () => proof.runStandardPlaywrightProof(request, inventory, pay))).rejects.toThrow("disagree");
      expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }]);
    },
  );

  it("refuses an otherwise passing run when the source changes during the final JSON read", async () => {
    spec(`test('Pay', ({}, info) => { ${marker("PAY")} });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    await expect(whileReadingReport(() => {
      fs.appendFileSync(request.specFile, "\n// changed while reading the report");
    }, () => proof.runStandardPlaywrightProof(request, inventory, pay))).rejects.toThrow("changed after admission");
    expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }]);
  });

  it("has no discoverable config or tests from its working directory when the config argument is absent", async () => {
    const discovered = path.join(request.workspace, "default-discovery");
    spec(`test('Pay', ({}, info) => {
      if (process.env.DEFAULT_DISCOVERY_CONTROL) {
        require('node:fs').writeFileSync(${JSON.stringify(discovered)}, 'wrong');
        return;
      }
      ${marker("PAY")}
      const result = require('node:child_process').spawnSync(process.execPath, [
        ${JSON.stringify(fromRepo.resolve("@playwright/test/cli"))}, 'test', '--workers=1'
      ], {env: { PATH: process.env.PATH, DEFAULT_DISCOVERY_CONTROL: '1' }, encoding: 'utf8'});
      require('node:assert/strict').equal(result.status, 1);
      require('node:assert/strict').match(result.stdout + result.stderr, /No tests found/);
    });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    await expect(proof.runStandardPlaywrightProof(request, inventory, pay)).resolves.toMatchObject({ status: "passed" });
    expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }]);
    expect(fs.existsSync(discovered)).toBe(false);
  });

  it("refuses worker-dependent declarations before either body runs", async () => {
    spec(
      `test(process.env.TEST_WORKER_INDEX ? 'Refund' : 'Pay', ({}, info) => { ${marker("PAY")} });`,
      `test(process.env.TEST_WORKER_INDEX ? 'Pay' : 'Refund', ({}, info) => { ${marker("REFUND")} });`,
    );
    await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow("string literals");
    expect(markers()).toEqual([]);
  });

  it("refuses colliding runner IDs created by a literal title separator", async () => {
    spec(
      `test('Bank\\x1eapprove', ({}, info) => { ${marker("WRONG")} });`,
      `test.describe('Bank', () => { test('approve', ({}, info) => { ${marker("WRONG")} }); });`,
    );
    await expect(proof.collectStandardPlaywrightProof(request)).rejects.toThrow();
    expect(markers()).toEqual([]);
  });

  it("refuses an incomplete inventory, a different config and a body-only source change", async () => {
    spec(
      `test('Pay', ({}, info) => { ${marker("PAY")} });`,
      `test('Refund', ({}, info) => { ${marker("REFUND")} });`,
    );
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    await expect(proof.runStandardPlaywrightProof(request, { ...inventory, cases: [pay] }, pay)).rejects.toThrow();
    const configFile = path.join(request.workspace, "other.config.cjs");
    fs.copyFileSync(request.configFile, configFile);
    await expect(proof.runStandardPlaywrightProof({ ...request, configFile }, inventory, pay)).rejects.toThrow("different config or spec bytes");
    fs.writeFileSync(request.specFile, fs.readFileSync(request.specFile, "utf8").replace('"PAY"', '"NEW"'));
    await expect(proof.runStandardPlaywrightProof(request, inventory, pay)).rejects.toThrow("different config or spec bytes");
    expect(markers()).toEqual([]);
  });

  it.each([
    ["changed source", "fs.appendFileSync(__filename, '\\n// changed');"],
    ["changed bridge", "const files = JSON.parse(fs.readFileSync(p.join(operation, 'operation.json'))); " +
      "fs.appendFileSync(files.mirrorSpec, '\\n// changed');"],
    ["missing permit", "fs.unlinkSync(p.join(operation, 'permit.json'));"],
    ["corrupt permit", "fs.writeFileSync(p.join(operation, 'permit.json'), '{');"],
  ])("blocks the replacement worker's body after %s", async (_label, change) => {
    fs.writeFileSync(request.configFile, "module.exports = {testDir:'specs', retries: 1};");
    spec(`test('Pay', ({}, info) => {
      ${marker("PAY")}
      if (!info.retry) {
        const fs = require('node:fs'), p = require('node:path');
        const operation = p.dirname(process.env.SPECWRIGHT_PLAYWRIGHT_PROOF);
        ${change}
        throw Error('make Playwright replace this worker');
      }
    });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    await expect(proof.runStandardPlaywrightProof(request, inventory, pay)).rejects.toThrow();
    expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }]);
  });

  it("refuses a closed worker result when its receipt is contradicted", async () => {
    spec(`test('Pay', ({}, info) => {
      ${marker("PAY")}
      const fs = require('node:fs'), p = require('node:path');
      const receipt = p.join(p.dirname(process.env.SPECWRIGHT_PLAYWRIGHT_PROOF), 'receipts', '0.json');
      const value = JSON.parse(fs.readFileSync(receipt));
      value.worker += 1;
      fs.writeFileSync(receipt, JSON.stringify(value));
    });`);
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const pay = selected(inventory.cases, "", 0, "Pay");
    await expect(proof.runStandardPlaywrightProof(request, inventory, pay)).rejects.toThrow("attempt receipts disagree");
    expect(markers()).toEqual([{ ...pay, label: "PAY", retry: 0 }]);
  });

  it("invalidates a running proof on cancellation and requires confirmed teardown before another proof", async () => {
    const started = path.join(request.workspace, "started");
    spec(
      `test('Wait', async ({}, info) => {
        ${marker("WAIT")}
        require('node:fs').mkdirSync(${JSON.stringify(started)});
        await new Promise(() => {});
      });`,
      `test('Pay', ({}, info) => { ${marker("PAY")} });`,
    );
    const inventory = await proof.collectStandardPlaywrightProof(request);
    const wait = selected(inventory.cases, "", 0, "Wait");
    const pay = selected(inventory.cases, "", 0, "Pay");
    const stop = new AbortController();
    fs.watchFile(started, { interval: 25 }, (state) => {
      if (state.isDirectory()) {stop.abort(new Error("stopped after body marker"));}
    });
    let failure: unknown;
    try {
      await proof.runStandardPlaywrightProof({ ...request, signal: stop.signal }, inventory, wait);
    } catch (error) {
      failure = error;
    } finally {
      fs.unwatchFile(started);
    }
    expect(failure).toBeInstanceOf(Error);
    expect(markers()).toEqual([{ ...wait, label: "WAIT", retry: 0 }]);
    if (failure instanceof Error && failure.message.includes("Process-tree termination could not be confirmed: spawn EPERM")) {
      // The sandbox can forbid macOS process-table inspection even when it allows the child to run.
      await expect(proof.runStandardPlaywrightProof(request, inventory, pay)).rejects.toThrow("remains blocked");
      expect(markers()).toEqual([{ ...wait, label: "WAIT", retry: 0 }]);
      return;
    }
    expect(failure).toMatchObject({ message: "stopped after body marker" });
    await expect(proof.runStandardPlaywrightProof(request, inventory, pay)).resolves.toMatchObject({ status: "passed" });
    expect(markers()).toEqual([{ ...wait, label: "WAIT", retry: 0 }, { ...pay, label: "PAY", retry: 0 }]);
  }, 15_000);

  it("settles standalone cancellation and removes its temporary report before exiting", () => {
    typescriptSpec("test('Pay', () => {});");
    const temp = path.join(request.workspace, "private-temp");
    fs.mkdirSync(temp);
    const launcher = path.join(built, "standard-playwright-proof.js");
    execFileSync(process.execPath, ["-e", `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { collectStandardPlaywrightProof } = require(${JSON.stringify(launcher)});
      const abort = new AbortController();
      let settled = false;
      process.once('beforeExit', () => {
        assert.equal(settled, true);
        assert.deepEqual(fs.readdirSync(process.env.TMPDIR), []);
      });
      const pending = collectStandardPlaywrightProof({ ...${JSON.stringify(request)}, signal: abort.signal });
      setImmediate(() => {
        assert.equal(fs.readdirSync(process.env.TMPDIR).length, 1);
        abort.abort(new Error('stopped the standalone proof'));
      });
      assert.rejects(pending, /stopped the standalone proof|Process-tree termination could not be confirmed: spawn EPERM/)
        .then(() => { settled = true; })
        .catch(error => { process.exitCode = 1; console.error(error); });
    `], { env: { ...process.env, TMPDIR: temp }, timeout: 15_000 });
    expect(fs.readdirSync(temp)).toEqual([]);
  }, 20_000);
});
