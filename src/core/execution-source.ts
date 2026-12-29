import type { DefectCase } from "../webview/defects-protocol";
import { trackingId } from "../defects/execution-case";
import { exact, record } from "../webview/protocol-validation";
import { normalizePath } from "../traceability/scenario-ref";
import { isFullCommitId } from "../utils/git-revision";

export interface ExecutionSourceBinding {
  readonly repositoryId: string;
  readonly revision: string;
  /** Whether the bytes of this feature file belong to the recorded commit. */
  readonly sourceState: "committed" | "local";
}

export interface ExecutionSourceEvidence {
  readonly caseIdentity?: DefectCase | undefined;
  readonly sourceVersion?: string | undefined;
  readonly sourceBinding?: ExecutionSourceBinding | undefined;
}

export function sourceLocation(filePath: string, line: number): string {
  return `${normalizePath(filePath)}\0${line}`;
}

export function sameCheckout(a: ExecutionSourceBinding, b: Pick<ExecutionSourceBinding, "repositoryId" | "revision">): boolean {
  return a.repositoryId === b.repositoryId && a.revision === b.revision;
}

export function validSourceEvidence(value: Record<string, unknown>): boolean {
  const identity = value["caseIdentity"];
  const binding = value["sourceBinding"];
  return (value["sourceVersion"] === undefined || typeof value["sourceVersion"] === "string") &&
    (identity === undefined || (record(identity) && trackingId(identity["id"]) !== undefined &&
      (exact(identity, ["id"]) || (exact(identity, ["id", "example"]) && trackingId(identity["example"]) !== undefined)))) &&
    (binding === undefined || (record(binding) && exact(binding, ["repositoryId", "revision", "sourceState"]) &&
      typeof binding["repositoryId"] === "string" && /^[a-f0-9]{64}$/.test(binding["repositoryId"]) &&
      isFullCommitId(binding["revision"]) && (binding["sourceState"] === "committed" || binding["sourceState"] === "local")));
}

export function snapshotSourceEvidence<T extends ExecutionSourceEvidence>(value: T): Readonly<T> {
  return Object.freeze({
    ...value,
    ...(value.caseIdentity ? { caseIdentity: Object.freeze({ ...value.caseIdentity }) } : {}),
    ...(value.sourceBinding ? { sourceBinding: Object.freeze({ ...value.sourceBinding }) } : {}),
  });
}
