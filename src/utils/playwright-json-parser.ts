import * as fs from "fs";
import * as path from "path";
import { createHash } from "node:crypto";
import { Logger } from "./logger";
import { duplicateTitleAdvice } from "../core/generated-test-titles";
import { normalizePathKey, samePath } from "./path-keys";
import { bddOutlineName, parseBddSourceData, type BddSourceData } from "../parsers/bdd-file-data-parser";
import { STEP_KEYWORDS } from "../parsers/gherkin-keywords";
import { resolveTestStatus, scenarioTitleKey } from "../core/test-result-status";
import { runtimeAttemptLimit, runtimeProjectLimit, validRuntimeStatus, validRuntimeText } from "../core/runtime-report-protocol";
import type { ExecutionSourceEvidence } from "../core/execution-source";
import {
  collectPlaywrightAttachmentPaths,
  isPlaywrightReportLimitError,
  parsePlaywrightReportText,
  readPlaywrightReport,
} from "./playwright-report-reader";

export { normalizePathKey } from "./path-keys";

/**
 * Status as exposed to consumers. Unexpected timeouts are failed, interruptions are skipped,
 * and flaky results are passed.
 */
export type ScenarioStatus = "passed" | "failed" | "skipped";

// The run-artifact store keeps timed-out and interrupted outcomes distinct.
export type ScenarioOutcome = ScenarioStatus | "timed-out" | "interrupted";

const ANSI_PATTERN = new RegExp("\\u001b\\[[0-9;]*m", "g");

/** Strip ANSI color/style escape codes so error text is legible in plain-text panels. */
function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** Render a millisecond duration compactly, e.g. 850ms or 2.4s. */
function formatDuration(ms: number): string {
  if (ms < 1000) {return `${Math.round(ms)}ms`;}
  return `${(ms / 1000).toFixed(1)}s`;
}

const STATUS_ICON: Record<ScenarioStatus, string> = {
  passed: "✔",
  failed: "✘",
  skipped: "○",
};

// SGR escape codes; the VS Code "Test Results" panel renders these as colors.
// Written as backslash-u escapes (not raw ESC bytes) so editors/formatters can't destroy them.
const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  gray: "\u001b[90m",
};

function paint(text: string, ...codes: string[]): string {
  return `${codes.join("")}${text}${ANSI.reset}`;
}

// A scenario that failed in any project is failed overall; skipped only counts
// when nothing ran it.
const STATUS_SEVERITY: Record<ScenarioStatus, number> = {
  passed: 0,
  skipped: 1,
  failed: 2,
};

export interface ScenarioResult extends ExecutionSourceEvidence {
  /** Absolute path to the .feature file when resolvable from annotations; otherwise the generated spec path. */
  featurePath: string;
  /** Line number in the .feature file when known. */
  lineNumber?: number | undefined;
  /** Scenario title as it appears in the .feature file. */
  scenarioName: string;
  status: ScenarioStatus;
  durationMs?: number | undefined;
  errorMessage?: string | undefined;
  /** Raw stack trace of the failure (paths intact so the Test Results panel can linkify them). */
  errorStack?: string | undefined;
  /** Enclosing Scenario Outline name, when this result is an outline example ("Example #N"). */
  outlineName?: string | undefined;
  /** Per-step outcomes (Gherkin steps, with outline values already substituted by the title). */
  steps?: StepResult[] | undefined;
  /** Finer-grained outcome, present only when it diverges from `status` (timed-out/interrupted). */
  outcome?: ScenarioOutcome | undefined;
  /** False for a live failure with retries still available. */
  finalAttempt?: boolean | undefined;
  /** The final attempt passed despite Playwright expecting it to fail. */
  unexpectedPass?: true | undefined;
  /** Attempts (retries) for this entry; present only when >1. */
  attempts?: number | undefined;
  /** Passed on retry (a failing attempt preceded a passing final one); present only when true. */
  flaky?: boolean | undefined;
  /** Absolute paths to Playwright evidence attachments; present only when non-empty. */
  attachmentPaths?: string[] | undefined;
  /** Attachments attributable to the final attempt alone. */
  finalAttachmentPaths?: string[] | undefined;
  /** Playwright project that produced this entry, when the reporter identifies it. */
  projectName?: string | undefined;
  /** Optional environment provided by the reporting Playwright project. */
  environment?: string | undefined;
  /** This entry combines outcomes from multiple Playwright projects. */
  multipleProjects?: boolean | undefined;
}

