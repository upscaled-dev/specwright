import { defectIssueKey, jiraCloudSite, jiraIssueId } from "../defects/jira-defects";
import { criterionDefinition } from "../stories/criterion-id";
import { aside, jiraLines, MAX_CRITERIA } from "../stories/jira-story";
import { utcTimestamp } from "./input";
import { sourceTerms } from "./search-lexicon";
import { record } from "../webview/protocol-validation";
import { JIRA_PROJECT_KEY_SHAPE, projectFromKey } from "../xray/xray-adapter";

export interface ProjectIssue {
  id: string;
  key: string;
  updated: string;
  summary: string;
  description: string;
  descriptionIncomplete?: true;
  labels: string[];
  components: string[];
  criteria: { id: string; text: string; start: number; end: number }[];
}

export const maxIssues = 10_000;
export const maxProjectCriteria = 50_000;
export const maxJiraPages = 1000;
export const maxTerms = 1_000_000;
export const maxVocabulary = 100_000;
const maxText = 65_536;

export type ProjectFailureKind = "unreachable" | "unavailable" | "refused" | "response" | "download-limit" | "record-limit"
  | "term-limit" | "issue" | "revision" | "private-data" | "private-project" | "index";

export class ProjectFailure extends Error {
  constructor(readonly kind: ProjectFailureKind, message: string, readonly issue?: string) {super(message);}
}

const inlineLabels = new Set<unknown>(["mention", "emoji", "status"]);

function labelText(node: unknown): string | undefined {
  if (!record(node) || !inlineLabels.has(node["type"])) {return undefined;}
  const attrs = node["attrs"];
  const text = record(attrs) && (attrs["text"] ?? attrs["shortName"]);
  return text && typeof text === "string" ? text : undefined;
}

// Jira draws a label as its own shape, so it stays apart from a word or label that touches it.
function labelTouches(before: unknown, after: unknown): boolean {
  const joins = (node: unknown, edge: RegExp) => labelText(node) !== undefined
    || (record(node) && node["type"] === "text" && typeof node["text"] === "string" && edge.test(node["text"]));
  return (labelText(before) ?? labelText(after)) !== undefined
    && joins(before, /[\p{L}\p{M}\p{N}_]$/u) && joins(after, /^[\p{L}\p{M}\p{N}_]/u);
}

// Rewrite task lists, labelled inline nodes, captions and expand titles into the lists and text that jiraLines reads.
function readableNode(node: unknown, depth = 0): unknown {
  if (!record(node) || depth > 24) {return node;}
  const text = labelText(node);
  if (text !== undefined) {return { type: "text", text };}
  const type = node["type"];
  const attrs = node["attrs"];
  const children = node["content"];
  if (!Array.isArray(children)) {return node;}
  const content = children.flatMap((child, i): unknown[] => {
    const readable = readableNode(child, depth + 1);
    return labelTouches(children[i - 1], child) ? [{ type: "text", text: " " }, readable] : [readable];
  });
  if (type === "taskItem" || type === "decisionItem") {return { type: "listItem", content: [{ type: "paragraph", content }] };}
  // The wrapping node keeps its own type, so jiraLines still reports the description as incomplete.
  if (type === "caption") {return { ...node, content: [{ type: "paragraph", [aside]: true, content }] };}
  const title = (type === "expand" || type === "nestedExpand") && record(attrs) && attrs["title"];
  if (title && typeof title === "string") {content.unshift({ type: "paragraph", [aside]: true, content: [{ type: "text", text: title }] });}
  return { ...node, type: type === "taskList" || type === "decisionList" ? "bulletList" : type, content };
}

