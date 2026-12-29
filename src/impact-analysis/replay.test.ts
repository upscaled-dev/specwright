import { createHash } from "node:crypto";
import * as path from "node:path";
import { expect, expectTypeOf, it, vi } from "vitest";
import * as storage from "../framework-map/storage";
import type { MapGraph } from "../webview/framework-map-protocol";
import { run } from "./cli";
import sample from "./example/graph.json";
import labels from "./example/labels.json";
import datedLabels from "./example/later-defect-labels.json";
import request from "./example/request.json";
import * as ranking from "./index";
import * as graphRanking from "./rank";
import { benchmarkImpact, datedBenchmarkImpact, datedReplayImpact, pilotImpact, prepareImpactReplay, replayImpact } from "./replay";

const graph = sample as MapGraph;
const input = ["graph", "request"].map(name => path.join(__dirname, "example", name + ".json"));
const cutoff = "2026-12-01T12:00:00.000Z";
const reportedAt = "2026-12-01T12:00:00.001Z";

it("validates immutable pilot metadata, case order, and editable judgments", () => {
  const form = JSON.parse(run([...input, "--pilot"]));
  const score = (value: unknown) => pilotImpact(graph, request, value);
  const reorderedKeys = {
    ...Object.fromEntries(Object.entries(form).reverse()),
    cases: form.cases.map((row: object) => Object.fromEntries(Object.entries(row).reverse())),
  };
  expect(score(reorderedKeys)).toMatchObject({
    snapshot: form.snapshot, benchmark: { reviewDurationMs: null, warningQuality: { notifications: "disabled" } },
    shortlist: { unreviewed: 3, precision: null },
  });
  for (const invalid of [
    null, { ...form, snapshot: "old" }, { ...form, predictionFingerprint: "old" }, { ...form, warnings: [] },
    { ...form, changedFiles: [] }, { ...form, changedFiles: ["different.ts"] }, { ...form, warningRules: null }, { ...form, warningRules: [] },
    { ...form, warningRules: [...form.warningRules].reverse() }, { ...form, revision: { base: "a", head: "b" } },
  ]) {
    expect(() => score(invalid)).toThrow(/same graph, change and predictions/);
  }
  const earlier = [
    "file-removed", "unsupported-file", "parse-before", "parse-after", "code-removed",
    "registration-tags-changed", "ambiguous-node", "unmapped-source", "comparison-failed",
  ];
  expect(score({ ...form, warningRules: earlier })).toMatchObject({ snapshot: form.snapshot, shortlist: { unreviewed: 3, precision: null } });
  for (const warningRules of [[...earlier].reverse(), [...earlier, "unknown-rule"], [...earlier, "comparison-failed"]]) {
    expect(() => score({ ...form, warningRules })).toThrow(/same graph, change and predictions/);
  }
  const first = form.cases[0];
  const rest = form.cases.slice(1);
  for (const cases of [null, rest, [...form.cases, first]]) {
    expect(() => score({ ...form, cases })).toThrow(/original pilot cases/);
  }
  for (const cases of [
    [...form.cases].reverse(), [...rest, rest[0]], [null, ...rest],
    ...[
      { id: "new" }, { type: "Step" }, { title: "Edited" }, { file: "different.feature" }, { line: 177 }, { score: 1 },
    ].map(change => [{ ...first, ...change }, ...rest]),
  ]) {
    expect(() => score({ ...form, cases })).toThrow(/original pilot cases in order/);
  }
  expect(() => score({ ...form, cases: [{ ...first, relevant: "yes" }, ...rest] })).toThrow(/pilot case relevance/);
  expect(() => score({ ...form, reviewDurationMs: "0" })).toThrow(/pilot review duration/);
  expect(() => score({ ...form, reviewDurationMs: -1 })).toThrow(/finite nonnegative review duration/);
  expect(() => score({ ...form, warningJudgments: null })).toThrow(/array of warning judgments/);
  const judgment = { rule: "unmapped-source", file: "checkout.ts", actionable: true };
  expect(() => score({ ...form, warningJudgments: [judgment, judgment] })).toThrow(/unique warning judgment/);
  expect(() => score({ ...form, warningJudgments: [{ ...judgment, file: "different.ts" }] })).toThrow(/changed source file/);
  expect(() => score({ ...form, missingTests: ["A", "A"] })).toThrow(/Duplicate review label/);

  const revision = { base: "a".repeat(40), head: "b".repeat(40) };
  const bound = ranking.bindImpactGraph(graph, "checkout", revision.head);
  const dated = pilotImpact(bound, request, undefined, revision, cutoff);
  expect(pilotImpact(bound, request, { ...dated, revision: { head: revision.head, base: revision.base } }, revision, cutoff)).toMatchObject({
    revision, asOf: cutoff, laterDefects: { total: 0 },
  });
  for (const altered of [null, { base: "c", head: "b" }, { base: "a", head: "c" }, { base: "a", head: "b", extra: "x" }]) {
    expect(() => pilotImpact(bound, request, { ...dated, revision: altered }, revision, cutoff)).toThrow(/same graph, change/);
  }
  expect(() => pilotImpact(bound, request, dated, revision, reportedAt)).toThrow(/same graph, change/);
  expect(() => pilotImpact(bound, request, dated, { ...revision, base: "c".repeat(40) }, cutoff)).toThrow(/same graph, change/);
  for (const args of [["--pilot", ""], ["--pilot", "form.json", "extra"], ["--as-of", cutoff, "--pilot", ""]]) {
    expect(() => run([...input, ...args])).toThrow(/Usage/);
  }
});