interface ScenarioReportContext {
  readonly configFile: string | undefined;
  readonly projectId: string | undefined;
  readonly generatedFile: string | undefined;
  readonly generatedLine: number | undefined;
  readonly attemptsStarted: number;
  readonly hasResults: boolean;
  readonly durationWithRetriesMs: number | undefined;
  readonly runtimeAttempts?: readonly Pick<RawResult, "retry" | "status" | "startTime" | "workerIndex">[];
  readonly suiteComplete?: boolean;
}

const reportContexts = new WeakMap<ScenarioResult, ScenarioReportContext>();

export function scenarioReportContext(result: ScenarioResult): ScenarioReportContext | undefined {
  return reportContexts.get(result);
}

export function relocateScenarioResult(detail: ScenarioResult, featurePath: string): ScenarioResult {
  if (featurePath === detail.featurePath) {return detail;}
  const relocated = { ...detail, featurePath };
  const context = reportContexts.get(detail);
  if (context) {reportContexts.set(relocated, context);}
  return relocated;
}

/** A single Gherkin step within a scenario run. */
export interface StepResult {
  /** Step text with keyword, e.g. `Given I have a "hello" value`. */
  title: string;
  status: "passed" | "failed";
  durationMs?: number | undefined;
}

interface RawPlaywrightReport {
  config?: {
    rootDir?: string; configFile?: string; projects?: RawProject[]; workers?: number; metadata?: { actualWorkers?: number };
    shard?: { current: number; total: number } | null; grepInvert?: unknown;
  };
  suites?: RawSuite[];
  errors?: RawError[];
}

interface RawError {
  message?: string;
  stack?: string;
}

export interface PlaywrightReportEvidence {
  readonly details: ScenarioResult[];
  readonly complete: boolean;
  readonly failure?: string | undefined;
  readonly failureKind?: "unreadable" | "global-error" | undefined;
  readonly suite?: {
    readonly configuration: string;
    readonly configFile: string;
    readonly workers: number;
    readonly projects: readonly { readonly id: string; readonly repeatEach: number }[];
  };
}

/** Where the generated specs live (`config.rootDir`) and the project root (`configFile` dir). */
interface ReportContext {
  configFile?: string | undefined;
  rootDir?: string | undefined;
  baseDir?: string | undefined;
  environments: ReadonlyMap<string, string>;
  runtime: boolean;
  suite: boolean;
}

interface RawProject {
  id?: string;
  repeatEach?: number;
  metadata?: { environment?: unknown };
}

interface RawSuite {
  title?: string;
  file?: string;
  suites?: RawSuite[];
  specs?: RawSpec[];
}

interface RawSpec {
  title?: string;
  file?: string;
  line?: number;
  tests?: RawTest[];
}

interface RawStep {
  title?: string;
  category?: string;
  duration?: number;
  error?: { message?: string; stack?: string };
  steps?: RawStep[];
}

interface RawResult {
  status?: string | undefined;
  retry?: number | undefined;
  startTime?: string | undefined;
  workerIndex?: number | undefined;
  duration?: number;
  error?: { message?: string; stack?: string };
  steps?: RawStep[];
  attachments?: Array<{ name?: string; path?: string; body?: string }>;
}

interface RawTest {
  projectId?: string;
  projectName?: string;
  annotations?: Array<{ type?: string; description?: string }>;
  expectedStatus?: string;
  results?: RawResult[];
}

/** Matches a Gherkin step title so hook/fixture steps in the report can be filtered out. */
const GHERKIN_STEP = new RegExp(String.raw`^(?:${STEP_KEYWORDS})\s`);

/** Map a raw Playwright last-attempt status onto the finer-grained {@link ScenarioOutcome}. */
function detailedOutcome(rawStatus: string | undefined): ScenarioOutcome {
  const status = (rawStatus ?? "").toLowerCase();
  if (status === "failed") {return "failed";}
  if (status === "timedout") {return "timed-out";}
  if (status === "interrupted") {return "interrupted";}
  if (status === "skipped") {return "skipped";}
  return "passed";
}

