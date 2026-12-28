import { setImmediate as yieldToHost } from "node:timers/promises";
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
const DIGIT_RE = /[0-9]/;
const YIELD_INTERVAL_MS = 8;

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

/** Places eligible literals in source order, validating each spelling in the pattern only once. */
export async function placeLiterals(
  stepText: string,
  candidates: LiteralCandidate[],
  pattern: string,
  cancelled = () => false
): Promise<{ candidate: LiteralCandidate; start: number; end: number; capturesBefore: number }[]> {
  await yieldToHost();
  if (cancelled()) {return [];}
  const syntax = compile(pattern)?.ast.nodes;
  if (!syntax) {return [];}
  const special = syntax.filter((node) => node.type !== NodeType.text);
  const unescaped = !pattern.includes("\\");
  const exact = pattern === stepText && special.length === 0 && unescaped;
  const requiredText = unescaped && special.every((node) => node.type === NodeType.parameter);
  const byText = new Map<string, { placeholder: string; pending: Set<number> }>();
  for (const { text, stepStart, placeholder } of candidates) {
    const group = byText.get(text) ?? { placeholder, pending: new Set<number>() };
    group.pending.add(stepStart);
    byText.set(text, group);
  }

  const placements = new Map<number, { start: number; end: number; capturesBefore: number }>();
  // The library counts its offsets in code points.
  const decodedLength = (source: string): number => [...decodeStringLiteral(source)].length;
  let yieldAt = performance.now() + YIELD_INTERVAL_MS;
  for (const [text, { placeholder, pending }] of byText) {
    // In an exact plain pattern the surrounding text fixes both ends of the new capture.
    if (exact && compile(placeholder)?.match(text)?.[0]?.group.value !== text) {continue;}
    const wholeNumber = requiredText && placeholder !== "{string}";
    for (const start of exact ? pending : occurrences(pattern, text)) {
      if (performance.now() >= yieldAt) {
        await yieldToHost();
        yieldAt = performance.now() + YIELD_INTERVAL_MS;
      }
      if (cancelled()) {return [];}
      const end = start + text.length;
      if (exact) {
        placements.set(start, { start, end, capturesBefore: 0 });
        continue;
      }
      // Adjacent required digits would also appear next to the capture in the feature step.
      if (wholeNumber && (DIGIT_RE.test(pattern[start - 1] ?? "") || DIGIT_RE.test(pattern[end] ?? ""))) {continue;}
      const before = pattern.slice(0, start);
      if (special.length > 0) {
        const from = decodedLength(before);
        const to = from + decodedLength(text);
        if (special.some((node) => node.start < to && node.end > from)) {continue;}
      }
      // Plain text swapped for a placeholder that captures the same span cannot move any other captured value.
      const capturesBefore = captureCount(before);
      const edited = compile(before + placeholder + pattern.slice(end))?.match(stepText);
      const added = edited?.[capturesBefore]?.group;
      const stepStart = added?.start;
      if (stepStart === undefined || added?.value !== text || !pending.delete(stepStart)) {continue;}
      placements.set(stepStart, { start, end, capturesBefore });
      if (pending.size === 0) {break;}
    }
  }
  return candidates.flatMap((candidate) => {
    const placement = placements.get(candidate.stepStart);
    return placement ? [{ candidate, ...placement }] : [];
  });
}

function* occurrences(pattern: string, text: string): Iterable<number> {
  for (let start = pattern.indexOf(text); start !== -1; start = pattern.indexOf(text, start + 1)) {
    yield start;
  }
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