it.each(["comparison", "warning", "bm25f"] as const)("rejects changed %s predictions on the same inputs after one ranking", (drift) => {
  const original = ranking.rankImpact;
  const query = drift === "bm25f"
    ? { ...request, requirements: [{ id: "checkout", before: "receipt", after: "refund" }] }
    : request;
  const form = pilotImpact(graph, query);
  expect(form).not.toHaveProperty("comparison");
  let changed = false;
  const compared = vi.fn();
  const ranked = vi.spyOn(ranking, "rankImpact").mockImplementation((...args) => {
    const result = original(...args);
    const warningEvidence = changed && drift === "warning"
      ? { ...result.warningEvidence,
        emitted: [{ rule: "unmapped-source" as const, file: "checkout.ts", message: "Unmapped change" }],
      } : result.warningEvidence;
    return {
      ...result,
      warningEvidence,
      comparison(limit: number) {
        compared();
        const methods = result.comparison(limit);
        if (changed && drift === "comparison") {
          return { ...methods, changedPaths: { ...methods.changedPaths, ids: [...methods.changedPaths.ids].reverse() } };
        }
        const fielded = methods.bm25f;
        if (changed && drift === "bm25f" && fielded?.status === "available") {
          return { ...methods, bm25f: { ...fielded, results: fielded.results.slice(1) } };
        }
        return methods;
      },
    };
  });
  try {
    expect(pilotImpact(graph, query, form)).toMatchObject({ snapshot: form.snapshot, mapped: { total: 2 } });
    expect(ranked).toHaveBeenCalledTimes(1);
    expect(compared).toHaveBeenCalledTimes(1);
    changed = true;
    ranked.mockClear();
    compared.mockClear();
    expect(() => pilotImpact(graph, query, form)).toThrow(/same graph, change and predictions/);
    expect(ranked).toHaveBeenCalledTimes(1);
    expect(compared).toHaveBeenCalledTimes(1);
  } finally {
    ranked.mockRestore();
  }
});

it("retains legacy report types and exposes dated outcomes to TypeScript callers", () => {
  const ordinary = replayImpact(graph, request);
  const measured = benchmarkImpact(graph, request, labels);
  expectTypeOf(ordinary.missingTests).toEqualTypeOf<number | never[]>();
  expectTypeOf(measured.missingTests).toEqualTypeOf<number>();
  expectTypeOf(measured.shortlist.total).toEqualTypeOf<number>();

  expectTypeOf<Parameters<typeof replayImpact>["length"]>().toEqualTypeOf<2 | 3 | 4>();
  expectTypeOf<Parameters<typeof benchmarkImpact>["length"]>().toEqualTypeOf<3 | 4 | 5>();
  expectTypeOf<Extract<ReturnType<typeof replayImpact>, { shortlist: object }>["missingTests"]>().toEqualTypeOf<number>();
  expectTypeOf<ReturnType<typeof benchmarkImpact>["missingTests"]>().toEqualTypeOf<number>();
  const linkCount = (report: ReturnType<typeof replayImpact>) =>
    report.shortlist ? report.comparison.links.total : report.relevant.length;
  expect(ordinary).not.toHaveProperty("source");
  expect(linkCount(ordinary)).toBe(0);
  expect(replayImpact(graph, request, ordinary)).toMatchObject({ shortlist: { total: 3, unreviewed: 3 } });
  expect(linkCount(replayImpact(graph, request, labels))).toBe(0);

  const dated = datedReplayImpact(graph, request, cutoff);
  const datedMeasurement = datedBenchmarkImpact(graph, request, cutoff, datedLabels);
  expectTypeOf(dated.asOf).toEqualTypeOf<string>();
  expectTypeOf(datedMeasurement.asOf).toEqualTypeOf<string>();
  expectTypeOf(datedMeasurement.laterDefects.mapped).toEqualTypeOf<number>();
  expectTypeOf(datedMeasurement.shortlist.total).toEqualTypeOf<number>();
  expectTypeOf<Extract<keyof typeof datedMeasurement, "missingTests">>().toBeNever();
});

