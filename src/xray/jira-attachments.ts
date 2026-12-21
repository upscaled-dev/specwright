import { randomUUID } from "node:crypto";
import { Logger } from "../utils/logger";
import { errMsg, maskValues, scrubJwtLike, serverText } from "../utils/text";
import { XrayJiraCredentials } from "./xray-credential-store";
import { contentTypeForFile, EVIDENCE_MAX_FILE_BYTES } from "../traceability/evidence-resolution";
import { describeShape } from "./xray-diagnostics";
import { FetchLike, JiraAccessError, jiraSecrets } from "./jira-project-search";
import { abortableSleep, RetryableError, XrayAbortError } from "./xray-client";
import { RemoteOutcomeUnknownError } from "../core/workspace-trust";
import { JIRA_ATTACHMENT_MAX_BYTES, jiraAttachmentProblem } from "../webview/jira-attachment-policy";
import { AttachmentSnapshotError, AttachmentSpool } from "../traceability/attachment-spool";
import type { PendingAttachment } from "../traceability/publish-ledger";
import type { AttachmentUploadResult, ReserveAttachmentRetry } from "../traceability/publish-flow";
import { operationIdentity, RetryableRemoteError, retryAfterMilliseconds, runRemoteOperation } from "./remote-operation";

const REQUEST_TIMEOUT_MS = 60_000;

function basicAuthHeader(credentials: XrayJiraCredentials): string {
  const encoded = Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64");
  return `Basic ${encoded}`;
}

function parseBody(bodyText: string): unknown {
  try {
    return JSON.parse(bodyText) as unknown;
  } catch {
    return bodyText;
  }
}

function stringifyShape(value: unknown): string {
  return JSON.stringify(describeShape(value), null, 2);
}

async function isConfirmedAttachment(response: Response, file: PendingAttachment): Promise<boolean> {
  if (!response.body) {return false;}
  const limit = 64 * 1024;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return false;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bodyText = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown;
  try {parsed = JSON.parse(bodyText) as unknown;} catch {return false;}
  if (!Array.isArray(parsed) || parsed.length !== 1) {return false;}
  return parsed.some((value) => {
    if (value === null || typeof value !== "object") {return false;}
    const item = value as Record<string, unknown>;
    const id = item["id"];
    if (typeof id === "string" ? !id.trim() : !Number.isSafeInteger(id)) {return false;}
    return (item["filename"] === undefined || item["filename"] === file.name)
      && (item["size"] === undefined || item["size"] === file.size);
  });
}

function isUnrecoverableSnapshot(error: unknown): boolean {
  return error instanceof AttachmentSnapshotError
    || (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT");
}

// ---- Attachment upload limits (`GET /rest/api/3/attachment/meta`) ----

// `enabled` gates the run-level section; `uploadLimit` (bytes) pre-checks file sizes in the dialog.
export interface JiraAttachmentMeta {
  readonly enabled: boolean;
  readonly uploadLimit?: number | undefined;
}

export interface JiraAttachmentMetaDeps {
  site: string;
  credentials: XrayJiraCredentials;
  logger: Logger;
  fetchImpl?: FetchLike | undefined;
  signal?: AbortSignal | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

function parseMeta(body: unknown): JiraAttachmentMeta {
  const record = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const enabled = record["enabled"];
  const uploadLimit = record["uploadLimit"];
  return {
    // Absent/renamed → assume enabled; only an explicit `false` disables the section.
    enabled: enabled !== false,
    ...(isUploadLimit(uploadLimit) ? { uploadLimit } : {}),
  };
}

/**
 * Reads the site's attachment settings. On any failure the dialog degrades to the evidence constants,
 * so this never throws; a failed probe returns `{ enabled: true }` (no `uploadLimit`, fall back to
 * {@link EVIDENCE_MAX_FILE_BYTES}). A refused response is logged with its body verbatim, masked by
 * {@link jiraSecrets}, JWT-scrubbed and clipped at 300; a successful one is logged as shape/status only.
 */
export async function fetchJiraAttachmentMeta(deps: JiraAttachmentMetaDeps): Promise<JiraAttachmentMeta> {
  if (deps.signal?.aborted) {throw deps.signal.reason ?? new XrayAbortError();}
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const url = `https://${deps.site}/rest/api/3/attachment/meta`;
  try {
    const response = await runRemoteOperation(async () => {
      if (deps.signal?.aborted) {throw deps.signal.reason ?? new XrayAbortError();}
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const onAbort = (): void => controller.abort();
      deps.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const fetched = await fetchImpl(url, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: basicAuthHeader(deps.credentials) },
          signal: controller.signal,
        });
        const bodyText = await fetched.text();
        if (fetched.status === 429 || fetched.status >= 500) {
          throw new RetryableRemoteError(
            `HTTP ${fetched.status}`,
            retryAfterMilliseconds(fetched.headers?.get("retry-after") ?? null)
          );
        }
        return { fetched, bodyText };
      } catch (error) {
        if (deps.signal?.aborted) {throw deps.signal.reason ?? new XrayAbortError();}
        throw error instanceof RetryableRemoteError ? error : new RetryableRemoteError(scrubJwtLike(errMsg(error)));
      } finally {
        clearTimeout(timer);
        deps.signal?.removeEventListener("abort", onAbort);
      }
    }, {
      identity: operationIdentity("jira.attachment-meta.read"),
      logger: deps.logger,
      signal: deps.signal,
      sleep: deps.sleep ?? abortableSleep,
      random: deps.random ?? Math.random,
      abortError: () => deps.signal?.reason ?? new XrayAbortError(),
    });
    const { fetched, bodyText } = response;
    if (!fetched.ok) {
      deps.logger.warn(
        `GET /rest/api/3/attachment/meta → ${fetched.status}; using evidence-limit fallback; response body:\n${serverText(maskValues(bodyText, jiraSecrets(deps.credentials)))}`
      );
      return { enabled: true };
    }
    const body = parseBody(bodyText);
    deps.logger.info(`GET /rest/api/3/attachment/meta → ${fetched.status}; shape:\n${stringifyShape(body)}`);
    return parseMeta(body);
  } catch (error) {
    if (deps.signal?.aborted) {throw deps.signal.reason ?? new XrayAbortError();}
    deps.logger.warn(`Attachment meta probe failed: ${scrubJwtLike(maskValues(errMsg(error), jiraSecrets(deps.credentials)))}; using evidence-limit fallback`);
    return { enabled: true };
  }
}

