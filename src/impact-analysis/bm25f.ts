import { bm25Idf, bm25Normalization, bm25TermScore, ranks, textIndexLimits, wordLimit } from "../framework-map/search";
import type { MapNode } from "../webview/framework-map-protocol";
import { contribution, type impactGraph, type rankWindow } from "./rank";
import { fieldGroups, fieldTerms } from "./search-lexicon";
import { isContentTerm } from "./terms";

const weights = {
  title: 4, Step: 3, "Step definition": 2.5, Hook: 2.5, Handler: 2.5, Fixture: 2.5, Method: 2.5, "API request": 3,
};
type Field = keyof typeof weights;
type Witness = { field: Field; terms: string[]; file: string; line: number };
type FieldDocument = { node: MapNode; length: number };
type FieldIndex = {
  weight: number;
  total: number;
  documents: Map<MapNode, FieldDocument>;
  postings: Map<string, Map<FieldDocument, number>>;
};
type Clause = { terms: Set<string>; scores: Map<MapNode, number> };
type Side = { id: string; side: "before" | "after" | undefined; text: string };
type RankedClause = { clause: Clause; positions: Map<MapNode, number> };
const sortWork = (count: number) => count * Math.ceil(Math.log2(count + 1));
export const bm25fLimitWarning = "BM25F comparison limit reached. Narrow the map or requirements and retry.";

function fieldOf(node: MapNode): Field {
  if (node.type === "Playwright test" || node.type === "Class") {throw new Error("Impact Analysis requires a full Gherkin graph.");}
  return node.type === "Scenario" || node.type === "Example" ? "title" : node.type;
}

export function fieldSearch({ scenarios, index }: Pick<ReturnType<typeof impactGraph>, "scenarios" | "index">) {
  const fields = Object.fromEntries(Object.entries(weights).map(([field, weight]) => [
    field, { weight, total: 0, documents: new Map(), postings: new Map() } satisfies FieldIndex,
  ])) as Record<Field, FieldIndex>;
  const titles = new Map<MapNode, { groups: ReturnType<typeof fieldGroups>; terms: string[]; length: number }>();
  function tokensFor(node: MapNode) {
    const known = titles.get(node);
    if (known) {return known;}
    const groups = Array.from(fieldGroups(node.title));
    const indexed = { groups, terms: groups.flat(), length: groups.length };
    titles.set(node, indexed);
    return indexed;
  }
  let remainingWork = textIndexLimits.work;
  const spend = (checks: number) => (remainingWork -= checks) >= 0;

  function walk(scenario: MapNode, visit: (node: MapNode) => boolean) {
    const seen = new Set<MapNode>();
    function follow(node: MapNode): boolean {
      if (!spend(1)) {return false;}
      if (seen.has(node)) {return true;}
      seen.add(node);
      return visit(node) && index.dependencies(node).every(follow);
    }
    return follow(scenario);
  }

  const vocabulary = new Set<string>();
  const exceeds = wordLimit(textIndexLimits.tokens);
  for (const scenario of scenarios) {
    const indexed = walk(scenario, node => {
      const { groups, terms, length } = tokensFor(node);
      if (exceeds(groups)) {return false;}
      if (!terms.length) {return true;}
      const field = fields[fieldOf(node)];
      field.total += length;
      const document = field.documents.get(scenario) ?? { node: scenario, length: 0 };
      document.length += length;
      field.documents.set(scenario, document);
      for (const term of terms) {
        let posting = field.postings.get(term);
        if (!posting) {
          vocabulary.add(term);
          posting = new Map();
          field.postings.set(term, posting);
        }
        posting.set(document, (posting.get(document) ?? 0) + 1);
      }
      return true;
    });
    if (!indexed) {return undefined;}
  }
  const normalized = Object.values(fields).map(({ weight, total, postings }) =>
    ({ weight, average: total / scenarios.length || 1, postings }));

  function search(text: string): Clause | undefined {
    const terms = new Set(Array.from(fieldTerms(text, term => vocabulary.has(term))).filter(isContentTerm));
    const scores = new Map<MapNode, number>();
    for (const term of terms) {
      const frequencies = new Map<MapNode, number>();
      for (const { weight, average, postings } of normalized) {
        const posting = postings.get(term);
        if (!posting) {continue;}
        if (!spend(posting.size)) {return undefined;}
        for (const [{ node, length }, count] of posting) {
          const weighted = weight * count / bm25Normalization(length, average);
          frequencies.set(node, (frequencies.get(node) ?? 0) + weighted);
        }
      }
      const idf = bm25Idf(scenarios.length, frequencies.size);
      for (const [node, frequency] of frequencies) {
        scores.set(node, (scores.get(node) ?? 0) + bm25TermScore(frequency, idf));
      }
    }
    return { terms, scores };
  }

  function witnesses(node: MapNode, clauses: readonly Clause[]) {
    const matchedClauses = clauses.filter(({ scores }) => scores.has(node));
    const matches = new Map(matchedClauses.map(clause => [clause, new Map<Field, Witness>()]));
    const finished = walk(node, source => {
      const field = fieldOf(source);
      const { terms: indexed } = tokensFor(source);
      if (!spend(matches.size)) {return false;}
      for (const [clause, found] of matches) {
        if (found.has(field)) {continue;}
        if (!spend(indexed.length)) {return false;}
        const terms = new Set<string>();
        for (const term of indexed) {
          if (clause.terms.has(term)) {terms.add(term);}
          if (terms.size === 4) {break;}
        }
        if (terms.size) {found.set(field, { field, terms: [...terms], file: source.file, line: source.line });}
      }
      return true;
    });
    return finished ? matches : undefined;
  }

  return { search, witnesses, spend };
}

