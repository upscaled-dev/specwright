import { expect, it, vi } from "vitest";
import { compareRules } from "./rule-comparison";

const above = "The bank must review payouts above USD 5,000.";
const atLeast = "The bank must review payouts at least USD 5,000.";

it("compares original payout spans and identifies the affected cent boundary", () => {
  const report = compareRules(above, atLeast);
  expect(report).toMatchObject({
    before: above, after: atLeast,
    changes: [{ field: "boundary", before: { text: "above USD 5,000" }, after: { text: "at least USD 5,000" } }],
    questions: [],
    evidence: { overlap: "overlapping", boundary: { value: "5000.00", unit: "USD", beforeApplies: false, afterApplies: true } },
  });
  for (const side of ["before", "after"] as const) {
    for (const fragment of Object.values(report.spans[side])) {
      expect(fragment?.text).toEqual(report[side].slice(fragment?.start, fragment?.end));
    }
  }
  expect(report.evidence).not.toHaveProperty("conflict");
});

it("reconciles matching if or when clauses across prefix and postfix positions", () => {
  const before = "If the payout amount > USD 5,000, the bank must review payouts.";
  const after = "The bank must review payouts if the payout amount is ≥ USD 5000.00.";
  const report = compareRules(before, after);
  expect(report.changes.map(({ field }) => field)).toEqual(["boundary"]);
  expect(report.evidence.boundary).toEqual({ value: "5000.00", unit: "USD", beforeApplies: false, afterApplies: true });

  const first = "When the amount = GBP 4.32, the bank shall review payouts.";
  const second = "The bank must review payouts when the amount <= GBP 4.32.";
  expect(compareRules(first, second).evidence).toMatchObject({
    overlap: "overlapping", boundary: { value: "4.31", unit: "GBP", beforeApplies: false, afterApplies: true },
  });
});

it("uses exact signed cents and detects equivalent intervals without inventing a witness", () => {
  const prefix = "The bank must review payouts ";
  expect(compareRules(prefix + "more than USD 9007199254740993.78.", prefix + "at least USD 9007199254740993.78.")
    .evidence.boundary).toEqual({
    value: "9007199254740993.78", unit: "USD", beforeApplies: false, afterApplies: true,
  });
  expect(compareRules(prefix + "below USD -0.01.", prefix + "at most USD -0.01.").evidence.boundary)
    .toEqual({ value: "-0.01", unit: "USD", beforeApplies: false, afterApplies: true });
  expect(compareRules(above, prefix + "at least USD 5,000.01.").evidence).toEqual({ overlap: "overlapping" });
  expect(compareRules(above, prefix + "greater than usd +05000.00.").changes).toEqual([]);
});

it("normalizes reordered bounds on the same scoped guard and keeps the original spans", () => {
  const before = "If the payout amount is at least USD 10 and less than USD 20, the bank must review payouts in Europe.";
  const after = "The bank shall review payouts in Europe if the payout amount < usd +20.00 and ≥ usd 10.0.";
  const report = compareRules(before, after);
  expect(report).toMatchObject({ changes: [], questions: [], evidence: { overlap: "overlapping" } });
  expect(report.spans.before.boundary?.text).toBe("at least USD 10 and less than USD 20");
  expect(report.spans.after.boundary?.text).toBe("< usd +20.00 and ≥ usd 10.0");
  for (const side of ["before", "after"] as const) {
    for (const fragment of Object.values(report.spans[side])) {
      expect(fragment?.text).toBe(report[side].slice(fragment?.start, fragment?.end));
    }
  }
  for (const changed of [after.replace("if", "when"), after.replace("payout amount", "amount"), after.replace("Europe", "Canada")]) {
    expect(compareRules(before, changed)).toMatchObject({ questions: [{ kind: "scope" }], evidence: { overlap: "unknown" } });
  }
});

it("finds one gained cent for a range revision beyond safe integer precision", () => {
  const before = "The bank must review payouts above USD -0.01 and below USD 9,007,199,254,740,993.78.";
  const after = before.replace("below", "at most");
  expect(compareRules(before, after).evidence).toEqual({ overlap: "overlapping",
    boundary: { value: "9007199254740993.78", unit: "USD", beforeApplies: false, afterApplies: true },
  });
});

