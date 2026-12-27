import { docStringMask, EXAMPLES_KEYWORDS, scenarioOutlineLines } from "../parsers/gherkin-slice";
import { substituteOutlineValues, unescapeTableCell } from "../parsers/outline-values";
import { parseRow } from "./feature-table-formatter-helpers";
import { FEATURE_LINE_RE, SCENARIO_BOUNDARY_RE } from "./scenario-boundary";

export const PLACEHOLDER_RE = /<([^<>\s]+)>/g;
// PLACEHOLDER_RE is global (stateful lastIndex); .test needs a flagless twin.
const HAS_PLACEHOLDER_RE = new RegExp(PLACEHOLDER_RE.source);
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
  fenced: boolean,
  outlineHeader: boolean
): void {
  if (fenced) {
    if (state.current) {collectAttachmentPlaceholders(raw, state.current);}
    return;
  }
  if (outlineHeader) {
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
    const cells = parseRow(raw).map(unescapeTableCell);
    if (cells.length > 0) {state.currentExamples.rows.push(cells);}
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
  if (!state.currentExamples || !raw.trimStart().startsWith("|")) {return;}
  const cells = parseRow(raw);
  if (cells.length === 0) {return;}
  state.currentExamples.headers = parseHeaderRow(raw, cells);
  state.currentExamples.headerNames = cells.map(unescapeTableCell);
  state.currentExamples.headerLine = i;
  state.expectingHeaderRow = false;
}

export function collectOutlines(lines: string[], skipRanges: Set<number>): OutlineBlock[] {
  const state: OutlineWalkState = {
    outlines: [],
    current: null,
    currentExamples: null,
    expectingHeaderRow: false,
  };
  const fenced = docStringMask(lines);
  const outlineLines = scenarioOutlineLines(lines, fenced);
  for (let i = 0; i < lines.length; i++) {
    handleOutlineLine(lines[i] ?? "", i, state, skipRanges, fenced[i] === true, outlineLines.has(i));
  }
  flushOutline(state);
  return state.outlines;
}

function parseHeaderRow(raw: string, cells: string[]): Array<{ name: string; cellStart: number; cellEnd: number }> {
  const headers: Array<{ name: string; cellStart: number; cellEnd: number }> = [];
  let nextStart = raw.indexOf("|") + 1;
  for (const cell of cells) {
    if (cell.length === 0) {continue;}
    const cellStart = raw.indexOf(cell, nextStart);
    const cellEnd = cellStart + cell.length;
    headers.push({ name: unescapeTableCell(cell), cellStart, cellEnd });
    nextStart = cellEnd;
  }
  return headers;
}
