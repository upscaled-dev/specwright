import { IMPORT_HISTORY_LIMITS, RESULT_LABELS, utcDay, type InsightReportRun, type InsightResult, type InsightStatus } from "./test-insights-protocol";

const counts = (): Record<InsightStatus, number> => ({ P: 0, R: 0, F: 0, T: 0, S: 0, I: 0, U: 0 });

export interface InsightRunTotals {
  readonly total: Record<InsightStatus, number>;
  readonly failures: number;
  readonly executed: number;
  readonly rate: number | null;
}

export const RESULT_COLOR: Record<InsightStatus, string> = {
  P: "pass", R: "retry", F: "fail", T: "fail", S: "skip", I: "skip", U: "skip",
};

export const STATE_LABEL = { complete: "Complete", partial: "Partial", cancelled: "Cancelled", missing: "Results unavailable" };

export const failed = (status: InsightStatus): boolean => status === "F" || status === "T";

/** A small fold shared by report rendering and compact consumers such as Workspace Overview. */
export function summarizeInsightRun(run: Pick<InsightReportRun, "results">, visit?: (row: InsightResult) => void): InsightRunTotals {
  const total = counts();
  for (const row of run.results) {
    total[row.status] += 1;
    visit?.(row);
  }
  const failures = total.F + total.T;
  const executed = failures + total.P + total.R;
  return { total, failures, executed, rate: executed ? 100 * failures / executed : null };
}

export interface CaseHistory {
  readonly name: string;
  readonly id: string;
  readonly context: string;
  readonly results: Map<number, InsightResult>;
  readonly bugs: Set<string>;
  failed: number;
  executed: number;
  lastFailed: number;
}

export function resultContext(row: InsightResult): string {
  return [row.context, row.project, row.environment, row.configuration].filter(Boolean).join(" · ");
}

export function historyLimit(run: InsightReportRun, row: InsightResult): string | undefined {
  const reason = row.historyLimit ?? (run.origin === "imported" && !run.importIdentityVersion ? "legacy" : undefined);
  return reason && IMPORT_HISTORY_LIMITS[reason];
}

export function playwrightRunCase(run: InsightReportRun): InsightResult | undefined {
  return run.runner === "playwright" && run.origin === "specwright" && run.results.length === 1 ? run.results[0] : undefined;
}

export function buildInsightsReport(input: readonly InsightReportRun[]) {
  const cases = new Map<string, CaseHistory>();
  const runs = input.map((run, index) => {
    let combinedMs = 0;
    const { total, failures, rate } = summarizeInsightRun(run, (row) => {
      if (row.durationMs !== null) {combinedMs += row.durationMs;}
      if (historyLimit(run, row)) {return;}
      let test = cases.get(row.id);
      if (!test) {
        test = { name: row.name, id: row.id, context: resultContext(row), results: new Map(), bugs: new Set(),
          failed: 0, executed: 0, lastFailed: -1 };
        cases.set(row.id, test);
      }
      test.results.set(index, row);
      if (row.bug) {test.bugs.add(row.bug);}
      if (failed(row.status)) {
        test.failed += 1;
        test.lastFailed = index;
      }
      if (failed(row.status) || row.status === "P" || row.status === "R") {test.executed += 1;}
    });
    return {
      ...run, total, combinedMs, failures, playwrightSource: playwrightRunCase(run)?.source,
      date: utcDay(run.startedAt), rate,
      rows: [...run.results].sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1) || a.name.localeCompare(b.name)),
    };
  });
  const frequent = [...cases.values()].filter((test) => test.failed > 0)
    .sort((a, b) => b.failed - a.failed || b.lastFailed - a.lastFailed || a.name.localeCompare(b.name));
  return { cases, runs, frequent };
}

export function recentPattern(history: CaseHistory, index: number, status: InsightStatus): string {
  if (status === "S" || status === "I" || status === "U") {return RESULT_LABELS[status];}
  if (status === "R") {return "Needed retry";}
  const sequence = [...history.results].filter(([run, row]) =>
    run <= index && (failed(row.status) || row.status === "P" || row.status === "R"))
    .map(([, row]) => (failed(row.status) ? "F" : "P")).join("");
  if (sequence.length < 2) {return "Limited history";}
  if (sequence.endsWith("FF")) {return "Recurring failure";}
  if (/FP+F/.test(sequence)) {return "Intermittent";}
  if (failed(status)) {return "New failure";}
  return sequence.includes("F") ? "Passing again" : "Passing";
}
