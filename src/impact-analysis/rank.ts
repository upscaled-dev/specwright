import { isScenario } from "../framework-map/browser";
import { FrameworkRetrieval } from "../framework-map/retrieval";
import { MAP_TYPES, type MapGraph, type MapNode } from "../webview/framework-map-protocol";
import type { stepOrder } from "./order";

interface Seed {
  node: MapNode;
  terms: string[];
  score: number;
}

interface Route {
  seed: Seed;
  path: MapNode[];
}

const contribution = (position?: number) => (position === undefined ? 0 : 1 / (60 + position));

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

// A validated full map has strict levels. Each reverse edge is visited once per pass.
export function impactGraph(graph: MapGraph) {
  const index = new FrameworkRetrieval(graph);
  const scenarios = graph.nodes.filter(isScenario);
  const order = [...MAP_TYPES].reverse().flatMap((type) => graph.nodes.filter((node) => node.type === type));
  const unresolved = { missing: 0, ambiguous: 0 };
  for (const step of graph.nodes) {
    if (step.type !== "Step") {continue;}
    const count = index.forward.get(step.id)?.length ?? 0;
    if (!count) {unresolved.missing++;}
    if (count > 1) {unresolved.ambiguous++;}
  }
  for (const [id, parents] of index.back) {
    index.back.set(id, parents.filter((parent) => parent.type !== "Step" || index.forward.get(parent.id)?.length === 1));
  }

  function callers(seeds: Seed[]) {
    const routes = new Map<MapNode, Route>();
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

  function rank(hits: Record<"bm25" | "synonym" | "trigram", Seed[]> & { order?: ReturnType<typeof stepOrder> }) {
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
    function withoutOrder(scenario: MapNode) {
      let score = contribution(positions.get(scenario));
      for (const channel of channels) {
        score += contribution(channel.positions.get(scenario));
      }
      return score;
    }
    const scores = new Map<MapNode, number>();
    const sequences = new Map<MapNode, MapNode[]>();
    for (const scenario of positions.keys()) {
      let score = withoutOrder(scenario);
      const sequence = hits.order?.(scenario, index.forward.get(scenario.id) ?? []);
      if (sequence) {
        sequences.set(scenario, sequence);
        score += contribution(1); // Every complete sequence ties for first in this channel.
      }
      scores.set(scenario, score);
    }
    return {
      scores,
      comparisonScores() {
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
          withoutOrder,
          combined: (node: MapNode) => scores.get(node) ?? 0,
        };
      },
      explain(scenario: MapNode) {
        const signals = channels.flatMap(({ method, routes, positions }) => {
          const route = routes.get(scenario);
          return route ? [{ method, rank: positions.get(scenario), terms: route.seed.terms, path: route.path }] : [];
        });
        const sequence = sequences.get(scenario);
        return {
          score: scores.get(scenario), pageRank: centrality.get(scenario), graphRank: positions.get(scenario),
          signals, ...(sequence && { stepOrder: sequence }),
        };
      },
    };
  }

  return { index, scenarios, unresolved, callers, rank };
}
