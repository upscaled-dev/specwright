import { expect, it } from "vitest";
import { reviewHistory } from "./defect-history";
import { readHistory, type History, type Report } from "./defect-input";
import example from "./example/history.json";

const scope: History["scope"] = {
  site: "example.atlassian.net", project: "SHOP", suite: "checkout", capturedAt: "2026-12-03T12:00:00.000Z", complete: true,
};
const reopenedAt = "2026-12-02T09:00:00.000Z";
const retry = { id: "retry" };
const visa = { id: "retry", example: "visa" };
const amex = { id: "retry", example: "amex" };

function report(id: number, values: Partial<Report> = {}): Report {
  return {
    id: String(id), key: `SHOP-${id}`, title: `Defect ${id}`, classification: "confirmed",
    cases: [], reopened: [], versions: [], criteria: [], fixes: [], runs: [], ...values,
  };
}
function history(...reports: Report[]): History {
  return { scope, reports };
}

it("replays the documented offline history and keeps wording clues independent of the exact example", () => {
  const data = readHistory(example);
  expect(reviewHistory(data).counts).toEqual({ issues: 4, reports: 5, confirmed: 2, flaky: 0, infrastructure: 1, untriaged: 0 });
  const review = reviewHistory(data, visa, "refund expired");
  expect(review.confirmed).toMatchObject([{
    id: "20001", key: "SHOP-211", cases: [visa],
    members: [{ id: "20001", key: "SHOP-211" }, { id: "20002", key: "SHOP-212" }],
    reopened: [{ id: "20001", key: "SHOP-211", at: reopenedAt }],
  }]);
  expect(review.counts).toEqual({ reports: 3, issues: 2, confirmed: 1, flaky: 0, infrastructure: 0, untriaged: 0 });
  const repeatedRun = review.confirmed[0]!.evidence.flatMap(row => row.runs).filter(run => run.runId === "run-1");
  expect(repeatedRun.map(({ attempt, kind, outcome }) => [attempt, kind, outcome])).toEqual([
    [1, "original", "failed"], [2, "original", "failed"],
  ]);
  expect(review.missingReproducers).toEqual([expect.objectContaining({
    key: "SHOP-213", scope, prompt: "Is a regression test missing, or is there an existing case to link?",
  })]);
  expect(review.wordingClues).toEqual([{
    id: "20003", key: "SHOP-213", title: "Refund sent to an expired card", classification: "confirmed",
    source: { id: "20003", key: "SHOP-213" }, terms: ["refund", "expired"],
  }]);
  expect(reviewHistory(data, retry).confirmed).toEqual([]);
  expect(reviewHistory(data, amex).confirmed).toEqual([]);
});

it.each(["QuickShip", "quickship"])("explains whole compound matches for %s", query => {
  const data = history(report(1, { title: "quickship" }), report(2, { title: "QuickShip unavailable" }),
    report(3, { title: "Ship unavailable" }));
  const { wordingClues } = reviewHistory(data, undefined, query);
  expect(wordingClues.map(({ key, source, terms }) => [key, source.key, terms])).toEqual([
    ["SHOP-1", "SHOP-1", ["quickship"]], ["SHOP-2", "SHOP-2", ["quickship"]],
  ]);
});

it("counts distinct compound aliases selected by the index toward the wording query limit", () => {
  const aliases = Array.from({ length: 101 }, (_, i) =>
    `a${String.fromCharCode(97 + Math.floor(i / 10))}X${String.fromCharCode(97 + i % 10)}`);
  const data = history(report(1, { title: aliases.join(" ") }));
  const valid = reviewHistory(data, undefined, aliases.slice(0, 100).join(" "));
  expect(valid.wordingClues[0]?.terms).toHaveLength(100);
  expect(() => reviewHistory(data, undefined, aliases.join(" "))).toThrow(/wording query exceeds the term limit/);
});

