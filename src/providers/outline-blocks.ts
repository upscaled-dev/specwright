import { docStringMask, EXAMPLES_KEYWORDS } from "../parsers/gherkin-slice";
import { substituteOutlineValues } from "../parsers/outline-values";
import { parseRow } from "./feature-table-formatter-helpers";
import { FEATURE_LINE_RE, SCENARIO_BOUNDARY_RE } from "./scenario-boundary";

export const PLACEHOLDER_RE = /<([^<>\s]+)>/g;
// PLACEHOLDER_RE is global (stateful lastIndex); .test needs a flagless twin.
const HAS_PLACEHOLDER_RE = new RegExp(PLACEHOLDER_RE.source);
const OUTLINE_HEADER_RE = /^\s*(?:Scenario Outline:|Scenario Template:)/;
const STEP_KEYWORD_RE = /^\s*(Given|When|Then|And|But|\*)\s+/;

export interface OutlineExamplesBlock {
  headerLine: number;
  headers: Array<{ name: string; cellStart: number; cellEnd: number }>;
  headerNames: string[];
  rows: string[][];
}

export interface OutlineBlock {
  stepLines: number[];
  examples: OutlineExamplesBlock[];
  /** Placeholders referenced in step data tables / docstrings: used, but never "undeclared". */
  attachmentPlaceholders: Set<string>;
}

export function indexOutlinesByStepLine(outlines: OutlineBlock[]): Map<number, OutlineBlock> {
  const byLine = new Map<number, OutlineBlock>();
  for (const outline of outlines) {
    for (const line of outline.stepLines) {byLine.set(line, outline);}
  }
  return byLine;
}

function substituteOutlineStep(template: string, outline: OutlineBlock): string[] {
  return outline.examples.flatMap((block) =>
    block.rows.map((row) => substituteOutlineValues(template, block.headerNames, row))
  );
}

/**
 * Deduped substituted texts for an outline step: a step with no placeholder (or repeated
 * Examples values) substitutes identically for every row, and each candidate costs a full
 * resolver pass. An Examples table with no data rows yields no candidates; a step
 * referencing no column is then still checked literally, while one with placeholders is
 * skipped (no values to guess parameter types from).
 */
export function stepCandidates(stepText: string, outline: OutlineBlock | undefined): string[] {
  if (!outline) {return [stepText];}
  const candidates = [...new Set(substituteOutlineStep(stepText, outline))];
  if (candidates.length === 0 && !HAS_PLACEHOLDER_RE.test(stepText)) {return [stepText];}
  return candidates;
}

interface OutlineWalkState {
  outlines: OutlineBlock[];
  current: OutlineBlock | null;
  currentExamples: OutlineExamplesBlock | null;
  expectingHeaderRow: boolean;
}

function flushOutline(state: OutlineWalkState): void {
  if (state.current) {state.outlines.push(state.current);}
  state.current = null;
  state.currentExamples = null;
  state.expectingHeaderRow = false;
}

function handleOutlineLine(
  raw: string,
  i: number,
  state: OutlineWalkState,
  skipRanges: Set<number>,
  fenced: boolean
): void {
  if (fenced) {
    if (state.current) {collectAttachmentPlaceholders(raw, state.current);}
    return;
  }
  if (OUTLINE_HEADER_RE.test(raw)) {
    flushOutline(state);
    state.current = { stepLines: [], examples: [], attachmentPlaceholders: new Set() };
    return;
  }
  if (!state.current) {return;}
  if (SCENARIO_BOUNDARY_RE.test(raw) && !FEATURE_LINE_RE.test(raw)) {
    flushOutline(state);
    return;
  }
  if (EXAMPLES_KEYWORDS.some((keyword) => raw.trimStart().startsWith(keyword))) {
    state.currentExamples = { headerLine: i, headers: [], headerNames: [], rows: [] };
    state.current.examples.push(state.currentExamples);
    state.expectingHeaderRow = true;
    return;
  }
  if (state.currentExamples && state.expectingHeaderRow) {
    handleHeaderRow(raw, i, state);
    return;
  }
  if (state.currentExamples && raw.trim().startsWith("|")) {
    state.currentExamples.rows.push(parseTableCells(raw));
    return;
  }
  if (skipRanges.has(i)) {
    collectAttachmentPlaceholders(raw, state.current);
    return;
  }
  if (STEP_KEYWORD_RE.test(raw)) {state.current.stepLines.push(i);}
}

function collectAttachmentPlaceholders(raw: string, outline: OutlineBlock): void {
  if (raw.trim().startsWith("#")) {return;}
  for (const m of raw.matchAll(PLACEHOLDER_RE)) {
    const name = m[1];
    if (name) {outline.attachmentPlaceholders.add(name);}
  }
}

function handleHeaderRow(raw: string, i: number, state: OutlineWalkState): void {
  const trimmed = raw.trim();
  if (trimmed.startsWith("|") && trimmed.endsWith("|") && state.currentExamples) {
    state.currentExamples.headers = parseHeaderRow(raw);
    state.currentExamples.headerNames = parseTableCells(raw);
    state.currentExamples.headerLine = i;
    state.expectingHeaderRow = false;
  }
}

function parseTableCells(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {return [];}
  // parseRow keeps the \| escape for the formatter; substitution wants the literal pipe.
  return parseRow(trimmed).map((cell) => cell.replaceAll(String.raw`\|`, "|"));
}

export function collectOutlines(lines: string[], skipRanges: Set<number>): OutlineBlock[] {
  const state: OutlineWalkState = {
    outlines: [],
    current: null,
    currentExamples: null,
    expectingHeaderRow: false,
  };
  const fenced = docStringMask(lines);
  for (let i = 0; i < lines.length; i++) {
    handleOutlineLine(lines[i] ?? "", i, state, skipRanges, fenced[i] === true);
  }
  flushOutline(state);
  return state.outlines;
}

function parseHeaderRow(raw: string): Array<{ name: string; cellStart: number; cellEnd: number }> {
  const headers: Array<{ name: string; cellStart: number; cellEnd: number }> = [];
  const pipePositions: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "|") {pipePositions.push(i);}
  }
  if (pipePositions.length < 2) {return headers;}
  for (let p = 0; p < pipePositions.length - 1; p++) {
    const start = (pipePositions[p] as number) + 1;
    const end = pipePositions[p + 1] as number;
    const cellRaw = raw.slice(start, end);
    const trimmed = cellRaw.trim();
    if (trimmed.length === 0) {continue;}
    const leading = cellRaw.indexOf(trimmed);
    const cellStart = start + leading;
    const cellEnd = cellStart + trimmed.length;
    headers.push({ name: trimmed, cellStart, cellEnd });
  }
  return headers;
}
