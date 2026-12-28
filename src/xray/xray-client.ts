import { Logger } from "../utils/logger";
import { isTrustRevocation, RemoteOutcomeUnknownError, RemoteRefusalError } from "../core/workspace-trust";
import { errMsg, maskValues, scrubJwtLike, serverMessageOf, serverText } from "../utils/text";
import { AddTestsToContainerResult, NormalizedStatus, TestContainerKind, TestContainerTarget } from "../traceability/contracts";
import { JIRA_KEY_SHAPE, projectFromKey } from "./xray-adapter";
import { XrayCredentials } from "./xray-credential-store";
import { XrayRegion, xrayBaseUrl } from "./xray-region";
import { describeJwt, graphqlErrorSummaries, NO_CREDENTIALS_MESSAGE, NO_TOKEN_MESSAGE, readAuthToken, stringifyShape } from "./xray-diagnostics";
import { ambiguousReceipt, issueLabel, parseCreated, receiptLabel, responseRecord, type XrayCreatedTest } from "./xray-receipt";
import { buildKeysJql, jqlString } from "./xray-search";
import {
  abortableRemoteSleep,
  describeRefusal,
  operationIdentity,
  REMOTE_OPERATION_POLICY,
  retryAfterMilliseconds,
  RetryableRemoteError,
  runRemoteOperation,
  uploadTimeoutMs,
  type OperationIdentity,
  type RemoteOperationName,
} from "./remote-operation";
import {
  addTestsToContainerMutation,
  parseAddTestsToContainer,
  parseTestContainerTarget,
  readString,
  resolveTestContainerQuery,
  xrayContainerShape,
} from "./xray-test-containers";

const REQUEST_TIMEOUT_MS = 30_000;
// Proactively reuse the JWT well inside its ~24h life so an in-flight batch never trips the true
// expiry mid-pagination; a 401 still forces a refresh regardless.
const JWT_REUSE_MS = 23 * 60 * 60 * 1000;
// getTests page size (schema max 100). coverableIssues stays FLAT and small so the multiplicative
// item budget holds: 100 tests × 20 coverable = 2100 items, well under the 10 000 cap; resolver
// count is getTests + testType + status + coverableIssues = 4, well under 25 (§5).
const PAGE_LIMIT = 100;
const COVERABLE_LIMIT = 20;
// Keep the original request budget even when the provider returns fewer rows than requested.
const MAX_SCOPE_ITEMS = 10_000;
const MAX_SCOPE_PAGES = 100;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

// The two JSON file parts of the Cucumber multipart import (`results` = Cucumber report, `info` = issue
// fields + xrayFields), each already serialized. postMultipart wraps them as `application/json` Blobs.
export interface MultipartParts {
  readonly results: string;
  readonly info: string;
}

// A page the cache records so it can reason about pagination completion and staleness per §7.
export interface XrayCachePage {
  readonly fetchedAt: number;
  readonly query: string;
  readonly start: number;
  readonly total?: number | undefined;
}

export interface XrayTestRecord {
  readonly key: string;
  // The remote issue id: Xray addresses mutations by `issueId`, not the Jira key. Already requested
  // in the getTests selection; retained for the authoring/push paths.
  readonly issueId?: string | undefined;
  readonly summary?: string | undefined;
  readonly status?: NormalizedStatus | undefined;
  readonly gherkin?: string | undefined;
  readonly coverageKeys?: readonly string[] | undefined;
  // Xray's `testType { name kind }` (kind ∈ Gherkin/Steps/Unstructured). The automation-binding
  // hook reads `kind` to classify preflight compatibility (Gherkin-only).
  readonly testType?: { readonly name: string; readonly kind: string } | undefined;
  readonly repositoryFolder?: { readonly name: string; readonly path: string } | undefined;
}

// The result of fetching one or more scopes. `complete` is false when any page failed or pagination
// was cut short; the capability then leaves that project out of `completeProjects`, so orphans are
// never derived from it. `truncated` narrows that to the one incompleteness a surface can word as
// "there is more": a scope that hit the item cap.
export interface XrayFetchOutcome {
  readonly tests: XrayTestRecord[];
  readonly pages: XrayCachePage[];
  complete: boolean;
  truncated: boolean;
  readonly errors: string[];
}

// Called once per fetched page with the records collected for that scope so far and the total the
// remote reported (undefined when it reported none), so a caller can show a live count while paging.
export type XrayPageProgress = (fetched: number, total: number | undefined) => void;

export interface XrayClientDeps {
  region: XrayRegion;
  logger: Logger;
  credentials: () => Promise<XrayCredentials | undefined>;
  requireCurrent?: (() => void) | undefined;
  fetchImpl?: FetchLike | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

// Cancellation propagated from the caller's AbortSignal. Distinct from a timeout (which is a
// retryable transport fault) so backoff never keeps retrying a user-cancelled sync.
export class XrayAbortError extends Error {
  constructor() {
    super("Aborted");
    this.name = "XrayAbortError";
  }
}

// Bad credentials / non-retryable auth failures. Carries a value-free, user-facing message.
export class XrayAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XrayAuthError";
  }
}

