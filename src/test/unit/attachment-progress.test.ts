import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { attachmentProgressPercent, throttledAttachmentPreparation, uploadJiraAttachmentsWithProgress } from "../../commands/attachment-progress";
import { Logger } from "../../utils/logger";
import type { AttachmentSpool, AttachmentSnapshot } from "../../traceability/attachment-spool";
import type { FetchLike } from "../../xray/jira-project-search";

const file: AttachmentSnapshot = {
  ref: "00000000-0000-4000-8000-000000000000", name: "browser-report.zip", size: 3,
  sha256: "a".repeat(64), createdAt: 1,
};

function response(status: number): Response {
  return Response.json([{ id: "1", filename: file.name, size: file.size }], { status });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("uploadJiraAttachmentsWithProgress", () => {
  it("reports zero-byte work as pending and terminal work as complete", () => {
    expect(attachmentProgressPercent({ phase: "verifying", file, index: 1, total: 1, fileBytes: 0, streamedBytes: 0, totalBytes: 0 })).toBe(0);
    expect(attachmentProgressPercent({ phase: "complete", file, index: 1, total: 1, fileBytes: 3, streamedBytes: 3, totalBytes: 3 })).toBe(100);
  });

  it("keeps the real file stream below completion until Jira confirms the response", async () => {
    const reports: Array<{ increment?: number; message?: string }> = [];
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => Promise.resolve(task(
      { report: (report) => {reports.push(report as { increment?: number; message?: string });} },
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {throw new Error("dispose failed");} }) }
    )));
    const spool = {
      openSnapshot: (_file: AttachmentSnapshot, _signal?: AbortSignal, onVerifyBytes?: (bytes: number) => void) => {
        onVerifyBytes?.(3);
        return Promise.resolve({
          async *chunks() {yield Buffer.from("zip");},
          close: () => Promise.resolve(),
        });
      },
      discard: () => 1,
    } as unknown as AttachmentSpool;
    const fetchImpl: FetchLike = async (_url, init) => {
      await new Response(init.body).arrayBuffer();
      return response(200);
    };

    await uploadJiraAttachmentsWithProgress({
      site: "acme.atlassian.net", credentials: { email: "me@example.com", token: "secret" }, issueKey: "XNP-9",
      files: [file], spool, fetchImpl, logger: Logger.create(), meta: { enabled: true },
    });

    expect(reports.map(({ message }) => message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/Verifying attachment 1 of 1.*browser-report\.zip/),
      expect.stringMatching(/Uploading attachment 1 of 1.*browser-report\.zip.*99%/),
      expect.stringMatching(/Waiting for Jira attachment 1 of 1.*browser-report\.zip.*99%/),
      expect.stringMatching(/Uploaded 1 of 1.*100%/),
    ]));
    expect(reports.filter(({ increment }) => increment === 100)).toHaveLength(0);
    expect(reports.at(-1)).toMatchObject({ increment: 1, message: expect.stringMatching(/100%/) });
  });

  it("does not open a notification when policy blocks every file", async () => {
    const native = vi.spyOn(vscode.window, "withProgress");
    await uploadJiraAttachmentsWithProgress({
      site: "acme.atlassian.net", credentials: { email: "me@example.com", token: "secret" }, issueKey: "XNP-9",
      files: [{ ...file, name: "bad/name.zip" }], logger: Logger.create(), meta: { enabled: true },
    });
    expect(native).not.toHaveBeenCalled();
  });

  it("uses the default attachment policy without opening a notification for an empty batch", async () => {
    const native = vi.spyOn(vscode.window, "withProgress");
    const result = await uploadJiraAttachmentsWithProgress({
      site: "acme.atlassian.net", credentials: { email: "me@example.com", token: "secret" }, issueKey: "XNP-9",
      files: [], logger: Logger.create(),
    });

    expect(result).toMatchObject({ uploaded: [], failed: [], cancelled: [] });
    expect(native).not.toHaveBeenCalled();
  });

  it("keeps one confirmed upload when progress, disposal, and the notification host fail", async () => {
    vi.spyOn(vscode.window, "withProgress").mockImplementation(async (_options, task) => {
      await task(
        { report: () => {throw new Error("report failed");} },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {throw new Error("dispose failed");} }) }
      );
      throw new Error("notification host failed after completion");
    });
    const spool = {
      openSnapshot: () => Promise.resolve({
        async *chunks() {yield Buffer.from("zip");},
        close: () => Promise.resolve(),
      }),
      discard: () => 1,
    } as unknown as AttachmentSpool;
    const fetchImpl = vi.fn<FetchLike>(async (_url, init) => {
      await new Response(init.body).arrayBuffer();
      return response(200);
    });

    const result = await uploadJiraAttachmentsWithProgress({
      site: "acme.atlassian.net", credentials: { email: "me@example.com", token: "secret" }, issueKey: "XNP-9",
      files: [file], spool, fetchImpl, logger: Logger.create(), meta: { enabled: true },
      onProgress: () => {throw new Error("inline report failed");},
    });

    expect(result).toMatchObject({ uploaded: [file], failed: [], cancelled: [] });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("reports names for two rapid single-file evidence seals", () => {
    const messages: string[] = [];
    const report = throttledAttachmentPreparation((text) => messages.push(text));

    report({ name: "first-evidence.png", index: 1, total: 1, copiedBytes: 1024, totalBytes: 1024 });
    report({ name: "second-evidence.png", index: 1, total: 1, copiedBytes: 1024, totalBytes: 1024 });

    expect(messages).toEqual([
      "Preparing attachment 1 of 1 · first-evidence.png · 1 KiB / 1 KiB copied",
      "Preparing attachment 1 of 1 · second-evidence.png · 1 KiB / 1 KiB copied",
    ]);
  });

  it("suppresses duplicate zero-byte preparation reports inside the throttle window", () => {
    const messages: string[] = [];
    const report = throttledAttachmentPreparation((text) => messages.push(text));
    const progress = { name: "empty.zip", index: 1, total: 1, copiedBytes: 0, totalBytes: 0 };

    report(progress);
    report(progress);

    expect(messages).toEqual(["Preparing attachment 1 of 1 · empty.zip · 0 B / 0 B copied"]);
  });

  it("cancels before dispatch when the native notification is already cancelled", async () => {
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => Promise.resolve(task(
      { report: () => undefined },
      { isCancellationRequested: true, onCancellationRequested: () => ({ dispose: () => undefined }) }
    )));
    const fetchImpl = vi.fn<FetchLike>();
    const spool = { discard: () => 0 } as unknown as AttachmentSpool;

    const result = await uploadJiraAttachmentsWithProgress({
      site: "acme.atlassian.net", credentials: { email: "me@example.com", token: "secret" }, issueKey: "XNP-9",
      files: [file], spool, fetchImpl, logger: Logger.create(), meta: { enabled: true },
    });

    expect(result).toMatchObject({ uploaded: [], failed: [], cancelled: [file] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("cancels before dispatch when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn<FetchLike>();
    const spool = { discard: () => 0 } as unknown as AttachmentSpool;

    const result = await uploadJiraAttachmentsWithProgress({
      site: "acme.atlassian.net", credentials: { email: "me@example.com", token: "secret" }, issueKey: "XNP-9",
      files: [file], spool, fetchImpl, logger: Logger.create(), meta: { enabled: true }, signal: controller.signal,
    });

    expect(result).toMatchObject({ uploaded: [], failed: [], cancelled: [file] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
