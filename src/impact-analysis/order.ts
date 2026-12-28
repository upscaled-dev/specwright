import { selectWords, wordGroups } from "../framework-map/search";
import { STEP_KEYWORDS } from "../parsers/gherkin-keywords";
import type { MapNode } from "../webview/framework-map-protocol";
import { exceptionIn } from "./rule-comparison";

const keyword = new RegExp(`^(?:${STEP_KEYWORDS})\\s+`, "i");
const filler = new Set(["i", "the", "must", "should"]);
const unsupported = new Set(["not", "no", "never", "cannot", "without", "unless", "until", "if", "or", "and"]);
const workflowUnsupported = new Set([
  "but", "except", "exception", "exceptions", "otherwise", "else", "either", "neither", "nor",
  "then", "when", "whenever", "where", "wherever", "while", "provided", "assuming", "once", "although",
]);
const maxActions = 16;

// One label with each name split into its words, then with each name whole.
type Action = readonly [split: string, whole: string];

const sameAction = (a: Action, b: Action | undefined) => !!b && a.some((spelling) => b.includes(spelling));

function action(label: string, glossary: Map<string, string>, workflow = false): Action | null {
  // Operators, redaction and truncation markers are significant even inside quotes.
  if (!/^[\p{L}\p{M}\p{N}\s"]+\.?$/u.test(label)) {return null;}
  const parts = label.split('"');
  if (parts.length % 2 === 0 || (workflow && exceptionIn(label))) {return null;}
  const canonical = (word: string) => glossary.get(word) ?? word;
  const split: string[] = [];
  const whole: string[] = [];
  let hasActionWord = false;
  for (const [i, part] of parts.entries()) {
    if (i % 2) {split.push(`"${part}"`); whole.push(`"${part}"`); continue;}
    for (const group of wordGroups(part)) {
      const names = Array.from(selectWords([group]));
      if (names.some((word) => unsupported.has(word) || word === "before" || word === "after"
        || (workflow && workflowUnsupported.has(word)))) {return null;}
      const kept = names.filter((word) => !filler.has(word));
      if (!kept.length) {continue;}
      if (workflow && kept.some((word) => /\p{L}/u.test(word))) {hasActionWord = true;}
      split.push(...kept.map(canonical));
      whole.push(canonical(group[0]));
    }
  }
  return split.length && (!workflow || hasActionWord) ? [split.join(" "), whole.join(" ")] : null;
}

// Require two complete action labels. A title, definition or code hit cannot supply either action.
export function stepOrder(text: string, glossary: Map<string, string>) {
  const [lhs, connector, rhs, extra] = text.trim().split(/\s+(before|after)\s+/i);
  if (!lhs || !connector || !rhs || extra) {return undefined;}
  const left = action(lhs, glossary);
  const right = action(rhs, glossary);
  if (!left || !right || sameAction(left, right)) {return undefined;}
  const [first, second] = connector.toLowerCase() === "before" ? [left, right] : [right, left];

  // A supplied map can share one step across many scenarios. Tokenize it once per criterion.
  const labels = new Map<MapNode, Action | null>();
  return (scenario: MapNode, steps: readonly MapNode[]) => {
    let start: MapNode | undefined;
    let end: MapNode | undefined;
    for (const step of steps) {
      if (step.file !== scenario.file) {continue;}
      let label = labels.get(step);
      if (label === undefined) {
        label = action(step.title.replace(keyword, ""), glossary);
        labels.set(step, label);
      }
      if (!label) {continue;}
      if (sameAction(label, first)) {
        if (start) {return undefined;}
        start = step;
      }
      if (sameAction(label, second)) {
        if (end) {return undefined;}
        end = step;
      }
    }
    return start && end && start.line < end.line ? [start, end] : undefined;
  };
}

type WorkflowStep = { line: number; label: Action | null };

function align(actions: readonly Action[], steps: readonly WorkflowStep[]) {
  if (!steps.length) {return undefined;}
  // Each suffix length fits in one byte. A validated map has at most 50,000 nodes,
  // so the table has at most 17 * 50,001 bytes, including its final zero row.
  const width = actions.length + 1;
  const lengths = new Uint8Array((steps.length + 1) * width);
  let start = 0;
  let length = 0;
  for (let s = steps.length - 1; s >= 0; s--) {
    const label = steps[s]?.label;
    if (!label) {continue;} // A zero row prevents matches from crossing unsupported steps.
    const row = s * width;
    const next = row + width;
    for (let a = actions.length - 1; a >= 0; a--) {
      lengths[row + a] = sameAction(label, actions[a]) ? 1 + (lengths[next + a + 1] ?? 0)
        : Math.max(lengths[next + a] ?? 0, lengths[row + a + 1] ?? 0);
    }
    const available = lengths[row] ?? 0;
    if (available >= length) {
      start = s;
      length = available;
    }
  }
  if (!length) {return undefined;}

  const matches: { action: number; line: number }[] = [];
  let action = 0;
  let remaining = length;
  for (let s = start; remaining; s++) {
    const step = steps[s];
    if (!step) {break;}
    if (!step.label) {continue;}
    for (let a = action; a < actions.length; a++) {
      if (!sameAction(step.label, actions[a]) || lengths[(s + 1) * width + a + 1] !== remaining - 1) {continue;}
      matches.push({ action: a + 1, line: step.line });
      remaining--;
      action = a + 1;
      break;
    }
  }
  return { requested: actions.length, matches };
}

export function workflowOrder(glossary: Map<string, string>) {
  const labels = new Map<MapNode, Action | null>();
  const sorted = new Map<MapNode, WorkflowStep[]>();
  function sourceSteps(scenario: MapNode, steps: readonly MapNode[]) {
    const known = sorted.get(scenario);
    if (known) {return known;}
    // Cache at most one entry per graph edge, sharing normalized labels across cases.
    const local = steps.filter((step) => step.type === "Step" && step.file === scenario.file)
      .sort((a, b) => a.line - b.line);
    const ordered = local.some((step, i) => step.line === local[i - 1]?.line) ? [] : local.map((step) => {
      let label = labels.get(step);
      if (label === undefined) {
        label = /^But\s+/i.test(step.title) ? null : action(step.title.replace(keyword, ""), glossary, true);
        labels.set(step, label);
      }
      return { line: step.line, label };
    });
    sorted.set(scenario, ordered);
    return ordered;
  }

  return (text: string) => {
    const parts = text.trim().split(/\s+->\s+/);
    if (parts.length < 2 || parts.length > maxActions) {return undefined;}
    const actions = parts.map((part) => action(part, glossary, true)).filter((label) => label !== null);
    if (actions.length < parts.length) {return undefined;}

    return {
      complete(scenario: MapNode, steps: readonly MapNode[]) {
        let matched = 0;
        for (const { label } of sourceSteps(scenario, steps)) {
          if (!label) {matched = 0;}
          else if (sameAction(label, actions[matched])) {
            matched++;
            if (matched === actions.length) {return true;}
          }
        }
        return false;
      },
      explain(scenario: MapNode, steps: readonly MapNode[]) {
        return align(actions, sourceSteps(scenario, steps));
      },
    };
  };
}
