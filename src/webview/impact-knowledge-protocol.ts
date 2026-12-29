import { exact, exactOrOptional, nonEmptyText, record } from "./protocol-validation";

export type KnowledgeScope = { readonly project: string; readonly domain: string };
export type KnowledgeRelation = "equivalent" | "related" | "distinct";
export type KnowledgeTerms = { readonly term: string; readonly alternative: string };
export type KnowledgeGlossaryRow = KnowledgeTerms & { readonly relation: KnowledgeRelation };
export type KnowledgeRule = { readonly capability: string; readonly criterion: string; readonly wording: string };
export type KnowledgeEvidence = { readonly origin: "requirement" | "confirmed-defect" | "rerun" | "reviewer-correction";
  readonly reference: string; readonly text: string };
export type KnowledgeProposal = KnowledgeTerms & {
  readonly supporting: readonly KnowledgeEvidence[];
  readonly conflicting: readonly KnowledgeEvidence[];
  readonly eligible: boolean;
};

type KnowledgeRequest = { readonly instance: string; readonly folder: number; readonly scope: KnowledgeScope };
export type KnowledgeAction = KnowledgeRequest & (
  | { readonly type: "knowledge-load" }
  | ({ readonly type: "knowledge-review"; readonly history?: string } & KnowledgeTerms)
  | { readonly type: "knowledge-correction"; readonly text: string }
  | { readonly type: "knowledge-approve"; readonly relation: KnowledgeRelation }
  | ({ readonly type: "knowledge-rule" } & KnowledgeRule)
  | { readonly type: "knowledge-rollback"; readonly version: number }
);

export type KnowledgeView = {
  readonly scope: KnowledgeScope;
  readonly version: number;
  readonly versions: readonly number[];
  readonly glossary: readonly KnowledgeGlossaryRow[];
  readonly rules: readonly KnowledgeRule[];
  readonly proposal?: KnowledgeProposal;
  readonly message?: string;
  readonly changed?: true;
};

export function validKnowledgeScope(value: unknown): value is KnowledgeScope {
  return record(value) && exact(value, ["project", "domain"]) && typeof value["project"] === "string" &&
    /^[A-Z][A-Z0-9_-]{0,31}$/u.test(value["project"]) && typeof value["domain"] === "string" &&
    /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u.test(value["domain"]);
}

export function validKnowledgeRelation(value: unknown): value is KnowledgeRelation {
  return value === "equivalent" || value === "related" || value === "distinct";
}

export function validKnowledgeTerm(value: unknown): value is string {
  return typeof value === "string" && /^[\p{Ll}][\p{Ll}\p{M}]{1,31}$/u.test(value) && value === value.normalize("NFKC");
}

export function validKnowledgeText(value: unknown, limit: number): value is string {
  return nonEmptyText(value, limit) && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
}

export function validKnowledgeRule(value: unknown): value is KnowledgeRule {
  return record(value) && exact(value, ["capability", "criterion", "wording"]) &&
    validKnowledgeText(value["capability"], 80) && validKnowledgeText(value["wording"], 512) &&
    validKnowledgeText(value["criterion"], 96) && value["criterion"].startsWith("@AC_");
}

export function isKnowledgeAction(value: Record<string, unknown>): value is KnowledgeAction {
  const { folder, scope, type } = value;
  if (typeof folder !== "number" || !Number.isSafeInteger(folder) || folder < 0 || !validKnowledgeScope(scope)) {return false;}
  const base = ["type", "instance", "folder", "scope"];
  if (type === "knowledge-load") {return exact(value, base);}
  if (type === "knowledge-review") {
    return exactOrOptional(value, [...base, "term", "alternative"], ["history"]) &&
      validKnowledgeTerm(value["term"]) && validKnowledgeTerm(value["alternative"]) && value["term"] !== value["alternative"] &&
      (value["history"] === undefined || validKnowledgeText(value["history"], 512));
  }
  if (type === "knowledge-correction") {return exact(value, [...base, "text"]) && validKnowledgeText(value["text"], 512);}
  if (type === "knowledge-approve") {return exact(value, [...base, "relation"]) && validKnowledgeRelation(value["relation"]);}
  if (type === "knowledge-rule") {
    return exact(value, [...base, "capability", "criterion", "wording"]) &&
      validKnowledgeRule({ capability: value["capability"], criterion: value["criterion"], wording: value["wording"] });
  }
  return type === "knowledge-rollback" && exact(value, [...base, "version"]) &&
    typeof value["version"] === "number" && Number.isSafeInteger(value["version"]) && value["version"] >= 0;
}