it("agrees with a single equality when a signed range contains exactly one cent", () => {
  const before = "When payout amount > GBP -0.02 and <= GBP -0.01, the bank must review payouts.";
  const after = "The bank must review payouts when payout amount = GBP -0.01.";
  const report = compareRules(before, after);
  expect(report.questions).toEqual([]);
  expect(report.evidence).toEqual({ overlap: "overlapping" });
  const contrary = after.replace("must", "should not");
  expect(compareRules(before, contrary)).toMatchObject({ evidence: { overlap: "unknown" }, questions: [
    { kind: "ambiguity", prompt: expect.stringContaining("such as GBP -0.01") },
  ] });
});

it.each([
  ["at least USD 10 and below EUR 20", "units"],
  ["at least 10 and below USD 20", "units"],
  ["at least USD 10 and below 20", "units"],
  ["at least $10 and below $20", "units"],
  ["at least JPY 10 and below JPY 20", "units"],
  ["at least USD 10 and below USD 20.001", "units"],
  ["above USD 10 and below USD 10.01", "unsupported"],
  ["below USD 9 and at least USD 10", "unsupported"],
  ["above USD 10 and at least USD 20", "unsupported"],
  ["equal to USD 10 and below USD 20", "unsupported"],
  ["at least USD 10 or below USD 20", "unsupported"],
  ["at least USD 10 and below USD 20 and at most USD 30", "unsupported"],
  ["at least USD 10 and below USD", "unsupported"],
  ["at least USD 10 and< USD 20", "unsupported"],
  ["if the payout amount >= USD 10 and below USD 20", "unsupported"],
  ["if the payout amount is >= USD 10 and the price < USD 20", "unsupported"],
  ["at least USD 10 and below USD 20 unless exempt", "exceptions"],
] as const)("withholds evidence for the range %s", (range, kind) => {
  const before = "The bank must review payouts at least USD 10 and below USD 20.";
  const result = compareRules(before, `The bank must not review payouts ${range}.`);
  expect(result.evidence).toEqual({ overlap: "unknown" });
  expect(result.questions).toContainEqual(expect.objectContaining({ kind }));
});

it("keeps mixed units associated with their bounds while asking for a common currency", () => {
  const before = "The bank must review payouts above USD 10 and below EUR 20.";
  const after = "The bank must review payouts below USD 20 and above EUR 10.";
  const report = compareRules(before, after);
  expect(report).toMatchObject({ evidence: { overlap: "unknown" }, changes: [{ field: "unit" }], questions: [{ kind: "units",
    before: { text: "above USD 10 and below EUR 20" }, after: { text: "below USD 20 and above EUR 10" },
  }] });
  expect(compareRules(before, before.replace("10", "11")).changes.map(({ field }) => field)).toEqual(["boundary"]);
});

it("quotes the whole affected range when either amount is imprecise", () => {
  const beforeBounds = "below USD 20.001 and at least USD 10";
  const afterBounds = "below USD 20 and at least USD 10.001";
  const prefix = "The bank must review payouts ";
  const report = compareRules(`${prefix}${beforeBounds}.`, `${prefix}${afterBounds}.`);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.changes.map(({ field }) => field)).toEqual(["boundary"]);
  const citation = (text: string) => ({ start: prefix.length, end: prefix.length + text.length, text });
  expect(report.questions).toMatchObject([{ kind: "units", before: citation(beforeBounds), after: citation(afterBounds) }]);
  expect(compareRules(atLeast, report.before).questions).toMatchObject([
    { kind: "units", before: { text: "USD" }, after: citation(beforeBounds) },
  ]);
});

it("cites both mandatory passages and a cent where their incompatible obligations overlap", () => {
  const before = "When payout amount > USD 5,000, the bank shall review payouts.";
  const after = "The bank must not review payouts when payout amount >= USD 5,000.";
  const report = compareRules(before, after);
  expect(report.evidence).toEqual({
    overlap: "overlapping", conflict: {
      before: { start: 0, end: before.length, text: before },
      after: { start: 0, end: after.length, text: after },
      witness: { value: "5000.01", unit: "USD" },
    },
  });
  expect(report.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: "polarity", before: null, after: expect.objectContaining({ text: "not" }) }),
  ]));
  expect(report.changes.map(({ field }) => field)).not.toContain("obligation");
  expect(compareRules("The bank must review payouts.", "The bank must not review payouts.").evidence)
    .toMatchObject({ conflict: { before: { text: "The bank must review payouts." } } });
});