it("scores the checkout callers separately from the unrelated refund suggestion and a missing regression test", () => {
  const args = [...input, "--replay"];
  expect(JSON.parse(run(args))).toEqual({ snapshot: labels.snapshot, relevant: [], irrelevant: [], missingTests: [] });
  const report = JSON.parse(run([...args, path.join(__dirname, "example/labels.json")]));
  const payments = labels.relevant.map((id) => ({ id, outcome: "relevant" }));
  const refund = labels.irrelevant.map((id) => ({ id, outcome: "irrelevant" }));
  expect(report).toMatchObject({
    links: { total: 0, precision: null, recall: 0 },
    mapped: { found: 2, precision: 1, recall: 1 },
    suggestions: { total: 1, irrelevant: 1, precision: 0 },
    shortlist: { total: 3, found: 2, unreviewed: 0, precision: 2 / 3, recall: 1 },
    missedIds: [], missingTests: 1, warnings: [],
    comparison: {
      links: { results: [], missedIds: labels.relevant },
      changedPaths: { results: payments, missedIds: [] },
      titles: { results: [], missedIds: labels.relevant },
      bm25: { results: payments, additional: { found: 0, results: [] } },
      glossary: {
        results: refund, missedIds: labels.relevant, additional: { found: 0, irrelevant: 1, results: refund },
      },
      trigram: { results: payments, additional: { found: 0, results: [] } },
      graph: { results: [...payments, ...refund] },
      withoutOrder: { results: [...payments, ...refund] },
      combined: { results: [...payments, ...refund], additional: { results: refund } },
    },
  });
  expect(() => run([...args, "", "extra"])).toThrow(/Usage/);
  expect(() => run([...args, ""])).toThrow(/Usage/);
});

it("grades exact phrases and their marginal ranking effect against the same dated labels", () => {
  const data: MapGraph = { ...graph, edges: [], nodes: [
    { id: "a-shuffled", type: "Scenario", file: "payout.feature", line: 1, title: "funds release" },
    { id: "b-exact", type: "Scenario", file: "payout.feature", line: 2, title: "release funds" },
  ] };
  const query = { requirements: [{ id: "AC-1", before: "release funds", after: "view receipt" }] };
  const labels = { ...datedReplayImpact(data, query, cutoff), relevant: ["b-exact"], irrelevant: ["a-shuffled"] };
  const report = datedReplayImpact(data, query, cutoff, labels);
  const exact = { id: "b-exact", outcome: "relevant" };
  const shuffled = { id: "a-shuffled", outcome: "irrelevant" };
  expect(report).toMatchObject({ asOf: cutoff, laterDefects: { total: 0 }, comparison: {
    phrase: { results: [exact], precision: 1, recall: 1, additional: { results: [exact] } },
    withoutPhrase: { results: [shuffled, exact] }, combined: { results: [exact, shuffled] },
  } });
  const legacy = { requirements: [{ id: "AC-1", text: "release funds" }] };
  const baseline = datedReplayImpact(data, legacy, cutoff, { ...labels, snapshot: datedReplayImpact(data, legacy, cutoff).snapshot });
  expect(report.comparison?.bm25).toEqual(baseline.comparison?.bm25);
  expect(report.comparison?.graph).toEqual(baseline.comparison?.graph);
  expect(baseline.comparison).not.toHaveProperty("phrase");
  expect(baseline.comparison).not.toHaveProperty("withoutPhrase");
  expect(baseline.comparison).not.toHaveProperty("bm25f");
});

