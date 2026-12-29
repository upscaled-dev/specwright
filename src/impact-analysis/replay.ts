import { createHash, type Hash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isScenario } from "../framework-map/browser";
import type { MapGraph } from "../webview/framework-map-protocol";
import { exact, record } from "../webview/protocol-validation";
import { sourceWarningRules } from "./changes";
import { prepareImpactRanking, rankImpact, type ImpactRequest } from "./index";
import { constraintGroups, maxObservationBytes, utcTimestamp } from "./input";
import { rankOrder, rankWindow, sourceOrder } from "./rank";
import { sameImpactSource, type ImpactGraph, type ImpactRevision } from "./snapshot";

const replayLimit = 10;
const maxReviewIds = 50000;
const defectId = /^[\w.:-]{1,100}$/;

function uniqueIds(value: unknown, allowed: (id: string) => boolean): Set<string> {
  if (!Array.isArray(value) || value.length > maxReviewIds) {throw new Error("Expected unique labels for this snapshot.");}
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || !allowed(id)) {throw new Error("Expected unique labels for this snapshot.");}
    if (ids.has(id)) {throw new Error("Duplicate review label.");}
    ids.add(id);
  }
  return ids;
}

export function replayCutoff(asOf: string): number {
  const timestamp = utcTimestamp(asOf);
  if (timestamp === undefined) {throw new Error("Expected --as-of in UTC as YYYY-MM-DDTHH:mm:ss.sssZ.");}
  return timestamp;
}

function gradeLaterDefects(
  value: unknown, cutoff: number, allowed: (id: string) => boolean, mappedIds: string[], suggestionIds: string[], tiedIds: Set<string>,
) {
  if (!Array.isArray(value) || value.length > maxReviewIds) {throw new Error("Expected a size-limited laterDefects array.");}
  const defectIds = new Set<string>();
  const mapped = new Set(mappedIds);
  const suggestions = new Set(suggestionIds);
  const counts = { mapped: 0, suggested: 0, tied: 0, missed: 0, "missing-test": 0, unknown: 0 };
  const results: { id: string; status: keyof typeof counts }[] = [];
  let remaining = maxReviewIds;

  function statusFor(reproducers: unknown) {
    if (reproducers === null) {return "unknown";}
    if (!Array.isArray(reproducers) || reproducers.length > remaining) {
      throw new Error("Expected a size-limited array or null for defect reproducers.");
    }
    remaining -= reproducers.length;
    const existing = uniqueIds(reproducers, allowed);
    if (!existing.size) {return "missing-test";}
    let suggested = false;
    let tied = false;
    for (const test of existing) {
      if (mapped.has(test)) {return "mapped";}
      if (tiedIds.has(test)) {tied = true;}
      else if (suggestions.has(test)) {suggested = true;}
    }
    return suggested ? "suggested" : tied ? "tied" : "missed";
  }

  for (const defect of value) {
    if (!record(defect) || !exact(defect, ["id", "reportedAt", "reproducers"])) {
      throw new Error("Expected a later defect with id, reportedAt and reproducers.");
    }
    const { id, reportedAt, reproducers } = defect;
    if (typeof id !== "string" || !defectId.test(id) || defectIds.has(id)) {throw new Error("Expected unique later defect IDs.");}
    defectIds.add(id);
    const timestamp = utcTimestamp(reportedAt);
    if (timestamp === undefined || timestamp <= cutoff) {
      throw new Error("Expected a canonical UTC defect report time after the replay cutoff.");
    }
    const status = statusFor(reproducers);
    counts[status]++;
    results.push({ id, status });
  }
  const { "missing-test": missingTest, unknown, ...tested } = counts;
  return { total: results.length, ...tested, missingTest, unknown, results };
}

function replayTimeframe(asOf?: string) {
  return asOf === undefined ? undefined : { asOf, cutoff: replayCutoff(asOf) };
}

