import { AuthoredTest, KeyGrammar, NewTestSpec, RemoteMetadataSnapshot } from "./contracts";
import { keyForPrefix, stateless } from "./tag-extraction";
import { docStringMask, scenarioOutlineLines, stripCr } from "../parsers/gherkin-slice";
import { EXAMPLES_KEYWORDS, FEATURE_KEYWORD, RULE_KEYWORD, SCENARIO_BLOCK_KEYWORDS } from "../parsers/gherkin-keywords";
import { collectTagNames, tagLineContent, tagTokens } from "../parsers/tag-regex";
import { providerWarnings } from "./provider-warnings";

export interface LinkScenarioPick {
  readonly key: string;
  readonly summary?: string | undefined;
}

export function tagFor(prefix: string, key: string): string {
  return `@${prefix}${key}`;
}

// Issue keys read by number, so CALC-2 comes before CALC-10.
export const compareIssueKeys = new Intl.Collator(undefined, { numeric: true }).compare;

export function buildTestTag(grammar: KeyGrammar, key: string): string {
  return tagFor(grammar.testPrefix, key);
}

// The picker only ever offers keys already in the snapshot; free-text key entry is never a path
// here, so a missing/empty snapshot is the caller's cue to prompt for connect/sync instead.
export function linkScenarioPicks(snapshot: RemoteMetadataSnapshot): LinkScenarioPick[] {
  return [...snapshot.tests.values()]
    .map((test) => ({ key: test.key, summary: test.summary }))
    .sort((a, b) => compareIssueKeys(a.key, b.key));
}

type RefusedTagEdit = { kind: "refused"; reason: string };

// `lastLine` closes a replacement that spans lines; its `text` may hold fewer lines than it replaces.
export type LinkEdit =
  | { kind: "unchanged" }
  | { kind: "replaceLine"; line: number; lastLine?: number | undefined; text: string }
  | { kind: "insertLine"; line: number; text: string }
  | RefusedTagEdit;

const TAG_CLAIMING_KEYWORDS = [...SCENARIO_BLOCK_KEYWORDS, ...EXAMPLES_KEYWORDS];
// Capture a comma only when it separates this tag from another tag.
const NEXT_TAG_BOUNDARY = /^(?:(\s*,\s*)(?=@[^\s,@])|\s*(?=@|$))/;

// The 0-based tag lines the parser gives to the block opening at `blockLine` (1-based), top to bottom.
// It holds tags until a keyword line claims them, whatever sits between, so every tag edit looks as far.
function tagLinesAbove(lines: readonly string[], blockLine: number): number[] {
  const fenced = docStringMask(lines);
  const found: number[] = [];
  for (let i = blockLine - 2; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    if (fenced[i]) {
      continue;
    }
    if (TAG_CLAIMING_KEYWORDS.some((keyword) => line.startsWith(keyword))) {
      break;
    }
    if (line.startsWith("@")) {
      found.unshift(i);
    }
  }
  return found;
}

interface PlacedTag {
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly key: string;
}

function tagsAbove(lines: readonly string[], blockLine: number, prefix: string, grammar: KeyGrammar): PlacedTag[] {
  const keyShape = stateless(grammar.keyShape);
  return tagLinesAbove(lines, blockLine).flatMap((line) =>
    [...tagTokens(lines[line] ?? "")].flatMap((match) => {
      const key = keyForPrefix(match[0], prefix, keyShape, grammar.canonicalizeKey);
      return key === undefined ? [] : [{ line, start: match.index, end: match.index + match[0].length, key }];
    })
  );
}

// The name of each tag on the block's own lines, whatever its family; one inherited from a Feature or Rule is not its own.
export function ownTags(lines: readonly string[], blockLine: number): Set<string> {
  return collectTagNames(tagLinesAbove(lines, blockLine).map((line) => lines[line] ?? ""));
}

// The key of each test tag on the scenario's own lines, repeats included.
export function ownTestKeys(lines: readonly string[], scenarioLine: number, grammar: KeyGrammar): string[] {
  return tagsAbove(lines, scenarioLine, grammar.testPrefix, grammar).map((tag) => tag.key);
}

function opensExamples(lines: readonly string[], line: number): boolean {
  const target = lines[line - 1]?.trimStart() ?? "";
  return EXAMPLES_KEYWORDS.some((keyword) => target.startsWith(keyword));
}

