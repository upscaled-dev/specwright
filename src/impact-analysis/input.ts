import { portablePath } from "../framework-map/storage";
import { words } from "../framework-map/search";
import { exact, record } from "../webview/protocol-validation";
import type { SourceChange } from "./changes";
import { isImpactSource, type ImpactSource } from "./snapshot";

export interface Requirement {
  id: string;
  text: string;
  linked?: string[];
}

export interface ImpactRequest {
  source?: ImpactSource;
  requirements?: Requirement[];
  synonyms?: string[][];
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
    if (!record(change) || !exact(change, ["file", "before", "after"])) {return false;}
    const file = change["file"];
    if (typeof file !== "string" || !portablePath(file) || files.has(file)
      || (change["before"] === null && change["after"] === null)) {return false;}
    files.add(file);
    for (const source of [change["before"], change["after"]]) {
      if (source === null) {continue;}
      if (typeof source !== "string" || source.length > maxSourceBytes) {return false;}
      const bytes = Buffer.byteLength(source);
      total += bytes;
      if (bytes > maxSourceBytes || total > maxTotalBytes) {return false;}
    }
  }
  return true;
}

function validRequirements(value: unknown): value is Requirement[] {
  if (!Array.isArray(value) || value.length > 8) {return false;}
  const seen = new Set<string>();
  for (const item of value) {
    if (!record(item) || !exact(item, "linked" in item ? ["id", "text", "linked"] : ["id", "text"])) {return false;}
    const id = item["id"];
    const text = item["text"];
    if (typeof id !== "string" || !/^[\w.:-]{1,100}$/.test(id) || seen.has(id)
      || typeof text !== "string" || text.length > 2048 || !text.trim() || words(text).length > 100
      || ("linked" in item && !validNodeIds(item["linked"]))) {return false;}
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
      if (typeof term !== "string" || term.length > 64 || !/^[\p{L}\p{M}\p{N}]+$/u.test(term)
        || words(term).length !== 1 || seen.has(term.toLowerCase())) {return false;}
      seen.add(term.toLowerCase());
    }
  }
  return true;
}

export function impactRequest(value: unknown) {
  if (!record(value) || Object.keys(value).some((key) =>
    !["source", "requirements", "synonyms", "changedNodeIds", "changes", "page", "pageSize"].includes(key))) {
    throw new Error("Expected an impact request with known fields.");
  }
  const { source, requirements = [], synonyms = [], changedNodeIds = [], changes = [], page = 1, pageSize = 50 } = value;
  if (source !== undefined && !isImpactSource(source)) {throw new Error("Invalid impact source proof.");}
  if (!validRequirements(requirements)) {throw new Error("Invalid or oversized requirements.");}
  if (!validGlossary(synonyms)) {throw new Error("Use disjoint groups of single-word synonyms.");}
  if (!validNodeIds(changedNodeIds) || !validChanges(changes)) {throw new Error("Invalid or oversized set of changes.");}
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 50000
    || typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error("Expected a positive page and a page size between 1 and 100.");
  }
  if (!requirements.length && !changedNodeIds.length && !Array.isArray(value["changes"])) {
    throw new Error("Supply at least one requirement or change.");
  }
  return { source, requirements, synonyms, changedNodeIds, changes, page, pageSize };
}