function payoutFixture() {
  const data: MapGraph = {
    ...graph,
    nodes: Array.from({ length: 124 }, (_, i) => ({
      id: String(i), title: i === 123 ? "Unrelated" : "Payout", file: "test.feature", line: i + 1, type: "Example",
    })), edges: [],
  };
  const bound = ranking.bindImpactGraph(data, "payouts", "a".repeat(40));
  const linked = data.nodes.slice(0, 111).map(node => node.id);
  const query = { source: bound.source, requirements: [{ id: "A", text: "Payout", linked }], changedNodeIds: ["111"], pageSize: 1 };
  return { data, bound, query };
}

it("scores all mapped rows plus ten suggestions once even when the UI shows only one row", () => {
  const { data, bound, query } = payoutFixture();
  const unlabelled = replayImpact(bound, query);
  const review = { ...unlabelled, relevant: ["123", "121", "110", "122", "111"], irrelevant: ["112"] };
  const report = replayImpact(bound, { ...query, page: 4 }, review);
  const firstTen = data.nodes.slice(0, 10).map(({ id }) => ({ id, outcome: "unreviewed" }));
  const nextTen = data.nodes.slice(112, 122).map(({ id }) => ({
    id, outcome: id === "112" ? "irrelevant" : id === "121" ? "relevant" : "unreviewed",
  }));
  expect(report).toMatchObject({
    links: { total: 111, found: 1, unreviewed: 110, missed: 4, missedIds: ["123", "121", "122", "111"] },
    mapped: { total: 112, found: 2, missed: 3, missedIds: ["123", "121", "122"] },
    suggestions: {
      total: 10, found: 1, irrelevant: 1, unreviewed: 8, precision: 0.5, missed: 4, missedIds: ["123", "110", "122", "111"],
    },
    shortlist: { total: 122, precision: 3 / 4, recall: 3 / 5, missed: 2, missedIds: ["123", "122"] },
    missedIds: ["123", "122"],
    comparison: {
      links: { results: firstTen },
      changedPaths: { results: [{ id: "111", outcome: "relevant" }] },
      titles: {
        results: firstTen, missedIds: review.relevant,
        additional: { found: 1, irrelevant: 1, unreviewed: 8, results: nextTen },
      },
      bm25: { results: firstTen, additional: { results: nextTen } },
      combined: { results: firstTen, additional: { results: nextTen } },
    },
  });
  expect(replayImpact(bound, query, review)).toEqual(report);
  expect(replayImpact(bound, query, unlabelled)).toMatchObject({
    links: { precision: null, recall: null, missed: 0, missedIds: [] },
    mapped: { precision: null, recall: null, missed: 0, missedIds: [] },
    suggestions: { precision: null, recall: null, missed: 0, missedIds: [] },
    shortlist: { total: 122, precision: null, recall: null, unreviewed: 122, missed: 0, missedIds: [] },
    missedIds: [],
  });
});

it("checks source proof and the supplied head across replay, pilot and benchmark", () => {
  const { data, bound, query } = payoutFixture();
  const revision = { base: "b".repeat(40), head: bound.source.revision };
  const labels = replayImpact(bound, query, undefined, revision);
  const pilot = pilotImpact(bound, query, undefined, revision, cutoff);
  expect(labels.source?.repositoryId).toBe("payouts");
  expect(pilot).toMatchObject({ source: bound.source, revision });
  expect(pilotImpact(bound, query, pilot, revision, cutoff)).toMatchObject({
    source: bound.source, revision, links: { total: 111 }, benchmark: { cases: 124 },
  });
  expect(benchmarkImpact(bound, query, labels, revision)).toMatchObject({
    source: bound.source, revision, links: { total: 111 }, benchmark: { cases: 124 },
  });
  const wrong = ranking.bindImpactGraph(data, "other-payouts", bound.source.revision);
  for (const run of [
    (input: ranking.ImpactGraph, git: typeof revision) => replayImpact(input, query, labels, git),
    (input: ranking.ImpactGraph, git: typeof revision) => datedReplayImpact(input, query, cutoff, undefined, git),
    (input: ranking.ImpactGraph, git: typeof revision) => pilotImpact(input, query, pilot, git, cutoff),
    (input: ranking.ImpactGraph, git: typeof revision) => benchmarkImpact(input, query, labels, git),
    (input: ranking.ImpactGraph, git: typeof revision) => datedBenchmarkImpact(input, query, cutoff, labels, git),
  ]) {
    expect(() => run(wrong, revision)).toThrow(/request source does not match/);
    expect(() => run(bound, { ...revision, head: revision.base })).toThrow(/match the Git head/);
  }
  expect(() => replayImpact(bound, query, { ...labels, source: wrong.source }, revision)).toThrow(/same graph and change/);
  expect(() => pilotImpact(bound, query, { ...pilot, source: wrong.source }, revision, cutoff)).toThrow(/same graph, change and predictions/);
});