// Offsets belong to the original string. ADF has no plain-text offsets, so expose
// positions in its rendered text. This uses the Story Explorer paragraph reader after readableNode
// rewrites the nodes that Story Explorer does not read.
function passage(value: unknown) {
  let description = "";
  let descriptionIncomplete = false;
  // Each line that starts a criterion or ends the one before it. A plain heading has no ID.
  const boundaries: { id: string | undefined; offset: number; start: number; beside: boolean }[] = [];
  function mark(text: string, offset: number, heading: boolean, indent = "", beside = false) {
    const id = criterionDefinition(text)?.id;
    if (id || heading) {boundaries.push({ id, offset, start: offset + indent.length, beside });}
  }
  if (typeof value === "string") {
    description = value;
    if (description.length > maxText) {throw new Error("Description exceeds the text limit.");}
    for (const line of description.matchAll(/[^\r\n]+/g)) {mark(line[0], line.index, /^#{1,6}\s/.test(line[0]));}
  } else if (value !== null) {
    if (!record(value) || value["type"] !== "doc" || !Array.isArray(value["content"] ?? [])) {
      throw new Error("Jira description is unavailable.");
    }
    const parts: string[] = [];
    let length = 0;
    for (const line of jiraLines(readableNode({ ...value, content: value["content"] ?? [] }))) {
      descriptionIncomplete ||= !line.complete;
      const indent = line.indent ?? "";
      const part = indent + line.text;
      mark(line.text, length, line.heading !== undefined, indent, line.aside);
      length += part.length + 1;
      if (length > maxText + 1) {throw new Error("Description exceeds the text limit.");}
      parts.push(part);
    }
    description = parts.join("\n");
  }
  // A title or caption can come before the criterion it repeats, so compare them once every line is read.
  const inText = new Set(boundaries.filter(({ beside }) => !beside).map(({ id }) => id));
  const kept = boundaries.filter(({ id, beside }) => !beside || !inText.has(id));
  const ids = kept.flatMap(({ id }) => id ?? []);
  if (ids.length > MAX_CRITERIA) {throw new Error("Too many acceptance criteria.");}
  const criteria = kept.flatMap(({ id, start }, i): ProjectIssue["criteria"] => {
    if (!id || ids.indexOf(id) !== ids.lastIndexOf(id)) {return [];}
    const text = description.slice(start, kept[i + 1]?.offset).trimEnd();
    return [{ id, text, start, end: start + text.length }];
  });
  return { description, criteria, ...(descriptionIncomplete && { descriptionIncomplete: true as const }) };
}

export function contextSpans(description: string, criteria: ProjectIssue["criteria"]) {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (const criterion of criteria) {
    if (start < criterion.start) {spans.push({ start, end: criterion.start });}
    start = Math.max(start, criterion.end);
  }
  if (start < description.length) {spans.push({ start, end: description.length });}
  return spans;
}

export function criterionWording(text: string) {
  const lineEnd = text.search(/[\r\n]/);
  const first = lineEnd < 0 ? text : text.slice(0, lineEnd);
  const definition = criterionDefinition(first);
  return definition ? `${definition.label}${lineEnd < 0 ? "" : text.slice(lineEnd)}` : text;
}

function tags(value: unknown): string[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value) || value.length > 100) {throw new Error("Invalid project tags.");}
  return value.map((item: unknown) => {
    const name = record(item) ? item["name"] : item;
    if (typeof name !== "string" || name.length > 256) {throw new Error("Invalid project tag.");}
    return name;
  });
}

function validRevision(timestamp: string) {
  const date = timestamp.slice(0, 10);
  return /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:?\d\d)$/.test(timestamp)
    && Number.isFinite(Date.parse(timestamp)) && new Date(date).toISOString().startsWith(date);
}

export function issueId(value: unknown): value is string {
  return jiraIssueId(value) !== undefined;
}

export function issueKey(key: unknown, project: string): string | undefined {
  return typeof key === "string" && defectIssueKey(key) === key && projectFromKey(key) === project ? key : undefined;
}

export function issueIdentity(id: unknown, value: unknown, project: string) {
  const key = issueKey(value, project);
  if (!issueId(id) || !key) {throw new Error("Missing or out-of-scope Jira identity.");}
  return { id, key };
}

