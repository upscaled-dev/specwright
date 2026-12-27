import { describe, it, expect, vi, afterEach } from "vitest";
import * as vscode from "vscode";
import { Logger, LogLevel } from "../../utils/logger";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import {
  extractTotal,
  graphqlFailureMessage,
  probeXrayConnection,
  rateLimitHeaders,
  runXrayConnectionTest,
} from "../../xray/xray-connection-test";
import { XrayRegion } from "../../xray/xray-region";
import { trustedWorkspace } from "./helpers/test-workspace-trust";

describe("extractTotal", () => {
  it("returns the numeric total when present", () => {
    expect(extractTotal({ data: { getTests: { total: 42 } } })).toBe(42);
    expect(extractTotal({ data: { getTests: { total: 0 } } })).toBe(0);
  });

  it("returns undefined for malformed bodies rather than a false zero", () => {
    expect(extractTotal({ data: { getTests: { total: "42" } } })).toBeUndefined();
    expect(extractTotal({ data: { getTests: {} } })).toBeUndefined();
    expect(extractTotal({ data: {} })).toBeUndefined();
    expect(extractTotal({ errors: [{ message: "boom" }] })).toBeUndefined();
    expect(extractTotal("plain text")).toBeUndefined();
    expect(extractTotal(null)).toBeUndefined();
  });
});

describe("rateLimitHeaders", () => {
  it("keeps only rate/limit/retry headers and drops auth", () => {
    const headers = new Headers({
      "X-RateLimit-Remaining": "42",
      "Retry-After": "30",
      "Content-Type": "application/json",
      Authorization: "Bearer secret",
    });
    const picked = rateLimitHeaders(headers);
    expect(picked["x-ratelimit-remaining"]).toBe("42");
    expect(picked["retry-after"]).toBe("30");
    expect(picked["content-type"]).toBeUndefined();
    expect(picked["authorization"]).toBeUndefined();
  });
});

describe("graphqlFailureMessage", () => {
  it("blames the data host and points at the region setting on a 401", () => {
    const message = graphqlFailureMessage({ status: 401, bodyText: "", errors: [] });
    expect(message).toContain("data host rejected the call");
    expect(message).toContain("xray.apiRegion");
  });

  it("quotes the first GraphQL error of a 200 as a likely permission problem", () => {
    const message = graphqlFailureMessage({
      status: 200,
      bodyText: '{"errors":[{"message":"denied"}]}',
      errors: ["errors[0] [FORBIDDEN]: denied", "errors[1]: also denied"],
    });
    expect(message).toBe(
      "Xray accepted the login but refused the query, usually a permission problem: errors[0] [FORBIDDEN]: denied"
    );
  });

  it("states the status and quotes the body for any other non-OK", () => {
    expect(graphqlFailureMessage({ status: 502, bodyText: "upstream exploded", errors: [] })).toBe(
      "Xray GraphQL probe failed (HTTP 502): upstream exploded"
    );
  });

  it("falls back to the output channel when the body is an HTML page", () => {
    expect(
      graphqlFailureMessage({ status: 502, bodyText: "<html><body>Bad Gateway</body></html>", errors: [] })
    ).toBe("Xray GraphQL probe failed (HTTP 502): see output for details.");
    expect(graphqlFailureMessage({ status: 502, bodyText: "", errors: [] }))
      .toBe("Xray GraphQL probe failed (HTTP 502): see output for details.");
  });
});

function mapCredentialStore(): XrayCredentialStore {
  const map = new Map<string, string>();
  const storage = {
    get: (key: string): Promise<string | undefined> => Promise.resolve(map.get(key)),
    store: (key: string, value: string): Promise<void> => {
      map.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string): Promise<void> => {
      map.delete(key);
      return Promise.resolve();
    },
  } as unknown as vscode.SecretStorage;
  return new XrayCredentialStore(storage, trustedWorkspace());
}

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const channel = {
    name: "test",
    append: () => { /* no-op */ },
    appendLine: (line: string): void => { lines.push(line); },
    replace: () => { /* no-op */ },
    clear: () => { /* no-op */ },
    show: () => { /* no-op */ },
    hide: () => { /* no-op */ },
    dispose: () => { /* no-op */ },
  } as unknown as vscode.OutputChannel;
  return { logger: Logger.create(channel, LogLevel.DEBUG), lines };
}

function makeResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

const FAKE_JWT = `${"a".repeat(40)}.${"b".repeat(40)}.${"c".repeat(40)}`;
const FAKE_SECRET = "client-secret-value-must-never-be-logged";
const JIRA_EMAIL = "me@example.com";
const JIRA_TOKEN = "jira-api-token-must-never-be-logged";
const SITE = "acme.atlassian.net";

async function seededDeps(knownTestKeys: () => string[] = () => []): Promise<{
  site: string;
  region: XrayRegion;
  credentialStore: XrayCredentialStore;
  logger: Logger;
  knownTestKeys: () => string[];
  lines: string[];
}> {
  const { logger, lines } = capturingLogger();
  const credentialStore = mapCredentialStore();
  await credentialStore.setCredentials(SITE, "fake-client-id", FAKE_SECRET);
  return { site: SITE, region: "global", credentialStore, logger, knownTestKeys, lines };
}

// Auth returns the JWT; every /graphql POST is answered by `handler`, which sees the query so a test
// can key project-count probes off the `project = X` jql.
function jwtThenGraphql(
  handler: (query: string) => unknown,
  headers: Record<string, string> = {}
): ReturnType<typeof vi.fn> {
  return vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/authenticate")) {
      return Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT)));
    }
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
    return Promise.resolve(makeResponse(200, JSON.stringify(handler(parsed.query ?? "")), headers));
  });
}

