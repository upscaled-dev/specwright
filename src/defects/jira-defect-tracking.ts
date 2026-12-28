import { RemoteOutcomeUnknownError } from "../core/workspace-trust";
import { jiraIssueSearchPages } from "../xray/jira-request";
import { RetryableRemoteError } from "../xray/remote-operation";
import { projectFromKey } from "../xray/xray-adapter";
import { jqlString } from "../xray/xray-search";
import type { DefectCase, TrackedDefect, TrackedDefectActivity } from "../webview/defects-protocol";
import { associatedCases, caseLabel, suiteLabel, type DefectTrackingScope } from "./defect-tracking-scope";
import {
  DefectJiraAccessError, defectIssueKey, jiraIssueId, jiraIssueIdentity, requestDefectJira, type DefectJiraConnection,
} from "./jira-defects";

export const TRACKED_DEFECT_LIMIT = 200;
const PAGE_SIZE = 25;
const FIELDS = ["summary", "status", "reporter", "assignee", "priority", "resolution", "updated", "labels"];
const ACCESS = {
  badRequest: "Jira rejected the tracking request. Check the tracking configuration and project permissions.",
  forbidden: "Jira denied access to these defects.",
  notFound: "Jira could not find the tracked issue or project.",
  failed: "Jira could not read tracked defects",
};

export interface TrackedDefectSearch {
  readonly issues: readonly TrackedDefect[];
  readonly incomplete: boolean;
  readonly ambiguousKeys?: readonly string[];
}

export function mergeTrackedDefects(
  fresh: TrackedDefectSearch, previous: readonly TrackedDefect[],
): TrackedDefectSearch {
  if (!fresh.incomplete) {return fresh;}
  const issues = new Map(fresh.issues.map((issue) => [issue.id, issue]));
  const confirmedKeys = new Set([...(fresh.ambiguousKeys ?? []), ...fresh.issues.map(({ key }) => key)]);
  const cachedKeysWithId = new Set(previous.flatMap(({ id, key }) => (jiraIssueId(id) ? [key] : [])));
  for (const issue of previous) {
    if (issues.size >= TRACKED_DEFECT_LIMIT) {break;}
    const id = jiraIssueId(issue.id);
    const identity = jiraIssueIdentity(issue);
    if (!issues.has(identity) && !confirmedKeys.has(issue.key) && (id || !cachedKeysWithId.has(issue.key))) {
      issues.set(identity, issue);
    }
  }
  return { ...fresh, issues: [...issues.values()] };
}

export class DefectOutsideScopeError extends Error {}

