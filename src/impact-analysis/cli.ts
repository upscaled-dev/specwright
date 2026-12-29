import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { graphJson, maxGraphBytes, tryGraphJson } from "../framework-map/storage";
import type { MapGraph } from "../webview/framework-map-protocol";
import { record } from "../webview/protocol-validation";
import { bm25fLimitWarning } from "./bm25f";
import { booleanLimitWarning } from "./boolean";
import { reviewHistory } from "./defect-history";
import { historyTarget, readHistory } from "./defect-input";
import { readProject } from "./project-input";
import { checkProjectRules, compareProjectRules } from "./project-comparison";
import { ProjectSearch } from "./project-search";
import { gitChanges } from "./git";
import { analyzeImpact, bindImpactGraph, reviewCallers, reviewExampleMoves, type ImpactGraph } from "./index";
import { reviewImports } from "./import-review";
import { impactRequest, maxObservationBytes, requirementSides, type ImpactRequest } from "./input";
import { benchmarkImpact, datedBenchmarkImpact, datedReplayImpact, pilotImpact, replayCutoff, replayImpact } from "./replay";
import { suggestionComparisonWarnings, unavailableSuggestions } from "./suggestion-comparison";
import { credentialWarning } from "./terms";
import { wordingBudgetWarning } from "./wording-groups";

function readJson(file: string, limit: number, csv = false): unknown {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {throw new Error();}
      if (stat.size > limit) {throw new RangeError();}
      const bytes = Buffer.alloc(stat.size + 1);
      let read = 0;
      while (read < bytes.length) {
        const count = readSync(fd, bytes, read, bytes.length - read, null);
        if (!count) {break;}
        read += count;
      }
      if (read !== stat.size) {throw new Error();}
      const text = new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, read));
      return csv ? text : JSON.parse(text);
    } finally {closeSync(fd);}
  } catch (error) {
    if (error instanceof RangeError) {throw new Error(`Input exceeds the ${limit} byte file size limit: ${file}`);}
    throw new Error(`Expected a readable, size-limited UTF-8 ${csv ? "CSV" : "JSON"} file: ${file}`);
  }
}

function tryFormattedReport(report: object) {
  return tryGraphJson(report) ?? tryGraphJson(report, 0);
}

function reportJson(...args: Parameters<typeof tryGraphJson>) {
  const text = tryGraphJson(...args);
  if (text === undefined) {
    throw new Error(`Report exceeds the ${maxGraphBytes} byte report size limit. Narrow the inputs and retry.`);
  }
  return text;
}

// A blank label form has no warnings field.
function blankFormJson(report: ReplayReport, { requirements = [] }: ImpactRequest) {
  for (const { label, text } of requirements.flatMap(requirementSides)) {
    const warning = credentialWarning(label, text);
    if (warning) {process.stderr.write(`${warning}\n`);}
  }
  return reportJson(report);
}

type ReplayReport = ReturnType<typeof replayImpact> | ReturnType<typeof datedReplayImpact> | ReturnType<typeof pilotImpact>;

function replayJson(report: ReplayReport, request: ImpactRequest) {
  if (!("warnings" in report)) {return blankFormJson(report, request);}
  const comparison = "comparison" in report ? report.comparison : undefined;
  if (!comparison) {return reportJson(report);}
  const text = tryGraphJson(report);
  if (text !== undefined) {return text;}
  const warnings = "warnings" in report ? report.warnings ?? [] : [];
  function checkBaseline() {
    const baseline = { ...comparison };
    delete baseline.bm25f;
    delete baseline.boolean;
    const primary = { ...report, comparison: baseline, warnings: warnings.filter(warning =>
      warning !== bm25fLimitWarning && warning !== booleanLimitWarning) };
    // Preserve the formatted baseline limit. Actual output includes metadata and has its own byte check.
    const metadata = new Set(["labels", "omitted", "tie", "tied"]);
    reportJson(primary, 2, (key, value) => (metadata.has(key) ? undefined : value));
  }
  if (comparison.boolean || !comparison.bm25f) {
    checkBaseline();
    const compact = tryGraphJson(report, 0);
    if (compact !== undefined) {return compact;}
  }

  const fielded = comparison.bm25f?.status === "available";
  const unavailable = { status: "unavailable" as const };
  const fieldWarnings = fielded ? [...warnings, "BM25F comparison exceeds the report size limit."] : warnings;
  const withoutFields = fielded ? {
    ...report,
    warnings: fieldWarnings,
    comparison: { ...comparison, bm25f: unavailable },
  } : report;
  if (fielded) {
    const fallback = tryGraphJson(withoutFields) ?? (comparison.boolean && tryGraphJson(withoutFields, 0));
    if (fallback !== undefined) {return fallback;}
  }

  // A baseline within the formatted limit may leave too little room for the warning and status.
  if (!comparison.boolean && comparison.bm25f) {checkBaseline();}
  const reduced = comparison.boolean?.status === "available" ? {
    ...report,
    warnings: [...fieldWarnings, "Boolean comparison exceeds the report size limit."],
    comparison: { ...comparison, ...(fielded && { bm25f: unavailable }), boolean: unavailable },
  } : withoutFields;
  return tryGraphJson(reduced, 0) ?? reportJson(reduced);
}

