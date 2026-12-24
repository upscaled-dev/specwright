import * as vscode from "vscode";
import * as path from "node:path";
import { ExtensionConfig } from "../core/extension-config";
import { Logger } from "../utils/logger";
import { ParsedStepDefWithFile, StepResolver } from "./step-resolver";
import { computeSkipRanges } from "./feature-skip-ranges";
import { SCENARIO_BOUNDARY_RE } from "./scenario-boundary";
import { toWorkspaceRelative } from "../utils/workspace-path";
import { substituteOutlineValues } from "../parsers/outline-values";
import { parseRow } from "./feature-table-formatter-helpers";

const DEBOUNCE_MS = 300;

export interface UnmatchedStepInfo {
  line: number;
  keyword: string;
  effectiveKeyword: "Given" | "When" | "Then";
  text: string;
}

export interface AmbiguousStepInfo {
  line: number;
  text: string;
  matches: Array<{ filePath: string; line: number }>;
}

export class StepDiagnosticsProvider implements vscode.Disposable {
  public static readonly DIAGNOSTIC_CODE = "unmatched-step";
  public static readonly AMBIGUOUS_DIAGNOSTIC_CODE = "ambiguous-step";
  public static readonly UNDECLARED_PLACEHOLDER_CODE = "outline-undeclared-placeholder";
  public static readonly UNUSED_COLUMN_CODE = "outline-unused-column";
  public static readonly DIAGNOSTIC_SOURCE = "Playwright-BDD";

  private readonly resolver: StepResolver;
  private readonly config: ExtensionConfig;
  private readonly logger: Logger;
  private collection: vscode.DiagnosticCollection | undefined;
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private fsWatcher: vscode.Disposable | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  // Keyed by document uri then diagnostic value: VS Code reconstructs Diagnostic
  // instances for CodeActionContext, so object-identity (WeakMap) lookups never hit.
  private readonly metadata = new Map<string, Map<string, UnmatchedStepInfo>>();
  private readonly metadataAmbiguous = new Map<string, Map<string, AmbiguousStepInfo>>();
  private currentGlobs: readonly string[] = [];
  private disposed = false;

  constructor(resolver: StepResolver, config: ExtensionConfig, logger: Logger) {
    this.resolver = resolver;
    this.config = config;
    this.logger = logger;
  }

  public start(): void {
    if (this.disposed) {return;}
    if (this.collection) {return;}

    this.collection = vscode.languages.createDiagnosticCollection("playwright-bdd");
    this.currentGlobs = this.config.stepDefinitionPaths;

    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.refreshDocument(doc).catch(() => undefined);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.scheduleRefresh(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.clearDocument(doc.uri))
    );

    this.installFsWatcher(this.currentGlobs);