it("freezes the ordered historical selection and grades each later defect separately from test relevance", () => {
  const { data, bound, query } = payoutFixture();
  const template = datedReplayImpact(bound, query, cutoff);
  const ids = data.nodes.map(({ id }) => id);
  const snapshot = createHash("sha256").update(JSON.stringify([
    data, query.requirements, null, query.changedNodeIds, null, null, cutoff, ids.slice(0, 112), ids.slice(112, 122), bound.source,
  ])).digest("hex");
  expect(template).toEqual({ snapshot, source: bound.source, asOf: cutoff, relevant: [], irrelevant: [], laterDefects: [] });
  const laterDefects = [
    { id: "SPW-201", reportedAt, reproducers: ["121", "111"] },
    { id: "SPW-202", reportedAt, reproducers: ["121"] },
    { id: "SPW-203", reportedAt, reproducers: ["122", "123"] },
    { id: "SPW-204", reportedAt, reproducers: [] },
    { id: "SPW-205", reportedAt, reproducers: null },
  ];
  const review = { ...template, laterDefects };
  const { laterDefects: graded, ...performance } = datedReplayImpact(bound, { ...query, page: 4 }, cutoff, review);
  expect(graded).toEqual({
    total: 5, mapped: 1, suggested: 0, tied: 2, missed: 0, missingTest: 1, unknown: 1,
    results: [
      { id: "SPW-201", status: "mapped" }, { id: "SPW-202", status: "tied" }, { id: "SPW-203", status: "tied" },
      { id: "SPW-204", status: "missing-test" }, { id: "SPW-205", status: "unknown" },
    ],
  });
  expect(performance).toMatchObject({
    snapshot, asOf: cutoff,
    shortlist: { total: 122, found: 0, irrelevant: 0, unreviewed: 122, precision: null, recall: null },
  });
  expect(performance).not.toHaveProperty("missingTests");
  const empty = datedReplayImpact(bound, query, cutoff, template);
  expect(empty).toEqual({ ...performance, laterDefects: {
    total: 0, mapped: 0, suggested: 0, tied: 0, missed: 0, missingTest: 0, unknown: 0, results: [],
  } });
});

it("grades the documented dated checkout example through replay and benchmark", () => {
  const form = path.join(__dirname, "example/later-defect-labels.json");
  const args = [...input, "--as-of", cutoff];
  const report = JSON.parse(run([...args, "--replay", form]));
  expect(report).toMatchObject({
    asOf: cutoff,
    laterDefects: {
      total: 3, mapped: 1, suggested: 0, missed: 0, missingTest: 1, unknown: 1,
      results: [
        { id: "SHOP-301", status: "mapped" }, { id: "SHOP-305", status: "missing-test" }, { id: "SHOP-309", status: "unknown" },
      ],
    },
    shortlist: { found: 2, irrelevant: 1 },
  });
  const { benchmark, ...replayed } = JSON.parse(run([...args, "--benchmark", form]));
  expect(replayed).toEqual(report);
  expect(benchmark).toMatchObject({ cases: 3, reviewDurationMs: null, falseChangeWarningCount: null });
});

