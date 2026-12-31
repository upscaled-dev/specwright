import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { supportsProofRuntime, type ProofCase } from "../../core/standard-playwright/evidence";
import type * as Proof from "../../core/standard-playwright/proof";

const TEST_IMPORT = "const { test } = require('@playwright/test');";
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
});