function compactReportWithWarning(report: object, warning: string): string {
  const compact = reportJson(report, 0);
  // The primary report can fill the entire output allowance.
  process.stderr.write(`${warning}\n`);
  return compact;
}

function impactJson(report: ReturnType<typeof analyzeImpact>) {
  const { wordingGroups } = report;
  if (!wordingGroups) {
    return (report.boolean && tryFormattedReport(report)) ?? reportJson(report);
  }
  const text = tryFormattedReport(report);
  if (text !== undefined) {return text;}

  const warning = wordingGroups.status === "unavailable" ? wordingBudgetWarning : "Wording grouping exceeds the report size limit.";
  const baseline = {
    ...report, wordingGroups: undefined,
    warnings: report.warnings.filter((message) => message !== wordingBudgetWarning),
    results: report.results.map((row) => ({ ...row, wordingGroup: undefined })),
  };
  if (wordingGroups.status === "available") {
    const fallback = tryGraphJson({ ...baseline, wordingGroups: { status: "unavailable" }, warnings: [...baseline.warnings, warning] }, 0);
    if (fallback !== undefined) {return fallback;}
  }

  return compactReportWithWarning(baseline, warning);
}

function importReviewJson(report: ReturnType<typeof analyzeImpact>, importReview: ReturnType<typeof reviewImports>) {
  const added = { ...report, importReview };
  const text = tryFormattedReport(added);
  if (text !== undefined) {return text;}
  const warning = "Import review exceeds the report size limit.";
  const fallback = tryGraphJson({ ...report, warnings: [...report.warnings, warning] }, 0);
  if (fallback !== undefined) {return fallback;}
  return compactReportWithWarning(report, warning);
}

function suggestionComparisonJson(
  report: ReturnType<typeof analyzeImpact>, comparison: NonNullable<ReturnType<typeof analyzeImpact>["suggestionComparison"]>,
) {
  const formatted = tryGraphJson(report);
  if (formatted !== undefined) {return formatted;}
  const reason = comparison.status === "unavailable" ? comparison.reason : "size";
  const warning = suggestionComparisonWarnings[reason];
  const baseline = {
    ...report,
    warnings: report.warnings.filter((message) => message !== warning),
  };
  delete baseline.suggestionComparison;
  const primary = impactJson(baseline);
  const compact = tryGraphJson(report, 0);
  if (compact !== undefined) {return compact;}
  const fallback = tryGraphJson({
    ...baseline, suggestionComparison: unavailableSuggestions(reason), warnings: [...baseline.warnings, warning],
  }, 0);
  if (fallback !== undefined) {return fallback;}
  process.stderr.write(`${warning}\n`);
  return primary;
}

