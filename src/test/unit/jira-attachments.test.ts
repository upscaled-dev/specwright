import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, vi } from "vitest";
import * as vscode from "vscode";
import { Logger, LogLevel } from "../../utils/logger";
import { FetchLike } from "../../xray/jira-project-search";
import {
  attachmentUploadLimit,
  fetchJiraAttachmentMeta,
  uploadJiraAttachments,
} from "../../xray/jira-attachments";
import { EVIDENCE_MAX_FILE_BYTES } from "../../traceability/evidence-resolution";
import { formatAttachmentSize, JIRA_ATTACHMENT_MAX_BYTES } from "../../webview/jira-attachment-policy";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { AttachmentSnapshotError, AttachmentSpool, type AttachmentSnapshot } from "../../traceability/attachment-spool";
import { PublishLedger } from "../../traceability/publish-ledger";
import { retryPendingAttachments } from "../../traceability/publish-flow";

const EMAIL = "me@example.com";
const TOKEN = "jira-api-token-must-never-be-logged";
const SITE = "acme.atlassian.net";

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const channel = {
    name: "test",
    append: () => undefined,
    appendLine: (line: string): void => {
      lines.push(line);
    },
    replace: () => undefined,
    clear: () => undefined,
    show: () => undefined,
    hide: () => undefined,
    dispose: () => undefined,
  } as unknown as vscode.OutputChannel;
  return { logger: Logger.create(channel, LogLevel.DEBUG), lines };
}

