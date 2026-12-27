import * as vscode from "vscode";
import type { FeatureParser } from "../parsers/feature-parser";
import type { ParsedFeature, Scenario } from "../types";
import { scenarioRefFromScenario, type ScenarioRef } from "../traceability/scenario-ref";
import { normalizePathKey } from "../utils/playwright-json-parser";
import type { DefectCase } from "../webview/defects-protocol";
import { captureDefectFile, readDefectFile } from "./defect-evidence";
import { CASE_TAG, ExecutionCaseIndex, executionCase, scenarioCaseId } from "./execution-case";

const FILE_LIMIT = 2_000;
const FILE_BYTES = 256 * 1024;
const TOTAL_BYTES = 24 * 1024 * 1024;

export type NamedDefectCase = { readonly identity: DefectCase; readonly name: string };
export { executionCase } from "./execution-case";

export class DefectCases {
  private readonly cases = new ExecutionCaseIndex<{ scenario: ScenarioRef; sourceVersion?: string | undefined }>();
  private readonly names = new Map<string, string>();

  /** A blocked scan carries the reason and no cases, since uniqueness cannot be proven from part of the checkout. */
  constructor(public readonly incomplete?: string) {}

  public add(filePath: string, feature: ParsedFeature, sourceVersion?: string): void {
    const file = normalizePathKey(filePath);
    for (const scenario of feature.scenarios) {
      const id = scenarioCaseId(scenario);
      if (!id) {continue;}
      const line = scenario.isScenarioOutline ? scenario.outlineLineNumber : scenario.lineNumber;
      const name = (scenario.isScenarioOutline ? scenario.outlineName : scenario.name).slice(0, 255);
      this.cases.addOwner(id, file, line);
      this.names.set(id, name);
      const identity = executionCase(scenario);
      if (!identity) {continue;}
      this.cases.addCase(identity, { scenario: { ...scenarioRefFromScenario(scenario), filePath: file }, sourceVersion });
    }
  }

  public exact(identity: DefectCase) {
    const match = this.cases.resolve(identity);
    return match.status === "found" ? match.value : undefined;
  }

  public at(file: string, scenario: Scenario): DefectCase | undefined {
    const identity = executionCase(scenario);
    const entry = identity ? this.exact(identity)?.scenario : undefined;
    return entry?.filePath === normalizePathKey(file) && entry.line === scenario.lineNumber ? identity : undefined;
  }

  public named(identities: readonly DefectCase[]): NamedDefectCase[] {
    return identities.flatMap((identity) => {
      if (this.cases.hasDuplicateOwner(identity.id)) {return [];}
      const name = (identity.example ? this.exact(identity)?.scenario.name : this.names.get(identity.id))?.slice(0, 255);
      return name ? [{ identity, name }] : [];
    });
  }
}

export async function readDefectCases(
  parser: Pick<FeatureParser, "parseFeatureContent">, signal?: AbortSignal,
): Promise<DefectCases> {
  const cancellation = new vscode.CancellationTokenSource();
  const abort = (): void => cancellation.cancel();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const files = await vscode.workspace.findFiles(
      "**/*.feature", "**/{node_modules,.git,.features-gen}/**", FILE_LIMIT + 1, cancellation.token,
    );
    if (files.length > FILE_LIMIT) {return new DefectCases(`it has more than ${FILE_LIMIT.toLocaleString("en-US")} feature files`);}
    const cases = new DefectCases();
    let total = 0;
    for (const file of files) {
      signal?.throwIfAborted();
      const root = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath;
      const ref = root && file.scheme === "file" ? await captureDefectFile(file.fsPath, root) : undefined;
      const name = vscode.workspace.asRelativePath(file);
      if (ref && ref.size > FILE_BYTES) {return new DefectCases(`${name} exceeds ${FILE_BYTES / 1024} KiB`);}
      if (ref && total + ref.size > TOTAL_BYTES) {
        return new DefectCases(`its feature files exceed ${TOTAL_BYTES / 1024 ** 2} MiB in total`);
      }
      const buffer = ref && await readDefectFile(ref, FILE_BYTES, signal).catch(() => undefined);
      signal?.throwIfAborted();
      if (!ref || !buffer) {
        return new DefectCases(`${name} is a symbolic link, exceeds ${FILE_BYTES / 1024} KiB or cannot be read`);
      }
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
