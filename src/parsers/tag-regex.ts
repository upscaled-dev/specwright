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

export function tagTokens(line: string) {
  return tagLineContent(line).matchAll(new RegExp(TAG_TOKEN_PATTERN, "g"));
}
