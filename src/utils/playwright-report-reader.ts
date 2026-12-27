import * as fs from "node:fs";
import { EXECUTION_LIMITS } from "../core/execution-limits";

export class PlaywrightReportTooLargeError extends Error {
  constructor(actualBytes: number, maxBytes = EXECUTION_LIMITS.reportBytesPerRun) {
    super(`Playwright JSON report exceeds the ${maxBytes}-byte limit (received ${actualBytes} bytes).`);
    this.name = "PlaywrightReportTooLargeError";
  }
}

export function isPlaywrightReportLimitError(error: unknown): boolean {
  return error instanceof PlaywrightReportTooLargeError;
}

// Inline attachment bodies ride inside the report, so the whole-report byte
// limit already bounds them; only path attachments are collected here.
export function collectPlaywrightAttachmentPaths(
  attempts: readonly {
    readonly attachments?: readonly {
      readonly name?: string;
      readonly path?: string;
      readonly body?: string;
    }[];
  }[]
): string[] {
  const paths: string[] = [];
  for (const attempt of attempts) {
    for (const attachment of attempt.attachments ?? []) {
      if (typeof attachment.path === "string" && attachment.path !== "" && !paths.includes(attachment.path)) {
        paths.push(attachment.path);
      }
    }
  }
  return paths;
}

export function parsePlaywrightReportText(text: string): unknown {
  assertReportSize(Buffer.byteLength(text));
  return JSON.parse(text) as unknown;
}

/**
 * The size limit is checked before the file is read. Parsing stays on this thread: a worker would
 * have to clone the whole parsed report back, which blocks the extension host longer than the parse.
 */
export async function readPlaywrightReport(jsonPath: string, signal?: AbortSignal): Promise<unknown> {
  throwIfAborted(signal);
  const file = await fs.promises.open(jsonPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let report: Buffer;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {throw new Error("Playwright JSON report must be a regular file.");}
    assertReportSize(stat.size);
    report = Buffer.alloc(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < report.length) {
      throwIfAborted(signal);
      const read = await file.read(report, bytesRead, report.length - bytesRead, bytesRead);
      if (!read.bytesRead) {break;}
      bytesRead += read.bytesRead;
    }
    if (bytesRead !== stat.size) {throw new Error("Playwright JSON report changed while it was read.");}
    report = report.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
  throwIfAborted(signal);
  return JSON.parse(new TextDecoder().decode(report)) as unknown;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {throw abortError(signal);}
}

function abortError(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) {return signal.reason;}
  const error = new Error("Playwright report parsing was cancelled.");
  error.name = "AbortError";
  return error;
}

function assertReportSize(actualBytes: number): void {
  if (actualBytes > EXECUTION_LIMITS.reportBytesPerRun) {
    throw new PlaywrightReportTooLargeError(actualBytes);
  }
}
