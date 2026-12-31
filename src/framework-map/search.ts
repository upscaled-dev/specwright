import type { MapNode } from "../webview/framework-map-protocol";

const fold = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
const normalize = (value: string) => fold(value.normalize("NFKC"));
// Twenty words per title at the 50,000 node limit cost 0.7 s and 119 MiB of heap when measured, and about twice that if
// every word sits in a camel-case name. Cost climbs faster beyond that.
export const textIndexLimits = { titleWords: 1_000_000, tokens: 500_000, vocabulary: 100_000, work: 20_000_000 } as const;

type WordGroup = [string, ...string[]];
type WordSelection = "all" | ((whole: string) => boolean);

function* normalizedGroups(value: string): Iterable<WordGroup> {
  for (const token of value.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    const whole = token.toLowerCase();
    // CheckoutV2 and S3Uploader hold separate words. E2E is one.
    const parts = token.split(/(?=\p{Lu})(?<=\p{Ll}\p{M}*)|(?=\p{Lu}\p{M}*\p{Ll})(?<=\p{N})/u);
    yield parts.length > 1 ? [whole, ...parts.map(part => part.toLowerCase())] : [whole];
  }
}

export function* wordGroups(value: string): Iterable<WordGroup> {
  yield* normalizedGroups(value.normalize("NFKC"));
}

export function* selectWords(groups: Iterable<WordGroup>, select?: WordSelection) {
  for (const group of groups) {
    if (select === "all" || group.length === 1) {yield* group;}
    else if (select?.(group[0])) {yield group[0];}
    else {yield* group.slice(1);}
  }
}

export function words(value: string, select?: WordSelection): string[] {
  return Array.from(selectWords(wordGroups(value), select));
}

/** Count the words in titles against an index limit. A camel-case name counts as its parts. Its whole spelling is one more
 * index entry, so entries never exceed one and a half times the words. Returns the first limit exceeded. */
export function wordLimit(maxWords: number) {
  const distinct = new Set<string>();
  let total = 0;
  return (groups: Iterable<WordGroup>): string | undefined => {
    for (const word of selectWords(groups)) {
      total++;
      distinct.add(word);
    }
    if (total > maxWords) {return `${maxWords.toLocaleString("en-US")} words`;}
    return distinct.size > textIndexLimits.vocabulary ? `${textIndexLimits.vocabulary.toLocaleString("en-US")} distinct words` : undefined;
  };
}

// Index titles only. File names, node types and line numbers must not distort term statistics.
function indexTitles(nodes: readonly MapNode[], literals: Map<string, string>, maxTitleWork: number) {
  const postings = new Map<string, Map<MapNode, number>>();
  const lengths = new Map<MapNode, number>();
  const compoundAliases = new Set<string>();
  const groupsByTitle = new Map<string, WordGroup[]>();
  const exceeds = wordLimit(textIndexLimits.titleWords);
  let count = 0;
  let work = 0;
  const cutoff = (limit: string, position: number) =>
    `${limit} within the first ${(position + 1).toLocaleString("en-US")} of ${nodes.length.toLocaleString("en-US")} titles`;
  for (const [position, node] of nodes.entries()) {
    let groups = groupsByTitle.get(node.title);
    if (!groups) {
      const normalized = node.title.normalize("NFKC");
      const literal = fold(normalized);
      work += normalized.length + literal.length;
      groups = [];
      for (const group of normalizedGroups(normalized)) {
        for (const term of group) {work += term.length;}
        groups.push(group);
      }
      if (work > maxTitleWork) {return cutoff(`${maxTitleWork.toLocaleString("en-US")} normalized title characters`, position);}
      literals.set(node.title, literal);
      groupsByTitle.set(node.title, groups);
    }
    count += groups.length;
    // A compact graph can still contain millions of distinct terms. Keep exact lookup available.
    const limit = exceeds(groups);
    if (limit) {return cutoff(limit, position);}
    lengths.set(node, groups.length);
    for (const group of groups) {
      if (group.length > 1) {compoundAliases.add(group[0]);}
      for (const term of group) {
        let matches = postings.get(term);
        if (!matches) {
          matches = new Map();
          postings.set(term, matches);
        }
        matches.set(node, (matches.get(node) ?? 0) + 1);
      }
    }
  }
  return { postings, lengths, compoundAliases, average: count / nodes.length || 1 };
}

export function bm25Idf(documents: number, frequency: number): number {
  return Math.log(1 + (documents - frequency + 0.5) / (frequency + 0.5));
}

export function bm25Normalization(length: number, average: number): number {
  const b = 0.75;
  return 1 - b + b * length / average;
}

export function bm25TermScore(frequency: number, idf: number, normalization = 1): number {
  const k1 = 1.2;
  return idf * (frequency * (k1 + 1)) / (frequency + k1 * normalization);
}

