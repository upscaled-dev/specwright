import { CucumberExpression, NodeType, ParameterType, ParameterTypeRegistry } from "@cucumber/cucumber-expressions";
import { decodeStringLiteral } from "./step-definition-provider";

export interface LiteralCandidate {
  kind: "string" | "int" | "float";
  text: string;
  placeholder: string;
  stepStart: number;
  stepEnd: number;
}

// Consumes escapes first, so `\{` never opens a placeholder.
const PLACEHOLDER_RE = /\\.|\{([^}]*)\}/g;
const STRING_LITERAL_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const NUMERIC_LITERAL_RE = /(?<![A-Za-z0-9_."'])(-?\d+\.\d+|-?\d+)(?![A-Za-z0-9_."'])/g;

export function findLiteralCandidates(stepText: string): LiteralCandidate[] {
  const stringSpans: Array<{ start: number; end: number }> = [];
  const candidates: LiteralCandidate[] = [];

  STRING_LITERAL_RE.lastIndex = 0;
  let strMatch: RegExpExecArray | null = STRING_LITERAL_RE.exec(stepText);
  while (strMatch !== null) {
    const start = strMatch.index;
    const end = start + strMatch[0].length;
    stringSpans.push({ start, end });
    candidates.push({
      kind: "string",
      text: strMatch[0],
      placeholder: "{string}",
      stepStart: start,
      stepEnd: end,
    });
    strMatch = STRING_LITERAL_RE.exec(stepText);
  }

  NUMERIC_LITERAL_RE.lastIndex = 0;
  let numMatch: RegExpExecArray | null = NUMERIC_LITERAL_RE.exec(stepText);
  while (numMatch !== null) {
    const numText = numMatch[1] ?? "";
    const start = numMatch.index;
    const end = start + numText.length;
    numMatch = NUMERIC_LITERAL_RE.exec(stepText);
    if (isInsideAnySpan(start, end, stringSpans)) {continue;}
    const kind: "int" | "float" = numText.includes(".") ? "float" : "int";
    candidates.push({
      kind,
      text: numText,
      placeholder: kind === "float" ? "{float}" : "{int}",
      stepStart: start,
      stepEnd: end,
    });
  }

  candidates.sort((a, b) => a.stepStart - b.stepStart);
  return candidates;
}

function compile(pattern: string): CucumberExpression | undefined {
  const expression = decodeStringLiteral(pattern);
  const registry = new ParameterTypeRegistry();
  try {
    for (const [, name = ""] of expression.matchAll(PLACEHOLDER_RE)) {
      // A workspace's own parameter type is as unknown here as it is to the step matcher.
      if (!registry.lookupByTypeName(name)) {
        registry.defineParameterType(new ParameterType(name, /.+?/, null, String, false, false));
      }
    }
    return new CucumberExpression(expression, registry);
  } catch {
    return undefined;
  }
}

/**
 * Where `pattern`, as written in the source, spells out this literal of the step as plain text. Undefined
 * when a placeholder, optional text or an alternative holds it, or its placeholder would capture anything else.
 */
export function findLiteralInPattern(
  stepText: string,
  { text, stepStart, placeholder }: LiteralCandidate,
  pattern: string
): { start: number; end: number } | undefined {
  const syntax = compile(pattern)?.ast.nodes;
  if (!syntax) {return undefined;}
  // The library counts its offsets in code points.
  const lengthOf = (source: string): number => [...decodeStringLiteral(source)].length;
  for (let start = pattern.indexOf(text); start !== -1; start = pattern.indexOf(text, start + 1)) {
    const end = start + text.length;
    const before = pattern.slice(0, start);
    const from = lengthOf(before);
    const to = from + lengthOf(text);
    if (syntax.some((node) => node.type !== NodeType.text && node.start < to && node.end > from)) {continue;}
    // Plain text swapped for a placeholder that captures the same span cannot move any other captured value.
    const edited = compile(before + placeholder + pattern.slice(end))?.match(stepText);
    const added = edited?.[captureCount(before)]?.group;
    if (added?.start === stepStart && added.value === text) {return { start, end };}
  }
  return undefined;
}

/** How many values the pattern, as written in the source, passes to its handler. */
export function captureCount(pattern: string): number {
  return [...decodeStringLiteral(pattern).matchAll(PLACEHOLDER_RE)].filter(([, name]) => name !== undefined).length;
}

function isInsideAnySpan(
  start: number,
  end: number,
  spans: Array<{ start: number; end: number }>
): boolean {
  for (const span of spans) {
    if (start >= span.start && end <= span.end) {return true;}
  }
  return false;
}