interface JiraTrackedDefect {
  readonly summary: TrackedDefect;
  readonly labels: readonly string[];
  readonly statusId: string | undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function string(value: unknown, limit = 255): string {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function named(value: unknown): string {
  return string(record(value)["name"]);
}

function person(value: unknown): string {
  return string(record(value)["displayName"]);
}

function list(value: unknown, limit: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, limit) : [];
}

function workflowId(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{1,24}$/.test(value) ? value : undefined;
}

function parsedIssue(value: unknown, scope: DefectTrackingScope): JiraTrackedDefect | undefined {
  const issue = record(value);
  const id = jiraIssueId(issue["id"]);
  const key = defectIssueKey(string(issue["key"]));
  if (!id || !key) {return undefined;}
  const fields = record(issue["fields"]);
  const labels = list(fields["labels"], 500).map((label) => string(label, 255));
  const status = record(fields["status"]);
  return {
    labels,
    statusId: workflowId(status["id"]),
    summary: {
      id, key, project: projectFromKey(key), cases: associatedCases(scope, labels), title: string(fields["summary"]) || key,
      status: named(status) || "Unknown", done: record(status["statusCategory"])["key"] === "done",
      reporter: person(fields["reporter"]), assignee: person(fields["assignee"]), priority: named(fields["priority"]),
      resolution: named(fields["resolution"]), updated: string(fields["updated"], 40),
    },
  };
}

function inScope(issue: TrackedDefect, scope: DefectTrackingScope): boolean {
  return scope.projects.includes(issue.project);
}

export async function searchTrackedDefects(
  connection: DefectJiraConnection, scope: DefectTrackingScope, identity?: DefectCase,
): Promise<TrackedDefectSearch> {
  const projects = scope.projects.map(jqlString).join(", ");
  const filter = identity ? ` AND labels = ${jqlString(caseLabel(scope, identity))}` : "";
  const jql = `project in (${projects}) AND labels = ${jqlString(suiteLabel(scope))}${filter} ORDER BY updated DESC`;
  const issues = new Map<string, TrackedDefect>();
  const idsByKey = new Map<string, string>();
  const ambiguous = new Set<string>();
  const searchResult = (partial: boolean): TrackedDefectSearch => ({
    issues: [...issues.values()].filter(({ key }) => !ambiguous.has(key)),
    incomplete: partial || ambiguous.size > 0,
    ...(ambiguous.size ? { ambiguousKeys: [...ambiguous] } : {}),
  });
  const tokens = new Set<string>();
  let incomplete = false;
  const search = { jql, fields: FIELDS, maxResults: PAGE_SIZE };
  const paging = await jiraIssueSearchPages(search, TRACKED_DEFECT_LIMIT / PAGE_SIZE, async (endpoint, body) => {
    const result = await requestDefectJira(connection, endpoint, {
      method: "POST", body, access: ACCESS, wrapAccess: true,
      parse: (value) => {
        const response = record(value);
        if (!Array.isArray(response["issues"])) {throw new RetryableRemoteError("Jira returned an incomplete issue list.");}
        return { issues: response["issues"], next: string(response["nextPageToken"], 4096), last: response["isLast"] === true };
      },
    });
    incomplete ||= result.issues.length > PAGE_SIZE;
    for (const raw of result.issues.slice(0, PAGE_SIZE)) {
      const issue = parsedIssue(raw, scope);
      if (!issue) {incomplete = true; continue;}
      const { summary, labels } = issue;
      if (!inScope(summary, scope)) {continue;}
      const knownId = idsByKey.get(summary.key);
      if (knownId && knownId !== summary.id) {ambiguous.add(summary.key);}
      else {idsByKey.set(summary.key, summary.id);}
      if (labels.includes(suiteLabel(scope)) && (!identity || labels.includes(caseLabel(scope, identity)))) {
        issues.set(summary.id, summary);
      }
    }
    if (result.last) {return undefined;}
    if (!result.next || tokens.has(result.next)) {
      incomplete = true;
      return undefined;
    }
    tokens.add(result.next);
    return result.next;
  });
  return searchResult(incomplete || paging === "page-limit");
}

async function readIssue(
  connection: DefectJiraConnection, scope: DefectTrackingScope, idOrKey: string, details = false,
): Promise<{ issue: JiraTrackedDefect; files: readonly TrackedDefectActivity[] }> {
  const id = jiraIssueId(idOrKey);
  if (!id && defectIssueKey(idOrKey) !== idOrKey) {throw new Error("Invalid Jira issue identity.");}
  const fields = details ? [...FIELDS, "attachment"] : FIELDS;
  return requestDefectJira(connection, `issue/${encodeURIComponent(idOrKey)}?fields=${fields.join(",")}`, {
    access: ACCESS, wrapAccess: true,
    parse: (data) => {
      const issue = parsedIssue(data, scope);
      if (!issue) {throw new RetryableRemoteError("Jira did not confirm the issue identity.");}
      if (!inScope(issue.summary, scope) || (id && issue.summary.id !== id)) {
        throw new DefectOutsideScopeError("This issue is outside the configured tracking projects.");
      }
      const files = list(record(record(data)["fields"])["attachment"], 20).flatMap((entry) => {
        const file = record(entry);
        const name = string(file["filename"]);
        return name ? [{ text: `Attached ${name}`, author: person(file["author"]), at: string(file["created"], 40) }] : [];
      });
      return { issue, files };
    },
  });
}

export async function registerTrackedDefect(
  connection: DefectJiraConnection, scope: DefectTrackingScope, idOrKey: string, identity?: DefectCase, expectedKey?: string,
): Promise<TrackedDefect> {
  const { issue } = await readIssue(connection, scope, idOrKey);
  if (expectedKey && issue.summary.key !== expectedKey) {throw new Error("Jira did not confirm the selected issue.");}
  const labels = [suiteLabel(scope), ...(identity ? [caseLabel(scope, { id: identity.id })] : [])];
  if (identity?.example) {labels.push(caseLabel(scope, identity));}
  const missing = labels.filter((label) => !issue.labels.includes(label));
  if (!missing.length) {return issue.summary;}
  try {
    await requestDefectJira(connection, `issue/${issue.summary.id}`, {
      method: "PUT", operation: "jira.issue.labels.update",
      body: { update: { labels: missing.map((add) => ({ add })) } }, wrapAccess: true,
      access: {
        ...ACCESS,
        badRequest: "Jira rejected the tracking labels. Check the Labels field and project configuration.",
        forbidden: "Jira denied permission to edit the Labels field.",
        failed: "Jira could not update tracking labels",
      },
      parse: () => undefined,
    });
  } catch (error) {
    if (!(error instanceof RemoteOutcomeUnknownError)) {throw error;}
  }
  const confirmed = await readIssue(connection, scope, issue.summary.id);
  if ((expectedKey && confirmed.issue.summary.key !== expectedKey) || !labels.every((label) => confirmed.issue.labels.includes(label))) {
    throw new Error("Jira has not confirmed the tracking labels. Refresh or retry tracking.");
  }
  return confirmed.issue.summary;
}

export async function trackedDefectDetail(
  connection: DefectJiraConnection, scope: DefectTrackingScope, id: string,
): Promise<{ issue: TrackedDefect; activity: readonly TrackedDefectActivity[]; notice?: string | undefined }> {
  const { issue, files } = await readTrackedIssue(connection, scope, id, true);
  try {
    const history = await recentHistory(connection, issue.summary.id);
    return {
      issue: issue.summary, activity: [...files, ...history].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30),
      notice: "Showing recent status, assignee, resolution and attachment activity.",
    };
  } catch (error) {
    if (connection.signal.aborted || (error instanceof DefectJiraAccessError && error.status === 401)) {throw error;}
    return { issue: issue.summary, activity: files, notice: "Jira change history could not be loaded. Open the issue in Jira to see more activity." };
  }
}

