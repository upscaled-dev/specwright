import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as runner from "../../core/bounded-command-runner";
import { ExecutionAdmission, ExecutionAdmissionBlockedError } from "../../core/execution-admission";
import { collectPlaywright } from "../../core/standard-playwright/collection";
import { COLLECTION_CONFIG_ENV, COLLECTION_LIMITS, COLLECTION_REPORT_ENV, COLLECTION_REPORTER } from "../../core/standard-playwright/collection-report";
import * as evidence from "../../core/standard-playwright/evidence";
import { PROOF_DEBUG, PROOF_LIMITS, PROOF_MANIFEST, jsonFrom, writeDebugEvidence, writeEvidence, type ProofManifest } from "../../core/standard-playwright/evidence";
import { collectStandardPlaywrightProof, runStandardPlaywrightProof, type ProofDebugAttach } from "../../core/standard-playwright/proof";
import { sourceTextFingerprint } from "../../traceability/file-version";
import { Logger } from "../../utils/logger";
import { tokenizeExecutableCommand } from "../../utils/shell";
import { copyPlaywrightPackages, operationFixture, proofReportFixture } from "./helpers/standard-playwright-operation";

const success = { success: true, returnCode: 0, output: "", error: "" };
const unconfirmed = { kind: "unconfirmed-stop", failure: "runner termination could not be confirmed" } as const;
const envPath = (options: runner.BoundedCommandOptions, name: string): string => {
  const value = options.extraEnv?.[name];
  if (!value) {throw new Error(`The launcher must provide ${name}.`);}
  return value;
};
let directory: string;

