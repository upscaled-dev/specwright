import { expect, it, vi } from "vitest";
import { Logger } from "../utils/logger";
import { jiraBasicAuthHeader } from "../xray/jira-request";
import { ProjectRecords } from "./project-input";
import { ProjectSearch } from "./project-search";
import { ProjectSession, type BuildIndex } from "./project-session";
import project from "./example/project.json";

function pending<T = Response>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {resolve = done;});
  return { promise, resolve };
}

const inline: BuildIndex = async issues => {
  const index = new ProjectSearch(issues);
  return { search: async (query, page) => index.search(query, page), dispose() {} };
};

const selection = { project: "SHOP", timeZone: "UTC", from: "2026-01-01", until: "2026-12-31" };
const connection = { site: project.site, credentials: { email: "user@example.invalid", token: "private-value" }, logger: Logger.create() };
const rows = project.issues.map(({ id, key, ...fields }) => ({ id, key, fields: { updated: "2026-11-24T12:00:00.000Z", ...fields } }));
const first = { isLast: false, nextPageToken: "second", issues: rows.slice(0, 1) };
const last = { isLast: true, issues: rows.slice(1) };
const all = { isLast: true, issues: rows };

it("retains the signed-in email when it is part of returned issue wording", async () => {
  const [item] = rows;
  const row = { ...item, fields: { ...item!.fields, description: `Ask ${connection.credentials.email} about dispatch.` } };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...all, issues: [row] }));
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  try {
    await session.refresh();
    expect((await session.search("dispatch")).results[0]?.context?.text).toBe(row.fields.description);
    expect(JSON.stringify(session)).not.toContain(connection.credentials.email);
  } finally {session.dispose();}
});

it("reads only the requested project and dates, retains a complete search on interruption and drops obsolete terms on replacement", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(last));
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  expect(session.scope).toMatchObject({ ...selection, site: project.site, fields: ["summary", "description", "updated", "labels", "components"] });
  expect(fetchImpl).not.toHaveBeenCalled();
  await session.refresh();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [i, [url, options]] of fetchImpl.mock.calls.entries()) {
    expect(url).toBe("https://example.atlassian.net/rest/api/3/search/jql");
    expect(JSON.parse(String(options?.body))).toEqual({
      jql: 'project = "SHOP" AND updated >= "2026-01-01" AND updated < "2026-12-31" ORDER BY key ASC',
      fields: session.scope.fields, maxResults: 25, ...(i === 1 && { nextPageToken: "second" }),
    });
  }
  const report = await session.search("SHOP-143 AC2");
  expect(report.results[0]).toMatchObject({ criterion: { text: expect.stringContaining("original receipt") } });
  expect(report.scope).toMatchObject({ issues: 3, stale: false, refreshing: false });
  expect(JSON.stringify(report)).not.toMatch(/user@example|private-value|second/);
  for (const badPage of [first, { ...last, nextPageToken: "unexpected" }]) {
    fetchImpl.mockClear().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(badPage));
    await expect(session.refresh()).rejects.toMatchObject({ kind: "response", message: expect.stringMatching(/continuation/) });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await session.search("SHOP-143 AC2")).toMatchObject({ scope: { stale: true, capturedAt: report.scope.capturedAt }, total: 1 });
  }
  fetchImpl.mockResolvedValueOnce(Response.json({ isLast: true, issues: [rows[0]] }));
  await session.refresh();
  expect(await session.search("refund")).toMatchObject({ total: 0, scope: { stale: false, issues: 1 } });
});

it("handles cancellations and permission loss without exposing partial or previous account results", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(all));
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  await session.refresh();
  const request = pending();
  fetchImpl.mockReturnValueOnce(request.promise);
  const cancel = new AbortController();
  const refresh = session.refresh(cancel.signal);
  expect((await session.search("receipt")).scope.refreshing).toBe(true);
  await expect(session.refresh()).rejects.toThrow(/already/);
  cancel.abort();
  request.resolve(Response.json(last));
  await expect(refresh).rejects.toThrow();
  expect((await session.search("SHOP-142")).scope.stale).toBe(true);
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(session.refresh()).rejects.toThrow(/download failed/);
  await expect(session.search("receipt")).rejects.toThrow(/No complete/);
  await expect(session.refresh()).rejects.toThrow();

  const old = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  fetchImpl.mockResolvedValueOnce(Response.json(all));
  await old.refresh();
  const late = pending();
  fetchImpl.mockReturnValueOnce(late.promise);
  const switching = old.refresh();
  old.dispose();
  await expect(old.search("receipt")).rejects.toThrow(/No complete/);
  late.resolve(Response.json(all));
  await expect(switching).rejects.toThrow();
  await expect(old.search("receipt")).rejects.toThrow(/No complete/);
});