// A definite GraphQL write refusal, such as an invalid project or a permission denial.
export class XrayMutationError extends RemoteRefusalError {
  constructor(message: string, rateLimit?: string) {
    super(message, rateLimit);
    this.name = "XrayMutationError";
  }
}

class XrayQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XrayQueryError";
  }
}

// A transient transport fault (429, 5xx, timeout, network) that backoff should retry. Exported
// because the Jira attachment upload raises it too.
export class RetryableError extends RetryableRemoteError {
  constructor(message: string, retryAfterMs?: number, status?: number) {
    super(message, retryAfterMs, status);
    this.name = "RetryableError";
  }
}

// One /authenticate round-trip and the callers waiting on it. `abort` fires when the last one leaves.
interface SharedAuth {
  readonly token: Promise<string>;
  readonly abort: AbortController;
  callers: number;
}

interface TimedResponse {
  status: number;
  ok: boolean;
  bodyText: string;
  headers: Headers;
  retryAfterMs?: number | undefined;
  // Set on a rate-limited write.
  refusal?: string | undefined;
}

export function parseBody(bodyText: string): unknown {
  try {
    return JSON.parse(bodyText) as unknown;
  } catch {
    return bodyText;
  }
}

function cancellation(signal: AbortSignal | undefined): unknown {
  return isTrustRevocation(signal) ? signal?.reason : new XrayAbortError();
}

function bodyBytes(body: RequestInit["body"]): number {
  if (typeof body === "string") {return Buffer.byteLength(body);}
  if (!(body instanceof FormData)) {return 0;}
  return [...body.values()].reduce((total, part) => total + (typeof part === "string" ? Buffer.byteLength(part) : part.size), 0);
}

