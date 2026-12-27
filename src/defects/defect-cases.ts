import * as vscode from "vscode";
import type { FeatureParser } from "../parsers/feature-parser";
import type { ParsedFeature, Scenario } from "../types";
import { scenarioRefFromScenario, type ScenarioRef } from "../traceability/scenario-ref";
import { normalizePathKey } from "../utils/playwright-json-parser";
import type { DefectCase } from "../webview/defects-protocol";
import { defectFileScan } from "./defect-evidence";
import { CASE_TAG, ExecutionCaseIndex, executionCase, scenarioCaseId } from "./execution-case";

const FILE_LIMIT = 2_000;
const FILE_BYTES = 256 * 1024;
const TOTAL_BYTES = 24 * 1024 * 1024;
type CaseParser = Pick<FeatureParser, "parseFeatureContent">;
const inventories = new WeakMap<CaseParser, { versions: string; cases: DefectCases }>();

export type NamedDefectCase = { readonly identity: DefectCase; readonly name: string };
export { executionCase } from "./execution-case";

export class DefectCases {
  private readonly cases = new ExecutionCaseIndex<{ scenario: ScenarioRef; sourceVersion?: string | undefined }>();
  private readonly names = new Map<string, string>();

  /** A blocked scan carries the reason and no cases, since uniqueness cannot be proven from part of the checkout. */
  constructor(public readonly incomplete?: string) {}

  public add(filePath: string, feature: ParsedFeature, sourceVersion?: string): void {
    if (Object.isFrozen(this)) {throw new Error("The case inventory is complete.");}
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
      this.cases.addCase(identity, Object.freeze({
        scenario: Object.freeze({ ...scenarioRefFromScenario(scenario), filePath: file }), sourceVersion,
      }));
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

function unreadableFeature(name: string): DefectCases {
  return new DefectCases(`${name} is a symbolic link, exceeds ${FILE_BYTES / 1024} KiB or cannot be read`);
}

export async function readDefectCases(
  parser: CaseParser, signal?: AbortSignal,
): Promise<DefectCases> {
  const cancellation = new vscode.CancellationTokenSource();
  const abort = (): void => cancellation.cancel();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const files = await vscode.workspace.findFiles(
      "**/*.feature", "**/{node_modules,.git,.features-gen}/**", FILE_LIMIT + 1, cancellation.token,
    );
    signal?.throwIfAborted();
    if (files.length > FILE_LIMIT) {return new DefectCases(`it has more than ${FILE_LIMIT.toLocaleString("en-US")} feature files`);}
    const scan = defectFileScan();
    const refs = [];
    let total = 0;
    for (const file of files) {
      signal?.throwIfAborted();
      const root = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath;
      const ref = root && file.scheme === "file" ? await scan.inspect(file.fsPath, root) : undefined;
      signal?.throwIfAborted();
      const name = vscode.workspace.asRelativePath(file);
      if (!ref) {return unreadableFeature(name);}
      if (ref.size > FILE_BYTES) {return new DefectCases(`${name} exceeds ${FILE_BYTES / 1024} KiB`);}
      total += ref.size;
      if (total > TOTAL_BYTES) {
        return new DefectCases(`its feature files exceed ${TOTAL_BYTES / 1024 ** 2} MiB in total`);
      }
      refs.push({ ref, name });
    }

    const versions = refs.map(({ ref }) => JSON.stringify([ref.root, ref.file, ref.resolved, ref.version])).sort().join("\n");
    const cached = inventories.get(parser);
    if (cached?.versions === versions) {return cached.cases;}

    const cases = new DefectCases();
    for (const { ref, name } of refs) {
      signal?.throwIfAborted();
      const buffer = await scan.read(ref, FILE_BYTES, signal).catch(() => undefined);
      signal?.throwIfAborted();
      if (!buffer) {return unreadableFeature(name);}
      const text = buffer.toString("utf8");
      if (!text.includes(CASE_TAG)) {continue;}
      const feature = parser.parseFeatureContent(text, { deferExampleSubstitution: true });
      signal?.throwIfAborted();
      if (!feature) {return new DefectCases(`${name} could not be parsed`);}
      cases.add(ref.file, feature, ref.version);
    }
    signal?.throwIfAborted();
    Object.freeze(cases);
    inventories.set(parser, { versions, cases });
    return cases;
  } finally {
    signal?.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}
