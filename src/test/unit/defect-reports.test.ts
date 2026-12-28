import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DEFECT_TEMPLATE, DefectHistory, defectText, type DefectRun } from "../../defects/defect-history";
import type { BatchSelection } from "../../traceability/contracts";
import { DefectReports } from "../../defects/defect-reports";
import { FeatureParser } from "../../parsers/feature-parser";
import { captureFileVersions, RunArtifactStore } from "../../traceability/run-artifact-store";
import { captureDefectFile, type DefectFile } from "../../defects/defect-evidence";
import { EVIDENCE_MAX_FILE_BYTES } from "../../traceability/evidence-resolution";
import { Logger } from "../../utils/logger";
import { DEFECT_TEXT_LIMIT } from "../../webview/defects-protocol";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import type { Memento } from "vscode";
import type { FetchLike } from "../../xray/jira-project-search";

const site = "acme.atlassian.net";
const credentials = { email: "tester@example.com", token: "test-token" };

async function historyWithFailure(root: string) {
  const logger = Logger.create();
  const backing = new Map<string, unknown>();
  const state = {
    get: (key: string) => backing.get(key),
    update: async (key: string, data: unknown) => {backing.set(key, structuredClone(data));},
    keys: () => [...backing.keys()],
  } as Memento;
  const history = new DefectHistory(state, FeatureParser.create(logger));
  const artifacts = new RunArtifactStore(state, logger, history);
  const log = path.join(root, "failure.log");
  const excluded = path.join(root, "excluded.log");
  await fs.writeFile(log, "The checkout request failed.");
  await fs.writeFile(excluded, "Should not be sent to Jira.");
  const detail = PlaywrightJsonParser.create(logger).parse(JSON.stringify({
    suites: [{ specs: [{
      title: "Complete checkout", file: path.join(root, "checkout.spec.ts"), tests: [{
        projectName: "Chromium", results: [{
          status: "failed", error: { message: "Checkout returned 409" },
          steps: [{ title: "Then the order confirmation is displayed" }],
          attachments: [{ path: log }, { path: excluded }],
        }],
      }],
    }] }],
  }));
  const handle = artifacts.beginBatch({ kind: "suite" });
  await artifacts.contributeShard(handle, {
    workingDir: root, command: "playwright test", success: false, exitCode: 1, details: detail,
    workspaceRoot: root, fileVersions: await captureFileVersions(detail, root),
  });
  const runId = artifacts.sealBatch(handle, "complete")!.id;
  await history.ready();
  const getFailure = (store = history) => store.list().find(({ id }) => id === runId)!.failures[0]!;
  const failure = getFailure();
  await history.editFailure(runId, failure.id, (current) => ({
    ...current,
    draft: { project: "shop", summary: "Checkout could not complete", skipped: [failure.evidence[1]!.id] },
  }));
  return { history, runId, getFailure, logger, state };
}

