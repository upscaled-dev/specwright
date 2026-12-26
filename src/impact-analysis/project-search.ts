import MiniSearch, { type SearchResult } from "minisearch";
import { projectPageLimit, projectQueryLimit } from "../webview/project-search-protocol";
import { words } from "../framework-map/search";
import { criterionTag, localCriterionId } from "../stories/criterion-id";
import { contextSpans, criterionWording, maxIssues, maxProjectCriteria, type ProjectIssue } from "./project-input";

const boosts = { criterion: 5, summary: 4, components: 2, labels: 2, description: 1 };
type Field = keyof typeof boosts;
const fields = Object.keys(boosts) as Field[];
const pageSize = 50;
const maxQueryTerms = 100;
const maxTokenLength = 64;
const maxPostings = 1_000_000;
const maxVocabulary = 100_000;
const previewLength = 384;
const identifiers = /(?<![\p{L}\p{M}\p{N}_-])(?:@?AC_[A-Z][A-Z0-9_-]*-\d+_[A-Z0-9_]{1,48}|id:\d+|AC-[A-Z0-9_]{1,48}|AC[ \t]?\d{1,48}|[A-Z][A-Z0-9_-]*-\d+)(?=-[ \t]|-$|[^\p{L}\p{M}\p{N}_-]|$)/giu;
const lexical = /([<>!=]=|[><=≥≤≠%$€£¥]|(?<![\p{L}\p{M}\p{N}_.])[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\p{L}\p{M}\p{N}_]|\.\d))|[\p{L}\p{M}\p{N}]+/gu;

type Span = { start: number; end: number };
type ClientIssue = Pick<ProjectIssue, "id" | "key" | "summary" | "updated">;
type Criterion = ProjectIssue["criteria"][number];
type Document = { id: number } & Partial<Record<Field, string | undefined>>;
type IndexedIssue = {
  issue: ClientIssue;
  description: string;
  context: Span[];
  document: number;
  criteria: { criterion: Criterion; document: number }[];
};
type Candidate = {
  item: IndexedIssue;
  criterion?: Criterion;
  exact: { issueKey: boolean; issueId: boolean; criterionId: boolean };
  parent?: SearchResult | undefined;
  child?: SearchResult | undefined;
  score: number;
};
type SearchRow = { issue: ClientIssue; exact: Candidate["exact"]; matches: ReturnType<typeof evidence> }
  & ({ criterion: Criterion; context?: never } | { criterion?: never; context: ReturnType<typeof excerpt> });

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const stableScore = (score: number) => Number(score.toPrecision(12));

function canonicalQuantity(value: string): string {
  switch (value) {
    case "≥": return ">=";
    case "≤": return "<=";
    case "≠": return "!=";
    case "==": return "=";
  }
  if (!/\d/.test(value)) {return value;}
  const negative = value.startsWith("-") || value.startsWith("−");
  const [integer = "", fraction = ""] = value.replace(/[+,−-]/g, "").split(".");
  const whole = integer.replace(/^0+(?=\d)/, "");
  const decimal = fraction.replace(/0+$/, "");
  const sign = negative && (whole !== "0" || decimal) ? "-" : "";
  return decimal ? `${sign}${whole}.${decimal}` : `${sign}${whole}`;
}

function* sourceTerms(text: string) {
  for (const match of text.matchAll(lexical)) {
    const quantity = match[1];
    const offset = match.index;
    if (quantity !== undefined) {
      if (quantity.length <= maxTokenLength) {yield { term: canonicalQuantity(quantity), offset };}
      continue;
    }
    for (const term of words(match[0].normalize("NFKC"))) {
      if (term.length <= maxTokenLength) {yield { term, offset };}
    }
  }
}

function terms(text: string): string[] {
  return Array.from(sourceTerms(text), ({ term }) => term);
}

