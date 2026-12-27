import { INTEGRATION_ADAPTER_RESPONSE_LIMITS } from "../traceability/adapter-contract";
import { JIRA_KEY_SHAPE } from "./xray-adapter";
import { record as isRecord } from "./xray-test-containers";

// The created issue read back from the SAME mutation response (§ mutation extract): `CreateTestResult
// { test { issueId jira(fields:["key"]) } warnings }`, and the identical pair under `testSet`/`testPlan`
// for the container creates. `key` is absent when the response carried no readable one; the create
// still happened remotely, so the caller must not silently drop it.
export interface XrayCreatedTest {
  readonly key?: string | undefined;
  readonly issueId?: string | undefined;
  readonly warnings: readonly string[];
}

export function readString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function responseRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function receiptIssueId(value: unknown): string | undefined {
  const id = typeof value === "number" ? String(value) : readString(value);
  return id !== undefined && id.length <= 24 && !/\D/.test(id) ? id : undefined;
}

function receiptKey(value: unknown): string | undefined {
  const { stringLength } = INTEGRATION_ADAPTER_RESPONSE_LIMITS;
  const raw = readString(value);
  const key = raw !== undefined && raw.length <= stringLength ? raw.trim().toUpperCase() : undefined;
  return key !== undefined && key.length <= stringLength && JIRA_KEY_SHAPE.test(key) ? key : undefined;
}

/** "CALC-51 (issue id 51)", or whichever half is known. */
export function issueLabel({ key, issueId }: Pick<XrayCreatedTest, "key" | "issueId">): string {
  if (issueId === undefined) {return key ?? "an unnamed issue";}
  return key === undefined ? `issue id ${issueId}` : `${key} (issue id ${issueId})`;
}

// The label of the issue a write response names, undefined when neither half is readable. A create
// nests it one level inside the mutation result, an update is the result, an import is the whole body.
export function receiptLabel(body: unknown): string | undefined {
  const envelope = responseRecord(body);
  const result = responseRecord(Object.values(responseRecord(envelope?.["data"]) ?? {})[0]);
  const issue = result === undefined ? envelope : Object.values(result).find(isRecord) ?? result;
  const key = receiptKey(responseRecord(issue?.["jira"])?.["key"] ?? issue?.["key"]);
  const issueId = receiptIssueId(issue?.["issueId"] ?? issue?.["id"]);
  return key === undefined && issueId === undefined ? undefined : issueLabel({ key, issueId });
}

// Why a mutation response proves neither a commit nor a refusal; undefined when it settles the outcome.
export function ambiguousReceipt(body: unknown, mutation: string, rejectedStatus?: number): string | undefined {
  const envelope = responseRecord(body);
  const hasResult = (responseRecord(envelope?.["data"])?.[mutation] ?? undefined) !== undefined;
  if (rejectedStatus !== undefined && !hasResult) {return undefined;}
  const errors = envelope?.["errors"] ?? [];
  const label = receiptLabel(body);
  const issue = label === undefined ? "" : ` for ${label}`;
  if (!Array.isArray(errors) || errors.some((entry: unknown) => !readString(responseRecord(entry)?.["message"])?.trim())) {
    return `Xray returned a malformed GraphQL error response${issue}.`;
  }
  if (rejectedStatus !== undefined) {return `Xray returned result data${issue} with HTTP ${rejectedStatus}.`;}
  return hasResult && errors.length > 0 ? `Xray returned both data and errors${issue}.` : undefined;
}

export function parseCreated(result: Record<string, unknown> | undefined, field: string): XrayCreatedTest | undefined {
  const issue = responseRecord(result?.[field]);
  const { collectionItems, stringLength } = INTEGRATION_ADAPTER_RESPONSE_LIMITS;
  const key = receiptKey(responseRecord(issue?.["jira"])?.["key"]);
  const issueId = receiptIssueId(issue?.["issueId"]);
  const record: { key?: string; issueId?: string } = {};
  if (key !== undefined) {record.key = key;}
  if (issueId !== undefined) {record.issueId = issueId;}
  if (record.key === undefined && record.issueId === undefined) {return undefined;}
  const rawWarnings = result?.["warnings"];
  const warnings = Array.isArray(rawWarnings)
    ? rawWarnings.slice(0, collectionItems)
      .filter((warning): warning is string => typeof warning === "string" && warning !== "")
      .map((warning) => (warning.length <= stringLength ? warning : "A warning was too long to include."))
    : [];
  return { ...record, warnings };
}