it.each([
  ["must", "should not"], ["should", "must not"], ["may", "must not"], ["may", "should not"], ["shall", "should not"], ["should", "should not"],
])("asks about %s against %s where both rules cover the same amounts", (required, forbidden) => {
  const before = `The system ${required} flag transfers above EUR 1,000.`;
  const compare = (range: string) => compareRules(before, `The system ${forbidden} flag transfers ${range}.`);
  const report = compare("above EUR 1,000");
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toEqual([{
    kind: "ambiguity", prompt: `The passages say "${required}" and "${forbidden}" about cases they share, such as EUR 1000.01. Is that difference intended?`,
    before: { start: 11, end: 11 + required.length, text: required }, after: { start: 11, end: 11 + forbidden.length, text: forbidden },
  }]);
  expect(compare("at least EUR 9,000").questions).toMatchObject([{ prompt: expect.stringContaining("such as EUR 9000.00.") }]);
  expect(compareRules(`The bank ${required} flag transfers.`, `The bank ${forbidden} flag transfers.`).questions)
    .toMatchObject([{ prompt: expect.stringContaining("about the same cases.") }]);
  expect(compare("below EUR 500")).toMatchObject({ evidence: { overlap: "disjoint" }, questions: [] });
});

it("distinguishes disjoint thresholds and only matches identical clear text conditions", () => {
  const before = "The bank must review payouts if the amount equals USD 5,000.";
  expect(compareRules(before, "The bank must not review payouts if the amount > USD 5,000.").evidence.overlap)
    .toBe("unknown");
  const disjoint = compareRules(
    "The bank must review payouts if the amount = USD 5,000.",
    "The bank must not review payouts if the amount > USD 5,000.",
  );
  expect(disjoint.evidence).toEqual({ overlap: "disjoint" });
  const conditioned = "The bank must review payouts if the account is open.";
  expect(compareRules(conditioned, "If the account is open, the bank must not review payouts.").evidence)
    .toMatchObject({ overlap: "overlapping", conflict: {} });
  expect(compareRules(conditioned, "If the account is closed, the bank must not review payouts.").evidence)
    .toEqual({ overlap: "unknown" });
});

it("shows changes in actor, action, obligation and scope while withholding a conclusion", () => {
  const before = "The bank must review payouts for domestic customers above USD 5,000.";
  const after = "The partner may audit payouts in Europe at least USD 5,000.";
  const report = compareRules(before, after);
  expect(report.changes.map(({ field }) => field)).toEqual(["actor", "action", "obligation", "scope", "condition", "boundary"]);
  expect(report).toMatchObject({
    spans: { before: { scope: { text: "for domestic customers" } }, after: { scope: { text: "in Europe" } } },
    questions: [{ kind: "scope" }], evidence: { overlap: "unknown" },
  });
  expect(compareRules("The bank must review payouts in Europe above USD 5,000.",
    "The bank must review payouts at least USD 5,000 in Europe.").evidence.boundary)
    .toEqual({ value: "5000.00", unit: "USD", beforeApplies: false, afterApplies: true });
});

it("tracks an order reversal without confusing an equivalent reformulation with a change", () => {
  const first = "The bank must verify identity before release funds.";
  const equivalent = "The bank must release funds after verify identity.";
  const reversed = "The bank must verify identity after release funds.";
  expect(compareRules(first, equivalent).changes).toEqual([]);
  const report = compareRules(first, reversed);
  expect(report.changes.map(({ field }) => field)).toEqual(["order"]);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(compareRules(first, "The bank must verify identity before release funds or notify the merchant.").questions)
    .toEqual(expect.arrayContaining([expect.objectContaining({ kind: "unsupported" })]));
});

