import * as vscode from "vscode";
import { KeyGrammar } from "./contracts";
import { extractKeys, stateless } from "./tag-extraction";
import { tagTokens } from "../parsers/tag-regex";
import { parseRow } from "../parsers/table-cells";
import { docStringMask, scenarioOutlineLines } from "../parsers/gherkin-slice";
import {
  BACKGROUND_KEYWORD, EXAMPLES_KEYWORDS, FEATURE_KEYWORD, RULE_KEYWORD, SCENARIO_KEYWORDS,
} from "../parsers/gherkin-keywords";

export type TagDiagnosticSeverity = "warning" | "information";

export interface TagDiagnostic {
  readonly line: number;
  readonly startCol: number;
  readonly endCol: number;
  readonly message: string;
  readonly severity: TagDiagnosticSeverity;
}

interface TagRef {
  readonly key: string;
  readonly line: number;
  readonly startCol: number;
  readonly endCol: number;
}

interface SuggestionRef extends TagRef {
  readonly kind: "test" | "req";
}

interface ExecutableUnit {
  readonly kind: "scenario" | "outline" | "examplesBlock";
  readonly ownTestTags: TagRef[];
  readonly ruleTestTags: TagRef[];
  effective: boolean;
}

/** Equal or prefix-overlapping test/req prefixes make tag classification ambiguous, a config error. */
export function prefixesOverlap(grammar: KeyGrammar): boolean {
  const test = grammar.testPrefix.toLowerCase();
  const req = grammar.reqPrefix.toLowerCase();
  return test.startsWith(req) || req.startsWith(test);
}

function collectTestTags(lineText: string, lineIdx: number, grammar: KeyGrammar): TagRef[] {
  const tags: TagRef[] = [];
  for (const match of tagTokens(lineText)) {
    const token = match[0];
    const key = extractKeys([token], grammar).testKeys[0];
    if (key !== undefined) {
      const startCol = match.index ?? 0;
      tags.push({ key, line: lineIdx, startCol, endCol: startCol + token.length });
    }
  }
  return tags;
}

// Key-shaped tags carrying neither the test nor the req prefix, a likely dropped prefix. Only
// uppercase bodies qualify: Jira project keys are uppercase by definition, so a lowercase or
// mixed-case key-shaped tag (`@v2-1`, `@sprint-42`, `@Apex-5`) is a team convention we must never
// nag. This deliberately trades away the lowercase-typo hint.
function collectSuggestionTags(lineText: string, lineIdx: number, grammar: KeyGrammar): SuggestionRef[] {
  const keyShape = stateless(grammar.keyShape);
  const tags: SuggestionRef[] = [];
  for (const match of tagTokens(lineText)) {
    const token = match[0];
    const extracted = extractKeys([token], grammar);
    if (extracted.testKeys.length > 0 || extracted.reqKeys.length > 0) {
      continue;
    }
    const body = token.startsWith("@") ? token.slice(1) : token;
    if (!keyShape.test(body) || body !== body.toUpperCase()) {
      continue;
    }
    const startCol = match.index ?? 0;
    const range = { line: lineIdx, startCol, endCol: startCol + token.length };
    const stripped = separatorTypoSuggestion(body, grammar, keyShape);
    tags.push(stripped ? { ...stripped, ...range } : { key: grammar.canonicalizeKey(body), kind: "test", ...range });
  }
  return tags;
}

// A wrong-separator form like `@TEST-APEX-5` should suggest the joined key `@TEST_APEX-5`, not a
// doubled `@TEST_TEST-APEX-5`. Derive each prefix's word by stripping trailing `-`/`_` ("TEST_" →
// "TEST", "xt-" → "xt"); when the body is that word plus a single separator plus a key-shaped
// remainder, suggest the properly-joined form. Test wins over req. (The correctly-joined form never
// reaches here (it extracts as a real key upstream), so only wrong-separator variants arrive.)
function separatorTypoSuggestion(
  body: string,
  grammar: KeyGrammar,
  keyShape: RegExp
): { key: string; kind: "test" | "req" } | undefined {
  for (const kind of ["test", "req"] as const) {
    const prefix = kind === "test" ? grammar.testPrefix : grammar.reqPrefix;
    const word = prefix.replace(/[-_]+$/, "");
    if (word === "") {
      continue;
    }
    const sep = body.charAt(word.length);
    if (body.slice(0, word.length).toLowerCase() !== word.toLowerCase() || (sep !== "-" && sep !== "_")) {
      continue;
    }
    const remainder = body.slice(word.length + 1);
    if (keyShape.test(remainder)) {
      return { key: grammar.canonicalizeKey(remainder), kind };
    }
  }
  return undefined;
}

