import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { portablePath } from "../framework-map/storage";
import { scenarioReportContext, type PlaywrightReportEvidence } from "../utils/playwright-json-parser";
import { samePath } from "../utils/path-keys";
import type { RuntimeObservationCapture } from "./runtime-observation-capture";

export type SuiteBenchmarkCase = {
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly failure: boolean;
  readonly failingProjects: readonly string[];
};

export type SuiteBenchmarkSample = {
  readonly configuration: string;
  readonly workers: number;
  readonly elapsedMs: number;
  readonly population: readonly string[];
  readonly cases: readonly SuiteBenchmarkCase[];
  readonly observations: number;
  readonly traceIncomplete: boolean;
};

type SourceLine = { readonly file: string; readonly line: number };
const sourceKey = ({ file, line }: SourceLine) => `${file}:${line}`;

/** Collects one final report, before the gateway coalesces outcomes across projects. */
export class SuiteBenchmarkTrial {
  public sample: SuiteBenchmarkSample | undefined;
  private readonly expected: ReadonlySet<string>;
  private startedAt = 0;

  public constructor(readonly root: string, private readonly configFile: string, rows: readonly SourceLine[],
    readonly verify: (signal: AbortSignal) => Promise<void>, readonly runtime?: RuntimeObservationCapture) {
    this.expected = new Set(rows.map(sourceKey));
  }

  public begin(): void {this.startedAt = performance.now();}

  public record(report: PlaywrightReportEvidence, elapsedMs = performance.now() - this.startedAt): void {
    const { suite, details } = report;
    if (!suite || !samePath(suite.configFile, this.configFile) || !report.complete || !details.length || details.length > 50_000) {return;}
    const population: string[] = [];
    const cases = new Map<string, SuiteBenchmarkCase>();
    const expectedProjects = new Map(suite.projects.map(({ id, repeatEach }) => [id, repeatEach]));
    const projects = new Set<string>();
    const repetitions = new Map<string, { count: number; expected: number }>();
    for (const detail of details) {
      const context = scenarioReportContext(detail);
      const line = detail.lineNumber;
      const file = path.isAbsolute(detail.featurePath) ? path.relative(this.root, detail.featurePath).split(path.sep).join("/") : "";
      if (!portablePath(file) || !Number.isSafeInteger(line) || line === undefined || line < 1 || !context?.suiteComplete ||
          context.projectId === undefined ||
          !context.generatedFile || !context.generatedLine || detail.status === "skipped" ||
          detail.outcome === "interrupted") {return;}
      const key = sourceKey({ file, line });
      const expected = expectedProjects.get(context.projectId);
      if (!this.expected.has(key) || expected === undefined) {return;}
      projects.add(context.projectId);
      const failed = detail.status === "failed";
      const execution = JSON.stringify([key, context.generatedFile, context.generatedLine, context.projectId]);
      population.push(execution);
      repetitions.set(execution, { count: (repetitions.get(execution)?.count ?? 0) + 1, expected });
      const previous = cases.get(key);
      const failingProjects = [...new Set([...(previous?.failingProjects ?? []),
        ...(failed ? [context.projectId.slice(0, 160) || "Default project"] : [])])];
      if (failingProjects.length > 128) {return;}
      cases.set(key, { file, line, label: detail.scenarioName.slice(0, 300), failure: failed || previous?.failure === true, failingProjects });
    }
    if (expectedProjects.size !== projects.size || cases.size !== this.expected.size ||
        [...repetitions.values()].some(({ count, expected }) => count !== expected)) {return;}
    const runtime = this.runtime?.snapshot(true);
    const observations = runtime?.attempts.reduce((count, attempt) => count + attempt.locations.length, 0) ?? 0;
    const traceIncomplete = runtime?.incomplete === true || runtime?.attempts.some(({ truncated }) => truncated) === true;
    this.sample = { configuration: suite.configuration, workers: suite.workers, elapsedMs, population: population.sort(),
      cases: [...cases.values()], observations, traceIncomplete };
  }
}
