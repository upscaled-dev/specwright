import * as path from "node:path";
import { EXECUTION_LIMITS } from "../execution-limits";

export const COLLECTION_REPORTER = "standard-playwright-collection-reporter.js";
export const COLLECTION_REPORT_ENV = "SPECWRIGHT_PLAYWRIGHT_COLLECTION_REPORT";
export const COLLECTION_CONFIG_ENV = "SPECWRIGHT_PLAYWRIGHT_COLLECTION_CONFIG";
export const COLLECTION_LIMITS = {
  cases: 1_024,
  projects: 32,
  titleDepth: 9,
  titleBytes: 512,
  pathBytes: 4_096,
  sourceBytes: 256 * 1_024,
  totalSourceBytes: 8 * 1_024 * 1_024,
  outputBytes: EXECUTION_LIMITS.liveDetailBytesPerRun,
  reportBytes: EXECUTION_LIMITS.reportBytesPerRun,
  timeMs: 30_000,
} as const;

export interface CollectedPlaywrightCase {
  readonly id: string;
  readonly project: string;
  readonly titlePath: readonly string[];
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly repeat: number;
}

export function casesByFile(cases: readonly CollectedPlaywrightCase[]): Map<string, CollectedPlaywrightCase[]> {
  const files = new Map<string, CollectedPlaywrightCase[]>();
  for (const item of cases) {
    const group = files.get(item.file);
    if (group) {group.push(item);}
    else {files.set(item.file, [item]);}
  }
  return files;
}

export function playwrightProjectLabel(project: string): string {
  return project || "Default project";
}

export function playwrightCaseLabel({ titlePath, repeat }: CollectedPlaywrightCase): string {
  return `${titlePath.join(" › ")}${repeat > 0 ? ` (repeat ${repeat + 1})` : ""}`;
}

/** Compare labels as they appear, while keeping the original titles for display and identity. */
export function visibleTitle(title: string): string {
  if (/[\p{Control}\p{Bidi_Control}]/u.test(title)) {return "";}
  const withoutFormatting = title.replace(/[\p{Default_Ignorable_Code_Point}\p{Format}]/gu,
    (character) => (character === "\u200d" ? character : ""));
  // An emoji joiner between pictographs changes the glyph. Drop detached joiners.
  return withoutFormatting.replace(
    /(\p{Extended_Pictographic}[\p{Emoji_Modifier}\p{Mark}]*\u200d)(?=\p{Extended_Pictographic})|\u200d/gu,
    (_match, joined: string | undefined) => joined ?? "",
  ).normalize("NFC").replace(/[\s\u2800]+/gu, " ").trim();
}

const textWithin = (value: unknown, bytes: number): value is string =>
  typeof value === "string" && value.length <= bytes && Buffer.byteLength(value) <= bytes;

function integerAtLeast(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

export function isCollectedCase(value: unknown): value is CollectedPlaywrightCase {
  if (typeof value !== "object" || !value) {return false;}
  const item = value as Partial<CollectedPlaywrightCase>;
  return textWithin(item.id, COLLECTION_LIMITS.titleBytes) && item.id !== "" &&
    textWithin(item.project, COLLECTION_LIMITS.titleBytes) &&
    textWithin(item.file, COLLECTION_LIMITS.pathBytes) && path.isAbsolute(item.file) &&
    Array.isArray(item.titlePath) && item.titlePath.length > 0 &&
    item.titlePath.length <= COLLECTION_LIMITS.titleDepth &&
    item.titlePath.every((title: unknown) => textWithin(title, COLLECTION_LIMITS.titleBytes)) &&
    integerAtLeast(item.line, 1) && integerAtLeast(item.column, 1) && integerAtLeast(item.repeat, 0);
}