it("reuses one validated checkout index for distinct replays without sharing report state", () => {
  const bound = ranking.bindImpactGraph(structuredClone(graph), "checkout", "a".repeat(40));
  const revision = { base: "b".repeat(40), head: bound.source.revision };
  const visa = "scenario:checkout.feature:7";
  const refund = "scenario:checkout.feature:9";
  const query = {
    ...request,
    source: { ...bound.source },
    requirements: [{ id: "REFUND-1", text: "Refund", linked: [refund] }],
  };
  const historical = datedReplayImpact(bound, query, cutoff, undefined, revision);
  const reviewed = { ...historical, relevant: [visa, refund], laterDefects: [
    { id: "SHOP-301", reportedAt, reproducers: [visa] },
  ] };
  const expected = datedReplayImpact(bound, query, cutoff, reviewed, revision);
  const serialized = vi.spyOn(storage, "serializeGraph");
  const indexed = vi.spyOn(graphRanking, "impactGraph");
  try {
    const replay = prepareImpactReplay(bound);
    const report = replay.datedReplay(query, cutoff, reviewed, revision);
    expect(report).toEqual(expected);
    expect(report).toMatchObject({
      links: { found: 1 }, mapped: { found: 2 },
      comparison: { links: { results: [{ id: refund, outcome: "relevant" }] } },
      laterDefects: { results: [{ id: "SHOP-301", status: "mapped" }] },
    });
    report.source!.repositoryId = "edited-report";
    if ("unresolved" in report) {report.unresolved!.missing = 100;}
    bound.graph.nodes[0]!.title = "Delete account";
    bound.graph.edges.length = 0;
    bound.source.repositoryId = "edited-input";
    query.requirements[0]!.linked = [visa];
    const next = replay.replay(query, undefined, revision);
    expect(next.snapshot).not.toBe(historical.snapshot);
    expect(replay.replay(query, { ...next, relevant: [visa], irrelevant: [refund] }, revision)).toMatchObject({
      source: { repositoryId: "checkout" }, unresolved: expected.unresolved,
      comparison: {
        links: { results: [{ id: visa, outcome: "relevant" }] },
        changedPaths: { results: [
          { id: visa, outcome: "relevant" }, { id: "scenario:checkout.feature:8", outcome: "unreviewed" },
        ] },
      },
    });
    expect(() => replay.datedReplay(query, cutoff, reviewed, revision)).toThrow(/same graph and change/);
    expect(() => replay.datedReplay({ ...query, source: bound.source }, cutoff, undefined, revision)).toThrow(/request source does not match/);
    expect(() => replay.datedReplay({ requirements: query.requirements }, cutoff, undefined, revision)).toThrow(/original bound graph/);
    expect(() => replay.datedReplay(query, cutoff, undefined, { ...revision, head: revision.base })).toThrow(/match the Git head/);
    expect(() => replay.replay({ ...query, changedNodeIds: ["absent"] })).toThrow(/Unknown node ID/);
    expect(indexed).toHaveBeenCalledTimes(1);
    expect(serialized).toHaveBeenCalledTimes(1);
  } finally {
    indexed.mockRestore();
    serialized.mockRestore();
  }
  const changed = { ...graph, nodes: graph.nodes.map((node, i) => i === 0 ? { ...node, title: "Delete account" } : node) };
  expect(() => prepareImpactReplay({ graph: changed, source: query.source })).toThrow(/content does not match/);
  const unbound = prepareImpactReplay(graph);
  expect(unbound.replay(request, labels).snapshot).toBe(labels.snapshot);
  expect(unbound.datedReplay(request, cutoff, datedLabels).snapshot).toBe(datedLabels.snapshot);
  expect(() => unbound.datedReplay(request, cutoff, undefined, revision)).toThrow(/Use --bind-graph/);
});

it("checks the bound fingerprint against the captured graph when a title getter changes", () => {
  const bound = ranking.bindImpactGraph(structuredClone(graph), "checkout", "a".repeat(40));
  const visa = bound.graph.nodes[0]!;
  const title = visa.title;
  let reads = 0;
  Object.defineProperty(visa, "title", {
    enumerable: true,
    get: () => ++reads === 2 ? title : "Delete account",
  });
  expect(() => prepareImpactReplay(bound)).toThrow(/content does not match/);
});

it("rejects stale and mixed replay forms and requires canonical timestamps", () => {
  const template = datedReplayImpact(graph, request, cutoff);
  for (const invalid of [
    { ...template, asOf: reportedAt }, { ...template, missingTests: [] }, { ...template, snapshot: labels.snapshot }, labels,
  ]) {
    expect(() => datedReplayImpact(graph, request, cutoff, invalid)).toThrow(/same graph and change/);
  }
  const reordered = { ...graph, nodes: [...graph.nodes].reverse() };
  expect(() => datedReplayImpact(reordered, request, cutoff, template)).toThrow(/same graph and change/);
  expect(() => datedReplayImpact(graph, { ...request, changes: [] }, cutoff, template)).toThrow(/same graph and change/);
  expect(() => datedReplayImpact(graph, request, cutoff, template, {
    base: "a".repeat(40), head: "b".repeat(40),
  })).toThrow(/Use --bind-graph/);
  expect(() => datedReplayImpact(graph, request, reportedAt, template)).toThrow(/same graph and change/);
  expect(() => replayImpact(graph, request, template)).toThrow(/same graph and change/);
  for (const invalid of ["2026-12-01T12:00:00Z", "2026-12-01T12:00:00+00:00", "2026-02-30T12:00:00.000Z",
    "2026-99-01T12:00:00.000Z"]) {
    expect(() => run([...input, "--as-of", invalid, "--replay"])).toThrow(/Expected --as-of in UTC/);
  }
  for (const args of [
    ["--as-of"], ["--as-of", "", "--replay"], ["--as-of", cutoff], ["--replay", "--as-of", cutoff],
  ]) {
    expect(() => run([...input, ...args])).toThrow(/Usage/);
  }
});