describe("Jira defect associations", () => {
  it.skipIf(process.platform === "win32")("reports upload-name rejections before constructing multipart evidence", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-filename-"));
    try {
      const { history, runId, getFailure, logger } = await historyWithFailure(root);
      const unsafe = await Promise.all(["quote\".log", "carriage\rreturn.log", "line\nfeed.log"].map(async (name) => {
        const file = path.join(root, name);
        await fs.writeFile(file, "Rejected multipart data");
        return (await captureDefectFile(file))!;
      }));
      await history.editFailure(runId, getFailure().id, (failure) => ({
        ...failure, draft: { ...failure.draft, added: unsafe },
      }));
      const payloads: string[] = [];
      const transport: FetchLike = async (url, init) => {
        if (url.endsWith("/issue")) {return Response.json({ key: "SHOP-1" }, { status: 201 });}
        if (url.endsWith("/attachment/meta")) {return Response.json({ enabled: true });}
        payloads.push(await new Response(init.body).text());
        return Response.json([{ id: "1", filename: "failure.log" }]);
      };
      const status = await new DefectReports(history).submit(
        { site, credentials, logger, signal: new AbortController().signal, fetchImpl: transport },
        { runId, failure: getFailure() }, "create", "",
      );
      expect(status.match(/Rename the file/g)).toHaveLength(3);
      expect(payloads).toHaveLength(1);
      expect(payloads[0]).toContain('filename="failure.log"');
      expect(payloads[0]).not.toContain("Rejected multipart data");
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("creates a Bug with an ADF draft, checkpoints its key, and retries only the chosen attachment after a refusal", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-jira-"));
    try {
      const { history, runId, getFailure, logger } = await historyWithFailure(root);
      await history.editFields([{ runId, failureId: getFailure().id, field: "project", value: "ab-cd" }]);
      const requests: string[] = [];
      const uploads: string[] = [];
      const fetchImpl: FetchLike = async (url, init) => {
        const endpoint = new URL(url).pathname;
        requests.push(`${init.method} ${endpoint}`);
        expect(new URL(url).hostname).toBe(site);
        expect(init.signal).toBeDefined();
        if (endpoint.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 10_000 });}
        if (endpoint.endsWith("/attachments")) {
          expect(getFailure().report).toMatchObject({ key: "AB-CD-42", kind: "created", attachmentInFlight: getFailure().evidence[0]?.id });
          uploads.push(await new Response(init.body).text());
          return uploads.length === 1 ? Response.json({}, { status: 403 })
            : Response.json([{ id: "121", filename: "failure.log" }]);
        }
        expect(init.redirect).toBe("error");
        expect(getFailure().report).toMatchObject({ site, kind: "creating" });
        expect(JSON.parse(String(init.body)) as unknown).toMatchObject({
          fields: { issuetype: { name: "Bug" }, project: { key: "AB-CD" }, summary: "Checkout could not complete",
            description: { type: "doc", version: 1, content: expect.arrayContaining([
              { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Expected result" }] },
              { type: "paragraph", content: [{ type: "text", text: "the order confirmation is displayed" }] },
              { type: "codeBlock", attrs: { language: "text" }, content: [{ type: "text", text: "Checkout returned 409" }] },
            ]) } },
        });
        return Response.json({ key: "AB-CD-42" }, { status: 201 });
      };
      const connection = { site, credentials, logger, signal: new AbortController().signal, fetchImpl };
      const reports = new DefectReports(history);
      const first = await reports.submit(connection, { runId, failure: getFailure() }, "create", "");
      expect(first).toContain("Created AB-CD-42.");
      expect(first).toContain("Retry remaining files");
      const second = await reports.submit(connection, { runId, failure: getFailure() }, "attach", "");
      expect(second).toContain("Uploaded 1 selected");
      expect(getFailure().report?.attached).toEqual([getFailure().evidence[0]?.id]);
      expect(requests.filter((request) => request === "POST /rest/api/3/issue")).toHaveLength(1);
      expect(uploads).toHaveLength(2);
      for (const payload of uploads) {
        expect(payload).toContain("The checkout request failed.");
        expect(payload).not.toContain("Should not be sent to Jira.");
      }
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("retains an ambiguous creation across history reload and can recover it by linking a verified issue", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-recovery-"));
    try {
      const { history, runId, getFailure, logger, state } = await historyWithFailure(root);
      const failedWrite = vi.fn<FetchLike>(async () => {throw new Error("connection reset");});
      const connection = { site, credentials, logger, signal: new AbortController().signal, fetchImpl: failedWrite };
      await expect(new DefectReports(history).submit(connection, { runId, failure: getFailure() }, "create", ""))
        .rejects.toThrow("Jira may have created this bug.");
      history.dispose();

      const restored = new DefectHistory(state, FeatureParser.create(logger));
      const reports = new DefectReports(restored);
      const before = getFailure(restored);
      expect(before.report).toMatchObject({ site, kind: "creating" });
      await expect(reports.submit(connection, { runId, failure: before }, "create", ""))
        .rejects.toThrow("Check the existing Jira association");
      expect(failedWrite).toHaveBeenCalledOnce();

      await restored.editFailure(runId, before.id, (failure) => ({
        ...failure, draft: { ...failure.draft, issue: "SHOP-42", skipped: failure.evidence.map(({ id }) => id) },
      }));
      const verify = vi.fn<FetchLike>(async () => Response.json({ key: "SHOP-42" }));
      await expect(reports.submit({ ...connection, fetchImpl: verify }, { runId, failure: getFailure(restored) }, "link", ""))
        .resolves.toBe("Linked SHOP-42.");
      expect(verify).toHaveBeenCalledExactlyOnceWith(
        `https://${site}/rest/api/3/issue/SHOP-42?fields=issuetype`, expect.objectContaining({ method: "GET", redirect: "error" }),
      );
      expect(getFailure(restored).report).toEqual({ site, key: "SHOP-42", kind: "linked" });
      restored.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // The shapes Node gives a fetch failure: a system error with its syscall, undici's own timeout without one, and
  // an aggregate for a host with several addresses, which copies the first inner code but no syscall.
  interface Fault { readonly code: string; readonly syscall?: string }
  const fault = (shape: Fault): Error => Object.assign(new Error("transport"), shape);
  const addresses = (...faults: Error[]): Error => Object.assign(new AggregateError(faults, ""), { code: "ECONNREFUSED" });
  const fetchFailure = (cause?: Error): Error => new TypeError("fetch failed", cause && { cause });
  const refused = fault({ code: "ECONNREFUSED", syscall: "connect" });
  const reset = fault({ code: "ECONNRESET", syscall: "read" });
  const NOTHING_CREATED = "Could not reach Jira, so nothing was created. Check your network connection and try again.";
  const failWith = (cause?: Error) => async (): Promise<Response> => {throw fetchFailure(cause);};

  it.each([
    ...[
      { code: "ENOTFOUND", syscall: "getaddrinfo" }, { code: "EAI_AGAIN", syscall: "getaddrinfo" },
      { code: "ECONNREFUSED", syscall: "connect" }, { code: "ENETUNREACH", syscall: "connect" },
      { code: "EHOSTUNREACH", syscall: "connect" }, { code: "UND_ERR_CONNECT_TIMEOUT" },
    ].map((shape): [string, FetchLike, string] => [`the connection fails with ${shape.code}`, failWith(fault(shape)), NOTHING_CREATED]),
    ["every address refuses the connection", failWith(addresses(refused, refused)), NOTHING_CREATED],
    ["Jira limits the rate", async () => new Response("", { status: 429, headers: { "Retry-After": "30" } }),
      "Jira refused the write because of rate limiting (HTTP 429): try again in 1 minute."],
  ] satisfies [string, FetchLike, string][])("releases the create and lets a second one through when %s", async (_label, refuse, message) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-not-sent-"));
    try {
      const { history, runId, getFailure, logger } = await historyWithFailure(root);
      await history.editFailure(runId, getFailure().id, (failure) => ({
        ...failure, draft: { ...failure.draft, skipped: failure.evidence.map(({ id }) => id) },
      }));
      const transport = vi.fn<FetchLike>(refuse);
      const connection = { site, credentials, logger, signal: new AbortController().signal, fetchImpl: transport };
      const reports = new DefectReports(history);
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "create", "")).rejects.toThrow(message);
      expect(transport).toHaveBeenCalledOnce();
      expect(getFailure().report).toBeUndefined();

      transport.mockImplementation(async () => Response.json({ key: "SHOP-7" }, { status: 201 }));
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "create", "")).resolves.toBe("Created SHOP-7.");
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  const passDeadline = (): void => {vi.advanceTimersByTime(20_000);};
  type Answer = (signal: AbortSignal, cancel: () => void) => Promise<Response>;
  it.each([
    ["the connection is reset", failWith(reset)],
    ["the operating system times out the connection", failWith(fault({ code: "ETIMEDOUT", syscall: "connect" }))],
    ["an open connection loses its route", failWith(fault({ code: "EHOSTUNREACH", syscall: "write" }))],
    ["a system code comes without its syscall", failWith(fault({ code: "EHOSTUNREACH" }))],
    ["only some addresses failed to connect", failWith(addresses(refused, reset))],
    ["an aggregate names no inner failure", failWith(addresses())],
    ["an inner aggregate hides a reset", failWith(addresses(refused, addresses(refused, reset)))],
    ["the failure code is unknown", failWith(fault({ code: "ERR_SOMETHING_ELSE", syscall: "connect" }))],
    ["the failure has no cause", failWith()],
    ["no answer arrives before the deadline", (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      passDeadline();
    })],
    ["a refused connection follows the deadline", async () => {passDeadline(); throw fetchFailure(refused);}],
    ["a failed lookup follows a cancellation", async (_signal, cancel) => {
      cancel();
      throw fetchFailure(fault({ code: "ENOTFOUND", syscall: "getaddrinfo" }));
    }],
    ["the answer breaks off after Jira has responded", async () => new Response(
      new ReadableStream({ pull: (body) => body.error(fetchFailure(refused)) }), { status: 201 })],
  ] satisfies [string, Answer][])("keeps the create locked when %s", async (_label, answer) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-maybe-sent-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { history, runId, getFailure, logger } = await historyWithFailure(root);
      const caller = new AbortController();
      const transport = vi.fn<FetchLike>((_url, init) => answer(init.signal!, () => caller.abort()));
      const connection = { site, credentials, logger, signal: caller.signal, fetchImpl: transport };
      const reports = new DefectReports(history);
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "create", ""))
        .rejects.toThrow("Jira may have created this bug.");
      expect(getFailure().report).toEqual({ site, kind: "creating" });
      await expect(reports.submit({ ...connection, signal: new AbortController().signal }, { runId, failure: getFailure() }, "create", ""))
        .rejects.toThrow("Check the existing Jira association");
      expect(transport).toHaveBeenCalledOnce();
      history.dispose();
    } finally {
      vi.useRealTimers();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("blocks an ambiguous attachment across reload while allowing undispatched files to upload", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-ambiguous-file-"));
    try {
      const { history, runId, getFailure, logger, state } = await historyWithFailure(root);
      const failureId = getFailure().id;
      await history.editFailure(runId, failureId, (failure) => ({
        ...failure, draft: { ...failure.draft, skipped: [], issue: "SHOP-9" },
      }));
      const sent: string[] = [];
      const transport: FetchLike = async (url, init) => {
        if (url.endsWith("?fields=issuetype")) {return Response.json({ key: "SHOP-9" });}
        if (url.endsWith("/attachment/meta")) {return Response.json({ enabled: true, uploadLimit: 10_000 });}
        const filename = /filename="([^"]+)"/.exec(await new Response(init.body).text())?.[1] ?? "";
        sent.push(filename);
        return filename === "failure.log" ? new Response(null, { status: 502 }) : Response.json([{ id: "2", filename }]);
      };
      const connection = { site, credentials, logger, signal: new AbortController().signal, fetchImpl: transport };
      await expect(new DefectReports(history).submit(connection, { runId, failure: getFailure() }, "link", ""))
        .resolves.toContain("failure.log upload outcome unknown");
      expect(sent).toEqual(["failure.log"]);
      history.dispose();

      const restored = new DefectHistory(state, FeatureParser.create(logger));
      const after = getFailure(restored);
      expect(after.report).toMatchObject({
        key: "SHOP-9", kind: "linked", uncertainAttachments: [after.evidence[0]?.id],
      });
      await expect(new DefectReports(restored).submit(connection, { runId, failure: after }, "attach", ""))
        .resolves.toContain("Uploaded 1 selected file");
      expect(sent).toEqual(["failure.log", "excluded.log"]);
      await expect(new DefectReports(restored).submit(connection, { runId, failure: getFailure(restored) }, "attach", ""))
        .resolves.toContain("Check Jira for files with unknown upload outcomes");
      expect(sent).toEqual(["failure.log", "excluded.log"]);
      restored.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves a rejected create draft, blocks a cross-site association, and handles changed files before attaching", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-refused-write-"));
    try {
      const { history, runId, getFailure, logger } = await historyWithFailure(root);
      const reports = new DefectReports(history);
      const transport = vi.fn<FetchLike>().mockResolvedValueOnce(Response.json({}, { status: 403 }))
        .mockResolvedValueOnce(Response.json({ key: "SHOP-33" }, { status: 201 }))
        .mockResolvedValueOnce(Response.json({ enabled: true }));
      const connection = { site, credentials, logger, signal: new AbortController().signal, fetchImpl: transport };
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "attach", ""))
        .rejects.toThrow("Create or link a Jira issue first");
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "link", ""))
        .rejects.toThrow("Enter an existing Jira issue key");
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "create", ""))
        .rejects.toThrow("Jira denied permission");
      expect(getFailure().report).toBeUndefined();
      expect(getFailure().draft?.summary).toBe("Checkout could not complete");
      await fs.writeFile(getFailure().evidence[0]!.file, "Changed by a more recent run.");
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "create", ""))
        .resolves.toContain("A selected file was unavailable");
      await expect(reports.submit({ ...connection, site: "other.atlassian.net" }, { runId, failure: getFailure() }, "attach", ""))
        .rejects.toThrow("Connect to acme.atlassian.net");
      await expect(reports.submit(connection, { runId, failure: getFailure() }, "link", ""))
        .rejects.toThrow("This failure already has a Jira issue");
      expect(transport.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        "/rest/api/3/issue", "/rest/api/3/issue", "/rest/api/3/attachment/meta",
      ]);
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reserves one create for concurrent requests and clears the reservation when cancelled before dispatch", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-two-creates-"));
    try {
      const { history, runId, getFailure, logger, state } = await historyWithFailure(root);
      const reports = new DefectReports(history);
      const failure = getFailure();
      const controller = new AbortController();
      const transport = vi.fn<FetchLike>().mockResolvedValue(Response.json({ key: "SHOP-90" }, { status: 201 }));
      const connection = { site, credentials, logger, signal: controller.signal, fetchImpl: transport };
      const update = state.update.bind(state);
      const persist = vi.spyOn(state, "update").mockImplementationOnce(async (key, data) => {
        await update(key, data);
        controller.abort();
      });
      await expect(reports.submit(connection, { runId, failure }, "create", "")).rejects.toMatchObject({ name: "AbortError" });
      expect(getFailure().report).toBeUndefined();
      expect(transport).not.toHaveBeenCalled();
      persist.mockRestore();

      await history.editFailure(runId, failure.id, (current) => ({
        ...current, draft: { ...current.draft, skipped: current.evidence.map(({ id }) => id) },
      }));
      const next = { ...connection, signal: new AbortController().signal };
      const target = { runId, failure: getFailure() };
      const concurrent = await Promise.allSettled([
        reports.submit(next, target, "create", ""),
        reports.submit(next, target, "create", ""),
      ]);
      expect(concurrent).toEqual([
        { status: "fulfilled", value: "Created SHOP-90." },
        { status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("already has") }) },
      ]);
      expect(transport).toHaveBeenCalledOnce();
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("holds a previously dispatched upload for verification and limits the remaining batch before transfer", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-file-budget-"));
    try {
      const { history, runId, getFailure, logger } = await historyWithFailure(root);
      const files: DefectFile[] = [];
      for (let index = 0; index < 6; index += 1) {
        const file = path.join(root, `trace-${index}.zip`);
        const handle = await fs.open(file, "w");
        try {await handle.truncate(EVIDENCE_MAX_FILE_BYTES);} finally {await handle.close();}
        files.push((await captureDefectFile(file))!);
      }
      const id = getFailure().id;
      await history.editFailure(runId, id, (failure) => ({
        ...failure, draft: { ...failure.draft, skipped: [], added: files },
        report: { kind: "created", site, key: "SHOP-42", attachmentInFlight: failure.evidence[0]!.id },
      }));
      const transport = vi.fn<FetchLike>();
      const reports = new DefectReports(history);
      await expect(reports.submit({ site, credentials, logger, signal: new AbortController().signal, fetchImpl: transport },
        { runId, failure: getFailure() }, "attach", "")).resolves.toContain("Select up to 25 MB");
      expect(getFailure().report).toMatchObject({ uncertainAttachments: [getFailure().evidence[0]?.id] });
      expect(getFailure().report?.attachmentInFlight).toBeUndefined();
      expect(transport).not.toHaveBeenCalled();
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Defects history", () => {
  const ref = { filePath: path.resolve("checkout.feature"), line: 8, name: "Pay by card", kind: "scenario" } as const;

  it("keeps a report partial if its only failures are interrupted or still have retries left", async () => {
    const state = { get: () => undefined, update: () => Promise.resolve() } as Pick<Memento, "get" | "update">;
    const history = new DefectHistory(state, FeatureParser.create(Logger.create()));
    history.begin(1);
    await history.addShard(1, {
      workingDir: path.dirname(ref.filePath), command: "playwright test", success: false, exitCode: 1,
      details: [
        { featurePath: ref.filePath, scenarioName: "Still retrying", status: "failed", finalAttempt: false },
        { featurePath: ref.filePath, scenarioName: "Interrupted", status: "failed", outcome: "interrupted" },
      ],
    });
    await history.seal(1, { id: "incomplete", createdAt: 1, results: [], shards: [], preflight: [],
      selection: { kind: "suite" }, state: "complete" });
    expect(history.list()[0]).toMatchObject({ status: "partial", count: 2, failures: [] });
    history.dispose();
  });

  it("keeps literal template tokens and caps repeated expansion at the description length", () => {
    const step = `Then ${"x".repeat(345)}`;
    const result = defectText({
      id: "failure", name: "Checkout", attempt: 1, outcome: "failed", error: "Declined",
      source: "", steps: Array.from({ length: 50 }, () => step), evidence: [],
    }, `{{literal}} ${"{{steps}}".repeat(2_600)}`);
    expect(result.description).toHaveLength(DEFECT_TEXT_LIMIT);
    expect(result.description).toMatch(/^\{\{literal\}\} 1\. Then xxx/);
    expect(result.description).toContain(`50. ${step}1. ${step}`);
  });

  it.each([
    [{ kind: "scenario", scenario: ref }, "Pay by card"],
    [{ kind: "folder", folderPath: path.resolve("checkout") }, "checkout"],
    [{ kind: "multi-select", scenarios: [ref] }, "Selected tests"],
    [{ kind: "all-mapped" }, "Mapped tests"],
    [{ kind: "suite" }, "Test suite"],
    [{ kind: "test-set", testSetKey: "PAY-1", scenarios: [ref] }, "PAY-1"],
    [{ kind: "tag-expression", expression: "@smoke and not @pending" }, "@smoke and not @pending"],
    [{ kind: "repository-folder", projectKey: "PAY", folderPath: "/Checkout", scenarios: [ref] }, "/Checkout"],
    [{ kind: "test-plan-derived", planKey: "PAY-9" }, "PAY-9"],
  ] satisfies Array<[BatchSelection, string]>)("records the source scope name for $kind runs", async (selection, name) => {
    const logger = Logger.create();
    const state = { get: () => undefined, update: () => Promise.resolve() } as Pick<Memento, "get" | "update">;
    const history = new DefectHistory(state, FeatureParser.create(logger));
    history.begin(1);
    await history.addShard(2, {
      workingDir: path.dirname(ref.filePath), command: "playwright test", success: false, exitCode: 1,
      details: [{ featurePath: ref.filePath, scenarioName: ref.name, status: "failed" }],
    });
    await history.seal(2, { id: "other", createdAt: 1, results: [], shards: [], preflight: [], selection, state: "complete" });
    expect(history.list()).toEqual([]);
    await history.seal(1, { id: "scope", createdAt: 1, results: [], shards: [], preflight: [], selection, state: "partial" });
    expect(history.list()[0]).toMatchObject({ name, status: "partial", count: 0 });
    history.dispose();
  });

  it("uses the final captured attempt and expands Then clauses without inventing missing expectations", async () => {
    const logger = Logger.create();
    const state = { get: () => undefined, update: () => Promise.resolve() } as Pick<Memento, "get" | "update">;
    const history = new DefectHistory(state, FeatureParser.create(logger), () => " QA ");
    history.begin(1);
    await history.addShard(1, {
      workingDir: path.dirname(ref.filePath), command: "playwright test", success: false, exitCode: 1,
      details: [
        { featurePath: ref.filePath, scenarioName: "Example #1", outlineName: "Pay with <card>", status: "failed", outcome: "timed-out" },
        { featurePath: ref.filePath, scenarioName: "Example #2", status: "failed", finalAttempt: false },
        { featurePath: ref.filePath, scenarioName: "Example #3", status: "failed", outcome: "interrupted" },
        { featurePath: ref.filePath, scenarioName: "Example #4", status: "failed", errorStack: "Error: Unexpected charge", steps: [
          { title: "Then the receipt appears", status: "passed" },
          { title: "And the card is charged once", status: "failed" },
          { title: "When I cancel", status: "passed" },
          { title: "But the order is retained", status: "passed" },
        ] },
      ],
    });
    await history.seal(1, { id: "examples", createdAt: 1, results: [], shards: [], preflight: [],
      selection: { kind: "scenario", scenario: ref }, state: "complete" });
    const [timeout, charged] = history.list()[0]!.failures;
    expect(history.list()[0]!.failures).toHaveLength(2);
    expect(timeout).toMatchObject({ name: "Pay with <card> (Example #1)", error: "The test timed out.", environment: "QA" });
    expect(defectText(timeout!, history.template).description).toContain("Describe the expected result.");
    expect(defectText(charged!, "{{expected}} / {{actual}} / {{missing}}")).toEqual({
      summary: "Example #4",
      description: "the receipt appears\nthe card is charged once / Error: Unexpected charge / {{missing}}",
    });
    await history.setTemplate("{{actual}}");
    expect(history.template).toBe("{{actual}}");
    await history.setTemplate(" ");
    expect(history.template).toBe(DEFAULT_DEFECT_TEMPLATE);
    await expect(history.pin("missing")).rejects.toThrow("This run is no longer in Defects");
    await expect(history.editFailure("examples", "missing", (failure) => failure)).rejects.toThrow("This failure is no longer in Defects");
    history.dispose();
  });

  it("bounds feature reads per shard, preserves report steps beyond that limit, and counts excess failures", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-capture-limits-"));
    try {
      const logger = Logger.create();
      const state = { get: () => undefined, update: () => Promise.resolve() } as Pick<Memento, "get" | "update">;
      const history = new DefectHistory(state, FeatureParser.create(logger));
      const details = await Promise.all(Array.from({ length: 101 }, async (_, index) => {
        const featurePath = path.join(root, `checkout-${index}.feature`);
        await fs.writeFile(featurePath, "Feature: Checkout\n  Scenario: Pay by card\n    Then the order is confirmed\n");
        return {
          featurePath, scenarioName: `Checkout ${index}`, lineNumber: 2, status: "failed" as const,
          steps: [{ title: "Given a card", status: "failed" as const }], errorMessage: "Failed",
        };
      }));
      const oversized = path.join(root, "long.feature");
      const outline = path.join(root, "examples.feature");
      await fs.writeFile(oversized, Buffer.alloc(257 * 1024));
      await fs.writeFile(outline, "Feature: Checkout\n  Scenario Outline: Pay by card\n    Given I enter <card>\n    Examples:\n      | card |\n      | debit |\n");
      history.begin(1);
      const shard = { workingDir: root, command: "playwright test", success: false, exitCode: 1, workspaceRoot: root };
      await history.addShard(1, { ...shard, details, fileVersions: await captureFileVersions(details, root) });
      const extended = [
        { featurePath: oversized, scenarioName: "Long feature", lineNumber: 2, status: "failed" as const,
          finalAttachmentPaths: [path.join(root, "unknown.png")], errorMessage: "Failed" },
        { featurePath: outline, scenarioName: "Example #1", outlineName: "Pay by card", lineNumber: 6,
          status: "failed" as const, errorMessage: "Card declined" },
        ...Array.from({ length: 50 }, (_, index) => ({
          featurePath: path.join(root, "generated.spec.ts"), scenarioName: `Extra failure ${index}`,
          status: "failed" as const, errorMessage: "x".repeat(6_000),
        })),
      ];
      await history.addShard(1, { ...shard, details: extended, fileVersions: await captureFileVersions(extended, root) });
      await history.seal(1, { id: "limits", createdAt: 1, results: [], shards: [], preflight: [],
        selection: { kind: "suite" }, state: "complete" });
      const run = history.list()[0]!;
      expect(run.failures[0]?.steps).toEqual(["Then the order is confirmed"]);
      expect(run.failures[100]?.steps).toEqual(["Given a card"]);
      expect(run.failures[101]).toMatchObject({ name: "Long feature", evidence: [] });
      expect(run.failures[102]?.name).toContain("card: debit");
      expect(run.omitted).toBeGreaterThan(1);
      expect(run.failures.length + run.omitted).toBe(153);
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("admits a new failure when all 30 runs have edited drafts and retains the oldest unresolved upload", async () => {
    const logger = Logger.create();
    const state = { get: () => undefined, update: () => Promise.resolve() } as Pick<Memento, "get" | "update">;
    const history = new DefectHistory(state, FeatureParser.create(logger));
    const file = path.resolve("checkout.feature");
    const record = async (index: number): Promise<void> => {
      const id = `run-${index}`;
      history.begin(index);
      await history.addShard(index, {
        workingDir: path.dirname(file), command: "playwright test", success: false, exitCode: 1,
        details: [{ featurePath: file, scenarioName: `Recorded failure ${index}`, status: "failed" }],
      });
      await history.seal(index, {
        id, createdAt: index, results: [], shards: [], preflight: [], selection: { kind: "suite" }, state: "complete",
      });
      if (index < 30) {
        const failure = history.list().find((run) => run.id === id)!.failures[0]!;
        await history.editFields([{ runId: id, failureId: failure.id, field: "summary", value: `Draft ${index}` }]);
        if (index === 0) {
          await history.editFailure(id, failure.id, (current) => ({
            ...current, report: { site, key: "SHOP-42", kind: "created", uncertainAttachments: ["pending"] },
          }));
        }
      }
    };
    for (let index = 0; index < 31; index += 1) {await record(index);}
    expect(history.list()).toHaveLength(30);
    expect(history.list()[0]?.failures[0]?.name).toBe("Recorded failure 30");
    expect(history.list().some(({ id }) => id === "run-1")).toBe(false);
    expect(history.list().find(({ id }) => id === "run-0")?.failures[0]?.report?.uncertainAttachments).toEqual(["pending"]);
    expect(history.retentionNotice).toBe("draft-cleaned");

    for (const run of history.list().slice(0, 8)) {await history.pin(run.id);}
    const ninth = history.list()[8]!;
    await expect(history.pin(ninth.id)).rejects.toThrow("up to 8 runs");
    await history.pin(history.list()[0]!.id);
    await history.pin(ninth.id);

    for (const run of history.list()) {
      await history.editFailure(run.id, run.failures[0]!.id, (failure) => ({
        ...failure, report: { kind: "creating", site },
      }));
    }
    await record(31);
    expect(history.list()).toHaveLength(30);
    expect(history.list().some(({ id }) => id === "run-31")).toBe(false);
    expect(history.retentionNotice).toBe("full");
    await history.remove(["run-2"]);
    await record(32);
    expect(history.list()[0]?.id).toBe("run-32");
    expect(history.retentionNotice).toBeUndefined();
    history.dispose();
  });

  it("publishes the changed run set when saving drafts evicts an older run", async () => {
    const runs: DefectRun[] = Array.from({ length: 16 }, (_, index) => ({
      id: `run-${index}`, name: `Run ${index}`, createdAt: 16 - index, count: 42, omitted: 0, pinned: false, status: "failed",
      failures: Array.from({ length: 42 }, (_, failure) => ({
        id: `failure-${failure}`, name: "Pay with Visa", source: "checkout.feature", attempt: 1,
        outcome: "failed", error: "x".repeat(6_000), evidence: [], steps: [],
      })),
    }));
    const state = { get: () => ({ runs }), update: () => Promise.resolve() } as Pick<Memento, "get" | "update">;
    const history = new DefectHistory(state, FeatureParser.create(Logger.create()));
    const evidence = vi.fn(() => history.list().map(({ id }) => id));
    history.onDidChangeRunEvidence(evidence);
    try {
      await history.editFields(runs[0]!.failures.slice(0, 5).map(({ id }) => ({
        runId: "run-0", failureId: id, field: "description", value: "x".repeat(DEFECT_TEXT_LIMIT),
      })));
      expect(history.list().map(({ id }) => id)).toEqual(runs.slice(0, -1).map(({ id }) => id));
      expect(evidence).toHaveReturnedWith(runs.slice(0, -1).map(({ id }) => id));
    } finally {
      history.dispose();
    }
  });

  it("protects pinned failures and keeps per-run cleanup separate from publish artifacts and evidence", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-retention-"));
    try {
      const { history, runId, getFailure, logger, state } = await historyWithFailure(root);
      const artifacts = new RunArtifactStore(state, logger, history);
      const failure = getFailure();
      await history.pin(runId);
      const record = async (cancelled = false): Promise<string> => {
        const handle = artifacts.beginBatch({ kind: "suite" });
        await artifacts.contributeShard(handle, {
          workingDir: root, command: "playwright test", success: !cancelled, exitCode: cancelled ? 1 : 0,
          details: [{ featurePath: path.join(root, "checkout.feature"), scenarioName: "Submit payment",
            status: cancelled ? "failed" : "passed" }],
        });
        const result = artifacts.sealBatch(handle, cancelled ? "cancelled" : "complete")!;
        await history.ready();
        return result.id;
      };
      const firstPassed = await record();
      for (let run = 0; run < 29; run += 1) {await record();}
      const cancelled = await record(true);
      expect(history.list()).toHaveLength(30);
      expect(history.list().find(({ id }) => id === cancelled)).toMatchObject({ status: "cancelled", failures: [] });
      expect(history.list().some(({ id }) => id === firstPassed)).toBe(false);
      expect(getFailure().draft?.summary).toBe("Checkout could not complete");
      expect(new DefectHistory(state, FeatureParser.create(logger)).list().find(({ id }) => id === runId)?.pinned).toBe(true);

      await history.remove([runId]);
      expect(history.list().some(({ id }) => id === runId)).toBe(false);
      await history.remove([cancelled]);
      expect(artifacts.list().some(({ id }) => id === cancelled)).toBe(true);
      expect(await fs.readFile(failure.evidence[0]!.file, "utf8")).toBe("The checkout request failed.");
      history.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("tracking registration receipts", () => {
  it("checks the saved issue identity, retries labels alone and preserves another contributor's labels", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-labels-"));
    try {
      const { history, runId, getFailure, logger, state } = await historyWithFailure(root);
      const failure = getFailure();
      await history.editFailure(runId, failure.id, (current) => ({
        ...current, teamCase: { suite: "checkout", identity: { id: "pay-card", example: "visa" } },
      }));
      const labels = ["payments"];
      const issue = { id: "81234", key: "SHOP-48", fields: { summary: "Checkout failed", labels } };
      let allowed = false;
      const actions: string[] = [];
      const fetchImpl: FetchLike = async (url, init) => {
        const route = new URL(url).pathname;
        actions.push(`${init.method} ${route}`);
        if (route === "/rest/api/3/issue") {return Response.json({ id: issue.id, key: issue.key }, { status: 201 });}
        expect(route).toBe("/rest/api/3/issue/81234");
        expect(getFailure().report).toMatchObject({ id: issue.id, key: "SHOP-48", tracking: { pending: true } });
        if (init.method === "PUT") {
          if (!allowed) {return new Response(null, { status: 403 });}
          const { update } = JSON.parse(String(init.body)) as { update: { labels: Array<{ add: string }> } };
          labels.push(...update.labels.map(({ add }) => add));
          return new Response(null, { status: 204 });
        }
        return Response.json(issue);
      };
      const connection = { site, credentials, logger, signal: new AbortController().signal, fetchImpl };
      const scope = { suite: "checkout", projects: ["SHOP"] };
      const first = await new DefectReports(history).submit(connection, { runId, failure: getFailure() }, "create", "", scope);
      expect(first).toContain("Created SHOP-48 · Tracking pending. Jira denied permission");
      expect(labels).toEqual(["payments"]);
      history.dispose();

      allowed = true;
      labels.push("triage");
      issue.key = "SHOP-49";
      const restored = new DefectHistory(state, FeatureParser.create(logger));
      await expect(new DefectReports(restored).submit(connection, { runId, failure: getFailure(restored) }, "share", "", scope))
        .resolves.toBe("Tracking confirmed for SHOP-49.");
      expect(getFailure(restored).report).toMatchObject({ key: "SHOP-49", id: issue.id, tracking: { pending: false } });
      expect(labels).toEqual(["payments", "triage", "sw-checkout", "sw1.checkout.pay-card", "sw1.checkout.pay-card.visa"]);
      expect(actions.filter((action) => action === "POST /rest/api/3/issue")).toHaveLength(1);
      expect(actions.filter((action) => action.startsWith("PUT"))).toHaveLength(2);
      expect(actions.some((action) => action.includes("attachment"))).toBe(false);
      restored.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

it("shares a legacy association by its verified key and rejects a project outside the team scope", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-legacy-"));
  try {
    const { history, runId, getFailure, logger, state } = await historyWithFailure(root);
    const id = getFailure().id;
    const reports = new DefectReports(history);
    const scope = { suite: "checkout", projects: ["SHOP"] };
    const calls: string[] = [];
    let labels: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const route = new URL(url).pathname;
      calls.push(`${init.method} ${route}`);
      if (init.method === "PUT") {
        const { update } = JSON.parse(String(init.body)) as { update: { labels: { add: string }[] } };
        labels = update.labels.map(({ add }) => add);
        return new Response(null, { status: 204 });
      }
      return Response.json({ key: "SHOP-48", id: "81234", fields: { labels } });
    };
    const connection = { site, credentials, logger, fetchImpl, signal: new AbortController().signal };
    await history.editFailure(runId, id, (failure) => ({ ...failure, report: { site, key: "OTHER-4", kind: "linked" } }));
    await expect(reports.submit(connection, { runId, failure: getFailure() }, "share", "", scope))
      .rejects.toThrow("outside the configured tracking projects");
    expect(calls).toEqual([]);
    for (const legacyId of ["0", "01", "../wrong"]) {
      const report = { site, key: "SHOP-48", id: legacyId, kind: "linked" as const };
      await history.editFailure(runId, id, (failure) => ({ ...failure, report }));
      const restored = new DefectHistory(state, FeatureParser.create(logger));
      try {
        for (const action of ["share", "attach"] as const) {
          await expect(new DefectReports(restored).submit(connection, { runId, failure: getFailure(restored) }, action, "", scope))
            .rejects.toThrow("Open the saved issue in Jira");
        }
        expect(getFailure(restored).report).toEqual(report);
        expect(calls).toEqual([]);
      } finally {
        restored.dispose();
      }
    }
    await history.editFailure(runId, id, (failure) => ({ ...failure, report: { site, key: "SHOP-48", kind: "linked" } }));
    await expect(reports.submit(connection, { runId, failure: getFailure() }, "share", "", scope))
      .resolves.toBe("Tracking confirmed for SHOP-48.");
    expect(calls).toEqual(["GET /rest/api/3/issue/SHOP-48", "PUT /rest/api/3/issue/81234", "GET /rest/api/3/issue/81234"]);
    expect(labels).toEqual(["sw-checkout"]);
    expect(getFailure().report).toMatchObject({ id: "81234", kind: "linked", tracking: { pending: false } });
    history.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("requires the selected immutable issue identity and project before sharing a contribution", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defects-contribution-"));
  try {
    const { history, runId, getFailure, logger } = await historyWithFailure(root);
    const reports = new DefectReports(history);
    const scope = { suite: "checkout", projects: ["SHOP"] };
    const fetchImpl = vi.fn<FetchLike>().mockResolvedValueOnce(Response.json({ key: "SHOP-33", id: "412" }))
      .mockResolvedValueOnce(Response.json({ key: "OTHER-8", id: "836" }))
      .mockResolvedValueOnce(Response.json({ key: "SHOP-33", id: "836" }))
      .mockResolvedValueOnce(Response.json({ key: "SHOP-33", id: "836", fields: { labels: [] } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const connection = { site, credentials, logger, fetchImpl, signal: new AbortController().signal };
    const target = { runId, failure: getFailure(), issue: "SHOP-33", issueId: "836" };
    await expect(reports.submit(connection, target, "contribute", "", scope))
      .rejects.toThrow("Jira did not confirm the selected issue");
    expect(getFailure().report).toBeUndefined();
    await expect(reports.submit(connection, target, "contribute", "", scope))
      .rejects.toThrow("outside the configured tracking projects");
    expect(getFailure().report).toBeUndefined();
    await expect(reports.submit(connection, target, "contribute", "", scope))
      .resolves.toContain("Linked SHOP-33 · Tracking pending.");
    expect(getFailure().report).toMatchObject({ id: "836", kind: "linked", tracking: { pending: true } });
    expect(fetchImpl.mock.calls.map(([url, { method }]) => [new URL(url).pathname, method])).toEqual([
      ["/rest/api/3/issue/836", "GET"], ["/rest/api/3/issue/836", "GET"], ["/rest/api/3/issue/836", "GET"],
      ["/rest/api/3/issue/836", "GET"], ["/rest/api/3/issue/836", "PUT"],
    ]);
    history.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
