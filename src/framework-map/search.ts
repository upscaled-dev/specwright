import type { MapNode } from "../webview/framework-map-protocol";

const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
export const titleIndexLimits = { tokens: 500_000, vocabulary: 100_000 } as const;

function* wordGroups(value: string): Iterable<[string, ...string[]]> {
  for (const token of value.normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    const whole = token.toLowerCase();
    const parts = /\p{N}/u.test(token) ? [token] : token.split(/(?=\p{Lu})(?<=\p{Ll}\p{M}*)/u);
    yield parts.length > 1 ? [whole, ...parts.map(part => part.toLowerCase())] : [whole];
  }
}

export function words(value: string, select?: "all" | ((whole: string) => boolean)): string[] {
  return Array.from(wordGroups(value)).flatMap(group => {
    if (select === "all" || group.length === 1) {return group;}
    return select?.(group[0]) ? [group[0]] : group.slice(1);
  });
}

// Index titles only. File names, node types and line numbers must not distort term statistics.
function indexTitles(nodes: readonly MapNode[]) {
  const postings = new Map<string, Map<MapNode, number>>();
  const lengths = new Map<MapNode, number>();
  let count = 0;
  let positions = 0;
  for (const node of nodes) {
    const groups = Array.from(wordGroups(node.title));
    const terms = groups.flat();
    count += groups.length;
    positions += terms.length;
    // A compact graph can still contain millions of distinct terms. Keep exact lookup available.
    if (positions > titleIndexLimits.tokens) {return undefined;}
    lengths.set(node, groups.length);
    for (const term of terms) {
      let matches = postings.get(term);
      if (!matches) {
        if (postings.size >= titleIndexLimits.vocabulary) {return undefined;}
        matches = new Map();
        postings.set(term, matches);
      }
      matches.set(node, (matches.get(node) ?? 0) + 1);
    }
  }
  return { postings, lengths, average: count / nodes.length || 1 };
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

export interface SearchHit {
  node: MapNode;
  match: "exact" | "location" | "terms" | "partial";
  score: number;
}

export class TitleSearch {
  private readonly index;
  private readonly titles = new Map<MapNode, string>();

  constructor(nodes: readonly MapNode[]) {
    this.index = indexTitles(nodes);
    for (const node of nodes) {this.titles.set(node, normalize(node.title));}
  }

  public get limited(): boolean {return !this.index;}

  public vocabulary(): Iterable<string> {return this.index?.postings.keys() ?? [];}

  public hasTerm(term: string): boolean {return this.index?.postings.has(term) ?? false;}

  private locate(query: string, candidates: readonly MapNode[]): SearchHit[] | undefined {
    const location = /^(.*\.[a-z0-9]+|):(\d+)$/i.exec(query.trim());
    if (!location) {return undefined;}
    const phrase = normalize(query);
    const exact = candidates.filter((node) => this.titles.get(node) === phrase);
    if (exact.length) {return exact.map((node) => ({ node, match: "exact", score: 1 }));}
    const file = (location[1] ?? "").replaceAll("\\", "/");
    const line = Number(location[2]);
    const qualified = file.includes("/");
    const path = (node: MapNode) => (qualified ? node.file : node.file.slice(node.file.lastIndexOf("/") + 1));
    const atLine = candidates.filter((node) => node.line === line);
    const matches = file ? atLine.filter((node) => path(node) === file) : atLine;
    const folded = file.toLowerCase();
    const rows = matches.length ? matches : atLine.filter((node) => path(node).toLowerCase() === folded);
    return rows.map((node) => ({ node, match: "location", score: 1 }));
  }

  public termScores(tokens: readonly string[], evidence: boolean) {
    const index = this.index;
    const terms = tokens.map((token) => {
      const matches = index?.postings.get(token);
      const frequency = matches?.size ?? 0;
      const idf = bm25Idf(this.titles.size, frequency);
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

    const tokens = [...new Set(words(query, term => this.hasTerm(term)))];
    const scores = this.termScores(tokens, evidence);
    const parts = phrase.split(" ");
    const hits: SearchHit[] = [];
    for (const node of candidates) {
      const title = this.titles.get(node) ?? "";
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
    return hits.sort((a, b) => priority[a.match] - priority[b.match] || b.score - a.score);
  }
}