function response(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

type TestUploadDeps = Omit<Partial<Parameters<typeof uploadJiraAttachments>[0]>, "files" | "spool"> & {
  readonly files?: readonly string[];
  readonly readSnapshot?: ((path: string) => Buffer) | undefined;
};

interface TestUploadResult {
  readonly uploaded: readonly string[];
  readonly failed: readonly string[];
  readonly cancelled: readonly string[];
  readonly unknown?: { readonly name: string; readonly operationId: string; readonly undispatched: readonly string[] };
  readonly unrecoverable?: readonly { readonly name: string; readonly reason: string }[];
}

const upload = async ({ files, readSnapshot, ...over }: TestUploadDeps): Promise<TestUploadResult> => {
  const paths = files ?? ["/ws/report.zip"];
  const snapshots = paths.map((file, index): AttachmentSnapshot => ({
    ref: `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
    name: file.split(/[\\/]/).at(-1) ?? file,
    size: 5,
    sha256: "a".repeat(64),
    createdAt: 1,
  }));
  const pathsByRef = new Map(snapshots.map((snapshot, index) => [snapshot.ref, paths[index]!]));
  const spool = {
    openSnapshot: (snapshot: AttachmentSnapshot) => {
      const bytes = readSnapshot?.(pathsByRef.get(snapshot.ref)!) ?? Buffer.from("bytes");
      return Promise.resolve({
        async *chunks() {yield bytes;},
        close: () => Promise.resolve(),
      });
    },
    discard: () => 1,
  } as unknown as AttachmentSpool;
  const result = await uploadJiraAttachments({
    site: SITE,
    credentials: { email: EMAIL, token: TOKEN },
    issueKey: "XNP-9",
    files: snapshots,
    logger: capturingLogger().logger,
    spool,
    sleep: () => Promise.resolve(),
    random: () => 0,
    ...over,
  });
  const toPaths = (items: readonly AttachmentSnapshot[]): string[] => items.map((item) => pathsByRef.get(item.ref)!);
  const { unknown } = result;
  return {
    uploaded: toPaths(result.uploaded), failed: toPaths(result.failed), cancelled: toPaths(result.cancelled),
    ...(unknown === undefined ? {} : {
      unknown: { name: unknown.file.name, operationId: unknown.operationId, undispatched: toPaths(unknown.undispatched) },
    }),
    ...(result.unrecoverable === undefined ? {} : {
      unrecoverable: result.unrecoverable.map(({ file, reason }) => ({ name: file.name, reason })),
    }),
  };
};

describe("uploadJiraAttachments", () => {
  it.each([
    { body: {} }, { body: [null] }, { body: [{}] }, { body: [{ id: " " }] }, { body: [{ id: 42, filename: "other.zip" }] },
    { body: [{ id: 42, size: 6 }] }, { body: [{ id: 42, note: "a".repeat(65536) }] }, { body: '[{"id":42' },
  ])("retains an uncertain write for an invalid attachment response %#", async ({ body }) => {
    const fetchImpl = vi.fn(() => Promise.resolve(response(200, body)));
    const result = await upload({ fetchImpl });
    expect(result.unknown?.name).toBe("report.zip");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("never restores a confirmed file after a local persistence failure", async () => {
    const restore = vi.fn();
    const reserveRetry = () => Promise.resolve({ restore, confirm: () => Promise.reject(new Error("storage failed")),
      uncertain: vi.fn(), unrecoverable: vi.fn() });
    const fetchImpl = vi.fn(() => Promise.resolve(response(200, [{ id: 42, filename: "report.zip", size: 5 }])));
    const result = await upload({ reserveRetry, fetchImpl });
    expect(result.unknown?.name).toBe("report.zip");
    expect(restore).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("uploads the original name and bytes of a report larger than 25 MiB when Jira allows it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-attachment-upload-"));
    try {
      const name = "report suite – browser.zip";
      const source = path.join(root, name);
      const content = Buffer.alloc(25 * 1024 * 1024 + 1, 0xc9);
      content.write("PK\u0003\u0004");
      fs.writeFileSync(source, content);
      const logger = capturingLogger().logger;
      const spool = new AttachmentSpool(root, logger, Date.now, { noFollowFlag: process.platform === "win32" ? fs.constants.UV_FS_O_FILEMAP : fs.constants.O_NOFOLLOW });
      const meta = { enabled: true, uploadLimit: 100 * 1024 * 1024 };
      const files = await spool.seal([source], attachmentUploadLimit(meta));
      fs.writeFileSync(source, "changed after confirmation");
      let received: File | undefined;
      const result = await uploadJiraAttachments({
        site: SITE, credentials: { email: EMAIL, token: TOKEN }, issueKey: "XNP-9", files, logger, spool, meta,
        fetchImpl: async (_url, init) => {
          const headers = new Headers(init.headers);
          const body = await new Response(init.body).arrayBuffer();
          expect(Number(headers.get("Content-Length"))).toBe(body.byteLength);
          const form = await new Response(body, { headers }).formData();
          received = form.get("file") as File;
          return response(200, [{ id: "1", filename: name, size: content.length }]);
        },
      });
      expect(result).toEqual({ uploaded: files, failed: [], cancelled: [], blocked: [] });
      expect(received?.name).toBe(name);
      expect(Buffer.from(await received!.arrayBuffer()).equals(content)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a snapshot pending when the spool is temporarily unavailable", async () => {
    const file: AttachmentSnapshot = { ref: "unavailable", name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1 };
    const fetchImpl = vi.fn<FetchLike>();
    const result = await uploadJiraAttachments({ site: SITE, credentials: { email: EMAIL, token: TOKEN },
      issueKey: "XNP-9", files: [file], logger: capturingLogger().logger, fetchImpl,
    });
    expect(result).toMatchObject({ uploaded: [], failed: [file], cancelled: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps transient local access failures pending without reserving or discarding", async () => {
    const file: AttachmentSnapshot = { ref: "00000000-0000-4000-8000-000000000000", name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1 };
    const access = Object.assign(new Error("temporarily unavailable"), { code: "EACCES" });
    const reserveRetry = vi.fn();
    const discard = vi.fn();
    const result = await uploadJiraAttachments({
      site: SITE, credentials: { email: EMAIL, token: TOKEN }, issueKey: "XNP-9", files: [file], logger: capturingLogger().logger,
      spool: { openSnapshot: () => Promise.reject(access), discard } as unknown as AttachmentSpool,
      reserveRetry,
    });
    expect(result).toMatchObject({ failed: [file], cancelled: [] });
    expect(reserveRetry).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });

  it("discards only a missing or corrupt local copy with direct-Jira recovery guidance", async () => {
    const file: AttachmentSnapshot = { ref: "00000000-0000-4000-8000-000000000000", name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1 };
    const unrecoverable = vi.fn(async () => undefined);
    const discard = vi.fn();
    const result = await uploadJiraAttachments({
      site: SITE, credentials: { email: EMAIL, token: TOKEN }, issueKey: "XNP-9", files: [file], logger: capturingLogger().logger,
      spool: { openSnapshot: () => Promise.reject(new AttachmentSnapshotError("changed")), discard } as unknown as AttachmentSpool,
      reserveRetry: async () => ({ restore: async () => undefined, confirm: async () => undefined, unrecoverable, uncertain: async () => undefined }),
    });
    expect(result.unrecoverable).toEqual([{ file, reason: "Local copy missing or corrupt. Attach the original file directly in Jira." }]);
    expect(unrecoverable).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledWith([file]);
  });

  it("keeps the durable ledger pending during verification and marks it in flight only at dispatch", async () => {
    const file: AttachmentSnapshot = { ref: "00000000-0000-4000-8000-000000000000", name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1 };
    const stored = new Map<string, unknown>();
    const memento = {
      get: <T>(key: string) => stored.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {stored.set(key, value);},
    } as unknown as vscode.Memento;
    const ledger = new PublishLedger(memento, capturingLogger().logger);
    await ledger.record({ artifactId: "run-1", executionRef: "XNP-9", site: SITE, account: "client", publishedAt: 1,
      publicationId: "publish-1", pendingAttachments: [file] });
    let releaseVerification!: () => void;
    const verification = new Promise<void>((resolve) => {releaseVerification = resolve;});
    let releaseResponse!: () => void;
    const responseReady = new Promise<void>((resolve) => {releaseResponse = resolve;});
    let dispatchStarted!: () => void;
    const dispatch = new Promise<void>((resolve) => {dispatchStarted = resolve;});
    const uploadPromise = uploadJiraAttachments({
      site: SITE, credentials: { email: EMAIL, token: TOKEN }, issueKey: "XNP-9", files: [file], logger: capturingLogger().logger,
      spool: {
        openSnapshot: async () => {
          await verification;
          return { async *chunks() {yield Buffer.from("bytes");}, close: async () => undefined };
        },
        discard: () => 1,
      } as unknown as AttachmentSpool,
      reserveRetry: (snapshot) => ledger.reservePendingAttachment("run-1", SITE, "publish-1", snapshot.ref),
      fetchImpl: async () => {
        dispatchStarted();
        await responseReady;
        return response(200, [{ id: "1", filename: "report.zip", size: 5 }]);
      },
    });

    await Promise.resolve();
    expect(new PublishLedger(memento, capturingLogger().logger).findPublication("run-1", SITE, "publish-1")?.pendingAttachments).toEqual([file]);
    releaseVerification();
    await dispatch;
    expect(ledger.findPublication("run-1", SITE, "publish-1")).toMatchObject({ pendingAttachments: [], inFlightAttachments: [file] });
    releaseResponse();
    await expect(uploadPromise).resolves.toMatchObject({ uploaded: [file] });
  });

  it("cancels the current and remaining files when cancellation arrives while reading a snapshot", async () => {
    const abort = new AbortController();
    const fetchImpl = vi.fn<FetchLike>();
    const result = await upload({ files: ["/ws/first.zip", "/ws/second.zip"], fetchImpl, signal: abort.signal,
      readSnapshot: () => { abort.abort(); return Buffer.from("bytes"); },
    });
    expect(result).toEqual({ uploaded: [], failed: [], cancelled: ["/ws/first.zip", "/ws/second.zip"] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POSTs each file to the issue attachments endpoint with the no-check token + basic auth", async () => {
    let url = "";
    let headers: Record<string, string> = {};
    let body: FormData | undefined;
    const fetchImpl: FetchLike = async (u, init) => {
      url = u;
      headers = init.headers as Record<string, string>;
      body = await new Response(init.body, { headers: new Headers(init.headers) }).formData();
      return response(200, [{ id: "1" }]);
    };

    const result = await upload({ fetchImpl });

    expect(result).toEqual({ uploaded: ["/ws/report.zip"], failed: [], cancelled: [] });
    expect(url).toBe(`https://${SITE}/rest/api/3/issue/XNP-9/attachments`);
    expect(headers["X-Atlassian-Token"]).toBe("no-check");
    expect(headers["Authorization"]).toBe(`Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`);
    expect(await (body?.get("file") as Blob).text()).toBe("bytes");
  });

  it("quarantines an HTML or empty-success response instead of discarding the only snapshot", async () => {
    const discard = vi.fn();
    const file: AttachmentSnapshot = { ref: "00000000-0000-4000-8000-000000000000", name: "report.zip", size: 5, sha256: "a".repeat(64), createdAt: 1 };
    const spool = {
      openSnapshot: async () => ({ async *chunks() {yield Buffer.from("bytes");}, close: async () => undefined }),
      discard,
    } as unknown as AttachmentSpool;

    const result = await uploadJiraAttachments({
      site: SITE, credentials: { email: EMAIL, token: TOKEN }, issueKey: "XNP-9", files: [file], spool,
      logger: capturingLogger().logger, fetchImpl: () => Promise.resolve(response(200, "<html>sign in</html>")),
    });

    expect(result).toMatchObject({ unknown: { file, undispatched: [] } });
    expect(discard).not.toHaveBeenCalled();
  });

  it("isolates a per-file failure: the 4xx file fails, the others upload", async () => {
    const fetchImpl: FetchLike = async (_u, init) => {
      const body = await new Response(init.body, { headers: new Headers(init.headers) }).formData();
      const file = body.get("file") as File | null;
      return file?.name === "bad.zip" ? response(413, "too large") : response(200, [{ id: "1" }]);
    };

    const result = await upload({ files: ["/ws/ok.zip", "/ws/bad.zip", "/ws/ok2.zip"], fetchImpl });

    expect(result.uploaded).toEqual(["/ws/ok.zip", "/ws/ok2.zip"]);
    expect(result.failed).toEqual(["/ws/bad.zip"]);
  });

  it("emits a terminal audit record for a confirmed 4xx", async () => {
    const { logger, lines } = capturingLogger();
    const result = await upload({
      fetchImpl: () => Promise.resolve(response(413, "too large")),
      logger,
      operationId: "publish-413",
    });

    expect(result.failed).toEqual(["/ws/report.zip"]);
    const emitted = lines.join("\n");
    expect(emitted).toContain("Remote operation failed");
    expect(emitted).toContain("publish-413");
    expect(emitted).toContain("jira.attachment.upload");
    expect(emitted).toContain("non-idempotent-write");
    expect(emitted).toContain('"attempt": 1');
    expect(emitted).toContain('"outcomeCertainty": "failed"');
    expect(emitted).toContain("Attachment upload failed and remains pending");
    expect(emitted).not.toContain("/ws/report.zip");
    expect(emitted).not.toContain(TOKEN);
  });

  it("stops a replay at a 429, says how long to wait, and keeps every file pending in the ledger", async () => {
    const files = ["a", "b"].map((name, index): AttachmentSnapshot => ({
      ref: `0000000${index}-0000-4000-8000-000000000000`, name: `${name}.zip`, size: 5, sha256: "a".repeat(64), createdAt: 1,
    }));
    const stored = new Map<string, unknown>();
    const memento = {
      get: <T>(key: string) => stored.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {stored.set(key, value);},
    } as unknown as vscode.Memento;
    const { logger } = capturingLogger();
    const ledger = new PublishLedger(memento, logger);
    await ledger.record({ artifactId: "run-1", executionRef: "XNP-9", site: SITE, account: "client", publishedAt: 1,
      publicationId: "publish-1", pendingAttachments: files });
    const fetchImpl = vi.fn<FetchLike>(async () =>
      new Response("rate limited", { status: 429, headers: { "Retry-After": "30" } }));
    const replay = () => retryPendingAttachments({
      ledger, entry: ledger.find("run-1", SITE)!, discard: () => undefined,
      upload: (pending, reserveRetry) => uploadJiraAttachments({
        site: SITE, credentials: { email: EMAIL, token: TOKEN }, issueKey: "XNP-9", files: pending, logger, reserveRetry, fetchImpl,
        spool: {
          openSnapshot: async () => ({ async *chunks() {yield Buffer.from("bytes");}, close: async () => undefined }),
          discard: () => 1,
        } as unknown as AttachmentSpool,
      }),
    });

    await expect(replay()).resolves.toEqual({
      remaining: 2, uploaded: 0, retryable: 2,
      notes: ["Jira refused the write because of rate limiting (HTTP 429): try again in 1 minute."
        + " The refused file and 1 unsent file stay pending."],
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const entry = new PublishLedger(memento, logger).find("run-1", SITE);
    expect(entry?.pendingAttachments.map(({ name }) => name).sort()).toEqual(["a.zip", "b.zip"]);
    expect(entry?.inFlightAttachments ?? []).toEqual([]);

    fetchImpl.mockImplementation(async () => response(200, [{ id: "1" }]));
    await expect(replay()).resolves.toMatchObject({ remaining: 0, uploaded: 2, notes: [] });
  });

  it("does not replay a 503 because the upload may already have committed", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.resolve(response(503, "unavailable"));
    };
    await expect(upload({ fetchImpl })).resolves.toMatchObject({ unknown: { name: "report.zip" } });
    expect(calls).toBe(1);
  });

  it("does not replay after an in-flight upload times out", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetchImpl: FetchLike = (_url, init) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      };

      const pending = upload({ fetchImpl });
      const unknown = expect(pending).resolves.toMatchObject({ unknown: { name: "report.zip" } });
      await vi.advanceTimersByTimeAsync(61_000);
      await unknown;
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports outcome unknown after one network fault without replay", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.reject(new Error("ECONNRESET"));
    };
    await expect(upload({ fetchImpl })).resolves.toMatchObject({ unknown: { name: "report.zip" } });
    expect(calls).toBe(1);
  });

  it("fails a file whose bytes cannot be read, without calling fetch", async () => {
    let called = false;
    const { logger, lines } = capturingLogger();
    const fetchImpl: FetchLike = () => {
      called = true;
      return Promise.resolve(response(200, []));
    };
    const result = await upload({
      fetchImpl,
      logger,
      readSnapshot: () => {throw Object.assign(new Error(`ENOENT ${TOKEN} /private/customer/report.zip`), { code: "ENOENT" });},
    });
    expect(result.unrecoverable?.map(({ name }) => name)).toEqual(["report.zip"]);
    expect(called).toBe(false);
    const emitted = lines.join("\n");
    expect(emitted).toContain("Attachment skipped: local copy missing or corrupt");
    expect(emitted).not.toContain(TOKEN);
    expect(emitted).not.toContain("/private/customer/report.zip");
  });

  it("retains the missing-file notice when a later upload is uncertain", async () => {
    const result = await upload({
      files: ["/ws/missing.zip", "/ws/next.zip", "/ws/last.zip"],
      readSnapshot: (file) => {
        if (file.endsWith("missing.zip")) {throw new AttachmentSnapshotError("Missing bytes");}
        return Buffer.from("bytes");
      },
      fetchImpl: () => Promise.resolve(new Response(null, { status: 200 })),
    });
    expect(result.unrecoverable?.map(({ name }) => name)).toEqual(["missing.zip"]);
    expect(result.unknown).toMatchObject({ name: "next.zip", undispatched: ["/ws/last.zip"] });
  });

  it("never logs the token", async () => {
    const { logger, lines } = capturingLogger();
    const fetchImpl: FetchLike = () => Promise.resolve(response(200, []));
    await upload({ fetchImpl, logger });
    expect(lines.join("\n")).not.toContain(TOKEN);
  });
});