/** A delay that ends on the signal instead of running to term, rejecting with {@link XrayAbortError}. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableRemoteSleep(ms, signal, () => new XrayAbortError());
}

function graphqlInit(query: string, jwt: string): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ query }),
  };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function normalizeXrayStatus(name: string, color: string | undefined): NormalizedStatus {
  const upper = name.toUpperCase();
  let category: NormalizedStatus["category"];
  if (upper.includes("PASS")) {
    category = "passed";
  } else if (upper.includes("FAIL") || upper.includes("ABORT") || upper.includes("ERROR")) {
    category = "failed";
  } else if (upper.includes("TODO") || upper.includes("TO DO") || upper.includes("EXEC")) {
    category = "pending";
  } else {
    category = "unknown";
  }
  return color !== undefined
    ? { category, providerValue: name, color }
    : { category, providerValue: name };
}

interface RawTest {
  issueId?: unknown;
  gherkin?: unknown;
  status?: { name?: unknown; color?: unknown } | null;
  testType?: { name?: unknown; kind?: unknown } | null;
  folder?: { name?: unknown; path?: unknown } | null;
  jira?: { key?: unknown; summary?: unknown } | null;
  coverableIssues?: { results?: Array<{ jira?: { key?: unknown } | null } | null> | null } | null;
}

function toTestRecord(raw: RawTest | null): XrayTestRecord | undefined {
  const key = readString(raw?.jira?.key)?.toUpperCase();
  if (!key || !JIRA_KEY_SHAPE.test(key)) {
    return undefined;
  }
  const record: {
    key: string;
    issueId?: string;
    summary?: string;
    status?: NormalizedStatus;
    gherkin?: string;
    coverageKeys?: string[];
    testType?: { name: string; kind: string };
    repositoryFolder?: { name: string; path: string };
  } = { key };
  const issueId = readString(raw?.issueId);
  if (issueId !== undefined) {
    record.issueId = issueId;
  }
  const summary = readString(raw?.jira?.summary);
  if (summary !== undefined) {
    record.summary = summary;
  }
  const statusName = readString(raw?.status?.name);
  if (statusName !== undefined) {
    record.status = normalizeXrayStatus(statusName, readString(raw?.status?.color));
  }
  const testTypeKind = readString(raw?.testType?.kind);
  if (testTypeKind !== undefined) {
    record.testType = { name: readString(raw?.testType?.name) ?? testTypeKind, kind: testTypeKind };
  }
  const folderPath = readString(raw?.folder?.path);
  if (folderPath !== undefined) {
    record.repositoryFolder = { name: readString(raw?.folder?.name) ?? folderPath, path: folderPath };
  }
  const gherkin = readString(raw?.gherkin);
  if (gherkin !== undefined) {
    record.gherkin = gherkin;
  }
  const coverageKeys = new Set<string>();
  for (const entry of raw?.coverableIssues?.results ?? []) {
    const coverageKey = readString(entry?.jira?.key)?.toUpperCase();
    if (coverageKey) {
      coverageKeys.add(coverageKey);
    }
  }
  if (coverageKeys.size > 0) {
    record.coverageKeys = [...coverageKeys];
  }
  return record;
}

interface TestPage {
  total: number | undefined;
  results: (RawTest | null)[];
}

function parseTestPage(body: unknown): TestPage | { errors: string[] } {
  const getTests =
    body !== null && typeof body === "object"
      ? (body as { data?: { getTests?: { total?: unknown; results?: unknown } } }).data?.getTests
      : undefined;
  const total = typeof getTests?.total === "number" ? getTests.total : undefined;
  if (!Array.isArray(getTests?.results)) {
    return { errors: ["Xray returned a malformed test lookup response."] };
  }
  return { total, results: getTests.results as (RawTest | null)[] };
}

type PageTermination =
  | { done: true; truncated: boolean; error?: string }
  | { done: false; nextStart: number };

// Decides whether pagination continues after a page. `start + count` is the index past this page's
// last item; reaching `total` means every item was seen. An empty page before `total`, or crossing
// the item cap, terminates the scope as incomplete (value-free diagnostic).
function pageTermination(jql: string, start: number, page: TestPage, pageCount: number): PageTermination {
  const seen = start + page.results.length;
  if (page.total === undefined || !Number.isSafeInteger(page.total) || seen > page.total) {
    return { done: true, truncated: false, error: "Xray returned no reliable total; pagination incomplete." };
  }
  if (seen === page.total && seen <= MAX_SCOPE_ITEMS) {
    return { done: true, truncated: false };
  }
  if (page.results.length === 0) {
    return {
      done: true,
      truncated: false,
      error: `${jql}: empty page at start ${start} with total ${page.total}; pagination incomplete`,
    };
  }
  if (seen >= MAX_SCOPE_ITEMS || pageCount >= MAX_SCOPE_PAGES) {
    const limit = seen >= MAX_SCOPE_ITEMS ? `${MAX_SCOPE_ITEMS}-item` : `${MAX_SCOPE_PAGES}-page`;
    return {
      done: true,
      truncated: true,
      error: `${jql}: reached the ${limit} pagination cap; scope truncated, marked incomplete`,
    };
  }
  return { done: false, nextStart: seen };
}

function testsQuery(jql: string, start: number): string {
  return `{ getTests(jql: ${JSON.stringify(jql)}, limit: ${PAGE_LIMIT}, start: ${start}) { total results { issueId gherkin folder { name path } testType { name kind } status { name color final } jira(fields: ["key", "summary"]) coverableIssues(limit: ${COVERABLE_LIMIT}) { results { jira(fields: ["key"]) } } } } }`;
}

export interface XrayCreateTestSpec {
  readonly project: string;
  readonly summary: string;
  readonly gherkin: string;
}

// Cucumber test = `testType { name: "Cucumber" }` (UpdateTestTypeInput has no `kind`); only `jira` is
// required, project + summary ride its `fields` object (Xray sets the Test issuetype). `jira` is a
// JSON! scalar, passed as an inline object literal; every string is JSON-escaped.
function createTestMutation(spec: XrayCreateTestSpec): string {
  const gherkin = JSON.stringify(spec.gherkin);
  const project = JSON.stringify(spec.project);
  const summary = JSON.stringify(spec.summary);
  return `mutation { createTest(testType: { name: "Cucumber" }, gherkin: ${gherkin}, jira: { fields: { project: { key: ${project} }, summary: ${summary} } }) { test { issueId jira(fields: ["key"]) } warnings } }`;
}

// `createTestSet(testIssueIds: [String], jira: JSON!)`, `createTestPlan(savedFilter, testIssueIds,
// jira: JSON!)` and `createTestExecution(testIssueIds, tests, testEnvironments, jira: JSON!)` take the
// same `jira` literal `createTestMutation` builds. `savedFilter` is never passed: it is mutually
// exclusive with `testIssueIds`. Absent `testIssueIds` omits the argument entirely, which is how the
// empty execution is created; `testEnvironments` is likewise never passed, since the publish dialog owns
// environments. The selection stops at the created issue: `tests(...)` is a connection needing its own
// limit, so reading the members back would burn item budget for nothing.
function createContainerMutation(
  mutation: string,
  field: string,
  project: string,
  summary: string,
  testIssueIds: readonly string[] | undefined
): string {
  const members =
    testIssueIds === undefined ? "" : `testIssueIds: [${testIssueIds.map((id) => JSON.stringify(id)).join(", ")}], `;
  return `mutation { ${mutation}(${members}jira: { fields: { project: { key: ${JSON.stringify(project)} }, summary: ${JSON.stringify(summary)} } }) { ${field} { issueId jira(fields: ["key"]) } warnings } }`;
}

// `updateGherkinTestDefinition(issueId: String!, versionId: Int, gherkin: String!): Test`: addressed
// by issue id, never a key, and returning the Test directly (no result wrapper, no warnings). The
// `versionId` argument is omitted so the write lands on the default version.
function updateGherkinMutation(issueId: string, gherkin: string): string {
  return `mutation { updateGherkinTestDefinition(issueId: ${JSON.stringify(issueId)}, gherkin: ${JSON.stringify(gherkin)}) { issueId gherkin } }`;
}

/**
 * Region-aware Xray Cloud transport. Owns the in-memory JWT (never persisted, never logged; only
 * `describeJwt` facts), batched/paginated `getTests`, flat `coverableIssues`, classified retry policy,
 * a per-request timeout (30s plus an allowance for large uploads), and abort propagation on every call. All
 * diagnostics go through the allowlist helpers: server error text is logged only scrubbed of tokens and
 * clipped, and the test data in a successful response is never logged.
 */
