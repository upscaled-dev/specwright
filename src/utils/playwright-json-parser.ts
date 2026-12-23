import * as fs from "fs";
import * as path from "path";
import { Logger } from "./logger";
import { bddOutlineName, parseBddSourceData } from "../parsers/bdd-file-data-parser";
import { resolveTestStatus } from "../core/test-result-status";
import {
  collectPlaywrightAttachmentPaths,
  isPlaywrightReportLimitError,
  parsePlaywrightReportText,
  readPlaywrightReport,
} from "./playwright-report-reader";

/**
 * Status as exposed to consumers. Playwright also reports `timedOut` and `interrupted`,
 * which we collapse into `failed`. `flaky` is collapsed into `passed`.
 */
export type ScenarioStatus = "passed" | "failed" | "skipped";

// Finer-grained than {@link ScenarioStatus} (which collapses timed-out/interrupted into failed):
// the run-artifact store keeps these distinct. Structurally identical to `RunArtifactOutcome`.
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

export interface ScenarioResult {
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
  config?: { rootDir?: string; configFile?: string; projects?: RawProject[] };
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
}

/** Where the generated specs live (`config.rootDir`) and the project root (`configFile` dir). */
interface ReportContext {
  configFile?: string | undefined;
  rootDir?: string | undefined;
  baseDir?: string | undefined;
  environments: ReadonlyMap<string, string>;
}

interface RawProject {
  id?: string;
  metadata?: { environment?: unknown };
}

