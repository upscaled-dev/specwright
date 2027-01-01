import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { parseBddSourcePath } from "../../parsers/bdd-file-data-parser";
import { predatesRun, readFileVersion, sourceTextFingerprint } from "../../traceability/file-version";
import type { Logger } from "../../utils/logger";
import { readPlaywrightReport } from "../../utils/playwright-report-reader";
import { quoteExecutableArgument } from "../../utils/shell";
import { errMsg } from "../../utils/text";
import { fileInFolder, relativeChildPath } from "../../utils/working-dir";
import { runBoundedCommand } from "../bounded-command-runner";
import { ExecutionAdmission, ExecutionAdmissionBlockedError } from "../execution-admission";
import { TemporaryReport } from "../temporary-report";
import {
  COLLECTION_CONFIG_ENV, COLLECTION_LIMITS, COLLECTION_REPORT_ENV, COLLECTION_REPORTER,
  casesByFile, isCollectedCase, playwrightCaseLabel, visibleTitle, type CollectedPlaywrightCase,
} from "./collection-report";
import { PROOF_VERSION, proofDigest, record, type ProofCase, type ProofInventory } from "./evidence";

export interface PlaywrightCollectionTarget {
  readonly root: string;
  readonly config: string;
}

export type LocatedPlaywrightCase = CollectedPlaywrightCase & {
  readonly sourceFingerprint: string;
  readonly run?: { readonly workspace: string; readonly inventory: ProofInventory; readonly selected: ProofCase };
};

interface PlaywrightInventory {
  readonly cases: readonly LocatedPlaywrightCase[];
  readonly supportedRuntime: boolean;
}

const BDD_OWNERSHIP = "Use a standalone Playwright config and test directory without generated Playwright BDD tests.";

async function readSource(file: string, remaining: number = COLLECTION_LIMITS.sourceBytes): Promise<Buffer> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > Math.min(remaining, COLLECTION_LIMITS.sourceBytes)) {
      throw new Error("Playwright collection exceeded the source byte limit or found a non-regular source file.");
    }
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) {break;}
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error("Playwright source changed while it was read. Load Playwright tests again.");
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function requirePlainSource(file: string, source: string, root: string): void {
  if (/\bplaywright-bdd\b/u.test(source) || parseBddSourcePath(source, root) !== undefined ||
      /(?:^|[\\/])\.features-gen(?:[\\/]|$)|\.feature\.spec\.[cm]?tsx?$/iu.test(file)) {
    throw new Error(BDD_OWNERSHIP);
  }
}

async function localPlaywright(root: string, config: string): Promise<string> {
  const guidance = `Install @playwright/test ${PROOF_VERSION} in this workspace folder before loading Playwright tests.`;
  const nodeModules = path.join(root, "node_modules");
  try {
    const local = await fs.promises.realpath(path.join(nodeModules, "@playwright", "test", "package.json"));
    const configRequire = createRequire(config);
    const cli = await fs.promises.realpath(configRequire.resolve("@playwright/test/cli"));
    if (configRequire.resolve("@playwright/test/package.json") !== local ||
        path.dirname(cli) !== path.dirname(local) || !(await fs.promises.stat(cli)).isFile()) {
      throw new Error(guidance);
    }
    const runner = createRequire(local).resolve("playwright/package.json");
    const core = createRequire(runner).resolve("playwright-core/package.json");
    const packages = [["@playwright/test", local], ["playwright", runner], ["playwright-core", core]] as const;
    for (const [name, file] of packages) {
      const manifest = await fs.promises.realpath(file);
      if (!relativeChildPath(nodeModules, manifest)) {throw new Error(guidance);}
      const data = record(JSON.parse((await readSource(manifest)).toString("utf8")) as unknown);
      if (data?.["name"] !== name || data["version"] !== PROOF_VERSION) {throw new Error(guidance);}
    }
    return cli;
  } catch {
    throw new Error(guidance);
  }
}

