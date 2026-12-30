import { createHash } from "node:crypto";
import { RE2JS } from "re2js";
import { escapeRegex } from "../utils/text";
import { TITLE_PATTERN_LIMIT, type StoryPatternRow } from "../webview/story-protocol";
import { criterionDefinition, localCriterionId } from "./criterion-id";
import { isJiraStepLine, MAX_CRITERIA, type JiraDefinition, type JiraPatternSource } from "./jira-story";

export const TITLE_PATTERN_WORK_LIMIT = 1_200_000;
const REGEX_PROGRAM_LIMIT = 1_024;
const REPEAT_PRODUCT_LIMIT = 256;
const TITLE_LIMIT = 500;

interface Captured {
  row: StoryPatternRow;
  titleKey?: string;
  builtIn?: JiraDefinition;
}

function compilePattern(pattern: string): RE2JS | string {
  if (!pattern.trim() || pattern.length > TITLE_PATTERN_LIMIT || /[\r\n]/u.test(pattern)) {
    return `Enter a one-line regular expression up to ${TITLE_PATTERN_LIMIT} characters.`;
  }
  let repeatProduct = 1;
  for (const [, min, max] of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/gu)) {
    repeatProduct *= Math.max(1, Number(max === "" ? min : max ?? min));
    if (repeatProduct > REPEAT_PRODUCT_LIMIT) {return "The regular expression uses too many counted repetitions.";}
  }
  try {
    const regex = RE2JS.compile(pattern);
    if (regex.programSize() > REGEX_PROGRAM_LIMIT) {return "The regular expression is too complex to preview.";}
    return Object.hasOwn(regex.namedGroups(), "title") ? regex : "Add a named title capture such as (?<title>.+).";
  } catch {
    return "Enter a valid regular expression. Backreferences and lookaround are unsupported.";
  }
}

function patternLines(source: JiraPatternSource) {
  return source.lines.flatMap((line, index) => {
    const text = line.text.trim();
    return line.complete && !line.code && !line.aside && text && !isJiraStepLine(text) ? [{ index, text }] : [];
  });
}

function capturedId(title: string): string {
  return createHash("sha256").update(title).digest("hex");
}

function counts(values: Iterable<string | undefined>): Map<string, number> {
  const result = new Map<string, number>();
  for (const value of values) {if (value) {result.set(value, (result.get(value) ?? 0) + 1);}}
  return result;
}

export function matchTitlePattern(source: JiraPatternSource, pattern: string, budget = { remaining: TITLE_PATTERN_WORK_LIMIT }) {
  const workNotice = "The regular expression and Jira field exceed the matching limit. Narrow the expression or field and retry.";
  if (!budget.remaining) {return { notice: workNotice, limited: true };}
  const regex = compilePattern(pattern);
  if (typeof regex === "string") {return { notice: regex };}
  const candidates = patternLines(source);
  const work = regex.programSize() * candidates.reduce((sum, { text }) => sum + text.length + 1, 0);
  if (work > budget.remaining) {return { notice: workNotice, limited: true };}
  budget.remaining -= work;
  const captures: Captured[] = [];
  const hasId = Object.hasOwn(regex.namedGroups(), "id");
  const matcher = regex.matcher("");
  for (const { index, text } of candidates) {
    matcher.resetMatcherInput(text);
    if (!matcher.matches()) {continue;}
    if (captures.length === MAX_CRITERIA) {return { notice: `More than ${MAX_CRITERIA} lines matched. Narrow the expression before applying it.` };}
    const raw = matcher.group("title") ?? "";
    const title = raw.trim();
    const row: StoryPatternRow = { line: index, source: text, title };
    const id = hasId ? matcher.group("id") : null;
    if (id !== null) {row.id = id;}
    const titleKey = title && title.length <= TITLE_LIMIT ? capturedId(raw) : undefined;
    if (!titleKey) {
      row.notice = `The title must contain 1 to ${TITLE_LIMIT} characters.`;
    } else if (id !== null && !localCriterionId(id)) {
      row.notice = "The captured ID is invalid. Use letters, digits or underscores.";
    }
    const builtIn = criterionDefinition(row.source);
    captures.push({ row, ...(titleKey ? { titleKey } : {}), ...(builtIn ? { builtIn } : {}) });
  }
  const lineCount = candidates.length;
  return { preview: (savedIds: Readonly<Record<string, string>>, manualIds: ReadonlyMap<number, string>) =>
    resolveMatches(source, captures, lineCount, savedIds, manualIds) };
}