function mapHashPrefix(graph: MapGraph) {
  // Preserve the bytes of the compact snapshot array, starting with the map.
  return createHash("sha256").update(`[${JSON.stringify(graph)},`);
}

function prepareReplay(
  ranking: ReturnType<typeof rankImpact>, request: ImpactRequest, revision: ImpactRevision | undefined,
  timeframe: ReturnType<typeof replayTimeframe>, prefix?: Hash,
) {
  const { graph } = ranking;
  const source = ranking.source && { ...ranking.source };
  const { requirements, changes, changedNodeIds, synonyms, constraints } = request;
  const mapped = ranking.candidates.filter(row => row.mapped);
  const ids = (rows: typeof ranking.candidates) => rows.map(({ node }) => node.id);
  const positions = new Map(ranking.candidates.flatMap(({ node, mapped }) => {
    const rank = ranking.positions?.get(node);
    return !mapped && rank !== undefined ? [[node, rank] as const] : [];
  }));
  const suggestions = rankWindow(rankOrder(positions), replayLimit);
  const tiedIds = new Set(suggestions.tied?.map(({ id }) => id));
  const linkedIds = ids(mapped.filter(row => row.linked.length));
  const mappedIds = ids(mapped);
  const suggestionIds = suggestions.selected.map(({ id }) => id);
  const dated = timeframe ? [timeframe.asOf, mappedIds, suggestionIds] : [];
  const tail = JSON.stringify([
    requirements, changes, changedNodeIds, synonyms, revision, ...dated, ...(source ? [source] : []),
    ...(constraints ? [constraintGroups.map((group) => constraints[group])] : []),
  ]);
  const snapshot = (prefix?.copy() ?? mapHashPrefix(graph)).update(tail.slice(1)).digest("hex");
  let methods: ReturnType<typeof ranking.comparison> | undefined;
  return {
    graph, source, timeframe, revision: revision && { ...revision }, ranking, snapshot,
    linkedIds, mappedIds, suggestionIds, tiedIds, suggestionTie: suggestions.tie,
    comparisons: () => methods ??= ranking.comparison(replayLimit),
  };
}

function prepareSingleReplay(input: ImpactGraph, request: ImpactRequest, revision?: ImpactRevision, asOf?: string) {
  const timeframe = replayTimeframe(asOf);
  return prepareReplay(rankImpact(input, request, revision, timeframe !== undefined), request, revision, timeframe);
}

