import { createHash } from "node:crypto";
import { resolveTestStatus } from "../core/test-result-status";
import { readPlaywrightReport } from "../utils/playwright-report-reader";
import { isAbsolutePathKey, normalizePathKey } from "../utils/playwright-json-parser";
import { INSIGHTS_RESULT_LIMIT, type InsightReportRun, type InsightResult, type InsightState, type InsightStatus } from "../webview/test-insights-protocol";
import { INSIGHTS_SUMMARY_BYTES_LIMIT } from "./capture";

const MAX_NESTING = 100;
const MAX_TEXT = 1_024;
const MAX_CONTEXT = 512;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
type JsonObject = Record<string, unknown>;
interface SuiteContext {
  readonly identity: string;
  readonly display: string;
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}
function text(value: unknown, limit = MAX_TEXT): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}
function digest(value: string): string {return createHash("sha256").update(value).digest("hex");}
function idFor(fingerprint: string): string {
  return `${fingerprint.slice(0, 8)}-${fingerprint.slice(8, 12)}-${fingerprint.slice(12, 16)}-${fingerprint.slice(16, 20)}-${fingerprint.slice(20, 32)}`;
}
function sourcePath(value: string, root: string | undefined): string {
  const normalized = normalizePathKey(value);
  const normalizedRoot = root && normalizePathKey(root);
  if (normalizedRoot === "/" && normalized.startsWith("/")) {return normalized.slice(1);}
  const trimmedRoot = normalizedRoot?.replace(/\/$/u, "");
  if (trimmedRoot && (normalized === trimmedRoot || normalized.startsWith(`${trimmedRoot}/`))) {
    return normalized.slice(trimmedRoot.length + 1);
  }
  if (isAbsolutePathKey(normalized)) {return normalized.split("/").at(-1) ?? "";}
  return normalized;
}
function finalStatus(results: readonly JsonObject[], expected: string | undefined): InsightStatus {
  if (!results.length) {return "U";}
  for (const result of results) {
    const status = text(result["status"])?.toLowerCase();
    if (!status || !["passed", "failed", "skipped", "timedout", "interrupted"].includes(status)) {
      throw new Error("has an unsupported test result status.");
    }
  }
  const final = text(results.at(-1)?.["status"])?.toLowerCase();
  if (final === "timedout") {return expected?.toLowerCase() === "timedout" ? "P" : "T";}
  if (final === "interrupted") {return "I";}
  if (final === "skipped") {return "S";}
  if (final !== "passed" && final !== "failed") {throw new Error("has an unsupported test result status.");}
  const passed = resolveTestStatus(final, expected) === "passed";
  const retried = passed && results.slice(0, -1).some((result) => {
    const status = text(result["status"])?.toLowerCase();
    return status && status !== "skipped" && resolveTestStatus(status, expected) === "failed";
  });
  return passed ? retried ? "R" : "P" : "F";
}
function projectEnvironments(config: JsonObject | undefined): ReadonlyMap<string, string> {
  const environments = new Map<string, string>();
  for (const project of Array.isArray(config?.["projects"]) ? config["projects"] : []) {
    const entry = object(project);
    const id = text(entry?.["id"], 160);
    const environment = text(object(entry?.["metadata"])?.["environment"], 160);
    if (id && environment) {environments.set(id, environment);}
  }
  return environments;
}
function rowsFromReport(raw: JsonObject): { startedAt: number; elapsedMs: number; results: InsightResult[]; state: InsightState } {
  const stats = object(raw["stats"]);
  const started = text(stats?.["startTime"]);
  const startedAt = started ? Date.parse(started) : NaN;
  const elapsedMs = number(stats?.["duration"]);
  if (!started || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(started) || !Number.isFinite(startedAt)
    || startedAt < 0 || startedAt > 253_402_300_799_999 || new Date(startedAt).toISOString() !== started || elapsedMs === undefined) {
    throw new Error("is missing valid stats.startTime or stats.duration.");
  }
  if (startedAt + elapsedMs > Date.now() + CLOCK_SKEW_MS) {throw new Error("has a start or end time in the future.");}
  const config = object(raw["config"]);
  const suites = raw["suites"];
  if (!config || !Array.isArray(suites)) {throw new Error("is not a Playwright JSON reporter report.");}
  const root = text(config["rootDir"], MAX_TEXT * 4);
  const environments = projectEnvironments(config);
  const outcomes = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  const rows: InsightResult[] = [];
  const repeats = new Map<string, number>();
  let summaryBytes = 0;
  if (!Array.isArray(raw["errors"])) {throw new Error("contains invalid global errors.");}
  let partial = raw["errors"].length > 0;
  const visit = (value: unknown, parent: SuiteContext, depth: number): void => {
    if (depth > MAX_NESTING) {throw new Error("exceeds the supported suite nesting limit.");}
    const suite = object(value);
    if (!suite) {throw new Error("contains an invalid suite.");}
    const suiteTitle = text(suite["title"]);
    const context = suiteTitle
      ? { identity: digest(`${parent.identity}\u0000${suiteTitle}`), display: `${parent.display}${parent.display ? " / " : ""}${suiteTitle}`.slice(0, MAX_CONTEXT) }
      : parent;
    const specs = suite["specs"];
    if (specs !== undefined && !Array.isArray(specs)) {throw new Error("contains invalid suite specs.");}
    for (const value of specs ?? []) {
      const spec = object(value), name = text(spec?.["title"]), file = text(spec?.["file"], MAX_TEXT * 4), tests = spec?.["tests"];
      if (!spec || !name || !file || !Array.isArray(tests) || !tests.length) {throw new Error("contains an invalid test specification.");}
      const line = Number.isSafeInteger(spec["line"]) && (spec["line"] as number) > 0 ? spec["line"] as number : undefined;
      for (const value of tests) {
        const test = object(value);
        const attempts = Array.isArray(test?.["results"]) ? test["results"].map(object) : undefined;
        if (!test || !attempts || attempts.some((attempt) => !attempt)) {throw new Error("contains invalid test results.");}
        if (rows.length >= INSIGHTS_RESULT_LIMIT) {throw new Error(`exceeds the ${INSIGHTS_RESULT_LIMIT.toLocaleString()} result limit.`);}
        const expected = text(test["expectedStatus"], 32)?.toLowerCase() ?? "passed";
        const status = finalStatus(attempts as JsonObject[], expected);
        // Reporter totals classify the whole retry sequence, even when the final attempt skipped.
        const statuses = attempts.map(attempt => text(attempt?.["status"])?.toLowerCase());
        const executed = statuses.filter(value => value !== "skipped" && value !== "interrupted");
        if (!executed.length) {outcomes.skipped++;}
        else if (executed.every(value => value === expected)) {outcomes.expected++;}
        else if (statuses.includes(expected)) {outcomes.flaky++;}
        else {outcomes.unexpected++;}
        partial ||= status === "I" || status === "U";
        const project = text(test["projectName"], 160) ?? "", projectId = text(test["projectId"], 160);
        const environment = projectId ? environments.get(projectId) ?? "" : "";
        const sourceIdentity = sourcePath(file, root);
        const source = `${sourceIdentity.slice(-MAX_TEXT)}${line ? `:${line}` : ""}`;
        const startedAttempts = attempts.filter((attempt) => text(attempt?.["status"])?.toLowerCase() !== "skipped");
        if (startedAttempts.some((attempt) => attempt?.["duration"] !== undefined && number(attempt?.["duration"]) === undefined)) {
          throw new Error("has an unsafe test duration.");
        }
        const durationMs = startedAttempts.length && startedAttempts.every((attempt) => number(attempt?.["duration"]) !== undefined)
          ? startedAttempts.reduce<number>((sum, attempt) => sum + (number(attempt?.["duration"]) ?? 0), 0) : null;
        if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs > Number.MAX_SAFE_INTEGER)) {
          throw new Error("has an unsafe test duration.");
        }
        const semantic = digest(JSON.stringify([sourceIdentity, line ?? "", context.identity, name, projectId ?? "", project, environment]));
        const occurrence = repeats.get(semantic) ?? 0;
        repeats.set(semantic, occurrence + 1);
        const row = { id: digest(`${semantic}\u0000${occurrence}`), name: name.slice(0, MAX_TEXT), source,
          context: context.display, project, environment, status, durationMs, attempts: startedAttempts.length };
        summaryBytes += Buffer.byteLength(JSON.stringify(row));
        if (summaryBytes > INSIGHTS_SUMMARY_BYTES_LIMIT) {throw new Error("exceeds the 32 MiB saved summary limit.");}
        rows.push(row);
      }
    }
    const children = suite["suites"];
    if (children !== undefined && !Array.isArray(children)) {throw new Error("contains invalid child suites.");}
    for (const child of children ?? []) {visit(child, context, depth + 1);}
  };
  const rootContext = { identity: "", display: "" };
  for (const suite of suites) {visit(suite, rootContext, 1);}
  if (!rows.length) {throw new Error("does not contain any test results.");}
  const counts = ["expected", "unexpected", "flaky", "skipped"].map((key) => stats?.[key]);
  if (counts.some((value) => !Number.isSafeInteger(value) || (value as number) < 0)
    || counts.reduce<number>((sum, value) => sum + (value as number), 0) !== rows.length) {
    throw new Error("has contradictory test counts.");
  }
  if (!partial) {
    if (!Object.entries(outcomes).every(([key, value]) => stats?.[key] === value)) {
      throw new Error("has contradictory outcome counts.");
    }
  }
  return { startedAt, elapsedMs, results: rows, state: partial ? "partial" : "complete" };
}
export function parseImportedPlaywrightReport(value: unknown): InsightReportRun {
  const raw = object(value);
  if (!raw) {throw new Error("is not a JSON object.");}
  const parsed = rowsFromReport(raw);
  const importFingerprint = digest(JSON.stringify({ startedAt: parsed.startedAt, elapsedMs: parsed.elapsedMs,
    state: parsed.state, results: parsed.results }));
  const run: InsightReportRun = { id: idFor(importFingerprint), title: "Playwright JSON report", origin: "imported", importFingerprint,
    count: parsed.results.length, ...parsed };
  return run;
}
export async function readImportedPlaywrightReport(file: string): Promise<InsightReportRun> {
  return parseImportedPlaywrightReport(await readPlaywrightReport(file));
}
