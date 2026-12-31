import type { DefectFile } from "../defects/defect-evidence";
import type { FeatureParser } from "../parsers/feature-parser";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import type { Scenario } from "../types";
import { focusUnavailable, type FocusTarget } from "./focus";
import { MAX_NODES, SECRET_HEADER } from "./presentation";

interface FeatureEntry {
  readonly version: string;
  readonly text: string;
  readonly scenarios: Scenario[];
  readonly expansion: number;
  readonly protectedExamples: boolean;
}

// Scope reuse to one panel and one completed scan. Never write raw features to workspace storage.
export class FeatureIndex {
  private entries = new Map<string, FeatureEntry>();

  public clear(): void {this.entries.clear();}

  public lookup(ref: DefectFile): FeatureEntry | undefined {
    const entry = this.entries.get(ref.file);
    return entry?.version === ref.version ? entry : undefined;
  }

  public replace(entries: Map<string, FeatureEntry>): void {
    this.entries = entries;
  }
}

// Rows from the same Examples block share a header array. Check it once, including siblings of a focused row.
function protectedExamples(rows: Scenario[]): boolean {
  const seen = new Set<readonly string[]>();
  for (const row of rows) {
    if (!isOutlineExampleRow(row) || !row.exampleValues) {continue;}
    const { headers } = row.exampleValues;
    if (seen.has(headers)) {continue;}
    seen.add(headers);
    if (headers.some(header => SECRET_HEADER.test(header))) {return true;}
  }
  return false;
}

const maxFeatureExpansion = 16 * 1024 * 1024;
const expansionLimit = "Framework Map exceeds the feature expansion limit.";

// Read a bounded group at a time. Parsing and its shared expansion budget stay in discovery order.
const panelBatchSize = 4;

export async function parseFeatures(
  paths: readonly string[], read: (file: string) => Promise<{ ref: DefectFile; text: string }>,
  parser: FeatureParser, signal: AbortSignal, index?: FeatureIndex, focus?: FocusTarget,
) {
  const entries = new Map<string, FeatureEntry>();
  const scenarios: Scenario[] = [];
  const siblings: Scenario[] = [];
  let hasProtectedExamples = false;
  const expansionBudget = { remaining: maxFeatureExpansion };
  const readBatch = index ? panelBatchSize : 1;
  for (let offset = 0; offset < paths.length; offset += readBatch) {
    signal.throwIfAborted();
    const batch = await Promise.allSettled(paths.slice(offset, offset + readBatch).map(read));
    signal.throwIfAborted();
    for (const result of batch) {
      if (result.status === "rejected") {throw result.reason;}
      const { ref, text } = result.value;
      if (focus && ref.version !== focus.version) {throw new Error(focusUnavailable);}
      let entry = index?.lookup(ref);
      if (entry) {
        expansionBudget.remaining -= entry.expansion;
      } else {
        const before = expansionBudget.remaining;
        const parsed = parser.parseFeatureContent(text, {
          captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true, expansionBudget,
        });
        if (!parsed) {throw new Error(expansionBudget.remaining < 0 ? expansionLimit : "A feature file could not be parsed.");}
        for (const row of parsed.scenarios) {row.filePath = ref.file;}
        entry = { version: ref.version, text, scenarios: parsed.scenarios, expansion: before - expansionBudget.remaining,
          protectedExamples: !!index && protectedExamples(parsed.scenarios) };
      }
      if (expansionBudget.remaining < 0) {throw new Error(expansionLimit);}
      if (entry.scenarios.length + scenarios.length > MAX_NODES) {throw new Error("Framework Map exceeds the scenario limit.");}
      if (index) {entries.set(ref.file, entry);}
      hasProtectedExamples ||= entry.protectedExamples;
      for (const scenario of entry.scenarios) {
        if (!focus || (scenario.lineNumber === focus.node.line && isOutlineExampleRow(scenario) === (focus.node.type === "Example"))) {
          scenarios.push(scenario);
        } else {
          siblings.push(scenario);
        }
      }
    }
  }
  if (focus && scenarios.length !== 1) {throw new Error(focusUnavailable);}
  return { scenarios, siblings, entries, hasProtectedExamples };
}
