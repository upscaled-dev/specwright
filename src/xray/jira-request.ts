import { isUtf8 } from "node:buffer";
import type { Logger } from "../utils/logger";
import { maskValues, scrubJwtLike } from "../utils/text";
import { RemoteRefusalError } from "../core/workspace-trust";
import type { XrayJiraCredentials } from "./xray-credential-store";
import {
  abortableRemoteSleep, describeRefusal, operationIdentity, REMOTE_OPERATION_POLICY, RetryableRemoteError,
  retryAfterMilliseconds, runRemoteOperation, type RemoteOperationName,
} from "./remote-operation";

const RESPONSE_LIMIT = 256 * 1024;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface JiraConnection {
  readonly site: string;
  readonly credentials: XrayJiraCredentials;
  readonly logger: Logger;
  readonly fetchImpl?: FetchLike | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly random?: (() => number) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export class JiraAccessError extends RemoteRefusalError {
  constructor(message: string, rateLimit?: string) {
    super(message, rateLimit);
    this.name = "JiraAccessError";
  }
}

export function jiraRateLimit(operation: RemoteOperationName, response: Response): JiraAccessError {
  const wording = describeRefusal(operation, 429, retryAfterMilliseconds(response.headers.get("retry-after")));
  return new JiraAccessError(wording, wording);
}

export const JIRA_UNREACHABLE = "Could not reach Jira: check your network connection.";
export const JIRA_RESPONSE_TOO_LARGE = "Jira response exceeded the size limit.";

function basicAuthValue(credentials: XrayJiraCredentials): string {
  return Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64");
}

export function jiraBasicAuthHeader(credentials: XrayJiraCredentials): string {
  return `Basic ${basicAuthValue(credentials)}`;
}

export function jiraAuthSecrets(credentials: XrayJiraCredentials): string[] {
  return [basicAuthValue(credentials), credentials.token];
}

export function jiraSecrets(credentials: XrayJiraCredentials): string[] {
  return [...jiraAuthSecrets(credentials), credentials.email];
}

async function readBody(response: Response, signal: AbortSignal, limit = RESPONSE_LIMIT) {
  const reader = response.body?.getReader();
  if (!reader) {return { text: "", bytes: 0, validUtf8: true };}
  const cancel = (): void => {reader.cancel().catch(() => undefined);};
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        const buffer = Buffer.concat(chunks);
        return { text: buffer.toString("utf8"), bytes: total, validUtf8: isUtf8(buffer) };
      }
      total += value.byteLength;
      if (total > limit) {
        cancel();
        throw new JiraAccessError(JIRA_RESPONSE_TOO_LARGE);
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

const NO_CONNECTION: ReadonlySet<unknown> = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);

// Whether the cause of a fetch failure proves that no connection opened, so no byte of the request can have left.
function neverConnected(cause: unknown): boolean {
  // A host with several addresses fails as an aggregate that copies only its first error's code.
  if (cause instanceof AggregateError) {return cause.errors.length > 0 && cause.errors.every(neverConnected);}
  const { code, syscall } = (cause ?? {}) as { code?: unknown; syscall?: unknown };
  // An open socket that loses its route fails with the same system codes, but from a read or a write.
  return code === "UND_ERR_CONNECT_TIMEOUT" || (NO_CONNECTION.has(code) && (syscall === "connect" || syscall === "getaddrinfo"));
}

interface JiraResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly refusal: string;
  readonly bytes: number;
  readonly validUtf8: boolean;
}

type AccessDeniedBodyPolicy = boolean | "includingNotFound";

