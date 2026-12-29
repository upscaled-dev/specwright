import { element } from "./impact-evidence-section";
import type { BenchmarkMiss, BenchmarkRow, BenchmarkView } from "./impact-benchmark-protocol";

const causes: Record<BenchmarkMiss["cause"] | "missing-coverage", string> = {
  "ranking-miss": "Ranking miss",
  "missing-map-connection": "Missing map connection",
  "missing-coverage": "Missing coverage",
  unknown: "Unknown",
};

function metric(parent: HTMLElement, name: string, label: string, value: number | null): void {
  const row = element(parent, "p", `${label} ${value === null ? "unavailable" : `${value.toFixed(2)} ms`}`);
  row.dataset["benchmarkMetric"] = name;
  if (value !== null) {row.dataset["value"] = String(value);}
}

function reviewMiss(parent: HTMLElement, cause: BenchmarkMiss["cause"], label: string): void {
  element(parent, "p", `Suggested classification · ${causes[cause]}`);
  const select = document.createElement("select");
  select.dataset["benchmarkReview"] = "";
  select.setAttribute("aria-label", `Review classification for ${label}`);
  select.append(new Option("Choose a review classification", ""));
  for (const [value, title] of Object.entries(causes)) {select.append(new Option(title, value));}
  parent.append(select);
}

function listing(parent: HTMLElement, kind: string, heading: string, rows: readonly (BenchmarkRow & Partial<BenchmarkMiss>)[]): void {
  const content = element(parent, "section");
  content.dataset["benchmarkEvidence"] = kind;
  element(content, "h3", heading);
  if (!rows.length) {element(content, "p", "None"); return;}
  const list = element(content, "ul");
  for (const { file, line, label, cause, failingProjects } of rows) {
    const item = element(list, "li", `${label} (${file}:${line})`);
    item.dataset["case"] = `${file}:${line}`;
    if (failingProjects?.length) {element(item, "small", `Projects ${failingProjects.join(", ")}`);}
    if (cause) {
      item.dataset["cause"] = cause;
      reviewMiss(item, cause, label);
    }
  }
}

export function renderImpactBenchmark(parent: HTMLElement, result: BenchmarkView): void {
  parent.replaceChildren();
  parent.hidden = false;
  parent.dataset["state"] = result.state;
  element(parent, "h2", "Full-suite benchmark");
  if (result.state === "unavailable") {element(parent, "p", result.message); return;}
  element(parent, "p", `Commit ${result.revision} · Environment ${result.environment} · ${result.workers} workers · ${result.population} tests`);
  metric(parent, "ranking-ms", "Ranking without defect history", result.rankingMs);
  metric(parent, "history-ranking-ms", "Ranking with confirmed defect history", result.history?.rankingMs ?? null);
  metric(parent, "untraced-ms", "Untraced suite", result.untracedMs);
  metric(parent, "traced-ms", "Traced suite", result.tracedMs);
  metric(parent, "additional-ms", "Additional elapsed time with tracing", result.additionalMs);
  element(parent, "p", `${result.observations} runtime locations recorded.`);
  if (result.traceIncomplete) {element(parent, "p", "Some traced locations are unknown.");}
  listing(parent, "baseline", "Predicted shortlist", result.baseline);
  if (result.history) {
    const { site, project, suite } = result.history.scope;
    element(parent, "p", `Defect history ${site} · ${project} · ${suite}`);
    listing(parent, "history-added", "Added with defect history", result.history.added);
    listing(parent, "history-removed", "Removed with defect history", result.history.removed);
  }
  listing(parent, "failures", "Unexpected failures in the untraced suite", result.failures);
  listing(parent, "misses", "Unexpected failures outside the shortlist", result.misses);
  if (result.changedOutcomes.length) {
    listing(parent, "outcome-changes", "Unexpected failure outcomes changed between runs", result.changedOutcomes);
  }
}