/** Classify one Playwright test entry. Separate project and repeat entries are folded by callers. */
export function summarizePlaywrightAttempts<Attempt>(
  attempts: readonly Attempt[],
  expected: string | undefined,
  statusOf: (attempt: Attempt) => string | undefined
): { status: ScenarioStatus; outcome: ScenarioOutcome; flaky: boolean } {
  const last = attempts.at(-1);
  if (!last) {return { status: "skipped", outcome: "skipped", flaky: false };}
  const actual = statusOf(last);
  const status = resolveTestStatus(actual, expected);
  const flaky = status === "passed" && attempts.some((attempt, index) =>
    index < attempts.length - 1 && resolveTestStatus(statusOf(attempt), expected) === "failed"
  );
  return { status, outcome: detailedOutcome(actual), flaky };
}

// path.posix.isAbsolute alone misses normalized win32 drive paths like `C:/repo`.
export function isAbsolutePathKey(p: string): boolean {
  return path.posix.isAbsolute(p) || /^[A-Za-z]:\//.test(p);
}

/**
 * Parses the JSON reporter output that Playwright produces when run with `--reporter=json`.
 *
 * playwright-bdd emits an annotation on each generated test like:
 *   { type: "<feature_path>:<line>", description?: ... }
 * (the exact shape has varied across versions). We probe a few annotation flavors so this
 * stays resilient.
 */
export class PlaywrightJsonParser {
  /**
   * Cache of generated-spec source data, keyed by absolute spec path. `null` = unreadable.
   * Cleared per parse: bddgen rewrites the generated specs between runs, so the
   * pwTestLine→pickleLine maps go stale across reports.
   */
  private readonly specDataCache = new Map<string, BddSourceData | null>();

  constructor(private readonly logger: Logger) {}

  public static create(logger: Logger): PlaywrightJsonParser {
    return new PlaywrightJsonParser(logger);
  }

  public parse(jsonText: string): ScenarioResult[] {
    return this.inspect(jsonText).details;
  }

  public inspect(jsonText: string, runtime = false, suite = false): PlaywrightReportEvidence {
    this.specDataCache.clear();

    let raw: RawPlaywrightReport;
    try {
      raw = parsePlaywrightReportText(jsonText) as RawPlaywrightReport;
    } catch (err) {
      if (isPlaywrightReportLimitError(err)) {throw err;}
      this.logger.warn("Failed to parse Playwright JSON", { error: String(err) });
      return {
        details: [],
        complete: false,
        failure: "The Playwright JSON report could not be parsed.",
        failureKind: "unreadable",
      };
    }

    return this.evidence(raw, runtime, suite);
  }

  private parseReport(raw: RawPlaywrightReport, runtime: boolean, suite: boolean): ScenarioResult[] {
    const environments = new Map<string, string>();
    for (const project of Array.isArray(raw.config?.projects) ? raw.config.projects : []) {
      const value = project?.metadata?.environment;
      if (typeof project?.id === "string" && typeof value === "string" && value.trim()) {
        environments.set(project.id, value.trim().slice(0, 160));
      }
    }
    const ctx: ReportContext = {
      configFile: raw.config?.configFile,
      rootDir: raw.config?.rootDir,
      baseDir: raw.config?.configFile ? path.dirname(raw.config.configFile) : raw.config?.rootDir,
      environments,
      runtime,
      suite,
    };

    const results: ScenarioResult[] = [];
    for (const suite of raw.suites ?? []) {
      this.walkSuite(suite, results, ctx);
    }
    const owners = new Map<string, number>();
    for (const result of results) {
      for (const file of result.attachmentPaths ?? []) {
        const key = normalizePathKey(file);
        owners.set(key, (owners.get(key) ?? 0) + 1);
      }
    }
    for (const result of results) {
      if (result.finalAttachmentPaths) {
        result.finalAttachmentPaths = result.finalAttachmentPaths.filter((file) => owners.get(normalizePathKey(file)) === 1);
      }
    }
    return results;
  }

  /** Read extension-launched reports without blocking the extension host on file I/O. */
  public async parseFromFileAsync(jsonPath: string, signal?: AbortSignal): Promise<ScenarioResult[]> {
    return (await this.inspectFromFileAsync(jsonPath, signal)).details;
  }