function inheritedKeyScopes(
  lines: readonly string[], line: number, prefix: string, grammar: KeyGrammar, includeFeature = true
): { feature: string[]; rule: string[] } {
  if (prefix === grammar.testPrefix && opensExamples(lines, line)) {
    return { feature: [], rule: [] };
  }
  const fenced = docStringMask(lines);
  let featureLine = 0;
  let ruleLine = 0;
  for (let i = 0; i < line - 1; i++) {
    if (fenced[i]) {continue;}
    const trimmed = lines[i]?.trimStart() ?? "";
    if (includeFeature && trimmed.startsWith(FEATURE_KEYWORD)) {featureLine = i + 1;}
    if (trimmed.startsWith(RULE_KEYWORD)) {ruleLine = i + 1;}
  }
  return {
    feature: tagsAbove(lines, featureLine, prefix, grammar).map(({ key }) => key),
    rule: tagsAbove(lines, ruleLine, prefix, grammar).map(({ key }) => key),
  };
}

function inheritedKeys(
  lines: readonly string[], line: number, prefix: string, grammar: KeyGrammar, includeFeature = true
): string[] {
  const { feature, rule } = inheritedKeyScopes(lines, line, prefix, grammar, includeFeature);
  return [...new Set([...feature, ...rule])];
}

function enclosingOutlineLine(lines: readonly string[], line: number): number | undefined {
  if (!opensExamples(lines, line)) {return undefined;}
  const outline = [...scenarioOutlineLines(lines, docStringMask(lines))].filter((at) => at < line).at(-1);
  return outline === undefined ? undefined : outline + 1;
}

/** Test keys newly applied by any enclosing declaration, even if the scenario already carries the key. */
export function addedInheritedTestKeys(
  before: { lines: readonly string[]; line: number },
  after: { lines: readonly string[]; line: number },
  grammar: KeyGrammar,
): Set<string> {
  // A tagged Examples block supplies its own test links in place of the outline's.
  if (opensExamples(after.lines, after.line) && ownTestKeys(after.lines, after.line, grammar).length > 0) {
    return new Set();
  }
  const scopes = ({ lines, line }: typeof before) => {
    const outline = enclosingOutlineLine(lines, line);
    return {
      ...inheritedKeyScopes(lines, outline ?? line, grammar.testPrefix, grammar),
      outline: outline === undefined ? [] : ownTestKeys(lines, outline, grammar),
    };
  };
  const previous = scopes(before);
  const saved = scopes(after);
  const added = (left: readonly string[], right: readonly string[]): string[] => {
    const existing = new Set(left);
    return right.filter((key) => !existing.has(key));
  };
  return new Set([
    ...added(previous.feature, saved.feature),
    ...added(previous.rule, saved.rule),
    ...added(previous.outline, saved.outline),
  ]);
}

// Every test the scenario is linked to: its own, then those of its Feature and Rule. An Examples block with none
// of its own takes its outline's.
export function testKeys(lines: readonly string[], line: number, grammar: KeyGrammar): Set<string> {
  const own = ownTestKeys(lines, line, grammar);
  const outline = own.length === 0 ? enclosingOutlineLine(lines, line) : undefined;
  return outline === undefined ? new Set([...own, ...inheritedKeys(lines, line, grammar.testPrefix, grammar)])
    : testKeys(lines, outline, grammar);
}

export function inheritedTestRefusal(
  lines: readonly string[], line: number, grammar: KeyGrammar, requestedKey?: string
): string | undefined {
  // An existing scenario tag can still be remapped beneath a Feature tag.
  const includeFeature = requestedKey === undefined || ownTestKeys(lines, line, grammar).length === 0;
  const keys = inheritedKeys(lines, line, grammar.testPrefix, grammar, includeFeature);
  const requested = requestedKey === undefined ? undefined : grammar.canonicalizeKey(requestedKey);
  if (keys.some((key) => key !== requested)) {
    return `This scenario inherits test ${keys.join(", ")}. Edit the test tag on its Feature or Rule before changing this mapping.`;
  }
  return undefined;
}

function leadingWhitespace(line: string): string {
  return /^\s*/.exec(line)?.[0] ?? "";
}

/**
 * Idempotent placement of a provider tag above a scenario's keyword line. Re-running with the same
 * key is a no-op; a different key replaces the first existing tag of that prefix in place (re-map); a
 * scenario with no such tag gets the tag appended to its nearest tag line, or a fresh tag line if it
 * has none. `prefix` selects which tag family is written and read, and defaults to the grammar's test
 * prefix. `override` also removes every further tag of that prefix, so only a caller whose user agreed
 * to lose them sets it. `scenarioLine` is 1-based (the tree's `ScenarioRef.line`).
 */
