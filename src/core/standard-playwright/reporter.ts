import * as fs from "node:fs";
import * as path from "node:path";
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import {
  attemptFrom, caseFrom, caseKey, declaredInventory, inventoryKey, PROOF_DEBUG, PROOF_LIMITS, PROOF_VERSION,
  readOperation, requireProof, verifiedSources, writeDebugEvidence, writeEvidence, type ProofAttempt, type ProofCase, type ProofPermit,
} from "./evidence";

type Preprocess = NonNullable<Reporter["preprocess"]>;

function caseOf(test: TestCase): ProofCase {
  const { file, line, column } = test.location;
  return caseFrom({
    file, line, column,
    id: test.id,
    project: test.parent.project()?.name,
    repeat: test.repeatEachIndex,
    titlePath: test.titlePath().slice(3),
  });
}

export default class ProofReporter implements Reporter {
  private directory: string | undefined;
  private token: string | undefined;
  private cases: readonly ProofCase[] = [];
  private selected: ProofCase | undefined;
  private readonly started = new Map<number, TestResult>();
  private readonly attempts: ProofAttempt[] = [];
  private completeSuite = false;
  private clean = true;
  private debug = false;
  private outputBytes = 0;
  private steps = 0;

  constructor(private readonly options?: { manifestPath?: string; binding?: string }) {}

  public printsToStdio(): boolean {return false;}

  public preprocess({ config, suite, testRun }: Parameters<Preprocess>[0]): Promise<void> {
    const { manifestPath, binding } = this.options ?? {};
    requireProof(typeof manifestPath === "string" && typeof binding === "string", "the mandatory selection reporter has no operation binding.");
    const { manifest, directory } = readOperation(manifestPath, binding);
    verifiedSources(manifest, directory);
    requireProof(config.version === PROOF_VERSION && config.configFile === manifest.mirrorConfig &&
      config.rootDir === manifest.mirrorRoot && config.workers === 1 && !config.shard && !config.globalSetup &&
      !config.globalTeardown && !config.webServer && config.reporter.length === (manifest.selection ? 2 : 1) &&
      config.reporter[0]?.[0] === manifest.reporter && (!manifest.selection || config.reporter[1]?.[0] === "json") &&
      config.projects.length === manifest.projects.length && config.projects.every((project, index) =>
        project.name === manifest.projects[index] && project.testDir === manifest.mirrorRoot &&
        project.repeatEach === manifest.repeats && project.retries === manifest.retries &&
        project.dependencies.length === 0 && !project.teardown),
    "the effective Playwright configuration does not match the admitted configuration.");

    const tests = suite.allTests();
    const cases = declaredInventory(manifest, tests.map((test) => {
      const item = caseOf(test);
      const [root, project, file] = test.titlePath();
      requireProof(root === "" && project === item.project && file === manifest.titleFile,
        "a controller case has an unexpected title path.");
      return item;
    }));

    if (manifest.selection) {
      const { inventory, selected } = manifest.selection;
      requireProof(inventoryKey(cases) === inventoryKey(inventory.cases), "the controller inventory changed.");
      const chosen = caseKey(selected);
      const matches = tests.filter((_, index) => {
        const item = cases[index];
        return item !== undefined && caseKey(item) === chosen;
      });
      const match = matches[0];
      requireProof(matches.length === 1 && match, "the requested selection must match exactly one case.");
      for (const test of tests) {
        if (test !== match) {testRun.exclude(test);}
      }
      const permit: ProofPermit = { token: manifest.token, selected };
      writeEvidence(path.join(directory, "permit.json"), permit);
      this.selected = selected;
    }
    this.directory = directory;
    this.token = manifest.token;
    this.debug = manifest.debug === true;
    this.cases = cases;
    return Promise.resolve();
  }

  public onBegin(_config: FullConfig, suite: Suite): void {
    const actual = suite.allTests().map(caseOf);
    this.completeSuite = this.selected
      ? actual.length === 1 && actual[0] !== undefined && caseKey(actual[0]) === caseKey(this.selected)
      : actual.length > 0 && inventoryKey(actual) === inventoryKey(this.cases);
    if (!this.completeSuite && this.directory) {fs.rmSync(path.join(this.directory, "active"), { force: true });}
  }

  public onTestBegin(test: TestCase, result: TestResult): void {
    if (this.selected && caseKey(caseOf(test)) === caseKey(this.selected) &&
      result.retry === this.started.size && result.retry <= PROOF_LIMITS.retries) {
      this.started.set(result.retry, result);
    } else {this.clean = false;}
  }

  public onTestEnd(test: TestCase, result: TestResult): void {
    if (!this.selected || caseKey(caseOf(test)) !== caseKey(this.selected) || this.started.get(result.retry) !== result ||
      this.attempts.length !== result.retry || test.expectedStatus !== "passed") {
      this.clean = false;
      return;
    }
    for (const attachment of result.attachments) {this.countOutput(attachment.body?.length ?? 0);}
    this.attempts.push(attemptFrom({
      retry: result.retry, worker: result.workerIndex, parallel: result.parallelIndex, status: result.status,
    }));
    if (this.debug && this.completeSuite && this.directory && this.token && result.retry === 0) {
      writeDebugEvidence(path.join(this.directory, PROOF_DEBUG.completed), { token: this.token, selected: this.selected });
    }
  }

  public onStepBegin(): void {
    if (++this.steps > PROOF_LIMITS.steps) {this.stopForBudget();}
  }

  public onStdOut(chunk: string | Buffer): void {this.countOutput(Buffer.byteLength(chunk));}

  public onStdErr(chunk: string | Buffer): void {this.countOutput(Buffer.byteLength(chunk));}

  public onError(): void {this.clean = false;}

  public onEnd(result: FullResult): void {
    if (!this.directory || !this.token || !this.completeSuite || !this.clean || this.started.size !== this.attempts.length) {return;}
    writeEvidence(path.join(this.directory, "reporter.json"), {
      token: this.token, status: result.status, cases: this.cases, attempts: this.attempts,
    });
  }

  private countOutput(bytes: number): void {
    this.outputBytes += bytes;
    if (this.outputBytes > PROOF_LIMITS.outputBytes) {this.stopForBudget();}
  }

  private stopForBudget(): never {
    if (this.directory) {fs.rmSync(path.join(this.directory, "active"), { force: true });}
    // Reporter exceptions after preprocessing are caught by Playwright. End the controller so the
    // bounded launcher can stop its process group before more output reaches the JSON reporter.
    process.stderr.write("Standard Playwright proof exceeded the child output or step limit.\n");
    process.exit(1);
  }
}
