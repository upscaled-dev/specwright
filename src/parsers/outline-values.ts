import { replaceBounded } from "../utils/text";

// Older title and stub consumers accept a literal "<" in a placeholder name. Diagnostics
// additionally require a name without whitespace. Keep those policies on one token shape.
function placeholderPattern(excluded = "", repetition: "+" | "*" = "+"): RegExp {
  return new RegExp(`<([^>${excluded}]${repetition})>`, "g");
}

export const OUTLINE_PLACEHOLDER_RE = placeholderPattern("<");
export const DIAGNOSTIC_PLACEHOLDER_RE = placeholderPattern(String.raw`<\s`);
export const LEGACY_OUTLINE_PLACEHOLDER_RE = placeholderPattern();
export const OUTLINE_GREP_PLACEHOLDER_RE = placeholderPattern("", "*");

export function hasOutlinePlaceholder(text: string): boolean {
  return text.search(LEGACY_OUTLINE_PLACEHOLDER_RE) >= 0;
}

/** Apply one Examples row using the same placeholder substitution Gherkin uses for pickles. */
export function substituteOutlineValues(
  text: string,
  headers: readonly string[],
  values: readonly string[],
  limit?: number
): string {
  if (limit !== undefined) {
    return replaceBounded(text, OUTLINE_PLACEHOLDER_RE, limit, (token) => values[headers.indexOf(token[1] ?? "")] ?? token[0]);
  }
  let substituted = text;
  for (const [index, value] of values.entries()) {
    const header = headers[index];
    if (header) {substituted = substituted.replaceAll(`<${header}>`, () => value);}
  }
  return substituted;
}
