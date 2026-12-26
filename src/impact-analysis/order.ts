import { words } from "../framework-map/search";
import { STEP_KEYWORDS } from "../providers/step-keywords";
import type { MapNode } from "../webview/framework-map-protocol";

const keyword = new RegExp(`^(?:${STEP_KEYWORDS})\\s+`, "i");
const filler = new Set(["i", "the", "must", "should"]);
const unsupported = new Set(["not", "no", "never", "cannot", "without", "unless", "until", "if", "or", "and"]);

// Require two complete action labels. A title, definition or code hit cannot supply either action.
export function stepOrder(text: string, glossary: Map<string, string>) {
  const [lhs, connector, rhs, extra] = text.trim().split(/\s+(before|after)\s+/i);
  if (!lhs || !connector || !rhs || extra) {return undefined;}
  const action = (label: string) => {
    // Dropping operators or redaction markers could make different actions identical.
    if (!/^[\p{L}\p{M}\p{N}\s"]+\.?$/u.test(label)) {return "";}
    const parts = label.split('"');
    if (parts.length % 2 === 0) {return "";}
    const tokens: string[] = [];
    for (const [i, part] of parts.entries()) {
      if (i % 2) {tokens.push(`"${part}"`); continue;}
      for (const word of words(part)) {
        if (unsupported.has(word) || word === "before" || word === "after") {return "";}
        if (!filler.has(word)) {tokens.push(glossary.get(word) ?? word);}
      }
    }
    return tokens.join(" ");
  };
  const left = action(lhs);
  const right = action(rhs);
  if (!left || !right || left === right) {return undefined;}
  const [first, second] = connector.toLowerCase() === "before" ? [left, right] : [right, left];

  // A supplied map can share one step across many scenarios. Tokenize it once per criterion.
  const labels = new Map<MapNode, string>();
  return (scenario: MapNode, steps: readonly MapNode[]) => {
    let start: MapNode | undefined;
    let end: MapNode | undefined;
    for (const step of steps) {
      if (step.file !== scenario.file) {continue;}
      let label = labels.get(step);
      if (label === undefined) {
        label = action(step.title.replace(keyword, ""));
        labels.set(step, label);
      }
      if (label === first) {
        if (start) {return undefined;}
        start = step;
      }
      if (label === second) {
        if (end) {return undefined;}
        end = step;
      }
    }
    return start && end && start.line < end.line ? [start, end] : undefined;
  };
}