    for (const doc of vscode.workspace.textDocuments) {
      this.refreshDocument(doc).catch(() => undefined);
    }
  }

  public setStepGlobs(globs: readonly string[]): void {
    if (this.disposed) {return;}
    this.currentGlobs = globs;
    this.fsWatcher?.dispose();
    this.fsWatcher = undefined;
    this.installFsWatcher(globs);
    this.refreshAllOpenFeatureDocs();
  }

  private installFsWatcher(globs: readonly string[]): void {
    this.fsWatcher = this.resolver.watchStepFiles(globs, () => this.refreshAllOpenFeatureDocs());
  }

  private refreshAllOpenFeatureDocs(): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (this.isFeatureDoc(doc)) {
        this.refreshDocument(doc).catch(() => undefined);
      }
    }
  }

  private scheduleRefresh(doc: vscode.TextDocument): void {
    if (this.disposed) {return;}
    if (!this.isFeatureDoc(doc)) {return;}
    const key = doc.uri.toString();
    const existing = this.debounceTimers.get(key);
    if (existing) {clearTimeout(existing);}
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      this.refreshDocument(doc).catch(() => undefined);
    }, DEBOUNCE_MS);
    this.debounceTimers.set(key, timer);
  }

  public async refreshDocument(doc: vscode.TextDocument): Promise<void> {
    if (this.disposed) {return;}
    if (!this.collection) {return;}
    if (!this.isFeatureDoc(doc)) {return;}

    let defs: ParsedStepDefWithFile[];
    try {
      defs = await this.resolver.loadAllStepDefs([...this.currentGlobs]);
    } catch (error) {
      this.logger.warn("StepDiagnosticsProvider: failed to load step defs", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (this.disposed || !this.collection) {return;}

    const { diagnostics, infos, ambiguousInfos } = buildDiagnostics(
      doc.getText(),
      defs,
      this.resolver
    );
    const docKey = doc.uri.toString();
    const infoByDiag = new Map<string, UnmatchedStepInfo>();
    const ambigByDiag = new Map<string, AmbiguousStepInfo>();
    for (let i = 0; i < diagnostics.length; i++) {
      const diag = diagnostics[i];
      if (!diag) {continue;}
      const info = infos[i];
      const ambig = ambiguousInfos[i];
      if (info) {infoByDiag.set(diagnosticKey(diag), info);}
      if (ambig) {ambigByDiag.set(diagnosticKey(diag), ambig);}
    }
    this.metadata.set(docKey, infoByDiag);
    this.metadataAmbiguous.set(docKey, ambigByDiag);
    this.collection.set(doc.uri, diagnostics);
  }

  public getUnmatchedStepInfo(
    uri: vscode.Uri,
    diagnostic: vscode.Diagnostic
  ): UnmatchedStepInfo | undefined {
    return this.metadata.get(uri.toString())?.get(diagnosticKey(diagnostic));
  }

  public getAmbiguousStepInfo(
    uri: vscode.Uri,
    diagnostic: vscode.Diagnostic
  ): AmbiguousStepInfo | undefined {
    return this.metadataAmbiguous.get(uri.toString())?.get(diagnosticKey(diagnostic));
  }

  private clearDocument(uri: vscode.Uri): void {
    const key = uri.toString();
    const timer = this.debounceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(key);
    }
    this.metadata.delete(key);
    this.metadataAmbiguous.delete(key);
    this.collection?.delete(uri);
  }

  private isFeatureDoc(doc: vscode.TextDocument): boolean {
    if (doc.languageId === "gherkin" || doc.languageId === "feature") {return true;}
    return path.extname(doc.fileName) === ".feature";
  }

  public dispose(): void {
    this.disposed = true;
    for (const [, timer] of this.debounceTimers) {clearTimeout(timer);}
    this.debounceTimers.clear();
    this.metadata.clear();
    this.metadataAmbiguous.clear();
    this.fsWatcher?.dispose();
    this.fsWatcher = undefined;
    for (const d of this.disposables) {
      try { d.dispose(); } catch { /* ignore */ }
    }
    this.disposables.length = 0;
    this.collection?.dispose();
    this.collection = undefined;
  }
}

function diagnosticKey(d: vscode.Diagnostic): string {
  const { start, end } = d.range;
  const code = typeof d.code === "object" ? d.code.value : d.code;
  return [start.line, start.character, end.line, end.character, String(code), d.message].join(
    "\u0000"
  );
}

interface BuildResult {
  diagnostics: vscode.Diagnostic[];
  infos: Array<UnmatchedStepInfo | undefined>;
  ambiguousInfos: Array<AmbiguousStepInfo | undefined>;
}

