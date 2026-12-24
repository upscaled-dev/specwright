import { serverMessageOf, serverText } from "../utils/text";
import { JIRA_PROJECT_KEY_SHAPE } from "./xray-adapter";
import { describeShape } from "./xray-diagnostics";
import { JiraAccessError, readJira, type JiraConnection } from "./jira-request";

export { JiraAccessError, JIRA_UNREACHABLE, jiraBasicAuthHeader, jiraSecrets, type FetchLike } from "./jira-request";

const PAGE_SIZE = 50;
// Hard ceiling on projects enumerated per site (§5 project-view bullet). A site with more projects
// than this renders a truncated, honest list rather than paging a huge account forever.
const MAX_PROJECTS = 200;
const MAX_PAGES = Math.ceil(MAX_PROJECTS / PAGE_SIZE) + 1;

export interface JiraProject {
  readonly key: string;
  readonly name: string;
}

export interface JiraProjectSearchResult {
  readonly projects: JiraProject[];
  // A capped or unreadable page cannot establish that an unlisted project is missing.
  readonly truncated: boolean;
}

export interface JiraProjectSearchDeps extends JiraConnection {
  // Endpoint-side filter, matched case-insensitively against key AND name by Jira. Absent = the whole
  // accessible list, so a filtered search still sees matches beyond the MAX_PROJECTS cap.
  query?: string | undefined;
}

// What one endpoint means by each refusal. 401 is the same wherever Jira refuses credentials, so the
// mapper owns it; `badRequest` is only meaningful where a 400 is terminal (a malformed JQL, say).
export interface JiraAccessMessages {
  readonly badRequest?: string | undefined;
  readonly forbidden: string;
  readonly notFound: string;
  // Suffixed with the status: `<failed> (HTTP 409).`
  readonly failed: string;
}

// Value-free message for each terminal Jira status; the response body may echo account details, so
// only the status drives the wording.
export function jiraAccessError(status: number, messages: JiraAccessMessages): JiraAccessError {
  if (status === 400 && messages.badRequest !== undefined) {
    return new JiraAccessError(messages.badRequest);
  }
  if (status === 401) {
    return new JiraAccessError("Jira authentication failed: check your Jira email and API token.");
  }
  if (status === 403) {
    return new JiraAccessError(messages.forbidden);
  }
  if (status === 404) {
    return new JiraAccessError(messages.notFound);
  }
  return new JiraAccessError(`${messages.failed} (HTTP ${status}).`);
}