/** Rank once, before consulting later outcomes. Keep every mapped caller regardless of the display page. */
function evaluateReplay(prepared: ReturnType<typeof prepareReplay>, labels?: unknown) {
  const { graph, source, timeframe, revision, ranking, snapshot, linkedIds, mappedIds,
    suggestionIds, tiedIds, suggestionTie, comparisons } = prepared;
  const { warnings, unresolved, unresolvedCalls, sourceWarnings, warningEvidence, unresolvedChangedFiles } = ranking;
  if (labels === undefined) {
    const laterDefects = timeframe ? [] : undefined;
    return { snapshot, source, relevant: [], irrelevant: [], missingTests: [], laterDefects };
  }
  const keys = ["snapshot", "relevant", "irrelevant", ...(timeframe ? ["asOf", "laterDefects"] : ["missingTests"]),
    ...(source ? ["source"] : [])];
  if (!record(labels) || !exact(labels, keys) || labels["snapshot"] !== snapshot || labels["asOf"] !== timeframe?.asOf
    || (source && !sameImpactSource(labels["source"], source))) {
    throw new Error("Expected review labels for the same graph and change.");
  }
  const cases = new Set(graph.nodes.filter(isScenario).map(node => node.id));
  const relevant = uniqueIds(labels["relevant"], id => cases.has(id));
  const irrelevant = uniqueIds(labels["irrelevant"], id => cases.has(id) && !relevant.has(id));
  const laterDefects = timeframe
    ? gradeLaterDefects(labels["laterDefects"], timeframe.cutoff, id => cases.has(id) && !irrelevant.has(id),
      mappedIds, suggestionIds, tiedIds)
    : undefined;
  const missingTests = timeframe ? 0 : uniqueIds(labels["missingTests"], id => defectId.test(id)).size;

  function outcome(id: string) {
    return relevant.has(id) ? "relevant" : irrelevant.has(id) ? "irrelevant" : "unreviewed";
  }

  function counts(ids: string[]) {
    let found = 0;
    let unwanted = 0;
    for (const id of ids) {
      const label = outcome(id);
      if (label === "relevant") {found++;}
      if (label === "irrelevant") {unwanted++;}
    }
    return { found, irrelevant: unwanted, unreviewed: ids.length - found - unwanted };
  }

  function measure(ids: string[], maxMisses = relevant.size) {
    const totals = counts(ids);
    const reviewed = totals.found + totals.irrelevant;
    const missed = relevant.size - totals.found;
    const present = new Set(ids);
    const missedIds: string[] = [];
    const limit = Math.min(missed, maxMisses);
    for (const id of relevant) {
      if (missedIds.length === limit) {break;}
      if (!present.has(id)) {missedIds.push(id);}
    }
    return {
      total: ids.length, ...totals, precision: reviewed ? totals.found / reviewed : null,
      recall: relevant.size ? totals.found / relevant.size : null,
      missed, missedIds,
    };
  }

  const results = (ids: string[]) => ids.map((id) => ({ id, outcome: outcome(id) }));
  const compare = (ids: string[]) => ({ ...measure(ids, replayLimit), results: results(ids) });
  type TextWindow = ReturnType<typeof comparisons>["bm25"];
  const compareText = ({ ids, additional, tie, additionalTie }: TextWindow) => ({
    ...compare(ids), ...(tie && { tie }),
    additional: { ...counts(additional), results: results(additional), ...(additionalTie && { tie: additionalTie }) },
  });

  const shortlist = measure([...mappedIds, ...suggestionIds]);
  const methods = comparisons();
  const fielded = methods.bm25f;
  function compareFields(fielded: NonNullable<typeof methods.bm25f>) {
    if (fielded.status === "unavailable") {return { status: fielded.status };}
    const { status, results, additional, tie, additionalTie } = fielded;
    const ids = (rows: typeof results) => rows.map(({ id }) => id);
    const reviewed = (rows: typeof results) => rows.map(({ id, evidence }) => ({ id, outcome: outcome(id), evidence }));
    return {
      status, ...measure(ids(results), replayLimit), results: reviewed(results), ...(tie && { tie }),
      additional: { ...counts(ids(additional)), results: reviewed(additional), ...(additionalTie && { tie: additionalTie }) },
    };
  }
  return {
    snapshot, source, revision, warnings: fielded?.status === "unavailable" ? [...warnings, fielded.warning] : warnings,
    unresolved: { ...unresolved }, unresolvedCalls: unresolvedCalls && { ...unresolvedCalls }, missingTests,
    labels: { cases: cases.size, relevant: relevant.size, irrelevant: irrelevant.size,
      unreviewed: cases.size - relevant.size - irrelevant.size },
    links: measure(linkedIds),
    mapped: measure(mappedIds), suggestions: { ...measure(suggestionIds), ...(suggestionTie && { tie: suggestionTie }) }, shortlist,
    missedIds: shortlist.missedIds,
    comparison: {
      links: { ...compare(methods.links.ids), omitted: methods.links.omitted },
      changedPaths: { ...compare(methods.changedPaths.ids), omitted: methods.changedPaths.omitted },
      titles: compareText(methods.titles),
      bm25: compareText(methods.bm25),
      ...(fielded && { bm25f: compareFields(fielded) }),
      glossary: compareText(methods.glossary),
      trigram: compareText(methods.trigram),
      graph: compareText(methods.graph),
      withoutOrder: compareText(methods.withoutOrder),
      combined: compareText(methods.combined),
      ...(methods.boolean && { boolean: methods.boolean.status === "unavailable" ? { status: methods.boolean.status }
        : { status: methods.boolean.status, ...compareText(methods.boolean) } }),
      ...(methods.phrase && methods.withoutPhrase && {
        phrase: compareText(methods.phrase), withoutPhrase: compareText(methods.withoutPhrase),
      }),
    },
    laterDefects,
    metrics: { sourceWarnings, warningEvidence, unresolvedChangedFiles, caseCount: cases.size },
  };
}

