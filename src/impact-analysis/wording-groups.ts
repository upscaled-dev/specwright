import { titleIndexLimits } from "../framework-map/search";
import { phraseTerms } from "./search-lexicon";

const workLimit = 20_000_000;
export const wordingBudgetWarning = "Wording grouping limit reached. Narrow the map or request and retry.";
const budgetExceeded = new Error(wordingBudgetWarning);

type Leader = { rank: number; size: number; shingles: Set<string> };
type Match = { leader: Leader; similarity: number };
type Candidate = { node: { title: string } };

export function groupByWording(candidates: readonly Candidate[]) {
  let remaining = workLimit;
  try {
    return collectMatches(candidates, (amount) => {
      remaining -= amount;
      if (remaining < 0) {throw budgetExceeded;}
    });
  } catch (error) {
    if (error !== budgetExceeded) {throw error;}
    return undefined;
  }
}

function collectMatches(candidates: readonly Candidate[], spend: (amount: number) => void) {
  const exact = new Map<string, Match>();
  const postings = new Map<string, Leader[]>();
  const leaderSizes = new Set<number>();
  const matches: Match[] = [];
  const skipped = { empty: 0, overlong: 0 };
  let retainedTerms = 0;
  let groups = 0;
  let comparisons = 0;

  for (const [index, { node: { title } }] of candidates.entries()) {
    spend(1 + title.length);
    const terms = [...phraseTerms(title)];
    if (!terms.length) {skipped.empty++; continue;}
    if (!terms.every((term) => term !== undefined)) {skipped.overlong++; continue;}

    const key = JSON.stringify(terms);
    // A repeated title keeps its match even if new leaders appeared later.
    let match = exact.get(key);
    if (!match) {
      retainedTerms += terms.length;
      if (retainedTerms > titleIndexLimits.tokens) {throw budgetExceeded;}
      const shingles = new Set<string>();
      spend(terms.length);
      for (let i = 1; i < terms.length; i++) {shingles.add(JSON.stringify([terms[i - 1], terms[i]]));}

      // A 3/4 match shares at least 3/7 of the two set sizes combined.
      let smallestPossibleLeader = Math.ceil(3 * shingles.size / 4);
      while (smallestPossibleLeader < shingles.size && !leaderSizes.has(smallestPossibleLeader)) {
        spend(1);
        smallestPossibleLeader++;
      }
      const requiredShared = Math.ceil(3 * (shingles.size + smallestPossibleLeader) / 7);
      const probeCount = shingles.size - requiredShared + 1;
      spend(shingles.size);
      const lists = [...shingles].map((shingle) => postings.get(shingle) ?? []);
      lists.sort((a, b) => {
        spend(1);
        return a.length - b.length;
      });
      const checked = new Set<Leader>();
      for (const leaders of lists.slice(0, probeCount)) {
        spend(1 + leaders.length);
        for (const leader of leaders) {
          if (checked.has(leader) || (match && leader.rank > match.leader.rank)) {continue;}
          checked.add(leader);
          const smaller = Math.min(shingles.size, leader.shingles.size);
          const larger = Math.max(shingles.size, leader.shingles.size);
          if (4 * smaller < 3 * larger) {continue;}

          spend(shingles.size);
          let intersection = 0;
          for (const shingle of shingles) {if (leader.shingles.has(shingle)) {intersection++;}}
          const union = shingles.size + leader.shingles.size - intersection;
          comparisons++;
          if (4 * intersection >= 3 * union) {match = { leader, similarity: intersection / union };}
        }
      }

      if (!match) {
        const leader = { rank: index + 1, size: 0, shingles };
        match = { leader, similarity: 1 };
        leaderSizes.add(shingles.size);
        spend(shingles.size);
        for (const shingle of shingles) {
          const leaders = postings.get(shingle);
          if (leaders) {leaders.push(leader);}
          else {postings.set(shingle, [leader]);}
        }
      }
      exact.set(key, match);
    }

    if (++match.leader.size === 2) {groups++;}
    matches[index] = match;
  }

  return {
    summary: { status: "available" as const, groups, comparisons, skipped },
    at(index: number) {
      const match = matches[index];
      if (!match || match.leader.size < 2) {return undefined;}
      const { leader: { rank: leaderRank, size }, similarity } = match;
      return { leaderRank, size, similarity };
    },
  };
}
