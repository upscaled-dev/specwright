import { readJira, type JiraConnection } from "../xray/jira-request";
import { defectIssueKey, jiraCloudSite, jiraIssueId } from "../defects/jira-defects";
import { STEP_KEYWORDS } from "../parsers/gherkin-keywords";
import { record } from "../webview/protocol-validation";
import { criterionDefinition } from "./criterion-id";

export const MAX_CRITERIA = 200;
export const MAX_REVIEW_TEXT = 8_000;

const failureMessages = {
  field: "Invalid criteria field. Set playwrightBddRunner.stories.criteriaField to description or a Jira text field ID such as customfield_12345.",
  limit: `Too many acceptance criteria. Story Explorer can load up to ${MAX_CRITERIA} criteria per story. Reduce the criteria in Jira and retry.`,
  credentials: "No Jira credentials are saved for this site. Open Settings > Connections to set up Jira.",
  unauthorized: "Jira rejected the saved credentials (HTTP 401). Open Settings > Connections to check the account and API token.",
  forbidden: "Jira denied access to this issue (HTTP 403). Check that the saved Jira account can view it.",
  notFound: "Jira could not find this issue or the account cannot view it (HTTP 404). Check the issue key, Jira site, and account access.",
};

export class JiraStoryError extends Error {
  constructor(readonly kind: keyof typeof failureMessages) {super(failureMessages[kind]);}
}

interface CriterionRevision {
  readonly text: string;
  readonly childId?: string;
  readonly scope?: readonly string[];
}

interface JiraCriterion {
  label: string;
  displayId?: string;
}

export interface JiraStory {
  title: string;
  criteria: Map<string, JiraCriterion>;
  children: Set<string>;
  readable: boolean;
  notice: string;
  patternSource?: JiraPatternSource;
  patternLimit?: true;
  titlePattern?: string;
  revision?: {
    readonly site: string;
    readonly issueId: string;
    readonly context: string;
    readonly criteria: ReadonlyMap<string, CriterionRevision>;
  };
}

export type JiraDefinition = NonNullable<ReturnType<typeof criterionDefinition>>;

export interface JiraPatternSource {
  readonly field: string;
  readonly lines: readonly Line[];
  readonly reserved: ReadonlySet<string>;
  readonly builtIn: ReadonlyMap<string, JiraCriterion>;
  build(matches: ReadonlyMap<number, JiraDefinition>): JiraStory;
}

interface Line {
  text: string;
  complete: boolean;
  indent?: string;
  heading?: number;
  aside?: true;
  code?: true;
}

// Marks a paragraph that Jira shows beside the text. JSON cannot carry a symbol, so only a caller can set it.
export const aside = Symbol("aside");

const stepLine = new RegExp(String.raw`^(?:${STEP_KEYWORDS})[ \t]+\S`, "i");

export function isJiraStepLine(text: string): boolean {return stepLine.test(text);}

// Jira paragraphs can split a single identifier across formatted text nodes.
export function* jiraLines(value: unknown, depth = 0, indent = "", supported = true): Generator<Line> {
  if (depth === 0 && typeof value === "string") {
    for (const text of value.split(/\r?\n/)) {yield { text, complete: true };}
    return;
  }
  if (depth > 24 || !record(value)) {
    yield { text: "", complete: false };
    return;
  }
  const type = value["type"];
  const content = type === "paragraph" && value["content"] === undefined ? [] : value["content"];
  if (!Array.isArray(content)) {
    yield { text: "", complete: false };
    return;
  }
  const heading = type === "heading";
  const codeBlock = type === "codeBlock";
  if (type === "paragraph" || heading || codeBlock || type === "taskItem" || type === "decisionItem") {
    const attrs = value["attrs"];
    const level = record(attrs) && typeof attrs["level"] === "number" ? attrs["level"] : 0;
    const validLevel = Number.isSafeInteger(level) && level >= 1 && level <= 6;
    let complete = supported && (!heading || validLevel && depth === 1);
    const text = content.map((node: unknown) => {
      if (record(node) && node["type"] === "hardBreak") {
        complete &&= !codeBlock;
        return "\n";
      }
      if (record(node) && node["type"] === "text" && typeof node["text"] === "string") {
        const marks = node["marks"];
        complete &&= marks === undefined || Array.isArray(marks) && marks.every((mark: unknown) => !codeBlock && record(mark) &&
          (mark["type"] === "strong" || mark["type"] === "em" || mark["type"] === "code" || mark["type"] === "underline"));
        return node["text"];
      }
      complete = false;
      return " ";
    }).join("");
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      yield { text: line, complete, indent, ...(heading && index === 0 ? { heading: validLevel ? level : 1 } : {}),
        ...(aside in value ? { aside: true } : {}), ...(codeBlock ? { code: true } : {}) };
    }
    return;
  }
  if (type === "bulletList" || type === "orderedList") {
    for (const child of content) {
      yield* jiraLines(child, depth + 1, indent + (type === "bulletList" ? "- " : "1. "),
        supported && record(child) && child["type"] === "listItem");
    }
    return;
  }
  const known = type === "doc" && depth === 0 || type === "listItem" || type === "blockquote";
  if (!known) {yield { text: "", complete: false };}
  for (const child of content) {
    yield* jiraLines(child, depth + 1, type === "blockquote" ? `${indent}> ` : indent, supported && known);
  }
}