export class XrayClient {
  private readonly base: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  private jwt: string | undefined;
  private jwtObtainedAt = 0;
  private authInFlight: SharedAuth | undefined;

  constructor(private readonly deps: XrayClientDeps) {
    this.base = xrayBaseUrl(deps.region);
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = deps.now ?? ((): number => Date.now());
    this.sleep = deps.sleep ?? abortableSleep;
    this.random = deps.random ?? Math.random;
  }

  // Drop the cached JWT so the next request re-authenticates. Called on any credential change,
  // cheap, and it covers both an account switch and a same-account secret rotation. Dropping the
  // in-flight authenticate too closes the cross-account window: a probe already fetching the prior
  // account's token is disowned (identity-guarded below) so it can neither install nor clear state.
  public invalidateAuth(): void {
    this.jwt = undefined;
    this.jwtObtainedAt = 0;
    this.authInFlight = undefined;
  }

  public async fetchTestsByKeys(keys: readonly string[], signal?: AbortSignal): Promise<XrayFetchOutcome> {
    const outcome: XrayFetchOutcome = { tests: [], pages: [], complete: true, truncated: false, errors: [] };
    for (const batch of chunk([...new Set(keys)], PAGE_LIMIT)) {
      const page = await this.fetchScope(buildKeysJql(batch), signal);
      outcome.tests.push(...page.tests);
      outcome.pages.push(...page.pages);
      outcome.errors.push(...page.errors);
      if (!page.complete) {
        outcome.complete = false;
      }
      if (page.truncated) {
        outcome.truncated = true;
      }
    }
    return outcome;
  }

  // Focused provider extensions can share the authenticated, retried, timeout-bounded read path
  // without growing this transport with their query and parser details.
  public readGraphql(query: string, signal?: AbortSignal): Promise<unknown> {
    return this.graphql(query, operationIdentity("xray.graphql.read"), signal, (body) => body);
  }

  /** Resolves once the client holds a token, signing in when it has none. */
  public async login(signal?: AbortSignal): Promise<void> {
    await this.getJwt(signal);
  }

  // One read answered as the server answered it. The connection test reports a 401 itself, so this
  // neither signs in again nor drops the token.
  public async rawGraphql(query: string, signal?: AbortSignal): Promise<TimedResponse> {
    const jwt = await this.getJwt(signal);
    return this.sendWithRetry(
      `${this.base}/graphql`, graphqlInit(query, jwt), signal, operationIdentity("xray.graphql.read"), (received) => received
    );
  }

  public fetchProjectCatalogue(
    projectKey: string,
    signal?: AbortSignal,
    onPage?: XrayPageProgress
  ): Promise<XrayFetchOutcome> {
    return this.fetchScope(`project = ${jqlString(projectKey)}`, signal, onPage);
  }

  // Forward a caller-built JQL through the shared scope engine (pagination/auth/backoff/normalization
  // for free). The neutral search/plan layer owns the JQL; the client only transports it. §5: a bad
  // clause still returns 200 with 0 rows, never an error, so an empty `tests` means "no matches",
  // which the caller must word honestly, never as an invalid query.
  public searchTests(jql: string, signal?: AbortSignal): Promise<XrayFetchOutcome> {
    return this.fetchScope(jql, signal);
  }

  private async fetchScope(
    jql: string,
    signal?: AbortSignal,
    onPage?: XrayPageProgress
  ): Promise<XrayFetchOutcome> {
    const outcome: XrayFetchOutcome = { tests: [], pages: [], complete: true, truncated: false, errors: [] };
    let start = 0;
    const seenKeys = new Set<string>();
    for (;;) {
      if (signal?.aborted) {
        throw new XrayAbortError();
      }
      const page = await this.requestPage(jql, start, signal);
      if ("errors" in page) {
        outcome.errors.push(...page.errors);
        outcome.complete = false;
        return outcome;
      }
      if (outcome.pages.length > 0 && outcome.pages[0]?.total !== page.total) {
        outcome.complete = false;
        outcome.errors.push("Xray changed the test count during pagination.");
        return outcome;
      }
      const rows = page.results.slice(0, MAX_SCOPE_ITEMS - start);
      const records = rows.map(toTestRecord).filter((record) => record !== undefined);
      for (const record of records) {
        if (seenKeys.has(record.key)) {
          outcome.complete = false;
          outcome.errors.push("Xray repeated a test key; pagination incomplete.");
          return outcome;
        }
        seenKeys.add(record.key);
        outcome.tests.push(record);
      }
      outcome.pages.push({ fetchedAt: this.now(), query: jql, start, total: page.total });
      // Progress is best effort, so a sink that throws costs its own report, never the fetch.
      try {
        onPage?.(outcome.tests.length, page.total);
      } catch (error) {
        this.deps.logger.warn(`${jql}: progress report failed: ${scrubJwtLike(errMsg(error))}`);
      }
      if (records.length !== rows.length) {
        outcome.complete = false;
        outcome.errors.push("Xray returned unreadable test records.");
        return outcome;
      }
      const next = pageTermination(jql, start, page, outcome.pages.length);
      if (next.done) {
        outcome.truncated ||= next.truncated;
        if (next.error !== undefined) {
          this.deps.logger.warn(next.error);
          outcome.errors.push(next.error);
          outcome.complete = false;
        }
        return outcome;
      }
      start = next.nextStart;
    }
  }

