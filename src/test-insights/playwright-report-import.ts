import { createHash } from "node:crypto";
import { readPlaywrightReport } from "../utils/playwright-report-reader";
import { isAbsolutePathKey, normalizePathKey, summarizePlaywrightAttempts } from "../utils/playwright-json-parser";
import { INSIGHTS_RESULT_LIMIT, type ImportHistoryLimit, type InsightReportRun, type InsightResult, type InsightStatus } from "../webview/test-insights-protocol";
import { INSIGHTS_SUMMARY_BYTES_LIMIT } from "./capture";
import { digest, label, object, portableReportPaths, reportProjects, shorten, type JsonObject } from "./playwright-report-provenance";

const MAX_NESTING = 100;
const MAX_TEXT = 1_024;
const MAX_CONTEXT = 512;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
interface SuiteContext {
  readonly identity: string;
  readonly display: string;
}

function text(value: unknown, limit = MAX_TEXT): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}
function idFor(fingerprint: string): string {
  return `${fingerprint.slice(0, 8)}-${fingerprint.slice(8, 12)}-${fingerprint.slice(12, 16)}-${fingerprint.slice(16, 20)}-${fingerprint.slice(20, 32)}`;
}
function legacySourcePaths(root: string | undefined) {
  const normalizedRoot = root && normalizePathKey(root);
  const trimmedRoot = normalizedRoot?.replace(/\/$/u, "");
  const prefix = normalizedRoot ? `${trimmedRoot}/` : undefined;
  return (value: string): string => {
    const normalized = normalizePathKey(value);
    if (prefix && normalized.startsWith(prefix)) {return normalized.slice(prefix.length);}
    if (normalized === trimmedRoot) {return "";}
    if (isAbsolutePathKey(normalized)) {return normalized.split("/").at(-1) ?? "";}
    return normalized;
  };
}
function attemptStatus(result: JsonObject | undefined): string {
  const status = text(result?.["status"])?.toLowerCase();
  if (!status || !["passed", "failed", "skipped", "timedout", "interrupted"].includes(status)) {
    throw new Error("has an unsupported test result status.");
  }
  return status;
}
function finalStatus(attempts: readonly string[], expected: string): InsightStatus {
  if (!attempts.length) {return "U";}
  const { status, outcome, flaky } = summarizePlaywrightAttempts(attempts, expected, (actual) => actual);
  if (outcome === "timed-out") {return status === "passed" ? "P" : "T";}
  if (outcome === "interrupted") {return "I";}
  if (status === "skipped") {return "S";}
  return status === "passed" ? flaky ? "R" : "P" : "F";
}
function legacyEnvironments(config: JsonObject): ReadonlyMap<string, string> {
  const environments = new Map<string, string>();
  for (const project of Array.isArray(config?.["projects"]) ? config["projects"] : []) {
    const entry = object(project);
    const id = text(entry?.["id"], 160);
    const environment = text(object(entry?.["metadata"])?.["environment"], 160);
    if (id && environment) {environments.set(id, environment);}
  }
  return environments;
}
type ParsedRun = Pick<InsightReportRun, "startedAt" | "elapsedMs" | "results" | "state">;

