import { expect, it } from "vitest";
import { criterionDefinition } from "../stories/criterion-id";
import { maxIssues, maxProjectCriteria, type ProjectIssue } from "./project-input";
import { ProjectSearch } from "./project-search";

function source(
  number: number,
  options: Partial<Pick<ProjectIssue, "key" | "summary" | "labels" | "components">>
    & { context?: string; blocks?: string[] } = {},
): ProjectIssue {
  const { context = "", blocks = [], ...fields } = options;
  let description = context;
  const criteria = blocks.map(text => {
    if (description) {description += "\n";}
    const start = description.length;
    const id = criterionDefinition(text.split("\n")[0]!)!.id;
    description += text;
    return { id, start, end: description.length, text };
  });
  return {
    id: String(number), key: `SPW-${number}`, summary: "Project work", updated: "2026-12-01T00:00:00.000Z",
    labels: [], components: [], description, criteria, ...fields,
  };
}

it("finds a numbered criterion and returns its original text, offsets and contributing fields", () => {
  const issue = source(17, {
    key: "AB-CD-123", summary: "Transfer approval", context: "🌏 Australia treasury.",
    labels: ["risk review"], components: ["Payments"],
    blocks: ["AC-02: Confirm amount ≥ USD 5,000 before payout.\nRecord the currency.", "AC 3 - Record an audit entry."],
  });
  const causes = source(18, {
    key: "AB-CD-124", summary: "Transfers", context: "Payout > USD 5,000.", blocks: ["AC2: Generic payout."],
  });
  const search = new ProjectSearch([causes, issue]);
  const report = search.search("@AC_AB-CD-123_02 >= 5000 approval Australia payments risk");
  expect(report.results[0]).toEqual({
    issue: { id: "17", key: "AB-CD-123", summary: "Transfer approval", updated: issue.updated },
    exact: { issueKey: true, issueId: false, criterionId: true },
    matches: [
      { field: "criterion", terms: ["5000", ">="] }, { field: "summary", terms: ["approval"] },
      { field: "components", terms: ["payments"] }, { field: "labels", terms: ["risk"] },
      { field: "description", terms: ["australia"] },
    ],
    criterion: issue.criteria[0],
  });
  expect(report.results.find(row => row.issue.id === "18")?.exact.criterionId).toBe(false);
  expect(issue.description.slice(report.results[0]!.criterion!.start, report.results[0]!.criterion!.end))
    .toBe(report.results[0]!.criterion!.text);
  expect(search.search("amount").results.map(row => row.criterion?.id)).toEqual(["AC-2"]);
  expect(search.search("ab-cd-123 AC 02").results[0]?.exact).toEqual({ issueKey: true, issueId: false, criterionId: true });
});

it("retains weighted field evidence, lexical repetition and deduplicated query and tag terms", () => {
  const fillers = { summary: "quality", context: "quality", labels: ["quality"], components: ["quality"], blocks: ["AC1: quality"] };
  const byField = [
    source(1, { ...fillers, blocks: ["AC1: refund"] }),
    source(2, { ...fillers, summary: "refund" }),
    source(3, { ...fillers, components: ["refund", "refund"] }),
    source(4, { ...fillers, components: ["refund"] }),
    source(5, { ...fillers, labels: ["refund"] }),
    source(6, { ...fillers, context: "refund" }),
  ];
  const search = new ProjectSearch(byField);
  const report = search.search("refund");
  expect(report.results.map(row => [row.issue.id, row.matches[0]?.field])).toEqual([
    ["1", "criterion"], ["2", "summary"], ["5", "labels"], ["3", "components"], ["4", "components"], ["6", "description"],
  ]);
  expect(search.search("refund refund refund")).toEqual(report);
  expect(new ProjectSearch([...byField].reverse()).search("refund")).toEqual(report);
  const repeated = new ProjectSearch([
    source(1, { blocks: ["AC1: authorize"] }),
    source(2, { blocks: ["AC1: authorize authorize authorize"] }),
  ]);
  expect(repeated.search("authorize").results.map(row => row.issue.id)).toEqual(["2", "1"]);
});

