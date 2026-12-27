import { serverText } from "../utils/text";
import { describeShape } from "./xray-diagnostics";
import { JiraAccessError, jiraAccessError, JiraAccessMessages } from "./jira-project-search";
import { readJira, type JiraConnection } from "./jira-request";
import { jqlString } from "./xray-search";

const PAGE_SIZE = 50;
// Hard ceiling on issues enumerated per search (mirrors the 200-project cap): a very large result set
// renders truncated and honest rather than paging forever.
const MAX_ISSUES = 200;
const MAX_PAGES = Math.ceil(MAX_ISSUES / PAGE_SIZE) + 1;

// The container kinds pin the search to one Xray issue type; a requirement is any issue type the
// project uses for its stories, so that kind names none and searches on scope alone. Because scope is
// all it has, a requirement search REQUIRES a project key: an unscoped one would sweep the whole site.
export type JiraIssueKind = "execution" | "test-plan" | "requirement";

// The Jira issuetype names Xray provisions for each container kind. The execution name is only the
// default: a project can map a differently named work type, so `xray.executionIssueType` overrides it.
export const ISSUE_TYPE_NAME: Record<Exclude<JiraIssueKind, "requirement">, string> = {
  execution: "Test Execution",
  "test-plan": "Test Plan",
};

export interface JiraIssue {
  readonly key: string;
  readonly summary: string;
}

export interface JiraIssueSearchResult {
  readonly issues: JiraIssue[];
  // True when the cap cut the list short or a page could not be fully read; the picker must not treat
  // absence from a truncated list as "no such execution".
  readonly truncated: boolean;
}

export interface JiraIssueSearchDeps extends JiraConnection {
  kind: JiraIssueKind;
  // A project key that scopes the search (the brief's `project = <key>` clause). Empty = unscoped.
  query: string;
  // The configured execution work type name. Every kind passes it; only the execution kind reads it.
  executionIssueType: string;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

interface IssuePage {
  issues: JiraIssue[];
  isLast: boolean;
  incomplete: boolean;
  nextPageToken: string | undefined;
}

function parsePage(body: unknown): IssuePage {
  const record =
    body !== null && typeof body === "object"
      ? (body as { issues?: unknown; isLast?: unknown; nextPageToken?: unknown })
      : {};
  const issues: JiraIssue[] = [];
  for (const entry of Array.isArray(record.issues) ? record.issues : []) {
    const key = readString((entry as { key?: unknown } | null)?.key);
    const summary = readString((entry as { fields?: { summary?: unknown } } | null)?.fields?.summary);
    if (key) {
      issues.push({ key, summary: summary ?? key });
    }
  }
  return {
    issues,
    incomplete: !Array.isArray(record.issues) || issues.length !== record.issues.length,
    isLast: record.isLast === true,
    nextPageToken: readString(record.nextPageToken),
  };
}

const ISSUE_ACCESS_MESSAGES: JiraAccessMessages = {
  badRequest: "Jira rejected the search: check the project key.",
  forbidden: "Jira denied access: the API token lacks permission to search issues.",
  notFound: "Jira search endpoint not found: check the site host.",
  failed: "Jira issue search failed",
};

function buildJql(kind: JiraIssueKind, query: string, executionIssueType: string): string {
  const project = query.trim();
  const clauses: string[] = [];
  if (project !== "") {
    clauses.push(`project = ${jqlString(project)}`);
  }
  if (kind !== "requirement") {
    const issueType = kind === "execution" ? executionIssueType : ISSUE_TYPE_NAME[kind];
    clauses.push(`issuetype = ${jqlString(issueType)}`);
  }
  const where = clauses.length === 0 ? "" : `${clauses.join(" AND ")} `;
  return `${where}ORDER BY created DESC`;
}

class JiraIssueSearch {
  private readonly jql: string;

  constructor(private readonly deps: JiraIssueSearchDeps) {
    this.jql = buildJql(deps.kind, deps.query, deps.executionIssueType);
  }

  public async run(): Promise<JiraIssueSearchResult> {
    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    let truncated = false;
    for (let requested = 0; requested < MAX_PAGES; requested++) {
      const page = await this.requestPage(nextPageToken);
      for (const issue of page.issues) {
        if (issues.length >= MAX_ISSUES) {
          return { issues, truncated: true };
        }
        issues.push(issue);
      }
      truncated ||= page.incomplete;
      if (issues.length >= MAX_ISSUES) {
        return { issues, truncated: truncated || !page.isLast && page.nextPageToken !== undefined };
      }
      if (page.isLast || page.nextPageToken === undefined) {
        return { issues, truncated };
      }
      nextPageToken = page.nextPageToken;
    }
    return { issues, truncated: true };
  }

  private requestPage(nextPageToken: string | undefined): Promise<IssuePage> {
    const body = { jql: this.jql, maxResults: PAGE_SIZE, fields: ["summary"], nextPageToken };
    return readJira(this.deps, "search/jql", { operation: "jira.issues.read", method: "POST", body },
      ({ ok, status, data, refusal }) => {
        if (!ok) {
          this.deps.logger.error(`Jira issue search failed (HTTP ${status}); response body:\n${serverText(refusal)}`);
          throw jiraAccessError(status, ISSUE_ACCESS_MESSAGES);
        }
        this.deps.logger.info(`POST /rest/api/3/search/jql → ${status}; page shape:\n${JSON.stringify(describeShape(data), null, 2)}`);
        return parsePage(data);
      });
  }
}

/**
 * Searches the Jira issues of one {@link JiraIssueKind} via `POST /rest/api/3/search/jql` (basic auth,
 * JQL `project = "<key>" AND issuetype = "<type>" ORDER BY created DESC` with each clause dropped when
 * it does not apply, `nextPageToken` pagination, capped at {@link MAX_ISSUES}). Returns `{ issues,
 * truncated }`. Throws {@link JiraAccessError} with a value-free message on a terminal failure. An
 * unscoped requirement search is refused here, before any request leaves. A refused response is logged
 * with its body verbatim, masked by {@link jiraSecrets}, JWT-scrubbed and clipped at 300; a page that
 * succeeds is logged as shape/status/count only.
 */
export function searchJiraIssues(deps: JiraIssueSearchDeps): Promise<JiraIssueSearchResult> {
  if (deps.kind === "requirement" && deps.query.trim() === "") {
    return Promise.reject(new JiraAccessError("Searching requirements needs a project key to scope the search."));
  }
  return new JiraIssueSearch(deps).run();
}
