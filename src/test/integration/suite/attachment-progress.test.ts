import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, type Locator } from "@playwright/test";
import * as vscode from "vscode";
import { uploadJiraAttachmentsWithProgress } from "../../../commands/attachment-progress";
import { AttachmentSpool } from "../../../traceability/attachment-spool";
import { retryPendingAttachments } from "../../../traceability/publish-flow";
import { PublishLedger } from "../../../traceability/publish-ledger";
import { Logger } from "../../../utils/logger";
import { fakeMemento } from "../../unit/helpers/test-provider-fixture";
import { connectProgressUi } from "./progress-ui";

suite("Jira attachment progress", () => {
  test("waits for Jira after streaming a report and retries only the unsent file after Cancel", async function () {
    if (process.platform === "win32") {this.skip();}
    const ui = await connectProgressUi();
    if (!ui) {this.skip();}
    const logger = Logger.create();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-upload-"));
    try {
      const name = "browser-report.zip";
      const source = path.join(root, name);
      const content = Buffer.alloc(2 * 1024 * 1024, 0x61);
      fs.writeFileSync(source, content);
      const spool = new AttachmentSpool(root, logger);
      const files = await spool.seal([source]);
      const upload = {
        site: "example.invalid", credentials: { email: "fixture@example.invalid", token: "fixture" },
        issueKey: "SHOP-42", spool, logger, meta: { enabled: true, uploadLimit: content.length },
      };
      const inspectNotificationCenter = async (
        text: RegExp, inspect?: (item: Locator) => Promise<void>,
      ): Promise<void> => {
        try {
          await vscode.commands.executeCommand("notifications.showList");
          const item = await ui.expectNotification(text, "center");
          await inspect?.(item);
        } finally {
          await vscode.commands.executeCommand("notifications.hideList");
        }
      };

      // Stop reading the real multipart stream while the workbench renders each stage.
      const inspect = async (request: Request): Promise<void> => {
        assert.ok(request.body);
        const reader = request.body.getReader();
        const parts: Uint8Array[] = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {break;}
          parts.push(value);
          const previous = received;
          received += value.length;
          if (previous < content.length / 2 && received >= content.length / 2) {
            assert.ok(received < content.length);
            const item = await ui.expectNotification(/Uploading.*1 of 1.*browser-report\.zip/);
            await expect(item).toContainText(/(?:KiB|MiB).*\b[1-9]\d?%/);
            await expect(item.getByRole("button", { name: "Cancel" })).toBeVisible();
            const bar = item.locator("..").getByRole("progressbar");
            await expect(bar).toHaveAttribute("aria-valuenow", /^[1-9]\d?$/);
            // This is deliberately inside the paused multipart read, not after the upload settles. It
            // proves the native extension host still serves ordinary editor mutations while bytes stream.
            const document = await vscode.workspace.openTextDocument({ content: "before upload" });
            const editor = await vscode.window.showTextDocument(document);
            await editor.edit((edit) => edit.insert(new vscode.Position(0, document.getText().length), " changed"));
            assert.equal(document.getText(), "before upload changed");
            await vscode.commands.executeCommand("undo");
            assert.equal(document.getText(), "before upload");
          }
        }
        const body = new Response(Buffer.concat(parts), { headers: request.headers });
        const report = (await body.formData()).get("file");
        assert.ok(report && typeof report !== "string");
        assert.equal(report.name, name);
        assert.ok(Buffer.from(await report.arrayBuffer()).equals(content));
        const waiting = await ui.expectNotification(/Waiting for Jira.*browser-report\.zip/);
        await expect(waiting).toContainText("99%");
        await expect(waiting.locator("..").getByRole("progressbar")).toHaveAttribute("aria-valuenow", "99");
      };

      // Keep assertion failures available even when the uploader classifies a lost response.
      let inspection: Promise<void> | undefined;
      const result = await uploadJiraAttachmentsWithProgress({
        ...upload, files,
        fetchImpl: async (url, init) => {
          inspection = inspect(new Request(url, init));
          await inspection;
          return Response.json([{ id: "42" }]);
        },
      });
      assert.ok(inspection);
      await inspection;
      assert.deepEqual(result.uploaded, files);

      const tail = path.join(root, "next-report.txt");
      fs.writeFileSync(tail, "Second file");
      const batch = await spool.seal([source, tail]);
      let requests = 0;
      const inspectCancellation = async (request: Request): Promise<void> => {
        const reader = request.body?.getReader();
        assert.ok(reader);
        await reader.read();
        await reader.read();
        await inspectNotificationCenter(/Uploading.*1 of 2.*browser-report\.zip/, async (item) => {
          await item.getByRole("button", { name: "Cancel" }).click();
          await expect.poll(() => request.signal.aborted, {
            message: "The notification's Cancel button must abort the active request",
          }).toBe(true);
        });
        await reader.cancel();
      };
      let cancellationInspection: Promise<void> | undefined;
      const interrupted = await uploadJiraAttachmentsWithProgress({
        ...upload, files: batch,
        fetchImpl: async (url, init) => {
          requests += 1;
          cancellationInspection = inspectCancellation(new Request(url, init));
          await cancellationInspection;
          throw new Error("Upload cancelled");
        },
      });
      assert.ok(cancellationInspection);
      await cancellationInspection;
      assert.equal(requests, 1);
      assert.ok(interrupted.unknown);
      assert.deepEqual(interrupted.unknown.file, batch[0]);
      assert.deepEqual(interrupted.unknown.undispatched, batch.slice(1));

      const ledger = new PublishLedger(fakeMemento(), logger);
      const artifactId = "progress-run";
      await ledger.record({
        artifactId, site: upload.site, executionRef: upload.issueKey, account: "fixture",
        publishedAt: Date.now(), pendingAttachments: interrupted.unknown.undispatched,
      });
      const entry = ledger.find(artifactId, upload.site);
      assert.ok(entry);
      const inspectRetry = async (request: Request): Promise<void> => {
        const report = (await request.formData()).get("file");
        assert.ok(report && typeof report !== "string");
        assert.equal(report.name, "next-report.txt");
        await inspectNotificationCenter(/Waiting for Jira.*1 of 1.*next-report\.txt.*99%/);
      };
      let retryInspection: Promise<void> | undefined;
      const retry = await retryPendingAttachments({
        ledger, entry,
        discard: (removed) => spool.discard(removed),
        upload: (pending, reserveRetry) => uploadJiraAttachmentsWithProgress({
          ...upload, files: pending, reserveRetry,
          fetchImpl: async (url, init) => {
            requests += 1;
            retryInspection = inspectRetry(new Request(url, init));
            await retryInspection;
            return Response.json([{ id: "43" }]);
          },
        }),
      });
      assert.ok(retryInspection);
      await retryInspection;
      assert.equal(requests, 2);
      assert.equal(retry.uploaded, 1, retry.notes.join(" "));
      assert.deepEqual(ledger.find(artifactId, upload.site)?.pendingAttachments, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      logger.dispose();
      await ui.dispose();
    }
  });
});