// A populated Examples block maps through its own test tag or through the outline. An outline with
// no rows maps as a stub. The first data row is enough to choose the mapping for a whole block.
function scanUnits(
  text: string,
  grammar: KeyGrammar
): { featureTestTags: TagRef[]; units: ExecutableUnit[]; suggestions: SuggestionRef[] } {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  let pending: TagRef[] = [];
  let pendingSuggestions: SuggestionRef[] = [];
  let featureTestTags: TagRef[] = [];
  let ruleTestTags: TagRef[] = [];
  const units: ExecutableUnit[] = [];
  const suggestions: SuggestionRef[] = [];
  let outline: { unit: ExecutableUnit; hasRows: boolean } | undefined;
  let examples: { unit: ExecutableUnit; hasHeader: boolean } | undefined;
  const fenced = docStringMask(lines);
  const outlineLines = scenarioOutlineLines(lines, fenced);

  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) {continue;}
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();

    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("@")) {
      pending.push(...collectTestTags(raw, i, grammar));
      pendingSuggestions.push(...collectSuggestionTags(raw, i, grammar));
      continue;
    }
    if (trimmed.startsWith(FEATURE_KEYWORD)) {
      featureTestTags = pending;
      suggestions.push(...pendingSuggestions);
      pending = [];
      pendingSuggestions = [];
      continue;
    }
    if (trimmed.startsWith(RULE_KEYWORD)) {
      ruleTestTags = pending;
      suggestions.push(...pendingSuggestions);
      pending = [];
      pendingSuggestions = [];
      outline = undefined;
      examples = undefined;
      continue;
    }
    if (trimmed.startsWith(BACKGROUND_KEYWORD)) {
      pending = [];
      pendingSuggestions = [];
      outline = undefined;
      examples = undefined;
      continue;
    }
    if (SCENARIO_KEYWORDS.some((k) => trimmed.startsWith(k))) {
      const kind = outlineLines.has(i) ? "outline" : "scenario";
      const unit: ExecutableUnit = { kind, ownTestTags: pending, ruleTestTags, effective: true };
      units.push(unit);
      outline = kind === "outline" ? { unit, hasRows: false } : undefined;
      examples = undefined;
      suggestions.push(...pendingSuggestions);
      pending = [];
      pendingSuggestions = [];
      continue;
    }
    if (EXAMPLES_KEYWORDS.some((keyword) => trimmed.startsWith(keyword))) {
      if (outline) {
        const unit: ExecutableUnit = {
          kind: "examplesBlock", ownTestTags: pending, ruleTestTags: [], effective: false,
        };
        if (pending.length > 0) {units.push(unit);}
        examples = { unit, hasHeader: false };
        suggestions.push(...pendingSuggestions);
      }
      pending = [];
      pendingSuggestions = [];
      continue;
    }
    if (outline && examples && trimmed.startsWith("|") && parseRow(trimmed).length > 0) {
      if (!examples.hasHeader) {
        examples.hasHeader = true;
        continue;
      }
      if (!outline.hasRows) {
        outline.unit.effective = false;
        outline.hasRows = true;
      }
      if (examples.unit.ownTestTags.length > 0) {examples.unit.effective = true;}
      else {outline.unit.effective = true;}
      examples = undefined;
    }
  }

  return { featureTestTags, units, suggestions };
}

function tooManyTagsMessage(kind: ExecutableUnit["kind"]): string {
  const noun = kind === "examplesBlock" ? "Examples block" : kind === "outline" ? "Scenario Outline" : "scenario";
  return `This ${noun} carries more than one test tag; a unit maps to exactly one test.`;
}

/**
 * Grammar-driven tag-linting for a single `.feature` document (§3.4). Nothing Xray-specific; the
 * active adapter's `keyGrammar` supplies prefixes and key shape. Prefix-overlap is a config-level
 * problem surfaced elsewhere, so this returns nothing when the prefixes overlap.
 */