describe("runXrayConnectionTest: secret/JWT redaction invariant", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("never prompts, and never emits the raw JWT, its prefix, or the client secret on the happy path", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const { lines } = deps;

    const fetchMock = jwtThenGraphql(
      () => ({ data: { getTests: { total: 1, results: [{ issueId: "10", jira: { key: "CALC-1" } }] } } }),
      { "X-RateLimit-Remaining": "99" }
    );
    vi.stubGlobal("fetch", fetchMock);
    const inputBox = vi.spyOn(vscode.window, "showInputBox");

    await runXrayConnectionTest(deps);

    const emitted = lines.join("\n");
    expect(inputBox).not.toHaveBeenCalled();
    expect(emitted).not.toContain(FAKE_JWT);
    expect(emitted).not.toContain(FAKE_JWT.slice(0, 20));
    expect(emitted).not.toContain(FAKE_SECRET);
    expect(emitted).not.toContain(FAKE_SECRET.slice(0, 12));
    expect(emitted).toContain("JWT received");
    expect(emitted).toContain("quote-wrapped (JSON string)");
    // authenticate + two shape probes + invalid-field error-shape probe + one project-count probe.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("keeps an echoed client secret out of the logs and reports the handshake status when auth fails", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const { lines } = deps;

    const echoBody = JSON.stringify({
      error: "bad request",
      request: { client_id: "fake-client-id", client_secret: FAKE_SECRET },
    });
    const fetchMock = vi.fn(() => Promise.resolve(makeResponse(400, echoBody)));
    vi.stubGlobal("fetch", fetchMock);
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);

    await runXrayConnectionTest(deps);

    const emitted = lines.join("\n");
    expect(emitted).not.toContain(FAKE_SECRET);
    expect(emitted).not.toContain(FAKE_SECRET.slice(0, 12));
    // The credentials are masked out of the echo, but the server's own wording survives verbatim.
    expect(emitted).toContain("[redacted]");
    expect(emitted).toContain('"error":"bad request"');
    // Nothing runs after a failed handshake: only the /authenticate call was made.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(errorToast).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed (HTTP 400)"),
      "Show Output"
    );
  });

  it("uses a value-free classification when authentication fetch throws opaque credential text", async () => {
    const deps = await seededDeps();
    const path = "/private/customer workspace/secret.txt";
    const fetchMock = vi.fn(() => Promise.reject(new Error(`client fake-client-id secret ${FAKE_SECRET} at ${path}`)));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);

    await runXrayConnectionTest(deps);

    const emitted = deps.lines.join("\n");
    expect(emitted).toContain("Authentication request failed");
    expect(emitted).not.toContain("fake-client-id");
    expect(emitted).not.toContain(FAKE_SECRET);
    expect(emitted).not.toContain(path);
  });

  it("fails the probe and scrubs jwt-like strings when GraphQL returns 200 with errors", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const { lines } = deps;

    const fetchMock = jwtThenGraphql(() => ({
      errors: [{ message: `denied for token ${FAKE_JWT}`, extensions: { code: "FORBIDDEN" } }],
      data: null,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);

    await runXrayConnectionTest(deps);

    const emitted = lines.join("\n");
    expect(emitted).not.toContain(FAKE_JWT);
    expect(emitted).not.toContain(FAKE_JWT.slice(0, 20));
    expect(emitted).toContain("[jwt-like-token]");
    expect(emitted).toContain("FORBIDDEN");
    expect(errorToast).toHaveBeenCalledWith(
      expect.stringContaining("Xray accepted the login but refused the query"),
      "Show Output"
    );
  });

  it("aborts a stalled body read via the 30s timeout instead of hanging", async () => {
    vi.useFakeTimers();
    const deps = await seededDeps(() => ["CALC-1"]);
    const { lines } = deps;

    // 200 headers arrive, then the body stream stalls: text() settles only when the request
    // signal aborts, exactly the case the timer must still cover.
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: new Headers(),
          text: (): Promise<string> =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")));
            }),
        } as unknown as Response);
      })
    );
    const errorToast = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);

    const run = runXrayConnectionTest(deps);
    await vi.advanceTimersByTimeAsync(130_000);
    await run;

    expect(lines.join("\n")).toContain("Authentication request failed");
    expect(errorToast).toHaveBeenCalledWith(
      expect.stringContaining("Could not reach Xray"),
      "Show Output"
    );
  });

  it("warns and never authenticates when no credentials are stored", async () => {
    const { logger } = capturingLogger();
    const credentialStore = mapCredentialStore();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);

    await runXrayConnectionTest({ site: SITE, region: "global", credentialStore, logger, knownTestKeys: () => [] });

    expect(warn).toHaveBeenCalledWith(
      "Connect to Xray before running a connection test.",
      "Connect"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("probeXrayConnection: structured outcome", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("aborts an in-flight authentication fetch through the caller signal", async () => {
    const deps = await seededDeps();
    let fetchSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      fetchSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_resolve, reject) => {
        fetchSignal?.addEventListener("abort", () => reject(fetchSignal?.reason), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const revoked = new Error("trust revoked");
    const pending = probeXrayConnection(deps, {}, controller.signal);
    await vi.waitFor(() => expect(fetchSignal).toBeDefined());

    controller.abort(revoked);

    await expect(pending).rejects.toBe(revoked);
    expect(fetchSignal?.aborted).toBe(true);
  });

  it("skips the GraphQL probes and returns an auth-only outcome when the workspace has no test keys", async () => {
    const deps = await seededDeps(() => []);
    const fetchMock = jwtThenGraphql(() => ({ data: { getTests: { total: 0 } } }));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome).toEqual({
      ok: true,
      stage: "ok",
      site: SITE,
      message: `Connected to ${SITE}; authentication OK`,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(deps.lines.join("\n")).toContain("no @TEST_ tags found in workspace; skipped GraphQL probes");
  });

  it("groups keys by project and reports each project's total from a `project = X` probe", async () => {
    const deps = await seededDeps(() => ["CALC-1043", "CALC-1051", "MATH-2"]);
    const fetchMock = jwtThenGraphql((query) => {
      if (query.includes(String.raw`project = \"CALC\"`)) {
        return { data: { getTests: { total: 42 } } };
      }
      if (query.includes(String.raw`project = \"MATH\"`)) {
        return { data: { getTests: { total: 7 } } };
      }
      return { data: { getTests: { total: 3, results: [] } } };
    });
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.stage).toBe("ok");
    expect(outcome.projects).toEqual([
      { project: "CALC", totalTests: 42 },
      { project: "MATH", totalTests: 7 },
    ]);
    expect(outcome.message).toBe(
      `Connected to ${SITE}; project CALC: 42 Xray tests, project MATH: 7 Xray tests`
    );
    // authenticate + two shape probes + invalid-field probe + one probe per project.
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("quotes the key list and the project so a reserved word like IS is not a bare JQL token", async () => {
    const deps = await seededDeps(() => ["IS-1"]);
    const queries: string[] = [];
    const fetchMock = jwtThenGraphql((query) => {
      queries.push(query);
      return { data: { getTests: { total: 1, results: [] } } };
    });
    vi.stubGlobal("fetch", fetchMock);

    await probeXrayConnection(deps);

    expect(queries.some((query) => query.includes(String.raw`key in (\"IS-1\")`))).toBe(true);
    expect(queries.some((query) => query.includes(String.raw`project = \"IS\"`))).toBe(true);
  });

  it("probes at most three projects", async () => {
    const deps = await seededDeps(() => ["A-1", "B-1", "C-1", "D-1"]);
    const fetchMock = jwtThenGraphql(() => ({ data: { getTests: { total: 1 } } }));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.projects).toHaveLength(3);
    // authenticate + two shape probes + invalid-field probe + three project probes (D dropped by cap).
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it("returns an auth-stage failure and runs no further requests when authentication fails", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const fetchMock = vi.fn(() => Promise.resolve(makeResponse(401, "nope")));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(false);
    expect(outcome.stage).toBe("auth");
    expect(outcome.message).toBe("Authentication failed: check your client ID and secret.");
    expect(outcome.projects).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns a graphql-stage failure when a shape probe reports GraphQL errors", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const fetchMock = jwtThenGraphql(() => ({ errors: [{ message: "bad" }], data: null }));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(false);
    expect(outcome.stage).toBe("graphql");
    // authenticate + both shape probes; the project probes never run.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops after the handshake and skips every GraphQL probe in authOnly mode", async () => {
    const deps = await seededDeps(() => ["CALC-1", "MATH-2"]);
    const fetchMock = jwtThenGraphql(() => ({ data: { getTests: { total: 9 } } }));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps, { authOnly: true });

    expect(outcome).toEqual({ ok: true, stage: "ok", site: SITE, message: `Connected to ${SITE}` });
    // Only /authenticate, no shape or project probes.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("excludes a project whose probe returns 200-with-errors and notes the failure in the message", async () => {
    const deps = await seededDeps(() => ["CALC-1", "MATH-1"]);
    const fetchMock = jwtThenGraphql((query) => {
      if (query.includes(String.raw`project = \"CALC\"`)) {
        return { errors: [{ message: "boom" }], data: null };
      }
      if (query.includes(String.raw`project = \"MATH\"`)) {
        return { data: { getTests: { total: 5 } } };
      }
      return { data: { getTests: { total: 2, results: [] } } };
    });
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.projects).toEqual([{ project: "MATH", totalTests: 5 }]);
    expect(outcome.message).toBe(
      `Connected to ${SITE}; project MATH: 5 Xray tests; 1 project probe(s) failed, see output`
    );
    expect(outcome.message).not.toContain("project CALC");
  });

  it("caps the key list at 20, keeping the first 20 unique keys in first-seen order", async () => {
    const supplied = ["CALC-1", ...Array.from({ length: 25 }, (_v, i) => `CALC-${i + 1}`)];
    const deps = await seededDeps(() => supplied);
    let capturedJql = "";
    const fetchMock = jwtThenGraphql((query) => {
      if (query.includes("key in (")) {
        capturedJql = query;
      }
      return { data: { getTests: { total: 1, results: [] } } };
    });
    vi.stubGlobal("fetch", fetchMock);

    await probeXrayConnection(deps);

    const listed = (/key in \(([^)]*)\)/.exec(capturedJql)?.[1] ?? "").split(", ");
    expect(listed).toHaveLength(20);
    expect(listed[0]).toBe(String.raw`\"CALC-1\"`);
    expect(listed[19]).toBe(String.raw`\"CALC-20\"`);
    expect(capturedJql).not.toContain("CALC-21");
  });

  it("fires the deliberate invalid-field probe and logs its error shape without flipping ok", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    // A GraphQL validation error carries no `data`, and its message (not extensions.classification) is
    // what graphqlErrorSummaries surfaces.
    const fetchMock = jwtThenGraphql((query) => {
      if (query.includes("__specwright_probe")) {
        return {
          errors: [
            {
              message: "Validation error of type FieldUndefined: Field '__specwright_probe' in type 'Test' is undefined",
              extensions: { classification: "ValidationError" },
            },
          ],
        };
      }
      return { data: { getTests: { total: 4, results: [] } } };
    });
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.stage).toBe("ok");
    const emitted = deps.lines.join("\n");
    expect(emitted).toContain("invalid-field error-shape probe");
    expect(emitted).toContain("FieldUndefined");
    expect(emitted).toContain("expected-error-envelope");
  });

  it("records an unexpected empty invalid-field success without changing the outcome", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    vi.stubGlobal("fetch", jwtThenGraphql(() => ({ data: { getTests: { total: 1, results: [] } } })));
    await expect(probeXrayConnection(deps)).resolves.toMatchObject({ ok: true });
    expect(deps.lines.join("\n")).toContain("unexpected-empty-success");
  });
});

