// Gherkin allows any non-whitespace in a tag (playwright-bdd relies on @retries:2,
// @timeout:5000, @fixture:foo, @mode:serial). We exclude `,` and `@` so comma-joined
// tags still split, and require a word/hyphen final char so trailing punctuation
// like ')' is not captured.
export const TAG_TOKEN_PATTERN = String.raw`@[^\s@,]*[\w-]`;

// Cucumber starts a tag-line comment at whitespace followed by #.
export function tagLineContent(line: string): string {
  const comment = line.search(/\s#/);
  return comment < 0 ? line : line.slice(0, comment);
}

const DEFAULT_TAG_TOKEN_RE = new RegExp(TAG_TOKEN_PATTERN, "g");
const PLAYWRIGHT_BDD_TAG_TOKEN_RE = /@[^@\s]+/g;

export function tagTokens(line: string, playwrightBddTags = false) {
  return tagLineContent(line).matchAll(playwrightBddTags ? PLAYWRIGHT_BDD_TAG_TOKEN_RE : DEFAULT_TAG_TOKEN_RE);
}

export function collectTagNames(lines: readonly string[], skip?: readonly boolean[]): Set<string> {
  const tags = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (skip?.[index]) {continue;}
    const trimmed = line.trim();
    if (!trimmed.startsWith("@")) {continue;}
    for (const match of tagTokens(trimmed)) {tags.add(match[0]);}
  }
  return tags;
}
