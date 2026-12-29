import { isScenario } from "../framework-map/browser";
import { ranks } from "../framework-map/search";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { fieldComparison } from "./bm25f";
import { booleanFilter, booleanLimitWarning } from "./boolean";
import { inspectSourceChanges } from "./changes";
import { impactRequest, requirementSides, type ImpactRequest } from "./input";
import { phraseIndex } from "./phrases";
import { impactGraph, rankOrder, rankWindow, sourceOrder } from "./rank";
import { checkImpactSource, resolveImpactGraph, type ImpactGraph, type ImpactRevision, type ImpactSource } from "./snapshot";
import { compareSuggestions, suggestionComparisonWarnings, unavailableSuggestions } from "./suggestion-comparison";
import { credentialWarning, termSearch } from "./terms";
import { groupByWording, wordingBudgetWarning } from "./wording-groups";

export type { ImpactRequest } from "./input";
export { bindImpactGraph, type ImpactGraph, type ImpactSource } from "./snapshot";
export { reviewExampleMoves } from "./example-moves";
export { reviewCallers } from "./caller-review";

function referencesNodes({ changedNodeIds, requirements }: ReturnType<typeof impactRequest>) {
  return changedNodeIds.length > 0 || requirements.some(({ linked }) => linked?.length);
}

export function rankImpact(input: ImpactGraph, request: ImpactRequest, revision?: ImpactRevision, dated = false) {
  const parsed = impactRequest(request);
  const { graph, source } = resolveImpactGraph(input, parsed.source, referencesNodes(parsed), revision, dated);
  return rankIndexed(graph, source, impactGraph(graph), parsed);
}

/** The committed criterion scanner already resolved these exact graph IDs from local feature tags. */
export function rankDerivedCriterion(input: ImpactGraph, request: ImpactRequest, revision: ImpactRevision, linked: readonly string[]) {
  const parsed = impactRequest(request);
  const [criterion] = parsed.requirements;
  if (!criterion || parsed.requirements.length !== 1 || criterion.linked?.length) {
    throw new Error("Expected one locally resolved criterion.");
  }
  const { graph, source } = resolveImpactGraph(input, parsed.source, true, revision);
  return rankIndexed(graph, source, impactGraph(graph), { ...parsed, requirements: [{ ...criterion, linked: [...linked] }] });
}

export function prepareImpactRanking(input: ImpactGraph) {
  const { graph, source } = resolveImpactGraph(structuredClone(input), undefined, false);
  for (const node of graph.nodes) {
    Object.freeze(node.caseIdentity);
    Object.freeze(node.callGaps);
    Object.freeze(node);
  }
  for (const edge of graph.edges) {Object.freeze(edge);}
  Object.freeze(graph.nodes);
  Object.freeze(graph.edges);
  Object.freeze(graph);
  Object.freeze(source);
  const indexed = impactGraph(graph);
  Object.freeze(indexed.unresolved);
  Object.freeze(indexed.callGaps?.counts);
  return {
    graph,
    rank(request: ImpactRequest, revision?: ImpactRevision, dated = false) {
      const parsed = impactRequest(request);
      checkImpactSource(source, parsed.source, referencesNodes(parsed), revision, dated);
      return rankIndexed(graph, source, indexed, parsed);
    },
  };
}

