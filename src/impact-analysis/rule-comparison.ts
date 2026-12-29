import { truncate } from "../utils/text";
import { exceptionIn, guardWords } from "./rule-wording";

export const maxRulePassageLength = 8_192;
const units = new Set(["USD", "EUR", "GBP", "CAD", "AUD"]);
const operatorNames = {
  ">": ">", "above": ">", "greater than": ">", "more than": ">",
  ">=": ">=", "≥": ">=", "at least": ">=",
  "<": "<", "below": "<", "less than": "<",
  "<=": "<=", "≤": "<=", "at most": "<=",
  "=": "=", "equal to": "=",
} as const;
const fields = ["actor", "action", "obligation", "polarity", "scope", "condition", "boundary", "unit", "exception", "order"] as const;
type Field = typeof fields[number];
type Span = { start: number; end: number; text: string };
type Part = { span: Span; key: string };
type Operator = typeof operatorNames[keyof typeof operatorNames];
type Interval = { lower?: bigint; upper?: bigint };
type Condition = { mode: string; subject: string; value: string };
type Threshold = { operator: Operator; unit: string; amount: bigint | undefined; span: Span; unitSpan: Span | undefined };
type Constraint = { first: Threshold; second?: Threshold; span: Span };
type Question = {
  kind: "ambiguity" | "exceptions" | "scope" | "units" | "unsupported";
  prompt: string;
  before?: Span;
  after?: Span;
};
// Where reading stopped. The slot is absent when a misplaced guard or exception hides it, and the span when no text is at fault.
type Unread = { slot?: "actor" | "obligation" | "action" | "scope" | "condition" | "second rule"; span?: Span | undefined };
type Parsed = {
  parts: Partial<Record<Field, Part>>;
  constraint?: Constraint;
  reference?: Span;
  vague: Span | undefined;
  unread: Unread | undefined;
};
type Value = { value: string; unit: string };
type Boundary = Value & { beforeApplies: boolean; afterApplies: boolean };