  private async requestPage(
    jql: string,
    start: number,
    signal: AbortSignal | undefined
  ): Promise<TestPage | { errors: string[] }> {
    let body: unknown;
    try {
      body = await this.readGraphql(testsQuery(jql, start), signal);
    } catch (error) {
      if (isTrustRevocation(signal)) {
        throw signal?.reason ?? error;
      }
      if (error instanceof XrayAbortError) {
        throw error;
      }
      return { errors: [`${jql}: ${scrubJwtLike(errMsg(error))}`] };
    }
    const errorSummaries = graphqlErrorSummaries(body);
    if (errorSummaries.length > 0) {
      for (const summary of errorSummaries) {
        this.deps.logger.error(`GraphQL (getTests) ${summary}`);
      }
      return { errors: errorSummaries };
    }
    return parseTestPage(body);
  }

  // Shared Bearer authorization for reads and mutations. Reads refresh once after a 401; mutations do
  // not replay because the response alone cannot prove the first request had no remote effect.
  private async sendAuthorized<T>(
    url: string,
    buildInit: (jwt: string) => RequestInit,
    signal: AbortSignal | undefined,
    identity: OperationIdentity,
    receive: (response: TimedResponse) => T,
    inspectRejection?: (response: TimedResponse) => void
  ): Promise<T> {
    let refreshed = false;
    for (;;) {
      const jwt = await this.getJwt(signal);
      const received = await this.sendWithRetry(url, buildInit(jwt), signal, identity, (response) => {
        if (response.status !== 401) {return { value: receive(response) };}
        const policy = REMOTE_OPERATION_POLICY[identity.name];
        if (policy.class === "read" && !refreshed) {return undefined;}
        this.deps.logger.error(`${url} → 401; response body:\n${serverText(response.bodyText)}`);
        throw new XrayAuthError("Authentication failed: check your client ID and secret.");
      }, (response) => {
        // Every 401 passes here first. Another caller may already hold a newer token, so drop only this one.
        if (response.status === 401 && this.jwt === jwt) {this.jwt = undefined;}
        inspectRejection?.(response);
      });
      if (received !== undefined) {return received.value;}
      refreshed = true;
    }
  }

  // Read the Cucumber Test receipt inline. A returned issue can still be missing its Jira key.
  public createTest(spec: XrayCreateTestSpec, signal?: AbortSignal): Promise<XrayCreatedTest> {
    return this.mutate("createTest", "xray.test.create", createTestMutation(spec), signal, {field: "test", project: spec.project});
  }

  // Author a Test Set / Test Plan holding tests addressed by their remote issue ids.
  public createTestSet(
    project: string,
    summary: string,
    testIssueIds: readonly string[],
    signal?: AbortSignal
  ): Promise<XrayCreatedTest> {
    return this.createContainer("createTestSet", "testSet", "xray.test-set.create", project, summary, testIssueIds, signal);
  }

  public createTestPlan(
    project: string,
    summary: string,
    testIssueIds: readonly string[],
    signal?: AbortSignal
  ): Promise<XrayCreatedTest> {
    return this.createContainer("createTestPlan", "testPlan", "xray.test-plan.create", project, summary, testIssueIds, signal);
  }

  // Resolve by a type-specific exact-key read before any membership mutation. The JQL key clause and
  // `limit: 1` bound the read; the parser still requires the echoed key and issue id.
  public async resolveTestContainer(
    kind: TestContainerKind,
    key: string,
    signal?: AbortSignal
  ): Promise<TestContainerTarget | undefined> {
    const canonicalKey = key.toUpperCase();
    const body = await this.readGraphql(resolveTestContainerQuery(kind, canonicalKey), signal);
    const summaries = graphqlErrorSummaries(body);
    if (summaries.length > 0) {
      for (const summary of summaries) {
        this.deps.logger.error(`GraphQL (${xrayContainerShape(kind).query}) ${summary}`);
      }
      throw new XrayQueryError(summaries.join("; "));
    }
    const parsed = parseTestContainerTarget(body, kind, canonicalKey);
    if (parsed.kind === "malformed") {
      this.deps.logger.error(`GraphQL (${xrayContainerShape(kind).query}) returned a malformed lookup response`);
      const noun = kind === "test-set" ? "Test Set" : "Test Plan";
      throw new XrayQueryError(`Xray returned a malformed ${noun} lookup response.`);
    }
    return parsed.kind === "found" ? parsed.target : undefined;
  }