it("validates later defect chronology, IDs, scope and combined reproducer limits", () => {
  const template = datedReplayImpact(graph, request, cutoff);
  const visa = labels.relevant[0]!;
  const defect = { id: "SPW-201", reportedAt, reproducers: [visa] };
  const grade = (laterDefects: unknown, irrelevant: string[] = []) =>
    datedReplayImpact(graph, request, cutoff, { ...template, laterDefects, irrelevant });
  for (const time of [cutoff, "2026-11-30T12:00:00.000Z", "2026-12-02T12:00:00Z"]) {
    expect(() => grade([{ ...defect, reportedAt: time }])).toThrow(/defect report time after the replay cutoff/);
  }
  for (const invalid of [{ ...defect, id: "bad id" }, { ...defect, id: 1 }]) {
    expect(() => grade([invalid])).toThrow(/unique later defect IDs/);
  }
  expect(() => grade([defect, defect])).toThrow(/unique later defect IDs/);
  expect(() => grade([{ ...defect, description: "Later issue details" }])).toThrow(/id, reportedAt and reproducers/);
  expect(() => grade([null])).toThrow(/id, reportedAt and reproducers/);
  for (const reproducers of [["unknown case"], [graph.nodes[1]!.id], [1]]) {
    expect(() => grade([{ ...defect, reproducers }])).toThrow(/unique labels/);
  }
  expect(() => grade([{ ...defect, reproducers: [visa, visa] }])).toThrow(/Duplicate review label/);
  expect(() => grade([defect], [visa])).toThrow(/unique labels/);
  expect(() => grade([{ ...defect, reproducers: visa }])).toThrow(/size-limited array or null/);
  expect(() => grade(null)).toThrow(/laterDefects array/);
  expect(() => grade(Array(50001).fill(defect))).toThrow(/laterDefects array/);
  const overBudget = Array.from({ length: 25001 }, (_row, i) => ({
    ...defect, id: String(i), reproducers: labels.relevant,
  }));
  expect(() => grade(overBudget)).toThrow(/size-limited array or null/);
});

it("adds scores across criteria and reports a glossary hit within the tie at the fused cutoff", () => {
  const titles = [...Array<string>(10).fill("Payout"), "Payout Balance", "Refund", ...Array<string>(12).fill("Other")];
  const data: MapGraph = {
    ...graph, edges: [], nodes: titles.map((title, i) => ({
      id: String(i), title, file: "test.feature", line: i + 1, type: "Scenario",
    })),
  };
  const requirements = ["Payout", "Balance", "Reimbursement"].map((text, i) => ({ id: String(i), text }));
  const query = { requirements, synonyms: request.synonyms };
  const { snapshot } = replayImpact(data, query);
  const missed = data.nodes.slice(12).map(({ id }) => id);
  const review = { snapshot, relevant: ["10", "11", ...missed], irrelevant: ["0"], missingTests: [] };
  const comparison = replayImpact(data, query, review).comparison;
  expect(comparison?.titles.results[0]).toEqual({ id: "10", outcome: "relevant" });
  expect(comparison?.combined).toMatchObject({
    found: 1, irrelevant: 1, unreviewed: 8, missed: 13, missedIds: ["11", ...missed.slice(0, 9)], tie: { size: 11, taken: 9 },
  });
  expect(comparison?.glossary).toMatchObject({
    found: 1, missed: 13, missedIds: ["10", ...missed.slice(0, 9)],
    results: [{ id: "11", outcome: "relevant" }],
  });
  const reversed = replayImpact(data, query, { ...review, relevant: ["0"], irrelevant: review.relevant }).comparison;
  expect(reversed?.combined.results.map(({ id }) => id)).toEqual(comparison?.combined.results.map(({ id }) => id));
});