it.each([
  ["The bank must review payouts at least EUR 5,000.", "units"],
  ["The bank must review payouts at least $5,000.", "units"],
  ["The bank must review payouts at least 5,000.", "units"],
  ["The bank must review payouts at least USD 5,000.001.", "units"],
  ["The bank must review payouts at least USD 5000000000000000000.", "units"],
  ["The bank must review payouts at least USD 5000,.", "unsupported"],
  ["The bank must review payouts at least USD 5000,", "unsupported"],
  ["The bank must review payouts at least USD 50,00.", "unsupported"],
  ["The bank must review payouts at least USD 5000 unless exempt.", "exceptions"],
  ["The bank must review payouts at least USD 5000, except for corporate clients.", "exceptions"],
  ["The bank must review payouts at least USD 5000 regardless of any other rule.", "unsupported"],
  ["If the amount is sufficient The bank must review payouts.", "unsupported"],
  ["It must review payouts at least USD 5,000.", "scope"],
])("leaves the outcome open for %s", (after, question) => {
  const report = compareRules(above, after);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toEqual(expect.arrayContaining([expect.objectContaining({ kind: question })]));
});

it("withholds on quoted, compound or uncertain conditions", () => {
  const base = "The bank must review payouts if the account is open.";
  for (const after of [
    "The bank must not review payouts if the account is open or balance is sufficient.",
    "The bank must not review payouts if the account is active when the request arrives.",
    "The bank must not review payouts if account eligibility applies.",
    'The bank must not display "unless exempt".',
    "The bank must not display 'unless exempt'.",
    'The bank must not display "unless exempt.',
  ]) {
    const report = compareRules(base, after);
    expect(report.evidence).toEqual({ overlap: "unknown" });
    expect(report.spans.after).not.toHaveProperty("exception");
  }
});

it.each([
  ["The bank must review payouts if it is above USD 5,000.", "The bank must review payouts if it is at least USD 5,000."],
  ["The bank must review them above USD 5,000.", "The bank must review them at least USD 5,000."],
  ["The bank must review payouts for those accounts above USD 5,000.",
    "The bank must not review payouts for those accounts at least USD 5,000."],
] as const)("leaves scope unresolved when a reference cannot be identified in %s", (before, after) => {
  const result = compareRules(before, after);
  expect(result.evidence).toEqual({ overlap: "unknown" });
  expect(result.questions).toEqual([
    expect.objectContaining({ kind: "scope", prompt: "Which subject does each reference identify?", before: expect.any(Object) }),
  ]);
});

it.each(["other  than", "provided\tthat", "subject\nto"])("detects the spaced exception marker %s", marker => {
  const before = `The bank must review payouts above USD 5,000 for users ${marker} employees.`;
  const after = before.replace("above", "at least");
  const report = compareRules(before, after);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.spans.after.exception?.text).toBe(`${marker} employees.`);
  expect(report.questions).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "exceptions" })]));
});

it.each([
  "review payouts above USD", "review payouts at least", "review payouts in dollars",
  "review payouts USD", "review payouts if the amount is roughly above USD 5,000",
  "review payouts if the amount is well above USD 5,000", "review payouts if the amount is far above USD 5,000",
  "review payouts well above USD 5,000", "review payouts far above USD 5,000", "review payouts just above USD 5,000",
  "review payouts slightly above USD 5,000", "review payouts significantly above USD 5,000",
])("withholds evidence when quantitative language remains unparsed in %s", clause => {
  const report = compareRules(`The bank must ${clause}.`, `The bank must not ${clause}.`);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "unsupported" })]));
});

it.each([
  ["be at least USD 10", "be more than USD 5,000"],
  ["be at least USD 100", "be less than USD 50"],
  ["end up at least USD 10", "end up above USD 5,000"],
  ["level off at least USD 10", "level off above USD 5,000"],
  ["close daily in December above EUR 10", "close daily in December above EUR 5,000"],
  ["hold steady above GBP 20", "hold steady above GBP 4,000"],
  ["stay level above GBP 20", "stay level above GBP 4,000"],
])("does not infer an implicit threshold for %s versus %s", (before, after) => {
  const report = compareRules(`The fee must ${before}.`, `The fee must not ${after}.`);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
});

it.each([
  "if the amount isn't above GBP 19", "if the amount isn’t above GBP 19", "if the amount isnʼt above GBP 19",
  "if the amount cannot be above GBP 19",
  "if the amount could be > GBP 19",
  "much above GBP 19", "ten percent above GBP 19", "a little above GBP 19", "slightly above GBP 19",
  "by a fraction above GBP 19", "two hundred percent above GBP 19", "if the amount is markedly above GBP 19",
  "regardless of amounts above GBP 19", "even if the amount is above GBP 19", "apart from amounts above GBP 19",
  "for amounts well above GBP 19", "for amounts slightly above GBP 19", "in spite of balances above GBP 19",
  "for amounts a shade above GBP 19", "for amounts a touch above GBP 19", "in the face of balances above GBP 19",
])("does not infer a financial boundary from %s", suffix => {
  const report = compareRules(`The processor must flag invoices ${suffix}.`, `The processor must not flag invoices ${suffix}.`);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
});

