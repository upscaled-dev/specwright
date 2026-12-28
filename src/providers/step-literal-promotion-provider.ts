import * as vscode from "vscode";
import type * as t from "@babel/types";
import { inferParameters } from "../generators/step-stub-generator";
import type { InlineHandler } from "../framework-map/bindings";
import { inspectModule, parserOptions } from "../framework-map/calls";
import { syntax } from "../framework-map/handlers";
import type { StepRegistration } from "../framework-map/matching";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { StepResolver, ParsedStepDefWithFile, ParsedFeatureStep } from "./step-resolver";
import { STEP_KEYWORDS } from "../parsers/gherkin-keywords";
import {
  captureCount,
  findLiteralCandidates,
  LiteralCandidate,
  placeLiterals,
} from "./step-literal-promotion-helpers";

const TYPESCRIPT_FILE_RE = /\.[cm]?ts$/i;
const STEP_LINE_RE = new RegExp(String.raw`^(\s*(?:${STEP_KEYWORDS})\s+).+?\s*$`);

export class StepLiteralPromotionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [vscode.CodeActionKind.RefactorRewrite];

  private readonly resolver: StepResolver;
  private readonly stepGlobs: string[];
  private readonly logger: Logger;

  constructor(resolver: StepResolver, stepGlobs: string[], logger?: Logger) {
    this.resolver = resolver;
    this.stepGlobs = stepGlobs;
    this.logger = logger ?? Logger.create();
  }

  public async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    _context?: vscode.CodeActionContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.CodeAction[] | undefined> {
    const cancelled = (): boolean => token?.isCancellationRequested ?? false;
    if (cancelled()) {return undefined;}
    const cursorLine = range.start.line;
    const featureText = document.getText();
    const step = findFeatureStep(this.resolver.parseFeatureSteps(featureText), cursorLine);
    if (!step) {return undefined;}

    const lineText = document.lineAt(cursorLine).text;
    const stepPrefix = STEP_LINE_RE.exec(lineText)?.[1];
    if (!stepPrefix) {return undefined;}

    const defs = await this.safeLoadDefs();
    if (cancelled() || !defs) {return undefined;}

    const matches = this.resolver.findStepMatches(step.text, defs);
    if (matches.length !== 1) {return undefined;}
    const match = matches[0];
    if (!match) {return undefined;}
    if (match.isRegex) {return undefined;}

    const candidates = filterCandidatesByCursor(
      findLiteralCandidates(step.text),
      range.start.character,
      stepPrefix.length
    );
    if (candidates.length === 0) {return undefined;}
    const placed = await placeLiterals(step.text, candidates, match.pattern, cancelled);
    if (cancelled()) {return undefined;}
    if (placed.length === 0) {return [];}

    const defDoc = await this.safeOpenDef(match.filePath);
    if (cancelled() || !defDoc) {return undefined;}
    const definition = await this.safeFindDefinition(defDoc, match, cancelled);
    if (cancelled() || !definition) {return undefined;}

    const identifiers = identifierNames(definition.handler);
    const capturesTotal = captureCount(match.pattern);
    const at = (offset: number): vscode.Position => defDoc.positionAt(offset);
    const actions: vscode.CodeAction[] = [];
    for (const { candidate, start, end, capturesBefore } of placed) {
      if (cancelled()) {return undefined;}
      // In a template literal the placeholder would complete a `${...}` interpolation.
      if (definition.template && match.pattern[start - 1] === "$") {continue;}
      // For string candidates the quotes are part of the literal: cucumber's
      // {string} consumes them, so the def edit must replace the quoted span.
      const parameter = parameterInsertion(definition, {
        before: capturesBefore,
        total: capturesTotal,
      }, parameterFor(candidate, defDoc.uri.fsPath, identifiers));
      if (!parameter) {continue;}

      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        defDoc.uri,
        new vscode.Range(at(definition.patternStart + start), at(definition.patternStart + end)),
        candidate.placeholder
      );
      edit.insert(defDoc.uri, at(parameter.offset), parameter.text);
      const action = new vscode.CodeAction(
        `Convert ${candidate.text} to ${candidate.placeholder} parameter`,
        vscode.CodeActionKind.RefactorRewrite
      );
      action.edit = edit;
      actions.push(action);
    }
    return actions;
  }

  private async safeLoadDefs(): Promise<ParsedStepDefWithFile[] | undefined> {
    try {
      return await this.resolver.loadAllStepDefs(this.stepGlobs);
    } catch (error) {
      this.logger.warn("StepLiteralPromotionProvider: failed to load step defs", {
        error: errMsg(error),
      });
      return undefined;
    }
  }

  private async safeOpenDef(filePath: string): Promise<vscode.TextDocument | undefined> {
    try {
      return await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    } catch (error) {
      this.logger.warn("StepLiteralPromotionProvider: failed to open def file", {
        filePath,
        error: errMsg(error),
      });
      return undefined;
    }
  }

  private async safeFindDefinition(
    defDoc: vscode.TextDocument,
    match: ParsedStepDefWithFile,
    cancelled: () => boolean
  ): Promise<InlineDefinition | undefined> {
    try {
      const { parse } = await import("@babel/parser");
      if (cancelled()) {return undefined;}
      return findInlineDefinition(defDoc.getText(), parse, match);
    } catch (error) {
      this.logger.warn("StepLiteralPromotionProvider: failed to parse def file", {
        filePath: match.filePath,
        error: errMsg(error),
      });
      return undefined;
    }
  }
}