async function admittedCases(
  report: unknown, target: PlaywrightCollectionTarget, root: string, config: string, configBytes: Buffer,
  startedAt: number, signal: AbortSignal,
): Promise<PlaywrightInventory> {
  const response = record(report);
  const reported: unknown = response?.["cases"];
  if (!Array.isArray(reported) || reported.length > COLLECTION_LIMITS.cases || !reported.every(isCollectedCase)) {
    throw new Error("Playwright returned an incomplete or invalid test inventory.");
  }
  // Keep the validated case identity. Only this host may add a run target.
  const items = reported.map(({ id, project, titlePath, file, line, column, repeat }) =>
    ({ id, project, titlePath: [...titlePath], file, line, column, repeat }));
  const configDigest = proofDigest(configBytes);
  const hints = record(response?.["runnable"]);
  const specs = new Map<string, string>();
  if (response?.["supportedRuntime"] === true && hints?.["configDigest"] === configDigest &&
      predatesRun(await readFileVersion(config), startedAt) &&
      Array.isArray(hints["specs"]) && hints["specs"].length <= items.length) {
    for (const hint of hints["specs"] as unknown[]) {
      const value = record(hint);
      if (typeof value?.["file"] === "string" && typeof value["digest"] === "string") {specs.set(value["file"], value["digest"]);}
    }
  }
  const byFile = casesByFile(items);
  const ids = new Set<string>();
  const labels = new Set<string>();
  const sources = new Map<string, { lines: readonly string[]; fingerprint: string; inventory?: ProofInventory }>();
  const cases: LocatedPlaywrightCase[] = [];
  let remaining = COLLECTION_LIMITS.totalSourceBytes;
  for (const item of items) {
    signal.throwIfAborted();
    const title = visibleTitle(playwrightCaseLabel(item));
    if (!title || !visibleTitle(item.titlePath.at(-1) ?? "")) {
      throw new Error(`Give every Playwright test a visible title. Check ${path.relative(root, item.file)}:${item.line}:${item.column}. ` +
        "Remove any control characters from the test and its suite names.");
    }
    const label = JSON.stringify([item.project, item.file, title]);
    if (ids.has(item.id) || labels.has(label)) {
      throw new Error("Use distinct Playwright test titles in each file and project, including the displayed repeat labels.");
    }
    labels.add(label);
    ids.add(item.id);
    let snapshot = sources.get(item.file);
    if (!snapshot) {
      if (!/\.[cm]?tsx?$/iu.test(item.file) || !await fileInFolder(item.file, root)) {
        throw new Error("Use local TypeScript test files inside the selected workspace folder.");
      }
      const bytes = await readSource(item.file, remaining);
      remaining -= bytes.length;
      const source = bytes.toString("utf8");
      requirePlainSource(item.file, source, root);
      snapshot = { lines: source.replace(/^\uFEFF/u, "").split(/\r\n|\n|\r/u), fingerprint: sourceTextFingerprint(source) };
      const specDigest = specs.get(item.file);
      const fileCases = byFile.get(item.file);
      if (specDigest && fileCases && config.endsWith(".config.ts") && item.file.endsWith(".spec.ts") &&
          proofDigest(bytes) === specDigest && predatesRun(await readFileVersion(item.file), startedAt)) {
        snapshot.inventory = { configFile: config, configDigest, specFile: item.file, specDigest, cases: fileCases };
      }
      sources.set(item.file, snapshot);
    }
    const line = snapshot.lines[item.line - 1];
    if (line === undefined || item.column - 1 >= line.length) {
      throw new Error("A reported Playwright source position is no longer valid. Load Playwright tests again.");
    }
    cases.push({
      ...item, file: path.join(target.root, path.relative(root, item.file)), sourceFingerprint: snapshot.fingerprint,
      ...(snapshot.inventory ? { run: { workspace: root, inventory: snapshot.inventory, selected: item } } : {}),
    });
  }
  return { cases, supportedRuntime: response?.["supportedRuntime"] === true };
}