export function fieldComparison(
  graph: ReturnType<typeof impactGraph>, sides: Side[],
  window: (score: (node: MapNode) => number) => { top: MapNode[]; additional: MapNode[];
    tie: ReturnType<typeof rankWindow>["tie"]; additionalTie: ReturnType<typeof rankWindow>["tie"] },
) {
  const unavailable = { status: "unavailable", warning: bm25fLimitWarning } as const;
  const index = fieldSearch(graph);
  if (!index) {return unavailable;}
  const { search, spend, witnesses } = index;
  const byText = new Map<string, RankedClause>();
  const contributions: (Omit<Side, "text"> & RankedClause)[] = [];
  for (const { id, side, text } of sides) {
    let result = byText.get(text);
    if (!result) {
      const clause = search(text);
      if (!clause || !spend(sortWork(clause.scores.size))) {return unavailable;}
      result = { clause, positions: ranks(clause.scores) };
      byText.set(text, result);
    }
    contributions.push({ id, side, ...result });
  }
  const count = graph.scenarios.length;
  if (!spend(count * contributions.length + 2 * sortWork(count))) {return unavailable;}
  const selected = window(node => contributions.reduce((score, { positions }) => score + contribution(positions.get(node)), 0));
  const clauses = [...byText.values()].map(({ clause }) => clause);
  type Evidence = { id: string; side?: "before" | "after"; matches: Witness[] }[];
  const evidence = new Map<MapNode, Evidence>();
  let remainingEvidenceBytes = 512 * 1024;
  function explain(nodes: MapNode[]) {
    const rows = [];
    for (const node of nodes) {
      let details = evidence.get(node);
      if (!details) {
        const matches = witnesses(node, clauses);
        if (!matches) {return undefined;}
        details = contributions.flatMap(({ id, side, clause }) => {
          const found = matches.get(clause);
          return found ? [{ id, ...(side && { side }), matches: [...found.values()] }] : [];
        });
        evidence.set(node, details);
      }
      remainingEvidenceBytes -= Buffer.byteLength(JSON.stringify(details));
      if (remainingEvidenceBytes < 0) {return undefined;}
      rows.push({ id: node.id, evidence: details });
    }
    return rows;
  }
  const results = explain(selected.top);
  const additional = results && explain(selected.additional);
  return results && additional ? { status: "available" as const, results, additional, tie: selected.tie,
    additionalTie: selected.additionalTie } : unavailable;
}
