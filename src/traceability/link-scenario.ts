import { AuthoredTest, KeyGrammar, NewTestSpec, RemoteMetadataSnapshot } from "./contracts";
import { keyForPrefix, stateless } from "./tag-extraction";
import { docStringMask, EXAMPLES_KEYWORDS, SCENARIO_KEYWORDS, stripCr } from "../parsers/gherkin-slice";
import { tagLineContent, tagTokens } from "../parsers/tag-regex";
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

export type LinkEdit =
  | { kind: "unchanged" }
  | { kind: "replaceLine"; line: number; text: string }
  | { kind: "insertLine"; line: number; text: string };

const TAG_CLAIMING_KEYWORDS = ["Feature:", "Rule:", "Background:", ...SCENARIO_KEYWORDS, ...EXAMPLES_KEYWORDS];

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

function leadingWhitespace(line: string): string {
  return /^\s*/.exec(line)?.[0] ?? "";
}

/**
 * Idempotent placement of a provider tag above a scenario's keyword line. Re-running with the same
 * key is a no-op; a different key replaces the existing tag of that prefix in place (re-map); a
 * scenario with no such tag gets the tag appended to its nearest tag line, or a fresh tag line if it
 * has none. `prefix` selects which tag family is written and read, and defaults to the grammar's test
 * prefix. `scenarioLine` is 1-based (the tree's `ScenarioRef.line`).
 */
export function computeLinkEdit(
  lines: readonly string[],
  scenarioLine: number,
  key: string,
  grammar: KeyGrammar,
  prefix: string = grammar.testPrefix
): LinkEdit {
  const newTag = tagFor(prefix, key);
  const newKey = grammar.canonicalizeKey(key);

  const existing = tagsAbove(lines, scenarioLine, prefix, grammar)[0];
  if (existing) {
    if (existing.key === newKey) {
      return { kind: "unchanged" };
    }
    // The caller splits on "\n", so a CRLF line keeps a trailing "\r"; strip it here so replaceLine
    // text is EOL-free and the caller writes it in front of the document's own "\r\n".
    const line = stripCr(lines[existing.line] ?? "");
    const text = line.slice(0, existing.start) + newTag + line.slice(existing.end);
    return { kind: "replaceLine", line: existing.line, text };
  }

  // Every scenario inherits the Feature's tags, so a key placed there is already linked.
  const featureLine = lines.findIndex((line) => line.trim().startsWith("Feature:")) + 1;
  if (tagsAbove(lines, featureLine, prefix, grammar).some((tag) => tag.key === newKey)) {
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

export type UnlinkEdit =
  | { kind: "unchanged" }
  | { kind: "replaceLine"; line: number; text: string }
  | { kind: "deleteLine"; line: number };

/**
 * The removal twin of `computeLinkEdit`: strips the `@TEST_<key>` tag from a scenario's tag lines
 * (`prefix` selects the tag family, defaulting to the grammar's test prefix). When the tag shares its
 * line with other tags the token and one adjoining space go; when it is the only tag on the line the
 * whole line (and its terminator) goes; a key that isn't tagged is a no-op. `scenarioLine` is 1-based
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
  const line = stripCr(lines[found.line] ?? "");
  const content = tagLineContent(line);
  if ((content.slice(0, found.start) + content.slice(found.end)).trim() === "") {
    if (content.length === line.length) {return { kind: "deleteLine", line: found.line };}
    const comment = line.slice(content.length).trimStart();
    return { kind: "replaceLine", line: found.line, text: leadingWhitespace(line) + comment };
  }
  // Take one adjoining space with the token: the following space when there is one (so a leading or
  // interior tag closes up), otherwise the preceding space (a trailing tag).
  let { start, end } = found;
  if (end < content.length && line[end] === " ") {
    end += 1;
  } else if (start > 0 && line[start - 1] === " ") {
    start -= 1;
  }
  return { kind: "replaceLine", line: found.line, text: line.slice(0, start) + line.slice(end) };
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
