import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { quoteExecutableArgument } from "../../utils/shell";
import { errorMessage } from "../../utils/text";
import type { Logger } from "../../utils/logger";
import { runBoundedCommand } from "../bounded-command-runner";
import { ExecutionAdmission, ExecutionAdmissionBlockedError } from "../execution-admission";
import { TemporaryReport } from "../temporary-report";
import {
  bridgeSource, bytesFrom, caseFrom, caseKey, evidenceText, inside, inventoryFrom, isProofInspectorUrl, jsonFrom, proofDigest,
  PROOF_DEBUG, PROOF_LIMITS, PROOF_MANIFEST,
  PROOF_TSCONFIG, PROOF_VERSION, readOperation, record, requireCommonJsTypeScript, requireProof,
  supportsProofRuntime, verifiedSources, writePrivate,
  type ProofCase, type ProofInventory, type ProofManifest, type ProofSelection,
} from "./evidence";
import { readProofReports, reconcileProof, type ProofResult } from "./result";
import { admitConfig, admitSpec, proofTestDirectory } from "./source-policy";

export interface ProofRequest {
  readonly workspace: string;
  readonly configFile: string;
  readonly specFile: string;
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
  readonly extension?: {
    readonly admission: ExecutionAdmission;
    readonly directory: string;
    readonly debug?: ProofDebugAttach;
  };
}

export type ProofDebugAttach = (
  target: {
    readonly url: string;
    readonly startupMs: number;
    readonly finished: () => boolean;
    readonly fail: (error: unknown) => void;
  },
  signal: AbortSignal,
) => Promise<void>;

const standaloneAdmission = new ExecutionAdmission();
let operationRunning = false;
const quietLogger = { debug() {}, warn() {}, error() {} } as unknown as Logger;

function workspacePackage(workspace: string, source: string): string {
  for (let folder = path.dirname(source); folder === workspace || inside(workspace, folder); folder = path.dirname(folder)) {
    const packageFile = path.join(folder, "node_modules", "@playwright", "test", "package.json");
    if (fs.existsSync(packageFile)) {return fs.realpathSync(packageFile);}
  }
  throw new Error("Install Playwright in the selected workspace before running its proof.");
}

function localPlaywright(workspace: string, configFile: string, specFile: string): { cli: string; testPackage: string } {
  const fromConfig = createRequire(configFile);
  const testPackage = fs.realpathSync(fromConfig.resolve("@playwright/test"));
  const testPackageFile = fs.realpathSync(fromConfig.resolve("@playwright/test/package.json"));
  requireProof(workspacePackage(workspace, configFile) === testPackageFile &&
    workspacePackage(workspace, specFile) === testPackageFile &&
    fs.realpathSync(createRequire(specFile).resolve("@playwright/test")) === testPackage &&
    path.dirname(testPackage) === path.dirname(testPackageFile),
    "the config and spec do not resolve the same local Playwright installation.");
  const fromTest = createRequire(testPackageFile);
  const cli = fs.realpathSync(fromConfig.resolve("@playwright/test/cli"));
  requireProof(path.dirname(cli) === fs.realpathSync(path.dirname(testPackageFile)), "the CLI is outside the resolved test package.");
  const playwright = fromTest.resolve("playwright/package.json");
  const core = createRequire(playwright).resolve("playwright-core/package.json");
  for (const file of [testPackageFile, playwright, core]) {
    requireProof(record(jsonFrom(file))?.["version"] === PROOF_VERSION, `the installed Playwright packages must be version ${PROOF_VERSION}.`);
  }
  return { cli, testPackage };
}

