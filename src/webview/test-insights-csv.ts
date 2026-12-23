import { RESULT_LABELS, utcDay, type InsightReportRun } from "./test-insights-protocol";

function csvField(value: string | number | null | undefined): string {
  const text = String(value ?? "");
  const safe = typeof value === "string" && (/^\s*[=+@-]/u.test(text) || /^[\t\r\n]/u.test(text))
    ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function insightsCsv(runs: readonly InsightReportRun[]): string {
  const lines = ["run,date,origin,scope,run_state,elapsed_seconds,test,source,context,project,environment,result,test_seconds,attempts,linked_bug"];
  for (const run of runs) {
    const prefix = [run.id, utcDay(run.startedAt), run.origin === "imported" ? "Imported" : "Specwright",
      run.title, run.state, run.elapsedMs / 1000].map(csvField).join(",");
    for (const result of run.results) {
      const fields = [result.name, result.source, result.context, result.project, result.environment,
        RESULT_LABELS[result.status], result.durationMs === null ? null : result.durationMs / 1000, result.attempts, result.bug];
      lines.push(`${prefix},${fields.map(csvField).join(",")}`);
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}