function projectIssue(row: unknown, project: string, jira: boolean): ProjectIssue {
  if (!record(row)) {throw new Error("Invalid project record.");}
  const { id, key } = issueIdentity(row["id"], row["key"], project);
  const fields = jira ? row["fields"] : row;
  if (!record(fields)) {throw new Error("Jira fields are unavailable.");}
  const { summary, description, updated = "", labels, components } = fields;
  if (typeof summary !== "string" || !summary.trim() || summary.length > 2000) {throw new Error("Jira summary is unavailable.");}
  if (typeof updated !== "string" || updated.length > 64 || (updated && !validRevision(updated))) {
    throw new Error("Invalid issue revision.");
  }
  return { id, key, summary, updated, ...passage(description), labels: tags(labels), components: tags(components) };
}

// A regular expression that repeats over escaped quotes overflows its stack on a field of several megabytes.
function csvField(csv: string, start: number) {
  const quoted = csv[start] === '"';
  let end = start;
  if (quoted) {
    do {end = csv.indexOf('"', end + 1) + 1;} while (end && csv[end] === '"');
    if (!end) {throw new Error("Invalid project CSV field.");}
  }
  const rest = /([^",\r\n]*)(,|\r\n?|\n|$)/y;
  rest.lastIndex = end;
  const [, text = "", delimiter] = rest.exec(csv) ?? [];
  if (delimiter === undefined || (quoted && text)) {throw new Error("Invalid project CSV field.");}
  return { text: quoted ? csv.slice(start + 1, end - 1).replaceAll('""', '"') : text, delimiter, next: rest.lastIndex };
}

// The export has one row per issue. Read quoted newlines as part of the field.
function* csvIssues(csv: string) {
  let headers: string[] | undefined;
  let row: string[] = [];
  let offset = csv.startsWith("\uFEFF") ? 1 : 0;
  while (offset < csv.length) {
    const { text, delimiter, next } = csvField(csv, offset);
    if (row.length >= 7) {throw new Error("Invalid project CSV field.");}
    offset = next;
    row.push(text);
    if (delimiter === ",") {
      if (offset !== csv.length) {continue;}
      row.push("");
    }
    if (row.length === 1 && !row[0]) {
      row = [];
      continue;
    }
    if (!headers) {
      const allowed = ["id", "key", "summary", "description", "updated", "labels", "components"];
      if (row.some(name => !allowed.includes(name)) || new Set(row).size !== row.length
        || !allowed.slice(0, 4).every(name => row.includes(name))) {throw new Error("Invalid project CSV header.");}
      headers = row;
    } else {
      if (row.length !== headers.length) {throw new Error("Invalid project CSV row.");}
      yield Object.fromEntries(headers.map((name, i) => {
        const text = row[i] ?? "";
        if (name !== "labels" && name !== "components") {return [name, text];}
        if (text.length > 25_699) {throw new Error("Invalid project tags.");}
        const parts = text.split("|", 101);
        if (parts.length > 100) {throw new Error("Invalid project tags.");}
        return [name, parts.filter(Boolean)];
      }));
    }
    row = [];
  }
  if (!headers) {throw new Error("Missing project CSV header.");}
}

export function projectPage(page: unknown, seen: Set<string>) {
  if (!record(page) || !Array.isArray(page["issues"]) || (page["isLast"] !== undefined && typeof page["isLast"] !== "boolean")) {
    throw new Error("Incomplete Jira download.");
  }
  const next = page["nextPageToken"];
  if (page["isLast"]) {
    if (next !== undefined) {throw new Error("Unexpected Jira continuation.");}
    return { issues: page["issues"], next: undefined };
  }
  if (typeof next !== "string" || !next || next.length > 4096 || seen.has(next)) {throw new Error("Invalid Jira continuation.");}
  seen.add(next);
  return { issues: page["issues"], next };
}

function* jiraIssues(pages: unknown) {
  if (!Array.isArray(pages) || !pages.length || pages.length > maxJiraPages) {throw new Error("Invalid Jira pages.");}
  const seen = new Set<string>();
  let token: string | undefined;
  for (const [i, page] of pages.entries()) {
    const { issues, next } = projectPage(page, seen);
    if (page.requestToken !== token || (next === undefined) !== (i === pages.length - 1)) {
      throw new Error("Incomplete Jira download.");
    }
    token = next;
    yield* issues;
  }
}

export function projectScope(site: unknown, project: unknown) {
  if (typeof site !== "string" || jiraCloudSite(site) !== site || typeof project !== "string" || project.length > 64
    || !JIRA_PROJECT_KEY_SHAPE.test(project) || project.toUpperCase() !== project) {throw new Error("Invalid Jira project scope.");}
  return { site, project };
}

export function readProject(value: unknown) {
  if (!record(value) || value["version"] !== 1) {throw new Error("Unsupported project export version.");}
  const { capturedAt, complete, issues, csv, pages } = value;
  const { site, project } = projectScope(value["site"], value["project"]);
  if (typeof capturedAt !== "string" || utcTimestamp(capturedAt) === undefined) {
    throw new Error("Expected a UTC project capture time.");
  }
  if (complete !== true) {throw new Error("Incomplete project export.");}
  if ([issues, csv, pages].filter(item => item !== undefined).length !== 1) {throw new Error("Choose a single project source.");}
  const rows = pages !== undefined ? jiraIssues(pages) : typeof csv === "string" ? csvIssues(csv)
    : Array.isArray(issues) ? issues : undefined;
  if (!rows) {throw new Error("Invalid project source.");}
  const batch = new ProjectRecords(project, pages !== undefined);
  for (const row of rows) {batch.add(row);}
  const source = pages !== undefined ? "jira" : csv !== undefined ? "csv" : "json";
  return { scope: { site, project, capturedAt, source, complete, issues: batch.issues.length, criteria: batch.criteria }, issues: batch.issues };
}

export class ProjectRecords {
  readonly issues: ProjectIssue[] = [];
  private readonly ids = new Set<string>();
  private readonly keys = new Set<string>();
  criteria = 0;
  incomplete = 0;

  constructor(private readonly project: string, private readonly jira: boolean) {}

  public add(row: unknown) {
    const issue = projectIssue(row, this.project, this.jira);
    if (this.ids.has(issue.id) || this.keys.has(issue.key)) {throw new Error("Duplicate Jira identity.");}
    if (this.issues.length >= maxIssues || this.criteria + issue.criteria.length > maxProjectCriteria) {
      throw new ProjectFailure("record-limit", "Project exceeds the issue or criterion limit.");
    }
    this.criteria += issue.criteria.length;
    if (issue.descriptionIncomplete) {this.incomplete++;}
    this.ids.add(issue.id);
    this.keys.add(issue.key);
    this.issues.push(issue);
    return issue;
  }
}

// The download and the search index count terms the same way, so an oversized scope stops before the last page.
export class ProjectTerms {
  readonly occurrences = new Map<string, number>();
  private remaining = maxTerms;

  private field(text: string, distinct = false) {
    const parsed = Array.from(sourceTerms(text, "all"));
    const unique = new Set(parsed);
    const tokens = distinct ? [...unique] : parsed;
    this.remaining -= tokens.length;
    for (const token of unique) {this.occurrences.set(token, (this.occurrences.get(token) ?? 0) + 1);}
    if (this.remaining < 0 || this.occurrences.size > maxVocabulary) {
      throw new ProjectFailure("term-limit", "Project search exceeds the index term limit.");
    }
    return tokens.length ? tokens.join(" ") : undefined;
  }

  public add({ summary, description, labels, components, criteria }: ProjectIssue) {
    const ordered = [...criteria].sort((a, b) => a.start - b.start);
    const context = contextSpans(description, ordered);
    return {
      context,
      fields: {
        summary: this.field(summary), labels: this.field(labels.join(" "), true), components: this.field(components.join(" "), true),
        description: this.field(context.map(({ start, end }) => description.slice(start, end)).join(" ")),
      },
      criteria: ordered.map(criterion => ({ criterion: { ...criterion }, wording: this.field(criterionWording(criterion.text)) })),
    };
  }
}