it("counts each issue once and keeps distinct runs and reopenings unmodified", () => {
  const original: Report["runs"][number] = {
    runId: "attempt", attempt: 1, identity: visa, kind: "original", outcome: "failed", project: "chromium",
    environment: "staging", revision: "627ec73", failedStep: "Then I see one charge",
  };
  const verification: Report["runs"][number] = {
    runId: "verify", identity: visa, kind: "verification", outcome: "passed", project: "chromium",
    environment: "staging", revision: "6aeec42", flaky: false,
  };
  const later: Report["runs"][number] = {
    runId: "attempt", identity: visa, kind: "later", outcome: "failed", project: "firefox",
    environment: "other staging", revision: "0d4a6f1", failedStep: "Then the retry succeeds",
    mixedEnvironments: true, multipleProjects: true,
  };
  const first = report(1, {
    title: "B payment", cases: [visa, visa], reopened: [reopenedAt], trigger: "Retry after a timeout",
    expected: "One charge", actual: "Two charges", versions: ["1.8.0"], resolution: "Fixed",
    criteria: ["@AC_SHOP-201_1"], fixes: ["6aeec42"], runs: [original, verification],
  });
  const duplicate = { ...first, runs: [verification, original] };
  const secondAttempt = { ...original, attempt: 2 };
  const secondReport = { ...first, runs: [secondAttempt, verification] };
  const observedLater = { ...first, title: "A payment", reopened: [reopenedAt, reopenedAt], runs: [later] };
  const alias = report(2, { duplicateOf: "1", cases: [amex], reopened: [reopenedAt] });
  const tail = report(3, { duplicateOf: "2", cases: [retry] });
  const reports = [tail, alias, first, first, observedLater, duplicate, secondReport];
  const reviewed = reviewHistory(history(...reports));
  expect(reviewHistory(history(...reports.reverse()))).toEqual(reviewed);
  const group = reviewed.confirmed[0]!;
  expect(reviewed.counts).toMatchObject({ issues: 3, reports: 6, confirmed: 1 });
  expect(group).toMatchObject({
    id: "1", title: "A payment", members: [{ id: "1" }, { id: "2" }, { id: "3" }],
    cases: [retry, amex, visa],
    reopened: [{ id: "1", key: "SHOP-1", at: reopenedAt }, { id: "2", key: "SHOP-2", at: reopenedAt }],
  });
  expect(group.evidence).toEqual(expect.arrayContaining([first, observedLater, duplicate, tail, secondReport]));
  expect(group.evidence.flatMap(row => row.runs)).toEqual(expect.arrayContaining([original, secondAttempt, verification, later]));
  expect(reviewHistory(history(...reports), amex).confirmed.map(row => row.id)).toEqual(["1"]);
  expect(reviewHistory(history(...reports), retry).confirmed.map(row => row.id)).toEqual(["1"]);
  expect(reviewHistory(history(...reports), { id: "retry", example: "discover" }).confirmed).toEqual([]);
  expect(group).not.toHaveProperty("recurrence");
});

it("keeps a separate parent selection only when its own issue has no linked example", () => {
  const parent = report(1, { cases: [retry] });
  const row = report(1, { cases: [visa] });
  const independent = report(2, { cases: [retry] });
  const data = history(parent, row, independent);
  expect(reviewHistory(data, retry).confirmed.map(group => group.id)).toEqual(["2"]);
  expect(reviewHistory(data, visa).confirmed).toMatchObject([
    { id: "1", cases: [visa], evidence: expect.arrayContaining([parent, row]) },
  ]);
});

it("keeps infrastructure, flaky and untriaged evidence outside confirmed defect totals", () => {
  const flaky = report(2, { cases: [visa], classification: "flaky" });
  const infrastructure = report(3, { classification: "infrastructure", title: "Unreachable test sandbox" });
  const untriaged = report(4, { classification: "untriaged", title: "Expired refund suspected" });
  const definite = report(1, { title: "Refund sent to expired card" });
  const data = history(flaky, infrastructure, untriaged, definite);
  const all = reviewHistory(data);
  expect(all.counts).toEqual({ reports: 4, issues: 4, confirmed: 1, flaky: 1, infrastructure: 1, untriaged: 1 });
  expect(all.flaky.map(row => row.id)).toEqual(["2"]);
  expect(all.infrastructure.map(row => row.id)).toEqual(["3"]);
  expect(all.untriaged.map(row => row.id)).toEqual(["4"]);
  expect(all.missingReproducers.map(row => row.id)).toEqual(["1"]);
  const selected = reviewHistory(data, visa, "expired refund");
  expect(selected.confirmed).toHaveLength(0);
  expect(selected.flaky.map(row => row.id)).toEqual(["2"]);
  expect(selected.wordingClues.map(row => [row.id, row.classification])).toEqual([["4", "untriaged"], ["1", "confirmed"]]);
});