function prepare(request: ProofRequest, directory: string, selection: ProofSelection | undefined) {
  requireProof([request.workspace, request.configFile, request.specFile].every((file) => path.isAbsolute(file)),
    "the workspace, config and spec paths must be absolute.");
  const workspace = fs.realpathSync(request.workspace);
  const configFile = fs.realpathSync(request.configFile);
  const specFile = fs.realpathSync(request.specFile);
  const typescript = configFile.endsWith(".config.ts") && specFile.endsWith(".spec.ts");
  requireProof(!request.extension || (typescript && selection), "a single TypeScript case must be selected.");
  requireProof(inside(workspace, configFile) && inside(workspace, specFile) &&
    (typescript || (configFile.endsWith(".config.cjs") && specFile.endsWith(".spec.cjs"))),
  "choose a matching .config.cjs and .spec.cjs pair or .config.ts and .spec.ts pair inside the workspace.");
  if (typescript) {
    requireCommonJsTypeScript(configFile);
    requireCommonJsTypeScript(specFile);
  }
  const config = bytesFrom(configFile, PROOF_LIMITS.sourceBytes);
  const spec = bytesFrom(specFile, PROOF_LIMITS.sourceBytes);
  const policy = admitConfig(config, typescript);
  const declarations = admitSpec(spec, typescript);
  requireProof(declarations.length * policy.projects.length * policy.repeats <= PROOF_LIMITS.cases,
    "the declared project, repeat and test combination exceeds the case limit.");
  const testDirectory = proofTestDirectory(configFile, specFile, policy.testDir);
  const identity = { configFile, specFile, configDigest: proofDigest(config), specDigest: proofDigest(spec) };
  if (selection) {
    const { inventory } = selection;
    requireProof(inventory?.configFile === configFile && inventory.specFile === specFile &&
      inventory.configDigest === identity.configDigest && inventory.specDigest === identity.specDigest,
    "the inventory belongs to different config or spec bytes.");
    requireProof(inventory.cases.filter((item) => caseKey(item) === caseKey(selection.selected)).length === 1,
      "the inventory has no unique match for the selection.");
  }

  const { cli, testPackage } = localPlaywright(workspace, configFile, specFile);
  const packaged = request.extension?.directory ?? __dirname;
  const packagedBridge = path.join(packaged, "standard-playwright-proof-bridge.js");
  const packagedReporter = path.join(packaged, "standard-playwright-proof-reporter.js");
  requireProof(fs.statSync(packagedBridge).isFile() && fs.statSync(packagedReporter).isFile(), "the packaged proof bridge or reporter is missing.");
  // Playwright does not transform files under node_modules. The generated .ts wrappers are plain
  // CommonJS and retain their .ts names for the runner's file and case identity.
  const mirrorBase = typescript ? path.join(directory, "node_modules", "specwright-proof") : directory;
  const mirror = (file: string): string => path.join(mirrorBase, "workspace", path.relative(workspace, file));
  const bridge = typescript ? path.join(mirrorBase, "bridge.cjs") : packagedBridge;
  const reporter = typescript ? path.join(mirrorBase, "reporter.cjs") : packagedReporter;
  const manifest: ProofManifest = {
    ...identity, testPackage, bridge, reporter, declarations,
    token: randomUUID(),
    mirrorConfig: mirror(configFile),
    mirrorSpec: mirror(specFile),
    mirrorRoot: mirror(testDirectory),
    titleFile: path.relative(testDirectory, specFile),
    projects: policy.projects,
    repeats: policy.repeats,
    retries: request.extension?.debug ? 0 : policy.retries,
    ...(request.extension?.debug ? { debug: true } : {}),
    ...(selection ? { selection } : {}),
  };
  writePrivate(path.join(directory, "config.source"), config);
  writePrivate(path.join(directory, "spec.source"), spec);
  writePrivate(path.join(directory, "active"), manifest.token);
  const manifestPath = path.join(directory, "operation.json");
  const manifestText = evidenceText(manifest);
  const binding = proofDigest(manifestText);
  writePrivate(manifestPath, manifestText);
  fs.mkdirSync(path.dirname(manifest.mirrorConfig), { recursive: true });
  fs.mkdirSync(path.dirname(manifest.mirrorSpec), { recursive: true });
  fs.mkdirSync(path.join(directory, "receipts"));
  const tsconfig = typescript ? path.join(directory, PROOF_TSCONFIG.name) : undefined;
  if (tsconfig) {
    writePrivate(bridge, bytesFrom(packagedBridge, PROOF_LIMITS.evidenceBytes));
    writePrivate(reporter, bytesFrom(packagedReporter, PROOF_LIMITS.evidenceBytes));
    writePrivate(tsconfig, PROOF_TSCONFIG.text);
    writePrivate(mirror(path.join(workspace, "package.json")), '{"type":"commonjs"}\n');
  }
  writePrivate(manifest.mirrorConfig, bridgeSource(bridge, manifestPath, binding, "config"));
  writePrivate(manifest.mirrorSpec, bridgeSource(bridge, manifestPath, binding, "spec"));
  return { cli, identity, manifest, manifestPath, binding, tsconfig };
}

