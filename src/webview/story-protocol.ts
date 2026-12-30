import { boundedText, exact, record } from "./protocol-validation";

const STORY_TEXT_LIMIT = 200;
export const TITLE_PATTERN_LIMIT = 200;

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
  displayId?: string;
  label: string;
  total: number;
  passed: number;
  failed: number;
  evidence?: Partial<Record<CriterionEvidence, number>>;
  /** Records existing tags that the loaded Jira story does not define. It cannot be linked. */
  unlisted?: true;
}

type CriterionLabel = Pick<StoryCriterion, "id" | "displayId" | "label">;

export function criterionLabel({ id, displayId = id, label }: CriterionLabel): string {
  return label === displayId ? label : `${displayId} · ${label}`;
}

export type CriterionEvidence =
  "Baseline unknown" | "Review needed" | "Requirement changed" | "Test changed" | "Rerun needed" | "Current";

export function canReviewCriterion(state: CriterionEvidence | undefined): boolean {
  return state === "Review needed" || state === "Requirement changed" || state === "Test changed";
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
  history?: "Passed" | "Failed";
  coverage?: CriterionEvidence;
}

export interface StoryCriterionReview {
  id: number;
  key: string;
  criterion: string;
  name: string;
  source: string;
  text: { context: string; criterion: string; gherkin: string; example?: string };
}

export interface StoryPatternRow {
  line: number;
  source: string;
  title: string;
  id?: string;
  normalizedId?: string;
  manualId?: string;
  notice?: string;
}

export interface StoryPatternView {
  sourceRevision: number;
  request?: number;
  pattern: string;
  scope: string;
  notice: string;
  canPreview: boolean;
  saved: boolean;
  preview?: { revision: number; rows: StoryPatternRow[]; canApply: boolean };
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
  criteria: CriterionLabel[];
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
  staleStories?: string[];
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
      selected: number; jira: boolean; jiraNotice: string; savedImpact?: true; reviewRevision?: number; review?: StoryCriterionReview;
      titlePattern?: StoryPatternView }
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
  | StoryPatternAction
  | { type: "ready" | "refresh" | "stories" | "coverage" | "back" | "run" | "clear" | "jira" | "xray" | "linkStory" | "linkCriterion" | "savedImpact" }
  | { type: "search"; query: string }
  | { type: "page"; page: number }
  | { type: "story"; key: string; criterion: string }
  | { type: "filter"; criterion: string }
  | { type: "reviewOpen" | "reviewSave"; id: number; reviewRevision: number }
  | { type: "reviewCancel" }
  | { type: "select"; id: number; selected: boolean }
  | { type: "source" | "failure"; id: number };

export type StoryPatternAction = { key: string; sourceRevision: number } & (
  | { type: "patternSuggest" | "patternPreview"; pattern: string; request: number }
  | { type: "patternReset" }
  | { type: "patternAssign"; preview: number; line: number; id: string }
  | { type: "patternApply"; preview: number }
);

export function isStoryAction(value: unknown, revision: number): value is StoryAction {
  if (!record(value)) {return false;}
  if (value["type"] === "ready") {return exact(value, ["type"]);}
  if (value["revision"] !== revision) {return false;}
  const shape = (...keys: string[]): boolean => exact(value, ["type", "revision", ...keys]);
  const text = (key: string): boolean => boundedText(value[key], STORY_TEXT_LIMIT);
  const number = (key: string): boolean => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0;
  const pattern = (...keys: string[]): boolean => shape("key", "sourceRevision", ...keys) && text("key") && number("sourceRevision");
  switch (value["type"]) {
    case "refresh": case "stories": case "coverage": case "back": case "run":
    case "clear": case "jira": case "xray": case "linkStory": case "linkCriterion": case "savedImpact": return shape();
    case "linkCancel": case "linkLoad": return shape();
    case "reviewCancel": return shape();
    case "patternReset": return pattern();
    case "patternSuggest": case "patternPreview":
      return pattern("pattern", "request") && number("request") && boundedText(value["pattern"], TITLE_PATTERN_LIMIT);
    case "patternAssign": return pattern("preview", "line", "id") && number("preview") && number("line") && boundedText(value["id"], 51);
    case "patternApply": return pattern("preview") && number("preview");
    case "reviewOpen": case "reviewSave":
      return shape("id", "reviewRevision") && Number.isSafeInteger(value["id"]) && Number(value["id"]) >= 0 &&
        Number.isSafeInteger(value["reviewRevision"]) && Number(value["reviewRevision"]) > 0;
    case "linkField": {
      const field = value["field"];
      return shape("field", "value") && (field === "key" || field === "query" || field === "localId") &&
        boundedText(value["value"], field === "key" ? 100 : field === "query" ? STORY_TEXT_LIMIT : 51);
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