it("rejects invalid scope and oversized or incomplete reads before publishing an index", async () => {
  for (const patch of [{ project: 'SHOP" OR 1' }, { from: "2026-02-29" }, { until: "tomorrow" }, { until: selection.from }]) {
    expect(() => new ProjectSession(connection, { ...selection, ...patch })).toThrow();
  }
  const fetchImpl = vi.fn<typeof fetch>();
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  for (const page of [null, { isLast: true, issues: Array(26).fill(rows[0]) }, { ...first, nextPageToken: "x".repeat(4097) }]) {
    fetchImpl.mockResolvedValueOnce(Response.json(page));
    await expect(session.refresh()).rejects.toThrow(/Jira/);
    await expect(session.search("receipt")).rejects.toThrow();
  }
});

it("accepts a final page at the download limit and rejects a continuation there", async () => {
  let requested = 0;
  let complete = true;
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
    requested++;
    if (requested === 1000 && complete) {return Response.json(last);}
    const issues = requested === 1 ? first.issues : requested === 1000 ? [null] : [];
    return Response.json({ issues, nextPageToken: String(requested) });
  });
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  try {
    await session.refresh();
    expect(requested).toBe(1000);
    const report = await session.search("SHOP-143 AC2");
    expect(report.results[0]).toMatchObject({ criterion: { text: expect.stringContaining("original receipt") } });
    requested = 0;
    complete = false;
    await expect(session.refresh()).rejects.toMatchObject({ kind: "download-limit" });
    expect(requested).toBe(1000);
    expect(await session.search("SHOP-143 AC2")).toMatchObject({ scope: { capturedAt: report.scope.capturedAt, stale: true }, total: 1 });
  } finally {session.dispose();}
});

it("uses the Jira profile's calendar, accepts a continuation without isLast and stops on the first invalid row", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const session = new ProjectSession({ ...connection, fetchImpl }, { ...selection, timeZone: "Australia/Melbourne" }, inline);
  const row = rows[0]!;
  const page = (updated: unknown) => Response.json({ nextPageToken: "second", issues: [{ ...row, fields: { ...row.fields, updated } }] });
  fetchImpl.mockResolvedValueOnce(page("2025-12-31T13:00:00.000+0000")).mockResolvedValueOnce(Response.json(last));
  await session.refresh();
  expect((await session.search("SHOP-142")).scope.issues).toBe(3);
  for (const updated of [undefined, "2026-12-30T13:00:00Z", "2001-01-01T12:00:00Z",
    "user@example.invalid 2026-12-22 00:00:00Z", "2026-02-30T00:00:00Z"]) {
    fetchImpl.mockClear().mockResolvedValueOnce(page(updated));
    await expect(session.refresh()).rejects.toThrow(/revision/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await session.search("SHOP-142")).scope.stale).toBe(true);
  }
});

it("rejects corrupt or private text, counts actual bytes and clears the account on disconnect", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(all));
  const account = new AbortController();
  const session = new ProjectSession({ ...connection, fetchImpl, signal: account.signal }, selection, inline);
  await session.refresh();
  await expect(session.refresh(AbortSignal.abort())).rejects.toThrow();
  expect((await session.search("SHOP-142")).scope.stale).toBe(true);
  const bytes = Buffer.from(JSON.stringify(all));
  bytes[bytes.indexOf("payout")] = 255;
  fetchImpl.mockResolvedValueOnce(new Response(bytes));
  await expect(session.refresh()).rejects.toThrow(/download/);
  const description = { type: "doc", content: [{ type: "paragraph", content: [
    { type: "text", text: "private-" }, { type: "text", text: "value" },
  ] }] };
  const row = rows[0]!;
  fetchImpl.mockResolvedValueOnce(Response.json({ ...all, issues: [{ ...row, fields: { ...row.fields, description } }] }));
  await expect(session.refresh()).rejects.toThrow(/private connection/);
  const basic = jiraBasicAuthHeader(connection.credentials);
  fetchImpl.mockResolvedValueOnce(Response.json({ ...all, issues: [{ ...row, fields: { ...row.fields, labels: [basic] } }] }));
  await expect(session.refresh()).rejects.toThrow(/^A Jira field contains private connection data\.$/);
  expect(JSON.stringify(await session.search("SHOP-142"))).not.toContain(basic);
  let page = 0;
  fetchImpl.mockImplementation(async () => new Response(JSON.stringify({ issues: [], nextPageToken: String(++page) }).padEnd(250_000)));
  await expect(session.refresh()).rejects.toThrow(/limit/);
  expect(page).toBe(68);
  expect((await session.search("SHOP-142")).scope).toMatchObject({ stale: true, issues: 3 });
  expect(JSON.stringify(session)).not.toMatch(/private-value|user@example/);
  account.abort();
  await expect(session.search("SHOP-142")).rejects.toThrow(/No complete/);
  expect(JSON.stringify(session)).not.toMatch(/private-value|user@example/);
});

