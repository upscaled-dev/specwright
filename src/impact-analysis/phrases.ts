import { textIndexLimits } from "../framework-map/search";
import type { MapNode } from "../webview/framework-map-protocol";
import { phraseTerms } from "./search-lexicon";

type Title = { node: MapNode; terms: (string | undefined)[] };
type Position = { title: Title; offset: number };
export type PhraseMatch = { node: MapNode; terms: string[]; score: number; tokenStart: number };
type PhraseResult = { hits: PhraseMatch[]; skipped?: "budget" | "token" };

export function phraseIndex(nodes: readonly MapNode[]) {
  const postings = new Map<string, Position[]>();
  let count = 0;
  for (const node of nodes) {
    const title = { node, terms: Array.from(phraseTerms(node.title)) };
    count += title.terms.length;
    if (count > textIndexLimits.tokens) {return undefined;}
    for (const [offset, term] of title.terms.entries()) {
      if (term === undefined) {continue;}
      let positions = postings.get(term);
      if (!positions) {
        if (postings.size >= textIndexLimits.vocabulary) {return undefined;}
        positions = [];
        postings.set(term, positions);
      }
      positions.push({ title, offset });
    }
  }

  function search(text: string, budget: { remaining: number }): PhraseResult {
    const terms = Array.from(phraseTerms(text));
    const hits: PhraseMatch[] = [];
    if (!terms.every((term) => term !== undefined)) {return { hits, skipped: "token" };}
    let anchor: { offset: number; positions: Position[] } | undefined;
    for (const [offset, term] of terms.entries()) {
      const positions = postings.get(term);
      if (!positions) {return { hits };}
      if (!anchor || positions.length < anchor.positions.length) {anchor = { offset, positions };}
    }
    if (!anchor) {return { hits };}

    // Skip a whole clause when it exceeds the remaining budget.
    const checks = anchor.positions.length * terms.length;
    if (checks > budget.remaining) {return { hits, skipped: "budget" };}
    budget.remaining -= checks;
    let matched: Title | undefined;
    for (const { title, offset } of anchor.positions) {
      const tokenStart = offset - anchor.offset;
      if (title === matched || tokenStart < 0 || tokenStart + terms.length > title.terms.length) {continue;}
      if (terms.every((term, i) => title.terms[tokenStart + i] === term)) {
        hits.push({ node: title.node, terms, score: 1, tokenStart });
        matched = title;
      }
    }
    return { hits };
  }
  return () => {
    const budget = { remaining: textIndexLimits.work };
    return (text: string) => search(text, budget);
  };
}

export const phraseSearch = (nodes: readonly MapNode[]) => phraseIndex(nodes)?.();