function childEnvironment(manifestPath: string, directory: string, typescript: boolean): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined]));
  return {
    ...env,
    PATH: process.env["PATH"],
    ...(typescript ? { NODE_OPTIONS: "--no-experimental-strip-types" } : {}),
    [PROOF_MANIFEST]: manifestPath,
    PWTEST_CACHE_DIR: path.join(directory, "transforms"),
    PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: path.join(directory, "last-run.json"),
  };
}

function readDebugEvidence(directory: string, name: string, manifest: ProofManifest): Record<string, unknown> | undefined {
  const file = path.join(directory, name);
  if (!fs.existsSync(file)) {return undefined;}
  const evidence = record(jsonFrom(file));
  requireProof(evidence?.["token"] === manifest.token && manifest.selection &&
    caseKey(caseFrom(evidence["selected"])) === caseKey(manifest.selection.selected),
  "the debugger evidence does not match the selected operation.");
  return evidence;
}

async function debugSelectedWorker(
  directory: string, manifest: ProofManifest, attach: ProofDebugAttach, signal: AbortSignal,
  workerSettled: AbortSignal, fail: (error: unknown) => void,
): Promise<void> {
  const opening = AbortSignal.any([signal, workerSettled]);
  const deadline = performance.now() + PROOF_DEBUG.startupMs;
  const waitForStartup = async (name: string, message: string, waiting = opening): Promise<Record<string, unknown>> => {
    while (performance.now() < deadline) {
      waiting.throwIfAborted();
      const evidence = readDebugEvidence(directory, name, manifest);
      if (evidence) {return evidence;}
      await delay(25, undefined, { signal: waiting });
    }
    throw new Error(message);
  };
  const endpoint = await waitForStartup(PROOF_DEBUG.endpoint, "The Playwright worker debugger did not start within 20 seconds.");
  opening.throwIfAborted();
  const url = endpoint["url"];
  requireProof(isProofInspectorUrl(url), "the selected worker did not report a valid loopback inspector URL.");
  const finished = (): boolean => readDebugEvidence(directory, PROOF_DEBUG.completed, manifest) !== undefined;
  const lifetime = new AbortController();
  const attached = AbortSignal.any([workerSettled, lifetime.signal]);
  const session = attach({ url, startupMs: Math.max(1, Math.ceil(deadline - performance.now())), finished, fail }, attached);
  const completion = (async () => {
    await waitForStartup(PROOF_DEBUG.resumed,
      "The selected Playwright worker did not resume from debugger startup within 20 seconds.",
      AbortSignal.any([opening, attached]));
    while (!finished()) {await delay(25, undefined, { signal: attached });}
  })();
  try {
    await Promise.race([session, completion]);
    requireProof(attached.aborted || finished(), "the debugger disconnected before the selected test completed.");
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    lifetime.abort();
    await session.catch(() => undefined);
  }
}

