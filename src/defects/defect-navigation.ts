import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { readPlaywrightSource } from "../test-providers/standard-playwright-source";
import { normalizePathKey } from "../utils/playwright-json-parser";
import { inFolder } from "./defect-evidence";
import type { CapturedFailure, DefectRun } from "./defect-history";

const MAX_TEST_LOCATIONS = 10_000;
export type FailureTarget = { readonly runId: string; readonly failureId: string };

function knownFailureTarget(runs: readonly DefectRun[], value: unknown): FailureTarget | undefined {
  if (!value || typeof value !== "object" || !("runId" in value) || !("failureId" in value)
    || typeof value.runId !== "string" || typeof value.failureId !== "string") {return undefined;}
  const run = runs.find((candidate) => candidate?.id === value.runId);
  return Array.isArray(run?.failures) && run.failures.some((failure) => failure?.id === value.failureId)
    ? { runId: value.runId, failureId: value.failureId } : undefined;
}

function testLocations(value: unknown): ReadonlyMap<string, ReadonlySet<number> | undefined> {
  const locations = new Map<string, Set<number> | undefined>();
  if (!value || typeof value !== "object") {return locations;}
  const pending = [value as vscode.TestItem];
  let visited = 0;
  while (pending.length && visited < MAX_TEST_LOCATIONS) {
    const item = pending.pop();
    if (!item) {break;}
    visited += 1;
    const file = item.uri?.fsPath;
    if (item.children?.size) {
      item.children.forEach((child) => {
        if (pending.length + visited < MAX_TEST_LOCATIONS) {pending.push(child);}
      });
    } else if (typeof file === "string" && path.extname(file).toLowerCase() === ".feature") {
      const key = normalizePathKey(file);
      const line = item.canResolveChildren ? undefined : item.range?.start.line;
      if (!locations.has(key)) {locations.set(key, Number.isSafeInteger(line) ? new Set() : undefined);}
      if (line !== undefined) {locations.get(key)?.add(line + 1);}
    }
  }
  return locations;
}

export function locateDefectFailure(runs: readonly DefectRun[], item: unknown): FailureTarget | string {
  const target = knownFailureTarget(runs, item);
  if (target) {return target;}
  const locations = testLocations(item);
  if (!locations.size) {return "No source location is available for this test.";}
  for (const run of runs) {
    const match = run.failures.find(({ sourceRoot, source, sourceLine }) => {
      if (!sourceRoot) {return false;}
      const key = normalizePathKey(path.join(sourceRoot, source));
      const lines = locations.get(key);
      return locations.has(key) && (!lines || (sourceLine !== undefined && lines.has(sourceLine)));
    });
    if (match) {return { runId: run.id, failureId: match.id };}
  }
  return "No recorded failures for this test.";
}

export async function openDefectSource(failure: CapturedFailure, trust: WorkspaceTrust): Promise<void> {
  if (!failure.sourceRoot) {return;}
  trust.require();
  const file = path.join(failure.sourceRoot, failure.source);
  if (failure.sourceColumn !== undefined) {
    const { sourceLine: line, sourceColumn: column, sourceFingerprint } = failure;
    try {
      if (!line || !sourceFingerprint) {throw new Error("The recorded source location is incomplete.");}
      const { document, selection } = await readPlaywrightSource(failure.sourceRoot, { file, line, column, sourceFingerprint });
      await vscode.window.showTextDocument(document, { selection, preview: true });
    } catch {
      vscode.window.showWarningMessage("The Playwright source changed or is unavailable.");
    }
    return;
  }
  const resolved = await fs.realpath(file).catch(() => undefined);
  const root = await fs.realpath(failure.sourceRoot).catch(() => undefined);
  if (!root || !resolved || !inFolder(root, resolved)) {return;}
  const source = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
  const line = Math.min(source.lineCount - 1, Math.max(0, (failure.sourceLine ?? 1) - 1));
  await vscode.window.showTextDocument(source, { selection: new vscode.Range(line, 0, line, 0), preview: true });
}
