import type { KnowledgeRule, KnowledgeScope } from "./impact-knowledge-protocol";
import type { RuntimeAttempt } from "./impact-protocol";
import type { MapNode } from "./framework-map-protocol";
import { boundedText, exact, exactOrOptional, nonEmptyText, record } from "./protocol-validation";

export type CapabilityDates = { readonly from?: string; readonly to?: string };
export type CapabilityPin = {
  readonly scope: KnowledgeScope;
  readonly rule: KnowledgeRule;
  readonly story: string;
  readonly knowledgeVersion: number;
  readonly branch: string | null;
  readonly source: { readonly repositoryId: string; readonly revision: string; readonly graphFingerprint: string };
};
export type CapabilityNode = { readonly id: string; readonly type: MapNode["type"]; readonly file: string; readonly line: number; readonly label: string };
export type CapabilityExample = Pick<CapabilityNode, "id" | "file" | "line" | "label"> & { readonly selected: boolean };
export type CapabilityObservation = {
  readonly runId: string;
  readonly recordedAt: number;
  readonly environment: string;
  readonly incomplete: boolean;
  readonly attempt: RuntimeAttempt;
};
export type CapabilityPaths = {
  readonly nodes: readonly CapabilityNode[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
  readonly unresolved: readonly { readonly node: string; readonly reason: "missing-step" | "ambiguous-step" | "unresolved-call" | "omitted-path";
    readonly count: number }[];
  readonly omittedEdges: number;
  readonly omittedObservations: number;
  readonly observations: readonly CapabilityObservation[];
};
export type CapabilitySnapshot = CapabilityPaths & {
  readonly schemaVersion: 1;
  readonly kind: "impact-capability";
  readonly pin: CapabilityPin;
  readonly filter: string;
  readonly dates: CapabilityDates;
  readonly examples: readonly CapabilityExample[];
};
export type CapabilityPreview = {
  readonly pin: CapabilityPin;
  readonly filter: string;
  readonly dates: CapabilityDates;
  readonly exampleCount: number;
  readonly selectedCount: number;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly unresolvedCount: number;
  readonly observationCount: number;
  readonly omittedEdges: number;
  readonly omittedObservations: number;
  readonly complete: boolean;
};

export function capabilityPreview(snapshot: CapabilitySnapshot): CapabilityPreview {
  const { pin, filter, dates, examples, nodes, edges, unresolved, observations, omittedEdges, omittedObservations } = snapshot;
  const reached = new Set(observations.filter(({ attempt }) => attempt.locations.length > 0)
    .map(({ attempt }) => `${attempt.file}:${attempt.line}`));
  return {
    pin, filter, dates, exampleCount: examples.length, selectedCount: examples.filter(row => row.selected).length,
    nodeCount: nodes.length, edgeCount: edges.length, unresolvedCount: unresolved.length, observationCount: observations.length,
    omittedEdges, omittedObservations, complete: !omittedEdges && !omittedObservations && !unresolved.length &&
      examples.length > 0 && examples.every(row => reached.has(`${row.file}:${row.line}`)) &&
      observations.every(row => !row.incomplete && !row.attempt.truncated),
  };
}

type Context = { readonly instance: string };
type ActiveContext = Context & { readonly revision: number };
type Preview = { readonly filter: string; readonly indexes: readonly number[]; readonly dates: CapabilityDates };
export type CapabilityAction =
  | (Context & { readonly type: "capability-explore"; readonly folder: number; readonly scope: KnowledgeScope;
    readonly criterion: string; readonly version: number })
  | (ActiveContext & { readonly type: "capability-inspect"; readonly index: number; readonly dates: CapabilityDates })
  | (ActiveContext & { readonly type: "capability-source"; readonly index: number; readonly node: string })
  | (ActiveContext & Preview & { readonly type: "capability-preview" })
  | (ActiveContext & Preview & { readonly type: "capability-export"; readonly path: string })
  | (Context & { readonly type: "capability-reopen"; readonly folder: number; readonly path: string });

export function validCapabilityDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {return false;}
  const utc = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(utc.valueOf()) && utc.toISOString().slice(0, 10) === value;
}

export function validCapabilityDates(value: unknown): value is CapabilityDates {
  if (!record(value) || !exactOrOptional(value, [], ["from", "to"])) {return false;}
  const { from, to } = value;
  return (from === undefined || validCapabilityDate(from)) && (to === undefined || validCapabilityDate(to)) &&
    (from === undefined || to === undefined || from <= to);
}

const index = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const capabilityFilterLimit = 256;
export const capabilityExampleLimit = 10_000;

export function matchesCapability(row: Pick<CapabilityExample, "file" | "label">, filter: string): boolean {
  return `${row.label} ${row.file}`.toLowerCase().includes(filter);
}

export function isCapabilityAction(value: Record<string, unknown>, scope: (value: unknown) => value is KnowledgeScope): value is CapabilityAction {
  const { type, folder, revision, dates, filter, indexes, path } = value;
  const local = ["type", "instance", "folder"];
  if (type === "capability-explore") {
    return exact(value, [...local, "scope", "criterion", "version"]) && index(folder) && scope(value["scope"]) &&
      nonEmptyText(value["criterion"], 96) && index(value["version"]) && value["version"] > 0;
  }
  if (type === "capability-reopen") {return exact(value, [...local, "path"]) && index(folder) && nonEmptyText(path, 512);}
  if (!index(revision)) {return false;}
  const active = ["type", "instance", "revision"];
  if (type === "capability-inspect") {return exact(value, [...active, "index", "dates"]) && index(value["index"]) && validCapabilityDates(dates);}
  if (type === "capability-source") {return exact(value, [...active, "index", "node"]) && index(value["index"]) && nonEmptyText(value["node"], 16);}
  if (type !== "capability-preview" && type !== "capability-export") {return false;}
  return exact(value, [...active, "dates", "filter", "indexes", ...(type === "capability-export" ? ["path"] : [])]) &&
    (type !== "capability-export" || nonEmptyText(path, 512)) && validCapabilityDates(dates) && boundedText(filter, capabilityFilterLimit) &&
    Array.isArray(indexes) && indexes.length <= capabilityExampleLimit && indexes.every(index) && new Set(indexes).size === indexes.length;
}