it("reports split tie groups and label coverage independently of graph order", () => {
  const cutoffNodes: MapGraph["nodes"] = Array.from({ length: 13 }, (_, i) => ({
    id: `case-${String(i).padStart(2, "0")}`, title: "Card payment", file: "payment.feature", line: i + 2, type: "Scenario",
  }));
  cutoffNodes.push({ id: "definite", title: "Card payment card payment", file: "payment.feature", line: 15, type: "Scenario" });
  cutoffNodes.push({ id: "outside", title: "Revoke credentials", file: "payment.feature", line: 16, type: "Scenario" });
  const score = (nodes: MapGraph["nodes"]) => {
    const data: MapGraph = { schemaVersion: 1, scope: "full", nodes, edges: [] };
    const requirements = [{ id: "criterion", before: "Card payment", after: null }];
    const query = { requirements };
    const template = replayImpact(data, query);
    const report = replayImpact(data, query, { ...template, relevant: ["case-01"], irrelevant: ["outside"] });
    const dateTemplate = datedReplayImpact(data, query, cutoff);
    const dated = datedReplayImpact(data, query, cutoff, {
      ...dateTemplate, relevant: ["case-01"], irrelevant: [], laterDefects: [
        { id: "CASE-1", reportedAt, reproducers: ["case-01"] },
        { id: "CASE-2", reportedAt, reproducers: ["case-12"] },
        { id: "CASE-3", reportedAt, reproducers: ["case-01", "definite"] },
        { id: "CASE-4", reportedAt, reproducers: ["outside"] },
      ],
    });
    expect(report).toMatchObject({ labels: { cases: 15, relevant: 1, irrelevant: 1, unreviewed: 13 },
      comparison: {
        bm25: { tie: { size: 13, taken: 9 }, additional: { tie: { size: 13, taken: 9 } } },
        bm25f: { tie: { size: 13, taken: 9 }, additional: { tie: { size: 13, taken: 9 } } },
      },
    });
    expect(dated).toMatchObject({ labels: { cases: 15, relevant: 1, irrelevant: 0, unreviewed: 14 }, suggestions: { tie: { size: 13, taken: 9 } },
      laterDefects: { tied: 2, suggested: 1, missed: 1, results: [
        { id: "CASE-1", status: "tied" }, { id: "CASE-2", status: "tied" },
        { id: "CASE-3", status: "suggested" }, { id: "CASE-4", status: "missed" },
      ] },
    });
    return { comparisons: report.comparison, laterDefects: dated.laterDefects };
  };
  expect(score(cutoffNodes)).toEqual(score([...cutoffNodes].reverse()));
});

it("reports omitted callers and explicit links beyond the unranked comparison windows", () => {
  const { data, bound, query } = payoutFixture();
  const linked = data.nodes.slice(0, 11).map(({ id }) => id);
  const changedNodeIds = data.nodes.slice(0, 13).map(({ id }) => id);
  const input = { ...query, changedNodeIds, requirements: [{ id: "criteria", text: "checkout", linked }] };
  const form = replayImpact(bound, input);
  expect(replayImpact(bound, input, form)).toMatchObject({
    links: { total: 11 }, mapped: { total: 13 },
    comparison: { links: { total: 10, omitted: 1 }, changedPaths: { total: 10, omitted: 3 } },
  });
});

it("rejects stale IDs, different source pairs or revisions, conflicting labels and unknown outcomes", () => {
  const replaced = structuredClone(graph);
  replaced.nodes[0]!.title = "Unrelated example at the same line";
  expect(() => replayImpact(replaced, request, labels)).toThrow(/same graph/);
  expect(() => replayImpact(graph, { ...request, changes: [] }, labels)).toThrow(/same graph/);
  expect(() => replayImpact(graph, request, labels, { base: "a", head: "b" })).toThrow(/same graph/);
  for (const invalid of [
    null, { ...labels, extra: true }, { ...labels, irrelevant: labels.relevant },
    { ...labels, relevant: ["missing"] }, { ...labels, relevant: [graph.nodes[1]!.id] },
    { ...labels, missingTests: ["private text"] }, { ...labels, missingTests: ["A", "A"] },
    { ...labels, relevant: "bad" }, { ...labels, irrelevant: Array(50001).fill("x") },
  ]) {
    expect(() => replayImpact(graph, request, invalid)).toThrow();
  }
});
