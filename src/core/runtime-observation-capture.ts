import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { portablePath } from "../framework-map/storage";
import { normalizePathKey } from "../utils/path-keys";
import { scenarioReportContext, type PlaywrightReportEvidence } from "../utils/playwright-json-parser";
import type { RuntimeAttempt, RuntimeObservations } from "../webview/impact-protocol";
import {
  runtimeAttemptLimit, runtimeProjectLimit, runtimeReportBytes, runtimeReportFooter, runtimeReportKey,
  validRuntimeReportAttempt, validRuntimeStatus, validRuntimeText, whole, type RuntimeReportAttempt,
} from "./runtime-report-protocol";

type SourceLine = { readonly file: string; readonly line: number };
const locationKey = ({ file, line }: SourceLine) => `${file}:${line}`;

export type RuntimeObservationRequest = {
  readonly environment: string;
  readonly hasLine: (file: string, line: number) => boolean;
};

export function runtimeObservationRequest(environment: string, sources: ReadonlyMap<string, { text: string }>): RuntimeObservationRequest {
  const lineCounts = new Map<string, number>();
  return { environment, hasLine(file, line) {
    const source = sources.get(file);
    if (!source) {return false;}
    const count = lineCounts.get(file) ?? source.text.split("\n").length;
    lineCounts.set(file, count);
    return line <= count;
  } };
}

function workspaceFile(root: string, filename: string): string | undefined {
  if (!path.isAbsolute(filename)) {return undefined;}
  const file = path.relative(root, filename).split(path.sep).join("/");
  return portablePath(file) ? file : undefined;
}

function readReport(file: string): { attempts: RuntimeReportAttempt[]; complete: boolean } {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > runtimeReportBytes) {return { attempts: [], complete: false };}
    const contents = Buffer.alloc(stat.size + 1);
    const bytes = fs.readSync(fd, contents);
    if (bytes !== stat.size) {return { attempts: [], complete: false };}
    const lines = contents.toString("utf8", 0, bytes).split("\n");
    const terminated = lines.pop() === "";
    const end = lines.pop();
    if (!terminated || !end || lines.length > runtimeAttemptLimit) {return { attempts: [], complete: false };}
    const complete = end.startsWith("complete:");
    const hash = createHash("sha256");
    for (const line of lines) {hash.update(line).update("\n");}
    if (runtimeReportFooter(hash, lines.length, complete) !== end) {return { attempts: [], complete: false };}
    const attempts: RuntimeReportAttempt[] = [];
    for (const line of lines) {
      const entry: unknown = JSON.parse(line);
      if (!validRuntimeReportAttempt(entry)) {return { attempts: [], complete: false };}
      attempts.push(entry);
    }
    return { attempts, complete };
  } finally {
    fs.closeSync(fd);
  }
}

function reportMatches(root: string, selected: ReadonlySet<string>, report: PlaywrightReportEvidence, wanted: ReadonlyMap<string, unknown>) {
  const matches = new Map<string, (SourceLine & Pick<RuntimeAttempt, "projectId" | "status" | "environment">) | undefined>();
  let missing = false;
  for (const detail of report.details) {
    const { featurePath, lineNumber: line, environment } = detail;
    const project = detail.projectName ?? "";
    const file = workspaceFile(root, featurePath);
    if (!file || line === undefined || !selected.has(locationKey({ file, line }))) {continue;}
    const context = scenarioReportContext(detail);
    if (!context?.generatedFile || !context.generatedLine || context.projectId === undefined || !context.runtimeAttempts?.length ||
        !validRuntimeText(context.projectId, runtimeProjectLimit) || !validRuntimeText(project, runtimeProjectLimit)) {
      missing = true;
      continue;
    }
    const label = environment && validRuntimeText(environment, runtimeProjectLimit) ? environment : undefined;
    for (const { retry, status, startTime, workerIndex } of context.runtimeAttempts) {
      const startedAt = typeof startTime === "string" && startTime.length <= 50 ? Date.parse(startTime) : NaN;
      if (!validRuntimeStatus(status) || !whole(retry, 0) || !whole(workerIndex, -1) || !whole(startedAt, 1)) {missing = true; continue;}
      const key = runtimeReportKey(normalizePathKey(context.generatedFile), context.generatedLine, project, retry + 1, startedAt, workerIndex);
      if (!wanted.has(key)) {missing = true; continue;}
      matches.set(key, matches.has(key) ? undefined : { file, line, projectId: context.projectId, status, ...(label && { environment: label }) });
    }
  }
  return { matches, missing };
}

/** Joins a private reporter file to the independently parsed Playwright report for one invocation. */
export class RuntimeObservationCapture {
  private readonly selected: ReadonlySet<string>;
  private readonly attempts: RuntimeAttempt[] = [];
  private readonly observed = new Set<string>();
  private remaining = runtimeReportBytes - 1024;
  private incomplete = false;
  private invocation = 0;

  public constructor(private readonly request: RuntimeObservationRequest, private readonly root: string, rows: readonly SourceLine[]) {
    this.selected = new Set(rows.map(locationKey));
  }

  public get accepting(): boolean {return this.remaining > 0 && this.attempts.length < runtimeAttemptLimit;}

  public collect(file: string | undefined, report: PlaywrightReportEvidence): void {
    this.invocation++;
    if (file === undefined || !this.accepting) {this.incomplete = true; return;}
    try {this.retain(readReport(file), report);}
    catch {this.incomplete = true;}
  }

  public snapshot(runComplete: boolean): RuntimeObservations {
    return { environment: this.request.environment, attempts: this.attempts,
      incomplete: this.incomplete || !runComplete || this.observed.size !== this.selected.size };
  }

  private retain(runtime: ReturnType<typeof readReport>, report: PlaywrightReportEvidence): void {
    const seen = new Map<string, RuntimeReportAttempt | undefined>();
    for (const attempt of runtime.attempts) {
      const key = runtimeReportKey(attempt.specFile, attempt.specLine, attempt.project, attempt.attempt, attempt.startedAt, attempt.worker);
      seen.set(key, seen.has(key) ? undefined : attempt);
    }
    const { matches, missing } = reportMatches(this.root, this.selected, report, seen);
    this.incomplete ||= !runtime.complete || !report.complete || missing || seen.size !== matches.size;
    for (const [key, attempt] of seen) {
      const match = matches.get(key);
      if (!attempt || !match || workspaceFile(this.root, attempt.file) !== match.file ||
          attempt.line !== match.line || attempt.status !== match.status) {
        this.incomplete = true;
        continue;
      }
      const locations = attempt.locations.flatMap(location => {
        const file = workspaceFile(this.root, location.file);
        return file && this.request.hasLine(file, location.line) ? [{ ...location, file }] : [];
      });
      const retained: RuntimeAttempt = { ...match, locations, project: attempt.project, repetition: attempt.repetition,
        invocation: this.invocation, attempt: attempt.attempt, truncated: attempt.truncated || locations.length !== attempt.locations.length };
      const size = Buffer.byteLength(JSON.stringify(retained)) + 1;
      if (size > this.remaining || !this.accepting) {
        this.remaining = 0;
        this.incomplete = true;
        return;
      }
      this.attempts.push(retained);
      this.remaining -= size;
      this.observed.add(locationKey(match));
    }
  }
}