interface JiraPage {
  projects: JiraProject[];
  isLast: boolean;
  incomplete: boolean;
  nextPage: string | undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parsePage(body: unknown): JiraPage {
  const record =
    body !== null && typeof body === "object"
      ? (body as { values?: unknown; isLast?: unknown; nextPage?: unknown })
      : {};
  const projects: JiraProject[] = [];
  for (const entry of Array.isArray(record.values) ? record.values : []) {
    const key = readString((entry as { key?: unknown } | null)?.key);
    const name = readString((entry as { name?: unknown } | null)?.name);
    if (key && JIRA_PROJECT_KEY_SHAPE.test(key)) {
      projects.push({ key, name: name ?? key });
    }
  }
  return {
    projects,
    incomplete: !Array.isArray(record.values) || projects.length !== record.values.length,
    isLast: record.isLast === true,
    nextPage: readString(record.nextPage),
  };
}

const PROJECT_ACCESS_MESSAGES: JiraAccessMessages = {
  forbidden: "Jira denied access: the API token lacks permission to list projects.",
  notFound: "Jira project search endpoint not found: check the site host.",
  failed: "Jira project list failed",
};

const PROJECT_SEARCH = "project/search";

function nextOffset(nextPage: string, site: string, start: number): number | undefined {
  let url: URL;
  try {url = new URL(nextPage);} catch {return undefined;}
  if (url.origin !== `https://${site}` || url.pathname !== `/rest/api/3/${PROJECT_SEARCH}`
    || url.username || url.password || url.hash) {return undefined;}
  const offsets = url.searchParams.getAll("startAt");
  if (offsets.length !== 1 || !/^\d+$/.test(offsets[0] ?? "")) {return undefined;}
  const offset = Number(offsets[0]);
  return offset > start && offset <= start + PAGE_SIZE ? offset : undefined;
}

/**
 * Lists the Jira projects the supplied credentials can access via `GET /rest/api/3/project/search`
 * (basic auth, `values[].{key,name}`, paginated by `isLast`/`nextPage`, capped at {@link MAX_PROJECTS}),
 * narrowed server-side by the optional `query` (Jira matches key and name, case-insensitively).
 * Returns `{ projects, truncated }`: `truncated` is true for incomplete or malformed pages, so callers
 * never treat absence from a partial list as proof a project is missing. Throws {@link JiraAccessError}
 * with a value-free message on a terminal failure. A refused response is logged with its body verbatim,
 * masked by {@link jiraSecrets}, JWT-scrubbed and clipped at 300; a page that succeeds is logged as
 * shape/status/count only.
 */
export async function searchJiraProjects(deps: JiraProjectSearchDeps): Promise<JiraProjectSearchResult> {
  const projects: JiraProject[] = [];
  const query = deps.query?.trim() ?? "";
  const filter = query === "" ? "" : `&query=${encodeURIComponent(query)}`;
  let start = 0;
  let truncated = false;
  for (let requested = 0; requested < MAX_PAGES; requested++) {
    const endpoint = `${PROJECT_SEARCH}?startAt=${start}&maxResults=${PAGE_SIZE}${filter}`;
    const page = await readJira(deps, endpoint, { operation: "jira.projects.read" }, ({ ok, status, data, refusal }) => {
      if (!ok) {
        deps.logger.error(`Jira project search failed (HTTP ${status}); response body:\n${serverText(refusal)}`);
        throw jiraAccessError(status, PROJECT_ACCESS_MESSAGES);
      }
      deps.logger.info(`GET /rest/api/3/project/search → ${status}; page shape:\n${JSON.stringify(describeShape(data), null, 2)}`);
      return parsePage(data);
    });
    for (const project of page.projects) {
      if (projects.length >= MAX_PROJECTS) {return { projects, truncated: true };}
      projects.push(project);
    }
    truncated ||= page.incomplete;
    if (page.isLast) {return { projects, truncated };}
    const next = page.nextPage && nextOffset(page.nextPage, deps.site, start);
    if (!next || projects.length >= MAX_PROJECTS) {break;}
    start = next;
  }
  return { projects, truncated: true };
}

/**
 * Confirms who the stored Jira credentials authenticate as via `GET /rest/api/3/myself`, returning the
 * display name the site knows them by. Throws {@link JiraAccessError} carrying the status and the
 * server's own words when the site refuses, which is where a missing permission shows up first.
 */
export function fetchJiraIdentity(deps: JiraConnection): Promise<string> {
  return readJira(deps, "myself", { operation: "jira.profile.read" }, ({ ok, status, data, refusal }) => {
    if (!ok) {
      deps.logger.error(`GET /rest/api/3/myself → ${status}; response body:\n${serverText(refusal)}`);
      const message = serverMessageOf(data ?? refusal);
      throw new JiraAccessError(message === undefined
        ? `Jira identity check failed (HTTP ${status}).`
        : `Jira identity check failed (HTTP ${status}): ${message}`);
    }
    const identity = data as { accountId?: unknown; displayName?: unknown; emailAddress?: unknown } | undefined;
    const name = readString(identity?.displayName) ?? readString(identity?.emailAddress);
    if (!readString(identity?.accountId)) {
      throw new JiraAccessError("Jira did not return a verified account.");
    }
    deps.logger.info(`GET /rest/api/3/myself → ${status}; identity received`);
    return name ?? "an unnamed account";
  });
}