it.each(["A third of", "A quarter of", "A fifth of", "A ninth of", "A twentieth of", "A minority of", "A majority of"])
("keeps %s out of a mandatory conflict", quantifier => {
  const before = `${quantifier} clerks must sign refunds.`;
  const after = `${quantifier} clerks must not sign refunds.`;
  expect(compareRules(before, after)).toMatchObject({
    changes: expect.arrayContaining([{ field: "passage", before: { start: 0, end: before.length, text: before },
      after: { start: 0, end: after.length, text: after } }]),
    evidence: { overlap: "unknown" }, questions: expect.arrayContaining([expect.objectContaining({ kind: "unsupported" })]),
  });
  expect(compareRules(before, after).evidence).toEqual({ overlap: "unknown" });
});

it("finds a boundary only for a guard subject it knows", () => {
  const compare = (subject: string) => {
    const before = `The bank must flag claims if the ${subject} > GBP 19.`;
    return compareRules(before, before.replace(">", "≥"));
  };
  expect(compare("claim value").evidence).toMatchObject({
    boundary: { value: "19.00", unit: "GBP", beforeApplies: false, afterApplies: true },
  });
  const unknown = compare("length of pipe");
  expect(unknown.evidence).toEqual({ overlap: "unknown" });
  expect(unknown.questions).toMatchObject([{ kind: "unsupported" }]);
});

it.each([
  ["the actor slot", "The zorb must review payouts above USD 50."],
  ["the actor slot without an article", "Banks must review payouts above USD 50."],
  ["the verb slot", "The bank must zorb payouts above USD 50."],
  ["the item slot", "The bank must review zorbs above USD 50."],
  ["a word before the verb", "The bank must zorb review payouts above USD 50."],
  ["a word before the item", "The bank must review zorb payouts above USD 50."],
  ["a word before the operator", "The bank must review payouts zorb above USD 50."],
  ["the scope slot", "The bank must review payouts above USD 50 for zorb customers."],
  ["a word before the guard", "The bank must review payouts zorb if the amount is above USD 50."],
  ["the guard subject", "The bank must review payouts if the zorb is above USD 50."],
  ["the guard predicate", "The bank must review payouts if the amount zorbs above USD 50."],
  ["a word before the guard operator", "The bank must review payouts if the amount is zorb above USD 50."],
  ["the guard state", "The bank must review payouts if the account is zorb."],
])("asks about an unknown word in %s", (_slot, rule) => {
  for (const other of [rule.replace("above", "at least"), rule.replace("must", "must not")].filter(text => text !== rule)) {
    const report = compareRules(rule, other);
    expect(report.evidence).toEqual({ overlap: "unknown" });
    expect(report.questions).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
    expect(report.changes).toContainEqual(expect.objectContaining({ field: "passage" }));
  }
});

it.each([
  ["keep the balance above USD 100", "keep the balance above USD 5,000"],
  ["refund payouts at least USD 5", "refund payouts more than USD 500"],
  ["verify payouts at least USD 10", "verify payouts more than USD 5,000"],
  ["block deposits at least USD 100", "block deposits more than USD 1,000"],
  ["authorize payments at least USD 1", "authorize payments more than USD 100"],
  ["approve refunds at least USD 5", "approve refunds more than USD 500"],
  ["escalate payments above USD 100", "escalate payments above USD 5,000"],
])("does not read the amount a rule sets as the items it covers in %s", (required, forbidden) => {
  const report = compareRules(`The bank must ${required}.`, `The bank must not ${forbidden}.`);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toMatchObject([{ kind: "unsupported" }]);
});

it("uses the same action frame for an amount in a guard", () => {
  const guard = "if the amount is above USD 50.";
  expect(compareRules(`The bank must review payouts ${guard}`, `The bank must not review payouts ${guard}`).evidence)
    .toMatchObject({ conflict: { witness: { value: "50.01", unit: "USD" } } });
  expect(compareRules(`The bank must keep payouts ${guard}`, `The bank must not keep payouts ${guard}`).evidence)
    .toEqual({ overlap: "unknown" });
});