  public async inspectFromFileAsync(
    jsonPath: string,
    signal?: AbortSignal,
    runtime = false,
    suite = false
  ): Promise<PlaywrightReportEvidence> {
    try {
      const raw = await readPlaywrightReport(jsonPath, signal) as RawPlaywrightReport;
      this.specDataCache.clear();
      return this.evidence(raw, runtime, suite);
    } catch (err) {
      if (isPlaywrightReportLimitError(err) || signal?.aborted) {throw err;}
      this.logger.warn(`Could not read Playwright JSON report at ${jsonPath}`, {
        error: String(err),
      });
      return {
        details: [],
        complete: false,
        failure: "The Playwright JSON report could not be read.",
        failureKind: "unreadable",
      };
    }
  }

  private evidence(raw: RawPlaywrightReport, runtime: boolean, suite: boolean): PlaywrightReportEvidence {
    const details = this.parseReport(raw, runtime, suite);
    const errors = (raw.errors ?? [])
      .map((error) => {
        const message = error.message?.trim();
        return message === undefined || message === "" ? error.stack?.trim() : message;
      })
      .filter((message): message is string => Boolean(message));
    if (errors.some(message => /^(?:Error: )?duplicate test title /i.test(message))) {
      errors.push(`${duplicateTitleAdvice}.`);
    }
    const configFile = raw.config?.configFile;
    const workers = raw.config?.metadata?.actualWorkers ?? raw.config?.workers;
    const projects = suite && Array.isArray(raw.config?.projects)
      ? raw.config.projects.flatMap(project => {
        const { repeatEach = 1 } = project ?? {};
        return validRuntimeText(project?.id, runtimeProjectLimit) && Number.isSafeInteger(repeatEach) && repeatEach > 0
          ? [{ id: project.id, repeatEach }] : [];
      })
      : [];
    const shard = raw.config?.shard;
    const proof = suite && typeof configFile === "string" && path.isAbsolute(configFile) &&
      workers !== undefined && Number.isSafeInteger(workers) && workers > 0 && projects.length > 0 &&
      projects.length === raw.config?.projects?.length && new Set(projects.map(({ id }) => id)).size === projects.length &&
      (shard === undefined || shard === null || (shard.current === 1 && shard.total === 1)) &&
      (raw.config?.grepInvert === undefined || raw.config.grepInvert === null)
      ? { configuration: createHash("sha256").update(JSON.stringify(raw.config)).digest("hex"), configFile, workers, projects }
      : undefined;
    return errors.length === 0
      ? { details, complete: true, ...(proof && { suite: proof }) }
      : {
          details,
          complete: false,
          failure: `Playwright reported a global error: ${errors.join("\n")}`,
          failureKind: "global-error",
        };
  }

  /**
   * Build a status lookup keyed by `featurePath:lineNumber`, falling back to
   * `featurePath::scenarioName` only without a line. Each shape is emitted
   * with both the absolute path (relative report paths are resolved against `cwd`) and the
   * cwd-relative path. All paths in keys are normalized to forward slashes (see
   * {@link normalizePathKey}); lookups must be normalized the same way. When the same
   * scenario ran more than once (e.g. multi-project chromium+firefox), the worst status
   * wins: failed > skipped > passed. Badge keys retain the title and kind because the
   * session store does not keep the underlying details.
   */
  public toStatusMap(
    results: ScenarioResult[],
    cwd?: string,
    keyBy: "line" | "identity" = "line"
  ): Record<string, ScenarioStatus> {
    const out: Record<string, ScenarioStatus> = {};
    const put = (key: string, status: ScenarioStatus): void => {
      const prev = out[key];
      if (prev === undefined || STATUS_SEVERITY[status] > STATUS_SEVERITY[prev]) {
        out[key] = status;
      }
    };
    const normCwd = cwd === undefined ? undefined : normalizePathKey(cwd);
    for (const r of results) {
      const featurePath = normalizePathKey(r.featurePath);
      const abs =
        !normCwd || isAbsolutePathKey(featurePath)
          ? featurePath
          : path.posix.join(normCwd, featurePath);
      const rel = normCwd ? path.posix.relative(normCwd, abs) : featurePath;
      const identity = keyBy === "identity" ? `\0${scenarioTitleKey(r.scenarioName, r.outlineName)}` : "";
      for (const file of new Set([abs, rel])) {
        const source = r.lineNumber ? `${file}:${r.lineNumber}` : `${file}::${r.scenarioName}`;
        put(source + identity, r.status);
      }
    }
    return out;
  }