it("does not publish late worker results after replacement or cancellation during a rebuild", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(all));
  const ready = pending<void>();
  const release = pending<void>();
  const query = pending<void>();
  const disposal = vi.fn();
  let generation = 0;
  const build: BuildIndex = async (issues, signal) => {
    const index = await inline(issues, signal);
    const id = ++generation;
    if (id === 2) {
      ready.resolve();
      await release.promise;
    }
    return {
      dispose: () => disposal(id),
      search: async (text, page) => {
        if (id === 1) {await query.promise;}
        return index.search(text, page);
      },
    };
  };
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, build);
  expect(session.snapshot).toBeUndefined();
  await session.refresh();
  const first = session.snapshot;
  const cancel = new AbortController();
  const refresh = session.refresh(cancel.signal);
  await ready.promise;
  cancel.abort();
  release.resolve();
  await expect(refresh).rejects.toThrow(/interrupted/);
  expect(disposal.mock.calls).toEqual([[2]]);
  expect(session.snapshot).toMatchObject({ capturedAt: first?.capturedAt, stale: true });
  const late = session.search("SHOP-142");
  await session.refresh();
  query.resolve();
  await expect(late).rejects.toThrow(/changed/);
  expect(disposal.mock.calls).toEqual([[2], [1]]);
  expect((await session.search("SHOP-142 AC2")).total).toBe(1);
  expect(session.closed).toBe(false);
  session.dispose();
  expect(session.closed).toBe(true);
  expect(disposal.mock.calls).toEqual([[2], [1], [3]]);
});

it.each([401, 403])("drops the previous snapshot on HTTP %s without waiting for a refusal body", async status => {
  const cancel = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(all))
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status }));
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  await session.refresh();
  expect(session.snapshot?.issues).toBe(3);
  await expect(session.refresh()).rejects.toThrow(/download failed/);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(session.closed).toBe(true);
  expect(session.snapshot).toBeUndefined();
});

it("invalidates only the lost worker's snapshot and can rebuild the original scope", async () => {
  const workers: AbortController[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(all));
  const lost = vi.fn();
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, async (issues, signal) => {
    const controller = new AbortController();
    workers.push(controller);
    return { ...await inline(issues, signal), signal: controller.signal, dispose: () => controller.abort() };
  }, lost);
  await session.refresh();
  await session.refresh();
  expect(workers[0]?.signal.aborted).toBe(true);
  expect(lost).not.toHaveBeenCalled();
  workers[1]?.abort();
  expect(lost).toHaveBeenCalledTimes(1);
  expect(session.snapshot).toBeUndefined();
  expect(session.closed).toBe(false);
  await session.refresh();
  expect((await session.search("SHOP-142 AC1")).results[0]?.criterion?.id).toBe("AC-1");
  session.dispose();
  expect(lost).toHaveBeenCalledTimes(1);
});

it("records the capture time before the first Jira request", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T10:00:00.000Z") });
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
    vi.setSystemTime(new Date("2026-12-01T10:05:00.000Z"));
    return Response.json(all);
  });
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  try {
    await session.refresh();
    expect(session.snapshot?.capturedAt).toBe("2026-12-01T10:00:00.000Z");
  } finally {
    session.dispose();
    vi.useRealTimers();
  }
});

it("stops downloading at the page that passes the index term limit", async () => {
  const description = "a ".repeat(32_000);
  let page = 0;
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
    page++;
    const issues = [1, 2, 3].map(n => {
      const number = page * 3 + n;
      return { id: String(number), key: `SHOP-${number}`, fields: { summary: "Long", description, updated: "2026-11-24T12:00:00.000Z" } };
    });
    return Response.json(page === 20 ? { issues, isLast: true } : { issues, nextPageToken: String(page) });
  });
  const build = vi.fn(inline);
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, build);
  await expect(session.refresh()).rejects.toMatchObject({ kind: "term-limit", message: expect.stringContaining("index term limit") });
  expect(fetchImpl).toHaveBeenCalledTimes(11);
  expect(build).not.toHaveBeenCalled();
});