// All scores are nonnegative. Tiny numerical differences must not cost a whole rank.
export function tied(a: number, b: number): boolean {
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

export interface SearchHit {
  node: MapNode;
  match: "exact" | "location" | "terms" | "partial";
  score: number;
}

export class TitleSearch {
  private readonly index: Exclude<ReturnType<typeof indexTitles>, string> | undefined;
  /** The exceeded limit and how many titles fit under it. */
  public readonly limit: string | undefined;
  private readonly titles = new Map<string, string>();
  private readonly documents: number;

  constructor(nodes: readonly MapNode[], maxTitleWork = Number.POSITIVE_INFINITY) {
    this.documents = nodes.length;
    const index = indexTitles(nodes, this.titles, maxTitleWork);
    if (typeof index === "string") {this.limit = index;} else {this.index = index;}
  }

  private literal(node: MapNode): string {
    // Literal fallback still compares uncached titles without retaining their expanded text.
    return this.titles.get(node.title) ?? normalize(node.title);
  }

  public get limited(): boolean {return !this.index;}

  public vocabulary(): Iterable<string> {return this.index?.postings.keys() ?? [];}

  public isCompoundAlias(term: string): boolean {return this.index?.compoundAliases.has(term) ?? false;}

  public hasTerm(term: string): boolean {return this.index?.postings.has(term) ?? false;}

  public frequency(term: string): number {return this.index?.postings.get(term)?.size ?? 0;}

  public matchedTerms(node: MapNode, terms: readonly string[]): string[] {
    return terms.filter(term => this.index?.postings.get(term)?.has(node));
  }

  private locate(query: string, candidates: readonly MapNode[]): SearchHit[] | undefined {
    const location = /^(.*\.[a-z0-9]+|):(\d+)(?::(\d+))?$/i.exec(query.trim());
    if (!location) {return undefined;}
    const phrase = normalize(query);
    const exact = candidates.filter((node) => this.literal(node) === phrase);
    if (exact.length) {return exact.map((node) => ({ node, match: "exact", score: 1 }));}
    const file = (location[1] ?? "").replaceAll("\\", "/");
    const line = Number(location[2]);
    const qualified = file.includes("/");
    const path = (node: MapNode) => (qualified ? node.file : node.file.slice(node.file.lastIndexOf("/") + 1));
    const column = location[3] === undefined ? undefined : Number(location[3]) - 1;
    const atLine = candidates.filter((node) => node.line === line && (column === undefined || node.span?.column === column));
    const matches = file ? atLine.filter((node) => path(node) === file) : atLine;
    const folded = file.toLowerCase();
    const rows = matches.length ? matches : atLine.filter((node) => path(node).toLowerCase() === folded);
    return rows.length ? rows.map((node) => ({ node, match: "location", score: 1 })) : undefined;
  }

  public termScores(tokens: readonly string[], evidence: boolean) {
    const index = this.index;
    const terms = tokens.map((token) => {
      const matches = index?.postings.get(token);
      const frequency = matches?.size ?? 0;
      const idf = bm25Idf(this.documents, frequency);
      return { matches, idf };
    }).sort((a, b) => (a.matches?.size ?? 0) - (b.matches?.size ?? 0));
    // Intersect from the rarest posting for pickers. Evidence also admits partial text matches.
    const scores = new Map<MapNode, { value: number; count: number }>();
    if (index) {
      for (const [position, { matches, idf }] of terms.entries()) {
        if (!matches) {
          if (!evidence) {break;}
          continue;
        }
        const relevant = evidence || position === 0 ? matches.keys() : scores.keys();
        for (const node of relevant) {
          const frequency = matches.get(node);
          if (!frequency) {scores.delete(node); continue;}
          const sum = scores.get(node) ?? { value: 0, count: 0 };
          sum.value += bm25TermScore(frequency, idf, bm25Normalization(index.lengths.get(node) ?? 0, index.average));
          sum.count++;
          scores.set(node, sum);
        }
      }
    }
    return scores;
  }

  public rank(query: string, candidates: readonly MapNode[], evidence = false): SearchHit[] {
    const phrase = normalize(query);
    if (!phrase) {return [];}
    const locations = this.locate(query, candidates);
    if (locations) {return locations;}

    let scope: Set<MapNode> | undefined;
    const tokens = [...new Set(words(query, term => {
      const matches = this.index?.postings.get(term);
      if (!matches) {return false;}
      if (candidates.length === this.documents) {return true;}
      scope ??= new Set(candidates);
      for (const node of matches.keys()) {
        if (scope.has(node)) {return true;}
      }
      return false;
    }))];
    const scores = this.termScores(tokens, evidence);
    const parts = phrase.split(" ");
    const hits: SearchHit[] = [];
    for (const node of candidates) {
      const title = this.literal(node);
      const exact = title === phrase;
      const sum = scores.get(node);
      const score = sum?.value ?? 0;
      const matched = sum?.count ?? 0;
      const complete = matched > 0 && matched === tokens.length;
      if (!exact && !complete && !(evidence && matched)) {
        const text = `${title} ${node.type.toLowerCase()} ${node.file.toLowerCase()}`;
        if (!parts.every((part) => text.includes(part))) {continue;}
      }
      hits.push({ node, score, match: exact ? "exact" : complete ? "terms" : "partial" });
    }
    // Stable ties preserve source order, including separate examples with identical titles.
    const priority = { exact: 0, location: 0, terms: 1, partial: 2 };
    const positions = ranks(new Map(hits.map(({ node, score }) => [node, score])));
    return hits.sort((a, b) => priority[a.match] - priority[b.match]
      || (positions.get(a.node) ?? 0) - (positions.get(b.node) ?? 0));
  }
}