export async function readTrackedDefect(
  connection: DefectJiraConnection, scope: DefectTrackingScope, id: string,
): Promise<TrackedDefect> {
  return (await readTrackedIssue(connection, scope, id)).issue.summary;
}

async function readTrackedIssue(connection: DefectJiraConnection, scope: DefectTrackingScope, id: string, details = false) {
  const result = await readIssue(connection, scope, id, details);
  const { issue } = result;
  if (!issue.labels.includes(suiteLabel(scope))) {throw new DefectOutsideScopeError("This issue is no longer tracked in this suite.");}
  return result;
}

async function recentHistory(connection: DefectJiraConnection, id: string): Promise<TrackedDefectActivity[]> {
  const limit = 20;
  const read = (start: number) => requestDefectJira(connection, `issue/${id}/changelog?maxResults=${limit}&startAt=${start}`, {
    access: ACCESS, wrapAccess: true,
    parse: (data) => {
      const page = record(data);
      const total = page["total"];
      if (!Array.isArray(page["values"])) {throw new Error("Jira returned an invalid change history.");}
      return { total: typeof total === "number" && Number.isSafeInteger(total) ? total : 0, entries: list(page["values"], limit) };
    },
  });
  const first = await read(0);
  const recent = first.total > limit ? await read(first.total - limit) : first;
  return recent.entries.flatMap((entry) => {
    const change = record(entry);
    const author = person(change["author"]);
    const at = string(change["created"], 40);
    return list(change["items"], 20).flatMap((item) => {
      const fields = record(item);
      if (!["status", "assignee", "resolution"].includes(string(fields["fieldId"] ?? fields["field"]))) {return [];}
      return [{ author, at, text: `${string(fields["field"])}: ${string(fields["fromString"]) || "None"} → ${string(fields["toString"]) || "None"}` }];
    });
  });
}

interface JiraResolution {
  readonly id: string;
  readonly name: string;
}

