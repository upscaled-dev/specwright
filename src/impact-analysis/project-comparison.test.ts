import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { run } from "./cli";
import concurrent from "./example/conflict.json";
import initial from "./example/project.json";
import changed from "./example/project-after.json";
import { checkProjectRules, compareProjectRules } from "./project-comparison";
import { readProject } from "./project-input";

const before = readProject(initial);
const after = readProject(changed);
const issue = changed.issues[0]!;
const compare = (patch: object) => compareProjectRules(before,
  readProject({ ...changed, issues: [{ ...issue, ...patch }] }), "SHOP-142", "AC1");

it("compares the original payout passages and identifies the exact cent whose applicability changed", () => {
  const files = ["project.json", "project-after.json"].map(file => path.join(__dirname, "example", file));
  const report = JSON.parse(run(["--compare", ...files, "SHOP-142", "AC 01"]));
  expect(report).toMatchObject({ status: "compared",
    comparison: { evidence: { boundary: { value: "5000.00", unit: "USD", beforeApplies: false, afterApplies: true } } } });
  for (const [side, data] of [["before", initial], ["after", changed]] as const) {
    const description = data.issues[0]!.description;
    const { criterion, wordingStart, wording } = report[side];
    expect(description.slice(criterion.start, criterion.end)).toBe(criterion.text);
    expect(description.slice(wordingStart, criterion.end)).toBe(wording);
    const { start, end, text } = report.comparison.spans[side].boundary;
    expect(description.slice(wordingStart + start, wordingStart + end)).toBe(text);
  }
});

