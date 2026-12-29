import type { Hash } from "node:crypto";
import type { RuntimeAttempt, RuntimeLocation } from "../webview/impact-protocol";
import { boundedText, exact, nonEmptyText, record } from "../webview/protocol-validation";

export const RUNTIME_REPORT_ENV = "SPECWRIGHT_RUNTIME_REPORT_FILE";
export const runtimeReportBytes = 128 * 1024;
export const runtimeReportFooterBytes = 96;
export const runtimeAttemptLimit = 128;
export const runtimeLocationLimit = 64;
export const runtimePathLimit = 512;
export const runtimeProjectLimit = 160;

export function runtimeReportFooter(hash: Hash, count: number, complete: boolean): string {
  const summary = `${complete ? "complete" : "incomplete"}:${count}`;
  return `${summary}:${hash.update(summary).digest("hex")}`;
}

export interface RuntimeReportAttempt extends Omit<RuntimeAttempt, "invocation" | "projectId" | "environment"> {
  readonly specFile: string;
  readonly specLine: number;
  readonly startedAt: number;
  readonly worker: number;
}

export function whole(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

export function validRuntimeStatus(value: unknown): value is RuntimeAttempt["status"] {
  return value === "passed" || value === "failed" || value === "timedOut" || value === "skipped" || value === "interrupted";
}

export function validRuntimeText(value: unknown, limit: number): value is string {
  return boundedText(value, limit) && !/[\x00-\x1f\x7f]/u.test(value);
}

export function validRuntimePath(value: unknown): value is string {
  return nonEmptyText(value, runtimePathLimit) && validRuntimeText(value, runtimePathLimit);
}

export function validRuntimeLocation(value: unknown): value is RuntimeLocation {
  if (!record(value) || !validRuntimePath(value["file"]) || !whole(value["line"], 1)) {return false;}
  if (value["kind"] === "assertion") {
    return exact(value, ["kind", "file", "line", "outcome"]) &&
      (value["outcome"] === "passed" || value["outcome"] === "failed" || value["outcome"] === "unknown");
  }
  return exact(value, ["kind", "file", "line"]) && (value["kind"] === "step" || value["kind"] === "bdd-step");
}

export function validRuntimeAttempt(value: Record<string, unknown>): boolean {
  const { file, line, project, repetition, attempt, status, truncated, locations } = value;
  return validRuntimePath(file) && whole(line, 1) && validRuntimeText(project, runtimeProjectLimit) &&
    whole(repetition, 1) && whole(attempt, 1) && validRuntimeStatus(status) && typeof truncated === "boolean" &&
    Array.isArray(locations) && locations.length <= runtimeLocationLimit && locations.every(validRuntimeLocation);
}

export function validRuntimeReportAttempt(value: unknown): value is RuntimeReportAttempt {
  return record(value) && exact(value, ["file", "line", "project", "repetition", "attempt", "status", "truncated", "locations",
    "specFile", "specLine", "startedAt", "worker"]) && validRuntimeAttempt(value) &&
    validRuntimePath(value["specFile"]) && whole(value["specLine"], 1) && whole(value["startedAt"], 1) && whole(value["worker"], -1);
}

export function runtimeReportKey(specFile: string, specLine: number, project: string, attempt: number, startedAt: number, worker: number): string {
  return `${specFile}\0${specLine}\0${project}\0${attempt}\0${startedAt}\0${worker}`;
}
