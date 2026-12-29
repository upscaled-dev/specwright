import { redactSharedEvidenceText } from "../framework-map/presentation";
import { words } from "../framework-map/search";
import { criterionTag } from "../stories/criterion-id";
import { compareText } from "../utils/text";
import { exact, record } from "../webview/protocol-validation";
import { validKnowledgeRelation, validKnowledgeRule, validKnowledgeScope, validKnowledgeTerm, type KnowledgeEvidence,
  type KnowledgeGlossaryRow, type KnowledgeProposal, type KnowledgeRule, type KnowledgeScope, type KnowledgeTerms } from "../webview/impact-knowledge-protocol";
import { isContentTerm } from "./terms";
import { projectFromKey } from "../xray/xray-adapter";

export type ApprovedKnowledge = {
  readonly schemaVersion: 1;
  readonly version: number;
  readonly scope: KnowledgeScope;
  readonly glossary: readonly KnowledgeGlossaryRow[];
  readonly rules: readonly KnowledgeRule[];
};

const maxRows = 100;
const sameKey = (left: KnowledgeTerms, right: KnowledgeTerms) => left.term === right.term && left.alternative === right.alternative;
export const sameKnowledgeScope = (left: KnowledgeScope, right: KnowledgeScope) => left.project === right.project && left.domain === right.domain;
const pairKey = ({ term, alternative }: KnowledgeTerms) => `${term}\0${alternative}`;
function safeText(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return redactSharedEvidenceText(normalized) === normalized.replace(/\s+/gu, " ").trim();
}

export function emptyKnowledge(scope: KnowledgeScope): ApprovedKnowledge {
  return { schemaVersion: 1, version: 0, scope, glossary: [], rules: [] };
}

function glossaryRow(value: unknown): value is KnowledgeGlossaryRow {
  if (!record(value) || !exact(value, ["term", "alternative", "relation"])) {return false;}
  const { term, alternative, relation } = value;
  return validKnowledgeTerm(term) && validKnowledgeTerm(alternative) && term < alternative &&
    isContentTerm(term) && isContentTerm(alternative) && safeText(term) && safeText(alternative) && validKnowledgeRelation(relation);
}

export function knowledgeSynonyms(glossary: readonly KnowledgeGlossaryRow[]): string[][] {
  const byTerm = new Map<string, Set<string>>();
  for (const { term, alternative, relation } of glossary) {
    if (relation !== "equivalent") {continue;}
    const merged = new Set([term, alternative, ...(byTerm.get(term) ?? []), ...(byTerm.get(alternative) ?? [])]);
    for (const word of merged) {byTerm.set(word, merged);}
  }
  return [...new Set(byTerm.values())].map(group => [...group].sort(compareText)).sort((a, b) => compareText(a.join("\0"), b.join("\0")));
}

function validGlossary(rows: readonly KnowledgeGlossaryRow[]): boolean {
  const keys = rows.map(pairKey);
  if (new Set(keys).size !== keys.length) {return false;}
  const byTerm = new Map<string, string[]>();
  for (const group of knowledgeSynonyms(rows)) {
    if (group.length > 8) {return false;}
    for (const word of group) {byTerm.set(word, group);}
  }
  return rows.every(({ term, alternative, relation }) => relation === "equivalent" || !byTerm.get(term)?.includes(alternative));
}

export function validSharedRule(rule: unknown, scope: KnowledgeScope): rule is KnowledgeRule {
  if (!validKnowledgeRule(rule)) {return false;}
  const criterion = criterionTag(rule.criterion);
  return !!criterion && projectFromKey(criterion.key) === scope.project && safeText(rule.capability) && safeText(rule.wording);
}

function criterionKey({ criterion }: KnowledgeRule): string {
  const tag = criterionTag(criterion);
  return tag ? `${tag.key}\0${tag.id}` : criterion;
}