it("keeps parent-only results at issue scope and returns bounded context from the original description", () => {
  const issue = source(1, {
    context: "Document ".repeat(105) + "escrow cross-check.",
    blocks: ["AC1: Payout verification", "AC2: Retain receipts"],
  });
  const search = new ProjectSearch([issue, source(2, { summary: "Escrow reference", context: "" })]);
  const results = search.search("escrow").results;
  const original = results.find(row => row.issue.id === "1")!;
  expect(results).toHaveLength(2);
  expect(original).not.toHaveProperty("criterion");
  expect(original.context?.text).toContain("escrow");
  expect(original.context?.text).toBe(issue.description.slice(original.context?.start, original.context?.end));
  expect(original.context?.text.length).toBeLessThan(385);
  expect(search.search("escrow payout").results.find(row => row.issue.id === "1")).toMatchObject({
    criterion: { id: "AC-1" },
    matches: [{ field: "criterion", terms: ["payout"] }, { field: "description", terms: ["escrow"] }],
  });
  const amounts = source(3, { context: "x ".repeat(450) + "≥ 5,000", blocks: ["AC1: Record entry"] });
  const normalized = new ProjectSearch([amounts]).search(">= 5000").results[0]!;
  expect(normalized).not.toHaveProperty("criterion");
  expect(normalized.context?.text).toContain("≥ 5,000");
  expect(normalized.context?.text).toBe(amounts.description.slice(normalized.context?.start, normalized.context?.end));
});

it.each([
  ["PayPal", "paypal", "paypal"], ["E2E", "e2e", "e2e"], ["Café", "Cafe\u0301", "café"],
])("finds Jira project text for %s with either spelling and retains the original context", (original, variant, term) => {
  const first = source(1, { context: `Handle ${original} payments.` });
  const second = source(2, { context: `Track ${variant} checkout.` });
  const search = new ProjectSearch([first, second]);
  const result = search.search(original);
  expect(result.results).toEqual(expect.arrayContaining([first, second].map(issue => expect.objectContaining({
    issue: expect.objectContaining({ key: issue.key }), matches: [{ field: "description", terms: [term] }],
    context: { text: issue.description, start: 0, end: issue.description.length },
  }))));
  expect(search.search(variant)).toEqual(result);
});

it("finds the words inside project names that contain a digit", () => {
  const search = new ProjectSearch([source(1, { context: "Start the S3Uploader." }), source(2, { context: "Open CheckoutV2." })]);
  expect(search.search("uploader").results.map(({ issue }) => issue.id)).toEqual(["1"]);
  expect(search.search("checkout").results.map(({ issue }) => issue.id)).toEqual(["2"]);
  expect(search.search("S3Uploader").results.map(({ issue }) => issue.id)).toEqual(["1"]);
});

it("anchors an excerpt at the original character when normalization expands a supplementary symbol", () => {
  const before = "x ".repeat(100);
  const issue = source(1, { context: `${before}\u{1F110} returned.` });
  const start = before.length - 80;
  expect(new ProjectSearch([issue]).search("a").results).toMatchObject([{
    matches: [{ field: "description", terms: ["a"] }],
    context: { text: issue.description.slice(start), start, end: issue.description.length },
  }]);
});

it("distinguishes issue key, issue ID and AC aliases without attaching a missing criterion", () => {
  const search = new ProjectSearch([
    source(1, { key: "AC-123", blocks: ["AC2: Add approvals", "AC3: Verify"] }),
    source(2, { key: "AB-CD-123", blocks: ["AC-123: Edit limit", "AC900: Retain history"] }),
    source(3, { key: "AB-CD-124", blocks: ["AC2: Verify"] }),
  ]);
  expect(search.search("ac-123").results.map(row => row.criterion?.id)).toEqual(["AC-2", "AC-3"]);
  expect(search.search("AC 123").results.map(row => row.exact)).toEqual([{ issueKey: false, issueId: false, criterionId: true }]);
  expect(search.search("id:1 AC0002").results).toMatchObject([
    { issue: { key: "AC-123" }, criterion: { id: "AC-2" }, exact: { issueKey: false, issueId: true, criterionId: true } },
  ]);
  expect(search.search("ac-123 AC900").results).toMatchObject([
    { issue: { key: "AC-123" }, exact: { issueKey: true, issueId: false, criterionId: false } },
  ]);
  expect(search.search("ac-123 AC900").results[0]).not.toHaveProperty("criterion");
  expect(search.search("AB-CD-999 AC2").total).toBe(0);
  expect(search.search("AC999").total).toBe(0);
  expect(search.search("id:7").total).toBe(0);
  expect(search.search("... ? *").total).toBe(0);
  expect(search.search("").total).toBe(0);
});