it.each([
  [[report(1, { duplicateOf: "1" })], /Cycle/],
  [[report(1, { duplicateOf: "2" }), report(2, { duplicateOf: "1" })], /Cycle/],
  [[report(1, { duplicateOf: "5" })], /Unknown duplicate/],
  [[report(1, { duplicateOf: "2", classification: "untriaged" }), report(2)], /Only confirmed/],
  [[report(1, { duplicateOf: "2" }), report(2, { classification: "flaky" })], /Only confirmed/],
  [[report(1, { duplicateOf: "2" }), report(1, { duplicateOf: "3" }), report(2), report(3)], /Conflicting defect/],
  [[report(1), report(1, { duplicateOf: "2" }), report(2)], /Conflicting defect/],
  [[report(1), report(1, { classification: "infrastructure" })], /Conflicting defect/],
  [[report(1), report(1, { key: "SHOP-2" })], /Conflicting defect/],
  [[report(1), report(2, { key: "SHOP-1" })], /Conflicting IDs/],
  [[report(1), report(2, { key: "SHOP-OTHER-2", duplicateOf: "1" })], /outside the project scope/],
] as const)("rejects invalid, conflicting and cross-project histories", (reports, expected) => {
  expect(() => reviewHistory(history(...reports), visa)).toThrow(expected);
});

it("bounds wording work and reports its limit independently from deterministic evidence", () => {
  const data = history(report(1, { cases: [visa] }));
  expect(reviewHistory(data, undefined, "... ").wordingClues).toEqual([]);
  expect(() => reviewHistory(data, undefined, null as never)).toThrow(/size-limited defect wording query/);
  expect(() => reviewHistory(data, undefined, "x".repeat(2049))).toThrow(/size-limited defect wording query/);
  expect(() => reviewHistory(data, undefined, Array.from({ length: 101 }, (_, i) => `word${i}`).join(" ")))
    .toThrow(/wording query exceeds the term limit/);
  const shared = "refund ".repeat(512);
  const large = history(...Array.from({ length: 2000 }, (_, n) => report(n + 1, { trigger: shared, cases: [visa] })));
  const result = reviewHistory(large, visa, "refund");
  expect(result.wordingLimited).toBe(true);
  expect(result.wordingClues).toHaveLength(0);
  expect(result.counts.confirmed).toBe(2000);
});

it("compresses long duplicate chains and bounds repeated wording clues", () => {
  const reports = Array.from({ length: 10_000 }, (_, i) => report(i + 1, {
    ...(i < 9999 && { duplicateOf: String(i + 2) }), cases: i === 0 ? [visa] : [],
  }));
  const result = reviewHistory(history(...reports), visa);
  expect(result.counts).toMatchObject({ reports: 10_000, issues: 10_000, confirmed: 1 });
  expect(result.confirmed[0]?.id).toBe("10000");
  expect(result.confirmed[0]?.cases).toEqual([visa]);
  const multiple = history(...Array.from({ length: 15 }, (_, i) => report(i + 1, { title: "Refund payment" })));
  const clues = reviewHistory(multiple, undefined, "refund").wordingClues;
  expect(clues).toHaveLength(10);
  expect(clues.map(row => row.key)).toEqual(
    multiple.reports.map(row => row.key).sort().slice(0, 10));
});

it("keeps a whole-case link when a duplicate links one example of the same case", () => {
  const reviewed = reviewHistory(history(report(1, { cases: [retry] }), report(2, { duplicateOf: "1", cases: [visa] })));
  expect(reviewed.confirmed).toMatchObject([{ id: "1", cases: [retry, visa] }]);
});

it("needs two matching content words before suggesting a defect for a longer query", () => {
  const data = history(report(1, { title: "The card is declined" }), report(2, { title: "The refund is late" }));
  const keys = (query: string) => reviewHistory(data, undefined, query).wordingClues.map(row => row.key);
  expect(keys("the receipt is missing")).toEqual([]);
  expect(keys("the refund is missing")).toEqual([]);
  expect(keys("why is the refund late")).toEqual(["SHOP-2"]);
  expect(keys("refund")).toEqual(["SHOP-2"]);
  expect(keys("the refund")).toEqual(["SHOP-2"]);
  expect(keys("the")).toEqual([]);
});
