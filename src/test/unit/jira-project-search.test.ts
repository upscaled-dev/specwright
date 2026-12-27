import { describe, it, expect, vi } from "vitest";
import * as vscode from "vscode";
import { Logger, LogLevel } from "../../utils/logger";
import {
  FetchLike,
  JiraAccessError,
  JiraProjectSearchResult,
  fetchJiraIdentity,
  searchJiraProjects,
} from "../../xray/jira-project-search";

const EMAIL = "me@example.com";
const TOKEN = "jira-api-token-must-never-be-logged";
const SITE = "acme.atlassian.net";
const SEARCH_PATH = "/rest/api/3/project/search";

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

function page(values: Array<{ key: string; name: string }>, extra: Record<string, unknown> = {}): unknown {
  return { startAt: 0, maxResults: 50, total: values.length, isLast: true, values, ...extra };
}

function run(
  fetchImpl: FetchLike,
  logger: Logger,
  over: { query?: string; signal?: AbortSignal } = {}
): Promise<JiraProjectSearchResult> {
  return searchJiraProjects({
    site: SITE,
    credentials: { email: EMAIL, token: TOKEN },
    logger,
    fetchImpl,
    sleep: () => Promise.resolve(),
    random: () => 0,
    ...over,
  });
}

describe("searchJiraProjects", () => {
  it.each([null, { isLast: true }, { values: null, isLast: true }, { values: [null, {}, { key: "", name: "invalid" }], isLast: true }])(
    "ignores malformed project rows without inventing selectable keys: %j", async (body) => {
      expect(await run(async () => response(200, body), capturingLogger().logger)).toEqual({ projects: [], truncated: true });
    },
  );

  it("keeps valid keys and remembers an unreadable row on an earlier page", async () => {
    const fetchImpl = vi.fn<FetchLike>()
      .mockResolvedValueOnce(response(200, {
        isLast: false, nextPage: `https://${SITE}${SEARCH_PATH}?startAt=2`, values: [{ key: "A" }, { key: "bad key" }],
      }))
      .mockResolvedValueOnce(response(200, { isLast: true, values: [{ key: "B" }] }));

    expect(await run(fetchImpl, capturingLogger().logger)).toEqual({
      projects: [{ key: "A", name: "A" }, { key: "B", name: "B" }], truncated: true,
    });
  });

  it("caps an oversized server page at 200 selectable projects", async () => {
    const fetchImpl = vi.fn(async () => response(200, page(Array.from({ length: 205 }, (_, index) => ({ key: `P${index}`, name: `Project ${index}` })))));
    const result = await run(fetchImpl, capturingLogger().logger);
    expect(result.projects).toHaveLength(200);
    expect(result.projects.at(-1)?.key).toBe("P199");
    expect(result.truncated).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not send an already cancelled search", async () => {
    const controller = new AbortController();
    const reason = new Error("search superseded");
    controller.abort(reason);
    const fetchImpl = vi.fn();
    await expect(run(fetchImpl, capturingLogger().logger, { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves a caller cancellation rather than retrying a fetch error", async () => {
    const controller = new AbortController();
    const reason = new Error("search superseded");
    const fetchImpl = vi.fn(async () => { controller.abort(reason); throw new Error("fetch aborted"); });
    await expect(run(fetchImpl, capturingLogger().logger, { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("returns key/name pairs from a single final page and sends basic auth", async () => {
    const { logger } = capturingLogger();
    let authHeader: string | undefined;
    let requestedUrl = "";
    const fetchImpl: FetchLike = (url, init) => {
      requestedUrl = url;
      authHeader = (init.headers as Record<string, string>)["Authorization"];
      return Promise.resolve(response(200, page([
        { key: "CALC", name: "Calculator" },
        { key: "MATH", name: "Mathematics" },
      ])));
    };

    const { projects, truncated } = await run(fetchImpl, logger);

    expect(projects).toEqual([
      { key: "CALC", name: "Calculator" },
      { key: "MATH", name: "Mathematics" },
    ]);
    expect(truncated).toBe(false);
    expect(requestedUrl).toBe(`https://${SITE}${SEARCH_PATH}?startAt=0&maxResults=50`);
    const expected = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`;
    expect(authHeader).toBe(expected);
  });

  it("narrows the request with the endpoint's own query parameter, url-encoded", async () => {
    const { logger } = capturingLogger();
    let requestedUrl = "";
    const fetchImpl: FetchLike = (url) => {
      requestedUrl = url;
      return Promise.resolve(response(200, page([{ key: "CALC", name: "Calculator" }])));
    };

    await run(fetchImpl, logger, { query: "  my calc  " });

    expect(requestedUrl).toBe(`https://${SITE}${SEARCH_PATH}?startAt=0&maxResults=50&query=my%20calc`);
  });

  it("omits the query parameter entirely when no query is given", async () => {
    const { logger } = capturingLogger();
    let requestedUrl = "";
    const fetchImpl: FetchLike = (url) => {
      requestedUrl = url;
      return Promise.resolve(response(200, page([])));
    };

    await run(fetchImpl, logger, { query: "   " });

    expect(requestedUrl).not.toContain("query=");
  });

  it("threads the caller's abort signal into the fetch, so an abort cancels the request", async () => {
    const { logger } = capturingLogger();
    const controller = new AbortController();
    let aborted: boolean | undefined;
    const fetchImpl: FetchLike = (_url, init) => {
      const signal = init.signal as AbortSignal;
      controller.abort();
      aborted = signal.aborted;
      return Promise.resolve(response(200, page([{ key: "CALC", name: "Calculator" }])));
    };

    await expect(run(fetchImpl, logger, { signal: controller.signal })).rejects.toThrow();

    expect(aborted).toBe(true);
  });

  it("follows nextPage until isLast and aggregates every page", async () => {
    const { logger } = capturingLogger();
    const urls: string[] = [];
    const fetchImpl: FetchLike = (url) => {
      urls.push(url);
      if (url.includes("startAt=0")) {
        return Promise.resolve(response(200, page(
          [{ key: "A", name: "Alpha" }],
          { isLast: false, nextPage: `https://${SITE}${SEARCH_PATH}?startAt=50&maxResults=50` }
        )));
      }
      return Promise.resolve(response(200, page([{ key: "B", name: "Beta" }])));
    };

    const { projects } = await run(fetchImpl, logger);

    expect(projects.map((p) => p.key)).toEqual(["A", "B"]);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("startAt=50");
  });

  it.each([
    `https://other.atlassian.net${SEARCH_PATH}?startAt=50`,
    `http://${SITE}${SEARCH_PATH}?startAt=50`,
    `https://${SITE}/rest/api/3/myself?startAt=50`,
    `https://user@${SITE}${SEARCH_PATH}?startAt=50`,
    `https://${SITE}${SEARCH_PATH}?startAt=1&startAt=2`,
    `https://${SITE}${SEARCH_PATH}?startAt=0`,
    `https://${SITE}${SEARCH_PATH}?startAt=51`,
    `https://${SITE}${SEARCH_PATH}?startAt=1.5`,
    "broken",
  ])("stops at an invalid project continuation %s", async (nextPage) => {
    const fetchImpl = vi.fn<FetchLike>(async () => response(200, page([{ key: "A", name: "Alpha" }], { isLast: false, nextPage })));
    expect(await run(fetchImpl, capturingLogger().logger)).toEqual({ projects: [{ key: "A", name: "Alpha" }], truncated: true });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`https://${SITE}${SEARCH_PATH}?startAt=0&maxResults=50`,
      expect.objectContaining({ redirect: "error" }));
  });

  it("rebuilds the next page with the configured query and limit", async () => {
    const fetchImpl = vi.fn<FetchLike>()
      .mockResolvedValueOnce(response(200, page([{ key: "A", name: "Alpha" }], {
        isLast: false, nextPage: `https://${SITE}${SEARCH_PATH}?startAt=1&query=other&maxResults=999`,
      })))
      .mockResolvedValueOnce(response(200, page([{ key: "B", name: "Beta" }])));
    const result = await run(fetchImpl, capturingLogger().logger, { query: "A B" });
    expect(result.projects.map(({ key }) => key)).toEqual(["A", "B"]);
    expect(fetchImpl).toHaveBeenNthCalledWith(2, `https://${SITE}${SEARCH_PATH}?startAt=1&maxResults=50&query=A%20B`,
      expect.objectContaining({ redirect: "error" }));
  });

  it("cancels a streaming reply at the first byte over the limit", async () => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    })));
    await expect(run(fetchImpl, capturingLogger().logger)).rejects.toThrow("size limit");
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("discards a stalled retry body before the cancelable backoff", async () => {
    const cancel = vi.fn();
    const controller = new AbortController();
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(new ReadableStream({ cancel }), { status: 503 }));
    const reason = new Error("closed picker");
    const sleep = vi.fn(async () => {
      expect(cancel).toHaveBeenCalledOnce();
      controller.abort(reason);
    });
    await expect(searchJiraProjects({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
      logger: capturingLogger().logger, signal: controller.signal, sleep, fetchImpl })).rejects.toBe(reason);
    expect(sleep).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("stops at the 200-project hard cap even if the site keeps paging", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = (url) =>
      Promise.resolve(response(200, page(
        Array.from({ length: 50 }, (_v, i) => ({ key: `P${i}`, name: `Project ${i}` })),
        { isLast: false, nextPage: `https://${SITE}${SEARCH_PATH}?startAt=${Number(new URL(url).searchParams.get("startAt")) + 50}&maxResults=50` }
      )));

    const { projects, truncated } = await run(fetchImpl, logger);

    expect(projects).toHaveLength(200);
    expect(truncated).toBe(true);
  });

  it("falls back to the key when a project name is missing", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = () =>
      Promise.resolve(response(200, page([{ key: "SOLO" } as { key: string; name: string }])));

    const { projects } = await run(fetchImpl, logger);

    expect(projects).toEqual([{ key: "SOLO", name: "SOLO" }]);
  });

  it("throws a value-free JiraAccessError on 401 and logs the body with the token masked", async () => {
    const { logger, lines } = capturingLogger();
    const fetchImpl: FetchLike = () =>
      Promise.resolve(response(401, { errorMessages: [`token ${TOKEN} rejected`] }));

    await expect(run(fetchImpl, logger)).rejects.toBeInstanceOf(JiraAccessError);
    await expect(run(fetchImpl, logger)).rejects.toThrow("Jira authentication failed");

    const emitted = lines.join("\n");
    expect(emitted).toContain("response body:");
    expect(emitted).toContain("[redacted] rejected");
    expect(emitted).not.toContain(TOKEN);
  });

  it("masks the basic-auth header and the email out of a refused body", async () => {
    const { logger, lines } = capturingLogger();
    const basic = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    const fetchImpl: FetchLike = () =>
      Promise.resolve(response(403, { errorMessages: [`Basic ${basic} for ${EMAIL} is not permitted`] }));

    await expect(run(fetchImpl, logger)).rejects.toThrow("Jira denied access");

    const emitted = lines.join("\n");
    expect(emitted).toContain("Basic [redacted] for [redacted] is not permitted");
    expect(emitted).not.toContain(basic);
    expect(emitted).not.toContain(EMAIL);
  });

  it("maps each terminal status to a value-free message, with no special 400 wording", async () => {
    const { logger } = capturingLogger();
    await expect(run(() => Promise.resolve(response(403, "denied")), logger)).rejects.toThrow(
      "Jira denied access"
    );
    await expect(run(() => Promise.resolve(response(404, "missing")), logger)).rejects.toThrow(
      "endpoint not found"
    );
    // The project list has no terminal-400 case of its own; it reads as the generic failure.
    await expect(run(() => Promise.resolve(response(400, "bad")), logger)).rejects.toThrow(
      "Jira project list failed (HTTP 400)."
    );
  });

  it("retries a 500 then succeeds via backoff", async () => {
    const { logger } = capturingLogger();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(response(500, "boom"));
      }
      return Promise.resolve(response(200, page([{ key: "CALC", name: "Calculator" }])));
    };

    const { projects } = await run(fetchImpl, logger);

    expect(calls).toBe(2);
    expect(projects).toEqual([{ key: "CALC", name: "Calculator" }]);
  });

  it("surfaces a network fault as an unreachable JiraAccessError after exhausting retries", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = () => Promise.reject(new Error("ECONNRESET"));

    await expect(run(fetchImpl, logger)).rejects.toThrow("Could not reach Jira");
  });

  it("never logs the API token or the base64 basic-auth header on the happy path", async () => {
    const { logger, lines } = capturingLogger();
    const fetchImpl: FetchLike = () =>
      Promise.resolve(response(200, page([{ key: "CALC", name: "Calculator" }])));

    await run(fetchImpl, logger);

    const emitted = lines.join("\n");
    const basic = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    expect(emitted).not.toContain(TOKEN);
    expect(emitted).not.toContain(basic);
    expect(emitted).not.toContain("Authorization");
    expect(emitted).toContain("GET /rest/api/3/project/search");
  });
});