beforeEach(() => {directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sw-pw-launch-")));});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("loading Playwright tests at the process boundary", () => {
  let installed: string;

  beforeAll(() => {
    installed = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sw-pw-local-")));
    copyPlaywrightPackages(installed);
  });

  afterAll(() => {if (installed) {fs.rmSync(installed, { recursive: true, force: true });}});

  function collection() {
    const fixture = operationFixture(directory, { typescript: true });
    // The host requires every Playwright package to resolve inside the chosen workspace.
    const root = installed;
    const config = path.join(root, path.basename(fixture.manifest.configFile));
    const file = path.join(root, path.basename(fixture.manifest.specFile));
    fs.copyFileSync(fixture.manifest.configFile, config);
    fs.copyFileSync(fixture.manifest.specFile, file);
    const spec = fs.readFileSync(file, "utf8");
    const item = { ...fixture.selected, file };
    const signal = new AbortController();
    const admission = new ExecutionAdmission();
    const reporter = path.join(directory, COLLECTION_REPORTER);
    fs.writeFileSync(reporter, "module.exports = {};\n");
    const target = { root, config };
    const load = (overrides: Partial<typeof target> = {}, entry = reporter) =>
      collectPlaywright({ ...target, ...overrides }, entry, admission, Logger.create(), signal.signal);
    return { fixture, target, root, config, file, reporter, item, spec, load, signal, admission };
  }

  it("loads a positioned case and rejects stale runnable hints while retaining its source identity", async () => {
    const { fixture, config, file, item, spec, load, root, reporter } = collection();
    const afterSources = Date.now() + 1_000;
    vi.spyOn(Date, "now").mockReturnValue(afterSources);
    let output = "";
    const run = vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
      expect(options.workingDir).toBe(root);
      expect(envPath(options, COLLECTION_CONFIG_ENV)).toBe(config);
      const args = tokenizeExecutableCommand(options.command).map(({ value }) => value);
      expect(args.slice(2)).toEqual(["test", "--list", "--pass-with-no-tests", "--config", config, "--reporter", reporter]);
      output = envPath(options, COLLECTION_REPORT_ENV);
      const specs = [{ file, digest: fixture.manifest.specDigest }, { file: 1 }];
      fs.writeFileSync(output, JSON.stringify({ cases: [item, { ...fixture.sibling, file }], supportedRuntime: true,
        runnable: { configDigest: fixture.manifest.configDigest, specs },
      }));
      return success;
    });
    const available = await load();
    const sourceFingerprint = sourceTextFingerprint(spec);
    expect(available.cases[0]).toEqual({ ...item, sourceFingerprint, run: { workspace: root, selected: item, inventory: {
      configFile: config, specFile: file, configDigest: fixture.manifest.configDigest, specDigest: fixture.manifest.specDigest,
      cases: [item, { ...fixture.sibling, file }],
    } } });
    expect(output).not.toBe("");
    expect(fs.existsSync(path.dirname(output))).toBe(false);

    run.mockImplementation(async (options) => {
      fs.writeFileSync(envPath(options, COLLECTION_REPORT_ENV), JSON.stringify({ cases: [item], supportedRuntime: true,
        runnable: { configDigest: fixture.manifest.configDigest, specs: [{ file, digest: "stale digest" }] },
      }));
      return success;
    });
    await expect(load()).resolves.toEqual({ cases: [{ ...item, sourceFingerprint }], supportedRuntime: true });
  });

  it.each(["incomplete inventory", "invalid position", "non-TypeScript source", "invisible title", "config changed", "invalid runnable hint",
    "duplicate case IDs", "duplicate visible titles"])(
    "handles %s in a collection result", async (scenario) => {
      const { fixture, file, item, load, config } = collection();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
      const run = vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
        const cases = scenario === "incomplete inventory" ? { cases: [item] }
          : scenario === "invalid position" ? [{ ...item, column: 1_024 }]
          : scenario === "non-TypeScript source" ? [{ ...item, file: file.replace(/\.ts$/u, ".js") }]
          : scenario === "invisible title" ? [{ ...item, titlePath: ["checkout", "\u200d"] }]
          : scenario === "duplicate case IDs" ? [item, { ...fixture.sibling, file, id: item.id }]
          : scenario === "duplicate visible titles" ? [item, { ...fixture.sibling, file, titlePath: ["checkout", "pays for  the order"] }]
          : [item];
        if (scenario === "config changed") {fs.appendFileSync(config, "\n// changed during collection\n");}
        fs.writeFileSync(envPath(options, COLLECTION_REPORT_ENV), JSON.stringify({ cases, supportedRuntime: true,
          runnable: { configDigest: fixture.manifest.configDigest, specs: [null] },
        }));
        return success;
      });
      if (scenario === "invalid runnable hint") {
        const inventory = await load();
        expect(inventory.cases[0]).toMatchObject(item);
        expect(inventory.cases[0]).not.toHaveProperty("run");
      }
      else {await expect(load()).rejects.toThrow(/invalid test inventory|reported Playwright source position|local TypeScript test files|visible title|distinct Playwright test titles|config changed/u);}
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it("rejects an external config and a missing packaged reporter before launching", async () => {
    const { load } = collection();
    const run = vi.spyOn(runner, "runBoundedCommand");
    await expect(load({ config: path.join(directory, "external.config.ts") })).rejects.toThrow(/local Playwright config/u);
    await expect(load({}, path.join(directory, "missing-reporter.js"))).rejects.toThrow(/collection reporter is missing/u);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects an oversized config, a BDD workspace manifest and an incompatible local installation before launching", async () => {
    const { config, root, load } = collection();
    const run = vi.spyOn(runner, "runBoundedCommand");
    const configBytes = fs.readFileSync(config);
    fs.writeFileSync(config, Buffer.alloc(COLLECTION_LIMITS.sourceBytes + 1));
    await expect(load()).rejects.toThrow(/source byte limit/u);
    fs.writeFileSync(config, configBytes);

    const manifest = path.join(root, "package.json");
    fs.writeFileSync(manifest, '{"devDependencies":{"playwright-bdd":"9.2.1"}}');
    try {await expect(load()).rejects.toThrow(/standalone Playwright config/u);}
    finally {fs.rmSync(manifest, { force: true });}

    const installedManifest = path.join(root, "node_modules", "playwright-core", "package.json");
    const original = fs.readFileSync(installedManifest, "utf8");
    const outdated = JSON.parse(original) as Record<string, unknown>;
    fs.writeFileSync(installedManifest, JSON.stringify({ ...outdated, version: "1.63.0" }));
    try {await expect(load()).rejects.toThrow(/Install @playwright\/test 1\.64\.0/u);}
    finally {fs.writeFileSync(installedManifest, original);}
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["missing executable", "stderr diagnostic", "stdout diagnostic", "no diagnostic", "output limit", "time limit", "caller cancellation", "unconfirmed stop"])(
    "settles %s from the collection process and removes temporary evidence", async (scenario) => {
      const { load, admission, signal } = collection();
      const time = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(time.signal);
      let temporary = "";
      const run = vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
        temporary = path.dirname(envPath(options, COLLECTION_REPORT_ENV));
        if (scenario === "time limit") {time.abort();}
        if (scenario === "caller cancellation") {signal.abort(new Error("collection cancelled by caller"));}
        if (scenario === "output limit") {options.onOutput?.("stdout", "x".repeat(COLLECTION_LIMITS.outputBytes + 1));}
        if (scenario === "unconfirmed stop") {return { ...success, terminationLease: unconfirmed };}
        return { success: false, returnCode: 1, error: scenario === "stderr diagnostic" ? " configuration failed " : " ",
          output: scenario === "stdout diagnostic" ? " list failed " : "",
          ...(scenario === "missing executable" ? { missingExecutable: "node" } : {}),
        };
      });
      const diagnostics: Record<string, RegExp> = {
        "missing executable": /Install Node.js/u, "stderr diagnostic": /configuration failed/u,
        "stdout diagnostic": /list failed/u, "no diagnostic": /Check the config and spec imports/u,
        "output limit": /exceeded its output limit/u, "time limit": /exceeded 30 seconds/u,
        "caller cancellation": /cancelled by caller/u, "unconfirmed stop": /termination could not be confirmed/u,
      };
      await expect(load()).rejects.toThrow(diagnostics[scenario]);
      expect(run).toHaveBeenCalledOnce();
      expect(fs.existsSync(temporary)).toBe(false);
      expect(admission.blocked).toBe(scenario === "unconfirmed stop");
    },
  );
});