type ReplayEvaluation = ReturnType<typeof evaluateReplay>;
function publicReport<Replay extends ReplayEvaluation>(replay: Replay): Replay extends ReplayEvaluation
  ? Omit<Replay, "source" | "metrics" | "laterDefects"> & { source?: NonNullable<Replay["source"]> }
  : never;
// eslint-disable-next-line no-redeclare -- The overload keeps the blank and scored report types distinct.
function publicReport(replay: ReplayEvaluation) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Exclude internal benchmark and date metadata.
  const { source, metrics, laterDefects, ...report } = replay;
  return { ...report, ...(source && { source }) };
}

function datedReport<Report extends { snapshot: string; missingTests: unknown }, Defects>(
  report: Report, asOf: string, laterDefects: Defects | undefined,
) {
  if (laterDefects === undefined) {throw new Error("Expected a dated replay.");}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Dated replay reports later defects instead.
  const { snapshot, missingTests, ...results } = report;
  return { snapshot, asOf, ...results, laterDefects };
}

/** Capture one map for a series of independent replay requests. */
export function prepareImpactReplay(graph: ImpactGraph) {
  const prepared = prepareImpactRanking(graph);
  const prefix = mapHashPrefix(prepared.graph);
  return {
    replay(request: ImpactRequest, labels?: unknown, revision?: ImpactRevision) {
      return publicReport(evaluateReplay(prepareReplay(prepared.rank(request, revision), request, revision, undefined, prefix), labels));
    },
    datedReplay(request: ImpactRequest, asOf: string, labels?: unknown, revision?: ImpactRevision) {
      const timeframe = replayTimeframe(asOf);
      const ranking = prepared.rank(request, revision, timeframe !== undefined);
      const replay = evaluateReplay(prepareReplay(ranking, request, revision, timeframe, prefix), labels);
      return datedReport(publicReport(replay), asOf, replay.laterDefects);
    },
  };
}

export function replayImpact(graph: ImpactGraph, request: ImpactRequest, labels?: unknown, revision?: ImpactRevision) {
  return publicReport(evaluateReplay(prepareSingleReplay(graph, request, revision), labels));
}

export function datedReplayImpact(
  graph: ImpactGraph, request: ImpactRequest, asOf: string, labels?: unknown, revision?: ImpactRevision,
) {
  const replay = evaluateReplay(prepareSingleReplay(graph, request, revision, asOf), labels);
  return datedReport(publicReport(replay), asOf, replay.laterDefects);
}

type SourceEvidence = ReturnType<typeof rankImpact>["warningEvidence"];
type WarningThresholds = { minActionableFraction: number; maxMissed: number };

function warningOutcome(actionable: boolean | null | undefined) {
  switch (actionable) {
    case true: return "actionable";
    case false: return "false";
    case null: return "unknown";
    default: return "unreviewed";
  }
}

function observedThresholdsMet(thresholds: WarningThresholds | null, fraction: number | null, missed: number) {
  if (!thresholds) {return null;}
  if (missed > thresholds.maxMissed) {return false;}
  return fraction === null ? null : fraction >= thresholds.minActionableFraction;
}

