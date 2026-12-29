import { redactSharedEvidenceText } from "../framework-map/presentation";
import type { RunArtifact } from "../traceability/contracts";
import { compareText } from "../utils/text";
import { validObservationOrigin, type ObservationLibrary, type PortableObservation, type ReviewedObservation } from "../webview/impact-observation-protocol";
import type { RuntimeAttempt, RuntimeLocation, RuntimeObservations } from "../webview/impact-protocol";
import { exact, record } from "../webview/protocol-validation";
import { runtimeAttemptIdentity, validRuntimeObservations } from "./runtime-observations";
import { isImpactSource, type ImpactSource } from "./snapshot";

export const observationFileBytes = 160 * 1024;

export type ObservationExport = RuntimeObservations & {
  readonly schemaVersion: 1;
  readonly origin: string;
  readonly runId: string;
  readonly branch: string;
  readonly source: ImpactSource;
};

const invalid = "Choose a valid, size-limited version 1 runtime observation export with a named branch.";
const noCredential = (text: string): boolean => redactSharedEvidenceText(text) === text.trim().replace(/\s+/gu, " ");
const safeField = (text: string): boolean => noCredential(text) && !/[\\/]/u.test(text);

function validBranch(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value !== "HEAD" && !value.startsWith("-") &&
    !value.endsWith(".") && !value.includes("..") && !value.includes("@{") && !/[\s\x00-\x1f\x7f~^:?*[\\]/u.test(value) &&
    value.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")) && noCredential(value);
}

function canonicalLocation({ file, line, ...evidence }: RuntimeLocation): RuntimeLocation {
  return evidence.kind === "assertion" ? { file, line, kind: evidence.kind, outcome: evidence.outcome } : { file, line, kind: evidence.kind };
}

function canonicalAttempt({ file, line, project, projectId, environment, invocation, repetition, attempt, status,
  truncated, locations }: RuntimeAttempt): RuntimeAttempt {
  return { file, line, project, projectId, ...(environment && { environment }), invocation, repetition, attempt, status,
    truncated, locations: locations.map(canonicalLocation) };
}

export function readObservationExport(value: unknown): ObservationExport {
  if (!record(value) || !exact(value, ["schemaVersion", "origin", "runId", "branch", "source", "environment", "incomplete", "attempts"])) {
    throw new Error(invalid);
  }
  const { schemaVersion, origin, runId, branch, source, environment, incomplete, attempts } = value;
  const observations = { environment, incomplete, attempts };
  if (schemaVersion !== 1 || !validObservationOrigin(origin) || !safeField(origin) ||
      typeof runId !== "string" || !/^[a-z\d][a-z\d._-]{0,127}$/iu.test(runId) ||
      !validBranch(branch) ||
      !isImpactSource(source) || !validRuntimeObservations(observations, () => Number.MAX_SAFE_INTEGER) ||
      !safeField(observations.environment) || !observations.attempts.length || !observations.attempts.every(attempt =>
        attempt.file.endsWith(".feature") && noCredential(attempt.file) && safeField(attempt.project) && safeField(attempt.projectId) &&
        (attempt.environment === undefined || safeField(attempt.environment)) && attempt.locations.every(({ file }) => noCredential(file)))) {
    throw new Error(invalid);
  }
  const { repositoryId, revision, graphFingerprint } = source;
  return { schemaVersion, origin, runId, branch, source: { repositoryId, revision, graphFingerprint },
    environment: observations.environment, incomplete: observations.incomplete,
    attempts: observations.attempts.map(canonicalAttempt).sort((a, b) => compareText(runtimeAttemptIdentity(a), runtimeAttemptIdentity(b))) };
}

export function exportObservations(artifact: RunArtifact, origin: string): ObservationExport {
  const impact = artifact.impact;
  if (!impact?.runtime || impact.branch === null || artifact.state === "cancelled") {throw new Error(invalid);}
  const { branch, source, runtime } = impact;
  const { environment, incomplete, attempts } = runtime;
  return readObservationExport({ schemaVersion: 1, origin, runId: artifact.id, branch, source, environment, incomplete, attempts });
}

function observationIdentity(observation: PortableObservation): string {
  const { branch, originId, revision, runId, attempt } = observation;
  return JSON.stringify([branch, revision, originId, runId, runtimeAttemptIdentity(attempt)]);
}

export function reviewObservations(exports: readonly ObservationExport[]): ObservationLibrary {
  const observations = new Map<string, Map<string, PortableObservation>>();
  for (const envelope of exports) {
    const { origin, runId, branch, source, environment, incomplete, attempts } = envelope;
    for (const attempt of attempts) {
      const entry = { origin, originId: source.repositoryId, runId, branch, revision: source.revision,
        graphFingerprint: source.graphFingerprint, environment, incomplete, attempt };
      const key = observationIdentity(entry);
      const variants = observations.get(key) ?? new Map<string, PortableObservation>();
      variants.set(JSON.stringify(entry), entry);
      observations.set(key, variants);
    }
  }
  const branches = new Map<string, ReviewedObservation[]>();
  let accepted = 0;
  let conflicts = 0;
  let variants = 0;
  for (const identity of [...observations.keys()].sort(compareText)) {
    const entries = observations.get(identity);
    if (!entries?.size) {continue;}
    const sorted = [...entries.values()].sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b)));
    const first = sorted[0];
    if (!first) {continue;}
    const state = sorted.length === 1 ? "accepted" : "conflict";
    if (state === "accepted") {accepted++;}
    else {conflicts++; variants += sorted.length;}
    const branch = branches.get(first.branch) ?? [];
    branch.push({ state, variants: sorted });
    branches.set(first.branch, branch);
  }
  return { accepted, conflicts, variants, branches: [...branches].map(([branch, observations]) => ({ branch, observations })) };
}