  private walkSuite(suite: RawSuite, acc: ScenarioResult[], ctx: ReportContext): void {
    for (const spec of suite.specs ?? []) {
      this.recordSpec(spec, acc, ctx, suite.title);
    }
    for (const child of suite.suites ?? []) {
      this.walkSuite(child, acc, ctx);
    }
  }

  private recordSpec(
    spec: RawSpec,
    acc: ScenarioResult[],
    ctx: ReportContext,
    enclosingSuiteTitle?: string
  ): void {
    const scenarioName = spec.title?.trim() ?? "";
    if (!scenarioName) {return;}

    // playwright-bdd no longer emits a source annotation; instead the generated spec carries a
    // `bddFileData` map from spec line (`spec.line`) back to the .feature line. Resolving through
    // it is what lets outline examples (titled "Example #1" etc., with no annotation) map onto
    // the right .feature line so the Test Explorer status sticks. Annotation probing stays as a
    // fallback for older playwright-bdd versions that still emit it.
    const source = this.resolveSource(ctx, spec.file);
    const lineNumber = spec.line === undefined ? undefined : source?.lineNumbers.get(spec.line);
    const outlineName = bddOutlineName(scenarioName, enclosingSuiteTitle, source, lineNumber);

    for (const test of spec.tests ?? []) {
      const result = this.buildResult(spec, test, scenarioName, source?.featurePath, lineNumber, outlineName);
      const environment = test.projectId === undefined ? undefined : ctx.environments.get(test.projectId);
      if (environment) {result.environment = environment;}
      const attempts = test.results ?? [];
      const started = attempts.filter(({ status }) => status !== "skipped");
      reportContexts.set(result, {
        configFile: ctx.configFile,
        projectId: test.projectId,
        generatedFile: spec.file,
        generatedLine: spec.line,
        attemptsStarted: started.length,
        hasResults: attempts.length > 0,
        durationWithRetriesMs: started.length && started.every(({ duration }) => typeof duration === "number" && duration >= 0)
          ? started.reduce((sum, { duration }) => sum + (duration ?? 0), 0) : undefined,
        ...(ctx.runtime && { runtimeAttempts: attempts.slice(0, runtimeAttemptLimit).map(({ retry, status, startTime, workerIndex }) =>
          ({ retry, status, startTime, workerIndex })) }),
        ...(ctx.suite && { suiteComplete: !!source && lineNumber !== undefined && result.lineNumber === lineNumber &&
          samePath(result.featurePath, source.featurePath) && validRuntimeStatus(test.expectedStatus) && attempts.length > 0 &&
          attempts.every(({ retry, status }, index) => retry === index && validRuntimeStatus(status)) }),
      });
      acc.push(result);
    }
  }

  private buildResult(
    spec: RawSpec,
    test: RawTest,
    scenarioName: string,
    sourcePath: string | undefined,
    sourceLine: number | undefined,
    outlineName: string | undefined
  ): ScenarioResult {
    const annotation = this.extractSourceLocation(test);
    const featurePath = annotation?.featurePath ?? sourcePath ?? spec.file ?? "";
    const lineNumber = annotation?.lineNumber ?? sourceLine;
    const attempts = test.results ?? [];
    const lastResult = attempts.at(-1);
    const steps = this.extractSteps(lastResult);
    const duration = lastResult?.duration;
    const errorMessage = lastResult?.error?.message;
    const stack = lastResult?.error?.stack;
    const { outcome, status, flaky } = summarizePlaywrightAttempts(attempts, test.expectedStatus, (attempt) => attempt.status);
    const unexpectedPass = lastResult?.status?.toLowerCase() === "passed" && test.expectedStatus?.toLowerCase() === "failed";
    const attachmentPaths = collectPlaywrightAttachmentPaths(attempts);
    const previousPaths = new Set(collectPlaywrightAttachmentPaths(attempts.slice(0, -1)).map(normalizePathKey));
    const finalAttachmentPaths = status === "failed" && (outcome === "failed" || outcome === "timed-out" || unexpectedPass) && lastResult
      ? collectPlaywrightAttachmentPaths([lastResult]).filter((file) => !previousPaths.has(normalizePathKey(file)))
      : [];

    return {
      scenarioName,
      status,
      featurePath,
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      ...(outlineName !== undefined ? { outlineName } : {}),
      ...(duration !== undefined ? { durationMs: duration } : {}),
      ...(errorMessage !== undefined ? { errorMessage: stripAnsi(errorMessage) } : {}),
      ...(stack !== undefined ? { errorStack: stripAnsi(stack) } : {}),
      ...(steps.length > 0 ? { steps } : {}),
      ...(outcome === "timed-out" || outcome === "interrupted" ? { outcome } : {}),
      ...(unexpectedPass ? { unexpectedPass: true } : {}),
      ...(attempts.length > 1 ? { attempts: attempts.length } : {}),
      ...(flaky ? { flaky } : {}),
      ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
      ...(finalAttachmentPaths.length > 0 ? { finalAttachmentPaths } : {}),
      ...(test.projectName !== undefined ? { projectName: test.projectName } : {}),
    };
  }

