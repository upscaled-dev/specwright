import { REDACTED, redactFrameworkMapText } from "../framework-map/presentation";
import { words, type TitleSearch } from "../framework-map/search";
import type { MapNode } from "../webview/framework-map-protocol";
import { stepOrder, workflowOrder } from "./order";

const common = new Set(("a an and are as at be been by can do does for from given had has have i if in is it must of on or "
  + "should that the then to was when will with would").split(" "));
export const isContentTerm = (term: string) => !common.has(term);
export type TypoCorrection = { source: string; term: string; similarity: number };

const canCorrect = (term: string) => term.length >= 5 && term.length <= 64 && !/\p{N}/u.test(term)
  && term !== "redacted" && isContentTerm(term);

const leadingTrigram = (word: string) => ` ${[...word].slice(0, 2).join("")}`;

function trigrams(word: string): Set<string> {
  const letters = [" ", ...word, " "];
  const grams = new Set<string>();
  for (let i = 2; i < letters.length; i++) {grams.add(letters.slice(i - 2, i + 1).join(""));}
  return grams;
}

// Only repair absent terms. Exact vocabulary and explicit terminology take precedence.
function corrections(unknown: string[], vocabulary: Set<string>) {
  const best = new Map<string, TypoCorrection>();
  const queries = unknown.map(source => ({ source, leading: leadingTrigram(source), grams: trigrams(source) }));
  const result = new Map<string, TypoCorrection>();
  if (!queries.length) {return result;}
  for (const word of vocabulary) {
    if (!canCorrect(word)) {continue;}
    const leading = leadingTrigram(word);
    const grams = trigrams(word);
    for (const { source, leading: start, grams: target } of queries) {
      if (start !== leading || 2 * Math.min(grams.size, target.size) < 0.6 * (grams.size + target.size)) {continue;}
      let shared = 0;
      for (const gram of target) {if (grams.has(gram)) {shared++;}}
      const similarity = 2 * shared / (grams.size + target.size);
      const previous = best.get(source);
      if (similarity >= 0.6 && (!previous || similarity > previous.similarity || (similarity === previous.similarity && word < previous.term))) {
        best.set(source, { source, term: word, similarity });
      }
    }
  }
  for (const repair of best.values()) {
    const previous = result.get(repair.term);
    if (!previous || repair.similarity > previous.similarity
      || (repair.similarity === previous.similarity && repair.source < previous.source)) {
      result.set(repair.term, repair);
    }
  }
  return result;
}

export function termSearch(index: TitleSearch, synonyms: string[][]) {
  if (index.limited) {return undefined;}
  const correctionWords = new Set(Array.from(index.vocabulary()).filter(word => !index.isCompoundAlias(word)));
  let remainingChecks = 20_000_000;
  const groups = synonyms.map(group => group.map(word => words(word)[0] ?? word));
  const glossary = new Map(groups.flatMap((group) => group.map((word) => [word, group[0] ?? word] as const)));
  const workflow = workflowOrder(glossary);
  const hits = (terms: string[], repairs?: Map<string, TypoCorrection>) => {
    const selected = new Set(terms);
    const matches: { node: MapNode; terms: string[]; score: number; correction?: TypoCorrection }[] = [];
    for (const [node, { value }] of index.termScores(terms, true)) {
      const matched = [...new Set(words(node.title, "all").filter((word) => selected.has(word)))];
      let correction: TypoCorrection | undefined;
      if (repairs) {
        for (const term of matched) {
          const repair = repairs.get(term);
          if (repair && (!correction || repair.similarity > correction.similarity
            || (repair.similarity === correction.similarity && term < correction.term))) {correction = repair;}
        }
      }
      matches.push({ node, terms: matched, score: value * (correction?.similarity ?? 1), ...(correction && { correction }) });
    }
    return matches;
  };
  return (text: string) => {
    const safeText = redactFrameworkMapText(text.normalize("NFKC")).replaceAll(REDACTED, " ");
    const tokens = new Set(words(safeText, word => index.hasTerm(word) || glossary.has(word)).filter(isContentTerm));
    const expanded = groups.filter((group) => group.some((word) => tokens.has(word))).flat();
    const known = new Set(expanded);
    const unknown = [...tokens].filter(word => canCorrect(word) && !index.hasTerm(word) && !known.has(word));
    // Each padded word has at most one trigram per UTF-16 unit. Skip a whole criterion before an expensive scan.
    const checks = correctionWords.size * unknown.reduce((total, word) => total + word.length, 0);
    const limited = checks > remainingChecks;
    if (!limited) {remainingChecks -= checks;}
    const fuzzy = limited ? new Map<string, TypoCorrection>() : corrections(unknown, correctionWords);
    return {
      limited, ...(text.includes("->") ? { workflow: workflow(text) } : { order: stepOrder(text, glossary) }),
      bm25: hits([...tokens]),
      synonym: hits(expanded.filter((word) => !tokens.has(word))),
      trigram: hits([...fuzzy.keys()], fuzzy),
    };
  };
}
