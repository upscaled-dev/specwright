import { normalizePathKey } from "../utils/path-keys";

/** Environment variable carrying the JSONL file written by the live reporter. */
export const LIVE_REPORT_FILE_ENV = "SPECWRIGHT_LIVE_REPORT_FILE";

/** A mapped feature row has one identity across projects. A generated location also needs its title. */
export function liveScenarioGroup(file: string, line: number | undefined, title?: string): string {
  const location = `${normalizePathKey(file)}\0${line}`;
  return title === undefined ? location : `${location}\0${title}`;
}

export type LiveTestStatus =
  | "passed"
  | "failed"
  | "timedOut"
  | "skipped"
  | "interrupted";

export type LiveExpectedStatus = LiveTestStatus;

/** First record in a live report. */
export interface LiveRunBeginRecord {
  kind: "run-begin";
  rootDir: string;
  configFile?: string | undefined;
  total: number;
}

/** Current aggregate for one logical scenario. A later retry may revise the same result. */
export interface LiveTestEndRecord {
  kind: "test-end";
  file: string;
  line: number;
  title: string;
  titlePath: string[];
  status: LiveTestStatus;
  durationMs: number;
  errorMessage?: string | undefined;
  errorStack?: string | undefined;
  retry: number;
  retries: number;
  expectedStatus: LiveExpectedStatus;
  projectName: string;
  completed: number;
  total: number;
}

/** Retry activity belongs to the invocation, including parallel project workers. */
export interface LiveRunProgressRecord {
  kind: "run-progress";
  retrying: number;
  retry?: { title: string; attempt: number; projectName: string } | undefined;
}

export type LiveReporterRecord = LiveRunBeginRecord | LiveTestEndRecord | LiveRunProgressRecord
  | { kind: "run-end" };