function rankIndexed(
  graph: MapGraph, source: ImpactSource | undefined, indexed: ReturnType<typeof impactGraph>,
  { requirements, synonyms, constraints, changedNodeIds, changes, page, pageSize }: ReturnType<typeof impactRequest>,
) {
  const { index, scenarios, unresolved, callGaps, callers, rank } = indexed;
  const nodeFor = (id: string) => {
    const node = index.nodes.get(id);
    if (!node) {throw new Error("Unknown node ID in the impact graph.");}
    return node;
  };
  const { diff, warningEvidence, ranges } = inspectSourceChanges(index.nodes, changes);
  const warnings = [...diff.warnings];
  const changed = [...new Set([...changedNodeIds, ...diff.ids])].map(nodeFor);
  const routes = callers(changed.map((node) => ({ node, score: 1, terms: [] })));
  const versioned = requirements.some((requirement) => "before" in requirement);
  const search = requirements.length ? termSearch(index.titles, synonyms) : undefined;
  if (requirements.length && !search) {warnings.push(`Title index limit reached: ${index.titles.limit}. Text analysis is unavailable. Narrow the map and retry.`);}
  const newPhraseSearch = search && (versioned || constraints) ? phraseIndex(graph.nodes) : undefined;
  const phrases = versioned ? newPhraseSearch?.() : undefined;
  if (search && versioned && !phrases) {warnings.push("Phrase index limit reached. Exact phrase matching is unavailable. Narrow the map and retry.");}
  function rankClause(text: string, positional: boolean) {
    const matches = search?.(text);
    const phrase = positional ? phrases?.(text) : undefined;
    const ranked = matches && rank(phrase ? { ...matches, phrase: phrase.hits } : matches);
    const count = ranked?.scores.size ?? null;
    const textMatches = count === 0 && positional && (!phrase || phrase.skipped) ? null : count;
    return { ranked, textMatches, typoLimited: matches?.limited, phraseSkipped: phrase?.skipped };
  }
  const versionedClauses = new Map<string, ReturnType<typeof rankClause>>();
  const comparisonSides: Parameters<typeof fieldComparison>[1] = [];
  const criteria = requirements.map((requirement) => {
    const { id, linked = [] } = requirement;
    const links = new Set(linked.map(nodeFor));
    for (const node of links) {
      if (!isScenario(node)) {throw new Error("Requirement links must point to a scenario or example.");}
    }
    function searchSide({ side, label, text }: ReturnType<typeof requirementSides>[number]) {
      if (versioned) {comparisonSides.push({ id, side, text });}
      const cached = side ? versionedClauses.get(text) : undefined;
      const clause = cached ?? rankClause(text, side !== undefined);
      if (side && !cached) {versionedClauses.set(text, clause);}
      const { ranked, textMatches, typoLimited, phraseSkipped } = clause;
      const omitted = credentialWarning(label, text);
      if (omitted) {warnings.push(omitted);}
      if (typoLimited) {warnings.push(`Skipped typo matching for ${label} because the request exceeded its comparison budget.`);}
      if (phraseSkipped === "budget") {
        warnings.push(`Skipped phrase matching for ${label} because the request exceeded its comparison budget.`);
      }
      if (phraseSkipped === "token") {
        warnings.push(`Skipped phrase matching for ${label} because it contains a token longer than the index allows.`);
      }
      return { side, ranked, textMatches };
    }
    return { id, links, sides: requirementSides(requirement).map(searchSide) };
  });

  const rankings = criteria.flatMap(({ sides }) => sides.flatMap(({ ranked }) => (ranked ? [ranked] : [])));
  const rankedCandidates = scenarios.flatMap((node) => {
    const linked = criteria.filter(({ links }) => links.has(node)).map(({ id }) => id);
    const score = rankings.reduce((sum, ranked) => sum + (ranked.scores.get(node) ?? 0), 0);
    const path = routes.get(node)?.path;
    if (!path && !linked.length && !score) {return [];}
    return [{ node, linked, path, score, mapped: !!path || linked.length > 0 }];
  });
  const positions = criteria.length ? ranks(new Map(rankedCandidates.map(({ node, score }) => [node, score]))) : undefined;
  if (positions) {
    const order = new Map(rankOrder(positions).map(([node], place) => [node, place]));
    rankedCandidates.sort((a, b) => Number(b.mapped) - Number(a.mapped) || (order.get(a.node) ?? 0) - (order.get(b.node) ?? 0));
  }
  const filter = constraints && newPhraseSearch && booleanFilter(constraints, newPhraseSearch(), callers,
    new Set(rankedCandidates.filter(({ score }) => score).map(({ node }) => node)));
  const candidates = constraints ? rankedCandidates.filter(({ mapped, node }) => mapped || filter?.allows(node)) : rankedCandidates;
  const boolean = filter ? { status: "available" as const, excluded: rankedCandidates.length - candidates.length }
    : constraints && { status: "unavailable" as const };
  if (boolean?.status === "unavailable") {warnings.push(booleanLimitWarning);}
  if (unresolved.ambiguous) {warnings.push("Ambiguous step links were excluded from all paths.");}
  if (unresolved.missing) {warnings.push("Steps with missing definitions have incomplete paths.");}

  function comparison(limit: number) {
    const links = new Set(criteria.flatMap(({ links }) => [...links]));
    const mapped = new Set(candidates.filter((row) => row.mapped).map(({ node }) => node));
    const text = rankings.map((ranked) => ranked.comparisonScores());
    function order(scoreFor: (node: MapNode) => number) {
      const scores = new Map<MapNode, number>();
      for (const node of scenarios) {
        const score = scoreFor(node);
        if (score) {scores.set(node, score);}
      }
      return rankOrder(ranks(scores));
    }
    function windows(ordered: ReturnType<typeof order>, eligible = (_node: MapNode) => true) {
      const available = ordered.filter(([node]) => eligible(node));
      const top = rankWindow(available, limit);
      const additional = rankWindow(available.filter(([node]) => !mapped.has(node)), limit);
      return { top: top.selected, additional: additional.selected, tie: top.tie, additionalTie: additional.tie };
    }
    const ids = (nodes: MapNode[]) => nodes.map(({ id }) => id);
    const textOrder = (method: keyof (typeof text)[number]) => (text.length
      ? order((node) => text.reduce((total, criterion) => total + criterion[method](node), 0)) : []);
    function textWindows(ordered: ReturnType<typeof order>, eligible?: (node: MapNode) => boolean) {
      const { top, additional, tie, additionalTie } = windows(ordered, eligible);
      return { ids: ids(top), additional: ids(additional), tie, additionalTie };
    }
    const textWindow = (method: keyof (typeof text)[number]) => textWindows(textOrder(method));
    const combined = textOrder("combined");
    function unranked(nodes: MapNode[]) {
      const sorted = ids(nodes.sort(sourceOrder));
      return { ids: sorted.slice(0, limit), omitted: Math.max(0, sorted.length - limit) };
    }

    return {
      links: unranked(scenarios.filter(node => links.has(node))),
      changedPaths: unranked(scenarios.filter(node => routes.has(node))),
      titles: textWindow("titles"),
      bm25: textWindow("bm25"),
      glossary: textWindow("glossary"),
      trigram: textWindow("trigram"),
      graph: textWindow("graph"),
      withoutOrder: textWindow("withoutOrder"),
      combined: textWindows(combined),
      ...(boolean && {
        boolean: filter ? { ...textWindows(combined, filter.allows), status: "available" as const }
          : { status: "unavailable" as const },
      }),
      ...(versioned && {
        phrase: textWindow("phrase"),
        withoutPhrase: textWindow("withoutPhrase"),
        bm25f: fieldComparison(indexed, comparisonSides, (scoreFor) => windows(order(scoreFor))),
      }),
    };
  }

  return {
    graph, source, candidates, positions, criteria, changed, handlers: diff.handlers, warnings, unresolved,
    unresolvedCalls: callGaps?.counts, page, pageSize, comparison,
    compareSuggestions: () => (boolean?.status === "unavailable" || (requirements.length && !search)
      ? unavailableSuggestions("retrieval") : compareSuggestions(candidates.filter(({ mapped }) => !mapped))),
    boolean, constraintEvidence: filter?.explain,
    sourceWarnings: diff.warnings, warningEvidence, changedRanges: ranges, unresolvedChangedFiles: diff.unresolvedChangedFiles,
  };
}