function warningQuality(value: unknown, { emitted: sourceWarnings, changedFiles }: SourceEvidence) {
  const rules = sourceWarningRules.map(rule => ({
    rule, files: new Set<string>(), judgments: new Map<string, boolean | null>(), thresholds: null as WarningThresholds | null,
  }));
  const byRule = new Map<string, (typeof rules)[number]>(rules.map(row => [row.rule, row]));
  for (const { rule, file } of sourceWarnings) {
    byRule.get(rule)?.files.add(file);
  }
  if (value !== undefined) {
    if (!record(value) || Object.keys(value).some(key => key !== "judgments" && key !== "thresholds")
      || (value["judgments"] === undefined && value["thresholds"] === undefined)) {
      throw new Error("Expected warning review judgments or thresholds with known fields.");
    }
    const judgments = value["judgments"] === undefined ? [] : value["judgments"];
    if (!Array.isArray(judgments) || judgments.length > changedFiles.size * rules.length) {
      throw new Error("Expected warning judgments within the changed source scope.");
    }
    for (const entry of judgments) {
      if (!record(entry) || !exact(entry, ["rule", "file", "actionable"])) {
        throw new Error("Expected a warning judgment with rule, file and actionable.");
      }
      const { rule, file, actionable } = entry;
      const row = typeof rule === "string" ? byRule.get(rule) : undefined;
      if (!row || typeof file !== "string" || !changedFiles.has(file) || row.judgments.has(file)
        || (actionable !== null && typeof actionable !== "boolean")) {
        throw new Error("Expected a unique warning judgment for a known rule and changed source file.");
      }
      row.judgments.set(file, actionable);
    }
    const thresholds = value["thresholds"] === undefined ? [] : value["thresholds"];
    if (!Array.isArray(thresholds) || thresholds.length > rules.length) {
      throw new Error("Expected thresholds within the source warning rule set.");
    }
    for (const entry of thresholds) {
      if (!record(entry) || !exact(entry, ["rule", "minActionableFraction", "maxMissed"])) {
        throw new Error("Expected warning thresholds with rule, minActionableFraction and maxMissed.");
      }
      const { rule, minActionableFraction, maxMissed } = entry;
      const row = typeof rule === "string" ? byRule.get(rule) : undefined;
      if (!row || row.thresholds || typeof minActionableFraction !== "number" || !Number.isFinite(minActionableFraction)
        || minActionableFraction < 0 || minActionableFraction > 1
        || typeof maxMissed !== "number" || !Number.isSafeInteger(maxMissed) || maxMissed < 0) {
        throw new Error("Expected unique thresholds for a known source warning rule with a fraction from zero to one and a nonnegative integer.");
      }
      row.thresholds = { minActionableFraction, maxMissed };
    }
  }
  return {
    notifications: "disabled" as const,
    rules: rules.map(({ rule, files, judgments, thresholds }) => {
      const result = { actionable: 0, false: 0, unreviewed: 0, unknown: 0 };
      const emitted = [...files].sort().map(file => {
        const outcome = warningOutcome(judgments.get(file));
        result[outcome]++;
        return { file, outcome };
      });
      const missedFiles: string[] = [];
      const unknownFiles: string[] = [];
      for (const [file, actionable] of judgments) {
        if (actionable === null) {unknownFiles.push(file);}
        if (actionable === true && !files.has(file)) {missedFiles.push(file);}
      }
      const { actionable, false: falseWarnings, unreviewed, unknown } = result;
      const reviewed = actionable + falseWarnings;
      const actionableFraction = reviewed ? actionable / reviewed : null;
      const missed = missedFiles.length;
      return {
        rule, thresholds, meetsObservedThresholds: observedThresholdsMet(thresholds, actionableFraction, missed),
        actionable, falseWarnings, unreviewed, unknown, missed, actionableFraction,
        emitted, missedFiles: missedFiles.sort(), unknownFiles: unknownFiles.sort(),
      };
    }),
  };
}