function buildDiagnostics(
  text: string,
  defs: ParsedStepDefWithFile[],
  resolver: StepResolver
): BuildResult {
  const skipRanges = computeSkipRanges(text);
  const steps = resolver.parseFeatureSteps(text);
  const lines = text.split("\n");
  const outlines = collectOutlines(lines, skipRanges);
  const outlineByStepLine = indexOutlinesByStepLine(outlines);
  const diagnostics: vscode.Diagnostic[] = [];
  const infos: Array<UnmatchedStepInfo | undefined> = [];
  const ambiguousInfos: Array<AmbiguousStepInfo | undefined> = [];

  for (const step of steps) {
    if (skipRanges.has(step.line)) {continue;}
    const candidates = stepCandidates(step.text, outlineByStepLine.get(step.line));
    const matchesByCandidate = candidates.map((candidate) => resolver.findStepMatches(candidate, defs));
    if (matchesByCandidate.length === 0) {continue;}
    const unmatched = matchesByCandidate.some((matches) => matches.length === 0);
    const ambiguous = matchesByCandidate
      .filter((matches) => matches.length > 1)
      .flat();
    if (!unmatched && ambiguous.length === 0) {continue;}

    const lineText = lines[step.line] ?? "";
    const leadingWs = (/^\s*/.exec(lineText) as RegExpExecArray)[0].length;
    const eolCol = lineText.length;
    const range = new vscode.Range(step.line, leadingWs, step.line, eolCol);

    if (unmatched) {
      const diag = new vscode.Diagnostic(
        range,
        `Step has no matching definition: ${step.text}`,
        vscode.DiagnosticSeverity.Error
      );
      diag.source = StepDiagnosticsProvider.DIAGNOSTIC_SOURCE;
      diag.code = StepDiagnosticsProvider.DIAGNOSTIC_CODE;
      diagnostics.push(diag);
      infos.push({
        line: step.line,
        keyword: step.keyword,
        effectiveKeyword: step.effectiveKeyword,
        text: step.text,
      });
      ambiguousInfos.push(undefined);
      continue;
    }

    const dedupedMatches = dedupAndSortMatches(ambiguous);
    const messageLines = [`Step matches multiple definitions: ${step.text}`];
    for (const m of dedupedMatches) {
      messageLines.push(`  - ${toWorkspaceRelative(m.filePath)}:${m.line + 1}`);
    }
    const diag = new vscode.Diagnostic(
      range,
      messageLines.join("\n"),
      vscode.DiagnosticSeverity.Warning
    );
    diag.source = StepDiagnosticsProvider.DIAGNOSTIC_SOURCE;
    diag.code = StepDiagnosticsProvider.AMBIGUOUS_DIAGNOSTIC_CODE;
    diagnostics.push(diag);
    infos.push(undefined);
    ambiguousInfos.push({
      line: step.line,
      text: step.text,
      matches: dedupedMatches,
    });
  }

  for (const diag of buildOutlineDiagnostics(lines, outlines)) {
    diagnostics.push(diag);
    infos.push(undefined);
    ambiguousInfos.push(undefined);
  }

  return { diagnostics, infos, ambiguousInfos };
}

const PLACEHOLDER_RE = /<([^<>\s]+)>/g;
// PLACEHOLDER_RE is global (stateful lastIndex); .test needs a flagless twin.
const HAS_PLACEHOLDER_RE = new RegExp(PLACEHOLDER_RE.source);
const OUTLINE_HEADER_RE = /^\s*(?:Scenario Outline:|Scenario Template:)/;
const EXAMPLES_HEADER_RE = /^\s*Examples\s*:/;
const STEP_KEYWORD_RE = /^\s*(Given|When|Then|And|But|\*)\s+/;

interface OutlineExamplesBlock {
  headerLine: number;
  headers: Array<{ name: string; cellStart: number; cellEnd: number }>;
  headerNames: string[];
  rows: string[][];
}

interface OutlineBlock {
  stepLines: number[];
  examples: OutlineExamplesBlock[];
  /** Placeholders referenced in step data tables / docstrings: used, but never "undeclared". */
  attachmentPlaceholders: Set<string>;
}

function buildOutlineDiagnostics(
  lines: string[],
  outlines: OutlineBlock[]
): vscode.Diagnostic[] {
  const diagnostics: vscode.Diagnostic[] = [];

  for (const outline of outlines) {
    const declaredColumns = collectDeclaredColumns(outline);
    const usedPlaceholders = new Set<string>();

    for (const stepLine of outline.stepLines) {
      emitUndeclaredForStep(lines[stepLine] ?? "", stepLine, declaredColumns, usedPlaceholders, diagnostics);
    }

    for (const name of outline.attachmentPlaceholders) {
      usedPlaceholders.add(name);
    }

    for (const block of outline.examples) {
      emitUnusedForBlock(block, usedPlaceholders, diagnostics);
    }
  }

  return diagnostics;
}