function resolveMatches(source: JiraPatternSource, captures: readonly Captured[], lineCount: number,
  savedIds: Readonly<Record<string, string>>, manualIds: ReadonlyMap<number, string>) {
  const rows = captures.map(({ row, titleKey, builtIn }) => {
    const current = { ...row };
    if (row.id === undefined && titleKey) {
      current.manualId = manualIds.get(row.line) ?? savedIds[titleKey] ?? "";
      if (!localCriterionId(current.manualId)) {current.notice = current.manualId ? "Enter a valid stable ID." : "Needs a stable ID";}
    }
    return { row: current, titleKey, builtIn, id: localCriterionId(current.id ?? current.manualId ?? "") };
  });
  const titleCounts = counts(captures.map(match => match.titleKey));
  const idCounts = counts(rows.map(match => match.id));
  const matches = new Map<number, JiraDefinition>();
  const assignments: Record<string, string> = {};
  let builtInCount = 0;
  for (const { row, id, titleKey, builtIn } of rows) {
    if (row.manualId !== undefined && titleKey && (titleCounts.get(titleKey) ?? 0) > 1) {
      delete row.manualId;
      row.notice = "This title repeats. Give each criterion a unique title or an ID in Jira.";
    } else if (!row.notice && id) {
      if (builtIn?.id === id && source.builtIn.get(id)?.label === row.title) {
        builtInCount++;
        row.normalizedId = id;
        row.notice = "Already recognized as a built-in criterion";
      } else if (builtIn || source.reserved.has(id) || (idCounts.get(id) ?? 0) > 1) {
        row.notice = "This ID conflicts with another criterion. Use a unique ID.";
      } else {
        row.normalizedId = id;
        matches.set(row.line, { id, displayId: row.id ?? id, label: row.title });
        if (row.manualId !== undefined && titleKey) {assignments[titleKey] = id;}
      }
    }
  }
  const skipped = captures.length - matches.size - builtInCount;
  const tooMany = source.builtIn.size + matches.size > MAX_CRITERIA;
  const notice = tooMany ? `The pattern would exceed the ${MAX_CRITERIA}-criterion limit. Narrow the regular expression.`
    : captures.length ? `${matches.size} new criteria, ${builtInCount} built-in matches, ${skipped} matches skipped. ` +
    `${lineCount - captures.length} other lines left unchanged.` : "No lines matched this regular expression.";
  return { notice, matches, assignments, rows: rows.map(match => match.row), canApply: !tooMany && matches.size + builtInCount > 0 };
}

type Suggestion = { pattern: string; certain: boolean };

function observedFormat(line: string): Suggestion | undefined {
  const title = String.raw`(?<title>\S.*)`;
  const marked = /^(\[)(AC-[A-Z0-9_]+)(\][ \t]+)\S/iu.exec(line)
    ?? /^(\[AC)([0-9]+)(\][ \t]+)\S/iu.exec(line)
    ?? /^(AC[ \t]*)([0-9]+)([ \t]*[-:][ \t]+)\S/iu.exec(line)
    ?? /^()(AC-[A-Z0-9_]+)(:[ \t]+)\S/iu.exec(line);
  const custom = /^([A-Z][A-Z0-9 ]{0,23} \()([A-Z0-9_]+)(\)[ \t]+[|:-][ \t]+)\S/iu.exec(line);
  const withId = marked ?? custom;
  if (withId) {
    const [, prefix = "", id = "", separator = ""] = withId;
    const code = /^AC-/iu.test(id) ? "[Aa][Cc]-[A-Za-z0-9_]+" : /^\d+$/u.test(id) ? "[0-9]+" : "[A-Za-z0-9_]+";
    return { pattern: `^${escapeRegex(prefix)}(?<id>${code})${escapeRegex(separator)}${title}$`, certain: !!marked };
  }
  if (/^[0-9]+[.)][ \t]+\S/u.test(line)) {
    return { pattern: String.raw`^[0-9]+[.)][ \t]+${title}$`, certain: false };
  }
  const label = /^([A-Z][A-Z0-9 _-]{0,23}:[ \t]+)\S/iu.exec(line)?.[1];
  if (!label || /^(?:Note|Notes|Background|Examples|Description|Context|Summary|Issue):/iu.test(label)) {return undefined;}
  return { pattern: `^${escapeRegex(label)}${title}$`, certain: /^Scenario:/u.test(label) };
}

export function suggestTitlePattern(source: JiraPatternSource): string | undefined {
  const observed = patternLines(source).flatMap(({ text }) => {
    const suggestion = observedFormat(text);
    return suggestion ? [suggestion] : [];
  });
  const frequency = counts(observed.map(suggestion => suggestion.pattern));
  let best: string | undefined;
  let highest = 0;
  for (const { pattern, certain } of observed) {
    const count = frequency.get(pattern) ?? 0;
    if (count > highest && (certain || count >= 2)) {best = pattern; highest = count;}
  }
  return best;
}
