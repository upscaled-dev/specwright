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
type Question = {
  kind: "ambiguity" | "exceptions" | "scope" | "units" | "unsupported";
  prompt: string;
  before?: Span;
  after?: Span;
};
type Parsed = {
  parts: Partial<Record<Field, Part>>;
  threshold?: Threshold;
  reference?: Span;
  vague: Span | undefined;
  supported: boolean;
};
type Value = { value: string; unit: string };
type Boundary = Value & { beforeApplies: boolean; afterApplies: boolean };

const numericTail = /(?<op>>=|<=|[><=≥≤]|\b(?:above|below|at\s+least|at\s+most|greater\s+than|more\s+than|less\s+than|equal\s+to)\b)\s*(?:(?<unit>[A-Z]{3}|[$€£¥])\s*)?(?<amount>[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/di;
const exceptionTokens = /"[^"]*(?:"|$)|“[^”]*(?:”|$)|(?<![\p{L}\p{N}])'[^']*(?:'|$)|‘[^’]*(?:’|$)|(\b(?:unless|except(?:ing|ion(?:s)?)?|exempt(?:ions?|ed)?|excluding|other\s+than|subject\s+to|provided\s+that)\b)/giu;
const vagueTime = /\b(?:quickly|promptly|soon|timely|as soon as possible)\b/i;
const compound = /\b(?:and|or|nor|either|unless|if|when|whenever|where|wherever|while|until|before|after|prior|following|during|once|then|otherwise|only|must|shall|should|may)\b/i;
export const negativeWording = /n['‘’ʼʻ＇]t\b|\b(?:cannot|not|no|never|without)\b/i;
const ambiguousWording = /\b(?:regardless|irrespective|apart|even|despite|notwithstanding|although|albeit|in\s+(?:spite|defiance|the\s+(?:face|teeth))\s+of)\b/i;
const quantifier = /\b(?:all|any|both|each|every|few|many|most|none|several|some|multiple|numerous|half|percent|percentage|one|two|three|four|five|six|seven|eight|nine|ten|dozen|hundred|thousand|million|billion)\b/i;
const proportion = /\b(?:minority|majority|plurality|handful|fraction|proportion|portion|share|subset|halves|quarters?|(?:third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|[a-z]+teenth|[a-z]+tieth)s?)\s+of\b/i;
const unresolvedReference = /\b(?:it|its|they|their|them|you|your|we|our|us|he|she|him|her|his|i|me|my|this|that|these|those)\b/i;
const unresolvedQuantity = /\b(?:above|below|over|under|at\s+(?:least|most)|(?:greater|more|less)\s+than|equal\s+to|exactly|roughly|approximately|about|around|nearly|almost|USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|NZD|INR|BRL|ZAR|HKD|SGD|KRW|dollars?|cents?|euros?|pounds?)\b/i;
const thresholdModifier = /\b(?:well|far|just|much|little|way|very|too|quite|rather|barely|enough)\b|\ba\s+(?:shade|touch|bit|notch)\b|[\p{L}\p{M}]+ly$/iu;
const articles = new Set(["a", "an", "the"]);
const linkingVerbs = new Set(["be", "become", "appear", "feel", "look", "remain", "seem", "sound", "stay"]);
const particles = new Set("about across ahead along apart around aside away back by down forward in off on out over past through together under up".split(" "));
const stateComplements = new Set("active closed constant flat high idle level low open ready short stable steady still unchanged".split(" "));
const embeddedPredicate = /\b(?:am|is|are|was|were|be|been|being|can|could|will|would|might)\b/i;

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

function span(source: string, start = 0, end = source.length): Span {
  const text = source.slice(start, end);
  const trimStart = text.trimStart();
  const trimmed = trimStart.trimEnd();
  const from = start + text.length - trimStart.length;
  return { text: trimmed, start: from, end: from + trimmed.length };
}

function plain(text: string) {
  return /^[\p{L}\p{M}][\p{L}\p{M}'’-]*(?:\s+[\p{L}\p{M}][\p{L}\p{M}'’-]*)*$/u.test(text)
    && !compound.test(text) && !negativeWording.test(text) && !ambiguousWording.test(text)
    && !quantifier.test(text) && !proportion.test(text) && !unresolvedQuantity.test(text);
}

function hasImplicitObject(action: string) {
  const [verb, second, ...rest] = action.split(" ");
  return !!verb && !!second && !linkingVerbs.has(verb) && !particles.has(second) && !stateComplements.has(second)
    && (articles.has(second) ? rest.length === 1 : rest.length === 0);
}

export function exceptionIn(text: string) {
  for (const match of text.matchAll(exceptionTokens)) {
    if (match[1]) {return match;}
  }
  return undefined;
}

function qualify(source: string, text: Span) {
  const marker = /\b(?:if|when)(?=\s)/i.exec(text.text);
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

function splitScope(source: string, input: Span) {
  const match = /(?<=\s)(?:for|in|within)(?=\s)/i.exec(input.text);
  if (!match || !plain(input.text.slice(match.index + match[0].length).trim())) {return { body: input };}
  const at = input.start + match.index;
  return { body: span(source, input.start, at), scope: span(source, at, input.end) };
}

function sequence(source: Span) {
  const connectors = [...source.text.matchAll(/(?<=\s)(before|after)(?=\s)/gi)];
  const match = connectors[0];
  if (connectors.length !== 1 || !match) {return undefined;}
  const left = normalize(source.text.slice(0, match.index));
  const right = normalize(source.text.slice(match.index + match[0].length));
  if (!plain(left) || !plain(right) || left === right || !left.includes(" ") || !right.includes(" ")) {return undefined;}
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
  const modal = /(?<=\s)(?:must|shall|should|may)(?=\s)/i.exec(main.text);
  if (!modal) {return { parts, vague, supported: false };}

  const at = main.start + modal.index;
  const actor = span(source, main.start, at);
  const obligation = span(source, at, at + modal[0].length);
  const actionTail = span(source, obligation.end, main.end);
  const negative = /^not(?=\s|$)/i.test(actionTail.text);
  const polarity = negative ? span(source, actionTail.start, actionTail.start + 3) : undefined;
  const body = polarity ? span(source, polarity.end, actionTail.end) : actionTail;
  add("actor", actor);
  add("obligation", obligation, normalize(obligation.text) === "shall" ? "must" : normalize(obligation.text));
  add("polarity", polarity);

  const trailing = splitScope(source, body);
  const explicitGuard = qualified?.guard;
  const mode = qualified?.mode ?? "implicit";
  const numeric = locateThreshold(source, explicitGuard ?? trailing.body);
  const action = explicitGuard ? trailing : splitScope(source, numeric?.prefix ?? trailing.body);
  const order = sequence(action.body);
  add("action", action.body, order?.actions ?? normalize(action.body.text));
  const scope = trailing.scope ?? action.scope;
  add("scope", scope);
  if (order) {add("order", action.body, order.order);}
  const threshold = numeric?.threshold;
  if (threshold) {
    add("boundary", threshold.span, `${threshold.operator} ${threshold.amount?.toString() ?? threshold.span.text}`);
    add("unit", threshold.unitSpan, threshold.unit);
  }

  let condition: Condition | undefined;
  if (numeric) {
    const prefix = normalize(numeric.prefix.text);
    if (explicitGuard) {
      const subject = prefix.replace(/ (?:is|are)$/, "");
      const hasPredicate = subject !== prefix || /^[><=≥≤]/.test(numeric.threshold.span.text);
      if (hasPredicate && plain(subject) && !embeddedPredicate.test(subject) && !thresholdModifier.test(subject)) {
        condition = { mode, subject, value: "amount" };
      }
    } else {
      const subject = normalize(action.body.text);
      if (plain(prefix) && hasImplicitObject(subject) && !thresholdModifier.test(subject) && !thresholdModifier.test(prefix)) {
        condition = { mode, subject, value: "amount" };
      }
    }
  } else if (explicitGuard) {
    const copula = /(?<=\s)(?:is|are)(?=\s)/i.exec(explicitGuard.text);
    if (copula) {
      const subject = normalize(explicitGuard.text.slice(0, copula.index));
      const value = normalize(explicitGuard.text.slice(copula.index + copula[0].length));
      if (plain(subject) && plain(value)) {condition = { mode, subject, value };}
    }
  }
  const conditionSpan = qualified?.condition ?? numeric?.threshold.span;
  if (conditionSpan) {add("condition", conditionSpan, condition ? JSON.stringify(condition) : normalize(conditionSpan.text));}

  const reference = [actor, action.body, scope, explicitGuard].find(fragment => fragment && unresolvedReference.test(fragment.text));
  const clearActor = plain(actor.text);
  const clearAction = plain(action.body.text) || !!order;
  const supported = clearActor && clearAction && (!conditionSpan || !!condition);
  return { parts, vague, supported, ...(reference && { reference }), ...(threshold && { threshold }) };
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

function contains({ lower, upper }: Interval, value: bigint) {
  return (lower === undefined || value >= lower) && (upper === undefined || value <= upper);
}

function render(amount: bigint, unit: string): Value {
  const absolute = amount < 0n ? -amount : amount;
  const value = `${amount < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
  return { value, unit };
}

function changedBoundaries(first: Interval, second: Interval, candidates: readonly bigint[], unit: string) {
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

export function compareRules(before: string, after: string) {
  if ([before, after].some(text => typeof text !== "string" || text.length > maxRulePassageLength || !text.trim())) {
    throw new Error("Expected two nonempty rule passages of at most 8,192 characters.");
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
  if (!a.supported || !b.supported) {
    ask("unsupported", "Can each passage be stated as one actor, obligation, action and supported condition?",
      !a.supported ? span(before) : undefined, !b.supported ? span(after) : undefined);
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
  } else if (a.supported && b.supported && !matchesScope) {
    ask("scope", "Do both passages cover the same actor, action and conditions?",
      spanFor(a, "scope") ?? spanFor(a, "condition") ?? span(before),
      spanFor(b, "scope") ?? spanFor(b, "condition") ?? span(after));
  }
  const x = a.threshold;
  const y = b.threshold;
  const left = x?.amount;
  const right = y?.amount;
  const comparableUnits = x?.unit && x.unit === y?.unit && units.has(x.unit)
    && left !== undefined && right !== undefined;
  if ((x || y) && !comparableUnits) {
    ask("units", "What common currency and amount precision should apply to these boundaries?",
      spanFor(a, "unit") ?? x?.span, spanFor(b, "unit") ?? y?.span);
  }

  let overlap: "overlapping" | "disjoint" | "unknown" = "unknown";
  let boundaries: ReturnType<typeof changedBoundaries> = {};
  let conflict: { before: Span; after: Span; witness?: Value } | undefined;
  const supported = a.supported && b.supported && matchesScope && !hasException && !hasReferences && !a.vague && !b.vague
    && !spanFor(a, "order") && !spanFor(b, "order");
  let witness: Value | undefined;
  if (supported && !x && !y) {overlap = "overlapping";}
  if (supported && comparableUnits) {
    const first = limit(x.operator, left);
    const second = limit(y.operator, right);
    const common = [left, right, first.lower, first.upper, second.lower, second.upper]
      .find(value => value !== undefined && contains(first, value) && contains(second, value));
    overlap = common === undefined ? "disjoint" : "overlapping";
    witness = common === undefined ? undefined : render(common, x.unit);
    if (same("obligation") && same("polarity")) {
      boundaries = changedBoundaries(first, second, [left, right, left - 1n, left + 1n, right - 1n, right + 1n], x.unit);
    }
  }
  if (overlap === "overlapping" && !same("polarity") && a.parts.obligation?.key === "must" && b.parts.obligation?.key === "must") {
    conflict = { before: span(before), after: span(after), ...(witness && { witness }) };
  }
  return {
    before, after, spans: { before: spans(a), after: spans(b) }, changes, questions,
    evidence: { overlap, ...boundaries, ...(conflict && { conflict }) },
  };
}
