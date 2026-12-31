import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { quoteExecutableArgument } from "../../utils/shell";
import { errorMessage } from "../../utils/text";
import type { Logger } from "../../utils/logger";
import { runBoundedCommand } from "../bounded-command-runner";
import { ExecutionAdmission } from "../execution-admission";
import { TemporaryReport } from "../temporary-report";
import {
  bytesFrom, caseFrom, caseKey, evidenceText, inside, inventoryFrom, jsonFrom, proofDigest, PROOF_LIMITS, PROOF_MANIFEST,
  PROOF_VERSION, readOperation, record, requireProof, supportsProofRuntime, verifiedSources, writePrivate,
  type ProofCase, type ProofInventory, type ProofManifest, type ProofSelection,
} from "./evidence";
import { readProofReports, reconcileProof, type ProofResult } from "./result";
import { admitConfig, admitSpec } from "./source-policy";

export interface ProofRequest {
  readonly workspace: string;
  readonly configFile: string;
  readonly specFile: string;
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
}

const admission = new ExecutionAdmission();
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
  requireProof(supportsProofRuntime(), "this Node and platform combination is outside the proof.");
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
  requireProof(inside(workspace, configFile) && inside(workspace, specFile) &&
    configFile.endsWith(".config.cjs") && specFile.endsWith(".spec.cjs"), "choose a CommonJS config and spec inside the workspace.");
  const config = bytesFrom(configFile, PROOF_LIMITS.sourceBytes);
  const spec = bytesFrom(specFile, PROOF_LIMITS.sourceBytes);
  const policy = admitConfig(config);
  const declarations = admitSpec(spec);
  requireProof(declarations.length * policy.projects.length * policy.repeats <= PROOF_LIMITS.cases,
    "the declared project, repeat and test combination exceeds the case limit.");
  const configDirectory = path.dirname(configFile);
  const testDirectory = path.resolve(configDirectory, policy.testDir);
  requireProof(policy.testDir.length > 0 && !path.isAbsolute(policy.testDir) &&
    (testDirectory === configDirectory || inside(configDirectory, testDirectory)) &&
    inside(testDirectory, specFile) && fs.realpathSync(testDirectory) === testDirectory,
  "testDir must be in the config directory and contain the selected spec.");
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
  const bridge = path.join(__dirname, "standard-playwright-proof-bridge.js");
  const reporter = path.join(__dirname, "standard-playwright-proof-reporter.js");
  requireProof(fs.statSync(bridge).isFile() && fs.statSync(reporter).isFile(), "the packaged proof bridge or reporter is missing.");
  const mirror = (file: string): string => path.join(directory, "workspace", path.relative(workspace, file));
  const manifest: ProofManifest = {
    ...identity, testPackage, reporter, declarations,
    token: randomUUID(),
    mirrorConfig: mirror(configFile),
    mirrorSpec: mirror(specFile),
    mirrorRoot: mirror(testDirectory),
    titleFile: path.relative(testDirectory, specFile),
    projects: policy.projects,
    repeats: policy.repeats,
    retries: policy.retries,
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
  const useBridge = `require(${JSON.stringify(bridge)})`;
  const args = `${JSON.stringify(manifestPath)}, __filename, ${JSON.stringify(binding)}`;
  writePrivate(manifest.mirrorConfig, `module.exports = ${useBridge}.loadProofConfig(${args});\n`);
  writePrivate(manifest.mirrorSpec, `${useBridge}.loadProofSpec(${args});\n`);
  return { cli, identity, manifest, manifestPath, binding };
}

function childEnvironment(manifestPath: string, directory: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined]));
  return {
    ...env,
    PATH: process.env["PATH"],
    [PROOF_MANIFEST]: manifestPath,
    PWTEST_CACHE_DIR: path.join(directory, "transforms"),
    PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: path.join(directory, "last-run.json"),
  };
}

async function launch(request: ProofRequest, selection?: ProofSelection) {
  requireProof(!operationRunning, "another proof operation is in progress.");
  operationRunning = true;
  const logger = request.logger ?? quietLogger;
  try {
    await admission.ensureAvailable();
    request.signal?.throwIfAborted();
    const temporary = TemporaryReport.create((error) => logger.warn(error.message));
    try {
      const directory = fs.realpathSync(path.dirname(temporary.jsonPath));
      const { cli, identity, manifest, manifestPath, binding } = prepare(request, directory, selection);
      // A lost --config cannot make the CLI discover either an original suite or a generated bridge.
      const workingDir = path.join(directory, "cwd");
      fs.mkdirSync(workingDir);
      const budget = new AbortController();
      const timeout = AbortSignal.timeout(PROOF_LIMITS.runMs);
      const signal = AbortSignal.any([budget.signal, timeout, ...(request.signal ? [request.signal] : [])]);
      const revoke = (): void => {
        try {fs.rmSync(path.join(directory, "active"), { force: true });}
        catch (error) {logger.warn(`Could not revoke the Playwright proof operation: ${errorMessage(error)}`);}
      };
      signal.addEventListener("abort", revoke, { once: true });
      if (signal.aborted) {revoke();}
      try {
        let outputBytes = 0;
        const args = [process.execPath, cli, "test", "--config", manifest.mirrorConfig, ...(selection ? [] : ["--list"])];
        const result = await runBoundedCommand({
          command: args.map(quoteExecutableArgument).join(" "),
          workingDir,
          extraEnv: childEnvironment(manifestPath, directory),
          signal,
          logger,
          onOutput: (_stream, text) => {
            outputBytes += Buffer.byteLength(text);
            if (outputBytes > PROOF_LIMITS.outputBytes) {budget.abort(new Error("Playwright proof process output exceeded its byte limit."));}
          },
        });
        if (result.terminationLease) {await admission.block(result.terminationLease);}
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
