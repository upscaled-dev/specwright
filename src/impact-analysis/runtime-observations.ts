import { runtimeAttemptLimit, runtimeProjectLimit, runtimeReportBytes,
  validRuntimeAttempt, validRuntimeText, whole } from "../core/runtime-report-protocol";
import { portablePath } from "../framework-map/storage";
import { sourceTextFingerprint } from "../traceability/file-version";
import { validTraceEnvironment, type RuntimeObservations } from "../webview/impact-protocol";
import { exact, exactOrOptional, record } from "../webview/protocol-validation";
import type { ImpactRunReview } from "./run-review";

export type StoredRuntimeObservations = RuntimeObservations & { readonly fingerprint: string };

export function runtimeAttemptIdentity({ file, line, projectId, invocation, repetition, attempt }: RuntimeObservations["attempts"][number]): string {
  return `${file}\0${line}\0${projectId}\0${invocation}\0${repetition}\0${attempt}`;
}

function fingerprint(id: string, review: ImpactRunReview, runtime: RuntimeObservations): string {
  const { root, branch, revision, selection, source, rows } = review;
  return sourceTextFingerprint(JSON.stringify([id, root, branch, revision, selection, source, rows,
    runtime.environment, runtime.incomplete, runtime.attempts]));
}

export function validRuntimeObservations(value: unknown, attemptsAt: (file: string, line: number) => number): value is RuntimeObservations {
  if (!record(value) || !exact(value, ["environment", "incomplete", "attempts"]) || !validTraceEnvironment(value["environment"]) ||
      typeof value["incomplete"] !== "boolean" || !Array.isArray(value["attempts"]) || value["attempts"].length > runtimeAttemptLimit) {return false;}
  const seen = new Set<string>();
  for (const attempt of value["attempts"]) {
    if (!record(attempt) || !exactOrOptional(attempt, ["file", "line", "project", "projectId", "attempt", "repetition",
      "invocation", "status", "truncated", "locations"], ["environment"]) || !validRuntimeAttempt(attempt) ||
      !whole(attempt["invocation"], 1) || !validRuntimeText(attempt["projectId"], runtimeProjectLimit) ||
      (attempt["environment"] !== undefined && !validRuntimeText(attempt["environment"], runtimeProjectLimit))) {return false;}
    const row = attempt as unknown as RuntimeObservations["attempts"][number];
    if (!portablePath(row.file) || row.attempt > attemptsAt(row.file, row.line) ||
        !row.locations.every(location => portablePath(location.file))) {return false;}
    const key = runtimeAttemptIdentity(row);
    if (seen.has(key)) {return false;}
    seen.add(key);
  }
  return Buffer.byteLength(JSON.stringify(value)) <= runtimeReportBytes;
}

export function runtimeForArtifact(id: string, review: ImpactRunReview, attemptsAt: (file: string, line: number) => number,
  stored: unknown, fresh?: RuntimeObservations): StoredRuntimeObservations | undefined {
  if (fresh && validRuntimeObservations(fresh, attemptsAt)) {return { ...fresh, fingerprint: fingerprint(id, review, fresh) };}
  if (!record(stored)) {return undefined;}
  const { fingerprint: saved, ...runtime } = stored;
  if (typeof saved !== "string" || !/^[a-f0-9]{64}$/u.test(saved) || !validRuntimeObservations(runtime, attemptsAt) ||
      fingerprint(id, review, runtime) !== saved) {return undefined;}
  return { ...runtime, fingerprint: saved };
}