export function computeLinkEdit(
  lines: readonly string[],
  scenarioLine: number,
  key: string,
  grammar: KeyGrammar,
  prefix: string = grammar.testPrefix,
  override = false
): LinkEdit {
  const newTag = tagFor(prefix, key);
  const newKey = grammar.canonicalizeKey(key);

  const [first, ...others] = tagsAbove(lines, scenarioLine, prefix, grammar);
  if (first) {
    const extra = override ? others : [];
    if (extra.length === 0 && first.key === newKey) {
      return { kind: "unchanged" };
    }
    const lastLine = extra.at(-1)?.line;
    const block: (string | undefined)[] = lines.slice(first.line, (lastLine ?? first.line) + 1);
    // Last to first, so each edit leaves the recorded positions before it valid.
    for (const tag of extra.reverse()) {
      const index = tag.line - first.line;
      const remaining = withoutTag(block[index] ?? "", tag);
      if (typeof remaining === "object") {return remaining;}
      block[index] = remaining;
    }
    const line = block[0] ?? "";
    if (lastLine !== undefined && !NEXT_TAG_BOUNDARY.test(tagLineContent(line).slice(first.end))) {
      return unsafeTagEdit(first.line);
    }
    block[0] = line.slice(0, first.start) + newTag + line.slice(first.end);
    if (lastLine !== undefined) {
      for (const [index, kept] of block.entries()) {
        const at = first.line + index;
        if (kept !== lines[at] && !validTagRemainder(kept)) {return unsafeTagEdit(at);}
      }
    }
    // The caller splits on "\n", so a CRLF line keeps a trailing "\r"; strip the last one here so the
    // text ends EOL-free and the caller writes it in front of the document's own "\r\n".
    const text = stripCr(block.filter((kept) => kept !== undefined).join("\n"));
    return { kind: "replaceLine", line: first.line, lastLine, text };
  }

  if (inheritedKeys(lines, scenarioLine, prefix, grammar).includes(newKey)) {
    return { kind: "unchanged" };
  }

  return appendTags(lines, scenarioLine, newTag);
}

export function appendTags(lines: readonly string[], scenarioLine: number, newTag: string): LinkEdit {
  const scenIdx = scenarioLine - 1;
  const nearest = tagLinesAbove(lines, scenarioLine).at(-1);
  if (nearest !== undefined) {
    const line = stripCr(lines[nearest] ?? "");
    const content = tagLineContent(line);
    const tags = content.trimEnd();
    const comment = content.length === line.length ? "" : line.slice(tags.length);
    return { kind: "replaceLine", line: nearest, text: `${tags} ${newTag}${comment}` };
  }

  return { kind: "insertLine", line: scenIdx, text: `${leadingWhitespace(lines[scenIdx] ?? "")}${newTag}` };
}

function unsafeTagEdit(line: number): RefusedTagEdit {
  return {
    kind: "refused",
    reason: `the tag on line ${line + 1} cannot be edited safely. Separate tags with spaces and move any stray punctuation into a # comment, then try again.`,
  };
}

// A remaining tag line must start with @ and have no whitespace inside its Gherkin tags.
function validTagRemainder(line: string | undefined): boolean {
  return line === undefined || line.trimStart().startsWith("#") || /^\s*(?:@[^@\s]+\s*)+$/.test(tagLineContent(line));
}

// The line once `tag` is gone, or undefined when nothing else was on it.
function withoutTag(line: string, tag: PlacedTag): string | RefusedTagEdit | undefined {
  const content = tagLineContent(line);
  const before = content.slice(0, tag.start);
  const after = content.slice(tag.end);
  const leftComma = /(?<=[^\s,@])\s*,\s*$/.exec(before)?.[0];
  const boundary = NEXT_TAG_BOUNDARY.exec(after);
  const rightComma = boundary?.[1];
  if (!boundary || (!leftComma && !rightComma && /,\s*$/.test(before))) {
    return unsafeTagEdit(tag.line);
  }
  if ((before + after).trim() === "") {
    return content.length === line.length ? undefined : leadingWhitespace(line) + line.slice(content.length).trimStart();
  }
  let { start, end } = tag;
  if (rightComma && !/^\s/.test(leftComma ?? "")) {
    end += rightComma.length;
  } else if (leftComma) {
    start -= leftComma.length;
    // Whitespace before a comma would put whitespace inside a Cucumber tag. When both gaps
    // contain commas, keep one next to the preceding tag.
    if (rightComma) {end += rightComma.length - rightComma.trimStart().length;}
  } else if (/^[ \t]/.test(after)) {
    end += 1;
  } else if (before.trim() && /[ \t]$/.test(before)) {
    start -= 1;
  }
  return line.slice(0, start) + line.slice(end);
}

