import * as vscode from "vscode";
import { formatAttachmentSize } from "../webview/jira-attachment-policy";
import type { AttachmentSealProgress } from "../traceability/attachment-spool";
import {
  attachmentUploadCandidates,
  type JiraAttachmentUploadDeps,
  type JiraAttachmentUploadProgress,
  type JiraAttachmentUploadResult,
  uploadJiraAttachments,
} from "../xray/jira-attachments";

const PROGRESS_INTERVAL_MS = 250;

export function attachmentProgressPercent(progress: JiraAttachmentUploadProgress): number {
  if (progress.phase === "complete") {return 100;}
  if (progress.totalBytes === 0) {return 0;}
  const bytes = progress.phase === "verifying" ? progress.streamedBytes : progress.streamedBytes + progress.fileBytes;
  return Math.min(99, Math.floor(bytes / progress.totalBytes * 100));
}

/** One safe, path-free status line shared by native and Publish tab progress. */
export function attachmentProgressText(progress: JiraAttachmentUploadProgress): string {
  const percent = attachmentProgressPercent(progress);
  const verb = progress.phase === "verifying"
    ? "Verifying"
    : (progress.phase === "waiting" ? "Waiting for Jira" : (progress.phase === "complete" ? "Uploaded" : "Uploading"));
  const file = progress.phase === "complete"
    ? `${progress.total} of ${progress.total}`
    : `attachment ${progress.index} of ${progress.total} · ${progress.file.name}`;
  const bytes = progress.phase === "complete"
    ? `${formatAttachmentSize(progress.totalBytes)} / ${formatAttachmentSize(progress.totalBytes)}`
    : `${formatAttachmentSize(progress.fileBytes)} / ${formatAttachmentSize(progress.file.size)}`;
  return `${verb} ${file} · ${bytes} · ${percent}%`;
}

export function attachmentPreparationText(progress: AttachmentSealProgress): string {
  return `Preparing attachment ${progress.index} of ${progress.total} · ${progress.name} · ${formatAttachmentSize(progress.copiedBytes)} / ${formatAttachmentSize(progress.totalBytes)} copied`;
}

export function throttledAttachmentPreparation(report: (text: string) => void): (progress: AttachmentSealProgress) => void {
  let lastIndex = -1;
  let lastName = "";
  let lastPercent = -1;
  let lastReportAt = 0;
  return (progress) => {
    const now = Date.now();
    const percent = progress.totalBytes === 0 ? 0 : Math.floor(progress.copiedBytes / progress.totalBytes * 100);
    if (progress.index === lastIndex && progress.name === lastName && (percent === lastPercent || percent < 100) && now - lastReportAt < PROGRESS_INTERVAL_MS) {return;}
    try {report(attachmentPreparationText(progress));} catch { /* optional inline progress */ }
    lastIndex = progress.index;
    lastName = progress.name;
    lastPercent = percent;
    lastReportAt = now;
  };
}

/**
 * Wrap an actual eligible Jira attachment batch in the one native cancellable notification. Progress is
 * advisory: a reporter failure cannot affect transport, snapshots, or durable retry state.
 */
export async function uploadJiraAttachmentsWithProgress(
  deps: JiraAttachmentUploadDeps,
): Promise<JiraAttachmentUploadResult> {
  if (attachmentUploadCandidates(deps.files, deps.meta ?? { enabled: true }).eligible.length === 0) {
    return uploadJiraAttachments(deps);
  }
  const controller = new AbortController();
  const abortFromParent = (): void => controller.abort(deps.signal?.reason);
  deps.signal?.addEventListener("abort", abortFromParent, { once: true });
  if (deps.signal?.aborted) {abortFromParent();}
  let upload: Promise<JiraAttachmentUploadResult> | undefined;
  let observe: ((progress: JiraAttachmentUploadProgress) => void) | undefined;
  const start = (): Promise<JiraAttachmentUploadResult> => upload ??= uploadJiraAttachments({
    ...deps,
    signal: controller.signal,
    onProgress: (progress) => observe?.(progress),
  });
  try {
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Uploading Jira attachments…", cancellable: true },
        async (notification, token) => {
          const abortFromToken = (): void => controller.abort();
          const cancellation = token.onCancellationRequested(abortFromToken);
          if (token.isCancellationRequested) {abortFromToken();}
          observe = progressReporter(notification, deps.onProgress);
          try {
            return await start();
          } finally {
            try {cancellation.dispose();} catch { /* optional cancellation subscription */ }
          }
        }
      );
    } catch {
      return await start();
    }
  } finally {
    deps.signal?.removeEventListener("abort", abortFromParent);
  }
}

function progressReporter(
  notification: vscode.Progress<{ message?: string; increment?: number }>,
  inline: JiraAttachmentUploadDeps["onProgress"],
): (progress: JiraAttachmentUploadProgress) => void {
  let lastPercent = 0;
  let lastReportAt = 0;
  let lastIndex = -1;
  let firstUploadByte = true;
  let lastPhase: JiraAttachmentUploadProgress["phase"] | undefined;
  return (progress) => {
    const now = Date.now();
    const percent = attachmentProgressPercent(progress);
    const phaseChanged = lastPhase !== progress.phase || lastIndex !== progress.index;
    const firstPartial = progress.phase === "uploading" && progress.fileBytes > 0 && firstUploadByte;
    const due = now - lastReportAt >= PROGRESS_INTERVAL_MS;
    if (!phaseChanged && !firstPartial && !due) {return;}
    try {inline?.(progress);} catch { /* optional inline progress */ }
    const increment = Math.max(0, percent - lastPercent);
    try {notification.report(increment > 0 ? { increment, message: attachmentProgressText(progress) } : { message: attachmentProgressText(progress) });} catch { /* optional native progress */ }
    lastPercent = Math.max(lastPercent, percent);
    lastReportAt = now;
    lastIndex = progress.index;
    lastPhase = progress.phase;
    if (firstPartial) {firstUploadByte = false;}
  };
}
