import { maxGraphBytes } from "../framework-map/storage";
import { jiraAuthSecrets, readJira, type JiraConnection } from "../xray/jira-request";
import { projectPage, projectScope, ProjectRecords, type ProjectIssue } from "./project-input";
import { buildProjectIndex } from "./project-worker-client";
import type { ProjectSearch } from "./project-search";

export const projectFields = ["summary", "description", "updated", "labels", "components"] as const;
const pageSize = 25;
export type Selection = { project: string; from: string; until: string; timeZone: string };

type Index = {
  search(query: string, page: number): Promise<ReturnType<ProjectSearch["search"]>>;
  dispose(): void;
  readonly signal?: AbortSignal;
};
export type BuildIndex = (issues: ProjectIssue[], signal: AbortSignal) => Promise<Index>;

function dateOnly(day: string) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day))
    && new Date(day).toISOString().startsWith(day);
}

// The Jira profile's time zone determines the meaning of JQL date literals.
export class ProjectSession {
  #connection: JiraConnection | undefined;
  #current: undefined | { capturedAt: string; issues: number; criteria: number; index: Index };
  private readonly lifetime = new AbortController();
  private loading = false;
  private stale = false;
  private readonly jql: string;
  private readonly selection: Selection & { site: string };
  private readonly date: Intl.DateTimeFormat;

  constructor(
    connection: JiraConnection, selection: Selection, private readonly build: BuildIndex = buildProjectIndex,
    private readonly onIndexLost?: () => void,
  ) {
    const { project, from, until, timeZone } = selection;
    if (!dateOnly(from) || !dateOnly(until) || from >= until || !timeZone) {throw new Error("Invalid Jira date range.");}
    this.date = new Intl.DateTimeFormat("sv-SE", { timeZone });
    this.selection = { ...projectScope(connection.site, project), from, until, timeZone };
    this.jql = `project = "${project}" AND updated >= "${from}" AND updated < "${until}" ORDER BY key ASC`;
    this.#connection = { ...connection, credentials: { ...connection.credentials } };
    connection.signal?.throwIfAborted();
    connection.signal?.addEventListener("abort", this.dispose, { once: true });
  }

  public get scope() {
    return { ...this.selection, fields: [...projectFields] };
  }

  public readonly dispose = () => {
    this.#connection?.signal?.removeEventListener("abort", this.dispose);
    this.#connection = undefined;
    const current = this.#current;
    this.#current = undefined;
    current?.index.dispose();
    this.lifetime.abort();
  };

  public markStale(): void {this.stale = true;}

  public get closed() {return !this.#connection;}

  public get snapshot() {
    if (!this.#current) {return undefined;}
    const { capturedAt, issues, criteria } = this.#current;
    return { ...this.scope, capturedAt, issues, criteria, source: "jira", complete: true, stale: this.stale, refreshing: this.loading };
  }

  public async search(query: string, page = 1) {
    const current = this.#current;
    if (!current) {throw new Error("No complete Jira snapshot is available.");}
    const result = await current.index.search(query, page);
    const scope = this.snapshot;
    if (!scope || current !== this.#current) {throw new Error("Jira snapshot changed.");}
    return { scope, ...result };
  }

  public async refresh(cancel?: AbortSignal) {
    const connection = this.#connection;
    if (!connection) {throw new Error("Jira session closed.");}
    if (this.loading) {throw new Error("Jira download already in progress.");}
    const signal = cancel ? AbortSignal.any([this.lifetime.signal, cancel]) : this.lifetime.signal;
    const { project, from, until } = this.selection;
    this.loading = true;
    try {
      signal.throwIfAborted();
      const batch = new ProjectRecords(project, true);
      const tokens = new Set<string>();
      const secrets = jiraAuthSecrets(connection.credentials).filter(Boolean);
      let nextPageToken: string | undefined;
      let budget = maxGraphBytes;
      do {
        const response = await readJira({ ...connection, signal }, "search/jql", {
          operation: "jira.issues.read", method: "POST", skipAccessDeniedBody: true,
          body: { jql: this.jql, fields: projectFields, maxResults: pageSize, nextPageToken },
        }, result => {
          if (result.status === 401 || result.status === 403) {this.dispose();}
          if (!result.ok || !result.validUtf8) {throw new Error("Jira project download failed.");}
          return result;
        });
        signal.throwIfAborted();
        const { issues, next } = projectPage(response.data, tokens);
        budget -= response.bytes;
        if (issues.length > pageSize || budget < 0 || tokens.size >= 1000) {
          throw new Error("Jira download exceeds the project limit.");
        }
        for (const row of issues) {
          const issue = batch.add(row);
          const day = issue.updated && this.date.format(new Date(issue.updated));
          if (!issue.updated || day < from || day >= until) {
            throw new Error("Issue revision is missing or outside the requested Jira date range.");
          }
          const text = [issue.id, issue.key, issue.updated, issue.description, issue.summary, ...issue.components, ...issue.labels];
          if (secrets.some(secret => text.some(value => value.includes(secret)))) {
            throw new Error("A Jira field contains private connection data.");
          }
        }
        nextPageToken = next;
      } while (nextPageToken);
      const index = await this.build(batch.issues, signal);
      if (signal.aborted || index.signal?.aborted) {
        index.dispose();
        throw new Error("Jira indexing was interrupted.");
      }
      const previous = this.#current;
      this.#current = { capturedAt: new Date().toISOString(), issues: batch.issues.length, criteria: batch.criteria, index };
      this.stale = false;
      index.signal?.addEventListener("abort", () => {
        if (this.#current?.index !== index) {return;}
        this.#current = undefined;
        this.onIndexLost?.();
      }, { once: true });
      previous?.index.dispose();
    } catch (error) {
      this.markStale();
      throw error;
    } finally {this.loading = false;}
  }
}
