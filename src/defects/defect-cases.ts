import * as vscode from "vscode";
import type { FeatureParser } from "../parsers/feature-parser";
import type { ParsedFeature, Scenario } from "../types";
import { scenarioRefFromScenario, type ScenarioRef } from "../traceability/scenario-ref";
import { normalizePathKey } from "../utils/playwright-json-parser";
import type { DefectCase } from "../webview/defects-protocol";
import { captureDefectFile, readDefectFile } from "./defect-evidence";
import { trackingId } from "./defect-tracking-scope";

const CASE_TAG = "@SW_CASE_";
const EXAMPLE_COLUMN = "sw_example_id";
const FILE_LIMIT = 2_000;
const FILE_BYTES = 256 * 1024;
const TOTAL_BYTES = 24 * 1024 * 1024;

export type NamedDefectCase = { readonly identity: DefectCase; readonly name: string };

function scenarioId(scenario: Scenario): string | undefined {
  const tags = scenario.scenarioTags?.filter((tag) => tag.startsWith(CASE_TAG)) ?? [];
  const [tag] = tags;
  return tags.length === 1 && tag ? trackingId(tag.slice(CASE_TAG.length)) : undefined;
}

export function executionCase(scenario: Scenario): DefectCase | undefined {
  const id = scenarioId(scenario);
  if (!id) {return undefined;}
  if (!scenario.isScenarioOutline) {return { id };}
  const values = "exampleValues" in scenario ? scenario.exampleValues : undefined;
  const column = values?.headers.indexOf(EXAMPLE_COLUMN) ?? -1;
  if (!values || column === -1 || values.headers.lastIndexOf(EXAMPLE_COLUMN) !== column) {return undefined;}
  const example = trackingId(values.values[column] ?? "");
  return example ? { id, example } : undefined;
}

function caseKey(identity: DefectCase): string {
  return identity.example ? `${identity.id}.${identity.example}` : identity.id;
}

export class DefectCases {
  private readonly cases = new Map<string, { scenario: ScenarioRef; sourceVersion?: string | undefined }>();
  private readonly owners = new Map<string, { source: string; name: string }>();
  private readonly ambiguous = new Set<string>();
  private readonly duplicateRows = new Set<string>();

  public add(filePath: string, feature: ParsedFeature, sourceVersion?: string): void {
    const file = normalizePathKey(filePath);
    for (const scenario of feature.scenarios) {
      const id = scenarioId(scenario);
      if (!id) {continue;}
      const line = scenario.isScenarioOutline ? scenario.outlineLineNumber : scenario.lineNumber;
      const owner = `${file}:${line}`;
      const name = (scenario.isScenarioOutline ? scenario.outlineName : scenario.name).slice(0, 255);
      const previous = this.owners.get(id);
      if (previous && previous.source !== owner) {this.ambiguous.add(id);}
      this.owners.set(id, { source: owner, name });
      const identity = executionCase(scenario);
      if (!identity) {continue;}
      const key = caseKey(identity);
      if (this.cases.has(key)) {this.duplicateRows.add(key);}
      this.cases.set(key, { scenario: { ...scenarioRefFromScenario(scenario), filePath: file }, sourceVersion });
    }
  }

  public exact(identity: DefectCase) {
    const key = caseKey(identity);
    return this.ambiguous.has(identity.id) || this.duplicateRows.has(key) ? undefined : this.cases.get(key);
  }

  public at(file: string, scenario: Scenario): DefectCase | undefined {
    const identity = executionCase(scenario);
    const entry = identity ? this.exact(identity)?.scenario : undefined;
    return entry?.filePath === normalizePathKey(file) && entry.line === scenario.lineNumber ? identity : undefined;
  }

  public named(identities: readonly DefectCase[]): NamedDefectCase[] {
    return identities.flatMap((identity) => {
      if (this.ambiguous.has(identity.id)) {return [];}
      const name = (identity.example ? this.exact(identity)?.scenario.name : this.owners.get(identity.id)?.name)?.slice(0, 255);
      return name ? [{ identity, name }] : [];
    });
  }
}

export async function readDefectCases(
  parser: Pick<FeatureParser, "parseFeatureContent">, signal?: AbortSignal,
): Promise<DefectCases | undefined> {
  const cancellation = new vscode.CancellationTokenSource();
  const abort = (): void => cancellation.cancel();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const files = await vscode.workspace.findFiles(
      "**/*.feature", "**/{node_modules,.git,.features-gen}/**", FILE_LIMIT + 1, cancellation.token,
    );
    if (files.length > FILE_LIMIT) {return undefined;}
    const cases = new DefectCases();
    let total = 0;
    for (const file of files) {
      signal?.throwIfAborted();
      const root = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath;
      const ref = root && file.scheme === "file" ? await captureDefectFile(file.fsPath, root) : undefined;
      if (!ref || ref.size > FILE_BYTES || total + ref.size > TOTAL_BYTES) {return undefined;}
      const buffer = await readDefectFile(ref, FILE_BYTES, signal).catch(() => undefined);
      if (!buffer) {return undefined;}
      total += buffer.length;
      const text = buffer.toString("utf8");
      if (!text.includes(CASE_TAG)) {continue;}
      const feature = parser.parseFeatureContent(text, { deferExampleSubstitution: true });
      if (feature) {cases.add(file.fsPath, feature, ref.version);}
    }
    return cases;
  } finally {
    signal?.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}