it("keeps quantity, currency and comparison tokens separate from prose", () => {
  const search = new ProjectSearch([
    source(1, { blocks: ["AC1: ≥ USD +05,000.50 == 10%"] }),
    source(2, { blocks: ["AC1: ≤ EUR −5,000.50 != 0%"] }),
  ]);
  const greater = search.search(">= USD 5000.5 = 10%");
  expect(greater.results[0]).toMatchObject({
    issue: { id: "1" }, matches: [{ field: "criterion", terms: ["%", "10", "5000.5", "=", ">=", "usd"] }],
  });
  const smaller = search.search("<= EUR -5000.500 ≠ 0%");
  expect(smaller.results[0]).toMatchObject({
    issue: { id: "2" }, matches: [{ field: "criterion", terms: ["!=", "%", "-5000.5", "0", "<=", "eur"] }],
  });
  expect(search.search("5000").total).toBe(0);
  expect(search.search("−0.000").results[0]?.matches).toEqual([{ field: "criterion", terms: ["0"] }]);
  const longDecimal = "0." + "0".repeat(16_000) + "1";
  const bounded = new ProjectSearch([source(3, { context: `${longDecimal} ${"x".repeat(65)} retained` })]);
  expect(bounded.search("0").total).toBe(0);
  expect(bounded.search("x".repeat(64)).total).toBe(0);
  expect(bounded.search("retained").total).toBe(1);
});

it("keeps index instances independent and handles prototype-named terms safely", () => {
  const issue = source(1, {
    summary: "constructor __proto__ toString", blocks: ["AC1: constructor token"],
    labels: ["hasOwnProperty"],
  });
  const older = new ProjectSearch([issue]);
  issue.summary = "replacement";
  issue.criteria[0]!.text = "AC1: new wording";
  const current = new ProjectSearch([issue]);
  const original = older.search("constructor __proto__");
  expect(original.results[0]?.matches).toEqual([
    { field: "criterion", terms: ["constructor"] }, { field: "summary", terms: ["constructor", "proto"] },
  ]);
  expect(current.search("constructor __proto__").total).toBe(0);
  expect(current.search("replacement").total).toBe(1);
  expect(older.search("replacement").total).toBe(0);
  original.results[0]!.criterion!.text = "Modified return value";
  expect(older.search("constructor").results[0]?.criterion?.text).toBe("AC1: constructor token");
  expect(() => new ProjectSearch([issue, issue])).toThrow(/Duplicate issue/);
  expect(() => new ProjectSearch([issue, { ...issue, id: "2" }])).toThrow(/Duplicate issue/);

  const text = "Independent criterion";
  const withoutHeading = new ProjectSearch([{
    ...issue, description: text, criteria: [{ id: "AC-1", text, start: 0, end: text.length }],
  }]);
  expect(withoutHeading.search("independent").results[0]?.criterion?.text).toBe(text);
});

it("bounds queries, pages and project inputs", () => {
  const issue = source(1);
  const search = new ProjectSearch([issue]);
  expect(() => search.search(null as never)).toThrow(/size-limited project search query/);
  expect(() => search.search("x".repeat(2049))).toThrow(/size-limited project search query/);
  expect(() => search.search(Array.from({ length: 101 }, (_, i) => `term${i}`).join(" "))).toThrow(/term limit/);
  for (const page of [0, -1, 1.5, Infinity, 50001]) {
    expect(() => search.search("project", page)).toThrow(/search page/);
  }
  expect(() => new ProjectSearch(Array(maxIssues + 1).fill(issue))).toThrow(/issue limit/);
  const criterion = { id: "AC-1", text: "AC1: Example", start: 0, end: 12 };
  expect(() => new ProjectSearch([{ ...issue, criteria: Array(maxProjectCriteria + 1).fill(criterion) }]))
    .toThrow(/criterion limit/);
  const repeated = "quality ".repeat(8_000);
  expect(() => new ProjectSearch(Array.from({ length: 130 }, (_, i) => source(i + 1, { context: repeated }))))
    .toThrow(/index term limit/);
  const largeVocabulary = Array.from({ length: 51 }, (_, i) => source(i + 1, {
    context: Array.from({ length: 2_000 }, (_, j) => `term${i * 2_000 + j}`).join(" "),
  }));
  expect(() => new ProjectSearch(largeVocabulary)).toThrow(/index term limit/);
});

