import { PLACEHOLDERS, redactFrameworkMapText } from "../framework-map/presentation";
import { textIndexLimits, words, type TitleSearch } from "../framework-map/search";
import type { MapNode } from "../webview/framework-map-protocol";
import { stepOrder, workflowOrder } from "./order";

const common = new Set(("a an and are as at be been but by can do does for from given had has have i if in is it must of on or "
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

type Candidate = { word: string; leading: string; grams?: Set<string> };

function corrections(sources: string[], candidates: Candidate[], offers: (source: string, word: string) => boolean) {
  const best = new Map<string, TypoCorrection>();
  const queries = new Map<string, { source: string; grams: Set<string> }[]>();
  for (const source of sources) {
    const leading = leadingTrigram(source);
    queries.set(leading, [...queries.get(leading) ?? [], { source, grams: trigrams(source) }]);
  }
  const result = new Map<string, TypoCorrection>();
  if (!queries.size) {return result;}
  for (const candidate of candidates) {
    const { word } = candidate;
    for (const { source, grams: target } of queries.get(candidate.leading) ?? []) {
      if (!offers(source, word)) {continue;}
      const grams = candidate.grams ??= trigrams(word);
      if (2 * Math.min(grams.size, target.size) < 0.6 * (grams.size + target.size)) {continue;}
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

function checkBudget() {
  let remaining = textIndexLimits.work;
  return (checks: number) => {
    if (checks > remaining) {return false;}
    remaining -= checks;
    return true;
  };
}

const searchable = (text: string) => PLACEHOLDERS.reduce((rest, placeholder) => rest.replaceAll(placeholder, " "), text);
const withoutCredentials = (text: string) => searchable(redactFrameworkMapText(text.normalize("NFKC")));

/** Say that wording was withheld without repeating it. */
export function credentialWarning(criterion: string, text: string): string | undefined {
  return words(withoutCredentials(text), "all").join(" ") !== words(searchable(text.normalize("NFKC")), "all").join(" ")
    ? `Part of ${criterion} looks like a credential and was left out of term matching.` : undefined;
}

export function termSearch(index: TitleSearch, synonyms: string[][]) {
  if (index.limited) {return undefined;}
  const correctionWords = Array.from(index.vocabulary()).filter(word => !index.isCompoundAlias(word));
  const candidates: Candidate[] = [];
  const candidateCounts = new Map<string, number>();
  for (const word of correctionWords) {
    if (!canCorrect(word)) {continue;}
    const leading = leadingTrigram(word);
    candidates.push({ word, leading });
    candidateCounts.set(leading, (candidateCounts.get(leading) ?? 0) + 1);
  }
  // Looking for neighbors of exact terms must not use up the budget for repairing absent ones.
  const spendRepair = checkBudget();
  const spendNeighbor = checkBudget();
  const groups = synonyms.map(group => group.map(word => words(word, "all")[0] ?? word));
  const glossary = new Map(groups.flatMap((group) => group.map((word) => [word, group[0] ?? word] as const)));
  const termsOf = (text: string) => words(text, word => index.hasTerm(word) || glossary.has(word));
  const workflow = workflowOrder(glossary);
  const hits = (terms: string[], repairs?: Map<string, TypoCorrection>) => {
    const matches: { node: MapNode; terms: string[]; score: number; correction?: TypoCorrection }[] = [];
    for (const [node, { value }] of index.termScores(terms, true)) {
      let correction: TypoCorrection | undefined;
      if (repairs) {
        for (const term of index.matchedTerms(node, terms)) {
          const repair = repairs.get(term);
          if (repair && (!correction || repair.similarity > correction.similarity
            || (repair.similarity === correction.similarity && term < correction.term))) {correction = repair;}
        }
      }
      matches.push({ node, terms, score: value * (correction?.similarity ?? 1), ...(correction && { correction }) });
    }
    return matches;
  };
  return (text: string) => {
    const tokens = new Set(termsOf(withoutCredentials(text)).filter(isContentTerm));
    const expanded = groups.filter((group) => group.some((word) => tokens.has(word))).flat();
    const known = new Set(expanded);
    const correctable = [...tokens].filter(word => canCorrect(word) && !known.has(word));
    const absent = correctable.filter(word => !index.hasTerm(word));
    const exact = correctable.filter(word => index.hasTerm(word));
    // Each padded word has at most one trigram per UTF-16 unit. Skip a whole criterion before an expensive scan.
    const repair = spendRepair(correctionWords.length * absent.reduce((total, word) => total + word.length, 0));
    const compare = spendNeighbor(exact.reduce((total, word) =>
      total + word.length * (candidateCounts.get(leadingTrigram(word)) ?? 0), 0));
    // One title can contain the typo itself. Still offer a close word that more titles use.
    const offers = (source: string, word: string) => !index.hasTerm(source)
      || (!tokens.has(word) && index.frequency(word) > index.frequency(source));
    const fuzzy = corrections([...(repair ? absent : []), ...(compare ? exact : [])], candidates, offers);
    return {
      limited: !repair || !compare, ...(text.includes("->") ? { workflow: workflow(text) } : { order: stepOrder(text, glossary) }),
      bm25: hits([...tokens]),
      synonym: hits(expanded.filter((word) => !tokens.has(word))),
      trigram: hits([...fuzzy.keys()], fuzzy),
    };
  };
}
