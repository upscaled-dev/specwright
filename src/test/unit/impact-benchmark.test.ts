import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SuiteBenchmarkTrial, type SuiteBenchmarkCase, type SuiteBenchmarkSample } from "../../core/suite-benchmark-trial";
import { readHistory } from "../../impact-analysis/defect-input";
import { bindImpactGraph, rankImpact } from "../../impact-analysis";
import { benchmarkRanking, compareBenchmark } from "../../impact-analysis/suite-benchmark";
import type { Logger } from "../../utils/logger";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { renderImpactBenchmark } from "../../webview/impact-benchmark";
import type { MapGraph, MapNode } from "../../webview/framework-map-protocol";

const commit = "a".repeat(40);
const mapped = { id: "visa", type: "Scenario", title: "Visa settlement", file: "pay.feature", line: 3 } as const;
const cash = { id: "cash", type: "Scenario", title: "Receipt for a cancelled cash transaction", file: "pay.feature", line: 30,
  caseIdentity: { id: "cash" } } as const;
const miss = { id: "invoice", type: "Scenario", title: "Duplicate invoice", file: "pay.feature", line: 40 } as const;
const wording: MapNode[] = Array.from({ length: 10 }, (_, index) => ({
  id: `receipt-${index}`, type: "Scenario", title: `Receipt copy ${index}`, file: "pay.feature", line: index + 10,
}));
const graph: MapGraph = { schemaVersion: 2, scope: "full", nodes: [mapped, ...wording, cash, miss], edges: [] };

function rank(input = graph) {
  const bound = bindImpactGraph(input, "checkout", commit);
  return () => rankImpact(bound, { source: bound.source, requirements: [{ id: "AC", text: "Receipt copy", linked: ["visa"] }] });
}

function history(label = "sw1.checkout.cash") {
  return readHistory({
    version: 1, complete: true, capturedAt: "2026-01-01T00:00:00.000Z", site: "checkout.atlassian.net",
    project: "SHOP", suite: "checkout",
    reports: [{ id: "1", key: "SHOP-1", title: "Confirmed cash receipt failure", classification: "confirmed", caseLabels: [label] }],
  });
}

function sample(cases: SuiteBenchmarkCase[], overrides: Partial<SuiteBenchmarkSample> = {}): SuiteBenchmarkSample {
  return { configuration: "same config", elapsedMs: 100, workers: 2, population: cases.map(({ line }) => String(line)), cases,
    observations: 0, traceIncomplete: false, ...overrides };
}