function queryTerms(query: string, knownKeys: ReadonlySet<string>) {
  const issueKeys = new Set<string>();
  const issueIds = new Set<string>();
  const criteria = new Set<string>();
  const tags = new Map<string, Set<string>>();
  const text: string[] = [];
  let offset = 0;
  for (const match of query.matchAll(identifiers)) {
    const token = match[0].toUpperCase();
    const tagged = criterionTag(token);
    if (tagged) {
      issueKeys.add(tagged.key);
      const list = tags.get(tagged.key) ?? new Set<string>();
      list.add(tagged.id);
      tags.set(tagged.key, list);
    } else if (token.startsWith("ID:")) {
      issueIds.add(token.slice(3));
    } else {
      const criterion = token.startsWith("AC") && !knownKeys.has(token) ? localCriterionId(token) : undefined;
      if (criterion) {criteria.add(criterion);}
      else {issueKeys.add(token);}
    }
    text.push(query.slice(offset, match.index));
    offset = match.index + match[0].length;
  }
  text.push(query.slice(offset));
  const wording = [...new Set(terms(text.join(" ")))];
  const querySize = wording.length + issueKeys.size + issueIds.size + criteria.size
    + [...tags.values()].reduce((total, ids) => total + ids.size, 0);
  if (querySize > maxQueryTerms) {throw new Error("Project search query exceeds the term limit.");}
  return { wording, issueKeys, issueIds, criteria, tags };
}

function evidence(parent?: SearchResult, child?: SearchResult) {
  const byField = new Map<string, Set<string>>();
  for (const hit of [parent, child]) {
    for (const [term, origins] of Object.entries(hit?.match ?? {})) {
      for (const field of origins) {
        const hits = byField.get(field) ?? new Set<string>();
        hits.add(term.slice(2));
        byField.set(field, hits);
      }
    }
  }
  return fields.flatMap(field => {
    const hits = byField.get(field);
    return hits ? [{ field, terms: [...hits].sort() }] : [];
  });
}

function excerpt({ description, context }: IndexedIssue, matching: readonly string[]) {
  const first = context[0] ?? { start: 0, end: description.length };
  if (matching.length) {
    const wanted = new Set(matching);
    for (const span of context) {
      for (const { term, offset } of sourceTerms(description.slice(span.start, span.end))) {
        if (!wanted.has(term)) {continue;}
        const start = span.start + Math.max(0, offset - 80);
        const end = Math.min(span.end, start + previewLength);
        return { text: description.slice(start, end), start, end };
      }
    }
  }
  const end = Math.min(first.end, first.start + previewLength);
  return { text: description.slice(first.start, end), start: first.start, end };
}

export class ProjectSearch {
  // MiniSearch collects every term match before ranking, even on the first page.
  private readonly occurrences = new Map<string, number>();
  private readonly keys = new Set<string>();
  private readonly items: IndexedIssue[] = [];
  private readonly index = new MiniSearch<Document>({
    fields,
    // Account for empty fields in MiniSearch's running length averages.
    extractField: (document, name) => (name === "id" ? document.id : document[name as Field] ?? ""),
    tokenize: text => (text ? text.split(" ") : []),
    // MiniSearch uses plain objects for matched terms. A fixed prefix keeps
    // user terms like constructor and __proto__ away from inherited keys.
    processTerm: term => `t:${term}`,
    searchOptions: { boost: boosts, prefix: false, fuzzy: false },
  });