export function fetchStory(connection: JiraConnection, key: string, field: string, subtaskType: string): Promise<JiraStory> {
  if (!/^(description|customfield_\d+)$/.test(field)) {throw new JiraStoryError("field");}
  if (jiraCloudSite(connection.site) !== connection.site || defectIssueKey(key) !== key) {throw new Error("Invalid Jira story request.");}
  return readJira(connection, `issue/${key}?fields=summary,subtasks,${field}`,
    { operation: "jira.issues.read", skipAccessDeniedBody: "includingNotFound" }, ({ ok, data, status }) => {
      if (status === 401) {throw new JiraStoryError("unauthorized");}
      if (status === 403) {throw new JiraStoryError("forbidden");}
      if (status === 404) {throw new JiraStoryError("notFound");}
      if (!ok || !record(data) || data["key"] !== key || !record(data["fields"])) {
        throw new Error("Jira could not confirm this story.");
      }
      const fields = data["fields"];
      const title = fields["summary"];
      if (typeof title !== "string" || !title.trim()) {throw new Error("Jira did not return a summary.");}
      const value = fields[field];
      const readable = value === null || typeof value === "string" ||
        (record(value) && value["type"] === "doc" && Array.isArray(value["content"]));
      const input = { site: connection.site, field, title, readable, id: jiraIssueId(data["id"]) };
      const lines = () => (value === null ? [] : jiraLines(readable ? value : undefined));
      const tasks = () => qualifyingTasks(fields["subtasks"], key, subtaskType);
      if (!readable) {return parseStory(input, lines(), tasks());}
      const retained = retainPatternLines(lines());
      if (!retained) {return { ...parseStory(input, lines(), tasks()), patternLimit: true };}
      const builtIn = parseStory(input, retained, tasks());
      const subtasks: CriterionTask[] = [];
      for (const task of tasks()) {
        if (subtasks.length === MAX_CRITERIA) {return { ...builtIn, patternLimit: true };}
        subtasks.push(task);
      }
      const reserved = new Set(builtIn.children);
      for (const line of retained) {
        const match = criterionDefinition(line.text) ?? criterionDefinition(`${line.text}:`);
        if (match) {reserved.add(match.id);}
      }
      const source: JiraPatternSource = { field, lines: retained, reserved, builtIn: builtIn.criteria,
        build: matches => ({ ...parseStory(input, retained, subtasks, matches), patternSource: source }) };
      return { ...builtIn, patternSource: source };
    });
}

const PATTERN_LINES_LIMIT = 1_000;
const PATTERN_TEXT_LIMIT = 64 * 1_024;

function retainPatternLines(lines: Iterable<Line>): Line[] | undefined {
  const retained: Line[] = [];
  let size = 0;
  for (const line of lines) {
    size += line.text.length;
    if (retained.length === PATTERN_LINES_LIMIT || size > PATTERN_TEXT_LIMIT) {return undefined;}
    retained.push(line);
  }
  return retained;
}

interface JiraStoryInput {
  site: string;
  field: string;
  title: string;
  readable: boolean;
  id: string | undefined;
}

interface CriterionTask { key: string; childId?: string; summary: string }

function* qualifyingTasks(subtasks: unknown, key: string, subtaskType: string): Generator<CriterionTask> {
  if (!Array.isArray(subtasks)) {return;}
  for (const task of subtasks) {
    if (!record(task) || !record(task["fields"]) || typeof task["key"] !== "string") {continue;}
    const type = task["fields"]["issuetype"];
    const summary = task["fields"]["summary"];
    const child = defectIssueKey(task["key"]);
    if (child && child !== key && record(type) && type["name"] === subtaskType && typeof summary === "string") {
      const childId = summary.length <= MAX_REVIEW_TEXT && jiraIssueId(task["id"]);
      yield { key: child, summary: summary.length <= MAX_REVIEW_TEXT ? summary : summary.trim().slice(0, 500),
        ...(childId ? { childId } : {}) };
    }
  }
}