it("paginates a broad query over ten thousand issues and every criterion of a requested issue", () => {
  const search = new ProjectSearch(Array.from({ length: 10_000 }, (_, i) => source(i + 1, {
    context: "Transfer workflow review",
    blocks: ["AC1: Check transfer status", "AC2: Log transfer outcome"],
  })));
  const first = search.search("transfer");
  const second = search.search("transfer", 2);
  expect(first).toMatchObject({ total: 20_000, page: 1, pageSize: 50 });
  expect(first.results).toHaveLength(50);
  expect(second.results).toHaveLength(50);
  expect(first.results.at(-1)).not.toEqual(second.results[0]);
  expect(search.search("transfer", 401)).toMatchObject({ total: 20_000, results: [] });

  const many = source(100, { blocks: Array.from({ length: 115 }, (_, i) => `AC${i + 1}: Check ${i}`) });
  const browse = new ProjectSearch([many]);
  expect(browse.search("SPW-100", 3)).toMatchObject({ total: 115, page: 3 });
  expect(browse.search("SPW-100", 3).results.map(row => row.criterion?.id))
    .toEqual(many.criteria.slice(100).map(row => row.id));
}, 15000);

it("recognizes a copied numbered heading and bounds dense searches before allocating all hits", () => {
  const search = new ProjectSearch([source(142, { blocks: ["AC1- First", "AC2- Second"] })]);
  for (const query of ["SPW-142 AC2-", "SPW-142 AC2- Second"]) {
    expect(search.search(query).results[0]).toMatchObject({ exact: { issueKey: true, criterionId: true }, criterion: { id: "AC-2" } });
  }
  const summary = Array.from({ length: 90 }, (_, i) => "term" + i).join(" ");
  const dense = new ProjectSearch(Array.from({ length: 1200 }, (_, i) => source(i + 1, { summary })));
  expect(() => dense.search(summary)).toThrow(/Narrow/);
});

it("searches key-shaped words as text unless they name an issue in a downloaded project", () => {
  const search = new ProjectSearch([
    source(1, { context: "Store the SHA-256 digest.", blocks: ["AC1: Keep the digest"] }),
    source(2, { context: "Export as UTF-8. Follows SPW-900." }),
    source(256, { summary: "Unrelated" }),
  ]);
  const keys = (query: string) => search.search(query).results.map(row => row.issue.key);
  expect(keys("SHA-256")).toEqual(["SPW-1"]);
  expect(keys("utf-8 export")).toEqual(["SPW-2"]);
  expect(keys("SPW-900")).toEqual([]);
  expect(search.search("SPW-256").results).toMatchObject([{ issue: { key: "SPW-256" }, exact: { issueKey: true } }]);
  expect(keys("OTHER-901 AC1")).toEqual([]);
});

it.each([[1, 1], [1, 12], [60, 1], [60, 12]])(
  "ranks a criterion match over a summary match at 5 to 4 when %i of 60 other issues have %i criteria", (numbered, count) => {
    const blocks = Array.from({ length: count }, (_, i) => `AC${i + 1}: Check the stored records`);
    const search = new ProjectSearch([
      source(1, { summary: "refund", context: "Notes" }),
      source(2, { blocks: ["AC1: The bank must approve every refund before the end of the working day"] }),
      ...Array.from({ length: 60 }, (_, i) => source(i + 3, { context: "Notes", blocks: i < numbered ? blocks : [] })),
    ]);
    expect(search.search("refund").results.map(row => row.issue.key)).toEqual(["SPW-2", "SPW-1"]);
  });

it("indexes the parts of a camel-case token longer than the token limit", () => {
  const long = "PaymentAuthorizationReconciliationSettlementNotificationDispatcherFactory";
  const search = new ProjectSearch([
    source(1, { context: `The ${long} must retry.` }), source(2, { context: `The ${"x".repeat(65)}Settled must retry.` }),
  ]);
  const keys = (query: string) => search.search(query).results.map(row => row.issue.key);
  expect(keys("settlement")).toEqual(["SPW-1"]);
  expect(keys(long)).toEqual(["SPW-1"]);
  expect(keys(long.toLowerCase())).toEqual([]);
  expect(keys("settled")).toEqual(["SPW-2"]);
  expect(keys("x".repeat(65))).toEqual([]);
});