const cell = { type: "tableCell", attrs: { colspan: 1, rowspan: 1, colwidth: [140] }, content: [{ type: "paragraph", content: [{ type: "text", text: "paid on time" }] }] };
const table = (height: number, width: number) => ({ type: "doc", content: [{ type: "table", content: Array.from({ length: height }, () => (
  { type: "tableRow", content: Array.from({ length: width }, () => cell) })) }] });
const issueWith = (number: number, description: unknown) =>
  ({ id: String(number), key: `SHOP-${number}`, fields: { summary: "Order", description, updated: "2026-11-24T12:00:00.000Z" } });

it.each([
  ["one issue with a large table", [issueWith(1, table(400, 5))]],
  ["25 issues with a table each", Array.from({ length: 25 }, (_, i) => issueWith(i + 1, table(18, 4)))],
])("downloads a page over 256 KiB: %s", async (_, issues) => {
  const body = JSON.stringify({ isLast: true, issues });
  expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);
  const session = new ProjectSession({ ...connection, fetchImpl: async () => new Response(body) }, selection, inline);
  await session.refresh();
  expect(await session.search("paid")).toMatchObject({ total: issues.length, scope: { issues: issues.length, stale: false } });
});

// Produces bytes for as long as someone reads them.
function endless(status = 200) {
  const cancel = vi.fn();
  const sent = { bytes: 0 };
  const chunk = new Uint8Array(64 * 1024).fill(32);
  const body = new ReadableStream({ pull(controller) {sent.bytes += chunk.length; controller.enqueue(chunk);}, cancel });
  return { response: new Response(body, { status }), sent, cancel };
}

it.each([["first", []], ["second", [250_000]], ["third", [6_000_000, 4_000_000]]])(
  "stops reading at the download limit on the %s page and keeps the previous snapshot", async (_, sizes) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(all));
    const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
    await session.refresh();
    for (const [i, size] of sizes.entries()) {
      fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ issues: [], nextPageToken: String(i) }).padEnd(size)));
    }
    const { response, sent, cancel } = endless();
    fetchImpl.mockResolvedValueOnce(response);
    await expect(session.refresh()).rejects.toMatchObject({ kind: "download-limit" });
    const left = 16 * 1024 * 1024 - sizes.reduce((sum, size) => sum + size, 0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(sent.bytes).toBeGreaterThan(left);
    expect(sent.bytes).toBeLessThanOrEqual(left + 3 * 64 * 1024);
    expect(await session.search("SHOP-142")).toMatchObject({ total: 2, scope: { issues: 3, stale: true } });
  });

it.each([["first", []], ["second", [6_000_000]]])("accepts exactly the bytes left on the %s page and refuses one more", async (_, sizes) => {
  const fetchImpl = vi.fn<typeof fetch>();
  const session = new ProjectSession({ ...connection, fetchImpl }, selection, inline);
  const left = 16 * 1024 * 1024 - sizes.reduce((sum, size) => sum + size, 0);
  const respond = (bytes: number) => {
    for (const [i, size] of sizes.entries()) {
      fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ issues: [], nextPageToken: String(i) }).padEnd(size)));
    }
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify(all).padEnd(bytes)));
  };
  respond(left);
  await session.refresh();
  expect(session.snapshot).toMatchObject({ issues: 3, stale: false });
  respond(left + 1);
  await expect(session.refresh()).rejects.toMatchObject({ kind: "download-limit" });
  expect(session.snapshot).toMatchObject({ issues: 3, stale: true });
});

it("reads no more than 256 KiB of a refusal", async () => {
  const { response, sent, cancel } = endless(400);
  const session = new ProjectSession({ ...connection, fetchImpl: async () => response }, selection, inline);
  await expect(session.refresh()).rejects.toMatchObject({ kind: "refused" });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(sent.bytes).toBeLessThanOrEqual((256 + 3 * 64) * 1024);
});

it("lets a cancellation in between the issues of one page and rejects with its reason", async () => {
  const cancel = new AbortController();
  const reason = new Error("closed search panel");
  const read = ProjectRecords.prototype.add;
  const add = vi.spyOn(ProjectRecords.prototype, "add").mockImplementation(function (this: ProjectRecords, row) {
    setImmediate(() => cancel.abort(reason));
    return read.call(this, row);
  });
  try {
    const session = new ProjectSession({ ...connection, fetchImpl: async () => Response.json(all) }, selection, inline);
    await expect(session.refresh(cancel.signal)).rejects.toBe(reason);
    expect(add).toHaveBeenCalledTimes(1);
  } finally {add.mockRestore();}
});