export type UnlinkEdit =
  | { kind: "unchanged" }
  | { kind: "replaceLine"; line: number; text: string }
  | { kind: "deleteLine"; line: number }
  | RefusedTagEdit;

/**
 * The removal twin of `computeLinkEdit`: strips the `@TEST_<key>` tag from a scenario's tag lines
 * (`prefix` selects the tag family, defaulting to the grammar's test prefix). When the tag shares its
 * line with other tags the token and an adjoining separator go; when it is the only tag on the line
 * the line goes unless it has a comment. A key that isn't tagged is a no-op. `scenarioLine` is 1-based
 * (the tree's `ScenarioRef.line`).
 */
export function computeUnlinkEdit(
  lines: readonly string[],
  scenarioLine: number,
  key: string,
  grammar: KeyGrammar,
  prefix: string = grammar.testPrefix
): UnlinkEdit {
  const target = grammar.canonicalizeKey(key);
  const found = tagsAbove(lines, scenarioLine, prefix, grammar).find((tag) => tag.key === target);
  if (found === undefined) {
    return { kind: "unchanged" };
  }

  // EOL-free for the same reason as in computeLinkEdit.
  const text = withoutTag(stripCr(lines[found.line] ?? ""), found);
  if (typeof text === "object") {return text;}
  if (!validTagRemainder(text)) {return unsafeTagEdit(found.line);}
  return text === undefined
    ? { kind: "deleteLine", line: found.line }
    : { kind: "replaceLine", line: found.line, text };
}

export interface AuthorScenarioTestUi {
  // The pre-confirm modal: resolves true only on the explicit affirmative. NO authoring write fires
  // before this resolves true (a unit test pins the dismiss → no-mutation contract).
  confirm(): Promise<boolean>;
  info(message: string): void;
  error(message: string): void;
}

export interface AuthorScenarioTestDeps {
  createTest(spec: NewTestSpec, signal?: AbortSignal): Promise<AuthoredTest>;
  insertTag(key: string): Promise<void>;
  merge(key: string): void;
}

/**
 * One scenario's create-and-tag sequence, shared by the single create flow and the bulk one. Order is
 * load-bearing: create → (only with a readable key) insert the tag → additive merge. A create that
 * returns no key still happened remotely, so it comes back untagged and unmerged for the caller to
 * report rather than tagged with a key we can't trust.
 */
export async function createAndTagTest(
  spec: NewTestSpec,
  deps: AuthorScenarioTestDeps,
  signal?: AbortSignal
): Promise<AuthoredTest> {
  const created = await deps.createTest(spec, signal);
  if (created.key !== undefined) {
    await deps.insertTag(created.key);
    deps.merge(created.key);
  }
  return created;
}

/**
 * The create-from-scenario flow, isolated from VS Code so the confirm gate and the keyless-response
 * handling are unit-testable. Nothing is written before the confirm resolves true; the create itself
 * runs through `createAndTagTest`. A create that returns no key is surfaced (with the issue id if
 * present) rather than dropped.
 */
export async function authorScenarioTest(
  spec: NewTestSpec,
  providerLabel: string,
  ui: AuthorScenarioTestUi,
  deps: AuthorScenarioTestDeps,
  signal?: AbortSignal
): Promise<AuthoredTest | undefined> {
  if (!(await ui.confirm())) {
    return undefined;
  }
  const created = await createAndTagTest(spec, deps, signal);
  if (created.key === undefined) {
    const idNote = created.issueId !== undefined ? ` (issue id ${created.issueId})` : "";
    ui.error(
      `The ${providerLabel} test was created${idNote} but its key could not be read back, so the tag was not inserted: add it by hand.`
    );
    return created;
  }
  const base = `Created ${created.key} and linked this scenario.`;
  const warnings = providerWarnings(created.warnings);
  ui.info(warnings.count > 0 ? `${base} ${warnings.summary} logged.` : base);
  return created;
}