// ---- Attachment upload (`POST /rest/api/3/issue/{key}/attachments`) ----

export interface JiraAttachmentUploadDeps {
  site: string;
  credentials: XrayJiraCredentials;
  // The execution issue key the attachments land on (the only key reliably held post-import).
  issueKey: string;
  // Sealed snapshots to upload. Mutable workspace paths never cross this boundary.
  files: readonly PendingAttachment[];
  logger: Logger;
  fetchImpl?: FetchLike | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
  signal?: AbortSignal | undefined;
  spool?: Pick<AttachmentSpool, "openSnapshot" | "discard"> | undefined;
  operationId?: string | undefined;
  meta?: JiraAttachmentMeta | undefined;
  // Retry reserves the file in durable state before dispatch and restores it after a definite failure.
  reserveRetry?: ReserveAttachmentRetry | undefined;
  // Advisory only. Upload outcomes must not depend on progress delivery.
  onProgress?: ((progress: JiraAttachmentUploadProgress) => void) | undefined;
}

export interface JiraAttachmentUploadProgress {
  readonly phase: "verifying" | "uploading" | "waiting" | "complete";
  readonly file: PendingAttachment;
  readonly index: number;
  readonly total: number;
  readonly fileBytes: number;
  // Bytes consumed from multipart file chunks, including a definitely refused prior file.
  readonly streamedBytes: number;
  readonly totalBytes: number;
}

export interface JiraAttachmentUploadResult extends AttachmentUploadResult {
  readonly uploaded: readonly PendingAttachment[];
}

export interface JiraAttachmentUploadCandidates {
  readonly eligible: readonly PendingAttachment[];
  readonly blocked: readonly NonNullable<AttachmentUploadResult["blocked"]>[number][];
}

/** The same policy gate used by the native notification and upload producer. */
export function attachmentUploadCandidates(
  files: readonly PendingAttachment[],
  meta: JiraAttachmentMeta,
): JiraAttachmentUploadCandidates {
  const limit = attachmentUploadLimit(meta);
  const eligible: PendingAttachment[] = [];
  const blocked: NonNullable<AttachmentUploadResult["blocked"]>[number][] = [];
  for (const file of files) {
    const reason = meta.enabled
      ? jiraAttachmentProblem(file, limit)
      : "Attachments are disabled for this Jira site. Ask a Jira admin to enable them.";
    if (reason === undefined) {eligible.push(file);}
    else {blocked.push({ file, reason });}
  }
  return { eligible, blocked };
}

class JiraAttachmentUpload {
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly authHeader: string;
  private readonly url: string;

  constructor(private readonly deps: JiraAttachmentUploadDeps) {
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.sleep = deps.sleep ?? abortableSleep;
    this.random = deps.random ?? Math.random;
    this.authHeader = basicAuthHeader(deps.credentials);
    this.url = `https://${deps.site}/rest/api/3/issue/${encodeURIComponent(deps.issueKey)}/attachments`;
  }

