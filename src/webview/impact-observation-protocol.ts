import type { RuntimeAttempt } from "./impact-protocol";
import { exact, nonEmptyText } from "./protocol-validation";

export type ObservationAction =
  | { readonly type: "observation-export"; readonly instance: string; readonly id: string; readonly origin: string; readonly path: string }
  | { readonly type: "observation-history"; readonly instance: string; readonly folder: number }
  | { readonly type: "observation-import"; readonly instance: string; readonly folder: number; readonly path: string };

export type PortableObservation = {
  readonly origin: string;
  readonly originId: string;
  readonly runId: string;
  readonly branch: string;
  readonly revision: string;
  readonly graphFingerprint: string;
  readonly environment: string;
  readonly incomplete: boolean;
  readonly attempt: RuntimeAttempt;
};

export type ReviewedObservation = {
  readonly state: "accepted" | "conflict";
  readonly variants: readonly PortableObservation[];
};

export type ObservationLibrary = {
  readonly accepted: number;
  readonly conflicts: number;
  readonly variants: number;
  readonly branches: readonly { readonly branch: string; readonly observations: readonly ReviewedObservation[] }[];
};

export function validObservationOrigin(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,78}[\p{L}\p{N}])?$/u.test(value) && value === value.normalize("NFKC");
}

export function isObservationAction(value: Record<string, unknown>): value is ObservationAction {
  if (value["type"] === "observation-export") {
    return exact(value, ["type", "instance", "id", "origin", "path"]) && nonEmptyText(value["id"], 128) &&
      validObservationOrigin(value["origin"]) && nonEmptyText(value["path"], 512);
  }
  const folder = value["folder"];
  if (typeof folder !== "number" || !Number.isSafeInteger(folder) || folder < 0) {return false;}
  return value["type"] === "observation-history" ? exact(value, ["type", "instance", "folder"])
    : value["type"] === "observation-import" && exact(value, ["type", "instance", "folder", "path"]) && nonEmptyText(value["path"], 512);
}