describe("fetchJiraIdentity", () => {
  it("reports a refused identity response without inventing a server message", async () => {
    await expect(fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
      logger: capturingLogger().logger, fetchImpl: async () => response(403, {}),
    })).rejects.toThrow("Jira identity check failed (HTTP 403).");
  });

  it.each(["caller", "deadline"] as const)("ends identity lookup on its %s cancellation", async (cancellation) => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reason = new Error("caller cancelled lookup");
      const fetchImpl = vi.fn<FetchLike>((_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }));
      const pending = fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
        logger: capturingLogger().logger, fetchImpl, signal: controller.signal,
      });
      const rejected = cancellation === "caller"
        ? expect(pending).rejects.toBe(reason)
        : expect(pending).rejects.toThrow("Could not reach Jira");
      expect(fetchImpl).toHaveBeenCalledOnce();
      if (cancellation === "caller") { controller.abort(reason); }
      else { await vi.runAllTimersAsync(); }
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([null, {}, "<html>login</html>", { accountId: "  " }, { displayName: "Anonymous" }])("rejects missing account evidence: %j", async (body) => {
    await expect(fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
      logger: capturingLogger().logger, fetchImpl: async () => response(200, body),
    })).rejects.toThrow("verified account");
  });

  it("cancels identity lookup before any request is sent", async () => {
    const controller = new AbortController();
    const reason = new Error("dialog closed"); controller.abort(reason);
    const fetchImpl = vi.fn();
    await expect(fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
      logger: capturingLogger().logger, fetchImpl, signal: controller.signal,
    })).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  function identity(fetchImpl: FetchLike, logger: Logger): Promise<string> {
    return fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN }, logger, fetchImpl });
  }

  it("returns the display name and sends basic auth to /myself", async () => {
    const { logger, lines } = capturingLogger();
    let requestedUrl = "";
    const fetchImpl: FetchLike = (url, init) => {
      requestedUrl = url;
      expect((init.headers as Record<string, string>)["Authorization"]).toContain("Basic ");
      return Promise.resolve(response(200, { displayName: "Jane Tester", accountId: "5b1" }));
    };

    await expect(identity(fetchImpl, logger)).resolves.toBe("Jane Tester");
    expect(requestedUrl).toBe(`https://${SITE}/rest/api/3/myself`);
    expect(lines.join("\n")).toContain("identity received");
    expect(lines.join("\n")).not.toContain("Jane Tester");
  });

  it("falls back to the account email when the site names no display name", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = () => Promise.resolve(response(200, { accountId: "test", emailAddress: EMAIL }));

    await expect(identity(fetchImpl, logger)).resolves.toBe(EMAIL);
  });

  it("carries the status and the envelope's text on a refusal, with the credentials masked", async () => {
    const { logger, lines } = capturingLogger();
    const basic = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    const fetchImpl: FetchLike = () =>
      Promise.resolve(
        response(403, { errorMessages: [`${EMAIL} with token ${TOKEN} (Basic ${basic}) lacks Browse`] })
      );

    await expect(identity(fetchImpl, logger)).rejects.toThrow(
      "Jira identity check failed (HTTP 403): [redacted] with token [redacted] (Basic [redacted]) lacks Browse"
    );
    const emitted = lines.join("\n");
    expect(emitted).toContain("GET /rest/api/3/myself → 403");
    expect(emitted).not.toContain(TOKEN);
    expect(emitted).not.toContain(basic);
    expect(emitted).not.toContain(EMAIL);
  });

  it("reports an unreachable site rather than a status", async () => {
    const { logger } = capturingLogger();
    const fetchImpl: FetchLike = () => Promise.reject(new Error("fetch failed", { cause: new Error("ECONNREFUSED") }));

    await expect(identity(fetchImpl, logger)).rejects.toThrow("Could not reach Jira");
  });

  it.each([
    [429, "Jira rate-limited the request (HTTP 429): try again later."],
    [503, "Jira is temporarily unavailable (HTTP 503): try again later."],
  ])("names HTTP %s once retries are exhausted", async (status, message) => {
    const fetchImpl = vi.fn<FetchLike>(async () => response(status, "busy"));
    await expect(fetchJiraIdentity({
      site: SITE, credentials: { email: EMAIL, token: TOKEN }, logger: capturingLogger().logger,
      fetchImpl, sleep: async () => undefined,
    })).rejects.toThrow(message);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("names the rate limit when the deadline ends the wait for a retry", async () => {
    vi.useFakeTimers();
    try {
      const pending = fetchJiraIdentity({
        site: SITE, credentials: { email: EMAIL, token: TOKEN }, logger: capturingLogger().logger,
        fetchImpl: async () => new Response("busy", { status: 429, headers: { "Retry-After": "45" } }),
      });
      const rejected = expect(pending).rejects.toThrow("Jira rate-limited the request (HTTP 429): try again in 1 minute.");
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("uses one deadline for a stalled body and clears it after the safe failure", async () => {
    vi.useFakeTimers();
    try {
      const { logger } = capturingLogger();
      const fetchImpl: FetchLike = async () => new Response(new ReadableStream());
      const pending = fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN }, logger, fetchImpl, sleep: async () => undefined });
      const rejected = expect(pending).rejects.toThrow("Could not reach Jira");
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("preserves a caller abort without leaving a deadline timer", async () => {
    vi.useFakeTimers();
    try {
      const { logger } = capturingLogger();
      const abort = new AbortController();
      const pending = fetchJiraIdentity({
        site: SITE, credentials: { email: EMAIL, token: TOKEN }, logger, signal: abort.signal,
        fetchImpl: (_url, init) => new Promise((_resolve, reject) => (init.signal as AbortSignal).addEventListener("abort", () => reject(abort.signal.reason), { once: true })),
      });
      const reason = new Error("caller cancelled");
      const rejected = expect(pending).rejects.toBe(reason);
      abort.abort(reason);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("keeps one deadline across a retry backoff and a later stalled body", async () => {
    vi.useFakeTimers();
    try {
      const { logger } = capturingLogger();
      let calls = 0;
      const fetchImpl: FetchLike = async () => {
        calls += 1;
        return calls === 1 ? response(500, "retry") : new Response(new ReadableStream());
      };
      const pending = fetchJiraIdentity({
        site: SITE, credentials: { email: EMAIL, token: TOKEN }, logger, fetchImpl, random: () => 0,
        sleep: () => new Promise((resolve) => setTimeout(resolve, 10_000)),
      });
      const rejected = expect(pending).rejects.toThrow("Could not reach Jira");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(20_000);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

it("does not retry the identity read after cancellation during backoff", async () => {
  const controller = new AbortController();
  const reason = new Error("dialog closed during backoff");
  const fetchImpl = vi.fn().mockResolvedValue(response(503, "unavailable"));
  await expect(fetchJiraIdentity({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
    logger: capturingLogger().logger, fetchImpl, signal: controller.signal, random: () => 0,
    sleep: async () => { controller.abort(reason); },
  })).rejects.toBe(reason);
  expect(fetchImpl).toHaveBeenCalledOnce();
});
