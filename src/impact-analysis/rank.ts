import { isScenario } from "../framework-map/browser";
import { FrameworkRetrieval } from "../framework-map/retrieval";
import { CALL_GAP_FIELDS, MAP_TYPES, type MapGraph, type MapNode } from "../webview/framework-map-protocol";
import type { stepOrder, workflowOrder } from "./order";
import type { PhraseMatch } from "./phrases";
import type { TypoCorrection } from "./terms";

interface Seed {
  node: MapNode;
  terms: string[];
  score: number;
  correction?: TypoCorrection;
}

interface Route<Match extends Seed> {
  seed: Match;
  path: MapNode[];
}

export const contribution = (position?: number) => (position === undefined ? 0 : 1 / (60 + position));

// All scores are nonnegative. Tiny numerical differences must not cost a whole rank.
function tied(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-12 * Math.max(a, b);
}

export function ranks(scores: Map<MapNode, number>) {
  const ordered = [...scores].sort((a, b) => b[1] - a[1]);
  const result = new Map<MapNode, number>();
  let rank = 0;
  let highest: number | undefined;
  for (const [index, [node, score]] of ordered.entries()) {
    // Anchor each group at its highest score so a chain of near ties cannot drift.
    if (highest === undefined || !tied(highest, score)) {
      rank = index + 1;
      highest = score;
    }
    result.set(node, rank);
  }
  return result;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function sourceOrder(a: MapNode, b: MapNode): number {
  return compareText(a.file, b.file) || a.line - b.line || compareText(a.id, b.id);
}

export function rankOrder(positions: ReadonlyMap<MapNode, number>) {
  return [...positions].sort(([a, left], [b, right]) => left - right || sourceOrder(a, b));
}

export function rankWindow(ordered: ReturnType<typeof rankOrder>, limit: number) {
  const selected = ordered.slice(0, limit).map(([node]) => node);
  const position = ordered[limit - 1]?.[1];
  if (position === undefined || position !== ordered[limit]?.[1]) {return { selected };}
  let start = limit - 1;
  let end = limit + 1;
  while (ordered[start - 1]?.[1] === position) {start--;}
  while (ordered[end]?.[1] === position) {end++;}
  return { selected, tie: { size: end - start, taken: limit - start }, tied: ordered.slice(start, end).map(([node]) => node) };
}

// A validated full map has strict levels. Each reverse edge is visited once per pass.
export function impactGraph(graph: MapGraph) {
  const index = new FrameworkRetrieval(graph);
  const scenarios = graph.nodes.filter(isScenario);
  const order = [...MAP_TYPES].reverse().flatMap((type) => graph.nodes.filter((node) => node.type === type));
  const unresolved = { missing: 0, ambiguous: 0 };
  const incompleteBodies: MapNode[] = [];
  const counts = { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 0 };
  for (const node of graph.nodes) {
    const gaps = node.callGaps;
    if (gaps) {
      incompleteBodies.push(node);
      for (const field of CALL_GAP_FIELDS) {counts[field] += gaps[field];}
    }
    if (node.type !== "Step") {continue;}
    const count = index.forward.get(node.id)?.length ?? 0;
    if (!count) {unresolved.missing++;}
    if (count > 1) {unresolved.ambiguous++;}
  }
  function dependencies(node: MapNode) {
    const next = index.forward.get(node.id) ?? [];
    return node.type === "Step" && next.length !== 1 ? [] : next;
  }
  for (const [id, parents] of index.back) {
    index.back.set(id, parents.filter((parent) => parent.type !== "Step" || dependencies(parent).length === 1));
  }

  function callers<Match extends Seed>(seeds: Match[]) {
    const routes = new Map<MapNode, Route<Match>>();
    for (const seed of seeds) {routes.set(seed.node, { seed, path: [seed.node] });}
    for (const node of order) {
      const route = routes.get(node);
      if (!route) {continue;}
      for (const parent of index.back.get(node.id) ?? []) {
        const prior = routes.get(parent);
        if (prior) {
          const preferPrior = tied(prior.seed.score, route.seed.score)
            ? prior.path.length <= route.path.length + 1 : prior.seed.score > route.seed.score;
          if (preferPrior) {continue;}
        }
        routes.set(parent, { seed: route.seed, path: [parent, ...route.path] });
      }
    }
    return routes;
  }

  // Personalized PageRank with dangling mass returned to the restart distribution.
  // On this DAG the finite walk sum is exact after normalizing by its total mass.
  function pageRank(seeds: Seed[]) {
    const mass = new Map<MapNode, number>();
    for (const { node, score } of seeds) {mass.set(node, (mass.get(node) ?? 0) + score);}
    let total = 0;
    for (const node of order) {
      const weight = mass.get(node);
      if (!weight) {continue;}
      total += weight;
      const parents = index.back.get(node.id) ?? [];
      for (const parent of parents) {
        mass.set(parent, (mass.get(parent) ?? 0) + 0.85 * weight / parents.length);
      }
    }
    const result = new Map<MapNode, number>();
    for (const node of scenarios) {
      const value = mass.get(node);
      if (value) {result.set(node, value / total);}
    }
    return result;
  }

  function rank(hits: Record<"bm25" | "synonym" | "trigram", Seed[]>
    & { order?: ReturnType<typeof stepOrder>; workflow?: ReturnType<ReturnType<typeof workflowOrder>>; phrase?: PhraseMatch[] }) {
    const methods = ["bm25", "synonym", "trigram"] as const;
    const channels = methods.filter((method) => hits[method].length).map((method) => {
      const routes = callers(hits[method]);
      const scores = new Map<MapNode, number>();
      for (const scenario of scenarios) {
        const route = routes.get(scenario);
        if (route) {scores.set(scenario, route.seed.score);}
      }
      return { method, routes, positions: ranks(scores) };
    });
    const centrality = pageRank(methods.flatMap((method) => hits[method]));
    const positions = ranks(centrality);
    const phraseRoutes = hits.phrase?.length ? callers(hits.phrase) : undefined;
    const phrase = (node: MapNode) => (phraseRoutes?.has(node) ? contribution(1) : 0);
    function baseline(scenario: MapNode) {
      let score = contribution(positions.get(scenario));
      for (const channel of channels) {
        score += contribution(channel.positions.get(scenario));
      }
      return score;
    }
    const scores = new Map<MapNode, number>();
    const sequences = new Map<MapNode, MapNode[]>();
    const orderedWorkflows = new Set<MapNode>();
    const steps = (node: MapNode) => index.forward.get(node.id) ?? [];
    const withoutPhrase = (node: MapNode) => baseline(node)
      + (sequences.has(node) || orderedWorkflows.has(node) ? contribution(1) : 0);
    for (const scenario of positions.keys()) {
      const sequence = hits.order?.(scenario, steps(scenario));
      if (sequence) {sequences.set(scenario, sequence);}
      if (hits.workflow?.complete(scenario, steps(scenario))) {orderedWorkflows.add(scenario);}
      scores.set(scenario, withoutPhrase(scenario) + phrase(scenario));
    }
    for (const node of phraseRoutes?.keys() ?? []) {
      if (isScenario(node) && !scores.has(node)) {scores.set(node, contribution(1));}
    }
    function compare() {
      const titles = ranks(new Map(hits.bm25.filter(({ node }) => isScenario(node))
        .map(({ node, score }) => [node, score])));
      const forChannel = (method: typeof methods[number]) => {
        const channelPositions = channels.find((channel) => channel.method === method)?.positions;
        return (node: MapNode) => contribution(channelPositions?.get(node));
      };
      return {
        titles: (node: MapNode) => contribution(titles.get(node)),
        bm25: forChannel("bm25"),
        glossary: forChannel("synonym"),
        trigram: forChannel("trigram"),
        graph: (node: MapNode) => contribution(positions.get(node)),
        withoutOrder: (node: MapNode) => baseline(node) + phrase(node),
        combined: (node: MapNode) => scores.get(node) ?? 0,
        phrase, withoutPhrase,
      };
    }
    let comparison: ReturnType<typeof compare> | undefined;
    return {
      scores,
      comparisonScores: () => comparison ??= compare(),
      explain(scenario: MapNode) {
        const signals = channels.flatMap(({ method, routes, positions }) => {
          const route = routes.get(scenario);
          return route ? [{ method, rank: positions.get(scenario), terms: route.seed.terms, path: route.path,
            ...(route.seed.correction && { correction: route.seed.correction }) }] : [];
        });
        const exact = phraseRoutes?.get(scenario);
        const sequence = sequences.get(scenario);
        const workflow = positions.has(scenario) ? hits.workflow?.explain(scenario, steps(scenario)) : undefined;
        return {
          score: scores.get(scenario), pageRank: centrality.get(scenario), graphRank: positions.get(scenario),
          signals: exact ? [...signals, {
            method: "phrase" as const, rank: 1, terms: exact.seed.terms, tokenStart: exact.seed.tokenStart, path: exact.path,
          }] : signals,
          ...(sequence && { stepOrder: sequence }),
          ...(workflow && { workflow }),
        };
      },
    };
  }

  const callGaps = incompleteBodies.length ? { counts, nodes: incompleteBodies } : undefined;
  return { index, scenarios, unresolved, callGaps, dependencies, callers, rank };
}