function findFeatureStep(steps: ParsedFeatureStep[], line: number): ParsedFeatureStep | undefined {
  for (const s of steps) {
    if (s.line === line) {return s;}
  }
  return undefined;
}

function filterCandidatesByCursor(
  candidates: LiteralCandidate[],
  cursorChar: number,
  stepTextStartCol: number
): LiteralCandidate[] {
  if (cursorChar < stepTextStartCol) {return candidates;}
  const relative = cursorChar - stepTextStartCol;
  const hit = candidates.find((c) => relative >= c.stepStart && relative < c.stepEnd)
    ?? candidates.find((c) => relative === c.stepEnd);
  return hit ? [hit] : candidates;
}

interface InlineDefinition {
  /** Offset of the pattern's first character, inside the quotes. */
  patternStart: number;
  template: boolean;
  handler: InlineHandler;
  /** Offsets of the opening parenthesis of the handler's parameter list. */
  open: { start: number; end: number };
}

// A named handler is left out: other definitions may share it, so its parameters are not this step's to change.
function findInlineDefinition(
  source: string,
  parse: typeof import("@babel/parser").parse,
  { line, pattern }: ParsedStepDefWithFile
): InlineDefinition | undefined {
  const { program, tokens } = parse(source, { ...parserOptions, tokens: true });
  const registrations = new Map<t.Node, StepRegistration>();
  inspectModule(program, source, registrations);
  const found = [...registrations].flatMap(([call, definition]) => {
    if (call.type !== "CallExpression" || definition.line !== line) {return [];}
    const patternStart = (call.arguments[0]?.start ?? 0) + 1;
    const raw = source.slice(patternStart, (call.arguments[0]?.end ?? 0) - 1);
    return raw === pattern ? [{ patternStart, handler: call.arguments.at(-1) }] : [];
  });
  const [only] = found;
  const handler = only?.handler;
  if (!only || found.length > 1 || (handler?.type !== "ArrowFunctionExpression" && handler?.type !== "FunctionExpression")) {
    return undefined;
  }
  const from = handler.typeParameters?.end ?? handler.start ?? 0;
  const open = tokens?.find((token) => token.start >= from && token.type.label === "(");
  return open && { patternStart: only.patternStart, template: source[only.patternStart - 1] === "`", handler, open };
}

function parameterFor(candidate: LiteralCandidate, filePath: string, identifiers: ReadonlySet<string>): string {
  const [inferred] = inferParameters(candidate.text).params;
  const base = inferred?.name ?? "value";
  let name = base;
  for (let suffix = 2; identifiers.has(name); suffix += 1) {name = `${base}${suffix}`;}
  return inferred && TYPESCRIPT_FILE_RE.test(filePath) ? `${name}: ${inferred.type}` : name;
}

/**
 * Where the promoted value joins the handler: captured values arrive in pattern order, after the fixtures
 * object if the handler takes one. Undefined when the handler does not show which of the two it takes, or
 * skips an earlier capture whose value the new parameter would then receive.
 */
function parameterInsertion(
  { handler, open }: InlineDefinition,
  captures: { before: number; total: number },
  parameter: string
): { offset: number; text: string } | undefined {
  const params = handler.params.filter((param) => param.type !== "Identifier" || param.name !== "this");
  const [first] = params;
  if (!first) {
    return captures.total === 0 && handler.type === "ArrowFunctionExpression"
      ? { offset: open.end, text: `{}, ${parameter}` }
      : undefined;
  }
  // `value => ...` has no parentheses to add a second parameter to.
  if (open.start > (first.start ?? 0)) {return undefined;}

  const fixtures = (first.type === "AssignmentPattern" ? first.left : first).type === "ObjectPattern";
  // playwright-bdd rejects a fixtures argument that is not destructured, so any other first parameter is a value.
  if (!fixtures && params.length !== captures.total) {return undefined;}
  const index = (fixtures ? 1 : 0) + captures.before;
  // A TypeScript parameter marked `?` must follow required parameters.
  if (params.slice(0, index).some((param) => "optional" in param && param.optional)) {return undefined;}
  const next = params[index];
  if (next) {return { offset: next.start ?? 0, text: `${parameter}, ` };}
  const last = params.at(-1);
  if (params.length < index || !last || last.type === "RestElement") {return undefined;}
  return { offset: last.end ?? 0, text: `, ${parameter}` };
}

function identifierNames(handler: InlineHandler): Set<string> {
  const used = new Set<string>();
  for (const node of syntax(handler, () => true)) {
    if (node.type === "Identifier") {used.add(node.name);}
  }
  return used;
}
