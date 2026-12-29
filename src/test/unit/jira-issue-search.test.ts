import { describe, it, expect, vi } from "vitest";
import * as vscode from "vscode";
import { Logger, LogLevel } from "../../utils/logger";
import { FetchLike, JiraAccessError } from "../../xray/jira-project-search";
import { JiraIssueKind, JiraIssueSearchResult, searchJiraIssues } from "../../xray/jira-issue-search";

const EMAIL = "me@example.com";
const TOKEN = "jira-api-token-must-never-be-logged";
const SITE = "acme.atlassian.net";
const SEARCH_URL = `https://${SITE}/rest/api/3/search/jql`;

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

function response(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

function page(issues: Array<{ key: string; summary: string }>, extra: Record<string, unknown> = {}): unknown {
  return { issues: issues.map((i) => ({ key: i.key, fields: { summary: i.summary } })), isLast: true, ...extra };
}

function run(
  fetchImpl: FetchLike,
  logger: Logger,
  kind: JiraIssueKind = "execution",
  query = "CALC",
  executionIssueType = "Test Execution"
): Promise<JiraIssueSearchResult> {
  return searchJiraIssues({
    site: SITE,
    credentials: { email: EMAIL, token: TOKEN },
    kind,
    query,
    executionIssueType,
    logger,
    fetchImpl,
    sleep: () => Promise.resolve(),
    random: () => 0,
  });
}

describe("searchJiraIssues", () => {
  it.each([null, { issues: null }, { issues: [null, {}, { key: "" }] }])(
    "ignores malformed issue rows without inventing link targets: %j", async (body) => {
      expect((await run(async () => response(200, body), capturingLogger().logger)).issues).toEqual([]);
    },
  );

  it.each([null, {}, { issues: null }, page([{ key: "", summary: "Unreadable" }, { key: "SHOP-1", summary: "Kept" }])])(
    "marks a page it could not fully read as truncated: %j", async (body) => {
      expect((await run(async () => response(200, body), capturingLogger().logger)).truncated).toBe(true);
    },
  );

  it("keeps a first unreadable page's truncation through later complete pages", async () => {
    const bodies = [{ nextPageToken: "next" }, page([{ key: "SHOP-1", summary: "Nightly" }])];
    const result = await run(async () => response(200, bodies.shift()), capturingLogger().logger);
    expect(result).toEqual({ issues: [{ key: "SHOP-1", summary: "Nightly" }], truncated: true });
  });

  it("caps an oversized server page at 200 selectable issues", async () => {
    const fetchImpl = vi.fn(async () => response(200, page(Array.from({ length: 205 }, (_, index) => ({ key: `SHOP-${index}`, summary: `Test ${index}` })))));
    const result = await run(fetchImpl, capturingLogger().logger);
    expect(result.issues).toHaveLength(200);
    expect(result.issues.at(-1)?.key).toBe("SHOP-199");
    expect(result.truncated).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ["missing", undefined], ["empty", ""], ["blank", " \t "],
  ] as const)("keeps issues and truncates on %s continuation tokens, including at the cap", async (_label, nextPageToken) => {
    for (const count of [1, 200]) {
      const issues = Array.from({ length: count }, (_, index) => ({ key: `QA-${index + 1}`, summary: `Run ${index + 1}` }));
      const pageCount = Math.ceil(count / 50);
      const bodies = Array.from({ length: pageCount }, (_, index) => page(
        issues.slice(index * 50, (index + 1) * 50),
        { isLast: false, nextPageToken: index + 1 < pageCount ? `next-${index}` : nextPageToken },
      ));
      const fetchImpl = vi.fn(async () => response(200, bodies.shift()));
      expect(await run(fetchImpl, capturingLogger().logger)).toEqual({ issues, truncated: true });
      expect(fetchImpl).toHaveBeenCalledTimes(pageCount);
    }
  });

  it("accepts a missing isLast while following any supplied continuation", async () => {
    const bodies = [
      page([{ key: "QA-1", summary: "First" }], { isLast: undefined, nextPageToken: "next" }),
      page([{ key: "QA-2", summary: "Second" }], { isLast: undefined }),
    ];
    const fetchImpl = vi.fn(async () => response(200, bodies.shift()));
    const result = await run(fetchImpl, capturingLogger().logger);
    expect(result).toEqual({
      issues: [{ key: "QA-1", summary: "First" }, { key: "QA-2", summary: "Second" }],
      truncated: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["before request", "during request"])("preserves cancellation %s without retrying", async (stage) => {
    const controller = new AbortController();
    const reason = new Error("picker closed");
    const fetchImpl = vi.fn(async () => { controller.abort(reason); throw new Error("fetch aborted"); });
    if (stage === "before request") { controller.abort(reason); }
    await expect(searchJiraIssues({ site: SITE, credentials: { email: EMAIL, token: TOKEN }, kind: "execution", query: "SHOP", executionIssueType: "Test Execution",
      logger: capturingLogger().logger, fetchImpl, signal: controller.signal,
    })).rejects.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledTimes(stage === "before request" ? 0 : 1);
  });
  it("returns key/summary pairs, POSTs the scoped JQL, and sends basic auth", async () => {
    const { logger } = capturingLogger();
    let authHeader: string | undefined;
    let requestedUrl = "";
    let body: { jql?: string } = {};
    const fetchImpl: FetchLike = (url, init) => {
      requestedUrl = url;
      authHeader = (init.headers as Record<string, string>)["Authorization"];
      body = JSON.parse(init.body as string) as { jql?: string };
      return Promise.resolve(response(200, page([
        { key: "XNP-1", summary: "Nightly" },
        { key: "XNP-2", summary: "Smoke" },
      ])));
    };

    const { issues, truncated } = await run(fetchImpl, logger);

    expect(issues).toEqual([
      { key: "XNP-1", summary: "Nightly" },
      { key: "XNP-2", summary: "Smoke" },
    ]);
    expect(truncated).toBe(false);
    expect(requestedUrl).toBe(SEARCH_URL);
    expect(body.jql).toBe('project = "CALC" AND issuetype = "Test Execution" ORDER BY created DESC');
    expect(authHeader).toBe(`Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`);
  });

  it("builds the Test Plan JQL for the test-plan kind and omits the scope on an empty query", async () => {
    const { logger } = capturingLogger();
    let jql = "";
    const fetchImpl: FetchLike = (_url, init) => {
      jql = (JSON.parse(init.body as string) as { jql: string }).jql;
      return Promise.resolve(response(200, page([])));
    };
    await run(fetchImpl, logger, "test-plan", "");
    expect(jql).toBe('issuetype = "Test Plan" ORDER BY created DESC');
  });

  it("searches the configured execution work type name", async () => {
    const { logger } = capturingLogger();
    let jql = "";
    const fetchImpl: FetchLike = (_url, init) => {
      jql = (JSON.parse(init.body as string) as { jql: string }).jql;
      return Promise.resolve(response(200, page([])));
    };
    await run(fetchImpl, logger, "execution", "APEX", "Sub-Test Execution");
    expect(jql).toBe('project = "APEX" AND issuetype = "Sub-Test Execution" ORDER BY created DESC');
  });

  it("escapes a configured work type name carrying JQL metacharacters", async () => {
    const { logger } = capturingLogger();
    let jql = "";
    const fetchImpl: FetchLike = (_url, init) => {
      jql = (JSON.parse(init.body as string) as { jql: string }).jql;
      return Promise.resolve(response(200, page([])));
    };
    await run(fetchImpl, logger, "execution", "APEX", String.raw`Sub "Test\Execution"`);
    expect(jql).toBe(String.raw`project = "APEX" AND issuetype = "Sub \"Test\\Execution\"" ORDER BY created DESC`);
  });

  it("omits the issuetype clause for the requirement kind", async () => {
    const { logger } = capturingLogger();
    let jql = "";
    const fetchImpl: FetchLike = (_url, init) => {
      jql = (JSON.parse(init.body as string) as { jql: string }).jql;
      return Promise.resolve(response(200, page([])));
    };
    await run(fetchImpl, logger, "requirement");
    expect(jql).toBe('project = "CALC" ORDER BY created DESC');
  });

  it("refuses an unscoped requirement search before any request leaves", async () => {
    const { logger } = capturingLogger();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.resolve(response(200, page([])));
    };
    await expect(run(fetchImpl, logger, "requirement", "")).rejects.toBeInstanceOf(JiraAccessError);
    expect(calls).toBe(0);
  });

  it("falls back to the issue key when a summary is missing", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = () =>
      Promise.resolve(response(200, { issues: [{ key: "XNP-3", fields: {} }], isLast: true }));
    const { issues } = await run(fetchImpl, logger);
    expect(issues).toEqual([{ key: "XNP-3", summary: "XNP-3" }]);
  });

  it("paginates via nextPageToken until isLast", async () => {
    const { logger } = capturingLogger();
    const tokens: Array<string | undefined> = [];
    let call = 0;
    const fetchImpl: FetchLike = (_url, init) => {
      tokens.push((JSON.parse(init.body as string) as { nextPageToken?: string }).nextPageToken);
      call += 1;
      if (call === 1) {
        return Promise.resolve(response(200, page([{ key: "XNP-1", summary: "A" }], { isLast: false, nextPageToken: "tok-2" })));
      }
      return Promise.resolve(response(200, page([{ key: "XNP-2", summary: "B" }])));
    };

    const { issues, truncated } = await run(fetchImpl, logger);

    expect(issues.map((i) => i.key)).toEqual(["XNP-1", "XNP-2"]);
    expect(tokens).toEqual([undefined, "tok-2"]);
    expect(truncated).toBe(false);
  });

  it("truncates at the 200-issue cap", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = () =>
      Promise.resolve(
        response(200, {
          issues: Array.from({ length: 50 }, (_v, i) => ({ key: `XNP-${i}`, fields: { summary: "s" } })),
          isLast: false,
          nextPageToken: "more",
        })
      );
    const { issues, truncated } = await run(fetchImpl, logger);
    expect(issues).toHaveLength(200);
    expect(truncated).toBe(true);
  });

  it("words each terminal status for the issue search, not for the project list", async () => {
    const { logger } = capturingLogger();
    const at = (status: number): Promise<JiraIssueSearchResult> =>
      run(() => Promise.resolve(response(status, "refused")), logger);

    await expect(at(400)).rejects.toThrow("Jira rejected the search: check the project key.");
    await expect(at(401)).rejects.toThrow("Jira authentication failed: check your Jira email and API token.");
    await expect(at(403)).rejects.toThrow("Jira denied access: the API token lacks permission to search issues.");
    await expect(at(404)).rejects.toThrow("Jira search endpoint not found: check the site host.");
    await expect(at(409)).rejects.toThrow("Jira issue search failed (HTTP 409).");
  });

  it("throws a value-free JiraAccessError on a 400 and masks the credentials out of the logged body", async () => {
    const { logger, lines } = capturingLogger();
    const basic = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    const fetchImpl: FetchLike = () =>
      Promise.resolve(response(400, { errorMessages: [`bad JQL for ${EMAIL} (token ${TOKEN}, Basic ${basic})`] }));
    await expect(run(fetchImpl, logger)).rejects.toBeInstanceOf(JiraAccessError);

    const emitted = lines.join("\n");
    expect(emitted).toContain("bad JQL for [redacted] (token [redacted], Basic [redacted])");
    expect(emitted).not.toContain(TOKEN);
    expect(emitted).not.toContain(basic);
    expect(emitted).not.toContain(EMAIL);
  });
});

// The retry/backoff seam. `run` injects a no-op `sleep`, so these exercise the branching without real
// timers or wall-clock delay; no fake-timer plumbing needed (mirrors the jira-project-search tests).
describe("searchJiraIssues retry/backoff", () => {
  // The jira.issues.read policy allows 4 attempts; the count is the contract these tests pin.
  const MAX_ATTEMPTS = 4;

  it("retries a 429 rate-limit and succeeds on the next attempt", async () => {
    const { logger } = capturingLogger();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(response(429, { errorMessages: ["rate limited"] }));
      }
      return Promise.resolve(response(200, page([{ key: "XNP-1", summary: "Nightly" }])));
    };

    const { issues } = await run(fetchImpl, logger);

    expect(calls).toBe(2);
    expect(issues).toEqual([{ key: "XNP-1", summary: "Nightly" }]);
  });

  it("retries a 5xx server error and succeeds on the next attempt", async () => {
    const { logger } = capturingLogger();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(response(503, "service unavailable"));
      }
      return Promise.resolve(response(200, page([{ key: "XNP-2", summary: "Smoke" }])));
    };

    const { issues } = await run(fetchImpl, logger);

    expect(calls).toBe(2);
    expect(issues).toEqual([{ key: "XNP-2", summary: "Smoke" }]);
  });

  it("surfaces a repeated network fault as an unreachable JiraAccessError after exhausting retries", async () => {
    const { logger } = capturingLogger();
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.reject(new Error("ECONNRESET"));
    };

    const promise = searchJiraIssues({
      site: SITE,
      credentials: { email: EMAIL, token: TOKEN },
      kind: "execution",
      query: "CALC",
      executionIssueType: "Test Execution",
      logger,
      fetchImpl,
      sleep: (ms: number) => { sleeps.push(ms); return Promise.resolve(); },
      random: () => 0,
    });

    await expect(promise).rejects.toBeInstanceOf(JiraAccessError);
    await expect(
      searchJiraIssues({
        site: SITE,
        credentials: { email: EMAIL, token: TOKEN },
        kind: "execution",
        query: "CALC",
        executionIssueType: "Test Execution",
        logger,
        fetchImpl,
        sleep: () => Promise.resolve(),
        random: () => 0,
      })
    ).rejects.toThrow("Could not reach Jira");
    // MAX_ATTEMPTS fetches, one per attempt; backoff slept between each of the first run's attempts.
    expect(calls).toBe(MAX_ATTEMPTS * 2);
    expect(sleeps).toHaveLength(MAX_ATTEMPTS - 1);
  });

  it("does not retry a non-retryable 400: a single fetch, then a terminal JiraAccessError", async () => {
    const { logger } = capturingLogger();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.resolve(response(400, { errorMessages: ["bad JQL"] }));
    };

    await expect(run(fetchImpl, logger)).rejects.toBeInstanceOf(JiraAccessError);
    expect(calls).toBe(1);
  });
});

it("uses the host fetch transport when no custom transport is supplied", async () => {
  const fetch = vi.fn().mockResolvedValue(response(200, page([{ key: "CALC-7", summary: "Checkout run" }])));
  vi.stubGlobal("fetch", fetch);
  try {
    const result = await searchJiraIssues({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
      kind: "execution", query: "Checkout", executionIssueType: "Test Execution", logger: capturingLogger().logger,
    });
    expect(result.issues).toEqual([{ key: "CALC-7", summary: "Checkout run" }]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe(SEARCH_URL);
  } finally { vi.unstubAllGlobals(); }
});