it.each(["audit", "decline", "flag", "inspect", "refuse", "reject", "review"])("reads the amount as the items to %s", verb => {
  expect(compareRules(`The bank must ${verb} payouts at least USD 10.`, `The bank must not ${verb} payouts more than USD 5,000.`).evidence)
    .toMatchObject({ conflict: { witness: { value: "5000.01", unit: "USD" } } });
});

it.each([
  ["The underwriter must review payouts above USD 50.", "actor", "underwriter"],
  ["The bank may not review payouts above USD 50.", "obligation", "may not"],
  ["The bank must keep payouts above USD 50.", "action", "keep"],
  ["The bank must review payouts over USD 50.", "action", "over"],
  ["The bank must review payouts above USD 50 net.", "action", "net"],
  ["The bank must review payouts above USD 50 for retail customers.", "scope", "retail"],
  ["The bank must review payouts if the shortfall is above USD 50.", "condition", "shortfall"],
  ["The bank must review payouts if the amount isn't above USD 50.", "condition", "isn't"],
  ["Payouts must review payouts above USD 50.", "actor", "Payouts"],
  ["The bank must review payouts above USD 50, including bonuses.", "action", "including"],
  ["The bank must review payouts above USD 50; smaller payouts are automatic.", "action", "smaller"],
  ["The bank must review payouts above USD 50. Refunds follow another policy.", "action", "follow"],
  ["The bank must review (urgent) payouts above USD 50.", "action", "urgent"],
  ["The bank must review payouts above USD 50.;", "action", "review payouts above USD 50.;"],
  ["For payouts above USD 50, the zorb must review payouts.", "actor", "zorb"],
  ["If the amount is above USD 50 the bank must review payouts.", "", "If the amount is above USD 50 the bank"],
  ["When the shortfall is above USD 50 the bank must review payouts.", "", "shortfall"],
  ["Even if the amount is above USD 50, the bank must review payouts.", "", "Even"],
  ["Unless the amount is above USD 50, the bank must review payouts.", "", "Unless"],
  ["Only when the amount is above USD 50, the bank must review payouts.", "", "Only"],
  ["The bank if the amount is above USD 50 must review payouts.", "", "if"],
  ["If the account is open, the bank, unless told, must review payouts.", "", "unless"],
  ["Must the bank review payouts?", "", "Must the bank review payouts?"],
  ["The bank must, unless the customer is exempt, review payouts above USD 50.", "", "unless"],
  ["The bank shall, when the balance is below USD 50, review payouts.", "", "when"],
  ["The bank must review payouts above USD 50. The bank must not review payouts below USD 20.", "second rule",
    "The bank must not review payouts below USD 20"],
  ["The bank must review payouts above USD 50.\nThe customer may decline the payout.", "second rule", "The customer may decline the payout"],
  ["The bank must review payouts. If the amount is above USD 50.25, the bank should flag payouts.", "second rule",
    "If the amount is above USD 50.25, the bank should flag payouts"],
  ["The bank must keep payouts. The bank must review payouts.", "action", "keep"],
  ["The bank must review payouts above USD 50. In May the bank rests.", "action", "rests"],
  ["The bank reviews payouts in May.", "obligation", "reviews"],
  ["The bank mustn't review payouts above USD 50.", "obligation", "mustn't"],
  ["The bank must review payouts within Europe above USD 50.", "scope", "within"],
  ["The bank must review payouts in certain cases.", "scope", "certain"],
  ["The bank must review payouts in Europe very carefully.", "action", "very"],
  ["The bank must review payouts in Europe twice.", "action", "twice"],
  ["The bank must review payouts in excess of USD 50.", "action", "excess"],
  ["Must not review payouts above USD 50.", "", "Must not review payouts above USD 50"],
  ["The bank must review payouts above USD 50, the system must not flag transfers below USD 50.", "action",
    "review payouts above USD 50, the system must not flag transfers"],
  ["The bank may not review payouts. The customer may decline the payout.", "obligation", "may not"],
  ["The bank must review the bank above USD 50. The customer may decline the payout.", "second rule", "The customer may decline the payout"],
  ["The bank must review payouts. The bank must reject payouts. The bank must flag payouts.", "second rule", "The bank must reject payouts"],
  ["The bank must review payouts and the bank must flag payouts.", "action", "and"],
  ["The bank must not, review payouts above USD 50.", "action", "not, review payouts"],
])("names what it cannot read in %s", (rule, slot, text) => {
  const report = compareRules("The bank must review payouts above USD 50.", rule);
  const start = rule.indexOf(text);
  expect(report.questions).toContainEqual({
    kind: "unsupported", prompt: `The comparison cannot read ${slot && `the ${slot} `}"${text}". ${
      slot === "second rule" ? "Can each rule be compared on its own?" : "Can it be stated in words the comparison knows?"}`,
    after: { start, end: start + text.length, text },
  });
});

