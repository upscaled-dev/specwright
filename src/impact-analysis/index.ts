import { isScenario } from "../framework-map/browser";
import type { MapNode } from "../webview/framework-map-protocol";
import { inspectSourceChanges } from "./changes";
import { impactRequest, type ImpactRequest } from "./input";
import { impactGraph, ranks } from "./rank";
import { resolveImpactGraph, type ImpactGraph, type ImpactRevision } from "./snapshot";
import { termSearch } from "./terms";

export type { ImpactRequest } from "./input";
export { bindImpactGraph, type ImpactGraph, type ImpactSource } from "./snapshot";
export { reviewExampleMoves } from "./example-moves";
export { reviewCallers } from "./caller-review";

export function rankImpact(input: ImpactGraph, request: ImpactRequest, revision?: ImpactRevision) {
  const { source: proof, requirements, synonyms, changedNodeIds, changes, page, pageSize } = impactRequest(request);
  const hasNodeIds = changedNodeIds.length > 0 || requirements.some(({ linked }) => linked?.length);
  const { graph, source } = resolveImpactGraph(input, proof, hasNodeIds, revision);
  const { index, scenarios, unresolved, callers, rank } = impactGraph(graph);
  const nodeFor = (id: string) => {
    const node = index.nodes.get(id);
    if (!node) {throw new Error("Unknown node ID in the impact graph.");}
    return node;
  };
  const { diff, warningEvidence } = inspectSourceChanges(index.nodes, changes);
  const warnings = [...diff.warnings];
  const changed = [...new Set([...changedNodeIds, ...diff.ids])].map(nodeFor);
  const routes = callers(changed.map((node) => ({ node, score: 1, terms: [] })));
  const search = requirements.length ? termSearch(index.titles, synonyms) : undefined;
  if (requirements.length && !search) {warnings.push("Title index limit reached. Text analysis is unavailable. Narrow the map and retry.");}
  const criteria = requirements.map(({ id, text, linked = [] }) => {
    const links = new Set(linked.map(nodeFor));
    for (const node of links) {
      if (!isScenario(node)) {throw new Error("Requirement links must point to a scenario or example.");}
    }
    const matches = search?.(text);
    if (matches?.limited) {warnings.push(`Skipped typo matching for ${id} because the request exceeded its comparison budget.`);}
    return { id, links, ranked: matches && rank(matches) };
  });

  const candidates = scenarios.flatMap((node) => {
    const linked = criteria.filter(({ links }) => links.has(node)).map(({ id }) => id);
    const score = criteria.reduce((sum, { ranked }) => sum + (ranked?.scores.get(node) ?? 0), 0);
    const path = routes.get(node)?.path;
    if (!path && !linked.length && !score) {return [];}
    return [{ node, linked, path, score, mapped: !!path || linked.length > 0 }];
  });
  if (criteria.length) {
    const positions = ranks(new Map(candidates.map(({ node, score }) => [node, score])));
    candidates.sort((a, b) => Number(b.mapped) - Number(a.mapped)
      || (positions.get(a.node) ?? 0) - (positions.get(b.node) ?? 0));
  }
  if (unresolved.ambiguous) {warnings.push("Ambiguous step links were excluded from all paths.");}
  if (unresolved.missing) {warnings.push("Steps with missing definitions have incomplete paths.");}

  function comparison(limit: number) {
    const links = new Set(criteria.flatMap(({ links }) => [...links]));
    const mapped = new Set(candidates.filter((row) => row.mapped).map(({ node }) => node));
    const text = criteria.flatMap(({ ranked }) => (ranked ? [ranked.comparisonScores()] : []));
    function first(nodes: MapNode[], eligible = (_node: MapNode) => true) {
      const ids: string[] = [];
      for (const node of nodes) {
        if (ids.length >= limit) {break;}
        if (eligible(node)) {ids.push(node.id);}
      }
      return ids;
    }

    function window(method: keyof (typeof text)[number]) {
      const scores = new Map<MapNode, number>();
      if (text.length) {
        for (const node of scenarios) {
          const score = text.reduce((total, criterion) => total + criterion[method](node), 0);
          if (score) {scores.set(node, score);}
        }
      }
      const positions = ranks(scores);
      const ordered = [...scores.keys()].sort((a, b) => (positions.get(a) ?? 0) - (positions.get(b) ?? 0));
      return { ids: first(ordered), additional: first(ordered, (node) => !mapped.has(node)) };
    }

    return {
      links: first(scenarios, (node) => links.has(node)),
      changedPaths: first(scenarios, (node) => routes.has(node)),
      titles: window("titles"),
      bm25: window("bm25"),
      glossary: window("glossary"),
      trigram: window("trigram"),
      graph: window("graph"),
      withoutOrder: window("withoutOrder"),
      combined: window("combined"),
    };
  }

  return {
    graph, source, candidates, criteria, changed, handlers: diff.handlers, warnings, unresolved, page, pageSize, comparison,
    sourceWarnings: diff.warnings, warningEvidence, unresolvedChangedFiles: diff.unresolvedChangedFiles,
  };
}

export function analyzeImpact(graph: ImpactGraph, request: ImpactRequest, revision?: ImpactRevision) {
  const { source, candidates, criteria, changed, handlers, warnings, unresolved, page, pageSize } = rankImpact(graph, request, revision);
  const start = (page - 1) * pageSize;
  const results = candidates.slice(start, start + pageSize).map(({ node, linked, path, score, mapped }) => ({
    scenario: node, linked, changePath: path, score, mapped,
    evidence: criteria.flatMap(({ id, ranked }) => (ranked?.scores.has(node) ? [{ id, ...ranked.explain(node) }] : [])),
  }));
  return {
    schemaVersion: 1, scope: "impact", ...(source && { source }), ...(revision && { revision }),
    changed, ...(handlers && { handlers }), warnings, unresolved,
    requirements: criteria.map(({ id, links, ranked }) => ({
      id, linked: links.size, textMatches: ranked?.scores.size ?? null,
      status: links.size ? "linked" : !ranked ? "unavailable" : ranked.scores.size ? "unlinked" : "no-match",
    })),
    total: candidates.length, mapped: candidates.filter((candidate) => candidate.mapped).length,
    page, pageSize, pages: Math.ceil(candidates.length / pageSize), results,
  };
}