async function launch(request: ProofRequest, selection?: ProofSelection) {
  requireProof(!operationRunning, "another proof operation is in progress.");
  requireProof(request.extension !== undefined || supportsProofRuntime(), "this Node and platform combination is outside the proof.");
  operationRunning = true;
  const logger = request.logger ?? quietLogger;
  const admission = request.extension?.admission ?? standaloneAdmission;
  try {
    await admission.ensureAvailable();
    request.signal?.throwIfAborted();
    const temporary = TemporaryReport.create((error) => logger.warn(error.message));
    try {
      const directory = fs.realpathSync(path.dirname(temporary.jsonPath));
      const { cli, identity, manifest, manifestPath, binding, tsconfig } = prepare(request, directory, selection);
      // A lost --config cannot make the CLI discover either an original suite or a generated bridge.
      const workingDir = path.join(directory, "cwd");
      fs.mkdirSync(workingDir);
      const budget = new AbortController();
      const debug = request.extension?.debug;
      const timeout = AbortSignal.timeout(debug ? PROOF_DEBUG.hostMs : PROOF_LIMITS.runMs);
      const signal = AbortSignal.any([budget.signal, timeout, ...(request.signal ? [request.signal] : [])]);
      const awaitingDebugger = new AbortController();
      const debuggerFailed = (error: unknown): void => {
        if (!signal.aborted && !awaitingDebugger.signal.aborted) {budget.abort(error);}
      };
      const debugging = debug && debugSelectedWorker(
        directory, manifest, debug, signal, awaitingDebugger.signal, debuggerFailed,
      ).catch(debuggerFailed);
      const revoke = (): void => {
        try {fs.rmSync(path.join(directory, "active"), { force: true });}
        catch (error) {logger.warn(`Could not revoke the Playwright proof operation: ${errorMessage(error)}`);}
      };
      signal.addEventListener("abort", revoke, { once: true });
      if (signal.aborted) {revoke();}
      try {
        let outputBytes = 0;
        const args = [request.extension ? "node" : process.execPath, cli, "test", "--config", manifest.mirrorConfig,
          ...(tsconfig ? ["--tsconfig", tsconfig] : []), ...(selection ? [] : ["--list"])];
        const result = await runBoundedCommand({
          command: args.map(quoteExecutableArgument).join(" "),
          workingDir,
          extraEnv: childEnvironment(manifestPath, directory, tsconfig !== undefined),
          signal,
          ...(debug ? { freezeOnCancel: true } : {}),
          logger,
          onOutput: (_stream, text) => {
            outputBytes += Buffer.byteLength(text);
            if (outputBytes > PROOF_LIMITS.outputBytes) {budget.abort(new Error("Playwright proof process output exceeded its byte limit."));}
          },
        });
        awaitingDebugger.abort();
        await debugging;
        if (result.terminationLease) {
          await admission.block(result.terminationLease);
          throw new ExecutionAdmissionBlockedError(result.terminationLease);
        }
        requireProof(!result.missingExecutable, "install a supported standalone Node.js version on PATH.");
        requireProof(!result.terminationFailure, result.terminationFailure ?? "");
        signal.throwIfAborted();
        verifiedSources(manifest, directory);
        readOperation(manifestPath, binding);
        const evidence = await readProofReports(directory, manifest, signal).catch((error: unknown) => {
          const diagnostic = result.error.trim().slice(0, 1024);
          throw new Error(`Playwright proof evidence could not be read: ${errorMessage(error)}${diagnostic ? `\n${diagnostic}` : ""}`);
        });
        signal.throwIfAborted();
        if (!selection) {
          requireProof(result.success && evidence.status === "passed" && evidence.attempts.length === 0 &&
            !fs.existsSync(path.join(directory, "permit.json")) && fs.readdirSync(path.join(directory, "receipts")).length === 0,
          "collection did not finish without test execution.");
        }
        const completed = selection
          ? reconcileProof(directory, manifest, evidence, result.returnCode)
          : { ...identity, cases: evidence.cases };
        readOperation(manifestPath, binding);
        verifiedSources(manifest, directory);
        return completed;
      } finally {
        awaitingDebugger.abort();
        await debugging;
        signal.removeEventListener("abort", revoke);
        revoke();
      }
    } finally {
      temporary.dispose();
    }
  } finally {
    operationRunning = false;
  }
}

/** Internal proof API. Call only for an explicitly selected config and spec in a trusted workspace. */
export async function collectStandardPlaywrightProof(request: ProofRequest): Promise<ProofInventory> {
  const result = await launch({ ...request });
  requireProof("cases" in result, "collection returned run evidence.");
  return result;
}

/** Run one collected declaration. Recollection and the worker guard are mandatory. */
export async function runStandardPlaywrightProof(
  request: ProofRequest, inventory: ProofInventory, selected: ProofCase,
): Promise<ProofResult> {
  const result = await launch({ ...request }, { inventory: inventoryFrom(inventory), selected: caseFrom(selected) });
  requireProof("attempts" in result, "execution returned collection evidence.");
  return result;
}