/** Called only by the explicit collection operation in the selected execution slot. */
export async function collectPlaywright(
  target: PlaywrightCollectionTarget,
  reporter: string,
  admission: ExecutionAdmission,
  logger: Logger,
  signal: AbortSignal,
): Promise<PlaywrightInventory> {
  await admission.ensureAvailable();
  signal.throwIfAborted();
  const root = await fs.promises.realpath(target.root);
  const config = await fileInFolder(target.config, target.root, () => Promise.resolve(root));
  if (config === undefined) {throw new Error("Choose a local Playwright config inside the workspace folder.");}
  const configBytes = await readSource(config);
  requirePlainSource(config, configBytes.toString("utf8"), root);
  const packageFile = path.join(root, "package.json");
  if (fs.existsSync(packageFile)) {
    const manifest = await fileInFolder(packageFile, root);
    if (manifest === undefined) {throw new Error("Use a regular package.json inside the workspace folder.");}
    requirePlainSource(manifest, (await readSource(manifest)).toString("utf8"), root);
  }
  const cli = await localPlaywright(root, config);
  if (!fs.existsSync(reporter) || path.basename(reporter) !== COLLECTION_REPORTER) {
    throw new Error("The Specwright Playwright collection reporter is missing. Reinstall Specwright.");
  }

  const report = TemporaryReport.create((error) => logger.warn(errMsg(error)));
  try {
    const timeout = AbortSignal.timeout(COLLECTION_LIMITS.timeMs);
    const outputBudget = new AbortController();
    const bounded = AbortSignal.any([signal, timeout, outputBudget.signal]);
    let outputBytes = 0;
    const startedAt = Date.now();
    const result = await runBoundedCommand({
      command: ["node", cli, "test", "--list", "--pass-with-no-tests", "--config", config, "--reporter", reporter]
        .map(quoteExecutableArgument).join(" "),
      workingDir: root,
      extraEnv: {
        [COLLECTION_REPORT_ENV]: report.jsonPath,
        [COLLECTION_CONFIG_ENV]: config,
        PWTEST_CACHE_DIR: path.join(path.dirname(report.jsonPath), "transform"),
        PW_TEST_REPORTER: "",
        NODE_OPTIONS: "",
        NODE_PATH: "",
        FORCE_COLOR: "0",
      },
      logger,
      signal: bounded,
      onOutput: (_stream, text) => {
        outputBytes += Buffer.byteLength(text);
        if (outputBytes > COLLECTION_LIMITS.outputBytes) {outputBudget.abort();}
      },
    });
    if (result.terminationLease) {
      await admission.block(result.terminationLease);
      throw new ExecutionAdmissionBlockedError(result.terminationLease);
    }
    if (result.terminationFailure) {throw new Error(result.terminationFailure);}
    if (timeout.aborted) {throw new Error("Playwright collection exceeded 30 seconds. Narrow the config's test scope and try again.");}
    if (outputBudget.signal.aborted) {throw new Error("Playwright collection exceeded its output limit. Reduce logging and try again.");}
    signal.throwIfAborted();
    if (!result.success) {
      const diagnostic = (result.error.trim() || result.output.trim()).slice(0, 1_024);
      throw new Error(result.missingExecutable
        ? "Install Node.js and make it available on PATH to load Playwright tests."
        : `Playwright could not list the tests (exit ${result.returnCode}). ${diagnostic || "Check the config and spec imports."}`);
    }
    const inventory = await admittedCases(await readPlaywrightReport(report.jsonPath, bounded), target, root, config, configBytes, startedAt, bounded);
    if (!(await readSource(config)).equals(configBytes)) {
      throw new Error("The Playwright config changed. Load Playwright tests again.");
    }
    bounded.throwIfAborted();
    return inventory;
  } finally {
    report.dispose();
  }
}