// Old summaries contain this lossy projection. It can signal a possible match but cannot prove one.
export function legacyReportFingerprint(value: unknown, run: InsightReportRun): string | undefined {
  // The report has already passed parseImportedPlaywrightReport.
  const raw = object(value), config = object(raw?.["config"]);
  if (!raw || !config) {return undefined;}
  const legacySourcePath = legacySourcePaths(text(config["rootDir"], MAX_TEXT * 4));
  const environments = legacyEnvironments(config);
  const hash = createHash("sha256");
  const repeats = new Map<string, number>();
  let index = 0, size = 0;
  hash.update(`${JSON.stringify({startedAt: run.startedAt, elapsedMs: run.elapsedMs, state: run.state}).slice(0, -1)},"results":[`);
  const visit = (entry: unknown, parent: SuiteContext): boolean => {
    const suite = object(entry);
    if (!suite) {return false;}
    const title = text(suite["title"]);
    const context = title ? {identity: digest(`${parent.identity}\u0000${title}`),
      display: `${parent.display}${parent.display ? " / " : ""}${title}`.slice(0, MAX_CONTEXT)} : parent;
    for (const item of (suite["specs"] ?? []) as JsonObject[]) {
      const name = text(item["title"]), file = text(item["file"], MAX_TEXT * 4);
      if (!name || !file) {return false;}
      const line = positiveInteger(item["line"]);
      const sourceIdentity = legacySourcePath(file);
      const source = `${sourceIdentity.slice(-MAX_TEXT)}${line ? `:${line}` : ""}`;
      const semantics = new Map<string, string>();
      for (const test of item["tests"] as JsonObject[]) {
        const project = text(test["projectName"], 160) ?? "", projectId = text(test["projectId"], 160);
        const environment = projectId ? environments.get(projectId) ?? "" : "";
        const projectKey = JSON.stringify([projectId ?? "", project]);
        let semantic = semantics.get(projectKey);
        if (!semantic) {
          semantic = digest(JSON.stringify([sourceIdentity, line ?? "", context.identity, name, projectId ?? "", project, environment]));
          semantics.set(projectKey, semantic);
        }
        const occurrence = repeats.get(semantic) ?? 0;
        repeats.set(semantic, occurrence + 1);
        const row = run.results[index];
        if (!row) {return false;}
        const { status, durationMs, attempts } = row;
        const serialized = JSON.stringify({ id: digest(`${semantic}\u0000${occurrence}`), name, source,
          context: context.display, project, environment, status, durationMs, attempts });
        size += Buffer.byteLength(serialized);
        if (size > INSIGHTS_SUMMARY_BYTES_LIMIT) {return false;}
        hash.update(index++ ? "," : "").update(serialized);
      }
    }
    return ((suite["suites"] ?? []) as unknown[]).every((child) => visit(child, context));
  };
  return (raw["suites"] as unknown[]).every((suite) => visit(suite, {identity: "", display: ""}))
    ? hash.update("]}").digest("hex") : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : undefined;
}

function suiteDisplay(parts: readonly string[]): string {
  const separator = " / ";
  const budget = MAX_CONTEXT - (parts.length - 1) * separator.length;
  if (parts.reduce((length, part) => length + part.length, 0) <= budget) {return parts.join(separator);}
  const share = Math.floor(budget / parts.length);
  const longer = parts.filter(part => part.length > share);
  const spare = budget - parts.reduce((length, part) => length + Math.min(part.length, share), 0);
  return parts.map(part => shorten(part, share + Math.floor(spare / longer.length))).join(separator);
}

