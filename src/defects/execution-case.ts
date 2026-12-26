import type { OutlineExampleRow, Scenario } from "../types";
import type { DefectCase } from "../webview/defects-protocol";

export const CASE_TAG = "@SW_CASE_";
const EXAMPLE_COLUMN = "sw_example_id";
const ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function trackingId(value: unknown): string | undefined {
  return typeof value === "string" && ID.test(value) ? value : undefined;
}

export function scenarioCaseId(scenario: Scenario): string | undefined {
  const tags = scenario.scenarioTags?.filter((tag) => tag.startsWith(CASE_TAG)) ?? [];
  const [tag] = tags;
  return tags.length === 1 && tag ? trackingId(tag.slice(CASE_TAG.length)) : undefined;
}

export function scenarioExampleId(values: OutlineExampleRow["exampleValues"]): string | undefined {
  const column = values?.headers.indexOf(EXAMPLE_COLUMN) ?? -1;
  if (!values || column === -1 || values.headers.lastIndexOf(EXAMPLE_COLUMN) !== column) {return undefined;}
  return trackingId(values.values[column]);
}

export function executionCase(scenario: Scenario): DefectCase | undefined {
  const id = scenarioCaseId(scenario);
  if (!id) {return undefined;}
  if (!scenario.isScenarioOutline) {return { id };}
  const example = scenarioExampleId("exampleValues" in scenario ? scenario.exampleValues : undefined);
  return example ? { id, example } : undefined;
}

export class ExecutionCaseIndex<T> {
  private readonly owners = new Map<string, string | null>();
  private readonly cases = new Map<string, T | null>();

  public addOwner(id: string, file: string, line: number): void {
    const owner = `${file}:${line}`;
    const known = this.owners.get(id);
    this.owners.set(id, known === undefined || known === owner ? owner : null);
  }

  public hasDuplicateOwner(id: string): boolean {
    return this.owners.get(id) === null;
  }

  public addCase(identity: DefectCase, value: T): void {
    const key = this.key(identity);
    this.cases.set(key, this.cases.has(key) ? null : value);
  }

  public resolve(identity: DefectCase) {
    if (this.hasDuplicateOwner(identity.id)) {return { status: "duplicate-case-owner" } as const;}
    const match = this.cases.get(this.key(identity));
    if (match === null) {return { status: "duplicate-example-id" } as const;}
    if (match === undefined) {return { status: "identity-not-found" } as const;}
    return { status: "found", value: match } as const;
  }

  private key({ id, example }: DefectCase): string {
    return example ? `${id}.${example}` : id;
  }
}
