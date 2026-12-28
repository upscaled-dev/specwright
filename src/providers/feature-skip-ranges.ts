import { BACKGROUND_KEYWORD, EXAMPLES_KEYWORD, FEATURE_KEYWORD, RULE_KEYWORD, SCENARIO_KEYWORD, STEP_KEYWORDS } from "../parsers/gherkin-keywords";
import { docStringFenceState } from "../parsers/gherkin-slice";

export function computeSkipRanges(text: string): Set<number> {
  const skip = new Set<number>();
  const lines = text.split("\n");
  let docStringDelimiter: string | undefined;
  let inExamplesBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();

    const fence = docStringFenceState(docStringDelimiter, trimmed);
    docStringDelimiter = fence.fence;
    if (fence.inString) {
      skip.add(i);
      continue;
    }

    if (trimmed.length === 0) {
      skip.add(i);
      if (inExamplesBlock) {inExamplesBlock = false;}
      continue;
    }

    if (trimmed.startsWith("#")) {
      skip.add(i);
      continue;
    }

    if (trimmed.startsWith("|")) {
      skip.add(i);
      continue;
    }

    if (EXAMPLES_HEADER_RE.test(trimmed)) {
      skip.add(i);
      inExamplesBlock = true;
      continue;
    }

    if (inExamplesBlock) {
      if (SECTION_KEYWORDS_RE.test(trimmed)) {
        inExamplesBlock = false;
      } else {
        skip.add(i);
        continue;
      }
    }
  }

  return skip;
}

// The editor accepts incomplete section prefixes while typing and keeps the existing Examples-only
// skip policy. The structural parser uses full headers and supports both Examples keywords.
const examples = EXAMPLES_KEYWORD.slice(0, -1);
const EXAMPLES_HEADER_RE = new RegExp(String.raw`^${examples}\s*:`);
const sectionPrefixes = [FEATURE_KEYWORD, SCENARIO_KEYWORD, BACKGROUND_KEYWORD, RULE_KEYWORD]
  .map((keyword) => keyword.slice(0, -1));
const SECTION_KEYWORDS_RE = new RegExp(`^(?:${sectionPrefixes.join("|")}|${STEP_KEYWORDS}|@)`);