  // One non-idempotent membership mutation. Its operation policy allows one attempt and converts
  // transport ambiguity after dispatch into RemoteOutcomeUnknownError for the command to surface.
  public async addTestsToContainer(
    kind: TestContainerKind,
    issueId: string,
    testIssueIds: readonly string[],
    signal?: AbortSignal
  ): Promise<AddTestsToContainerResult> {
    const { mutation, operation } = xrayContainerShape(kind);
    return parseAddTestsToContainer(
      await this.mutate(mutation, operation, addTestsToContainerMutation(kind, issueId, testIssueIds), signal)
    );
  }

  // An EMPTY Test Execution: no members and no environments, so a later publish is what fills it. Passing
  // no `testIssueIds` at all is deliberate, since it is mutually exclusive with the `tests` argument.
  public createTestExecution(project: string, summary: string, signal?: AbortSignal): Promise<XrayCreatedTest> {
    return this.createContainer("createTestExecution", "testExecution", "xray.execution.create", project, summary, undefined, signal);
  }

  private createContainer(
    mutation: string,
    field: string,
    operation: RemoteOperationName,
    project: string,
    summary: string,
    testIssueIds: readonly string[] | undefined,
    signal: AbortSignal | undefined
  ): Promise<XrayCreatedTest> {
    const query = createContainerMutation(mutation, field, project, summary, testIssueIds);
    return this.mutate(mutation, operation, query, signal, {field, project});
  }

  // Replace an existing test's Gherkin body and read the stored text back from the SAME response. An
  // `undefined` return means the 200 carried no readable text, so the caller can report the write as
  // unverified rather than claim a match it never saw.
  public async updateGherkinTestDefinition(
    issueId: string,
    gherkin: string,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const query = updateGherkinMutation(issueId, gherkin);
    const result = await this.mutate("updateGherkinTestDefinition", "xray.gherkin.update", query, signal);
    return readString(result?.["gherkin"]);
  }

  private mutate(name: string, operation: RemoteOperationName, query: string, signal: AbortSignal | undefined): Promise<Record<string, unknown> | undefined>;
  private mutate(name: string, operation: RemoteOperationName, query: string, signal: AbortSignal | undefined, creation: {field: string; project: string}): Promise<XrayCreatedTest>;
  private mutate(
    name: string,
    operation: RemoteOperationName,
    query: string,
    signal: AbortSignal | undefined,
    creation?: {field: string; project: string}
  ): Promise<XrayCreatedTest | Record<string, unknown> | undefined> {
    const identity = operationIdentity(operation);
    const requireSettled = (body: unknown, rejectedStatus?: number): void => {
      const reason = ambiguousReceipt(body, name, rejectedStatus);
      if (reason !== undefined) {throw new RemoteOutcomeUnknownError("The Xray write", identity.id, reason);}
    };
    return this.graphql(query, identity, signal, (body) => {
      requireSettled(body);
      const result = responseRecord(responseRecord(responseRecord(body)?.["data"])?.[name]);
      const summaries = graphqlErrorSummaries(body);
      if (summaries.length > 0) {
        for (const summary of summaries) {
          this.deps.logger.error(`GraphQL (${name}) ${summary}`);
        }
        throw new XrayMutationError(summaries.join("; "));
      }
      if (creation === undefined) {return result;}
      const created = parseCreated(result, creation.field);
      if (created === undefined) {
        throw new RemoteOutcomeUnknownError("The Xray write", identity.id, "Xray returned no usable create receipt.");
      }
      if (created.key !== undefined && projectFromKey(created.key) !== creation.project.trim().toUpperCase()) {
        throw new RemoteOutcomeUnknownError(
          "The Xray write", identity.id, `Xray returned ${issueLabel(created)} for a create in ${creation.project}.`
        );
      }
      return created;
    }, requireSettled);
  }

  private graphql<T>(
    query: string,
    identity: OperationIdentity,
    signal: AbortSignal | undefined,
    decode: (body: unknown) => T,
    inspectRejection?: (body: unknown, status: number) => void
  ): Promise<T> {
    const read = REMOTE_OPERATION_POLICY[identity.name].class === "read";
    return this.sendAuthorized(
      `${this.base}/graphql`,
      (jwt) => graphqlInit(query, jwt),
      signal,
      identity,
      (response) => {
        if (!response.ok) {
          const body = parseBody(response.bodyText);
          const reason = response.refusal ?? (graphqlErrorSummaries(body).join("; ") || serverMessageOf(body));
          const message = `${read ? "Query" : "Mutation"} failed (HTTP ${response.status})${reason ? `: ${reason}` : "."}`;
          this.deps.logger.error(`GraphQL: ${message}`);
          throw read ? new XrayQueryError(message) : new XrayMutationError(message, response.refusal);
        }
        return decode(parseBody(response.bodyText));
      },
      (response) => inspectRejection?.(parseBody(response.bodyText), response.status)
    );
  }

