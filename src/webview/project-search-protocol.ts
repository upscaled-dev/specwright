import { boundedText, exact, record } from "./protocol-validation";

export interface ProjectSearchView {
  type: "state";
  instance: string;
  revision: number;
  site: string | undefined;
  account: string;
  fields: readonly string[];
  canDownload: boolean;
  canRefresh: boolean;
  busy: "download" | "search" | undefined;
  notice: string;
  snapshot: {
    project: string;
    from: string;
    until: string;
    timeZone: string;
    capturedAt: string;
    issues: number;
    criteria: number;
    stale: boolean;
    refreshing: boolean;
  } | undefined;
  results: {
    query: string;
    page: number;
    pageSize: number;
    total: number;
    rows: { key: string; summary: string; updated: string; match: string; text: string; criterion?: string }[];
  } | undefined;
}

export const projectQueryLimit = 2048;
export const projectPageLimit = 50_000;

export type ProjectSearchAction =
  | { type: "ready" | "refresh" | "cancel" }
  | { type: "download"; project: string; from: string; until: string; timeZone: string }
  | { type: "search"; query: string }
  | { type: "page"; page: number };

export function isProjectSearchAction(value: unknown, instance: string, revision: number): value is ProjectSearchAction {
  if (!record(value) || value["instance"] !== instance) {return false;}
  if (value["type"] === "ready") {return exact(value, ["type", "instance"]);}
  if (value["revision"] !== revision) {return false;}
  const shape = (...keys: string[]): boolean => exact(value, ["type", "instance", "revision", ...keys]);
  switch (value["type"]) {
    case "download": return shape("project", "from", "until", "timeZone") && boundedText(value["project"], 64) &&
      boundedText(value["from"], 10) && boundedText(value["until"], 10) && boundedText(value["timeZone"], 100);
    case "search": return shape("query") && boundedText(value["query"], projectQueryLimit);
    case "page": return shape("page") && Number.isSafeInteger(value["page"]) && Number(value["page"]) >= 1 && Number(value["page"]) <= projectPageLimit;
    case "refresh": case "cancel": return shape();
    default: return false;
  }
}