const JIRA_NAME = "Jane Tester";

// Auth returns the JWT, /myself names the account (`identity` overrides it), the Jira project-search
// URL returns `jiraPage`, and every other /graphql POST is answered by `graphql`. Keeps the four
// transports of a full probe in one deterministic mock.
function jwtGraphqlAndJira(
  graphql: (query: string) => unknown,
  jira: { status: number; body: unknown },
  identity: { status: number; body: unknown } = { status: 200, body: { accountId: "test", displayName: JIRA_NAME } }
): ReturnType<typeof vi.fn> {
  return vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/authenticate")) {
      return Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT)));
    }
    if (url.includes("/rest/api/3/myself")) {
      return Promise.resolve(makeResponse(identity.status, JSON.stringify(identity.body)));
    }
    if (url.includes("/rest/api/3/project/search")) {
      const body = typeof jira.body === "string" ? jira.body : JSON.stringify(jira.body);
      return Promise.resolve(makeResponse(jira.status, body));
    }
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
    return Promise.resolve(makeResponse(200, JSON.stringify(graphql(parsed.query ?? ""))));
  });
}

async function jiraSeededDeps(knownTestKeys: () => string[]): Promise<Awaited<ReturnType<typeof seededDeps>>> {
  const deps = await seededDeps(knownTestKeys);
  await deps.credentialStore.setJiraCredentials(SITE, JIRA_EMAIL, JIRA_TOKEN);
  return deps;
}