it("names a different unread part on each side and cites a whole passage without an obligation", () => {
  const before = "The payout limit is USD 50.";
  expect(compareRules(before, "The bank must keep payouts.").questions).toContainEqual({
    kind: "unsupported",
    prompt: 'The comparison cannot read the obligation or the action "keep". Can it be stated in words the comparison knows?',
    before: { start: 0, end: before.length, text: before }, after: { start: 14, end: 18, text: "keep" },
  });
});

it.each([
  "The bank must not, when the account is open, review payouts.",
  "The bank must not, unless the customer is exempt, review payouts.",
  "The bank must not when the account is open review payouts.",
])("names the action alone when nothing follows not in %s", rule => {
  expect(compareRules("The bank must review payouts above USD 50.", rule).questions).toContainEqual({
    kind: "unsupported", prompt: "The comparison cannot read the action. Can it be stated in words the comparison knows?",
    after: { start: 0, end: rule.length, text: rule },
  });
});

it("asks to reword one side and to separate the rules on the other", () => {
  const second = "The customer may decline the payout";
  const after = `The bank must review payouts. ${second}.`;
  expect(compareRules("The bank must keep payouts.", after).questions).toContainEqual({
    kind: "unsupported",
    prompt: `The comparison cannot read the action "keep" or the second rule "${second}". ${
      "Can it be stated in words the comparison knows?"} Can each rule be compared on its own?`,
    before: { start: 14, end: 18, text: "keep" }, after: { start: 30, end: 30 + second.length, text: second },
  });
});

it("asks whether may not forbids an action", () => {
  const report = compareRules("The bank may not review payouts.", "The bank must review payouts.");
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toMatchObject([{ kind: "unsupported" }]);
});

it.each(["ʼ", "ʻ"])("withholds applicability for a negated symbolic comparison with the modifier letter %s", mark => {
  const before = `The processor must flag claims if the amount isn${mark}t > EUR 90.`;
  const after = before.replace(">", "≥");
  const report = compareRules(before, after);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(report.questions).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
});

it.each(["some", "most", "all", "several", "every"])("withholds conflicts for the quantifier %s", quantifier => {
  for (const [actor, action] of [[`${quantifier} clerks`, "review invoices"], ["Clerks", `review ${quantifier} invoices`]]) {
    const report = compareRules(`${actor} must ${action}.`, `${actor} must not ${action}.`);
    expect(report.evidence).toEqual({ overlap: "unknown" });
    expect(report.questions).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
  }
});

it("cites both full passages when unsupported wording changes", () => {
  const before = "Limit USD 5,000.";
  const after = "Limit USD 50,000.";
  expect(compareRules(before, after)).toMatchObject({
    changes: [{ field: "passage", before: { start: 0, end: before.length, text: before }, after: { start: 0, end: after.length, text: after } }],
    questions: [{ kind: "unsupported" }],
    evidence: { overlap: "unknown" },
  });
  expect(compareRules(before, before).changes).toEqual([]);
});

it("cites the two opposite changes when a supported threshold reverses direction", () => {
  const report = compareRules("The processor must flag invoices at most GBP 19.", "The processor must flag invoices at least GBP 19.");
  expect(report.evidence).toEqual({
    overlap: "overlapping",
    boundaries: [
      { value: "18.99", unit: "GBP", beforeApplies: true, afterApplies: false },
      { value: "19.01", unit: "GBP", beforeApplies: false, afterApplies: true },
    ],
  });
});