/** Parsed once per generated spec: the source .feature it came from and pwTestLine→featureLine. */
interface SpecSourceData {
  featurePath: string;
  lineMap: Map<number, number>;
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
  status?: string;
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
const GHERKIN_STEP = /^(Given|When|Then|And|But|\*)\s/;

/** Map a raw Playwright last-attempt status onto the finer-grained {@link ScenarioOutcome}. */
function detailedOutcome(rawStatus: string | undefined): ScenarioOutcome {
  const status = (rawStatus ?? "").toLowerCase();
  if (status === "failed") {return "failed";}
  if (status === "timedout") {return "timed-out";}
  if (status === "interrupted") {return "interrupted";}
  if (status === "skipped") {return "skipped";}
  return "passed";
}

/**
 * Canonical form for status-map keys: forward slashes on every platform, so keys built from
 * Windows fsPaths (backslashes) and the Playwright JSON report (forward slashes) always agree.
 * Consumers must normalize their lookups the same way.
 */
export function normalizePathKey(p: string): string {
  const slashed = p.replaceAll("\\", "/");
  // VS Code's uri.fsPath lowercases the Windows drive letter (`c:/repo`) while Playwright's
  // JSON report keeps it uppercase (`C:/repo`). Canonicalize the drive so keys/comparisons
  // built from either source agree; otherwise every Windows lookup misses and scenarios
  // show as skipped (and the "outside features scope" warning fires falsely).
  return /^[a-z]:\//.test(slashed)
    ? slashed.charAt(0).toUpperCase() + slashed.slice(1)
    : slashed;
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
  private readonly specDataCache = new Map<string, SpecSourceData | null>();

  constructor(private readonly logger: Logger) {}

  public static create(logger: Logger): PlaywrightJsonParser {
    return new PlaywrightJsonParser(logger);
  }

  public parse(jsonText: string): ScenarioResult[] {
    return this.inspect(jsonText).details;
  }

  public inspect(jsonText: string): PlaywrightReportEvidence {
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

    return this.evidence(raw);
  }

  private parseReport(raw: RawPlaywrightReport): ScenarioResult[] {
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
    signal?: AbortSignal
  ): Promise<PlaywrightReportEvidence> {
    try {
      const raw = await readPlaywrightReport(jsonPath, signal) as RawPlaywrightReport;
      this.specDataCache.clear();
      return this.evidence(raw);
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

  private evidence(raw: RawPlaywrightReport): PlaywrightReportEvidence {
    const details = this.parseReport(raw);
    const errors = (raw.errors ?? [])
      .map((error) => {
        const message = error.message?.trim();
        return message === undefined || message === "" ? error.stack?.trim() : message;
      })
      .filter((message): message is string => Boolean(message));
    return errors.length === 0
      ? { details, complete: true }
      : {
          details,
          complete: false,
          failure: `Playwright reported a global error: ${errors.join("\n")}`,
          failureKind: "global-error",
        };
  }

  /**
   * Convenience: build a status lookup keyed by `featurePath:lineNumber` AND
   * `featurePath::scenarioName`, so callers can resolve either way. Each shape is emitted
   * with both the absolute path (relative report paths are resolved against `cwd`) and the
   * cwd-relative path. All paths in keys are normalized to forward slashes (see
   * {@link normalizePathKey}); lookups must be normalized the same way. When the same
   * scenario ran more than once (e.g. multi-project chromium+firefox), the worst status
   * wins: failed > skipped > passed.
   */
  public toStatusMap(
    results: ScenarioResult[],
    cwd?: string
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
      for (const file of new Set([abs, rel])) {
        if (r.lineNumber) {
          put(`${file}:${r.lineNumber}`, r.status);
        }
        put(`${file}::${r.scenarioName}`, r.status);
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
    const resolved = this.resolveSourceLocation(ctx, spec.file, spec.line);
    // Outline examples are titled "Example #N" and nested under a describe named after the
    // outline; capture that so the summary can show "Scenario Outline: <name> (Example #N)".
    // When the outline TITLE itself carries `<placeholders>`, playwright-bdd substitutes the row
    // values into each test title instead; the raw placeholders then only survive on the
    // enclosing describe, so recognize that shape too (feature titles virtually never have `<...>`).
    const outlineName = bddOutlineName(scenarioName, enclosingSuiteTitle);

    for (const test of spec.tests ?? []) {
      const result = this.buildResult(spec, test, scenarioName, resolved, outlineName);
      const environment = test.projectId ? ctx.environments.get(test.projectId) : undefined;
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
      });
      acc.push(result);
    }
  }

  private buildResult(
    spec: RawSpec,
    test: RawTest,
    scenarioName: string,
    resolved: { featurePath: string; lineNumber?: number } | undefined,
    outlineName: string | undefined
  ): ScenarioResult {
    const annotation = this.extractSourceLocation(test);
    const featurePath = annotation?.featurePath ?? resolved?.featurePath ?? spec.file ?? "";
    const lineNumber = annotation?.lineNumber ?? resolved?.lineNumber;
    const attempts = test.results ?? [];
    const lastResult = attempts.at(-1);
    const steps = this.extractSteps(lastResult);
    const duration = lastResult?.duration;
    const errorMessage = lastResult?.error?.message;
    const stack = lastResult?.error?.stack;
    const outcome = lastResult ? detailedOutcome(lastResult.status) : "skipped";
    const status = this.aggregateStatus(test);
    const unexpectedPass = lastResult?.status?.toLowerCase() === "passed" && test.expectedStatus?.toLowerCase() === "failed";
    const flaky =
      status === "passed" &&
      attempts.length > 1 &&
      attempts.slice(0, -1).some((attempt) =>
        resolveTestStatus(attempt.status, test.expectedStatus) === "failed"
      );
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

  /**
   * Map a generated-spec line (`spec.line`, i.e. playwright-bdd's `pwTestLine`) back to the
   * source .feature path + line using the `bddFileData` block embedded in the generated spec.
   * Returns undefined when the report lacks `config.rootDir`, the spec can't be read, or the
   * line isn't in the map; callers then fall back to the spec path / annotation.
   */
  private resolveSourceLocation(
    ctx: ReportContext,
    specFileRel: string | undefined,
    pwTestLine: number | undefined
  ): { featurePath: string; lineNumber?: number } | undefined {
    if (!ctx.rootDir || !specFileRel) {return undefined;}
    const specAbs = path.join(ctx.rootDir, specFileRel);

    let data = this.specDataCache.get(specAbs);
    if (data === undefined) {
      data = this.loadSpecData(specAbs, ctx.baseDir ?? ctx.rootDir);
      this.specDataCache.set(specAbs, data);
    }
    if (!data) {return undefined;}

    const lineNumber = pwTestLine === undefined ? undefined : data.lineMap.get(pwTestLine);
    return { featurePath: data.featurePath, ...(lineNumber === undefined ? {} : { lineNumber }) };
  }

  private loadSpecData(specAbs: string, baseDir: string): SpecSourceData | null {
    let content: string;
    try {
      content = fs.readFileSync(specAbs, "utf8");
    } catch {
      return null;
    }
    const source = parseBddSourceData(content, baseDir);
    return source ? { featurePath: source.featurePath, lineMap: source.lineNumbers } : null;
  }

  /**
   * Status of one test entry, decided from its LAST attempt only. Entries in `results[]` are
   * retries of the same test, so a [failed, passed] sequence is Playwright's "flaky" case: the
   * final attempt passed and the run exits 0, so we collapse it to passed (not failed). Empty
   * results means nothing ran → skipped. Expected failures count as passed, while an expected
   * failure that unexpectedly passes counts as failed. Cross-entry worst-wins (multi-project /
   * repeat-each emit separate entries) is applied later in toStatusMap.
   */
  private aggregateStatus(test: RawTest): ScenarioStatus {
    const last = (test.results ?? []).at(-1);
    if (!last) {return "skipped";}
    return resolveTestStatus(last.status, test.expectedStatus);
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

    const counts: Record<ScenarioStatus, number> = { passed: 0, failed: 0, skipped: 0 };
    let totalMs = 0;
    const lines: string[] = [];
    const showProjects = new Set(results.map((result) => result.projectName).filter(Boolean)).size > 1;

    for (const r of results) {
      counts[r.status] += 1;
      if (typeof r.durationMs === "number") {totalMs += r.durationMs;}
      lines.push(...this.formatScenario(r, workspaceRoot, showProjects));
    }

    const tally = [
      `${counts.passed} passed`,
      ...(counts.failed > 0 ? [`${counts.failed} failed`] : []),
      ...(counts.skipped > 0 ? [`${counts.skipped} skipped`] : []),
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
    const annotation = retry ? `  ${paint(retry, ANSI.green)}` : "";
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