function indexOutlinesByStepLine(outlines: OutlineBlock[]): Map<number, OutlineBlock> {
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
function stepCandidates(stepText: string, outline: OutlineBlock | undefined): string[] {
  if (!outline) {return [stepText];}
  const candidates = [...new Set(substituteOutlineStep(stepText, outline))];
  if (candidates.length === 0 && !HAS_PLACEHOLDER_RE.test(stepText)) {return [stepText];}
  return candidates;
}

function collectDeclaredColumns(outline: OutlineBlock): Set<string> {
  const declared = new Set<string>();
  for (const block of outline.examples) {
    for (const h of block.headers) {declared.add(h.name);}
  }
  return declared;
}

function emitUndeclaredForStep(
  lineText: string,
  stepLine: number,
  declared: Set<string>,
  used: Set<string>,
  out: vscode.Diagnostic[]
): void {
  const seen = new Set<string>();
  for (const m of lineText.matchAll(PLACEHOLDER_RE)) {
    const name = m[1];
    if (!name) {continue;}
    used.add(name);
    if (declared.has(name) || seen.has(name)) {continue;}
    seen.add(name);
    const leadingWs = (/^\s*/.exec(lineText) as RegExpExecArray)[0].length;
    const range = new vscode.Range(stepLine, leadingWs, stepLine, lineText.length);
    const diag = new vscode.Diagnostic(
      range,
      `Scenario Outline placeholder \`<${name}>\` is not declared in Examples table`,
      vscode.DiagnosticSeverity.Warning
    );
    diag.source = StepDiagnosticsProvider.DIAGNOSTIC_SOURCE;
    diag.code = StepDiagnosticsProvider.UNDECLARED_PLACEHOLDER_CODE;
    out.push(diag);
  }
}

function emitUnusedForBlock(
  block: OutlineExamplesBlock,
  used: Set<string>,
  out: vscode.Diagnostic[]
): void {
  for (const h of block.headers) {
    if (used.has(h.name)) {continue;}
    const range = new vscode.Range(block.headerLine, h.cellStart, block.headerLine, h.cellEnd);
    const diag = new vscode.Diagnostic(
      range,
      `Examples column \`${h.name}\` is not used in any Scenario Outline step`,
      vscode.DiagnosticSeverity.Information
    );
    diag.source = StepDiagnosticsProvider.DIAGNOSTIC_SOURCE;
    diag.code = StepDiagnosticsProvider.UNUSED_COLUMN_CODE;
    out.push(diag);
  }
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
  skipRanges: Set<number>
): void {
  if (OUTLINE_HEADER_RE.test(raw)) {
    flushOutline(state);
    state.current = { stepLines: [], examples: [], attachmentPlaceholders: new Set() };
    return;
  }
  if (!state.current) {return;}
  if (SCENARIO_BOUNDARY_RE.test(raw) && !EXAMPLES_HEADER_RE.test(raw)) {
    flushOutline(state);
    return;
  }
  if (EXAMPLES_HEADER_RE.test(raw)) {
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

function collectOutlines(lines: string[], skipRanges: Set<number>): OutlineBlock[] {
  const state: OutlineWalkState = {
    outlines: [],
    current: null,
    currentExamples: null,
    expectingHeaderRow: false,
  };
  for (let i = 0; i < lines.length; i++) {
    handleOutlineLine(lines[i] ?? "", i, state, skipRanges);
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

function dedupAndSortMatches(
  matches: ParsedStepDefWithFile[]
): Array<{ filePath: string; line: number }> {
  const seen = new Set<string>();
  const out: Array<{ filePath: string; line: number }> = [];
  for (const m of matches) {
    const key = `${m.filePath}\0${m.line}`;
    if (seen.has(key)) {continue;}
    seen.add(key);
    out.push({ filePath: m.filePath, line: m.line });
  }
  out.sort((a, b) => {
    const byPath = a.filePath.localeCompare(b.filePath);
    if (byPath !== 0) {return byPath;}
    return a.line - b.line;
  });
  return out;
}

export function computeDiagnosticsWithInfo(
  text: string,
  defs: ParsedStepDefWithFile[],
  resolver?: StepResolver
): {
  diagnostics: vscode.Diagnostic[];
  infos: Array<UnmatchedStepInfo | undefined>;
  ambiguousInfos: Array<AmbiguousStepInfo | undefined>;
} {
  const r = resolver ?? new StepResolver();
  return buildDiagnostics(text, defs, r);
}