  /** Collect the Gherkin steps (skipping hook/fixture steps) from a test result, in order. */
  private extractSteps(result: RawResult | undefined): StepResult[] {
    const out: StepResult[] = [];
    const walk = (steps: RawStep[] | undefined): void => {
      for (const step of steps ?? []) {
        if (typeof step.title === "string" && GHERKIN_STEP.test(step.title)) {
          out.push({
            title: step.title,
            status: step.error ? "failed" : "passed",
            ...(typeof step.duration === "number" ? { durationMs: step.duration } : {}),
          });
        } else {
          // Hook/fixture/wrapper step; descend to find the BDD steps nested inside.
          walk(step.steps);
        }
      }
    };
    walk(result?.steps);
    return out;
  }

  private resolveSource(ctx: ReportContext, specFileRel: string | undefined): BddSourceData | undefined {
    if (!ctx.rootDir || !specFileRel) {return undefined;}
    const specAbs = path.join(ctx.rootDir, specFileRel);

    let data = this.specDataCache.get(specAbs);
    if (data === undefined) {
      data = this.loadSpecData(specAbs, ctx.baseDir ?? ctx.rootDir);
      this.specDataCache.set(specAbs, data);
    }
    return data ?? undefined;
  }

  private loadSpecData(specAbs: string, baseDir: string): BddSourceData | null {
    let content: string;
    try {
      content = fs.readFileSync(specAbs, "utf8");
    } catch {
      return null;
    }
    return parseBddSourceData(content, baseDir) ?? null;
  }

  /**
   * Render parsed scenario results as a compact, human-readable summary for the Test Explorer's
   * "Test Results" output panel. Far more legible than the raw JSON reporter payload that the
   * `--reporter=json` run would otherwise dump there.
   *
   * `totalDurationMs`, when given, is the run's measured wall-clock time; the footer prefers it
   * over summing per-scenario durations, which double-counts multi-project/retry entries.
   */
  public formatResults(
    results: ScenarioResult[],
    workspaceRoot?: string,
    totalDurationMs?: number
  ): string {
    if (results.length === 0) {
      return "No scenarios were executed.";
    }

    const counts = { passed: 0, failed: 0, skipped: 0, interrupted: 0 };
    let totalMs = 0;
    const lines: string[] = [];
    const showProjects = new Set(results.map((result) => result.projectName).filter(Boolean)).size > 1;

    for (const r of results) {
      counts[r.outcome === "interrupted" ? "interrupted" : r.status] += 1;
      if (typeof r.durationMs === "number") {totalMs += r.durationMs;}
      lines.push(...this.formatScenario(r, workspaceRoot, showProjects));
    }

    const tally = [
      `${counts.passed} passed`,
      ...(counts.failed > 0 ? [`${counts.failed} failed`] : []),
      ...(counts.skipped > 0 ? [`${counts.skipped} skipped`] : []),
      ...(counts.interrupted > 0 ? [`${counts.interrupted} interrupted`] : []),
    ].join(", ");
    const total = formatDuration(totalDurationMs ?? totalMs);
    const scenarioWord = results.length === 1 ? "scenario" : "scenarios";

    const divider = "─".repeat(48);
    return [
      ...lines,
      divider,
      `${results.length} ${scenarioWord} · ${tally} · ${total}`,
    ].join("\n");
  }

  /** Dimmed `  (1.2s)` suffix, or empty string when no duration is known. */
  private dimDuration(ms: number | undefined): string {
    if (typeof ms !== "number") {return "";}
    const label = `(${formatDuration(ms)})`;
    return `  ${paint(label, ANSI.dim)}`;
  }