  constructor(issues: readonly ProjectIssue[]) {
    if (issues.length > maxIssues) {throw new Error("Project search exceeds the issue limit.");}
    const ids = new Set<string>();
    let remaining = maxPostings;
    let nextDocument = 0;
    let totalCriteria = 0;
    const field = (text: string, distinct = false) => {
      const parsed = terms(text);
      const unique = new Set(parsed);
      const tokens = distinct ? [...unique] : parsed;
      remaining -= tokens.length;
      for (const token of unique) {this.occurrences.set(token, (this.occurrences.get(token) ?? 0) + 1);}
      if (remaining < 0 || this.occurrences.size > maxVocabulary) {
        throw new Error("Project search exceeds the index term limit.");
      }
      return tokens.length ? tokens.join(" ") : undefined;
    };
    for (const { id, key, summary, updated, description, labels, components, criteria } of
      [...issues].sort((a, b) => compareText(a.key, b.key))) {
      if (ids.has(id) || this.keys.has(key)) {throw new Error("Duplicate issue in project search.");}
      ids.add(id);
      this.keys.add(key);
      totalCriteria += criteria.length;
      if (totalCriteria > maxProjectCriteria) {
        throw new Error("Project search exceeds the criterion limit.");
      }
      const ordered = [...criteria].sort((a, b) => a.start - b.start);
      const context = contextSpans(description, ordered);
      const document = nextDocument++;
      this.index.add({
        id: document, summary: field(summary), labels: field(labels.join(" "), true), components: field(components.join(" "), true),
        description: field(context.map(({ start, end }) => description.slice(start, end)).join(" ")),
      });
      const children = ordered.map(criterion => {
        const document = nextDocument++;
        this.index.add({ id: document, criterion: field(criterionWording(criterion.text)) });
        return { criterion: { ...criterion }, document };
      });
      this.items.push({ issue: { id, key, summary, updated }, description, context, document, criteria: children });
    }
  }

  public search(query: string, page = 1) {
    if (typeof query !== "string" || query.length > projectQueryLimit) {
      throw new Error("Expected a size-limited project search query.");
    }
    if (!Number.isSafeInteger(page) || page < 1 || page > projectPageLimit) {throw new Error("Invalid project search page.");}
    const { wording, issueKeys, issueIds, criteria, tags } = queryTerms(query, this.keys);
    if (wording.length > 1 && wording.reduce((n, term) => n + (this.occurrences.get(term) ?? 0), 0) > 100_000) {
      throw new Error("Too many project matches. Narrow the search terms.");
    }
    const matches = wording.length ? this.index.search(wording.join(" ")) : [];
    const byDocument = new Map<number, SearchResult>(matches.map(hit => [hit.id as number, hit]));
    const candidates: Candidate[] = [];
    const qualified = issueKeys.size > 0 || issueIds.size > 0;
    const browse = !wording.length && !criteria.size && !tags.size;
    for (const item of this.items) {
      const issueKey = issueKeys.has(item.issue.key);
      const issueId = issueIds.has(item.issue.id);
      const exactIssue = issueKey || issueId;
      const parent = byDocument.get(item.document);
      const start = candidates.length;
      for (const { criterion, document } of item.criteria) {
        const criterionId = !!tags.get(item.issue.key)?.has(criterion.id)
          || ((!qualified || exactIssue) && criteria.has(criterion.id));
        const child = byDocument.get(document);
        if (child || criterionId || (exactIssue && browse)) {
          candidates.push({
            item, criterion, parent, child, exact: { issueKey, issueId, criterionId },
            score: stableScore((parent?.score ?? 0) + (child?.score ?? 0)),
          });
        }
      }
      if (candidates.length === start && (parent || exactIssue)) {
        candidates.push({ item, parent, exact: { issueKey, issueId, criterionId: false }, score: stableScore(parent?.score ?? 0) });
      }
    }
    candidates.sort((a, b) =>
      Number(b.exact.criterionId) - Number(a.exact.criterionId)
      || Number(b.exact.issueKey || b.exact.issueId) - Number(a.exact.issueKey || a.exact.issueId)
      || b.score - a.score || compareText(a.item.issue.key, b.item.issue.key));

    const start = (page - 1) * pageSize;
    const results = candidates.slice(start, start + pageSize).map(({ item, criterion, exact, parent, child }): SearchRow => {
      const matches = evidence(parent, child);
      return {
        issue: { ...item.issue }, exact, matches,
        ...(criterion ? { criterion: { ...criterion } }
          : { context: excerpt(item, matches.find(({ field }) => field === "description")?.terms ?? []) }),
      };
    });
    return { total: candidates.length, page, pageSize, results };
  }
}
