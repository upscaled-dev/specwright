import { portablePath } from "../framework-map/storage";
import { wordGroups, words } from "../framework-map/search";
import { exact, exactOrOptional, record } from "../webview/protocol-validation";
import type { SourceChange } from "./changes";
import { phraseTerms } from "./search-lexicon";
import { isFullCommitId, isImpactSource, type ImpactSource } from "./snapshot";
import { isContentTerm } from "./terms";

export type Requirement = {
  id: string;
  linked?: string[];
} & ({ text: string } | { before: string; after: string | null } | { before: null; after: string });

export const constraintGroups = ["all", "any", "none"] as const;
type Constraints = Partial<Record<typeof constraintGroups[number], string[]>>;

export interface ImpactRequest {
  source?: ImpactSource;
  requirements?: Requirement[];
  synonyms?: string[][];
  constraints?: Constraints;
  changedNodeIds?: string[];
  changes?: SourceChange[];
  page?: number;
  pageSize?: number;
}

export const maxFiles = 50;
export const maxObservationBytes = 4 * 1024 * 1024;
export const maxSourceBytes = 512 * 1024;
export const maxTotalBytes = 2 * 1024 * 1024;

export function utcTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length !== 24) {return undefined;}
  const date = new Date(value);
  const timestamp = date.getTime();
  return Number.isFinite(timestamp) && date.toISOString() === value ? timestamp : undefined;
}

export function validNodeIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 1000
    && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 4096);
}

function validReviewedNodeIds(value: unknown): value is string[] {
  if (!validNodeIds(value)) {return false;}
  const ids: Set<unknown> = new Set(value);
  return ids.size === value.length && !ids.has(undefined);
}

export function readReviewedNodes(value: unknown, allowEmpty = false) {
  if (!record(value) || !exact(value, ["source", "nodeIds"])) {
    throw new Error("Expected a review selection with source and nodeIds.");
  }
  const { source, nodeIds } = value;
  if (!isImpactSource(source)) {throw new Error("Invalid impact source proof.");}
  if (!validReviewedNodeIds(nodeIds) || (!allowEmpty && !nodeIds.length)) {
    throw new Error(`Supply ${allowEmpty ? 0 : 1} to 1000 unique reviewed node IDs.`);
  }
  return { source, nodeIds };
}

function validChanges(value: unknown): value is SourceChange[] {
  if (!Array.isArray(value) || value.length > maxFiles) {return false;}
  const files = new Set<string>();
  let total = 0;
  for (const change of value) {
    if (!record(change) || !exactOrOptional(change, ["file", "before", "after"], ["unread"])) {return false;}
    const { file, unread } = change;
    if ((unread !== undefined && unread !== true) || typeof file !== "string" || !portablePath(file) || files.has(file)
      || (change["before"] === null && change["after"] === null)) {return false;}
    files.add(file);
    for (const source of [change["before"], change["after"]]) {
      if (source === null) {continue;}
      if (unread) {
        if (!isFullCommitId(source)) {return false;}
        continue;
      }
      if (typeof source !== "string" || source.length > maxSourceBytes) {return false;}
      const bytes = Buffer.byteLength(source);
      total += bytes;
      if (bytes > maxSourceBytes || total > maxTotalBytes) {return false;}
    }
  }
  return true;
}

function validText(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && !!value.trim() && words(value).length <= 100;
}

function validClause(value: unknown): boolean {
  if (value === null) {return true;}
  if (!validText(value)) {return false;}
  const length = Array.from(phraseTerms(value)).length;
  return length > 0 && length <= 100;
}

export function requirementSides(requirement: Requirement): { side: "before" | "after" | undefined; label: string; text: string }[] {
  const { id } = requirement;
  if ("text" in requirement) {return [{ side: undefined, label: id, text: requirement.text }];}
  return (["before", "after"] as const).flatMap((side) => {
    const text = requirement[side];
    return text === null ? [] : [{ side, label: `${id} (${side})`, text }];
  });
}