function reviewObservations(value: unknown, snapshot: string, sourceWarnings: readonly string[], source: SourceEvidence) {
  if (value === undefined) {
    return { reviewDurationMs: null, falseChangeWarningCount: null, warningQuality: warningQuality(undefined, source) };
  }
  if (!record(value) || value["snapshot"] !== snapshot
    || Object.keys(value).some((key) => !["snapshot", "reviewDurationMs", "falseChangeWarnings", "warningReview"].includes(key))) {
    throw new Error("Expected benchmark observations for the same snapshot with known fields.");
  }
  const duration = value["reviewDurationMs"];
  const warnings = value["falseChangeWarnings"];
  const review = value["warningReview"];
  if (duration === undefined && warnings === undefined && review === undefined) {
    throw new Error("Expected at least one benchmark observation.");
  }
  if (warnings !== undefined && review !== undefined) {
    throw new Error("Choose either legacy false change warnings or a per-rule warning review.");
  }
  if (duration !== undefined && (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0)) {
    throw new Error("Expected a finite nonnegative review duration in milliseconds.");
  }
  const warningMessages = new Set(sourceWarnings);
  if (warnings !== undefined && (!Array.isArray(warnings) || warnings.length > sourceWarnings.length
    || !warnings.every((warning) => typeof warning === "string" && warningMessages.has(warning))
    || new Set(warnings).size !== warnings.length)) {
    throw new Error("Expected unique false change warnings from the source comparison.");
  }
  return {
    reviewDurationMs: duration ?? null, falseChangeWarningCount: warnings?.length ?? null,
    warningQuality: warningQuality(review, source),
  };
}

function finishBenchmark(graph: MapGraph, replay: ReturnType<typeof evaluateReplay>, start: number, observations?: unknown) {
  const replayMs = performance.now() - start;
  const peakRssKiB = process.resourceUsage().maxRSS;
  if (!replay.metrics) {throw new Error("Expected review labels for the benchmark.");}
  const { metrics } = replay;
  return {
    replay,
    benchmark: {
      nodes: graph.nodes.length, edges: graph.edges.length, cases: metrics.caseCount,
      nodeVersion: process.version, platform: process.platform, arch: process.arch, replayMs, peakRssKiB,
      unresolvedChangedFiles: metrics.unresolvedChangedFiles,
      ...reviewObservations(observations, replay.snapshot, metrics.sourceWarnings, metrics.warningEvidence),
    },
  };
}

function measureBenchmark(
  graph: ImpactGraph, request: ImpactRequest, labels: unknown, revision?: ImpactRevision, observations?: unknown, asOf?: string,
) {
  const start = performance.now();
  const prepared = prepareSingleReplay(graph, request, revision, asOf);
  return finishBenchmark(prepared.graph, evaluateReplay(prepared, labels), start, observations);
}

export function benchmarkImpact(
  graph: ImpactGraph, request: ImpactRequest, labels: unknown, revision?: ImpactRevision, observations?: unknown,
) {
  const { replay, benchmark } = measureBenchmark(graph, request, labels, revision, observations);
  return { ...publicReport(replay), benchmark };
}

export function datedBenchmarkImpact(
  graph: ImpactGraph, request: ImpactRequest, asOf: string, labels: unknown, revision?: ImpactRevision, observations?: unknown,
) {
  const { replay, benchmark } = measureBenchmark(graph, request, labels, revision, observations, asOf);
  return { ...datedReport(publicReport(replay), asOf, replay.laterDefects), benchmark };
}

function pilotTemplate(prepared: ReturnType<typeof prepareReplay>) {
  const { graph, source, timeframe, revision, snapshot, ranking, linkedIds, mappedIds, suggestionIds, comparisons } = prepared;
  const { warningEvidence, warnings, unresolved } = ranking;
  const prediction = createHash("sha256");
  for (const part of [
    snapshot, linkedIds, mappedIds, suggestionIds, comparisons(),
    warningEvidence.emitted.map(({ rule, file }) => [rule, file]), warnings, unresolved,
  ]) {
    prediction.update(JSON.stringify(part)).update("\n");
  }
  const cases = graph.nodes.filter(isScenario)
    .sort(sourceOrder)
    .map(({ id, type, title, file, line }) => ({ id, type, title, file, line, relevant: null }));
  return {
    snapshot, predictionFingerprint: prediction.digest("hex"),
    ...(source && { source }), ...(revision && { revision }), ...(timeframe && { asOf: timeframe.asOf }),
    cases, changedFiles: [...warningEvidence.changedFiles].sort(), warningRules: [...sourceWarningRules],
    reviewDurationMs: null, warningJudgments: [],
    ...(timeframe ? { laterDefects: [] } : { missingTests: [] }),
  };
}

