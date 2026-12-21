import type { Logger } from "../utils/logger";
import { maskValues, serverMessageOf } from "../utils/text";
import { jiraAccessError, jiraBasicAuthHeader, jiraSecrets, type FetchLike, type JiraAccessMessages } from "../xray/jira-project-search";
import {
  abortableRemoteSleep, operationIdentity, RetryableRemoteError, retryAfterMilliseconds, runRemoteOperation, type RemoteOperationName,
} from "../xray/remote-operation";
import type { XrayJiraCredentials } from "../xray/xray-credential-store";
import { canonicalizeXrayKey, JIRA_KEY_SHAPE, JIRA_PROJECT_KEY_SHAPE, projectFromKey } from "../xray/xray-adapter";

const MAX_PROJECT_KEY_LENGTH = 64;
const MAX_ISSUE_NUMBER_LENGTH = 19;
const JIRA_SITE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
const RESPONSE_LIMIT = 256 * 1024;

export function jiraCloudSite(value: string): string | undefined {
  const host = value.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  return JIRA_SITE.test(host) ? host : undefined;
}

export function defectIssueKey(value: string): string | undefined {
  const key = canonicalizeXrayKey(value.trim());
  if (key.length > MAX_PROJECT_KEY_LENGTH + MAX_ISSUE_NUMBER_LENGTH + 1 || !JIRA_KEY_SHAPE.test(key)) {return undefined;}
  const project = projectFromKey(key);
  return project.length <= MAX_PROJECT_KEY_LENGTH && key.length - project.length - 1 <= MAX_ISSUE_NUMBER_LENGTH ? key : undefined;
}

export interface DefectJiraConnection {
  readonly site: string;
  readonly credentials: XrayJiraCredentials;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly fetchImpl?: FetchLike | undefined;
}

export interface JiraBugDraft {
  readonly project: string;
  readonly priority: string;
  readonly summary: string;
  readonly description: string;
}

export function normalizeJiraBugDraft(draft: JiraBugDraft): JiraBugDraft {
  const project = canonicalizeXrayKey(draft.project.trim());
  const summary = draft.summary.trim();
  if (project.length > MAX_PROJECT_KEY_LENGTH || !JIRA_PROJECT_KEY_SHAPE.test(project)) {
    throw new Error("Enter the Jira project key.");
  }
  if (!summary) {throw new Error("Enter a summary for the bug.");}
  return { project, summary, description: draft.description, priority: draft.priority.trim() };
}

function documentFor(description: string): object {
  const content = description.split(/\r?\n/).map((line) => {
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const text = heading?.[2] ?? line;
    const children = text ? [{ type: "text", text }] : [];
    return heading
      ? { type: "heading", attrs: { level: heading[1]?.length }, content: children }
      : { type: "paragraph", content: children };
  });
  return { type: "doc", version: 1, content };
}

async function readResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {return undefined;}
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {break;}
      total += value.byteLength;
      if (total > RESPONSE_LIMIT) {return undefined;}
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class DefectJiraAccessError extends Error {
  constructor(public readonly status: number, public readonly access: Error) {
    super(access.message);
  }
}

export async function requestDefectJira<T>(
  connection: DefectJiraConnection,
  endpoint: string,
  options: {
    readonly method?: "POST" | "PUT";
    readonly operation?: RemoteOperationName;
    readonly body?: object;
    readonly access: JiraAccessMessages;
    readonly badRequest?: (data: unknown) => string;
    readonly wrapAccess?: boolean;
    readonly parse: (data: unknown) => T;
  },
): Promise<T> {
  if (!jiraCloudSite(connection.site) || connection.site !== jiraCloudSite(connection.site)) {
    throw new Error("Enter a Jira Cloud site ending in .atlassian.net.");
  }
  const writing = options.operation !== undefined;
  const { site, credentials, logger, signal, fetchImpl = fetch } = connection;
  const identity = operationIdentity(options.operation ?? "jira.issues.read");
  return runRemoteOperation(async () => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    let response: Response;
    try {
      response = await fetchImpl(`https://${site}/rest/api/3/${endpoint}`, {
        method: options.method ?? "GET",
        headers: { Authorization: jiraBasicAuthHeader(credentials), Accept: "application/json", "Content-Type": "application/json" },
        body: options.body ? JSON.stringify(options.body) : null,
        redirect: "error",
        signal: deadline,
      });
    } catch {
      throw new RetryableRemoteError("Jira did not return a response.");
    }
    if (response.status >= 500 || response.status === 408 || (!writing && response.status === 429)) {
      await response.body?.cancel().catch(() => undefined);
      throw new RetryableRemoteError(`Jira returned HTTP ${response.status}.`, retryAfterMilliseconds(response.headers.get("retry-after")));
    }
    const data = await readResponse(response);
    if (!response.ok) {
      const access = jiraAccessError(response.status, {
        ...options.access, ...(response.status === 400 && options.badRequest ? { badRequest: options.badRequest(data) } : {}),
      });
      throw options.wrapAccess ? new DefectJiraAccessError(response.status, access) : access;
    }
    return options.parse(data);
  }, { identity, logger, signal, sleep: abortableRemoteSleep, random: Math.random, abortError: () => new Error("The Jira request was cancelled.") });
}

export function jiraIssueId(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{1,24}$/.test(value) ? value : undefined;
}

function parseReceipt(data: unknown): { key: string; id?: string | undefined } {
  const issue = data as { key?: unknown; id?: unknown } | null | undefined;
  const key = typeof issue?.key === "string" ? defectIssueKey(issue.key) : undefined;
  if (!key) {throw new RetryableRemoteError("Jira did not confirm the issue key.");}
  return { key, id: jiraIssueId(issue?.id) };
}

export function createJiraBug(connection: DefectJiraConnection, draft: JiraBugDraft): ReturnType<typeof createIssue> {
  return createIssue(connection, {
    project: { key: draft.project },
    issuetype: { name: "Bug" },
    summary: draft.summary,
    description: documentFor(draft.description),
    ...(draft.priority ? { priority: { name: draft.priority } } : {}),
  });
}

function createIssue(connection: DefectJiraConnection, fields: object): Promise<ReturnType<typeof parseReceipt>> {
  return requestDefectJira(connection, "issue", {
    method: "POST", operation: "jira.issue.create", body: { fields }, parse: parseReceipt,
    badRequest: (data) => {
      const problem = serverMessageOf(data);
      return problem ? `Jira rejected the bug details. ${maskValues(problem, jiraSecrets(connection.credentials))}`
        : "Jira rejected the bug details. Check the project, priority, and required fields.";
    },
    access: {
      forbidden: "Jira denied permission to create a bug in this project.",
      notFound: "Jira could not find the selected project.",
      failed: "Jira could not create the bug",
    },
  });
}

export function verifyDefectIssue(connection: DefectJiraConnection, key: string): Promise<ReturnType<typeof parseReceipt>> {
  return requestDefectJira(connection, `issue/${encodeURIComponent(key)}?fields=issuetype`, {
    parse: parseReceipt,
    access: {
      forbidden: "Jira denied access to this issue.", notFound: "Jira could not find this issue.", failed: "Jira could not verify the issue",
    },
  });
}
