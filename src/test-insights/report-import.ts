import * as path from "node:path";
import type { Uri } from "vscode";
import { EXECUTION_LIMITS } from "../core/execution-limits";
import { nodeEvidenceFs } from "../traceability/evidence-resolution";
import { readFileVersion } from "../traceability/file-version";
import { isPlaywrightReportLimitError, parsePlaywrightReportText, readPlaywrightReport } from "../utils/playwright-report-reader";
import { fileInFolder } from "../utils/working-dir";
import { LEGACY_IMPORT_MATCH } from "../webview/test-insights-protocol";
import type { TestInsightsHistory } from "./history";
import { legacyReportFingerprint, parseImportedPlaywrightReport } from "./playwright-report-import";

export const REPORT_IMPORT_LIMIT = 100;
const REPORT_SIZE_NOTICE = `exceeds the ${EXECUTION_LIMITS.reportBytesPerRun / (1024 * 1024)} MiB import limit`;

export interface ReportImportFile {
  readonly uri: Uri;
  readonly root?: string;
}

function importError(error: unknown): string {
  if (isPlaywrightReportLimitError(error)) {return REPORT_SIZE_NOTICE;}
  const message = error instanceof Error ? error.message : "";
  return (/^(is |contains |has |exceeds )/u.test(message) ? message : "could not be read as a Playwright JSON report")
    .replace(/\.+$/u, "");
}

export function isLocalJsonReport(uri: Uri): boolean {
  return uri.scheme === "file" && uri.fsPath.toLowerCase().endsWith(".json");
}

async function readReport({ uri, root }: ReportImportFile, signal?: AbortSignal) {
  if (!isLocalJsonReport(uri)) {throw new Error("is not a local JSON file");}
  if (!root) {return readPlaywrightReport(uri.fsPath);}
  const version = await readFileVersion(uri.fsPath);
  signal?.throwIfAborted();
  const resolved = version && await fileInFolder(uri.fsPath, root);
  if (!resolved) {throw new Error("is not a regular file inside the configured workspace folder");}
  signal?.throwIfAborted();
  const bytes = await nodeEvidenceFs.read(resolved, EXECUTION_LIMITS.reportBytesPerRun, version, signal);
  signal?.throwIfAborted();
  if (!bytes) {throw new Error(REPORT_SIZE_NOTICE);}
  return parsePlaywrightReportText(new TextDecoder().decode(bytes));
}

export async function importReportFiles(history: TestInsightsHistory, files: readonly ReportImportFile[], signal?: AbortSignal,
  keepSeparate?: (name: string) => Promise<boolean>) {
  const messages: string[] = [];
  let imported = 0, duplicates = 0, earlier = 0, expired = 0, rejected = 0, results = 0;
  let selected: string | undefined;
  for (const file of files.slice(0, REPORT_IMPORT_LIMIT)) {
    if (signal?.aborted) {break;}
    const name = (path.basename(file.uri.fsPath) || "selected file").slice(0, 160);
    const note = (detail: string): void => {messages.push(`${name}: ${detail.charAt(0).toUpperCase()}${detail.slice(1)}`);};
    try {
      const raw = await readReport(file, signal);
      const run = parseImportedPlaywrightReport(raw);
      signal?.throwIfAborted();
      if (history.expired(run)) {
        expired += 1;
        note("outside your retention period");
        continue;
      }
      let legacyIdentity: string | null | undefined;
      const fingerprint = () => {
        if (legacyIdentity === undefined) {legacyIdentity = legacyReportFingerprint(raw, run) ?? null;}
        return legacyIdentity ?? undefined;
      };
      let outcome = await history.record(run, signal, { fingerprint });
      if (outcome === "legacy-match" && keepSeparate && await keepSeparate(name)) {
        outcome = await history.record(run, signal, { fingerprint, keepSeparate: true });
      }
      if (outcome === "recorded") {
        imported += 1;
        results += run.count;
        selected = run.id;
      } else if (outcome === "legacy-match") {
        earlier += 1;
        note(LEGACY_IMPORT_MATCH.replace(/\.$/u, ""));
      } else if (outcome === "duplicate") {
        duplicates += 1;
        note("already imported");
      } else if (!signal?.aborted) {
        rejected += 1;
        note("could not be saved");
      }
    } catch (error) {
      if (signal?.aborted) {break;}
      rejected += 1;
      note(importError(error));
    }
  }
  if (files.length > REPORT_IMPORT_LIMIT) {
    const extra = files.length - REPORT_IMPORT_LIMIT;
    rejected += extra;
    messages.unshift(`${extra} additional files: import is limited to ${REPORT_IMPORT_LIMIT} files`);
  }
  const summary = [imported && `Imported ${imported} report${imported === 1 ? "" : "s"} with ${results.toLocaleString()} results`,
    duplicates && `skipped ${duplicates} duplicate${duplicates === 1 ? "" : "s"}`,
    earlier && `skipped ${earlier} possible earlier import${earlier === 1 ? "" : "s"}. Use Import Playwright Report to keep a distinct report`,
    expired && `skipped ${expired} expired report${expired === 1 ? "" : "s"}`,
    rejected && `rejected ${rejected} file${rejected === 1 ? "" : "s"}`].filter(Boolean).join(". ") || "No reports were imported";
  const shown = messages.slice(0, 10);
  const detail = shown.length ? `. ${[...shown, ...(messages.length > shown.length ? [`${messages.length - shown.length} more file results`] : [])].join(". ")}.` : ".";
  return { summary, detail, selected, rejected, expired };
}