describe("probeXrayConnection: Jira project view", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("cross-checks probed projects against the Jira list and reports absent ones as not-found", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1", "MATH-1"]);
    const queries: string[] = [];
    const fetchMock = jwtGraphqlAndJira(
      (query) => {
        queries.push(query);
        return query.includes(String.raw`project = \"CALC\"`)
          ? { data: { getTests: { total: 5 } } }
          : { data: { getTests: { total: 0, results: [] } } };
      },
      { status: 200, body: { isLast: true, values: [{ key: "CALC", name: "Calculator" }] } }
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.jiraProjects).toEqual([{ key: "CALC", name: "Calculator" }]);
    expect(outcome.jiraError).toBeUndefined();
    expect(outcome.projects).toEqual([
      { project: "CALC", totalTests: 5, existsOnSite: true },
      { project: "MATH", totalTests: 0, existsOnSite: false },
    ]);
    expect(outcome.message).toContain("project MATH: not found on this site");
    expect(outcome.message).toContain("1 Jira project(s) accessible");
    // No Xray probe is spent on the absent MATH project.
    expect(queries.some((query) => query.includes(String.raw`project = \"MATH\"`))).toBe(false);
  });

  it("uses honest can't-verify wording for a 0-total project when no Jira credentials are stored", async () => {
    const deps = await seededDeps(() => ["ZZZ-1"]);
    const fetchMock = jwtThenGraphql(() => ({ data: { getTests: { total: 0, results: [] } } }));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.projects).toEqual([{ project: "ZZZ", totalTests: 0 }]);
    expect(outcome.message).toContain("project may not exist, can't verify without Jira access");
    expect(outcome.jiraProjects).toBeUndefined();
  });

  it("names the authenticated Jira account in the verdict and the output", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1"]);
    const fetchMock = jwtGraphqlAndJira(
      () => ({ data: { getTests: { total: 1, results: [] } } }),
      { status: 200, body: { isLast: true, values: [{ key: "CALC", name: "Calculator" }] } }
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain(`Jira authenticated as ${JIRA_NAME}`);
    expect(deps.lines.join("\n")).toContain("GET /rest/api/3/myself → 200; identity received");
    expect(deps.lines.join("\n")).not.toContain(JIRA_NAME);
  });

  it("reports the identity failure and never lists projects when /myself is refused", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1"]);
    const fetchMock = jwtGraphqlAndJira(
      () => ({ data: { getTests: { total: 1, results: [] } } }),
      { status: 200, body: { isLast: true, values: [{ key: "CALC", name: "Calculator" }] } },
      { status: 403, body: { errorMessages: ["Browse permission required"] } }
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.jiraError).toBe("Jira identity check failed (HTTP 403): Browse permission required");
    expect(outcome.jiraProjects).toBeUndefined();
    expect(fetchMock.mock.calls.some((call: unknown[]) => String(call[0]).includes("project/search"))).toBe(false);
    expect(deps.lines.join("\n")).toContain("Browse permission required");
  });

  it("keeps ok true and records jiraError when the Jira project list fails", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1"]);
    const fetchMock = jwtGraphqlAndJira(
      () => ({ data: { getTests: { total: 3 } } }),
      { status: 401, body: { errorMessages: ["nope"] } }
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.stage).toBe("ok");
    expect(outcome.jiraError).toContain("Jira authentication failed");
    expect(outcome.jiraProjects).toBeUndefined();
    // Falls back to tag-derived probing (existsOnSite left unset when no Jira list is available).
    expect(outcome.projects).toEqual([{ project: "CALC", totalTests: 3 }]);
  });

  it("lists Jira projects even when the workspace has no @TEST_ tags", async () => {
    const deps = await jiraSeededDeps(() => []);
    const fetchMock = jwtGraphqlAndJira(
      () => ({ data: { getTests: { total: 0 } } }),
      { status: 200, body: { isLast: true, values: [{ key: "CALC", name: "Calculator" }, { key: "MATH", name: "Mathematics" }] } }
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.jiraProjects).toHaveLength(2);
    expect(outcome.projects).toBeUndefined();
    expect(outcome.message).toContain("2 Jira project(s) accessible");
  });

  it("probes unlisted projects when Jira marks a malformed page as final", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1", "MATH-1"]);
    vi.stubGlobal("fetch", jwtGraphqlAndJira(
      () => ({ data: { getTests: { total: 3, results: [] } } }),
      { status: 200, body: { isLast: true, values: [{ key: "CALC" }, null] } },
    ));

    const outcome = await probeXrayConnection(deps);

    expect(outcome.jiraTruncated).toBe(true);
    expect(outcome.projects).toEqual([
      { project: "CALC", totalTests: 3, existsOnSite: true },
      { project: "MATH", totalTests: 3 },
    ]);
    expect(outcome.message).not.toContain("not found on this site");
  });

  it("does not downgrade an absent project to not-found when the Jira list is truncated", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1"]);
    const jiraPage = JSON.stringify({
      isLast: false,
      nextPage: `https://${SITE}/rest/api/3/project/search?startAt=next`,
      values: Array.from({ length: 50 }, (_v, i) => ({ key: `P${i}`, name: `Project ${i}` })),
    });
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith("/authenticate")) {
        return Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT)));
      }
      if (url.includes("/rest/api/3/myself")) {
        return Promise.resolve(makeResponse(200, JSON.stringify({ accountId: "test", displayName: JIRA_NAME })));
      }
      if (url.includes("/rest/api/3/project/search")) {
        return Promise.resolve(makeResponse(200, jiraPage));
      }
      return Promise.resolve(makeResponse(200, JSON.stringify({ data: { getTests: { total: 0, results: [] } } })));
    });
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await probeXrayConnection(deps);

    expect(outcome.ok).toBe(true);
    expect(outcome.jiraTruncated).toBe(true);
    // CALC is absent from the (truncated) list, so it stays existsOnSite-unset rather than not-found.
    expect(outcome.projects).toEqual([{ project: "CALC", totalTests: 0 }]);
    expect(outcome.message).toContain("project may not exist, can't verify without Jira access");
    expect(outcome.message).not.toContain("project CALC: not found on this site");
    expect(outcome.message).toContain("(list truncated)");
  });

  it("never emits the Jira token or the basic-auth header while listing projects", async () => {
    const deps = await jiraSeededDeps(() => ["CALC-1"]);
    const fetchMock = jwtGraphqlAndJira(
      () => ({ data: { getTests: { total: 1, results: [] } } }),
      { status: 200, body: { isLast: true, values: [{ key: "CALC", name: "Calculator" }] } }
    );
    vi.stubGlobal("fetch", fetchMock);

    await probeXrayConnection(deps);

    const emitted = deps.lines.join("\n");
    const basic = Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString("base64");
    expect(emitted).not.toContain(JIRA_TOKEN);
    expect(emitted).not.toContain(basic);
    expect(emitted).not.toContain(FAKE_SECRET);
  });
});