const numericTail = /(?<op>>=|<=|[><=≥≤]|\b(?:above|below|at\s+least|at\s+most|greater\s+than|more\s+than|less\s+than|equal\s+to)\b)\s*(?:(?<unit>[A-Z]{3}|[$€£¥])\s*)?(?<amount>[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/di;
const vagueTime = /\b(?:quickly|promptly|soon|timely|as soon as possible)\b/i;
const unresolvedReference = /\b(?:it|its|they|their|them|you|your|we|our|us|he|she|him|her|his|i|me|my|this|that|these|those)\b/i;

// A firm answer needs every word below. A word nobody listed becomes a question, so a missing entry costs an answer and never
// makes one wrong. Leave out words that count, negate, hedge or point elsewhere, such as "others", "remainder" and "latter".
const oneOf = (words: string) => `(?:${words.replaceAll(" ", "|")})`;
const modals = oneOf("must shall should may");
const scopeWords = oneOf("for in within");
const actors = oneOf("application approver bank buyer cashier clerk customer lender manager merchant partner platform processor "
  + "provider reviewer seller service shop store system teller user vendor");
// The amount must only select items. Leave out a verb whose amount can be how much to act on, as in "approve", "block" or "keep".
const itemVerbs = oneOf("audit decline flag inspect refuse reject review");
const item = oneOf("account claim deposit expense invoice order payment payout purchase refund transaction transfer withdrawal");
const measure = oneOf("amount balance cost price total value");
const regions = oneOf("africa asia australia britain canada europe");
const customerKinds = oneOf("business corporate domestic existing new overseas");
const states = oneOf("active closed frozen open overdue pending unpaid");
const frame = {
  actor: new RegExp(`^the ${actors}$`),
  action: new RegExp(`^${itemVerbs} (?:the )?${item}s?$`),
  scope: new RegExp(`^(?:in ${regions}|for (?:${customerKinds} )?customers)$`),
  subject: new RegExp(`^(?:the )?(?:${item}|(?:${item} )?${measure})$`),
  state: new RegExp(`^${states}$`),
  // Order never yields a conflict or an amount. Two words leave no room to qualify "before" or "after".
  step: /^\p{L}+ \p{L}+$/u,
};

// Any word the frame uses in any slot. It only picks the word a question names.
const known = new RegExp(`^(?:the|is|in|for|not|${modals}|${guardWords}|customers|${actors}|${itemVerbs}|${item}s?|${measure}|${regions}|${customerKinds}|${states}|${
  oneOf([...Object.keys(operatorNames), ...units].join(" "))}|[$€£¥]?[+-]?[\\d.,]*\\d)$`, "i");

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

function span(source: string, start = 0, end = source.length): Span {
  const text = source.slice(start, end);
  const trimStart = text.trimStart();
  const trimmed = trimStart.trimEnd();
  const from = start + text.length - trimStart.length;
  return { text: trimmed, start: from, end: from + trimmed.length };
}

// Punctuation around a word is not part of it. A percent sign is, because it changes what a number means.
const punctuation = ".,;:!?()\"'“”‘’";
function wordsIn(source: string, fragment: Span) {
  return [...fragment.text.matchAll(new RegExp(`[^\\s${punctuation}](?:\\S*[^\\s${punctuation}])?`, "g"))]
    .map(({ 0: word, index }) => span(source, fragment.start + index, fragment.start + index + word.length));
}

function unknownIn(source: string, fragment: Span) {
  return wordsIn(source, fragment).find(word => !known.test(word.text));
}

function unreadIn(source: string, fragment: Span) {
  return unknownIn(source, fragment) ?? (wordsIn(source, fragment).length ? fragment : undefined);
}

// "May" with a capital is read as the month.
function hasObligation(text: string) {
  return new RegExp(`\\b${modals}\\b`, "i").test(text.replaceAll("May", ""));
}

function secondRule(source: string) {
  return [...source.matchAll(/(?:[^.;!?\n]|[.;!?](?=\S))+/g)]
    .map(({ 0: sentence, index }) => span(source, index, index + sentence.length))
    .filter(sentence => hasObligation(sentence.text))[1];
}

function withoutObligation(source: string, main: Span): Unread {
  const word = unknownIn(source, main);
  if (hasObligation(source)) {
    // A guard or exception ended the clause before its obligation. The next word is the one that ended it.
    return { span: word ?? wordsIn(source, span(source, main.end))[0] ?? main };
  }
  return { slot: "obligation", ...(word && frame.actor.test(normalize(source.slice(main.start, word.start))) && { span: word }) };
}

// A scope is a preposition with one or two words at the end of the action. Words after a complete scope belong to the action.
function inScope(source: string, action: Span, word: Span) {
  const phrase = new RegExp(`(?<=\\s)${scopeWords}(?:\\s+\\S+){1,2}$`, "i").exec(action.text);
  const start = action.start + (phrase?.index ?? action.text.length);
  return word.start >= start && !frame.scope.test(normalize(source.slice(start, word.start)));
}

function qualify(source: string, text: Span) {
  const marker = new RegExp(`\\b${guardWords}(?=\\s)`, "i").exec(text.text);
  if (!marker) {return undefined;}
  const mode = marker[0].toLowerCase();
  if (marker.index === 0) {
    const divider = /,(?=\s)/.exec(text.text);
    if (!divider) {return undefined;}
    const end = text.start + divider.index;
    return { mode, main: span(source, end + 1, text.end), guard: span(source, text.start + marker[0].length, end),
      condition: span(source, text.start, end) };
  }
  if (!/\s/.test(text.text[marker.index - 1] ?? "")) {return undefined;}
  const at = text.start + marker.index;
  return { mode, main: span(source, text.start, at), guard: span(source, at + marker[0].length, text.end),
    condition: span(source, at, text.end) };
}

function cents(text: string): bigint | undefined {
  const negative = text.startsWith("-");
  const [whole = "", fraction = ""] = text.replaceAll(",", "").replace(/^[+-]/, "").split(".");
  if (!whole || whole.length > 18 || fraction.length > 2) {return undefined;}
  const total = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  return negative ? -total : total;
}

function locateThreshold(source: string, input: Span) {
  const match = numericTail.exec(input.text);
  if (!match) {return undefined;}
  const op = normalize(match.groups?.["op"] ?? "") as keyof typeof operatorNames;
  const unit = match.indices?.groups?.["unit"];
  const unitSpan = unit && span(source, input.start + unit[0], input.start + unit[1]);
  const threshold: Threshold = {
    operator: operatorNames[op],
    unit: unitSpan?.text.toUpperCase() ?? "",
    amount: cents(match.groups?.["amount"] ?? ""),
    span: span(source, input.start + match.index, input.end),
    unitSpan,
  };
  return { prefix: span(source, input.start, input.start + match.index), threshold };
}

function locateConstraint(source: string, input: Span): { prefix: Span; constraint: Constraint } | undefined {
  const last = locateThreshold(source, input);
  if (!last) {return undefined;}
  const join = /(?<=\s)and$/i.exec(last.prefix.text);
  const first = join && last.prefix.end < last.threshold.span.start
    ? locateThreshold(source, span(source, last.prefix.start, last.prefix.start + join.index)) : undefined;
  if (!first) {return { prefix: last.prefix, constraint: { first: last.threshold, span: last.threshold.span } };}
  const reversed = first.threshold.operator.startsWith("<") && last.threshold.operator.startsWith(">");
  const [head, tail] = reversed ? [last.threshold, first.threshold] : [first.threshold, last.threshold];
  return {
    prefix: first.prefix,
    constraint: { first: head, second: tail, span: span(source, first.threshold.span.start, input.end) },
  };
}

function splitScope(source: string, input: Span) {
  const match = new RegExp(`(?<=\\s)${scopeWords}(?=\\s)`, "i").exec(input.text);
  if (!match || !frame.scope.test(normalize(input.text.slice(match.index)))) {return { body: input };}
  const at = input.start + match.index;
  return { body: span(source, input.start, at), scope: span(source, at, input.end) };
}

function sequence(source: Span) {
  const connectors = [...source.text.matchAll(/(?<=\s)(before|after)(?=\s)/gi)];
  const match = connectors[0];
  if (connectors.length !== 1 || !match) {return undefined;}
  const left = normalize(source.text.slice(0, match.index));
  const right = normalize(source.text.slice(match.index + match[0].length));
  if (!frame.step.test(left) || !frame.step.test(right) || left === right) {return undefined;}
  const order = match[1]?.toLowerCase() === "before" ? [left, right] : [right, left];
  return { actions: [left, right].sort().join("\n"), order: order.join("\n") };
}

function parse(source: string): Parsed {
  const parts: Parsed["parts"] = {};
  const add = (field: Field, fragment: Span | undefined, key = fragment && normalize(fragment.text)) => {
    if (fragment && key !== undefined) {parts[field] = { span: fragment, key };}
  };
  const unclear = vagueTime.exec(source);
  const vague = unclear && !/^\s+within\s+\d+(?:\.\d+)?\s+(?:millisecond|second|minute|hour|day)s?\b/i
    .test(source.slice(unclear.index + unclear[0].length))
    ? span(source, unclear.index, unclear.index + unclear[0].length) : undefined;
  const exception = exceptionIn(source);
  if (exception) {add("exception", span(source, exception.index));}
  const mainText = span(source, 0, exception?.index ?? source.length);
  const terminator = mainText.text.endsWith(".") || (!!exception && mainText.text.endsWith(","));
  const text = terminator ? span(source, mainText.start, mainText.end - 1) : mainText;
  const qualified = qualify(source, text);
  const main = qualified?.main ?? text;
  const modal = new RegExp(`(?<=\\s)${modals}(?=\\s)`, "i").exec(main.text);
  if (!modal) {return { parts, vague, unread: withoutObligation(source, main) };}

  const at = main.start + modal.index;
  const actor = span(source, main.start, at);
  const obligation = span(source, at, at + modal[0].length);
  const actionTail = span(source, obligation.end, main.end);
  const negative = new RegExp(`^not(?=\\s|[\\s${punctuation}]*$)`, "i").test(actionTail.text);
  const polarity = negative ? span(source, actionTail.start, actionTail.start + 3) : undefined;
  const body = polarity ? span(source, polarity.end, actionTail.end) : actionTail;
  add("actor", actor);
  add("obligation", obligation, normalize(obligation.text) === "shall" ? "must" : normalize(obligation.text));
  add("polarity", polarity);

  const trailing = splitScope(source, body);
  const explicitGuard = qualified?.guard;
  const mode = qualified?.mode ?? "implicit";
  const numeric = locateConstraint(source, explicitGuard ?? trailing.body);
  const action = explicitGuard ? trailing : splitScope(source, numeric?.prefix ?? trailing.body);
  const order = sequence(action.body);
  add("action", action.body, order?.actions ?? normalize(action.body.text));
  const scope = trailing.scope ?? action.scope;
  add("scope", scope);
  if (order) {add("order", action.body, order.order);}
  const constraint = numeric?.constraint;
  if (constraint) {
    const { first, second, span: boundary } = constraint;
    const key = ({ operator, amount, span: bound }: Threshold) => `${operator} ${amount?.toString() ?? bound.text}`;
    add("boundary", boundary, second ? `${key(first)} and ${key(second)}` : key(first));
    if (second && first.unit !== second.unit) {
      add("unit", boundary, `${first.unit} and ${second.unit}`);
    } else {
      add("unit", first.unitSpan, first.unit);
    }
  }

  const clearAction = frame.action.test(normalize(action.body.text));
  let condition: Condition | undefined;
  if (numeric && explicitGuard) {
    const prefix = normalize(numeric.prefix.text);
    const subject = prefix.replace(/ is$/, "");
    const { first, second } = numeric.constraint;
    const symbolic = ({ span }: Threshold) => /^[><=≥≤]/.test(span.text);
    const hasPredicate = subject !== prefix || (symbolic(first) && (!second || symbolic(second)));
    if (hasPredicate && frame.subject.test(subject)) {condition = { mode, subject, value: "amount" };}
  } else if (numeric && clearAction) {
    condition = { mode, subject: normalize(action.body.text), value: "amount" };
  } else if (explicitGuard) {
    const [subject = "", value = "", ...rest] = normalize(explicitGuard.text).split(" is ");
    if (!rest.length && frame.subject.test(subject) && frame.state.test(value)) {condition = { mode, subject, value };}
  }
  const conditionSpan = qualified?.condition ?? constraint?.span;
  if (conditionSpan) {add("condition", conditionSpan, condition ? JSON.stringify(condition) : normalize(conditionSpan.text));}

  const reference = [actor, action.body, scope, explicitGuard].find(fragment => fragment && unresolvedReference.test(fragment.text));
  // "May not" can forbid an action or only say that it might not happen.
  const unclearModal = polarity && normalize(obligation.text) === "may";
  let unread: Unread | undefined;
  if (!frame.actor.test(normalize(actor.text))) {
    // Without its comma, a leading guard runs into the actor.
    const guarded = new RegExp(`^${guardWords}\\s`, "i").test(actor.text);
    unread = { ...(!guarded && { slot: "actor" }), span: unreadIn(source, actor) };
  } else if (unclearModal) {
    unread = { slot: "obligation", span: span(source, obligation.start, polarity.end) };
  } else if (!clearAction && !order) {
    const found = unreadIn(source, action.body);
    unread = { slot: found && inScope(source, action.body, found) ? "scope" : "action", span: found };
  } else if (conditionSpan && !condition) {
    unread = { slot: "condition", span: unreadIn(source, explicitGuard ?? conditionSpan) };
  }
  const second = unread && secondRule(source);
  // An unknown word before the second rule is named itself, and so is an unclear "may not". Any other part may have run into that rule.
  const own = unread?.slot === "obligation" ? unread.span : unread?.span && unknownIn(source, unread.span);
  if (second && !(own && own.start < second.start)) {unread = { slot: "second rule", span: second };}
  return { parts, vague, unread, ...(reference && { reference }), ...(constraint && { constraint }) };
}

function limit(operator: Operator, amount: bigint): Interval {
  switch (operator) {
    case ">": return { lower: amount + 1n };
    case ">=": return { lower: amount };
    case "<": return { upper: amount - 1n };
    case "<=": return { upper: amount };
    case "=": return { lower: amount, upper: amount };
  }
}

function resolveAmount({ first, second }: Constraint) {
  const { unit, amount } = first;
  if (!units.has(unit) || amount === undefined) {return undefined;}
  const head = limit(first.operator, amount);
  if (!second) {return { unit, interval: head, amounts: [amount] };}
  if (second.unit !== unit || second.amount === undefined) {return undefined;}

  const tail = limit(second.operator, second.amount);
  const { lower } = head;
  const { upper } = tail;
  const interval = first.operator !== "=" && second.operator !== "="
    && lower !== undefined && upper !== undefined && lower <= upper ? { lower, upper } : undefined;
  return { unit, interval, amounts: [amount, second.amount] };
}

function unitQuestionSpan({ parts, constraint }: Parsed) {
  if (constraint?.second && (constraint.first.amount === undefined || constraint.second.amount === undefined)) {
    return constraint.span;
  }
  return parts.unit?.span ?? constraint?.span;
}

function contains({ lower, upper }: Interval, value: bigint) {
  return (lower === undefined || value >= lower) && (upper === undefined || value <= upper);
}

function render(amount: bigint, unit: string): Value {
  const absolute = amount < 0n ? -amount : amount;
  const value = `${amount < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
  return { value, unit };
}

function changedBoundaries(first: Interval, second: Interval, candidates: readonly bigint[], unit: string): { boundary?: Boundary; boundaries?: Boundary[] } {
  const changed = candidates.flatMap(value => {
    const beforeApplies = contains(first, value);
    const afterApplies = contains(second, value);
    return beforeApplies === afterApplies ? [] : [{ value, beforeApplies, afterApplies }];
  });
  const example = changed[0];
  if (!example) {return {};}
  const witness = ({ value, beforeApplies, afterApplies }: typeof example): Boundary =>
    ({ ...render(value, unit), beforeApplies, afterApplies });
  if (changed.every(point => point.beforeApplies === example.beforeApplies)) {return { boundary: witness(example) };}
  const lowest = changed.reduce((min, point) => (point.value < min.value ? point : min));
  const highest = changed.reduce((max, point) => (point.value > max.value ? point : max));
  return { boundaries: [witness(lowest), witness(highest)] };
}

export function compareRules(before: string, after: string, { scopeUncertain = false } = {}) {
  if ([before, after].some(text => typeof text !== "string" || text.length > maxRulePassageLength || !text.trim())) {
    throw new Error(`Expected two nonempty rule passages of at most ${maxRulePassageLength.toLocaleString("en-US")} characters.`);
  }
  const a = parse(before);
  const b = parse(after);
  const spanFor = (rule: Parsed, field: Field) => rule.parts[field]?.span;
  const same = (field: Field) => a.parts[field]?.key === b.parts[field]?.key;
  const spans = (rule: Parsed) => Object.fromEntries(fields.flatMap(field => {
    const fragment = spanFor(rule, field);
    return fragment ? [[field, fragment]] : [];
  })) as Partial<Record<Field, Span>>;
  const changes: { field: Field | "passage"; before: Span | null; after: Span | null }[] = fields.filter(field => !same(field)).map(field => ({
    field, before: spanFor(a, field) ?? null, after: spanFor(b, field) ?? null,
  }));
  const questions: Question[] = [];
  const ask = (kind: Question["kind"], prompt: string, left?: Span, right?: Span) => {
    questions.push({ kind, prompt, ...(left && { before: left }), ...(right && { after: right }) });
  };
  if (a.vague || b.vague) {ask("ambiguity", "What measurable time limit applies to this action?", a.vague, b.vague);}
  if (a.unread || b.unread) {
    const [left, right] = [a, b].map(rule => (rule.reference ? undefined : rule.unread));
    if (left || right) {
      const names = [left, right].flatMap(unread => (unread
        ? [[unread.slot && `the ${unread.slot}`, unread.span && `"${truncate(unread.span.text, 80)}"`].filter(Boolean).join(" ")] : []));
      const slots = [left, right].flatMap(unread => (unread ? [unread.slot] : []));
      const reword = slots.some(slot => slot !== "second rule") ? " Can it be stated in words the comparison knows?" : "";
      const separate = slots.includes("second rule") ? " Can each rule be compared on its own?" : "";
      ask("unsupported", `The comparison cannot read ${[...new Set(names)].join(" or ")}.${reword}${separate}`,
        left && (left.span ?? span(before)), right && (right.span ?? span(after)));
    }
    if (before.trim() !== after.trim()) {changes.push({ field: "passage", before: span(before), after: span(after) });}
  }
  const hasException = spanFor(a, "exception") ?? spanFor(b, "exception");
  if (hasException) {
    ask("exceptions", "Which cases are exempt from each rule?", spanFor(a, "exception"), spanFor(b, "exception"));
  }
  const matchesScope = same("actor") && same("action") && same("scope") && same("condition");
  const hasReferences = a.reference ?? b.reference;
  if (hasReferences) {
    ask("scope", "Which subject does each reference identify?", a.reference, b.reference);
  } else if (!a.unread && !b.unread && !matchesScope) {
    ask("scope", "Do both passages cover the same actor, action and conditions?",
      spanFor(a, "scope") ?? spanFor(a, "condition") ?? span(before),
      spanFor(b, "scope") ?? spanFor(b, "condition") ?? span(after));
  }
  const x = a.constraint;
  const y = b.constraint;
  const left = x && resolveAmount(x);
  const right = y && resolveAmount(y);
  const comparableUnits = left && left.unit === right?.unit;
  if ((x || y) && !comparableUnits) {
    ask("units", "What common currency and amount precision should apply to these boundaries?",
      unitQuestionSpan(a), unitQuestionSpan(b));
  }
  if ((left && !left.interval) || (right && !right.interval)) {
    ask("unsupported", "Can each range be written with one lower and one upper comparison that share at least one cent?",
      left && !left.interval ? x?.span : undefined, right && !right.interval ? y?.span : undefined);
  }

  let overlap: "overlapping" | "disjoint" | "unknown" = "unknown";
  let boundaries: ReturnType<typeof changedBoundaries> = {};
  let conflict: { before: Span; after: Span; witness?: Value } | undefined;
  const supported = !a.unread && !b.unread && matchesScope && !hasException && !hasReferences && !a.vague && !b.vague
    && !spanFor(a, "order") && !spanFor(b, "order");
  let witness: Value | undefined;
  if (supported && !x && !y) {overlap = "overlapping";}
  if (supported && comparableUnits && left.interval && right.interval) {
    const first = left.interval;
    const second = right.interval;
    const amounts = [...left.amounts, ...right.amounts];
    const common = [...amounts, first.lower, first.upper, second.lower, second.upper]
      .find(value => value !== undefined && contains(first, value) && contains(second, value));
    overlap = common === undefined ? "disjoint" : "overlapping";
    witness = common === undefined ? undefined : render(common, left.unit);
    if (same("obligation") && same("polarity")) {
      const neighbors = amounts.flatMap(amount => [amount - 1n, amount + 1n]);
      boundaries = changedBoundaries(first, second, [...amounts, ...neighbors], left.unit);
    }
  }
  if (overlap === "overlapping" && !same("polarity")) {
    if (a.parts.obligation?.key === "must" && b.parts.obligation?.key === "must") {
      conflict = { before: span(before), after: span(after), ...(witness && { witness }) };
    } else {
      const [first, second] = ([[before, a], [after, b]] as const).map(([source, rule]) =>
        span(source, spanFor(rule, "obligation")?.start, (spanFor(rule, "polarity") ?? spanFor(rule, "obligation"))?.end));
      const shared = witness ? `cases they share, such as ${witness.unit} ${witness.value}` : "the same cases";
      const about = scopeUncertain ? "" : ` about ${shared}`;
      ask("ambiguity", `The passages say "${normalize(first?.text ?? "")}" and "${normalize(second?.text ?? "")
      }"${about}. Is that difference intended?`, first, second);
      overlap = "unknown";
    }
  }
  return {
    before, after, spans: { before: spans(a), after: spans(b) }, changes, questions,
    evidence: {
      overlap: scopeUncertain ? "unknown" : overlap,
      ...(!scopeUncertain && { ...boundaries, ...(conflict && { conflict }) }),
    },
  };
}