it("asks for a time target without inventing one", () => {
  const before = "The service must respond quickly.";
  const after = "The service must respond promptly.";
  const report = compareRules(before, after);
  expect(report.questions).toMatchObject([{
    kind: "ambiguity", prompt: "What measurable time limit applies to this action?",
    before: { text: "quickly" }, after: { text: "promptly" },
  }, { kind: "unsupported" }]);
  expect(report.evidence).toEqual({ overlap: "unknown" });
  expect(compareRules(before, "The service must respond quickly within 3 seconds.").questions.find(row => row.kind === "ambiguity")?.after)
    .toBeUndefined();
});

it("bounds passage input and handles long whitespace without relying on a risky regex match", () => {
  for (const input of ["", " ", "x".repeat(8_193), null as never]) {
    expect(() => compareRules(input, above)).toThrow(/two nonempty rule passages/);
  }
  const spaces = " ".repeat(8_000);
  expect(compareRules(`The bank${spaces}must review payouts above USD 5,000.`, atLeast).evidence.boundary)
    .toMatchObject({ value: "5000.00", beforeApplies: false, afterApplies: true });
  expect(compareRules(`The bank${spaces}reviews payouts.`, atLeast).evidence.overlap).toBe("unknown");
});

it.each(["above USD 50", "at least USD 10 and below USD 20"])("does a fixed number of linear scans with %s", bounds => {
  const scans = (length: number) => {
    const calls: { source: string; characters: number }[] = [];
    const exec = RegExp.prototype.exec;
    const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, text: string) {
      calls.push({ source: this.source, characters: text.length });
      return exec.call(this, text);
    });
    try {compareRules(`The bank must review ${"a".repeat(length)} ${bounds}.`, above);} finally {spy.mockRestore();}
    return calls;
  };
  const short = scans(1_000);
  const long = scans(8_000);
  expect(long.length).toBe(short.length);
  expect(Math.max(...long.map(({ characters }) => characters))).toBeLessThan(8_100);
  // An unanchored alternative that opens with an open run and then needs more text rescans the run from every position.
  const rescans = /(?:^|\|)(?:\[[^\]]*\]|\\\w(?:\{[^}]*\})?|\.|G)[+*](?!$|\|)/;
  const withoutGroups = (source: string): string => {
    const outer = source.replaceAll(/\((?:[^()\\]|\\.)*\)/g, "G");
    return outer === source ? source : withoutGroups(outer);
  };
  expect("(?:x)+ly$").toSatisfy((source: string) => rescans.test(withoutGroups(source)));
  expect(long.map(({ source }) => source).filter(source => rescans.test(withoutGroups(source)))).toEqual([]);
});

it("agrees with direct comparisons around every pair of signed cent thresholds", () => {
  const operators: Record<string, (value: number, limit: number) => boolean> = {
    above: (v, n) => v > n, "at least": (v, n) => v >= n, below: (v, n) => v < n,
    "at most": (v, n) => v <= n, "equal to": (v, n) => v === n,
  };
  const cents = [-3, -2, -1, 0, 1, 2, 3];
  const rules = Object.entries(operators).flatMap(([name, applies]) => cents.slice(1, -1).map(limit => ({
    sentence: `The bank must review payouts ${name} USD ${(limit / 100).toFixed(2)}.`,
    applies: (value: number) => applies(value, limit),
  })));
  for (const left of rules) {
    for (const right of rules) {
      const differs = (value: number) => left.applies(value) !== right.applies(value);
      const both = (value: number) => left.applies(value) && right.applies(value);
      const { boundary, boundaries, overlap } = compareRules(left.sentence, right.sentence).evidence;
      expect(overlap).toBe(cents.some(both) ? "overlapping" : "disjoint");
      const examples = boundaries ?? (boundary ? [boundary] : []);
      expect(examples).toHaveLength(new Set(cents.filter(differs).map(left.applies)).size);
      for (const example of examples) {
        const value = Number(example.value.replace(".", ""));
        expect(differs(value)).toBe(true);
        expect(example.beforeApplies).toBe(left.applies(value));
        expect(example.afterApplies).toBe(right.applies(value));
      }
      const contrary = right.sentence.replace("must", "must not");
      const { conflict } = compareRules(left.sentence, contrary).evidence;
      expect(!!conflict).toBe(cents.some(both));
      if (conflict) {expect(both(Number(conflict.witness?.value.replace(".", "")))).toBe(true);}
    }
  }
});
