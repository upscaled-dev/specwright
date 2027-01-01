import { boundedText, nonEmptyText } from "./protocol-validation";

export const INSIGHTS_PERIOD_DAYS = 30;
export const INSIGHTS_RESULT_LIMIT = 50_000;
export const DAY_MS = 86_400_000;
export const PLAYWRIGHT_IMPORT_COMMAND = "npx playwright test --reporter=json > report.json";
const RUN_ID_LIMIT = 36;

export const RESULT_LABELS = {
  P: "Passed",
  R: "Passed on retry",
  F: "Failed",
  T: "Timed out",
  S: "Skipped",
  I: "Interrupted",
  U: "Unavailable",
} as const;

export type InsightStatus = keyof typeof RESULT_LABELS;
export type InsightState = "complete" | "partial" | "cancelled" | "missing";
export type InsightOrigin = "specwright" | "imported";

export const IMPORT_HISTORY_LIMITS = {
  config: "History unavailable (missing or ambiguous Playwright config)",
  source: "History unavailable (missing or ambiguous test source)",
  project: "History unavailable (incomplete project provenance)",
  duplicateProject: "History unavailable (use distinct, non-empty project names)",
  repeats: "History unavailable (repeated results have no stable identity)",
  legacy: "History unavailable (earlier import lacks config and case provenance)",
} as const;
export type ImportHistoryLimit = keyof typeof IMPORT_HISTORY_LIMITS;
export const LEGACY_IMPORT_MATCH = "This report may match an earlier import. The earlier summary lacks the provenance needed to confirm a duplicate.";

export interface InsightResult {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly context: string;
  readonly project: string;
  readonly environment: string;
  readonly configuration?: string;
  readonly status: InsightStatus;
  readonly durationMs: number | null;
  readonly attempts: number | null;
  readonly bug?: string;
  readonly historyLimit?: ImportHistoryLimit;
}

export interface InsightRun {
  readonly id: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly title: string;
  readonly state: InsightState;
  readonly count: number;
  /** Missing on older persisted runs, which are Specwright captures. */
  readonly origin?: InsightOrigin;
  readonly runner?: "playwright";
  /** Content identity of a manually imported report. Never sent to external services. */
  readonly importFingerprint?: string;
  readonly importIdentityVersion?: 2;
  readonly possibleEarlierImport?: true;
}

export interface InsightReportRun extends InsightRun {
  readonly results: readonly InsightResult[];
}

export interface InsightCatalogRun extends InsightRun {
  readonly playwrightSource?: string;
}

export interface InsightPeriod {
  readonly from: string;
  readonly through: string;
  readonly runId?: string;
}

export interface InsightSnapshot {
  readonly period: InsightPeriod;
  readonly runs: readonly InsightReportRun[];
  readonly notice: string;
  readonly selected?: string;
}

export type InsightsRequest =
  | { readonly type: "ready" }
  | { readonly type: "report" | "html" | "csv" | "pdf"; readonly period: InsightPeriod; readonly selected?: string }
  | { readonly type: "import" }
  | { readonly type: "reportLocations" }
  | { readonly type: "scanReports" }
  | { readonly type: "copyImportCommand" }
  | { readonly type: "cleanup"; readonly id?: string };

export type InsightsUpdate =
  | { readonly type: "catalog"; readonly runs: readonly InsightCatalogRun[]; readonly notice: string; readonly selected?: string; readonly passive?: true }
  | { readonly type: "report"; readonly period: InsightPeriod; readonly runs: readonly InsightReportRun[]; readonly notice: string }
  | { readonly type: "blockExports" }
  | { readonly type: "copyImportCommand"; readonly copied: boolean }
  | { readonly type: "reportScan"; readonly notice: string; readonly canScan: boolean }
  | { readonly type: "storageNotice"; readonly notice: string }
  | { readonly type: "error"; readonly period: InsightPeriod; readonly message: string };

export function utcDay(value: number): string {
  return new Date(value).toISOString().slice(0, 10);
}

export function periodError({ from, through }: InsightPeriod): string | undefined {
  const valid = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && utcDay(Date.parse(value)) === value;
  if (!valid(from) || !valid(through)) {return "Choose both dates.";}
  if (from > through) {return "The start date must be on or before the end date.";}
  if (Date.parse(through) - Date.parse(from) >= INSIGHTS_PERIOD_DAYS * DAY_MS) {
    return `Choose a period of ${INSIGHTS_PERIOD_DAYS} days or fewer, including both dates.`;
  }
  return undefined;
}

export function parseInsightsRequest(input: unknown): InsightsRequest | undefined {
  if (typeof input !== "object" || input === null || !("type" in input)) {return undefined;}
  switch (input.type) {
    case "ready": return { type: "ready" };
    case "cleanup": return "id" in input && typeof input.id === "string"
      ? { type: "cleanup", id: input.id } : { type: "cleanup" };
    case "import": return { type: "import" };
    case "reportLocations": return { type: "reportLocations" };
    case "scanReports": return { type: "scanReports" };
    case "copyImportCommand": return { type: "copyImportCommand" };
    case "report":
    case "html":
    case "csv":
    case "pdf": {
      const period = "period" in input ? input.period : undefined;
      if (typeof period !== "object" || period === null || !("from" in period) || !("through" in period)
        || typeof period.from !== "string" || typeof period.through !== "string") {return undefined;}
      const runId = "runId" in period ? period.runId : undefined;
      if (runId !== undefined && !nonEmptyText(runId, RUN_ID_LIMIT)) {return undefined;}
      const selected = "selected" in input && boundedText(input.selected, RUN_ID_LIMIT)
        ? input.selected : undefined;
      return { type: input.type, period: { from: period.from, through: period.through, ...(runId ? { runId } : {}) },
        ...(selected ? { selected } : {}) };
    }
    default: return undefined;
  }
}