describe("running a selected Playwright proof at the process boundary", () => {
  function proof(debug?: ProofDebugAttach) {
    const fixture = operationFixture(directory, { typescript: true });
    const packaged = path.join(directory, "dist");
    fs.mkdirSync(packaged);
    for (const entry of ["bridge", "reporter"]) {
      fs.writeFileSync(path.join(packaged, `standard-playwright-proof-${entry}.js`), `module.exports = '${entry}';\n`);
    }
    const admission = new ExecutionAdmission();
    const cancel = new AbortController();
    const request = { workspace: fixture.root, configFile: fixture.manifest.configFile, specFile: fixture.manifest.specFile,
      signal: cancel.signal, extension: { admission, directory: packaged, ...(debug ? { debug } : {}) },
    };
    const run = () => runStandardPlaywrightProof(request, fixture.inventory, fixture.selected);
    return { ...fixture, packaged, admission, cancel, request, run };
  }

  it("prepares a private typed operation and rejects an unselected extension request", async () => {
    const { run, request, manifest } = proof();
    const launch = vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
      const prepared = envPath(options, PROOF_MANIFEST);
      const proof = jsonFrom(prepared) as ProofManifest;
      expect(proof).toMatchObject({ configFile: manifest.configFile, specFile: manifest.specFile, selection: { selected: expect.any(Object) } });
      expect(fs.readdirSync(options.workingDir)).toEqual([]);
      expect(fs.readFileSync(proof.bridge, "utf8")).toBe("module.exports = 'bridge';\n");
      const args = tokenizeExecutableCommand(options.command).map(({ value }) => value);
      expect(args.slice(2)).toEqual(["test", "--config", proof.mirrorConfig, "--tsconfig", path.join(path.dirname(prepared), "tsconfig.json")]);
      expect(options.extraEnv?.["NODE_OPTIONS"]).toBe("--no-experimental-strip-types");
      return { ...success, error: "The child did not create a reporter file." };
    });
    await expect(collectStandardPlaywrightProof(request)).rejects.toThrow(/single TypeScript case must be selected/u);
    expect(launch).not.toHaveBeenCalled();
    await expect(run()).rejects.toThrow(/evidence could not be read:[\s\S]*child did not create a reporter file/u);
    const launched = launch.mock.calls[0]?.[0];
    expect(launched && fs.existsSync(path.dirname(envPath(launched, PROOF_MANIFEST)))).toBe(false);
  });

  it.each(["relative source path", "mixed extensions", "stale inventory", "selection absent from inventory", "missing packaged bridge",
    "spec outside the workspace", "expanded case limit"])(
    "refuses %s before creating a child", async (scenario) => {
      const fixture = proof();
      const { request, inventory, selected, packaged } = fixture;
      const launch = vi.spyOn(runner, "runBoundedCommand");
      if (scenario === "relative source path") {request.specFile = path.basename(request.specFile);}
      if (scenario === "mixed extensions") {
        const alternate = request.specFile.replace(/\.ts$/u, ".cjs");
        fs.copyFileSync(request.specFile, alternate);
        request.specFile = alternate;
      }
      if (scenario === "stale inventory") {fs.appendFileSync(request.specFile, "\n// source edited\n");}
      if (scenario === "spec outside the workspace") {
        const external = path.join(directory, "external.spec.ts");
        fs.copyFileSync(request.specFile, external);
        request.specFile = external;
      }
      if (scenario === "expanded case limit") {
        fs.writeFileSync(request.configFile, "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ repeatEach: 3 });\n");
        const cases = Array.from({ length: 86 }, (_, index) => `test('payment ${index}', () => {});`);
        fs.writeFileSync(request.specFile, ["import { test } from '@playwright/test';", ...cases].join("\n"));
      }
      if (scenario === "missing packaged bridge") {fs.rmSync(path.join(packaged, "standard-playwright-proof-bridge.js"));}
      const changed = scenario === "selection absent from inventory" ? { ...selected, id: `${"b".repeat(20)}-${"b".repeat(20)}` } : selected;
      await expect(runStandardPlaywrightProof(request, inventory, changed)).rejects.toThrow(
        /paths must be absolute|single TypeScript case must be selected|different config or spec bytes|no unique match|ENOENT|inside the workspace|combination exceeds the case limit/u,
      );
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it("refuses a standalone proof on an unsupported runtime before invoking a child", async () => {
    const { root, manifest } = proof();
    vi.spyOn(evidence, "supportsProofRuntime").mockReturnValue(false);
    const launch = vi.spyOn(runner, "runBoundedCommand");
    await expect(collectStandardPlaywrightProof({ workspace: root, configFile: manifest.configFile, specFile: manifest.specFile }))
      .rejects.toThrow(/outside the proof/u);
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["missing executable", "unconfirmed stop", "output budget", "cancelled", "source changed"])(
    "revokes or cleans up the prepared operation if the proof process reports %s", async (scenario) => {
      const { run, cancel, admission, manifest } = proof();
      let temporary = "";
      vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
        temporary = path.dirname(envPath(options, PROOF_MANIFEST));
        if (scenario === "source changed") {fs.appendFileSync(manifest.specFile, "\n// source edited during run\n");}
        if (scenario === "cancelled") {cancel.abort(new Error("proof cancelled by caller"));}
        if (scenario === "output budget") {options.onOutput?.("stderr", "x".repeat(PROOF_LIMITS.outputBytes + 1));}
        if (scenario === "cancelled" || scenario === "output budget") {
          expect(options.signal?.aborted).toBe(true);
          expect(fs.existsSync(path.join(temporary, "active"))).toBe(false);
        }
        return { ...success, ...(scenario === "missing executable" ? { missingExecutable: "node" } : {}),
          ...(scenario === "unconfirmed stop" ? { terminationLease: unconfirmed } : {}),
        };
      });
      await expect(run()).rejects.toThrow(/standalone Node.js version|termination could not be confirmed|output exceeded its byte limit|cancelled by caller|changed after admission/u);
      if (scenario === "unconfirmed stop") {await expect(admission.ensureAvailable()).rejects.toBeInstanceOf(ExecutionAdmissionBlockedError);}
      expect(temporary).not.toBe("");
      expect(fs.existsSync(temporary)).toBe(false);
    },
  );

  it("rechecks debugger identity before requesting an attachment", async () => {
    const attach = vi.fn<ProofDebugAttach>();
    const { run, selected } = proof(attach);
    vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
      const manifestPath = envPath(options, PROOF_MANIFEST);
      const prepared = jsonFrom(manifestPath) as ProofManifest;
      const active = path.join(path.dirname(manifestPath), "active");
      writeDebugEvidence(path.join(path.dirname(manifestPath), PROOF_DEBUG.endpoint), {
        token: prepared.token, selected, url: "ws://192.0.2.1:1234/fd786582-270c-4d05-88c2-94257830503e",
      });
      expect(options.freezeOnCancel).toBe(true);
      await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
      expect(fs.existsSync(active)).toBe(false);
      return success;
    });
    await expect(run()).rejects.toThrow(/valid loopback inspector URL/u);
    expect(attach).not.toHaveBeenCalled();
  });

  it.each(["completed", "disconnected"])("reconciles a %s selected debug session", async (scenario) => {
    const url = "ws://127.0.0.1:12345/fd786582-270c-4d05-88c2-94257830503e";
    let onAttach: ((target: Parameters<ProofDebugAttach>[0]) => void) | undefined;
    const attached = new Promise<Parameters<ProofDebugAttach>[0]>((resolve) => {onAttach = resolve;});
    let onDetached: (() => void) | undefined;
    const detached = new Promise<void>((resolve) => {onDetached = resolve;});
    const attach = vi.fn<ProofDebugAttach>(async (target, signal) => {
      onAttach?.(target);
      if (scenario === "completed") {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        onDetached?.();
      }
    });
    const { run, selected } = proof(attach);
    const launch = vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
      const manifestPath = envPath(options, PROOF_MANIFEST);
      const prepared = jsonFrom(manifestPath) as ProofManifest;
      const operation = path.dirname(manifestPath);
      const permit = { token: prepared.token, selected };
      const stopped = new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
      writeDebugEvidence(path.join(operation, PROOF_DEBUG.endpoint), { ...permit, url });
      const target = await attached;
      expect(target.url).toBe(url);
      expect(target.startupMs).toBeGreaterThan(0);
      expect(target.finished()).toBe(false);
      if (scenario === "completed") {
        writeDebugEvidence(path.join(operation, PROOF_DEBUG.resumed), permit);
        writeDebugEvidence(path.join(operation, PROOF_DEBUG.completed), permit);
        await detached;
        proofReportFixture(operation, prepared, ["passed"]).publish();
      } else {await stopped;}
      return success;
    });
    if (scenario === "completed") {
      await expect(run()).resolves.toEqual({ selected, status: "passed", attempts: [{ retry: 0, worker: 3, parallel: 0, status: "passed" }] });
    } else {
      await expect(run()).rejects.toThrow(/debugger disconnected before the selected test completed/u);
    }
    expect(launch).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
  });

  it("allows only one pending proof even while a child holds the operation slot", async () => {
    const fixture = proof();
    let releaseChild: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {releaseChild = resolve;});
    const launch = vi.spyOn(runner, "runBoundedCommand").mockImplementation(async (options) => {
      await pending;
      const file = envPath(options, PROOF_MANIFEST);
      const manifest = jsonFrom(file) as ProofManifest;
      writeEvidence(path.join(path.dirname(file), "reporter.json"), { token: manifest.token, cases: [], attempts: [], status: "passed" });
      return success;
    });
    const first = fixture.run();
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    try {await expect(fixture.run()).rejects.toThrow(/another proof operation is in progress/u);}
    finally {releaseChild?.();}
    await expect(first).rejects.toThrow(/case inventory exceeds its limit or is empty/u);
  });
});