// Parsing stays inside the operation so a missing write receipt still means an unknown outcome.
export async function requestJira<T>(
  deps: JiraConnection,
  endpoint: string,
  options: {
    operation: RemoteOperationName; method?: "POST" | "PUT" | undefined; body?: object | undefined;
    skipAccessDeniedBody?: AccessDeniedBodyPolicy; responseLimit?: number;
  },
  parse: (response: JiraResponse) => T
): Promise<T> {
  const { site, credentials, fetchImpl = fetch } = deps;
  const { skipAccessDeniedBody } = options;
  let url: URL;
  try {url = new URL(`https://${site}/rest/api/3/${endpoint}`);} catch {throw new JiraAccessError("Enter a bare Jira site host.");}
  if (url.hostname !== site) {throw new JiraAccessError("Enter a bare Jira site host.");}
  const writing = REMOTE_OPERATION_POLICY[options.operation].class !== "read";
  const deadline = new AbortController();
  // What the deadline reports: a refusal while waiting to retry it, otherwise an unanswered request.
  let fault = new RetryableRemoteError(JIRA_UNREACHABLE);
  const timer = setTimeout(() => deadline.abort(fault), writing ? 20_000 : 30_000);
  const signal = deps.signal ? AbortSignal.any([deps.signal, deadline.signal]) : deadline.signal;
  try {
    return await runRemoteOperation(async () => {
      fault = new RetryableRemoteError(JIRA_UNREACHABLE);
      let response: Response | undefined;
      let body: Awaited<ReturnType<typeof readBody>>;
      try {
        response = await fetchImpl(url.href, {
          method: options.method ?? "GET",
          headers: {
            Accept: "application/json",
            Authorization: jiraBasicAuthHeader(credentials),
            ...(options.body ? { "Content-Type": "application/json" } : {}),
          },
          body: options.body ? JSON.stringify(options.body) : null,
          redirect: "error",
          signal,
        });
        // Protected snapshots must be cleared on the status, even if the refusal body never arrives.
        if (skipAccessDeniedBody && (response.status === 401 || response.status === 403 ||
          (response.status === 404 && skipAccessDeniedBody === "includingNotFound"))) {
          response.body?.cancel().catch(() => undefined);
          body = { text: "", bytes: 0, validUtf8: true };
        } else {
          if (signal.aborted || response.status >= 500 || response.status === 408 || (!writing && response.status === 429)) {
            response.body?.cancel().catch(() => undefined);
            signal.throwIfAborted();
            fault = new RetryableRemoteError(`HTTP ${response.status}`, retryAfterMilliseconds(response.headers.get("retry-after")), response.status);
            throw fault;
          }
          // A terminal refusal remains authoritative even when its diagnostic body is unreadable. Masking it runs
          // regular expressions over the whole body, so a caller's larger limit applies only to a successful response.
          body = response.ok ? await readBody(response, signal, options.responseLimit) : await readBody(response, signal).catch(() => ({ text: "", bytes: 0, validUtf8: true }));
        }
      } catch (error) {
        if (!writing) {
          signal.throwIfAborted();
          if (error instanceof JiraAccessError) {throw error;}
        } else if (response === undefined && !signal.aborted && error instanceof Error && neverConnected(error.cause)) {
          const effect = options.operation === "jira.issue.create" ? "nothing was created" : "the change was not sent";
          throw new JiraAccessError(`Could not reach Jira, so ${effect}. Check your network connection and try again.`);
        }
        throw error instanceof RetryableRemoteError ? error : new RetryableRemoteError(JIRA_UNREACHABLE);
      }
      if (writing && response.status === 429) {
        throw jiraRateLimit(options.operation, response);
      }
      const { text, bytes, validUtf8 } = body;
      const refusal = response.ok ? "" : scrubJwtLike(maskValues(text, jiraSecrets(credentials)));
      let data: unknown;
      try {data = JSON.parse(response.ok ? text : refusal) as unknown;} catch {data = undefined;}
      return parse({ ok: response.ok, status: response.status, data, refusal, bytes, validUtf8 });
    }, {
      identity: operationIdentity(options.operation), logger: deps.logger, signal,
      sleep: deps.sleep ?? abortableRemoteSleep, random: deps.random ?? Math.random,
      abortError: () => signal.reason,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Page through Jira issue search. The reader validates each page and supplies a continuation if it needs one. */
export async function jiraIssueSearchPages(
  search: { jql: string; fields: readonly string[]; maxResults: number },
  maxPages: number,
  readPage: (endpoint: string, body: typeof search & { nextPageToken: string | undefined }, lastAllowedPage: boolean)
    => Promise<string | undefined>,
): Promise<"stopped" | "page-limit"> {
  let nextPageToken: string | undefined;
  for (let page = 1; page <= maxPages; page++) {
    nextPageToken = await readPage("search/jql", { ...search, nextPageToken }, page === maxPages);
    if (nextPageToken === undefined) {return "stopped";}
  }
  return "page-limit";
}

// The Xray picker and connection check expose one user-facing error for exhausted transport retries.
// Defects keeps the retryable error to distinguish offline mode from a permission failure.
export async function readJira<T>(
  deps: JiraConnection,
  endpoint: string,
  options: {
    operation: Extract<RemoteOperationName, `jira.${string}.read`>; method?: "POST"; body?: object;
    skipAccessDeniedBody?: AccessDeniedBodyPolicy; responseLimit?: number;
  },
  parse: (response: JiraResponse) => T
): Promise<T> {
  try {
    return await requestJira(deps, endpoint, options, parse);
  } catch (error) {
    if (error instanceof RetryableRemoteError) {throw new JiraAccessError(error.message);}
    throw error;
  }
}