it("checks two payout ranges from a project export and cites the sole conflicting cent", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "impact-rule-range-"));
  try {
    const writeProject = (file: string, description: string, capturedAt = concurrent.capturedAt) => {
      const input = path.join(dir, file);
      const summary = "Payouts are within the scope of this policy.";
      writeFileSync(input, JSON.stringify({ ...concurrent, capturedAt, issues: [{ ...concurrent.issues[0]!, summary, description }] }));
      return input;
    };
    const beforeBounds = "at least USD 10 and below USD 20";
    const afterBounds = "at least USD 19.99 and at most USD 30";
    const before = `The bank must review payouts ${beforeBounds}.`;
    const after = `The bank must not review payouts ${afterBounds}.`;
    const description = `Payout policy\n\nAC1- ${before}\nAC2- ${after}`;
    const check = (description: string) => JSON.parse(run([
      "--check", writeProject("check.json", description), "SHOP-142", "AC1", "AC2",
    ]));
    const report = check(description);
    expect(report).toMatchObject({
      status: "compared", mode: "same-snapshot", before: { criterion: { id: "AC-1" }, wording: before },
      after: { criterion: { id: "AC-2" }, wording: after }, comparison: { questions: [] },
    });
    expect(report.comparison.evidence).toEqual({
      overlap: "overlapping", conflict: {
        before: { start: 0, end: before.length, text: before }, after: { start: 0, end: after.length, text: after },
        witness: { value: "19.99", unit: "USD" },
      },
    });
    for (const [side, bounds] of [["before", beforeBounds], ["after", afterBounds]] as const) {
      const { criterion, wordingStart, wording } = report[side];
      expect(description.slice(criterion.start, criterion.end)).toBe(criterion.text);
      expect(description.slice(wordingStart, criterion.end)).toBe(wording);
      const { start, end, text } = report.comparison.spans[side].boundary;
      expect(text).toBe(bounds);
      expect(description.slice(wordingStart + start, wordingStart + end)).toBe(bounds);
    }
    expect(check(description.replace(afterBounds, ">= USD 20")).comparison.evidence).toEqual({ overlap: "disjoint" });

    const revisedBounds = "above USD 10 and at most USD 20";
    const revised = JSON.parse(run([
      "--compare", writeProject("before.json", `AC1- ${before}`),
      writeProject("after.json", `AC1- ${before.replace(beforeBounds, revisedBounds)}`, "2026-12-03T12:00:00.000Z"),
      "SHOP-142", "AC1",
    ]));
    expect(revised).toMatchObject({ status: "compared", mode: "revisions", comparison: {
      changes: [{ field: "boundary", before: { text: beforeBounds }, after: { text: revisedBounds } }], questions: [],
    } });
    expect(revised.comparison.evidence).toEqual({ overlap: "overlapping", boundaries: [
      { value: "10.00", unit: "USD", beforeApplies: true, afterApplies: false },
      { value: "20.00", unit: "USD", beforeApplies: false, afterApplies: true },
    ] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  "All USD payouts are out of scope.", "USD payouts are outside the scope of this policy.",
  "USD payouts are outside of the scope of this policy.",
  "USD payouts are out\t of  scope.", "USD payouts are out-of-scope.",
])("withholds range evidence in both project modes when the context says %s", exclusion => {
  const required = "The bank must review payouts at least USD 10 and below USD 20.";
  const contrary = "The bank must not review payouts at least USD 19.99 and at most USD 30.";
  const revised = "The bank must review payouts above USD 10 and at most USD 20.";
  for (const [summary, preamble, companion] of [
    [exclusion, "", ""], ["Review a payout", exclusion, ""], ["Review a payout", "", `AC3- ${exclusion}`],
  ]) {
    const snapshot = (criteria: string, capturedAt = concurrent.capturedAt) => readProject({
      ...concurrent, capturedAt, issues: [{ ...concurrent.issues[0]!, summary,
        description: [preamble, criteria, companion].filter(Boolean).join("\n"),
      }],
    });
    const checked = checkProjectRules(snapshot(`AC1- ${required}\nAC2- ${contrary}`), "SHOP-142", "AC1", "AC2");
    const compared = compareProjectRules(snapshot(`AC1- ${required}`),
      snapshot(`AC1- ${revised}`, "2026-12-03T12:00:00.000Z"), "SHOP-142", "AC1");
    for (const [report, mode] of [[checked, "same-snapshot"], [compared, "revisions"]] as const) {
      expect(report).toMatchObject({
        status: "confirmation-required", mode, question: expect.stringContaining("surrounding restriction"),
        before: { qualification: expect.stringContaining(exclusion) }, after: { qualification: expect.stringContaining(exclusion) },
      });
      expect(report).toHaveProperty("comparison.evidence", { overlap: "unknown" });
    }
    expect(checked).toMatchObject({ comparison: { changes: [{ field: "polarity" }, { field: "boundary" }] } });
    expect(compared).toMatchObject({ comparison: { changes: [{ field: "boundary",
      before: { text: "at least USD 10 and below USD 20" }, after: { text: "above USD 10 and at most USD 20" },
    }] } });
  }
});

it.each([" ", ""])("asks about a restriction in a status with %j on both sides", gap => {
  const text = (value: string) => ({ type: "text", text: value });
  const snapshot = (source: typeof initial | typeof changed, amount: string, label: string) => readProject({ ...source, issues: [{ ...source.issues[0]!, description: {
    type: "doc", content: [[text(`This rule is${gap}`), { type: "status", attrs: { text: label } }, text(`${gap}in force`)],
      [text(`AC1: The bank must review payouts above USD ${amount}.`)]].map(content => ({ type: "paragraph", content })),
  } }] });
  const report = (label: string) => compareProjectRules(snapshot(initial, "5,000", label), snapshot(changed, "10,000", label), "SHOP-142", "AC1");
  expect(report("NOT")).toMatchObject({ status: "confirmation-required", question: "Does the surrounding restriction or exemption apply to this rule?" });
  expect(report("NOW").status).toBe("compared");
});

it("leaves uncertain identities, changed scope and inconsistent revisions for a reviewer", () => {
  const { description } = issue;
  for (const patch of [{ key: "SHOP-99" }, { id: "9999" }, { summary: "Overseas" },
    { updated: initial.issues[0]!.updated }, { updated: "2026-12-31T00:00:00Z" }, { updated: "2025-01-01T00:00:00Z" },
    ...["Unnumbered.", description.replace("Domestic", "Foreign"), description.replace("AC1", "AC3"),
      description.replace("AC2", "AC1"), description.replace("receipt", "memo"),
      description + "\nAC3- Split.", description.split("\nAC2")[0]].map(description => ({ description }))]) {
    const report = compare(patch);
    expect(report.status).toBe("confirmation-required");
    expect(report).not.toHaveProperty("comparison");
  }
  expect(compare({ updated: "" }).status).toBe("compared");
  expect(compareProjectRules(before, after, "SHOP-143", "AC1").status).toBe("compared");
  const future = readProject({ ...initial, capturedAt: "2025-01-01T12:00:00.000Z" });
  expect(compareProjectRules(future, after, "SHOP-142", "AC1").status).toBe("confirmation-required");
});

it("prevents comparisons across sites, projects or reversed snapshots", () => {
  for (const patch of [{ site: "other.atlassian.net" }, { project: "OTHER" }]) {
    const wrong = readProject({ ...changed, ...patch, issues: [] });
    expect(() => compareProjectRules(before, wrong, "SHOP-142", "AC1")).toThrow(/same Jira/);
  }
  expect(() => compareProjectRules(after, before, "SHOP-142", "AC1")).toThrow(/later/);
  expect(() => compareProjectRules(before, after, "SHOP-987", "AC1")).toThrow(/original issue/);
  expect(() => compareProjectRules(before, after, "SHOP-142", "!?")).toThrow(/criterion/);
  expect(() => run(["--compare"])).toThrow(/Usage/);
});

it.each(["Payouts of exactly USD 5,000 are exempt.", "This policy exempts payouts."])(
  "withholds applicability evidence when the summary, preamble or companion says %s", exemption => {
    for (const place of ["summary", "preamble", "companion"]) {
      const qualify = (snapshot: typeof initial) => {
        const issue = snapshot.issues[0]!;
        const summary = place === "summary" ? exemption : issue.summary;
        const description = place === "preamble" ? issue.description.replace("Domestic transfers only.", exemption)
          : place === "companion" ? issue.description + "\nAC3- " + exemption : issue.description;
        return readProject({ ...snapshot, issues: [{ ...issue, summary, description }] });
      };
      const report = compareProjectRules(qualify(initial), qualify(changed), "SHOP-142", "AC1");
      expect(report).toMatchObject({
        status: "confirmation-required", before: { qualification: expect.stringContaining(exemption) },
        comparison: { changes: [{ field: "boundary" }] },
      });
      expect(report).toHaveProperty("comparison.evidence", { overlap: "unknown" });
    }
  },
);

it("withholds a conflict for an exemption and reads quoted exemption words as text", () => {
  const description = "AC1- The bank must review refunds above USD 100.\nAC2- The bank must not review refunds above USD 100.";
  const check = (summary: string) => checkProjectRules(readProject({
    ...initial, issues: [{ ...initial.issues[0]!, summary, description }],
  }), "SHOP-142", "AC1", "AC2");
  const restricted = check("This policy exempts refunds.");
  expect(restricted.status).toBe("confirmation-required");
  expect(restricted).toHaveProperty("comparison.evidence", { overlap: "unknown" });
  for (const phrase of ['"exempts refunds"', '"out of scope"', "'outside the scope'", "“out-of-scope”", "‘out of scope’"]) {
    expect(check(`The phrase ${phrase} appears in the glossary.`)).toMatchObject({
      status: "compared", comparison: { evidence: { conflict: { witness: { unit: "USD", value: "100.01" } } } },
    });
  }
});

it.each([
  ["below USD 100", []],
  ["above EUR 100", ["units"]],
  ["above USD 100.001", ["units"]],
] as const)("preserves which questions are asked under an exemption when the second rule says %s", (range, kinds) => {
  const summary = "This policy exempts refunds.";
  const description = `AC1- The bank must review refunds above USD 100.\nAC2- The bank should not review refunds ${range}.`;
  const snapshot = readProject({ ...initial, issues: [{ ...initial.issues[0]!, summary, description }] });
  const report = checkProjectRules(snapshot, "SHOP-142", "AC1", "AC2");
  expect(report.status).toBe("confirmation-required");
  expect(report).toHaveProperty("comparison.evidence", { overlap: "unknown" });
  expect(report).toHaveProperty("comparison.questions", kinds.map(kind => expect.objectContaining({ kind })));
});

it("shows local wording changes under an unchanged contextual qualifier only for current revisions", () => {
  const summary = "Policy version 3";
  const qualified = readProject({ ...initial, issues: [{ ...initial.issues[0]!, summary }] });
  const version = (updated: string) => readProject({ ...changed, issues: [{ ...issue, summary, updated }] });
  const current = compareProjectRules(qualified, version("2026-12-02T09:00:00Z"), "SHOP-142", "AC1");
  expect(current).toMatchObject({
    status: "confirmation-required", question: expect.stringContaining("surrounding"),
    comparison: { changes: [{ field: "boundary" }], evidence: { overlap: "unknown" } },
  });
  const stale = compareProjectRules(qualified, version("2026-12-31T00:00:00Z"), "SHOP-142", "AC1");
  expect(stale).toMatchObject({ status: "confirmation-required", question: expect.stringContaining("revisions") });
  expect(stale).not.toHaveProperty("comparison");
});

it.each(["doesn't", "doesn’t", "doesnʼt", "doesnʻt"])("withholds definite evidence when surrounding context says %s apply", verb => {
  const summary = `This policy ${verb} apply to payouts.`;
  const withSummary = (snapshot: typeof initial) => readProject({ ...snapshot, issues: [{ ...snapshot.issues[0]!, summary }] });
  const report = compareProjectRules(withSummary(initial), withSummary(changed), "SHOP-142", "AC1");
  expect(report).toMatchObject({
    status: "confirmation-required", before: { qualification: summary },
    comparison: { changes: [{ field: "boundary" }], evidence: { overlap: "unknown" } },
  });
  expect(report).not.toHaveProperty("comparison.evidence.boundary");
});

it("keeps the original passages and asks for review beyond the rule comparison limit", () => {
  const wording = "x".repeat(8_193);
  const description = `AC1- The bank must review payouts.\nAC2- ${wording}`;
  const data = readProject({ ...initial, issues: [{ ...initial.issues[0]!, description }] });
  const report = checkProjectRules(data, "SHOP-142", "AC1", "AC2");
  expect(report).toMatchObject({
    status: "confirmation-required", question: expect.stringContaining("8,192"),
    after: { wording, wordingStart: description.indexOf(wording), criterion: { end: description.length } },
  });
  expect(report).not.toHaveProperty("comparison");
  const paragraphs = description.split("\n").map(text => ({ type: "paragraph", content: [{ type: "text", text }] }));
  const partial = readProject({ ...initial, issues: [{ ...initial.issues[0]!,
    description: { type: "doc", content: [...paragraphs, { type: "rule" }] } }] });
  expect(checkProjectRules(partial, "SHOP-142", "AC1", "AC2")).toMatchObject({ question: expect.stringContaining("incomplete") });
});

it("withholds conflicts and questions about shared cases for an incomplete Jira description", () => {
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const snapshot = (obligation: string) => readProject({ ...changed, issues: [{ ...issue, description: {
    type: "doc", content: [
      paragraph("Domestic transfers only."),
      paragraph("AC1- The bank must review payouts at least USD 5,000."),
      paragraph(`AC2- The bank ${obligation} review payouts at least USD 5,000.`),
      { type: "rule" },
    ],
  } }] });
  const partial = snapshot("must not");
  const changedContext = compareProjectRules(before, partial, "SHOP-142", "AC1");
  const pair = checkProjectRules(partial, "SHOP-142", "AC1", "AC2");
  const mixed = checkProjectRules(snapshot("should not"), "SHOP-142", "AC1", "AC2");
  for (const result of [changedContext, pair, mixed]) {
    expect(result).toMatchObject({
      status: "confirmation-required", question: expect.stringContaining("incomplete"), after: { descriptionIncomplete: true },
    });
  }
  expect(changedContext).not.toHaveProperty("comparison");
  expect(pair).toHaveProperty("comparison.evidence", { overlap: "unknown" });
  expect(mixed).toHaveProperty("comparison.evidence", { overlap: "unknown" });
  expect(mixed).toHaveProperty("comparison.questions", [expect.objectContaining({
    prompt: 'The passages say "must" and "should not". Is that difference intended?',
  })]);
});

it("shows the changed amount beside the question when a Jira description is incomplete", () => {
  const paragraph = (...content: object[]) => ({ type: "paragraph", content });
  const text = (value: string) => ({ type: "text", text: value });
  const withMention = (snapshot: typeof initial, rule: string) => readProject({ ...snapshot, issues: [{ ...snapshot.issues[0]!,
    description: { type: "doc", content: [
      paragraph(text("Owned by "), { type: "mention", attrs: { id: "42" } }), paragraph(text(`AC1- ${rule}`)),
    ] } }] });
  const report = compareProjectRules(withMention(initial, "The bank must review payouts above USD 5,000."),
    withMention(changed, "The bank must review payouts at least USD 5,000."), "SHOP-142", "AC1");
  expect(report).toMatchObject({
    status: "confirmation-required", mode: "revisions", question: expect.stringContaining("incomplete"),
    comparison: { changes: [{ field: "boundary", before: { text: "above USD 5,000" }, after: { text: "at least USD 5,000" } }] },
  });
  expect(report).toHaveProperty("comparison.evidence", { overlap: "unknown" });
});

it("asks instead of citing a conflict when two criteria set a minimum and a maximum", () => {
  const description = "AC1- The bank must keep the balance above USD 100.\nAC2- The bank must not keep the balance above USD 5,000.";
  const data = readProject({ ...initial, issues: [{ ...initial.issues[0]!, description }] });
  expect(checkProjectRules(data, "SHOP-142", "AC1", "AC2")).toHaveProperty("comparison", expect.objectContaining({
    evidence: { overlap: "unknown" }, questions: [expect.objectContaining({ kind: "unsupported" })],
  }));
});

it("cites two conflicting criteria in one snapshot and distinguishes a historical reversal", () => {
  const file = path.join(__dirname, "example", "conflict.json");
  const pair = (second: string) => JSON.parse(run(["--check", file, "SHOP-142", "AC1", second]));
  expect(pair("AC2")).toMatchObject({
    mode: "same-snapshot", before: { criterion: { id: "AC-1" } }, after: { criterion: { id: "AC-2" } },
    comparison: { evidence: { conflict: {
      before: { text: "The bank must review payouts above USD 5,000." },
      after: { text: "The bank must not review payouts at least USD 5,000." }, witness: { unit: "USD", value: "5000.01" },
    } } },
  });
  expect(pair("AC3").status).toBe("confirmation-required");
  expect(() => pair("AC 01")).toThrow(/distinct/);
  expect(() => pair("@")).toThrow(/distinct/);
  expect(() => run(["--check"])).toThrow(/Usage/);
  const reversal = compare({ description: issue.description.replace("must review", "must not review") });
  expect(reversal).toMatchObject({ status: "compared", mode: "revisions" });
  expect(reversal).not.toHaveProperty("comparison.evidence.conflict");
});