  private formatScenario(r: ScenarioResult, workspaceRoot?: string, showProject = false): string[] {
    const heading = r.outlineName
      ? `Scenario Outline: ${r.outlineName} (${r.scenarioName})`
      : `Scenario: ${r.scenarioName}`;
    const project = showProject && r.projectName ? ` [${r.projectName}]` : "";
    const retry = r.status === "passed" && r.flaky
      ? r.multipleProjects || !r.attempts || r.attempts <= 1
        ? "Passed after retries"
        : `Passed on attempt ${r.attempts}`
      : "";
    const annotation = r.outcome === "interrupted" ? `  ${paint("Interrupted", ANSI.dim)}`
      : retry ? `  ${paint(retry, ANSI.green)}` : "";
    const out = [`${STATUS_ICON[r.status]} ${paint(heading + project, ANSI.bold)}${this.dimDuration(r.durationMs)}${annotation}`];

    for (const step of r.steps ?? []) {
      out.push(this.formatStep(step));
    }

    if (r.status === "failed") {
      out.push(...this.formatFailureDetail(r, workspaceRoot));
    }
    return out;
  }

  /** A single Gherkin step line: green when passed, red when failed, with its duration. */
  private formatStep(step: StepResult): string {
    const color = step.status === "failed" ? ANSI.red : ANSI.green;
    const icon = step.status === "failed" ? STATUS_ICON.failed : STATUS_ICON.passed;
    const label = `${icon} ${step.title}`;
    return `    ${paint(label, color)}${this.dimDuration(step.durationMs)}`;
  }

  /**
   * Error block under a failed scenario: the .feature location, the (ANSI-stripped) message in
   * red, then the raw stack frames dimmed. Absolute `file:line:col` frames are left intact so the
   * Test Results panel turns them into clickable links to the failing step-definition code.
   */
  private formatFailureDetail(r: ScenarioResult, workspaceRoot?: string): string[] {
    const out: string[] = [];
    const location = this.formatLocation(r, workspaceRoot);
    if (location) {out.push(`      ${paint(location, ANSI.dim)}`);}

    if (r.errorMessage) {
      for (const line of r.errorMessage.trimEnd().split(/\r?\n/)) {
        out.push(`      ${paint(line, ANSI.red)}`);
      }
    }
    if (r.errorStack) {
      const frames = r.errorStack.split(/\r?\n/).filter((l) => /^\s*at\s/.test(l));
      for (const frame of frames) {
        out.push(`      ${paint(frame.trim(), ANSI.gray)}`);
      }
    }
    return out;
  }

  private formatLocation(r: ScenarioResult, workspaceRoot?: string): string {
    if (!r.featurePath) {return "";}
    // Relativize only when we have an absolute path inside the workspace; otherwise show the
    // basename so an unresolved/relative path never renders as a "../../.." chain.
    const featurePath = normalizePathKey(r.featurePath);
    let file = featurePath;
    if (isAbsolutePathKey(featurePath) && workspaceRoot) {
      const rel = path.posix.relative(normalizePathKey(workspaceRoot), featurePath);
      file = rel.startsWith("..") ? path.posix.basename(featurePath) : rel;
    } else if (!isAbsolutePathKey(featurePath)) {
      file = path.posix.basename(featurePath);
    }
    return r.lineNumber ? `${file}:${r.lineNumber}` : file;
  }

  /**
   * Look through annotations for one that encodes the original .feature path + line.
   * playwright-bdd writes annotations whose `type` contains the source location; the exact
   * shape varies, so we probe a few flavors:
   *   - { type: "/abs/feature.feature:12" }
   *   - { type: "feature", description: "/abs/feature.feature:12" }
   *   - { type: "bdd-source", description: "/abs/feature.feature:12" }
   */
  private extractSourceLocation(test: RawTest):
    | { featurePath: string; lineNumber?: number }
    | undefined {
    for (const ann of test.annotations ?? []) {
      const candidates = [ann.type, ann.description].filter(
        (v): v is string => typeof v === "string"
      );
      for (const candidate of candidates) {
        const match = candidate.match(/^(.+\.feature):(\d+)$/);
        if (match) {
          return { featurePath: match[1] ?? "", lineNumber: Number(match[2]) };
        }
        if (candidate.endsWith(".feature")) {
          return { featurePath: candidate };
        }
      }
    }
    return undefined;
  }
}