describe("connection probe failure presentation and cancellation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps the successful connection when the optional error-shape probe exhausts transport retries", async () => {
    vi.useFakeTimers();
    const deps = await seededDeps(() => ["CALC-1"]);
    let shapeFailures = 0;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith("/authenticate")) {return Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT)));}
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      if (query.includes("__specwright_probe")) {
        shapeFailures++;
        return Promise.reject(new Error("Shape endpoint unavailable"));
      }
      return Promise.resolve(makeResponse(200, JSON.stringify({ data: { getTests: { total: 1 } } })));
    }));
    const pending = probeXrayConnection(deps);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ ok: true, stage: "ok" });
    expect(shapeFailures).toBeGreaterThan(1);
    expect(deps.lines.join("\n")).toContain("invalid-field error-shape probe request error");
  });

  it("returns an auth failure without transport when credentials are missing", async () => {
    const deps = await seededDeps();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(probeXrayConnection({ ...deps, credentialStore: mapCredentialStore() }))
      .resolves.toMatchObject({ ok: false, stage: "auth", message: "No stored Xray credentials for this site." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens Connect when the connection command has no configured site", async () => {
    const deps = await seededDeps();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Connect" as never);
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    await runXrayConnectionTest({ ...deps, site: "" });
    expect(execute).toHaveBeenCalledWith("playwrightBddRunner.traceability.connect");
  });

  it.each([true, false])("opens output from the connection result (success %s)", async success => {
    const deps = await seededDeps();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(
      makeResponse(success ? 200 : 401, JSON.stringify(FAKE_JWT))
    )));
    const show = vi.spyOn(deps.logger, "showOutput");
    vi.spyOn(vscode.window, success ? "showInformationMessage" : "showErrorMessage")
      .mockResolvedValue("Show Output" as never);
    await runXrayConnectionTest(deps);
    expect(show).toHaveBeenCalledOnce();
  });

  it("logs the sign-in status, and logs it before the body of a refusal", async () => {
    for (const status of [200, 401]) {
      const deps = await seededDeps();
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(makeResponse(status, JSON.stringify(FAKE_JWT)))));
      await probeXrayConnection(deps, { authOnly: true });
      const statusLine = deps.lines.findIndex((line) => line.includes(`POST /authenticate → ${status}`));
      const next = status === 200 ? "JWT received" : "Authentication failed (HTTP 401); response body";
      expect(statusLine).toBeGreaterThanOrEqual(0);
      expect(deps.lines[statusLine + 1]).toContain(next);
    }
  });

  it("accepts a token that arrives without JSON quotes", async () => {
    const deps = await seededDeps();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(makeResponse(200, FAKE_JWT))));
    await expect(probeXrayConnection(deps, { authOnly: true })).resolves.toMatchObject({ ok: true });
  });

  it.each([
    "<!DOCTYPE html><html><body>Sign in</body></html>",
    JSON.stringify({ token: "unexpected shape" }),
    "", "OK", "Unauthorized", "Forbidden", "/login", '"error"', "abc.def",
  ])("does not report a connection when authenticate returns %j", async body => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const fetchMock = vi.fn(() => Promise.resolve(makeResponse(200, body)));
    vi.stubGlobal("fetch", fetchMock);
    await expect(probeXrayConnection(deps, { authOnly: true })).resolves.toMatchObject({
      ok: false, stage: "auth", message: expect.stringContaining("did not return a token"),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(deps.lines.join("\n")).not.toContain("JWT received");
  });

  it.each([
    [429, "Xray rate-limited the request (HTTP 429): try again later."],
    [503, "Xray is temporarily unavailable (HTTP 503): try again later."],
  ])("names HTTP %s when sign-in or a query runs out of retries", async (status, message) => {
    vi.useFakeTimers();
    const deps = await seededDeps(() => ["CALC-1"]);
    for (const refused of ["/authenticate", "/graphql"]) {
      vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(
        url.endsWith(refused) ? makeResponse(status, "busy") : makeResponse(200, JSON.stringify(FAKE_JWT))
      )));
      const pending = probeXrayConnection(deps);
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ ok: false, stage: "network", message });
    }
  });

  it.each([1, 2])("reports a rejected GraphQL shape probe %s", async rejected => {
    const deps = await seededDeps(() => ["CALC-1"]);
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/authenticate")) {
        return Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT)));
      }
      reads++;
      return Promise.resolve(reads === rejected ? makeResponse(403, "denied")
        : makeResponse(200, JSON.stringify({ data: { getTests: { total: 0 } } })));
    }));
    await expect(probeXrayConnection(deps)).resolves.toMatchObject({
      ok: false, stage: "graphql", message: "Xray GraphQL probe failed (HTTP 403): denied",
    });
    expect(reads).toBe(2);
  });

  it("blames the region or license when the data host answers 401, without signing in again", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      urls.push(url);
      return Promise.resolve(url.endsWith("/authenticate")
        ? makeResponse(200, JSON.stringify(FAKE_JWT)) : makeResponse(401, "Unauthorized"));
    }));
    await expect(probeXrayConnection(deps)).resolves.toMatchObject({
      ok: false, stage: "graphql", message: graphqlFailureMessage({ status: 401, bodyText: "", errors: [] }),
    });
    expect(urls.filter((url) => url.endsWith("/authenticate"))).toHaveLength(1);
    expect(urls).toHaveLength(3);
  });

  it("keeps transport text out of the message and the log when a GraphQL probe cannot reach Xray", async () => {
    vi.useFakeTimers();
    const deps = await seededDeps(() => ["CALC-1"]);
    const transportText = "getaddrinfo ENOTFOUND proxy.customer.internal";
    vi.stubGlobal("fetch", vi.fn((url: string) => url.endsWith("/authenticate")
      ? Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT))) : Promise.reject(new Error(transportText))));
    const pending = probeXrayConnection(deps);
    await vi.runAllTimersAsync();
    const message = "Could not reach Xray: check your network connection.";
    await expect(pending).resolves.toMatchObject({ ok: false, stage: "network", message });
    expect(deps.lines.join("\n")).toContain(`GraphQL request error: ${message}`);
    expect(deps.lines.join("\n")).not.toContain(transportText);
  });

  it("does not mistake a null GraphQL body for a successful connection", async () => {
    const deps = await seededDeps(() => ["CALC-1"]);
    vi.stubGlobal("fetch", jwtThenGraphql(() => null));
    await expect(probeXrayConnection(deps)).resolves.toMatchObject({ ok: false, stage: "graphql" });
  });

  it.each(["graphql", "invalid-field", "jira"])("propagates cancellation during the %s probe", async stage => {
    const deps = stage === "jira" ? await jiraSeededDeps(() => ["CALC-1"])
      : await seededDeps(() => ["CALC-1"]);
    const controller = new AbortController();
    const reason = new Error("user cancelled connection probe");
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/authenticate")) {
        return Promise.resolve(makeResponse(200, JSON.stringify(FAKE_JWT)));
      }
      reads++;
      if (stage !== "invalid-field" || reads === 3) {
        controller.abort(reason);
        return Promise.reject(reason);
      }
      return Promise.resolve(makeResponse(200, JSON.stringify({ data: { getTests: { total: 0 } } })));
    }));
    await expect(probeXrayConnection(deps, {}, controller.signal)).rejects.toBe(reason);
    expect(reads).toBe(stage === "invalid-field" ? 3 : 1);
  });

  it.each([429, 503])("recovers after HTTP %s using the advertised retry delay", async status => {
    vi.useFakeTimers();
    const deps = await seededDeps();
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(status, "retry", { "Retry-After": "1" }))
      .mockResolvedValue(makeResponse(200, JSON.stringify(FAKE_JWT)));
    vi.stubGlobal("fetch", fetchMock);
    const pending = probeXrayConnection(deps, { authOnly: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