it("grades actual failures against a frozen shortlist and shows the effect of exact confirmed history", () => {
  const prediction = benchmarkRanking(rank(), history());
  expect(prediction.baseline.map(({ line }) => line)).toEqual([3, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  expect(prediction.withHistory).toMatchObject({ scope: { project: "SHOP", suite: "checkout" },
    added: [{ line: 30 }], removed: [{ line: 19 }], rankingMs: expect.any(Number) });
  const cases = [mapped, cash, miss].map(({ title, line, file }) => ({
    label: title, line, file, failure: true, failingProjects: ["checkout"],
  }));
  const untraced = sample(cases);
  const traced = sample(cases.map(row => row.line === 3 ? { ...row, failure: false } : row),
    { elapsedMs: 107.5, observations: 21, traceIncomplete: true });
  const result = compareBenchmark(prediction, commit, "local", untraced, traced);
  expect(result).toMatchObject({
    state: "complete", workers: 2, additionalMs: 7.5, observations: 21, failures: [{ line: 3 }, { line: 30 }, { line: 40 }],
    misses: [{ line: 30, cause: "ranking-miss" }, { line: 40, cause: "missing-map-connection" }], changedOutcomes: [{ line: 3 }],
  });
  const dom = new JSDOM("<main></main>");
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("Option", dom.window["Option"]);
  try {
    const parent = dom.window.document.querySelector("main")!;
    renderImpactBenchmark(parent, result);
    expect(parent.querySelector('[data-benchmark-metric="additional-ms"]')?.getAttribute("data-value")).toBe("7.5");
    expect(parent.querySelector('[data-benchmark-evidence="history-added"]')?.textContent).toContain("Receipt for a cancelled cash transaction");
    const invoice = parent.querySelector('[data-benchmark-evidence="misses"] [data-case="pay.feature:40"]');
    expect(invoice?.textContent).toContain("Suggested classification · Missing map connection");
    const choose = invoice?.querySelector("select[data-benchmark-review]");
    expect(choose?.querySelector('[value="missing-coverage"]')?.textContent).toBe("Missing coverage");
    expect(parent.textContent).toContain("Some traced locations are unknown.");
    expect(parent.querySelector('[data-benchmark-evidence="outcome-changes"]')?.textContent).toContain("Visa settlement");
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
});

it("rejects incomplete, narrower or differently configured trials and omits ambiguous historical matches", () => {
  const prediction = benchmarkRanking(rank(), undefined);
  const ambiguousGraph = { ...graph, nodes: [...graph.nodes, { ...cash, id: "other", line: 31 }] };
  expect(benchmarkRanking(rank(ambiguousGraph), history()).withHistory).toMatchObject({ rankingMs: null, added: [], removed: [] });
  expect(benchmarkRanking(rank(), history("sw1.checkout.cash.other")).withHistory).toMatchObject({ rankingMs: null, added: [], removed: [] });
  const extraNodes: MapNode[] = [
    { id: "step", type: "Step", title: "Given a sale", file: "pay.feature", line: 2 },
    { ...cash, id: "example without ID", line: 32, type: "Example", caseIdentity: { id: "example", outlineLine: 31 } },
  ];
  expect(benchmarkRanking(rank({ ...graph, nodes: [...graph.nodes, ...extraNodes], edges: [{ from: "visa", to: "step" }] }),
    history("sw1.checkout.example")).withHistory)
    .toMatchObject({ rankingMs: null, added: [], removed: [] });
  const owners: MapNode[] = [
    { ...cash, id: "first-auth", type: "Example", line: 51, caseIdentity: { id: "auth", example: "visa", outlineLine: 50 } },
    { ...cash, id: "second-auth", type: "Example", line: 61, caseIdentity: { id: "auth", example: "debit", outlineLine: 60 } },
  ];
  expect(benchmarkRanking(rank({ ...graph, nodes: [...graph.nodes, ...owners] }), history("sw1.checkout.auth.visa")).withHistory)
    .toMatchObject({ rankingMs: null, added: [], removed: [] });
  expect(prediction.withHistory).toBeUndefined();
  const cases = [{ file: "pay.feature", line: 3, label: "Visa settlement", failure: false, failingProjects: [] }];
  const complete = sample(cases);
  for (const trial of [undefined, complete, sample(cases, { observations: 1, workers: 1 }),
    sample(cases, { observations: 5, population: ["404"] }), sample(cases, { observations: 5, configuration: "other config" })]) {
    expect(compareBenchmark(prediction, commit, "local", complete, trial).state).toBe("unavailable");
  }
});

it("keeps unclassified failures and unavailable history explicit and bounds the complete view", () => {
  const prediction = benchmarkRanking(rank(), undefined);
  const cases = [{ file: "other.feature", line: 3, label: "Outside the framework map", failure: true, failingProjects: [] }];
  const observed = sample(cases, { observations: 4 });
  const result = compareBenchmark(prediction, commit, "local", sample(cases), observed);
  expect(result).toMatchObject({ state: "complete", misses: [{ cause: "unknown" }], changedOutcomes: [] });
  const noFailures = sample(cases.map(row => ({ ...row, failure: false })), { observations: 4 });
  const dom = new JSDOM("<main></main>");
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("Option", dom.window["Option"]);
  try {
    const parent = dom.window.document.querySelector("main")!;
    renderImpactBenchmark(parent, compareBenchmark(prediction, commit, "local", noFailures, noFailures));
    expect(parent.querySelector('[data-benchmark-metric="history-ranking-ms"]')?.textContent).toContain("unavailable");
    expect(parent.querySelector('[data-benchmark-evidence="misses"]')?.textContent).toContain("None");
    expect(parent.querySelector('[data-benchmark-evidence="outcome-changes"]')).toBeNull();
    renderImpactBenchmark(parent, compareBenchmark(prediction, commit, "local", undefined, observed));
    expect(parent.dataset["state"]).toBe("unavailable");
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
  const overCount = { ...prediction, baseline: Array(1000).fill(prediction.baseline[0]) };
  expect(compareBenchmark(overCount, commit, "local", sample(cases), observed)).toMatchObject({
    state: "unavailable", message: expect.stringContaining("every prediction and failure"),
  });
  const oversized = Array.from({ length: 100 }, (_, index) => ({ ...cases[0]!, line: index + 1,
    failingProjects: Array<string>(40).fill("large-name-".repeat(12)) }));
  expect(compareBenchmark(prediction, commit, "local", sample(oversized), sample(oversized, { observations: 1 }))).toMatchObject({
    state: "unavailable", message: expect.stringContaining("size limit"),
  });
});

let root: string;
beforeEach(() => {root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-suite-"));});
afterEach(() => {fs.rmSync(root, { force: true, recursive: true });});

it("reads completed exact rows and terminal verdicts from a full Playwright report for every project", () => {
  const configFile = path.join(root, "playwright.config.ts");
  const source = "pay.feature";
  const spec = "pay.feature.spec.ts";
  fs.writeFileSync(path.join(root, source), "\n".repeat(20));
  fs.writeFileSync(path.join(root, spec), `// Generated from: ${source}
const bddFileData = [ // bdd-data-start
{"pwTestLine":10,"pickleLine":3},
{"pwTestLine":20,"pickleLine":9},
{"pwTestLine":30,"pickleLine":12},
]; // bdd-data-end
`);
  const result = (status: string, retry = 0) => ({ status, retry, duration: 1 });
  const execution = (projectId: string, expectedStatus: string, results: ReturnType<typeof result>[]) =>
    ({ projectName: projectId, projectId, expectedStatus, results });
  const visa = { title: "Visa settlement", file: spec, line: 10, tests: [
    execution("mobile", "passed", [result("failed"), result("passed", 1)]), execution("checkout", "failed", [result("failed")]),
  ] };
  const burger = { title: "Duplicate invoice", file: spec, line: 20, tests: [execution("mobile", "passed", [result("failed")])] };
  const config = {
    configFile, rootDir: root, workers: 4, metadata: { actualWorkers: 2 },
    projects: [{ id: "mobile", repeatEach: 1 }, { id: "checkout", repeatEach: 1 }],
    shard: null as { current: number; total: number } | null, grepInvert: null as unknown,
  };
  const parser = PlaywrightJsonParser.create({ warn: vi.fn() } as unknown as Logger);
  const observed = (specs: (typeof visa)[], altered = config) => {
    const trial = new SuiteBenchmarkTrial(root, configFile, [{ file: source, line: 3 }, { file: source, line: 9 }], async () => {});
    trial.record(parser.inspect(JSON.stringify({ config: altered, suites: [{ specs }] }), false, true), 123);
    return trial.sample;
  };
  expect(observed([visa, burger])).toMatchObject({ workers: 2, elapsedMs: 123, cases: [
    { label: "Visa settlement", failure: false, failingProjects: [] },
    { label: "Duplicate invoice", failure: true, failingProjects: ["mobile"] },
  ] });
  expect(observed([visa])).toBeUndefined();
  expect(observed([{ ...visa, tests: visa.tests.slice(0, 1) }, burger])).toBeUndefined();
  expect(observed([visa, { ...burger, tests: [execution("mobile", "passed", [result("skipped")])] }])).toBeUndefined();
  expect(observed([visa, { ...burger, tests: [execution("mobile", "passed", [result("interrupted")])] }])).toBeUndefined();
  expect(observed([visa, burger], { ...config, configFile: path.join(root, "elsewhere.config.ts") })).toBeUndefined();
  expect(observed([visa, { ...burger, file: "no-source-binding.spec.ts" }])).toBeUndefined();
  expect(observed([visa, burger, { ...burger, line: 30 }])).toBeUndefined();
  expect(observed([visa, burger], { ...config, shard: { current: 1, total: 2 } })).toBeUndefined();
  expect(observed([visa, burger], { ...config, grepInvert: {} })).toBeUndefined();
  expect(observed([visa, burger], { ...config, projects: config.projects.map(project => ({ ...project, repeatEach: 2 })) })).toBeUndefined();
  const swap = (entry: typeof visa, line: number) => ({ ...entry, tests: entry.tests.map(test => ({
    ...test, annotations: [{ type: "see-also", description: `${path.join(root, source)}:${line}` }],
  })) });
  expect(observed([swap(visa, 9), swap(burger, 3)])).toBeUndefined();
  expect(observed([swap(visa, 3), swap(burger, 9)])).toMatchObject({ cases: [{ line: 3 }, { line: 9 }] });
  const fallback = { ...config, projects: [{ id: "mobile", repeatEach: 1 }, { id: "", repeatEach: 1 }] };
  expect(observed([{ ...visa, tests: [execution("", "passed", [result("failed")])] }, burger], fallback)).toMatchObject({
    cases: [{ label: "Visa settlement", failingProjects: ["Default project"] }, { label: "Duplicate invoice" }],
  });
  const manyProjects = Array.from({ length: 129 }, (_, index) => ({ id: `mobile-${index}`, repeatEach: 1 }));
  const excessive = manyProjects.map(({ id }) => execution(id, "passed", [result("failed")]));
  expect(observed([{ ...visa, tests: excessive }, burger], { ...config, projects: manyProjects })).toBeUndefined();
});
