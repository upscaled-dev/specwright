import { PLACEHOLDERS } from "../framework-map/presentation";
import { textIndexLimits } from "../framework-map/search";
import type { MapNode } from "../webview/framework-map-protocol";
import { phraseTerms } from "./search-lexicon";
import { adjacentShingles, shingleOverlap } from "./wording-groups";

const limit = 10;
const lambda = 0.75;
// Scores are bounded by [-0.25, 0.75]. Allow rounding from normalization and weighting on either side of zero.
const scoreTieTolerance = 4 * Number.EPSILON;

export const suggestionComparisonWarnings = {
  retrieval: "Suggestion comparison is unavailable because text suggestions were withheld.",
  wording: "Suggestion comparison is unavailable because an eligible title has incomplete or unusable wording.",
  budget: "Suggestion comparison limit reached. Narrow the map or request and retry.",
  size: "Suggestion comparison exceeds the report size limit.",
};

export const unavailableSuggestions = (reason: keyof typeof suggestionComparisonWarnings) => ({ status: "unavailable" as const, reason });

type Candidate = { node: Pick<MapNode, "id" | "title">; score: number };
type Suggestion = { id: string; baselineRank: number; relevance: number; maxSimilarity: number };
type Choice = Suggestion & { shingles: Set<string>; picked: boolean };

function titleShingles(title: string, terms: string[]) {
  if (!terms.some(term => /[\p{L}\p{N}]/u.test(term)) || PLACEHOLDERS.some(marker => title.includes(marker))
    || title.endsWith("…") || title === "[long label]") {return undefined;}
  // A singleton can match only the same token. A pair has a different array key.
  return terms.length === 1 ? new Set([JSON.stringify(terms)]) : adjacentShingles(terms);
}

export function compareSuggestions(candidates: readonly Candidate[]) {
  const total = candidates.length;
  const shown = Math.min(limit, total);
  const baseline = candidates.slice(0, shown).map(({ node }) => node.id);
  const mmr: Suggestion[] = [];
  const choices: Choice[] = [];
  const maximum = candidates.reduce((best, { score }) => Math.max(best, score), 0);
  let work = textIndexLimits.work;
  let tokens = textIndexLimits.tokens;

  for (const [i, { node: { id, title }, score }] of candidates.entries()) {
    work -= 1 + title.length;
    if (work < 0) {return unavailableSuggestions("budget");}
    const terms = [...phraseTerms(title)];
    tokens -= terms.length;
    work -= terms.length;
    if (tokens < 0 || work < 0) {return unavailableSuggestions("budget");}
    if (!terms.every(term => term !== undefined)) {return unavailableSuggestions("wording");}
    const shingles = titleShingles(title, terms);
    if (!shingles) {return unavailableSuggestions("wording");}
    choices.push({ id, baselineRank: i + 1, relevance: score / maximum, maxSimilarity: 0, shingles, picked: false });
  }

  let previous: Choice | undefined;
  while (mmr.length < shown) {
    work -= total;
    if (work < 0) {return unavailableSuggestions("budget");}
    let next: Choice | undefined;
    let best = -Infinity;
    for (const choice of choices) {
      if (choice.picked) {continue;}
      if (previous && choice.maxSimilarity < 1) {
        work -= 1 + Math.min(choice.shingles.size, previous.shingles.size);
        if (work < 0) {return unavailableSuggestions("budget");}
        const { shared, union } = shingleOverlap(choice.shingles, previous.shingles);
        choice.maxSimilarity = Math.max(choice.maxSimilarity, shared / union);
      }
      const score = lambda * choice.relevance - (1 - lambda) * choice.maxSimilarity;
      if (score - best > scoreTieTolerance) {
        best = score;
        next = choice;
      }
    }
    if (!next) {break;}
    const { id, baselineRank, relevance, maxSimilarity } = next;
    mmr.push({ id, baselineRank, relevance, maxSimilarity });
    next.picked = true;
    previous = next;
  }

  return { status: "available" as const, lambda, limit, total, omitted: total - shown, baseline, mmr };
}