function sameStrings(actual: unknown, expected: readonly string[]) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => actual[i] === item);
}

function sameRevision(actual: unknown, expected: ImpactRevision | undefined) {
  if (!expected) {return actual === undefined;}
  return record(actual) && exact(actual, ["base", "head"]) && actual["base"] === expected.base && actual["head"] === expected.head;
}

function pilotReview(form: unknown, template: ReturnType<typeof pilotTemplate>) {
  const warningRules = record(form) ? form["warningRules"] : undefined;
  if (!record(form) || !exact(form, Object.keys(template))
    || form["snapshot"] !== template.snapshot || form["predictionFingerprint"] !== template.predictionFingerprint
    || form["asOf"] !== template.asOf || !sameRevision(form["revision"], template.revision)
    || (template.source && !sameImpactSource(form["source"], template.source))
    || !sameStrings(form["changedFiles"], template.changedFiles) || !Array.isArray(warningRules) || !warningRules.length
    // A form saved before a rule was added lists the rules known at the time.
    || !sameStrings(warningRules, template.warningRules.filter(rule => warningRules.includes(rule)))) {
    throw new Error("Expected a pilot form for the same graph, change and predictions.");
  }
  const cases = form["cases"];
  if (!Array.isArray(cases) || cases.length !== template.cases.length) {throw new Error("Expected the original pilot cases.");}
  const relevant: string[] = [];
  const irrelevant: string[] = [];
  const identity = ["id", "type", "title", "file", "line"] as const;
  const keys = [...identity, "relevant"];
  for (const [i, expected] of template.cases.entries()) {
    const row: unknown = cases[i];
    if (!record(row) || !exact(row, keys) || identity.some(key => row[key] !== expected[key])) {
      throw new Error("Expected the original pilot cases in order.");
    }
    if (row["relevant"] === true) {relevant.push(expected.id);}
    else if (row["relevant"] === false) {irrelevant.push(expected.id);}
    else if (row["relevant"] !== null) {throw new Error("Expected true, false or null for pilot case relevance.");}
  }
  const duration = form["reviewDurationMs"];
  const judgments = form["warningJudgments"];
  if ((duration !== null && typeof duration !== "number") || !Array.isArray(judgments)) {
    throw new Error("Expected a pilot review duration or null and an array of warning judgments.");
  }
  const snapshot = template.snapshot;
  const labels = {
    snapshot, ...(template.source && { source: template.source }), relevant, irrelevant,
    ...(template.asOf === undefined ? { missingTests: form["missingTests"] }
      : { asOf: template.asOf, laterDefects: form["laterDefects"] }),
  };
  const observations = duration === null && !judgments.length ? undefined : {
    snapshot, ...(duration !== null && { reviewDurationMs: duration }),
    ...(judgments.length && { warningReview: { judgments } }),
  };
  if (observations && Buffer.byteLength(JSON.stringify(observations)) > maxObservationBytes) {
    throw new Error("Pilot observations exceed the benchmark input size limit.");
  }
  return { labels, observations };
}

export function pilotImpact(
  graph: ImpactGraph, request: ImpactRequest, form?: unknown, revision?: ImpactRevision, asOf?: string,
) {
  const start = performance.now();
  const prepared = prepareSingleReplay(graph, request, revision, asOf);
  const template = pilotTemplate(prepared);
  if (form === undefined) {return template;}
  const { labels, observations } = pilotReview(form, template);
  const { replay, benchmark } = finishBenchmark(prepared.graph, evaluateReplay(prepared, labels), start, observations);
  const report = publicReport(replay);
  return { ...(asOf === undefined ? report : datedReport(report, asOf, replay.laterDefects)), benchmark };
}