  public async run(): Promise<JiraAttachmentUploadResult> {
    const uploaded: PendingAttachment[] = [];
    const failed: PendingAttachment[] = [];
    const unrecoverable: NonNullable<AttachmentUploadResult["unrecoverable"]>[number][] = [];
    const { files, meta = { enabled: true } } = this.deps;
    const blocked: NonNullable<AttachmentUploadResult["blocked"]>[number][] = [];
    if (this.aborted()) {return { uploaded, failed, cancelled: files };}
    const batch = () => ({ uploaded, failed, blocked, ...(unrecoverable.length ? { unrecoverable } : {}) });
    const candidates = attachmentUploadCandidates(files, meta);
    blocked.push(...candidates.blocked);
    const eligible = candidates.eligible;
    const totalBytes = eligible.reduce((total, file) => total + file.size, 0);
    let streamedBytes = 0;
    for (const [index, file] of eligible.entries()) {
      if (this.aborted()) {
        return { ...batch(), cancelled: eligible.slice(index) };
      }
      try {
        const one = await this.uploadOne(file, this.progressFor(
          file, index + 1, eligible.length, streamedBytes, totalBytes
        ));
        streamedBytes += one.streamedBytes;
        if (one.outcome === "uploaded") {
          uploaded.push(file);
        } else if (one.outcome === "unrecoverable") {
          unrecoverable.push({ file, reason: "Local copy missing or corrupt. Attach the original file directly in Jira." });
        } else if (this.aborted() || one.outcome === "cancelled") {
          return { ...batch(), cancelled: eligible.slice(index) };
        } else {
          failed.push(file);
        }
      } catch (error) {
        if (!(error instanceof RemoteOutcomeUnknownError)) {throw error;}
        return {
          ...batch(), cancelled: [],
          unknown: { file, operationId: error.operationId, undispatched: eligible.slice(index + 1) },
        };
      }
    }
    const last = eligible.at(-1);
    if (last !== undefined && uploaded.length === eligible.length) {
      this.report({
        phase: "complete", file: last, index: eligible.length, total: eligible.length,
        fileBytes: last.size, streamedBytes, totalBytes,
      });
    }
    return { ...batch(), cancelled: [] };
  }

  private aborted(): boolean {
    return this.deps.signal?.aborted ?? false;
  }

  private async uploadOne(
    file: PendingAttachment,
    report: (phase: JiraAttachmentUploadProgress["phase"], fileBytes: number) => void,
  ): Promise<{ readonly outcome: "uploaded" | "failed" | "cancelled" | "unrecoverable"; readonly streamedBytes: number }> {
    const { spool, signal } = this.deps;
    let snapshot: Awaited<ReturnType<AttachmentSpool["openSnapshot"]>>;
    try {
      if (spool === undefined) {throw new Error("Attachment spool unavailable");}
      report("verifying", 0);
      snapshot = await spool.openSnapshot(file, signal, (fileBytes) => report("verifying", fileBytes));
    } catch (error) {
      if (this.aborted()) {
        return { outcome: "cancelled", streamedBytes: 0 };
      }
      if (!isUnrecoverableSnapshot(error)) {
        this.deps.logger.warn("Attachment verification failed and remains pending");
        return { outcome: "failed", streamedBytes: 0 };
      }
      const reservation = await this.deps.reserveRetry?.(file);
      await reservation?.unrecoverable();
      spool?.discard([file]);
      this.deps.logger.warn("Attachment skipped: local copy missing or corrupt");
      return { outcome: "unrecoverable", streamedBytes: 0 };
    }
    try {
      if (this.aborted()) {
        return { outcome: "cancelled", streamedBytes: 0 };
      }
      // Reserve only once local verification has succeeded, immediately before the non-idempotent POST.
      // A reload during verification therefore sees a normal pending reference, not a blind-retry risk.
      const reservation = await this.deps.reserveRetry?.(file);
      if (this.aborted()) {
        await reservation?.restore();
        return { outcome: "cancelled", streamedBytes: 0 };
      }
      let streamedBytes = 0;
      try {
        const status = await runRemoteOperation(() => this.postFile(
          file,
          snapshot.chunks,
          (fileBytes) => {streamedBytes = fileBytes; report("uploading", fileBytes);},
          (fileBytes) => report("waiting", fileBytes),
        ), {
          identity: operationIdentity("jira.attachment.upload", this.deps.operationId),
          logger: this.deps.logger,
          sleep: this.sleep,
          random: this.random,
          signal: this.deps.signal,
          abortError: () => new XrayAbortError(),
        });
        this.deps.logger.info(`POST /rest/api/3/issue/${this.deps.issueKey}/attachments → ${status}`);
      } catch (error) {
        if (error instanceof RemoteOutcomeUnknownError) {
          await reservation?.uncertain();
          throw error;
        }
        this.deps.logger.warn("Attachment upload failed and remains pending", {
          outcome: error instanceof JiraAccessError ? "refused" : "transport",
        });
        await reservation?.restore();
        return { outcome: "failed", streamedBytes };
      }
      // A local checkpoint failure after Jira accepted the upload must never restore it to pending.
      try {
        await reservation?.confirm();
      } catch {
        throw new RemoteOutcomeUnknownError("Jira attachment recovery", this.deps.operationId ?? randomUUID(),
          "Jira confirmed the upload but the local record could not be updated.");
      }
      spool?.discard([file]);
      return { outcome: "uploaded", streamedBytes };
    } finally {
      await snapshot.close().catch(() => this.deps.logger.warn("Could not close the attachment snapshot"));
    }
  }

