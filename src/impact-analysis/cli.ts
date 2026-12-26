import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { graphJson, maxGraphBytes } from "../framework-map/storage";
import type { MapGraph } from "../webview/framework-map-protocol";
import { record } from "../webview/protocol-validation";
import { reviewHistory } from "./defect-history";
import { historyTarget, readHistory } from "./defect-input";
import { readProject } from "./project-input";
import { checkProjectRules, compareProjectRules } from "./project-comparison";
import { ProjectSearch } from "./project-search";
import { gitChanges } from "./git";
import { analyzeImpact, bindImpactGraph, reviewCallers, reviewExampleMoves, type ImpactGraph } from "./index";
import { maxObservationBytes } from "./input";
import { benchmarkImpact, datedBenchmarkImpact, datedReplayImpact, pilotImpact, replayCutoff, replayImpact } from "./replay";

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
    if (error instanceof RangeError) {throw new Error(`Input exceeds the ${limit} byte file size limit.`);}
    throw new Error(csv ? "Expected a readable, size-limited UTF-8 CSV file." : "Expected a readable, size-limited UTF-8 JSON file.");
  }
}

export function run(args: string[]) {
  const [map, input, ...options] = args;
  if (map === "--bind-graph") {
    const [repositoryId, revision] = options;
    if (!input || !repositoryId || !revision || options.length !== 2) {
      throw new Error("Usage: node impact.cjs --bind-graph graph.json REPOSITORY_ID FULL_REVISION");
    }
    return graphJson(bindImpactGraph(readJson(input, maxGraphBytes) as MapGraph, repositoryId, revision));
  }
  if (map === "--review-moves") {
    const [after, request] = options;
    if (!input || !after || !request || options.length !== 2) {
      throw new Error("Usage: node impact.cjs --review-moves BEFORE_BOUND.json AFTER_BOUND.json REVIEW.json");
    }
    return graphJson(reviewExampleMoves(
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
    return graphJson(reviewCallers(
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
    return graphJson(reviewHistory(readHistory(readJson(input, maxGraphBytes)), identity, query));
  }
  if (map === "--check") {
    const [key, first, second] = options;
    if (!input || !key || !first || !second || options.length !== 3) {
      throw new Error("Usage: node impact.cjs --check FILE ISSUE FIRST_CRITERION SECOND_CRITERION");
    }
    return graphJson(checkProjectRules(readProject(readJson(input, maxGraphBytes)), key, first, second));
  }
  if (map === "--compare") {
    const [after, key, criterion] = options;
    if (!input || !after || !key || !criterion || options.length !== 3) {
      throw new Error("Usage: node impact.cjs --compare BEFORE AFTER ISSUE CRITERION");
    }
    return graphJson(compareProjectRules(readProject(readJson(input, maxGraphBytes)),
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
    return graphJson({ scope: snapshot.scope, ...result });
  }
  const git = options[0] === "--git";
  const [, base, head] = git ? options.splice(0, 3) : [];
  const dated = options[0] === "--as-of";
  const [, asOf] = dated ? options.splice(0, 2) : [];
  const [flag, labels, observations] = options;
  const validMode = !options.length || ((flag === "--replay" || flag === "--pilot") && options.length <= 2 && labels !== "")
    || (flag === "--benchmark" && labels && options.length <= 3 && observations !== "");
  if (!map || !input || (git && (!base || !head)) || (dated && (!asOf || !flag)) || !validMode) {
    throw new Error("Usage: node impact.cjs graph.json request.json [--git BASE_COMMIT HEAD_COMMIT]"
      + " [--as-of YYYY-MM-DDTHH:mm:ss.sssZ] [--replay [labels.json] | --benchmark labels.json [observations.json] | --pilot [form.json]]");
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
    return graphJson(pilotImpact(graph, request, labels ? readJson(labels, maxGraphBytes) : undefined, revision, asOf));
  }
  if (flag === "--benchmark" && labels) {
    const review = readJson(labels, maxGraphBytes);
    const observed = observations ? readJson(observations, maxObservationBytes) : undefined;
    return graphJson(asOf === undefined
      ? benchmarkImpact(graph, request, review, revision, observed)
      : datedBenchmarkImpact(graph, request, asOf, review, revision, observed));
  }
  if (flag === "--replay") {
    const review = labels ? readJson(labels, maxGraphBytes) : undefined;
    return graphJson(asOf === undefined
      ? replayImpact(graph, request, review, revision)
      : datedReplayImpact(graph, request, asOf, review, revision));
  }
  return graphJson(analyzeImpact(graph, request, revision));
}

if (typeof require !== "undefined" && require.main === module) {
  try {
    process.stdout.write(run(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Cannot analyze this change."}\n`);
    process.exitCode = 1;
  }
}