describe("uploadJiraAttachments: cancellation", () => {
  const FILES = ["/ws/a.zip", "/ws/b.zip"];

  it("reports an unknown remote outcome when trust is revoked after an upload starts", async () => {
    let requestStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {requestStarted = resolve;});
    const fetchImpl: FetchLike = (_url, init) => {
      requestStarted?.();
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };
    const trust = new WorkspaceTrust(() => true);
    const pending = trust.run((signal) => upload({ files: FILES, fetchImpl, signal }));

    await started;
    const disposal = trust.dispose();
    await expect(pending).resolves.toMatchObject({ unknown: { name: "a.zip", undispatched: ["/ws/b.zip"] } });
    await disposal;
  });

  it("makes no request at all when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.resolve(response(200, [{ id: "1" }]));
    };

    const result = await upload({ files: FILES, fetchImpl, signal: controller.signal });

    expect(calls).toBe(0);
    expect(result).toEqual({ uploaded: [], failed: [], cancelled: FILES });
  });

  it("keeps a confirmed first upload and cancels the undispatched tail", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      controller.abort();
      return Promise.resolve(response(200, [{ id: "1" }]));
    };

    await expect(upload({ files: FILES, fetchImpl, signal: controller.signal })).resolves.toEqual({
      uploaded: ["/ws/a.zip"], failed: [], cancelled: ["/ws/b.zip"],
    });
    expect(calls).toBe(1);
  });

  it("does not dispatch an upload when cancellation arrives after durable retry reservation", async () => {
    const controller = new AbortController();
    const restore = vi.fn(async () => undefined);
    const reserveRetry = vi.fn(async () => {
      controller.abort();
      return { restore, confirm: vi.fn(async () => undefined), unrecoverable: vi.fn(async () => undefined), uncertain: vi.fn(async () => undefined) };
    });
    const fetchImpl = vi.fn<FetchLike>();

    await expect(upload({ files: FILES, fetchImpl, signal: controller.signal, reserveRetry, operationId: "after-reservation" }))
      .resolves.toEqual({ uploaded: [], failed: [], cancelled: FILES });
    expect(reserveRetry).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("marks the dispatched file outcome unknown on caller abort: no retry, no next upload", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      controller.abort();
      return Promise.reject(new Error("The operation was aborted"));
    };

    await expect(upload({
      files: FILES,
      fetchImpl,
      signal: controller.signal,
      operationId: "upload-aborted",
    })).resolves.toMatchObject({ unknown: { name: "a.zip", operationId: "upload-aborted", undispatched: ["/ws/b.zip"] } });

    expect(calls).toBe(1);
  });

  it("keeps the confirmed upload and the undispatched tail when the current upload becomes ambiguous", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      if (calls === 2) {
        controller.abort();
        return Promise.reject(new Error("The operation was aborted"));
      }
      return Promise.resolve(response(200, [{ id: "1" }]));
    };

    await expect(upload({
      files: ["/ws/a.zip", "/ws/b.zip", "/ws/c.zip"],
      fetchImpl,
      signal: controller.signal,
      operationId: "upload-mid-list",
    })).resolves.toMatchObject({
      uploaded: ["/ws/a.zip"], cancelled: [],
      unknown: { name: "b.zip", operationId: "upload-mid-list", undispatched: ["/ws/c.zip"] },
    });

    expect(calls).toBe(2);
  });

  it("does not enter backoff for an ambiguous attachment response", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return Promise.resolve(response(503, "unavailable"));
    };
    const sleepSignals: (AbortSignal | undefined)[] = [];
    const sleep = (_ms: number, signal?: AbortSignal): Promise<void> => {
      sleepSignals.push(signal);
      controller.abort();
      return Promise.resolve();
    };

    await expect(upload({ files: FILES, fetchImpl, sleep, signal: controller.signal }))
      .resolves.toMatchObject({ unknown: { name: "a.zip", undispatched: ["/ws/b.zip"] } });
    expect(calls).toBe(1);
    expect(sleepSignals).toEqual([]);
  });

});