  // Import execution results as Xray JSON (append via top-level `testExecutionKey`, or create via `info`).
  // A thin sibling of graphql: same bearer, riding the shared policy/timeout/abort
  // layers. Returns `{status, ok, body}` so a non-2xx (e.g. 400 "No execution results…") reaches the
  // importer intact; the server message is never stripped here. `refusal` words a rate-limited write.
  public async postJson(
    path: string,
    body: unknown,
    signal?: AbortSignal,
    operationId?: string
  ): Promise<{ status: number; ok: boolean; body: unknown; refusal?: string | undefined }> {
    const response = await this.sendAuthorized(
      `${this.base}${path}`,
      (jwt) => ({
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
        body: JSON.stringify(body),
      }),
      signal,
      operationIdentity("xray.execution.import-json", operationId),
      (received) => received
    );
    this.logImport(path, response);
    return { status: response.status, ok: response.ok, body: parseBody(response.bodyText), refusal: response.refusal };
  }

  // Import Cucumber results as multipart/form-data. `results` and `info` ride as `application/json` file
  // parts (part names verbatim per the swagger extract); fetch sets the boundary/Content-Type, never us.
  public async postMultipart(
    path: string,
    parts: MultipartParts,
    signal?: AbortSignal,
    operationId?: string
  ): Promise<{ status: number; ok: boolean; body: unknown; refusal?: string | undefined }> {
    const response = await this.sendAuthorized(
      `${this.base}${path}`,
      (jwt) => {
        const form = new FormData();
        form.append("results", new Blob([parts.results], { type: "application/json" }), "results.json");
        form.append("info", new Blob([parts.info], { type: "application/json" }), "info.json");
        return { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: form };
      },
      signal,
      operationIdentity("xray.execution.import-cucumber", operationId),
      (received) => received
    );
    this.logImport(path, response);
    return { status: response.status, ok: response.ok, body: parseBody(response.bodyText), refusal: response.refusal };
  }

  // A rejected import is the one place the server explains itself, so its body goes to the output
  // channel verbatim (scrubbed and clipped) instead of only the status the toast already carries.
  private logImport(path: string, response: TimedResponse): void {
    if (response.ok) {
      this.deps.logger.info(`POST ${path} → ${response.status}`);
      return;
    }
    this.deps.logger.error(`POST ${path} → ${response.status}; response body:\n${serverText(response.bodyText)}`);
  }

  // Concurrent callers that all miss the cached JWT ride one /authenticate round-trip instead of each
  // firing their own. Each caller can leave on its own signal; the round-trip is aborted only when the
  // last one has left, and is given up there and then so a later caller starts a fresh one.
  private async getJwt(signal: AbortSignal | undefined): Promise<string> {
    if (this.jwt !== undefined && this.now() - this.jwtObtainedAt < JWT_REUSE_MS) {
      return this.jwt;
    }
    if (signal?.aborted) {throw cancellation(signal);}
    const shared = this.authInFlight ??= this.startAuthenticate();
    shared.callers += 1;
    let leave: (() => void) | undefined;
    try {
      return await Promise.race([shared.token, new Promise<never>((_resolve, reject) => {
        leave = (): void => reject(cancellation(signal));
        signal?.addEventListener("abort", leave, { once: true });
      })]);
    } finally {
      if (leave) {signal?.removeEventListener("abort", leave);}
      shared.callers -= 1;
      if (shared.callers === 0) {
        if (this.authInFlight === shared) {this.authInFlight = undefined;}
        shared.abort.abort();
      }
    }
  }

  // The identity guards make a probe that invalidateAuth disowned mid-flight inert; it neither installs
  // its (now stale) JWT nor clobbers a newer in-flight entry.
  private startAuthenticate(): SharedAuth {
    const abort = new AbortController();
    const token = this.authenticate(abort.signal).then((jwt) => {
      if (this.authInFlight === shared) {
        this.jwt = jwt;
        this.jwtObtainedAt = this.now();
      }
      return jwt;
    });
    const shared: SharedAuth = { token, abort, callers: 0 };
    return shared;
  }