export function analyzeImpact(graph: ImpactGraph, request: ImpactRequest, revision?: ImpactRevision, mode: boolean | "compare-suggestions" = false) {
  const {
    source, candidates, criteria, changed, handlers, warnings, unresolved, unresolvedCalls, page, pageSize, boolean, constraintEvidence,
    compareSuggestions,
  } = rankImpact(graph, request, revision);
  const groupWording = mode === true;
  const wording = groupWording ? groupByWording(candidates) : undefined;
  if (groupWording && !wording) {warnings.push(wordingBudgetWarning);}
  const suggestionComparison = mode === "compare-suggestions" ? compareSuggestions() : undefined;
  if (suggestionComparison?.status === "unavailable") {warnings.push(suggestionComparisonWarnings[suggestionComparison.reason]);}
  const start = (page - 1) * pageSize;
  const results = candidates.slice(start, start + pageSize).map(({ node, linked, path, score, mapped }, index) => {
    const wordingGroup = wording?.at(start + index);
    return {
      scenario: node, linked, changePath: path, score, mapped,
      evidence: criteria.flatMap(({ id, sides }) => sides.flatMap(({ side, ranked }) =>
        (ranked?.scores.has(node) ? [{ id, ...(side && { side }), ...ranked.explain(node) }] : []))),
      ...(!mapped && constraintEvidence && { constraintEvidence: constraintEvidence(node) }),
      ...(wordingGroup && { wordingGroup }),
    };
  });
  const requirements = criteria.map(({ id, links, sides }) => {
    const first = sides[0]?.ranked;
    const second = sides[1]?.ranked;
    let count = 0;
    if (first) {
      count = first.scores.size;
      for (const node of second?.scores.keys() ?? []) {if (!first.scores.has(node)) {count++;}}
    }
    const textMatches = count || (sides.some((side) => side.textMatches === null) ? null : 0);
    const status = (matches: number | null) => (matches === null ? "unavailable" : matches ? "unlinked" : "no-match");
    return {
      id, linked: links.size, textMatches, status: links.size ? "linked" : status(textMatches),
      ...(sides[0]?.side && { sides: sides.map(({ side, textMatches }) => ({ side, textMatches, status: status(textMatches) })) }),
    };
  });
  return {
    schemaVersion: 1, scope: "impact", ...(source && { source }), ...(revision && { revision }),
    changed, ...(handlers && { handlers }), warnings, unresolved,
    ...(unresolvedCalls && { unresolvedCalls }),
    requirements,
    ...(boolean && { boolean }),
    ...(groupWording && { wordingGroups: wording?.summary ?? { status: "unavailable" as const } }),
    ...(suggestionComparison && { suggestionComparison }),
    total: candidates.length, mapped: candidates.filter((candidate) => candidate.mapped).length,
    page, pageSize, pages: Math.ceil(candidates.length / pageSize), results,
  };
}
