import { exact, record } from "./protocol-validation";

export interface StorySummary {
  key: string;
  title?: string;
  total: number;
  passed: number;
  failed: number;
  criteria: number;
  unmapped: number;
}

export interface StoryCriterion {
  key: string;
  id: string;
  label: string;
  total: number;
  passed: number;
  failed: number;
}

export interface StoryRow {
  id: number;
  name: string;
  source: string;
  tags: string[];
  criteria: string[];
  status: "Passed" | "Failed" | "No result" | "Not runnable";
  selected: boolean;
  failure?: string;
}

export interface StoryLinkForm {
  saving: boolean;
  mode: "story" | "criterion";
  key: string;
  fixedStory: boolean;
  stories: string[];
  query: string;
  scopes: { id: number; label: string; description: string; detail: string }[];
  scopeId: number;
  page: number;
  pages: number;
  target: string;
  criteria: { id: string; label: string }[];
  selected: string[];
  local: boolean;
  localId: string;
  jira: boolean;
  hint: string;
  tags: string[];
  preview: number;
  error: string;
}

interface Page {
  form?: StoryLinkForm;
  revision: number;
  query: string;
  page: number;
  pageSize: number;
  total: number;
  xray: boolean;
  busy: boolean;
  notice: string;
}

export type StoryView = Page & (
  | { view: "stories"; stories: StorySummary[] }
  | { view: "coverage"; criteria: StoryCriterion[] }
  | { view: "detail"; origin: "stories" | "coverage"; story: StorySummary; criteria: StoryCriterion[]; criterion: string; rows: StoryRow[];
      selected: number; jira: boolean; jiraNotice: string }
);

export type StoryLinkAction =
  | { type: "linkField"; field: "key" | "query" | "localId"; value: string }
  | { type: "linkScope"; id: number }
  | { type: "linkPage"; page: number }
  | { type: "linkCheck"; id: string; checked: boolean }
  | { type: "linkSave"; preview: number }
  | { type: "linkCancel" | "linkLoad" };

export type StoryAction =
  | StoryLinkAction
  | { type: "ready" | "refresh" | "stories" | "coverage" | "back" | "run" | "clear" | "jira" | "xray" | "linkStory" | "linkCriterion" }
  | { type: "search"; query: string }
  | { type: "page"; page: number }
  | { type: "story"; key: string; criterion: string }
  | { type: "filter"; criterion: string }
  | { type: "select"; id: number; selected: boolean }
  | { type: "source" | "failure"; id: number };

export function isStoryAction(value: unknown, revision: number): value is StoryAction {
  if (!record(value)) {return false;}
  if (value["type"] === "ready") {return exact(value, ["type"]);}
  if (value["revision"] !== revision) {return false;}
  const shape = (...keys: string[]): boolean => exact(value, ["type", "revision", ...keys]);
  const text = (key: string): boolean => typeof value[key] === "string" && value[key].length <= 200;
  switch (value["type"]) {
    case "refresh": case "stories": case "coverage": case "back": case "run":
    case "clear": case "jira": case "xray": case "linkStory": case "linkCriterion": return shape();
    case "linkCancel": case "linkLoad": return shape();
    case "linkField": {
      const field = value["field"];
      return shape("field", "value") && typeof value["value"] === "string" &&
        (field === "key" || field === "query" || field === "localId") &&
        value["value"].length <= (field === "key" ? 100 : field === "query" ? 200 : 51);
    }
    case "linkPage": return shape("page") && Number.isSafeInteger(value["page"]) && Number(value["page"]) > 0;
    case "linkScope": return shape("id") && Number.isSafeInteger(value["id"]);
    case "linkCheck": return shape("id", "checked") && text("id") && typeof value["checked"] === "boolean";
    case "linkSave": return shape("preview") && Number.isSafeInteger(value["preview"]);
    case "search": return shape("query") && text("query");
    case "page": return shape("page") && Number.isSafeInteger(value["page"]) && Number(value["page"]) > 0;
    case "story": return shape("key", "criterion") && text("key") && text("criterion");
    case "filter": return shape("criterion") && text("criterion");
    case "select": return shape("id", "selected") && Number.isSafeInteger(value["id"]) && typeof value["selected"] === "boolean";
    case "source": case "failure": return shape("id") && Number.isSafeInteger(value["id"]);
    default: return false;
  }
}