export function computeTagDiagnostics(text: string, grammar: KeyGrammar): TagDiagnostic[] {
  if (prefixesOverlap(grammar)) {
    return [];
  }
  const { featureTestTags, units, suggestions } = scanUnits(text, grammar);
  const diagnostics: TagDiagnostic[] = [];

  const warnings = new Map<TagRef, Set<string>>();
  const warn = (tag: TagRef, message: string): void => {
    const messages = warnings.get(tag) ?? new Set<string>();
    messages.add(message);
    warnings.set(tag, messages);
  };

  const inheritedTags = (unit: ExecutableUnit): TagRef[] =>
    (unit.kind === "examplesBlock" ? [] : [...featureTestTags, ...unit.ruleTestTags]);
  const keysByUnit = new Map<ExecutableUnit, Set<string>>();
  const unitsForKey = new Map<string, number>();
  for (const unit of units) {
    if (!unit.effective) {continue;}
    const keys = new Set([...inheritedTags(unit), ...unit.ownTestTags].map(({ key }) => key));
    keysByUnit.set(unit, keys);
    for (const key of keys) {
      unitsForKey.set(key, (unitsForKey.get(key) ?? 0) + 1);
    }
  }

  for (const unit of units) {
    const keys = keysByUnit.get(unit);
    for (const tag of unit.ownTestTags) {
      if (unit.ownTestTags.length > 1 || (keys && keys.size > 1 && keys.has(tag.key))) {
        warn(tag, tooManyTagsMessage(unit.kind));
      }
      if (keys?.has(tag.key) && (unitsForKey.get(tag.key) ?? 0) > 1) {
        warn(tag, `Test ${tag.key} is mapped on more than one scenario; no provider supports fanning one test across scenarios.`);
      }
    }
    if (!keys) {continue;}
    for (const tag of inheritedTags(unit)) {
      if (!keys.has(tag.key)) {continue;}
      if (keys.size > 1) {warn(tag, tooManyTagsMessage(unit.kind));}
      if ((unitsForKey.get(tag.key) ?? 0) > 1) {
        warn(tag, featureTestTags.includes(tag)
          ? `Feature-level test ${tag.key} is inherited by multiple scenarios; a test maps to exactly one scenario.`
          : `Rule-level test ${tag.key} is mapped on more than one scenario; a test maps to exactly one scenario.`);
      }
    }
  }

  for (const [tag, messages] of warnings) {
    for (const message of messages) {
      diagnostics.push({ ...toRange(tag), message, severity: "warning" });
    }
  }

  // A key-shaped tag missing its prefix links to nothing; suggest the prefixed form. Information,
  // not a warning: a bare key-shaped tag can be a legitimate team convention.
  for (const tag of suggestions) {
    const prefix = tag.kind === "req" ? grammar.reqPrefix : grammar.testPrefix;
    const noun = tag.kind === "req" ? "requirements" : "tests";
    diagnostics.push({
      ...toRange(tag),
      message: `Did you mean @${prefix}${tag.key}? Tags link to ${noun} only with the ${prefix} prefix.`,
      severity: "information",
    });
  }

  return diagnostics.sort((a, b) => a.line - b.line || a.startCol - b.startCol);
}

function toRange(tag: TagRef): { line: number; startCol: number; endCol: number } {
  return { line: tag.line, startCol: tag.startCol, endCol: tag.endCol };
}

function toVscodeSeverity(severity: TagDiagnosticSeverity): vscode.DiagnosticSeverity {
  return severity === "information"
    ? vscode.DiagnosticSeverity.Information
    : vscode.DiagnosticSeverity.Warning;
}

function isFeatureDoc(doc: vscode.TextDocument): boolean {
  return doc.uri.scheme === "file" && (doc.languageId === "gherkin" || doc.fileName.endsWith(".feature"));
}

const DEBOUNCE_MS = 300;

export class TagDiagnosticsProvider implements vscode.Disposable {
  public static readonly DIAGNOSTIC_SOURCE = "Specwright";
  public static readonly DIAGNOSTIC_CODE = "traceability-tag";

  private readonly collection: vscode.DiagnosticCollection;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(private readonly grammar: KeyGrammar) {
    this.collection = vscode.languages.createDiagnosticCollection("specwright-traceability-tags");
  }

  public start(): void {
    if (this.disposed) {return;}
    if (prefixesOverlap(this.grammar)) {
      vscode.window.showWarningMessage(
        `Traceability tag prefixes overlap ("${this.grammar.testPrefix}" vs "${this.grammar.reqPrefix}"); tag classification is ambiguous until they differ.`
      );
    }
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => this.refresh(doc)),
      vscode.workspace.onDidChangeTextDocument((e) => this.schedule(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.clear(doc))
    );
    for (const doc of vscode.workspace.textDocuments) {
      this.refresh(doc);
    }
  }

  private schedule(doc: vscode.TextDocument): void {
    if (this.disposed || !isFeatureDoc(doc)) {return;}
    const key = doc.uri.toString();
    const existing = this.timers.get(key);
    if (existing) {clearTimeout(existing);}
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        this.refresh(doc);
      }, DEBOUNCE_MS)
    );
  }

  private refresh(doc: vscode.TextDocument): void {
    if (this.disposed || !isFeatureDoc(doc)) {return;}
    const diagnostics = computeTagDiagnostics(doc.getText(), this.grammar).map((d) => {
      const diag = new vscode.Diagnostic(
        new vscode.Range(d.line, d.startCol, d.line, d.endCol),
        d.message,
        toVscodeSeverity(d.severity)
      );
      diag.source = TagDiagnosticsProvider.DIAGNOSTIC_SOURCE;
      diag.code = TagDiagnosticsProvider.DIAGNOSTIC_CODE;
      return diag;
    });
    this.collection.set(doc.uri, diagnostics);
  }

  private clear(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    this.collection.delete(doc.uri);
  }

  public dispose(): void {
    this.disposed = true;
    for (const [, timer] of this.timers) {clearTimeout(timer);}
    this.timers.clear();
    for (const d of this.disposables) {
      try { d.dispose(); } catch { /* ignore */ }
    }
    this.disposables.length = 0;
    this.collection.dispose();
  }
}