  private async authenticate(signal?: AbortSignal): Promise<string> {
    const credentials = await this.deps.credentials();
    if (!credentials) {
      throw new XrayAuthError(NO_CREDENTIALS_MESSAGE);
    }
    const response = await this.sendWithRetry(
      `${this.base}/authenticate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: credentials.clientId, client_secret: credentials.clientSecret }),
      },
      signal,
      operationIdentity("xray.authenticate"),
      (received) => received
    );
    this.deps.logger.info(`POST /authenticate → ${response.status}`);
    if (!response.ok) {
      // The bad-credential body may echo the request, so the credentials just sent are masked out of
      // it; what is left is the server's own wording, which is the only account of why it refused.
      this.deps.logger.error(
        `Authentication failed (HTTP ${response.status}); response body:\n${serverText(maskValues(response.bodyText, [credentials.clientSecret, credentials.clientId]))}`
      );
      throw new XrayAuthError(
        response.status === 401
          ? "Authentication failed: check your client ID and secret."
          : `Authentication failed (HTTP ${response.status}).`
      );
    }
    const jwt = readAuthToken(response.bodyText);
    if (jwt === undefined) {
      this.deps.logger.error(
        `${NO_TOKEN_MESSAGE} Response shape:\n${stringifyShape(parseBody(response.bodyText))}`
      );
      throw new XrayAuthError(NO_TOKEN_MESSAGE);
    }
    this.deps.logger.info(describeJwt(jwt));
    this.deps.logger.info(
      `/authenticate body arrived ${response.bodyText.trim().startsWith('"') ? "quote-wrapped (JSON string)" : "NOT quote-wrapped"}`
    );
    return jwt;
  }

  private async sendWithRetry<T>(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    identity: OperationIdentity,
    receive: (response: TimedResponse) => T,
    inspectRejection?: (response: TimedResponse) => void
  ): Promise<T> {
    const write = REMOTE_OPERATION_POLICY[identity.name].class !== "read";
    const { value } = await runRemoteOperation(
      async () => {
        const response = await this.timedFetch(url, init, signal, identity);
        let received: T;
        try {
          if (!response.ok) {inspectRejection?.(response);}
          if ((response.status === 429 && !write) || response.status >= 500) {
            throw new RetryableError(`HTTP ${response.status}`, response.retryAfterMs, response.status);
          }
          if (response.status === 429) {response.refusal = describeRefusal(identity.name, 429, response.retryAfterMs);}
          received = receive(response);
        } catch (error) {
          if (write && (error instanceof RemoteOutcomeUnknownError || error instanceof RetryableError)) {
            this.requireCurrentAfterWrite(identity, error);
          }
          throw error;
        }
        // Decode first so an uncertain receipt keeps its issue ID when we add the site warning.
        if (response.ok && write) {
          const issue = receiptLabel(parseBody(response.bodyText));
          this.requireCurrentAfterWrite(identity, undefined, issue && `Xray returned ${issue}.`);
        }
        return { value: received, ok: response.ok };
      },
      {
        identity,
        logger: this.deps.logger,
        sleep: this.sleep,
        random: this.random,
        signal,
        abortError: () => new XrayAbortError(),
        resultCertainty: ({ ok }) => (write && !ok ? "failed" : "confirmed"),
      }
    );
    return value;
  }

  private requireCurrentAfterWrite(identity: OperationIdentity, error?: RemoteOutcomeUnknownError | RetryableError, receipt?: string): void {
    try {
      this.deps.requireCurrent?.();
    } catch {
      const guidance = "The site changed during the request. Check the previous site.";
      if (error instanceof RemoteOutcomeUnknownError) {
        error.message += ` ${guidance}`;
        throw error;
      }
      throw new RemoteOutcomeUnknownError("The Xray write", identity.id, [error && `${error.message}.`, receipt, guidance].filter(Boolean).join(" "));
    }
  }

  // The body read stays inside the timed window: a server that returns headers
  // then stalls the stream trips the timeout instead of hanging. The caller's signal aborting is a
  // hard cancel (XrayAbortError); a timeout or network error is retryable transport noise.
  private async timedFetch(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    operation: OperationIdentity
  ): Promise<TimedResponse> {
    if (signal?.aborted) {
      throw new XrayAbortError();
    }
    // The site can change while authentication is pending. Refuse before a write can reach the server.
    this.deps.requireCurrent?.();
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), uploadTimeoutMs(REQUEST_TIMEOUT_MS, bodyBytes(init.body)));
    const write = REMOTE_OPERATION_POLICY[operation.name].class !== "read";
    try {
      const response = await this.fetchImpl(url, { ...init, signal: controller.signal });
      const headers = response.headers ?? new Headers();
      const bodyText = await response.text().catch((error: unknown) => {
        // A readable body may carry a contradictory receipt. A failed diagnostic read keeps the refusal.
        if (write && response.status === 429) {return "";}
        throw error;
      });
      const retryAfterMs = retryAfterMilliseconds(headers.get("retry-after"), this.now());
      return { status: response.status, ok: response.ok, bodyText, headers, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    } catch (error) {
      if (write) {
        this.requireCurrentAfterWrite(operation);
        if (signal?.aborted) {throw new RetryableError("Request aborted after dispatch");}
      }
      if (signal?.aborted) {throw cancellation(signal);}
      throw new RetryableError(scrubJwtLike(errMsg(error)));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
