import { performance } from "node:perf_hooks";
import type { rankImpact } from "./index";
import type { History } from "./defect-input";
import { reviewHistory } from "./defect-history";
import { reviewCases } from "./review-identity";
import { isScenario } from "../framework-map/browser";
import type { SuiteBenchmarkSample } from "../core/suite-benchmark-trial";
import type { MapNode } from "../webview/framework-map-protocol";
import type { BenchmarkRow, BenchmarkView } from "../webview/impact-benchmark-protocol";

type Ranking = ReturnType<typeof rankImpact>;
const wordingLimit = 10;
const evidenceLimit = 1000;
const evidenceBytes = 512 * 1024;
const caseKey = ({ file, line }: Pick<BenchmarkRow, "file" | "line">) => `${file}:${line}`;
const row = ({ file, line, title }: MapNode): BenchmarkRow => ({ file, line, label: title });
function historicalCases(ranking: Ranking, history: History): Set<MapNode> {
  const cases = reviewCases(ranking.graph.nodes.filter(isScenario));
  const matches = new Set<MapNode>();
  for (const group of reviewHistory(history).confirmed) {
    for (const identity of group.cases) {
      const match = cases.resolve(identity);
      if (match.status === "found") {matches.add(match.value);}
    }
  }
  return matches;
}

function shortlist(ranking: Ranking, history: ReadonlySet<MapNode> = new Set()): BenchmarkRow[] {
  const mapped = new Set(ranking.candidates.filter(({ mapped }) => mapped).map(({ node }) => node));
  const optional = [...new Set([...ranking.candidates.map(({ node }) => node), ...history])].filter(node => !mapped.has(node));
  const promoted = optional.filter(node => history.has(node));
  const rest = optional.filter(node => !history.has(node));
  return [...mapped, ...[...promoted, ...rest].slice(0, wordingLimit)].map(row);
}

export function benchmarkRanking(rank: () => Ranking, history: History | undefined) {
  const start = performance.now();
  const ranking = rank();
  const baseline = shortlist(ranking);
  const rankingMs = performance.now() - start;
  let withHistory: Extract<BenchmarkView, { state: "complete" }>["history"];
  if (history) {
    const begin = performance.now();
    const repeated = rank();
    const confirmed = historicalCases(repeated, history);
    const withEvidence = shortlist(repeated, confirmed);
    const elapsed = performance.now() - begin;
    const original = new Set(baseline.map(caseKey));
    const revised = new Set(withEvidence.map(caseKey));
    const { site, project, suite } = history.scope;
    withHistory = { scope: { site, project, suite }, rankingMs: confirmed.size ? elapsed : null,
      added: withEvidence.filter(candidate => !original.has(caseKey(candidate))),
      removed: baseline.filter(candidate => !revised.has(caseKey(candidate))) };
  }
  return {
    baseline, rankingMs, withHistory,
    cases: ranking.graph.nodes.filter(isScenario).map(row),
    candidates: new Set(ranking.candidates.map(({ node }) => caseKey(node))),
  };
}

export function compareBenchmark(prediction: ReturnType<typeof benchmarkRanking>, revision: string, environment: string,
  untraced: SuiteBenchmarkSample | undefined, traced: SuiteBenchmarkSample | undefined): BenchmarkView {
  if (!untraced || !traced || traced.observations < 1 || untraced.workers !== traced.workers ||
      untraced.configuration !== traced.configuration || untraced.population.length !== traced.population.length ||
      untraced.population.some((test, index) => traced.population[index] !== test)) {
    return { state: "unavailable", message: "A comparable pair of complete full-suite reports and runtime observations could not be verified." };
  }
  const failureRows = (trial: SuiteBenchmarkSample) => trial.cases.filter(({ failure }) => failure)
    .map(({ file, line, label, failingProjects }) => ({ file, line, label, failingProjects }));
  const failures = failureRows(untraced);
  const tracedFailures = failureRows(traced);
  const failingProjects = (rows: BenchmarkRow[]) => new Map(rows.map(row => [caseKey(row), [...row.failingProjects ?? []].sort().join("\0")]));
  const previouslyFailed = failingProjects(failures);
  const laterFailed = failingProjects(tracedFailures);
  const changedOutcomes = [...new Map([...failures, ...tracedFailures].filter(row =>
    previouslyFailed.get(caseKey(row)) !== laterFailed.get(caseKey(row))).map(row => [caseKey(row), row])).values()];
  if (prediction.baseline.length + failures.length + changedOutcomes.length > evidenceLimit) {
    return { state: "unavailable", message: "The benchmark exceeds the limit for displaying every prediction and failure." };
  }
  const predicted = new Set(prediction.baseline.map(caseKey));
  const mapped = new Set(prediction.cases.map(caseKey));
  const misses = failures.filter(failure => !predicted.has(caseKey(failure))).map(failure => {
    const key = caseKey(failure);
    const cause = prediction.candidates.has(key) ? "ranking-miss" : mapped.has(key) ? "missing-map-connection" : "unknown";
    return { ...failure, cause } as const;
  });
  const view: BenchmarkView = {
    state: "complete", revision, environment, workers: traced.workers, population: untraced.cases.length,
    rankingMs: prediction.rankingMs, untracedMs: untraced.elapsedMs, tracedMs: traced.elapsedMs,
    additionalMs: traced.elapsedMs - untraced.elapsedMs, observations: traced.observations, traceIncomplete: traced.traceIncomplete,
    baseline: prediction.baseline, failures, misses, changedOutcomes, ...(prediction.withHistory && { history: prediction.withHistory }),
  };
  return Buffer.byteLength(JSON.stringify(view)) <= evidenceBytes ? view
    : { state: "unavailable", message: "The benchmark exceeds the size limit for displaying all of its evidence." };
}
