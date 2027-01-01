import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { FullConfig, FullResult, Suite } from "@playwright/test/reporter";
import { relativeChildPath } from "../../utils/working-dir";
import {
  COLLECTION_CONFIG_ENV, COLLECTION_LIMITS, COLLECTION_REPORT_ENV,
  casesByFile, isCollectedCase, playwrightProjectLabel, visibleTitle, type CollectedPlaywrightCase,
} from "./collection-report";
import { bytesFrom, declaredInventory, proofDigest, PROOF_LIMITS, PROOF_VERSION, requireCommonJsTypeScript, supportsProofRuntime } from "./evidence";
import { admitConfig, admitSpec, proofTestDirectory } from "./source-policy";

function runnableSources(configFile: string, cases: readonly CollectedPlaywrightCase[]) {
  if (!configFile.endsWith(".config.ts")) {return undefined;}
  try {
    requireCommonJsTypeScript(configFile);
    const config = bytesFrom(configFile, PROOF_LIMITS.sourceBytes);
    const policy = admitConfig(config, true);
    const testPackage = createRequire(configFile).resolve("@playwright/test");
    const byFile = casesByFile(cases);
    const specs: Array<{ file: string; digest: string }> = [];
    let remaining: number = COLLECTION_LIMITS.totalSourceBytes;
    for (const [specFile, items] of byFile) {
      if (!specFile.endsWith(".spec.ts") || items.length > PROOF_LIMITS.cases || remaining === 0) {continue;}
      try {
        proofTestDirectory(configFile, specFile, policy.testDir);
        if (fs.realpathSync(specFile) !== specFile || createRequire(specFile).resolve("@playwright/test") !== testPackage) {continue;}
        requireCommonJsTypeScript(specFile);
        const spec = bytesFrom(specFile, Math.min(PROOF_LIMITS.sourceBytes, remaining));
        remaining -= spec.length;
        const declarations = admitSpec(spec, true);
        if (declarations.length * policy.projects.length * policy.repeats !== items.length) {continue;}
        declaredInventory({ ...policy, specFile, declarations }, items);
        specs.push({ file: specFile, digest: proofDigest(spec) });
      } catch { /* Unsupported sources stay available for navigation. */ }
    }
    return { configDigest: proofDigest(config), specs };
  } catch {return undefined;}
}

function* casesIn(suite: Suite, depth = 0, parentFile?: string): Iterable<CollectedPlaywrightCase> {
  // The reporter tree has root, project and file suites above the user title path.
  if (depth > COLLECTION_LIMITS.titleDepth + 1) {
    throw new Error("Playwright suites exceed the supported nesting limit.");
  }
  const file = suite.type === "file" ? suite.location?.file : parentFile;
  for (const entry of suite.entries()) {
    if (entry.type !== "test") {
      yield* casesIn(entry, depth + 1, file);
      continue;
    }
    const project = entry.parent.project()?.name;
    const titlePath = entry.titlePath().slice(3);
    const item = { ...entry.location, id: entry.id, project, titlePath, repeat: entry.repeatEachIndex };
    if (!isCollectedCase(item)) {throw new Error("A Playwright test has missing or oversized identity data.");}
    if (!file || path.relative(file, item.file) !== "") {
      throw new Error("Declare each test in its own spec file. Tests registered by helper files cannot be collected.");
    }
    yield item;
  }
}

export default class CollectionReporter {
  private configured = false;
  private cases: CollectedPlaywrightCase[] | undefined;
  private refused: string | undefined;
  private testError: string | undefined;

  public printsToStdio(): boolean {return true;}

  // Playwright 1.64.0 dispatches this reporter's onConfigure before the test loading task.
  public version(): "v2" {return "v2";}

  public onConfigure(config: FullConfig): void {
    try {
      this.checkConfig(config);
      this.configured = true;
    } catch (error) {
      // Playwright catches reporter exceptions and otherwise proceeds to load specs.
      const message = error instanceof Error ? error.message : "Playwright returned an invalid config.";
      try {fs.writeSync(process.stderr.fd, `${message}\n`);}
      finally {process.exit(1);}
    }
  }

  private checkConfig(config: FullConfig): void {
    if (config.version !== PROOF_VERSION) {
      throw new Error(`Install Playwright Test ${PROOF_VERSION} to load tests in Specwright.`);
    }
    const expected = process.env[COLLECTION_CONFIG_ENV];
    if (expected === undefined || config.configFile !== expected) {
      throw new Error("Playwright did not load the selected config.");
    }
    const root = path.dirname(expected);
    const names = new Set(config.projects.map((project) => visibleTitle(playwrightProjectLabel(project.name))));
    if (config.projects.length > COLLECTION_LIMITS.projects || names.has("") || names.size !== config.projects.length) {
      throw new Error("Use at most 32 Playwright projects with distinct visible names. Unnamed projects appear as Default project.");
    }
    for (const { testDir } of config.projects) {
      const resolved = fs.existsSync(testDir) ? fs.realpathSync(testDir) : testDir;
      if (path.relative(root, testDir) !== path.relative(root, resolved) ||
          (path.relative(root, resolved) !== "" && relativeChildPath(root, resolved) === undefined)) {
        throw new Error("Choose a Playwright config with test directories inside the selected workspace folder.");
      }
    }
  }

  public onBegin(suite: Suite): void {
    const cases: CollectedPlaywrightCase[] = [];
    try {
      if (!this.configured) {throw new Error("The collection reporter could not verify the Playwright config.");}
      for (const item of casesIn(suite)) {
        if (cases.length === COLLECTION_LIMITS.cases) {
          throw new Error("Playwright collection exceeds 1,024 cases across projects and repeats. Narrow testMatch in the config.");
        }
        cases.push(item);
      }
      this.cases = cases;
    } catch (error) {
      this.refused = error instanceof Error ? error.message : "Playwright returned an invalid suite.";
    }
  }

  public onError(error: { message?: string }): void {
    this.testError ??= error.message?.slice(0, 1_024) ?? "Playwright reported a collection error.";
  }

  public onTestBegin(): void {
    this.refused = "Playwright attempted to run a test during collection.";
  }

  public onEnd(result: FullResult): Promise<{ status: "failed" }> | void {
    const report = process.env[COLLECTION_REPORT_ENV];
    const problem = this.refused ?? this.testError;
    if (problem !== undefined) {
      process.stderr.write(`${problem}\n`);
      return Promise.resolve({ status: "failed" });
    }
    if (result.status !== "passed" || this.cases === undefined || report === undefined) {return Promise.resolve({ status: "failed" });}
    const supportedRuntime = supportsProofRuntime();
    const config = process.env[COLLECTION_CONFIG_ENV];
    const runnable = supportedRuntime && config ? runnableSources(config, this.cases) : undefined;
    const text = JSON.stringify({ cases: this.cases, supportedRuntime, runnable });
    if (Buffer.byteLength(text) > COLLECTION_LIMITS.reportBytes) {
      process.stderr.write("The Playwright inventory exceeds its byte limit. Narrow testMatch in the config.\n");
      return Promise.resolve({ status: "failed" });
    }
    fs.writeFileSync(report, text, { flag: "wx", mode: 0o600 });
  }
}