function validRequirements(value: unknown): value is Requirement[] {
  if (!Array.isArray(value) || value.length > 8) {return false;}
  const seen = new Set<string>();
  for (const item of value) {
    if (!record(item)) {return false;}
    const keys = "text" in item ? ["id", "text"] : ["id", "before", "after"];
    if ("linked" in item) {keys.push("linked");}
    if (!exact(item, keys)) {return false;}
    const id = item["id"];
    if (typeof id !== "string" || !/^[\w.:-]{1,100}$/.test(id) || seen.has(id)
      || ("linked" in item && !validNodeIds(item["linked"]))) {return false;}
    if ("text" in item ? !validText(item["text"])
      : (item["before"] === null && item["after"] === null) || !validClause(item["before"]) || !validClause(item["after"])) {
      return false;
    }
    seen.add(id);
  }
  return true;
}

function validGlossary(value: unknown): value is string[][] {
  if (!Array.isArray(value) || value.length > 100) {return false;}
  const seen = new Set<string>();
  for (const group of value) {
    if (!Array.isArray(group) || group.length < 2 || group.length > 8) {return false;}
    for (const term of group) {
      if (typeof term !== "string" || term.length > 64 || !/^[\p{L}\p{M}\p{N}]+$/u.test(term)) {return false;}
      const [group, extra] = wordGroups(term);
      const word = group?.[0];
      if (!word || extra || word.length > 64 || seen.has(word)) {return false;}
      seen.add(word);
    }
  }
  return true;
}

function validConstraints(value: unknown): value is Constraints {
  if (!record(value) || constraintGroups.some((key) => key in value && !Object.prototype.propertyIsEnumerable.call(value, key))) {
    return false;
  }
  let remaining = 16;
  for (const [group, literals] of Object.entries(value)) {
    if (!constraintGroups.some((key) => key === group) || !Array.isArray(literals)
      || !literals.length || literals.length > remaining) {return false;}
    remaining -= literals.length;
    for (const literal of literals) {
      if (typeof literal !== "string" || !literal.trim() || literal.length > 2048
        || /[\x00-\x08\x0b-\x1f]/.test(literal)) {return false;}
      const terms = Array.from(phraseTerms(literal));
      if (!terms.length || terms.length > 100 || terms.includes(undefined)) {return false;}
    }
  }
  return remaining < 16;
}

export function impactRequest(value: unknown) {
  if (!record(value) || Object.keys(value).some((key) =>
    !["source", "requirements", "synonyms", "constraints", "changedNodeIds", "changes", "page", "pageSize"].includes(key))) {
    throw new Error("Expected an impact request with known fields.");
  }
  const { source, requirements = [], synonyms = [], constraints, changedNodeIds = [], changes = [], page = 1, pageSize = 50 } = value;
  if (source !== undefined && !isImpactSource(source)) {throw new Error("Invalid impact source proof.");}
  if (!validRequirements(requirements)) {throw new Error("Invalid or oversized requirements.");}
  if (!validGlossary(synonyms)) {throw new Error("Use disjoint groups of single-word synonyms.");}
  const common = synonyms.flat().find((term) => !words(term).some(isContentTerm));
  if (common !== undefined) {throw new Error(`The synonym "${common}" contains only common words. Remove it.`);}
  if (constraints !== undefined && (!requirements.length || !validConstraints(constraints))) {
    throw new Error("Constraints require text requirements and up to 16 valid phrases in nonempty all, any, or none groups.");
  }
  if (!validNodeIds(changedNodeIds) || !validChanges(changes)) {throw new Error("Invalid or oversized set of changes.");}
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 50000
    || typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error("Expected a positive page and a page size between 1 and 100.");
  }
  if (!requirements.length && !changedNodeIds.length && !Array.isArray(value["changes"])) {
    throw new Error("Supply at least one requirement or change.");
  }
  return { source, requirements, synonyms, constraints, changedNodeIds, changes, page, pageSize };
}
