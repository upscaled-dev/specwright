import { setImmediate as yieldToHost } from "node:timers/promises";
import { maxGraphBytes } from "../framework-map/storage";
import {
  JIRA_RESPONSE_TOO_LARGE, JIRA_UNREACHABLE, jiraAuthSecrets, JiraAccessError, jiraIssueSearchPages, readJira, type JiraConnection,
} from "../xray/jira-request";
import { record } from "../webview/protocol-validation";
import {
  issueKey, maxJiraPages, ProjectFailure, projectPage, projectScope, ProjectRecords, ProjectTerms, type ProjectFailureKind, type ProjectIssue,
} from "./project-input";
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

// An input field can cut off a pasted token, while a shorter match could be an ordinary project key or word.
const minSecretPiece = 16;

// Jira keys are upper case, so a token pasted as a key or project no longer has its original case.
export function hasJiraSecret({ credentials }: JiraConnection, value: string): boolean {
  const text = value.toLowerCase();
  return jiraAuthSecrets(credentials).map(secret => secret.toLowerCase())
    .some(secret => secret && (text.includes(secret) || (text.length >= minSecretPiece && secret.includes(text))));
}

function projectFailure(error: unknown, stage: ProjectFailureKind, issue: string | undefined): ProjectFailure {
  if (error instanceof ProjectFailure) {return error;}
  const message = error instanceof Error ? error.message : "Jira project download failed.";
  if (error instanceof JiraAccessError) {
    const kind = message === JIRA_UNREACHABLE ? "unreachable" : message === JIRA_RESPONSE_TOO_LARGE ? "download-limit" : "unavailable";
    return new ProjectFailure(kind, message);
  }
  return new ProjectFailure(stage, message, issue);
}

// The Jira profile's time zone determines the meaning of JQL date literals.
export class ProjectSession {
  #connection: JiraConnection | undefined;
  #current: undefined | { capturedAt: string; issues: number; criteria: number; incomplete: number; index: Index };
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
    if (hasJiraSecret(connection, project)) {throw new ProjectFailure("private-project", "The project contains private connection data.");}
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
    const { capturedAt, issues, criteria, incomplete } = this.#current;
    return { ...this.scope, capturedAt, issues, criteria, incomplete, source: "jira", complete: true, stale: this.stale, refreshing: this.loading };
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
    const isPrivate = (value: string) => hasJiraSecret(connection, value);
    this.loading = true;
    let stage: ProjectFailureKind = "response";
    let key: string | undefined;
    try {
      signal.throwIfAborted();
      const capturedAt = new Date().toISOString();
      const batch = new ProjectRecords(project, true);
      const terms = new ProjectTerms();
      const tokens = new Set<string>();
      let budget = maxGraphBytes;
      const search = { jql: this.jql, fields: projectFields, maxResults: pageSize };
      await jiraIssueSearchPages(search, maxJiraPages, async (endpoint, body, lastAllowedPage) => {
        const response = await readJira({ ...connection, signal }, endpoint, {
          operation: "jira.issues.read", method: "POST", skipAccessDeniedBody: true, responseLimit: budget, body,
        }, result => {
          if (result.status === 401 || result.status === 403) {this.dispose();}
          if (!result.ok || !result.validUtf8) {
            throw new ProjectFailure(result.ok ? "response" : "refused", "Jira project download failed.");
          }
          return result;
        });
        signal.throwIfAborted();
        const { issues, next } = projectPage(response.data, tokens);
        budget -= response.bytes;
        if (issues.length > pageSize || (next !== undefined && lastAllowedPage)) {
          throw new ProjectFailure("download-limit", "Jira download exceeds the project limit.");
        }
        stage = "issue";
        for (const row of issues) {
          // Reading every issue of a page near the download limit in one turn can block the host for over half a second.
          await yieldToHost();
          signal.throwIfAborted();
          const named = record(row) ? issueKey(row["key"], project) : undefined;
          key = named && !isPrivate(named) ? named : undefined;
          const issue = batch.add(row);
          const day = issue.updated && this.date.format(new Date(issue.updated));
          if (!issue.updated || day < from || day >= until) {
            throw new ProjectFailure("revision", "Issue revision is missing or outside the requested Jira date range.", key);
          }
          const text = [issue.id, issue.key, issue.updated, issue.description, issue.summary, ...issue.components, ...issue.labels];
          if (text.some(isPrivate)) {
            throw new ProjectFailure("private-data", "A Jira field contains private connection data.", key);
          }
          terms.add(issue);
        }
        stage = "response";
        key = undefined;
        return next;
      });
      signal.throwIfAborted();
      stage = "index";
      const index = await this.build(batch.issues, signal);
      if (signal.aborted || index.signal?.aborted) {
        index.dispose();
        throw new Error("Jira indexing was interrupted.");
      }
      const previous = this.#current;
      this.#current = { capturedAt, issues: batch.issues.length, criteria: batch.criteria, incomplete: batch.incomplete, index };
      this.stale = false;
      index.signal?.addEventListener("abort", () => {
        if (this.#current?.index !== index) {return;}
        this.#current = undefined;
        this.onIndexLost?.();
      }, { once: true });
      previous?.index.dispose();
    } catch (error) {
      this.markStale();
      if (signal.aborted && !(error instanceof ProjectFailure)) {throw error;}
      const failure = projectFailure(error, stage, key);
      connection.logger.warn("Jira project download failed", { failure: failure.kind, project, issue: failure.issue });
      throw failure;
    } finally {this.loading = false;}
  }
}