describe("fetchJiraAttachmentMeta", () => {
  const deps = (fetchImpl: FetchLike): Parameters<typeof fetchJiraAttachmentMeta>[0] => ({
    site: SITE,
    credentials: { email: EMAIL, token: TOKEN },
    logger: capturingLogger().logger,
    fetchImpl,
  });

  it("treats an absent response object as unknown settings", async () => {
    await expect(fetchJiraAttachmentMeta(deps(async () => response(200, null)))).resolves.toEqual({ enabled: true });
  });

  it.each([429, 503])("retries a read-only metadata HTTP %i response and uses the recovered limit", async (status) => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response("retry", { status, headers: { "retry-after": "1" } }))
      .mockResolvedValueOnce(response(200, { enabled: true, uploadLimit: 1234 }));
    const sleep = vi.fn(async () => undefined);
    await expect(fetchJiraAttachmentMeta({ ...deps(fetchImpl), sleep, random: () => 0 })).resolves.toEqual({ enabled: true, uploadLimit: 1234 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000, expect.any(AbortSignal));
  });

  it.each(["before request", "during request", "during retry"])("preserves cancellation %s instead of returning fallback settings", async (stage) => {
    const controller = new AbortController();
    const reason = new Error("publish dialog closed");
    const fetchImpl = vi.fn(async () => {
      if (stage === "during request") { controller.abort(reason); throw new Error("fetch aborted"); }
      return response(503, "retry");
    });
    if (stage === "before request") { controller.abort(reason); }
    const sleep = vi.fn(async () => { controller.abort(reason); });
    await expect(fetchJiraAttachmentMeta({ ...deps(fetchImpl), signal: controller.signal, sleep, random: () => 0 })).rejects.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledTimes(stage === "before request" ? 0 : 1);
  });

  it("parses enabled + uploadLimit", async () => {
    const meta = await fetchJiraAttachmentMeta(deps(() => Promise.resolve(response(200, { enabled: true, uploadLimit: 10485760 }))));
    expect(meta).toEqual({ enabled: true, uploadLimit: 10485760 });
  });

  it("treats an absent enabled field as enabled and omits an absent uploadLimit", async () => {
    const meta = await fetchJiraAttachmentMeta(deps(() => Promise.resolve(response(200, {}))));
    expect(meta).toEqual({ enabled: true });
  });

  it("honors an explicit enabled:false", async () => {
    const meta = await fetchJiraAttachmentMeta(deps(() => Promise.resolve(response(200, { enabled: false }))));
    expect(meta.enabled).toBe(false);
  });

  it("degrades to enabled with no limit when the probe fails (never throws)", async () => {
    const meta = await fetchJiraAttachmentMeta(deps(() => Promise.resolve(response(403, "forbidden"))));
    expect(meta).toEqual({ enabled: true });
  });

  it("degrades on a thrown transport error too", async () => {
    const meta = await fetchJiraAttachmentMeta(deps(() => Promise.reject(new Error("offline"))));
    expect(meta).toEqual({ enabled: true });
  });

  it("logs a refused probe's body with the credentials masked out", async () => {
    const { logger, lines } = capturingLogger();
    const basic = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    const body = `Basic ${basic} for ${EMAIL} (token ${TOKEN}) cannot read attachment settings`;
    const fetchImpl: FetchLike = () => Promise.resolve(response(403, body));

    await fetchJiraAttachmentMeta({ ...deps(fetchImpl), logger });

    const emitted = lines.join("\n");
    expect(emitted).toContain("Basic [redacted] for [redacted] (token [redacted]) cannot read attachment settings");
    expect(emitted).not.toContain(TOKEN);
    expect(emitted).not.toContain(basic);
    expect(emitted).not.toContain(EMAIL);
  });
});

describe("attachmentUploadLimit", () => {
  it("formats the Jira maximum in gibibytes for attachment errors", () => {
    expect(formatAttachmentSize(JIRA_ATTACHMENT_MAX_BYTES)).toBe("2 GiB");
  });

  it("uses the site limit when known", () => {
    expect(attachmentUploadLimit({ enabled: true, uploadLimit: 123 })).toBe(123);
  });

  it.each([undefined, NaN, Infinity, 0, -1, 3.5])("falls back when the reported limit is %s bytes", (uploadLimit) => {
    expect(attachmentUploadLimit({ enabled: true, uploadLimit })).toBe(EVIDENCE_MAX_FILE_BYTES);
  });

  it("caps a larger reported limit at Jira Cloud's maximum", () => {
    expect(attachmentUploadLimit({ enabled: true, uploadLimit: JIRA_ATTACHMENT_MAX_BYTES + 1 })).toBe(JIRA_ATTACHMENT_MAX_BYTES);
  });
});