export function run(args: string[]) {
  const [map, input, ...options] = args;
  if (map === "--bind-graph") {
    const [repositoryId, revision] = options;
    if (!input || !repositoryId || !revision || options.length !== 2) {
      throw new Error("Usage: node impact.cjs --bind-graph graph.json REPOSITORY_ID FULL_REVISION");
    }
    const bound = bindImpactGraph(readJson(input, maxGraphBytes) as MapGraph, repositoryId, revision);
    return tryGraphJson(bound) ?? graphJson(bound, 0);
  }
  if (map === "--review-moves") {
    const [after, request] = options;
    if (!input || !after || !request || options.length !== 2) {
      throw new Error("Usage: node impact.cjs --review-moves BEFORE_BOUND.json AFTER_BOUND.json REVIEW.json");
    }
    return reportJson(reviewExampleMoves(
      readJson(input, maxGraphBytes) as ImpactGraph,
      readJson(after, maxGraphBytes) as ImpactGraph,
      readJson(request, 8 * 1024 * 1024),
    ));
  }
  if (map === "--review-callers") {
    const [after, request] = options;
    if (!input || !after || !request || options.length !== 2) {
      throw new Error("Usage: node impact.cjs --review-callers BEFORE_BOUND.json|- AFTER_BOUND.json REVIEW.json");
    }
    return reportJson(reviewCallers(
      input === "-" ? undefined : readJson(input, maxGraphBytes) as ImpactGraph,
      readJson(after, maxGraphBytes) as ImpactGraph,
      readJson(request, 8 * 1024 * 1024),
    ));
  }
  if (map === "--history") {
    const flag = options.indexOf("--query");
    const query = flag < 0 ? undefined : options[flag + 1];
    const target = flag < 0 ? options : options.slice(0, flag);
    if (!input || target.length > 2 || (flag >= 0 && (!query?.trim() || flag + 2 !== options.length))) {
      throw new Error("Usage: node impact.cjs --history FILE [CASE [EXAMPLE]] [--query TEXT]");
    }
    const identity = target.length ? historyTarget(target[0], target[1]) : undefined;
    return reportJson(reviewHistory(readHistory(readJson(input, maxGraphBytes)), identity, query));
  }
  if (map === "--check") {
    const [key, first, second] = options;
    if (!input || !key || !first || !second || options.length !== 3) {
      throw new Error("Usage: node impact.cjs --check FILE ISSUE FIRST_CRITERION SECOND_CRITERION");
    }
    return reportJson(checkProjectRules(readProject(readJson(input, maxGraphBytes)), key, first, second));
  }
  if (map === "--compare") {
    const [after, key, criterion] = options;
    if (!input || !after || !key || !criterion || options.length !== 3) {
      throw new Error("Usage: node impact.cjs --compare BEFORE AFTER ISSUE CRITERION");
    }
    return reportJson(compareProjectRules(readProject(readJson(input, maxGraphBytes)),
      readProject(readJson(after, maxGraphBytes)), key, criterion));
  }
  if (map === "--search") {
    const [query, flag, site, project, capturedAt, page] = options;
    const csv = flag === "--csv";
    const number = csv ? page : flag;
    if (!input || !query || (csv ? !capturedAt || options.length > 6 : options.length > 2)
      || (number !== undefined && !/^[1-9]\d{0,4}$/.test(number))) {
      throw new Error("Usage: node impact.cjs --search FILE QUERY [--csv SITE PROJECT CAPTURED_AT] [PAGE]");
    }
    const data = readJson(input, maxGraphBytes, csv);
    const snapshot = readProject(csv ? { version: 1, site, project, capturedAt, complete: true, csv: data } : data);
    const result = new ProjectSearch(snapshot.issues).search(query, Number(number ?? 1));
    return reportJson({ scope: snapshot.scope, ...result });
  }
  const git = options[0] === "--git";
  const [, base, head] = git ? options.splice(0, 3) : [];
  const dated = options[0] === "--as-of";
  const [, asOf] = dated ? options.splice(0, 2) : [];
  const [flag, labels, observations] = options;
  const ordinaryModes = new Set(["--group-wording", "--review-imports", "--compare-suggestions"]);
  const validMode = options.some((option) => ordinaryModes.has(option)) ? !dated && options.length === 1
    : !options.length || ((flag === "--replay" || flag === "--pilot") && options.length <= 2 && labels !== "")
    || (flag === "--benchmark" && labels && options.length <= 3 && observations !== "");
  if (!map || !input || (git && (!base || !head)) || (dated && (!asOf || !flag)) || !validMode) {
    throw new Error("Usage: node impact.cjs graph.json request.json [--git BASE_COMMIT HEAD_COMMIT]"
      + " [--review-imports | --group-wording | --compare-suggestions | [--as-of YYYY-MM-DDTHH:mm:ss.sssZ] [--replay [labels.json] | --benchmark labels.json [observations.json] | --pilot [form.json]]]");
  }
  const graph = readJson(map, maxGraphBytes) as ImpactGraph;
  const request = readJson(input, 8 * 1024 * 1024);
  if (!record(request)) {throw new Error("Expected a JSON request object.");}
  if (base && head) {
    if ("changes" in request) {throw new Error("Choose either source pairs or Git revisions.");}
    request["changes"] = gitChanges(base, head, asOf === undefined ? undefined : replayCutoff(asOf));
  }
  const revision = base && head ? { base, head } : undefined;
  if (flag === "--pilot") {
    return replayJson(pilotImpact(graph, request, labels ? readJson(labels, maxGraphBytes) : undefined, revision, asOf), request);
  }
  if (flag === "--benchmark" && labels) {
    const review = readJson(labels, maxGraphBytes);
    const observed = observations ? readJson(observations, maxObservationBytes) : undefined;
    return replayJson(asOf === undefined
      ? benchmarkImpact(graph, request, review, revision, observed)
      : datedBenchmarkImpact(graph, request, asOf, review, revision, observed), request);
  }
  if (flag === "--replay") {
    const review = labels ? readJson(labels, maxGraphBytes) : undefined;
    return replayJson(asOf === undefined
      ? replayImpact(graph, request, review, revision)
      : datedReplayImpact(graph, request, asOf, review, revision), request);
  }
  const report = analyzeImpact(graph, request, revision, flag === "--compare-suggestions" ? "compare-suggestions" : flag === "--group-wording");
  if (flag === "--review-imports") {return importReviewJson(report, reviewImports(impactRequest(request).changes));}
  return report.suggestionComparison ? suggestionComparisonJson(report, report.suggestionComparison) : impactJson(report);
}

if (typeof require !== "undefined" && require.main === module) {
  // A reader such as head can close the pipe early. That is not a failure.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {if (error.code !== "EPIPE") {throw error;}});
  try {
    process.stdout.write(run(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Cannot analyze this change."}\n`);
    process.exitCode = 1;
  }
}