function parseStory({ site, field, title, readable, id }: JiraStoryInput,
  lines: Iterable<Line>, tasks: Iterable<CriterionTask>, matches?: ReadonlyMap<number, JiraDefinition>): JiraStory {
  const criteria = new Map<string, JiraCriterion>();
  const revisions = new Map<string, CriterionRevision>();
  const ambiguous = new Set<string>();
  const seen = new Set<string>();
  const unlabelled = new Map<string, string>();
  const add = (id: string, criterion: JiraCriterion, revision?: CriterionRevision): void => {
    if (seen.has(id)) {ambiguous.add(id); return;}
    seen.add(id);
    const label = criterion.label.trim().slice(0, 500);
    if (!label) {return;}
    if (criteria.size < MAX_CRITERIA) {
      criteria.set(id, { ...criterion, label });
      if (revision) {revisions.set(id, revision);}
    }
    else {throw new JiraStoryError("limit");}
  };
  const contextLines: string[] = [];
  let contextComplete = readable;
  let contextLength = title.length;
  const headings: { level: number; lines: string[]; length: number; complete: boolean; text?: string }[] = [];
  const parentSections: typeof headings = [];
  const scopeFor = (sections: typeof headings): readonly string[] | null => {
    const length = sections.reduce((sum, heading) => sum + 2 + heading.length, contextLength);
    return contextComplete && length <= MAX_REVIEW_TEXT && sections.every(heading => heading.complete)
      ? sections.map(heading => heading.text ??= heading.lines.join("\n").trimEnd()) : null;
  };
  let section: readonly string[] | null | undefined;
  let hasTextCriteria = false;
  let criterion: (JiraCriterion & { id: string; lines: string[]; complete: boolean }) | undefined;
  const finish = (): void => {
    if (!criterion) {return;}
    const { id, label, displayId } = criterion;
    if (!label.trim()) {unlabelled.set(id, displayId ?? id);}
    const text = criterion.lines.join("\n").trimEnd();
    add(id, { label, ...(displayId && displayId !== id ? { displayId } : {}) },
      criterion.complete && section && text.length <= MAX_REVIEW_TEXT
      ? { text, ...(section.length ? { scope: section } : {}) } : undefined);
  };
  let lineIndex = 0;
  for (const line of lines) {
    const custom = matches?.get(lineIndex);
    const match = criterionDefinition(line.text) ?? custom;
    lineIndex++;
    const text = (line.indent ?? "") + (custom ? line.text : match?.label ?? line.text);
    const level = line.heading;
    const bareId = match ? undefined : criterionDefinition(`${line.text}:`);
    if (bareId && !bareId.label) {unlabelled.set(bareId.id, bareId.displayId);}
    if (level !== undefined) {
      finish();
      criterion = undefined;
      section = undefined;
      let previous = headings.at(-1);
      while (previous && previous.level >= level) {
        headings.pop();
        previous = headings.at(-1);
      }
      const headingText = `${"#".repeat(level)} ${line.text}`;
      const heading = { level, lines: [headingText], length: headingText.length,
        complete: line.complete && !match && !!line.text.trim() };
      headings.push(heading);
      if (!hasTextCriteria) {parentSections.push(heading);}
      // Criterion IDs in headings can be linked, but their scope remains unknown.
      if (!match) {continue;}
    }
    if (match) {
      hasTextCriteria = true;
      finish();
      if (section === undefined) {section = scopeFor(headings);}
      criterion = { ...match, lines: match.label ? [text] : [], complete: line.complete };
    } else if (criterion) {
      const label = line.text.trim();
      if (!criterion.lines.length && isJiraStepLine(label)) {criterion.label = label;}
      if (criterion.lines.length || label) {criterion.lines.push(text);}
      criterion.complete &&= line.complete;
    } else {
      const heading = headings.at(-1);
      if (heading) {
        heading.lines.push(text);
        heading.length += text.length + 1;
        heading.complete &&= line.complete;
      } else {
        contextLength += text.length + (contextLines.length ? 1 : 2);
        contextLines.push(text);
        contextComplete &&= line.complete;
      }
    }
  }
  finish();
  const children = new Set<string>();
  const childScope = hasTextCriteria && headings.length ? null : scopeFor(parentSections);
  for (const { key, summary, childId } of tasks) {
    children.add(key);
    add(key, { label: summary }, childId && childScope && summary.trim()
      ? { childId, text: summary, ...(childScope.length ? { scope: childScope } : {}) } : undefined);
  }
  for (const id of ambiguous) {criteria.delete(id); revisions.delete(id);}
  const skipped = [...unlabelled].flatMap(([id, displayId]) => (criteria.has(id) || ambiguous.has(id) ? [] : [displayId]));
  const summary = ambiguous.size ? "Duplicate criterion IDs were ignored. Review Jira."
    : !readable ? "Criteria text unavailable. Local mappings and visible subtasks are shown."
    : criteria.size ? "Showing identified criteria from Jira."
    : "Jira story loaded. No explicit criteria matched. " +
      `Check the configured field (${field}) for stable IDs such as AC1: Title, or verify the exact subtask type in Story Explorer settings.`;
  const notice = skipped.length
    ? `${summary} Skipped ${skipped.length} criterion ${skipped.length === 1 ? "ID" : "IDs"} without text on the same line: ${
      skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? " and more" : ""}.` : summary;
  const context = [title, contextLines.join("\n").trimEnd()].filter(Boolean).join("\n\n");
  const revision = id && contextComplete && context.length <= MAX_REVIEW_TEXT
    ? { site, issueId: id, context, criteria: revisions } : undefined;
  return { title: title.slice(0, 500), criteria, children, readable, notice, ...(revision ? { revision } : {}) };
}
