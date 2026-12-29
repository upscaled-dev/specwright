import { createHash } from "node:crypto";
import { serializeGraph } from "../framework-map/storage";
import type { MapGraph } from "../webview/framework-map-protocol";
import { exact, record } from "../webview/protocol-validation";

export interface ImpactSource {
  repositoryId: string;
  revision: string;
  graphFingerprint: string;
}

export type ImpactGraph = MapGraph | { graph: MapGraph; source: ImpactSource };
export type ImpactRevision = { base: string; head: string };

export function isFullCommitId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function validRepositoryId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value);
}

export function isImpactSource(value: unknown): value is ImpactSource {
  return record(value) && exact(value, ["repositoryId", "revision", "graphFingerprint"])
    && validRepositoryId(value["repositoryId"]) && isFullCommitId(value["revision"])
    && typeof value["graphFingerprint"] === "string" && /^[a-f0-9]{64}$/.test(value["graphFingerprint"]);
}

export function sameImpactSource(actual: unknown, expected: ImpactSource): boolean {
  return isImpactSource(actual) && actual.repositoryId === expected.repositoryId
    && actual.revision === expected.revision && actual.graphFingerprint === expected.graphFingerprint;
}

function fingerprint(graph: MapGraph): string {
  return createHash("sha256").update(serializeGraph(graph)).digest("hex");
}

export function bindImpactGraph(graph: MapGraph, repositoryId: string, revision: string) {
  if (!validRepositoryId(repositoryId) || !isFullCommitId(revision)) {
    throw new Error("Use a repository ID of 1 to 100 ASCII letters, digits, dots, underscores or hyphens starting with a letter or digit, and a full lowercase commit ID.");
  }
  return { graph, source: { repositoryId, revision, graphFingerprint: fingerprint(graph) } };
}

export function checkImpactSource(
  source: ImpactSource | undefined, proof: ImpactSource | undefined, hasNodeIds: boolean, revision?: ImpactRevision, dated = false,
) {
  if (!source) {
    if (dated && revision !== undefined) {
      throw new Error("Dated Git evaluation requires a graph bound to the Git head. Use --bind-graph.");
    }
    if (hasNodeIds || proof !== undefined) {
      throw new Error("Explicit node IDs and source proof require a bound impact graph. Use --bind-graph.");
    }
    return;
  }
  if (revision !== undefined && (!record(revision) || !exact(revision, ["base", "head"])
    || !isFullCommitId(revision.base) || revision.head !== source.revision)) {
    throw new Error("The graph source revision must match the Git head. Use two full commit IDs.");
  }
  if (hasNodeIds && proof === undefined) {
    throw new Error("Explicit node IDs require the source proof from the original bound graph where those IDs were reviewed.");
  }
  if (proof !== undefined && !sameImpactSource(proof, source)) {
    throw new Error("The request source does not match this graph. Check the repository, revision and graph fingerprint.");
  }
}

export function resolveImpactGraph(
  input: ImpactGraph, proof: ImpactSource | undefined, hasNodeIds: boolean, revision?: ImpactRevision, dated = false,
) {
  if (record(input) && ("source" in input || "graph" in input)) {
    const { graph, source } = input;
    if (!exact(input, ["graph", "source"]) || !isImpactSource(source)) {
      throw new Error("Expected a bound impact graph with a valid source identity.");
    }
    checkImpactSource(source, proof, hasNodeIds, revision);
    if (source.graphFingerprint !== fingerprint(graph)) {
      throw new Error("The bound impact graph content does not match its source fingerprint.");
    }
    return { graph, source };
  }
  serializeGraph(input as MapGraph);
  checkImpactSource(undefined, proof, hasNodeIds, revision, dated);
  return { graph: input as MapGraph, source: undefined };
}