  private async postFile(
    file: PendingAttachment,
    chunks: (signal: AbortSignal) => AsyncIterable<Buffer<ArrayBuffer>>,
    onChunk: (fileBytes: number) => void,
    onWaiting: (fileBytes: number) => void,
  ): Promise<number> {
    // A listener on an already-aborted signal never fires, so the state is read before it is subscribed
    // to; without this the fetch would go out after cancellation.
    if (this.aborted()) {
      throw new XrayAbortError();
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS + Math.ceil(file.size / 1024 / 1024) * 1_000);
    const onAbort = (): void => controller.abort();
    this.deps.signal?.addEventListener("abort", onAbort, { once: true });
    const boundary = `specwright-${randomUUID()}`;
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${contentTypeForFile(file.name)}\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const parts = (async function* () {
      yield head;
      let fileBytes = 0;
      for await (const chunk of chunks(controller.signal)) {
        yield chunk;
        fileBytes += chunk.length;
        onChunk(fileBytes);
      }
      onWaiting(fileBytes);
      yield tail;
    })();
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        const next = await parts.next();
        if (next.done) {stream.close();}
        else {stream.enqueue(next.value);}
      },
      async cancel() {await parts.return(undefined);},
    });
    try {
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: {
          Authorization: this.authHeader,
          "X-Atlassian-Token": "no-check",
          Accept: "application/json",
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(head.length + file.size + tail.length),
        },
        body,
        duplex: "half",
        redirect: "error",
        signal: controller.signal,
      };
      const response = await this.fetchImpl(this.url, init);
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableError(`HTTP ${response.status}`);
      }
      if (!response.ok) {
        throw new JiraAccessError(`Attachment upload failed (HTTP ${response.status}).`);
      }
      if (!await isConfirmedAttachment(response, file)) {
        // A 2xx login page or truncated proxy response tells us nothing about whether Jira stored the
        // bytes. Treat it exactly like a lost response and retain the in-flight snapshot for a check.
        throw new RetryableError("Attachment upload response did not confirm the uploaded file.");
      }
      return response.status;
    } catch (error) {
      if (error instanceof RetryableError || error instanceof JiraAccessError) {
        throw error;
      }
      if (this.aborted()) {throw new RetryableError("Request aborted after dispatch");}
      throw new RetryableError(scrubJwtLike(errMsg(error)));
    } finally {
      clearTimeout(timer);
      this.deps.signal?.removeEventListener("abort", onAbort);
      controller.abort();
      await parts.return(undefined);
    }
  }

  private report(progress: JiraAttachmentUploadProgress): void {
    try {this.deps.onProgress?.(progress);} catch { /* optional progress */ }
  }

  private progressFor(
    file: PendingAttachment,
    index: number,
    total: number,
    streamedBytes: number,
    totalBytes: number,
  ): (phase: JiraAttachmentUploadProgress["phase"], fileBytes: number) => void {
    return (phase, fileBytes) => this.report({ phase, file, index, total, fileBytes, streamedBytes, totalBytes });
  }
}

/**
 * Uploads each file to the execution issue via `POST /rest/api/3/issue/{key}/attachments`
 * (`X-Atlassian-Token: no-check`, Jira basic auth, multipart `file`, original filenames). An ambiguous
 * transport result stops the batch. Only files with a confirmed failure or no request are retryable.
 * The
 * caller's `signal` is honoured before every request and during every backoff delay, so an abort starts
 * no further POST. The token and file bytes never reach the logger.
 */
export function uploadJiraAttachments(deps: JiraAttachmentUploadDeps): Promise<JiraAttachmentUploadResult> {
  return new JiraAttachmentUpload(deps).run();
}

// The upload-limit the dialog pre-checks against: the site's `uploadLimit` when known, else the
// conservative evidence file cap.
export function attachmentUploadLimit(meta: JiraAttachmentMeta): number {
  return isUploadLimit(meta.uploadLimit) ? Math.min(meta.uploadLimit, JIRA_ATTACHMENT_MAX_BYTES) : EVIDENCE_MAX_FILE_BYTES;
}

function isUploadLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