export function approvedKnowledge(value: unknown): value is ApprovedKnowledge {
  if (!record(value) || !exact(value, ["schemaVersion", "version", "scope", "glossary", "rules"])) {return false;}
  const { schemaVersion, version, scope, glossary, rules } = value;
  return schemaVersion === 1 && typeof version === "number" && Number.isSafeInteger(version) && version > 0 &&
    validKnowledgeScope(scope) && Array.isArray(glossary) && glossary.length <= maxRows && glossary.every(glossaryRow) &&
    validGlossary(glossary) && Array.isArray(rules) && rules.length <= maxRows &&
    rules.every(rule => validSharedRule(rule, scope)) && new Set(rules.map(criterionKey)).size === rules.length;
}

export function nextKnowledge(current: ApprovedKnowledge, content: Pick<ApprovedKnowledge, "glossary" | "rules">): ApprovedKnowledge {
  const next = { ...current, version: current.version + 1,
    glossary: [...content.glossary].sort((a, b) => compareText(pairKey(a), pairKey(b))),
    rules: [...content.rules].sort((a, b) => compareText(a.criterion, b.criterion)) };
  if (!approvedKnowledge(next)) {throw new Error("The approval conflicts with the scoped glossary or contains invalid shared content.");}
  return next;
}

export function withKnowledgeTerm(current: ApprovedKnowledge, decision: KnowledgeGlossaryRow): ApprovedKnowledge {
  const { term, alternative } = decision;
  const row = term < alternative ? decision : { term: alternative, alternative: term, relation: decision.relation };
  return nextKnowledge(current, { glossary: [...current.glossary.filter(entry => !sameKey(entry, row)), row], rules: current.rules });
}

export function withKnowledgeRule(current: ApprovedKnowledge, rule: KnowledgeRule): ApprovedKnowledge {
  const key = criterionKey(rule);
  return nextKnowledge(current, { glossary: current.glossary, rules: [...current.rules.filter(entry => criterionKey(entry) !== key), rule] });
}

type Example = { readonly evidence: KnowledgeEvidence; readonly matching: readonly string[] };

function visibleExamples(examples: readonly Example[], terms: readonly string[]): Example[] {
  const preferred = new Set<Example>();
  for (const term of terms) {
    const example = examples.find(row => row.matching.includes(term));
    if (example) {preferred.add(example);}
  }
  const origins = new Set<KnowledgeEvidence["origin"]>();
  for (const example of examples) {
    if (!origins.has(example.evidence.origin)) {preferred.add(example);}
    origins.add(example.evidence.origin);
  }
  return [...new Set([...preferred, ...examples])].slice(0, 16);
}

export function reviewKnowledgeTerms(terms: KnowledgeTerms, uses: readonly KnowledgeEvidence[]): KnowledgeProposal {
  const supporting: Example[] = [];
  const conflicting: Example[] = [];
  const seen = new Set<string>();
  const pair = [terms.term, terms.alternative];
  for (const use of uses) {
    const text = redactSharedEvidenceText(use.text).slice(0, 360);
    const key = `${use.origin}\0${use.reference}\0${text}`;
    const tokens = new Set(words(text, "all"));
    const matching = pair.filter(term => tokens.has(term));
    if ((!matching.length && use.origin !== "reviewer-correction") || seen.has(key)) {continue;}
    seen.add(key);
    const conflict = use.origin === "reviewer-correction" ||
      (matching.length === 2 && /\b(?:not|different|distinct|unlike|rather than|instead of|separate)\b/iu.test(text));
    const group = conflict ? conflicting : supporting;
    group.push({ evidence: { origin: use.origin, reference: use.reference, text }, matching });
  }
  const support = visibleExamples(supporting, pair);
  const conflict = visibleExamples(conflicting, []);
  return { ...terms, supporting: support.map(row => row.evidence), conflicting: conflict.map(row => row.evidence),
    eligible: support.length >= 2 && new Set(support.flatMap(row => row.matching)).size === 2 };
}