function rowsFromReport(raw: JsonObject): ParsedRun {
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
  const paths = portableReportPaths(config);
  const configKey = paths.config && digest(JSON.stringify(paths.config));
  const configuration = paths.config && label([paths.config.path, paths.config.testRoot].filter(Boolean).join(" · "), 160);
  const projectFor = reportProjects(config);
  const outcomes = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  const rows: InsightResult[] = [];
  const seen = new Set<string>();
  const repeated = new Set<string>();
  let summaryBytes = 0;
  if (!Array.isArray(raw["errors"])) {throw new Error("contains invalid global errors.");}
  let partial = raw["errors"].length > 0;
  const visit = (value: unknown, parent: { identity: string; labels: readonly string[] }, depth: number): void => {
    if (depth > MAX_NESTING) {throw new Error("exceeds the supported suite nesting limit.");}
    const suite = object(value);
    if (!suite) {throw new Error("contains an invalid suite.");}
    const suiteTitle = depth === 1 ? paths.fileSuiteTitle(suite) : suite["title"];
    const titleLabel = typeof suiteTitle === "string" ? label(suiteTitle, MAX_CONTEXT) : "";
    const context = { identity: digest(JSON.stringify([parent.identity, typeof suiteTitle === "string" ? suiteTitle : null])),
      labels: titleLabel ? [...parent.labels, titleLabel] : parent.labels };
    const contextDisplay = suiteDisplay(context.labels);
    const specs = suite["specs"];
    if (specs !== undefined && !Array.isArray(specs)) {throw new Error("contains invalid suite specs.");}
    for (const value of specs ?? []) {
      const spec = object(value), title = spec?.["title"], tests = spec?.["tests"];
      if (!spec || typeof title !== "string" || !Array.isArray(tests) || !tests.length) {throw new Error("contains an invalid test specification.");}
      const file = spec["file"], line = positiveInteger(spec["line"]), column = positiveInteger(spec["column"]);
      const sourcePath = paths.source(file);
      const fallback = typeof file === "string" ? normalizePathKey(file).split("/").at(-1) ?? "" : "";
      const source = `${label(sourcePath ?? fallback, MAX_TEXT)}${line ? `:${line}` : ""}`;
      const name = label(title, MAX_TEXT);
      const sourceLimit: ImportHistoryLimit | undefined = !configKey ? "config" : !sourcePath || !line ? "source" : undefined;
      const specKey = digest(JSON.stringify([configKey, sourcePath ?? null, line, column, context.identity, title]));
      for (const value of tests) {
        const test = object(value);
        const attempts = Array.isArray(test?.["results"]) ? test["results"].map(object) : undefined;
        if (!test || !attempts || attempts.some((attempt) => !attempt)) {throw new Error("contains invalid test results.");}
        if (rows.length >= INSIGHTS_RESULT_LIMIT) {throw new Error(`exceeds the ${INSIGHTS_RESULT_LIMIT.toLocaleString()} result limit.`);}
        const expected = text(test["expectedStatus"], 32)?.toLowerCase() ?? "passed";
        const statuses = attempts.map(attemptStatus);
        const status = finalStatus(statuses, expected);
        // Reporter totals classify the whole retry sequence, even when the final attempt skipped.
        const executed = statuses.filter(value => value !== "skipped" && value !== "interrupted");
        if (!executed.length) {outcomes.skipped++;}
        else if (executed.every(value => value === expected)) {outcomes.expected++;}
        else if (statuses.includes(expected)) {outcomes.flaky++;}
        else {outcomes.unexpected++;}
        partial ||= status === "I" || status === "U";
        const { project, environment, key, historyLimit: projectLimit } = projectFor(test);
        const startedAttempts = attempts.filter((_attempt, index) => statuses[index] !== "skipped");
        if (startedAttempts.some((attempt) => attempt?.["duration"] !== undefined && number(attempt?.["duration"]) === undefined)) {
          throw new Error("has an unsafe test duration.");
        }
        const durationMs = startedAttempts.length && startedAttempts.every((attempt) => number(attempt?.["duration"]) !== undefined)
          ? startedAttempts.reduce<number>((sum, attempt) => sum + (number(attempt?.["duration"]) ?? 0), 0) : null;
        if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs > Number.MAX_SAFE_INTEGER)) {
          throw new Error("has an unsafe test duration.");
        }
        const historyLimit = sourceLimit ?? projectLimit;
        const id = digest(JSON.stringify([specKey, key ?? null]));
        if (!historyLimit) {
          if (seen.has(id)) {repeated.add(id);}
          seen.add(id);
        }
        const row = { id, name, source, context: contextDisplay, project, environment, status, durationMs, attempts: startedAttempts.length,
          ...(configuration && { configuration }), ...(historyLimit && { historyLimit }) };
        summaryBytes += Buffer.byteLength(JSON.stringify(row));
        if (summaryBytes > INSIGHTS_SUMMARY_BYTES_LIMIT) {throw new Error("exceeds the 32 MiB saved summary limit.");}
        rows.push(row);
      }
    }
    const children = suite["suites"];
    if (children !== undefined && !Array.isArray(children)) {throw new Error("contains invalid child suites.");}
    for (const child of children ?? []) {visit(child, context, depth + 1);}
  };
  const rootContext = { identity: "", labels: [] };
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
  const results = rows.map((row) => {
    if (!repeated.has(row.id)) {return row;}
    summaryBytes += Buffer.byteLength(',"historyLimit":"repeats"');
    if (summaryBytes > INSIGHTS_SUMMARY_BYTES_LIMIT) {throw new Error("exceeds the 32 MiB saved summary limit.");}
    return { ...row, historyLimit: "repeats" as const };
  });
  return { startedAt, elapsedMs, results, state: partial ? "partial" : "complete" };
}
export function parseImportedPlaywrightReport(value: unknown): InsightReportRun {
  const raw = object(value);
  if (!raw) {throw new Error("is not a JSON object.");}
  const parsed = rowsFromReport(raw);
  const importFingerprint = digest(JSON.stringify(raw, (_key, value) => {
    const fields = object(value);
    return fields ? Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]])) : value;
  }));
  return {
    id: idFor(importFingerprint), title: "Playwright JSON report", origin: "imported", importFingerprint, importIdentityVersion: 2,
    count: parsed.results.length, ...parsed,
  };
}
export async function readImportedPlaywrightReport(file: string): Promise<InsightReportRun> {
  return parseImportedPlaywrightReport(await readPlaywrightReport(file));
}
