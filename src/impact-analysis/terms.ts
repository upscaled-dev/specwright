import { words, type TitleSearch } from "../framework-map/search";
import type { MapNode } from "../webview/framework-map-protocol";
import { stepOrder, workflowOrder } from "./order";

const common = new Set(("a an and are as at be been by can do does for from given had has have i if in is it must of on or "
  + "should that the then to was when will with would").split(" "));
export const isContentTerm = (term: string) => !common.has(term);

function trigrams(word: string): Set<string> {
  const letters = [" ", ...word, " "];
  const grams = new Set<string>();
  for (let i = 2; i < letters.length; i++) {grams.add(letters.slice(i - 2, i + 1).join(""));}
  return grams;
}

// Only repair absent terms. Exact vocabulary and explicit terminology take precedence.
function corrections(unknown: string[], vocabulary: Set<string>): Map<string, number> {
  const best = new Map<string, { term: string; dice: number }>();
  const queries = unknown.map((term) => ({ term, grams: trigrams(term) }));
  if (!queries.length) {return new Map();}
  for (const word of vocabulary) {
    if (word.length < 5 || word.length > 64 || common.has(word)) {continue;}
    const grams = trigrams(word);
    for (const { term, grams: target } of queries) {
      if (2 * Math.min(grams.size, target.size) < 0.6 * (grams.size + target.size)) {continue;}
      let shared = 0;
      for (const gram of target) {if (grams.has(gram)) {shared++;}}
      const dice = 2 * shared / (grams.size + target.size);
      const previous = best.get(term);
      if (dice >= 0.6 && (!previous || dice > previous.dice || (dice === previous.dice && word < previous.term))) {
        best.set(term, { term: word, dice });
      }
    }
  }
  const result = new Map<string, number>();
  for (const { term, dice } of best.values()) {result.set(term, Math.max(result.get(term) ?? 0, dice));}
  return result;
}

export function termSearch(index: TitleSearch, synonyms: string[][]) {
  if (index.limited) {return undefined;}
  const vocabulary = new Set(index.vocabulary());
  let remainingChecks = 20_000_000;
  const groups = synonyms.map((group) => group.map((word) => word.toLowerCase()));
  const glossary = new Map(groups.flatMap((group) => group.map((word) => [word, group[0] ?? word] as const)));
  const workflow = workflowOrder(glossary);
  const hits = (terms: string[], similarity?: Map<string, number>) => {
    const selected = new Set(terms);
    const matches: { node: MapNode; terms: string[]; score: number }[] = [];
    for (const [node, { value }] of index.termScores(terms, true)) {
      const matched = [...new Set(words(node.title).filter((word) => selected.has(word)))];
      const weight = similarity ? Math.max(...matched.map((word) => similarity.get(word) ?? 0)) : 1;
      matches.push({ node, terms: matched, score: value * weight });
    }
    return matches;
  };
  return (text: string) => {
    const tokens = new Set(words(text).filter(isContentTerm));
    const expanded = groups.filter((group) => group.some((word) => tokens.has(word))).flat();
    const known = new Set(expanded);
    const unknown = [...tokens].filter((word) => word.length >= 5 && word.length <= 64 && !vocabulary.has(word) && !known.has(word));
    // Each padded word has at most one trigram per UTF-16 unit. Skip a whole criterion before an expensive scan.
    const checks = vocabulary.size * unknown.reduce((total, word) => total + word.length, 0);
    const limited = checks > remainingChecks;
    if (!limited) {remainingChecks -= checks;}
    const fuzzy = limited ? new Map<string, number>() : corrections(unknown, vocabulary);
    return {
      limited, ...(text.includes("->") ? { workflow: workflow(text) } : { order: stepOrder(text, glossary) }),
      bm25: hits([...tokens]),
      synonym: hits(expanded.filter((word) => !tokens.has(word))),
      trigram: hits([...fuzzy.keys()], fuzzy),
    };
  };
}
