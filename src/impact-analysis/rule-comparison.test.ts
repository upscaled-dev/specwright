import { expect, it } from "vitest";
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
  expect(compareRules("The bank should review payouts.", "The bank must not review payouts.").evidence)
    .toEqual({ overlap: "overlapping" });
});

it("distinguishes disjoint thresholds and only matches identical clear text conditions", () => {
  const before = "The bank must approve payouts if the amount equals USD 5,000.";
  expect(compareRules(before, "The bank must not approve payouts if the amount > USD 5,000.").evidence.overlap)
    .toBe("unknown");
  const disjoint = compareRules(
    "The bank must approve payouts if the amount = USD 5,000.",
    "The bank must not approve payouts if the amount > USD 5,000.",
  );
  expect(disjoint.evidence).toEqual({ overlap: "disjoint" });
  const conditioned = "The bank must approve payouts if the account is open.";
  expect(compareRules(conditioned, "If the account is open, the bank must not approve payouts.").evidence)
    .toMatchObject({ overlap: "overlapping", conflict: {} });
  expect(compareRules(conditioned, "If the account is closed, the bank must not approve payouts.").evidence)
    .toEqual({ overlap: "unknown" });
});

it("shows changes in actor, action, obligation and scope while withholding a conclusion", () => {
  const before = "The bank must review payouts for domestic customers above USD 5,000.";
  const after = "The partner may approve payouts in Europe at least USD 5,000.";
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
  const base = "The bank must approve payouts if the account is open.";
  for (const after of [
    "The bank must not approve payouts if the account is open or balance is sufficient.",
    "The bank must not approve payouts if the account is active when the request arrives.",
    "The bank must not approve payouts if account eligibility applies.",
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

it("accepts an unquantified measurement in a supported guard", () => {
  const before = "The bank must flag claims if the length of pipe > GBP 19.";
  const after = before.replace(">", "≥");
  expect(compareRules(before, after).evidence).toMatchObject({
    boundary: { value: "19.00", unit: "GBP", beforeApplies: false, afterApplies: true },
  });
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
  }, { kind: "scope" }]);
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