export interface DefectTransition {
  readonly id: string;
  readonly name: string;
  readonly to: string;
  readonly resolutions: readonly JiraResolution[];
  readonly supported: boolean;
}

export interface DefectTransitionReview {
  readonly issue: TrackedDefect;
  readonly statusId: string;
  readonly version: string;
  readonly transitions: readonly DefectTransition[];
}

export async function reviewDefectTransitions(
  connection: DefectJiraConnection, scope: DefectTrackingScope, id: string,
): Promise<DefectTransitionReview> {
  const { issue } = await readIssue(connection, scope, id);
  if (!issue.labels.includes(suiteLabel(scope)) || !issue.statusId || !issue.summary.updated) {
    throw new Error("Jira could not confirm the current tracked status. Refresh the issue before changing it.");
  }
  const transitions = await requestDefectJira(connection, `issue/${id}/transitions?expand=transitions.fields`, {
    access: ACCESS, wrapAccess: true,
    parse: (data) => {
      const entries = record(data)["transitions"];
      if (!Array.isArray(entries)) {throw new Error("Jira returned an invalid transition list. Open the issue in Jira.");}
      return entries.slice(0, 50).flatMap((entry) => {
        const transition = record(entry);
        const id = workflowId(transition["id"]);
        const to = workflowId(record(transition["to"])["id"]);
        const name = named(transition);
        if (!id || !to || !name || transition["isAvailable"] === false) {return [];}
        const fields = record(transition["fields"]);
        const required = Object.entries(fields).filter(([, field]) => record(field)["required"] === true);
        const resolutions = record(fields["resolution"])["required"] === true ? list(record(fields["resolution"])["allowedValues"], 50).flatMap((entry) => {
          const choice = record(entry);
          const id = workflowId(choice["id"]);
          const name = named(choice);
          return id && name ? [{ id, name }] : [];
        }) : [];
        const supported = transition["fields"] !== undefined &&
          required.every(([key]) => key === "resolution" && resolutions.length > 0);
        return [{ id, to, name, resolutions, supported }];
      });
    },
  });
  return { issue: issue.summary, statusId: issue.statusId, version: `${issue.statusId}:${issue.summary.updated}`, transitions };
}

export async function applyDefectTransition(
  connection: DefectJiraConnection, scope: DefectTrackingScope, review: DefectTransitionReview,
  choice: DefectTransition, resolution: JiraResolution | undefined,
  reserve: () => Promise<() => Promise<void>>,
): Promise<TrackedDefect> {
  const id = review.issue.id;
  const fresh = await reviewDefectTransitions(connection, scope, id);
  const available = fresh.transitions.find((transition) => transition["id"] === choice["id"]);
  if (fresh.version !== review.version || !available || JSON.stringify(available) !== JSON.stringify(choice)) {
    throw new Error(`Jira now shows ${fresh.issue.status}. Review the current issue and choose an action again.`);
  }
  if (!available.supported || (available.resolutions.length > 0 &&
    !available.resolutions.some((value) => value.id === resolution?.id))) {
    throw new Error("Open the issue in Jira to complete this transition.");
  }
  connection.signal.throwIfAborted();
  const settle = await reserve();
  if (connection.signal.aborted) {
    await settle();
    connection.signal.throwIfAborted();
  }
  let unknown = false;
  try {
    await requestDefectJira(connection, `issue/${id}/transitions`, {
      method: "POST", operation: "jira.issue.transition",
      body: { transition: { id: available.id }, ...(resolution ? { fields: { resolution: { id: resolution.id } } } : {}) },
      access: { ...ACCESS, failed: "Jira could not change the issue status" }, wrapAccess: true, parse: () => undefined,
    });
  } catch (error) {
    if (!(error instanceof RemoteOutcomeUnknownError)) {await settle(); throw error;}
    unknown = true;
  }
  const { issue } = await readIssue(connection, scope, id);
  if (issue.statusId !== available.to || (resolution && issue.summary.resolution !== resolution.name) ||
    (unknown && `${issue.statusId}:${issue.summary.updated}` === fresh.version)) {
    throw new Error(`Jira shows ${issue.summary.status}. Check the previous transition in Jira before changing the status again.`);
  }
  await settle();
  return issue.summary;
}
