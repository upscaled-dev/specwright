import { expect, it, vi } from "vitest";
import { fetchStory, MAX_REVIEW_TEXT } from "../../stories/jira-story";
import { StoryTitlePatterns } from "../../stories/story-title-patterns";
import { matchTitlePattern, suggestTitlePattern } from "../../stories/jira-title-pattern";
import { memento } from "./helpers/command-manager-harness";
import { CriterionReviews } from "../../stories/criterion-evidence";
import { FeatureParser } from "../../parsers/feature-parser";
import { Logger } from "../../utils/logger";
import jiraSpw46 from "./fixtures/jira-spw-46.json";

const key = "SHOP-142";
const site = "tenant.atlassian.net";
const connection = {
  site, credentials: { email: "user@example.invalid", token: "dummy" }, logger: Logger.create(),
};
function read(fields: object, field = "description", id: unknown = "100") {
  const fetchImpl = vi.fn(async () => Response.json({ id, key, fields: { summary: "Checkout", ...fields } }));
  return fetchStory({ ...connection, fetchImpl }, key, field, "Criterion");
}

it("reads stable IDs from formatted Jira text and ignores unnumbered lists and unrelated subtasks", async () => {
  const text = (value: string) => ({ type: "text", text: value });
  const story = await read({
    customfield_10012: { type: "doc", content: [
      { type: "heading", content: [text("Acceptance criteria")] },
      { type: "bulletList", content: [{ type: "listItem", content: [
        { type: "paragraph", content: [text("AC-"), text("VISA: Approve"), { type: "hardBreak" },
          text("ac-42: Decline"), { type: "mention" }] },
        { type: "paragraph", content: [text("1. No stable identifier")] },
      ] }] }, { type: "rule" }, null,
    ] },
    subtasks: [null, {}, { key: 4, fields: {} },
      { key: "SHOP-11", fields: { issuetype: { name: "Task" }, summary: "Unrelated" } },
      { key: "SHOP-12", fields: { issuetype: { name: "Criterion" }, summary: "Refund" } }],
  }, "customfield_10012");
  expect([...story.criteria]).toEqual([
    ["AC-VISA", { label: "Approve" }], ["AC-42", { label: "Decline", displayId: "ac-42" }], ["SHOP-12", { label: "Refund" }],
  ]);
  expect([...story.children]).toEqual(["SHOP-12"]);
});

it("does not guess between duplicate IDs, unavailable fields and an empty list", async () => {
  const duplicate = await read({ description: "AC 01: First\nac-1: Second\nAC-2: Unique" });
  expect([...duplicate.criteria]).toEqual([["AC-2", { label: "Unique" }]]);
  expect(duplicate.notice).toContain("Duplicate");
  for (const fields of [{}, { description: false }, { description: { type: "doc" } }]) {
    const story = await read(fields);
    expect(story.readable).toBe(false);
    expect(story.notice).toBe("Criteria text unavailable. Local mappings and visible subtasks are shown.");
  }
  const empty = await read({ description: null });
  expect(empty.criteria.size).toBe(0);
  expect(empty.notice).toContain("Jira story loaded. No explicit criteria matched.");
  await expect(read({ description: Array.from({ length: 201 }, (_, i) => `AC-${i}: Test`).join("\n") }))
    .rejects.toThrow("Too many");
});

it.each(["AC1", "AC 1", "AC01", "AC-1", "ac-01"])("reads %s as AC-1 and preserves its spelling", async (id) => {
  const story = await read({ customfield_10012: `Earlier AC9: Discussed\nAC APPROVE: Ordinary prose\n1. Given a card
${id}: Approve\nAC-AC1: Legacy named criterion\nAC-APPROVE: Permit\nAC2 is discussed here` }, "customfield_10012");
  expect([...story.criteria]).toEqual([
    ["AC-1", { label: "Approve", ...(id === "AC-1" ? {} : { displayId: id }) }],
    ["AC-AC1", { label: "Legacy named criterion" }], ["AC-APPROVE", { label: "Permit" }],
  ]);
  expect(story.revision?.criteria.get("AC-1")?.text).toBe("Approve");
});

it("reads hyphen-delimited numbers without interpreting undelimited text or named IDs as numbers", async () => {
  const notes = ["AC1-ordinary prose", "AC-LEGACY - ordinary prose"];
  const story = await read({ description: [...notes,
    "AC1- Approve a valid card", "AC2 - Send a receipt", "AC-AC1: Keep the named check",
  ].join("\n") });
  expect([...story.criteria]).toEqual([
    ["AC-1", { displayId: "AC1", label: "Approve a valid card" }],
    ["AC-2", { displayId: "AC2", label: "Send a receipt" }],
    ["AC-AC1", { label: "Keep the named check" }],
  ]);
  expect(story.revision?.context).toContain(notes.join("\n"));
  expect(story.revision?.criteria.get("AC-1")?.text).toBe("Approve a valid card");
  expect(story.revision?.criteria.get("AC-2")?.text).toBe("Send a receipt");
});

it("keeps large and zero-only criterion codes exact", async () => {
  const large = "9007199254740993123456789";
  const story = await read({ description: `AC000: Zero\nAC-0${large}: Large` });
  expect([...story.criteria.keys()]).toEqual(["AC-0", `AC-${large}`]);
});

it("warns when a numbered text ID collides with a Jira subtask key", async () => {
  const story = await read({ description: "AC01: Approve the payment", subtasks: [
    { key: "AC-1", id: "300", fields: { issuetype: { name: "Criterion" }, summary: "Approve manually" } },
  ] });
  expect([...story.children]).toEqual(["AC-1"]);
  expect(story.criteria.has("AC-1")).toBe(false);
  expect(story.revision?.criteria.has("AC-1")).toBe(false);
  expect(story.notice).toBe("Duplicate criterion IDs were ignored. Review Jira.");
});

it("retains complete numbered step blocks in ADF, including empty paragraphs and hard breaks", async () => {
  const paragraph = (value: string) => ({ type: "paragraph", content: [{ type: "text", text: value }] });
  const story = await read({ description: { type: "doc", content: [
    { type: "paragraph", content: [
      { type: "text", text: "ac ", marks: [{ type: "strong" }] }, { type: "text", text: "01:" },
    ] },
    { type: "paragraph" },
    paragraph("Given a funded account"),
    { type: "paragraph", content: [
      { type: "text", text: "And a verified customer" }, { type: "hardBreak" }, { type: "text", text: "When they pay" },
    ] },
    paragraph("Then record payment"),
    paragraph("But omit card details"),
    paragraph("AC2: Give a receipt"),
  ] } });
  expect(story.criteria.get("AC-1")).toEqual({ displayId: "ac 01", label: "Given a funded account" });
  expect(story.revision?.criteria.get("AC-1")?.text).toBe("Given a funded account\nAnd a verified customer\nWhen they pay\nThen record payment\nBut omit card details");
  expect(story.revision?.criteria.get("AC-2")?.text).toBe("Give a receipt");
});

it("reviews numbered criteria whose steps are in a Jira code block", async () => {
  const steps = "Given a funded account\nWhen I pay\nThen record the payment";
  const story = await read({ description: { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "AC1:" }] },
    { type: "codeBlock", attrs: { language: "gherkin" }, content: [{ type: "text", text: steps }] },
    { type: "paragraph", content: [{ type: "text", text: "AC-REFUND: Offer a refund" }] },
  ] } });
  expect(story.criteria.get("AC-1")).toEqual({ displayId: "AC1", label: "Given a funded account" });
  expect(story.revision?.criteria.get("AC-1")?.text).toBe(steps);
  expect(story.revision?.criteria.get("AC-REFUND")?.text).toBe("Offer a refund");
});

it("keeps all five published Jira Gherkin criteria complete and reviewable", async () => {
  const { response } = jiraSpw46;
  const story = await fetchStory({
    ...connection, fetchImpl: async () => Response.json(response),
  }, response.key, "description", "Criterion");
  const [, ...definitionBlocks] = response.fields.description.content;
  expect(definitionBlocks).toHaveLength(10);
  const expected = Array.from({ length: 5 }, (_, index) => {
    const displayId = `AC${index + 1}`;
    const heading = definitionBlocks[index * 2]!;
    const block = definitionBlocks[index * 2 + 1]!;
    const title = heading.content[0]!.text;
    const steps = block.content[0]!.text;
    expect(heading.type).toBe("paragraph");
    expect(title.startsWith(`${displayId}- `)).toBe(true);
    expect(block).toMatchObject({ type: "codeBlock", attrs: { language: "gherkin" } });
    const lines = steps.split("\n");
    expect(lines[0]).toMatch(/^Given \S/);
    const when = lines.findIndex(line => /^When \S/.test(line));
    const then = lines.findIndex(line => /^Then \S/.test(line));
    expect(when).toBeGreaterThan(0);
    expect(then).toBeGreaterThan(when);
    expect(lines.every(line => /^(Given|When|Then|And|But) \S/.test(line))).toBe(true);
    return { id: `AC-${index + 1}`, displayId, label: title.slice(displayId.length + 2), steps };
  });
  expect([...story.criteria]).toEqual(expected.map(({ id, displayId, label }) => [id, { displayId, label }]));
  expect([...story.revision!.criteria]).toEqual(expected.map(({ id, label, steps }) => [id, { text: `${label}\n${steps}` }]));
});

it("ignores duplicate IDs across Jira paragraphs and code blocks", async () => {
  const story = await read({ description: { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "AC1: Approve the card" }] },
    { type: "paragraph", content: [{ type: "text", text: "AC-REFUND: Offer a refund" }] },
    { type: "codeBlock", content: [{ type: "text", text: "AC-01: The duplicate rule" }] },
  ] } });
  expect(story.notice).toContain("Duplicate criterion IDs");
  expect([...story.criteria.keys()]).toEqual(["AC-REFUND"]);
  expect([...story.revision?.criteria.keys() ?? []]).toEqual(["AC-REFUND"]);
});

it("keeps unsupported contents of Jira code blocks out of review evidence", async () => {
  const story = await read({ description: { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "AC1:" }] },
    { type: "codeBlock", content: [
      { type: "text", text: "Given a funded account\nWhen I pay\nThen record the payment" }, { type: "mention" },
    ] },
  ] } });
  expect(story.criteria.get("AC-1")?.label).toBe("Given a funded account");
  expect(story.revision?.criteria.has("AC-1")).toBe(false);
});

it("keeps review unavailable under a criterion heading with uncertain scope", async () => {
  const story = await read({ description: { type: "doc", content: [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "AC1:" }] },
    { type: "paragraph", content: [{ type: "text", text: "Given a payment is authorized" }] },
    { type: "paragraph", content: [{ type: "text", text: "AC2: Send a receipt" }] },
  ] } });
  expect([...story.criteria.keys()]).toEqual(["AC-1", "AC-2"]);
  expect(story.revision?.criteria.size).toBe(0);
});

it("keeps complete review text independent of shortened labels and neighboring criteria", async () => {
  const criterion = "A".repeat(520);
  const details = (tail: string, exception: string, neighbor = "Send receipt") =>
    read({ description: `For cardholders\nAC-VISA: ${criterion} ${tail}\nExcept for ${exception}\nAC-RECEIPT: ${neighbor}` });
  const before = await details("permit", "business cards");
  const after = await details("deny", "consumer cards");
  const unrelated = await details("permit", "business cards", "Send email receipt");
  expect(after.criteria.get("AC-VISA")).toEqual(before.criteria.get("AC-VISA"));
  expect(before.revision?.context).toBe("Checkout\n\nFor cardholders");
  expect(before.revision?.criteria.get("AC-VISA")?.text).toBe(`${criterion} permit\nExcept for business cards`);
  expect(after.revision?.criteria.get("AC-VISA")?.text).toBe(`${criterion} deny\nExcept for consumer cards`);
  expect(unrelated.revision?.criteria.get("AC-VISA")).toEqual(before.revision?.criteria.get("AC-VISA"));
  const long = await read({ description: `AC-VISA: ${"A".repeat(MAX_REVIEW_TEXT + 1)}` });
  expect(long.criteria.get("AC-VISA")?.label).toHaveLength(500);
  expect(long.revision?.criteria.has("AC-VISA")).toBe(false);
  expect((await read({ description: "AC-VISA: Verify" }, "description", null)).revision).toBeUndefined();
});

it("keeps incomplete Jira formatting and unstable subtask identities out of review evidence", async () => {
  const paragraph = (value: string) => ({ type: "paragraph", content: [{ type: "text", text: value }] });
  const issueId = "12345678901234567890123456789012";
  const childId = "1234567890123456789012345";
  const story = await read({
    description: { type: "doc", content: [
      paragraph("AC-PREVIOUS: Confirm prior settlement"),
      { type: "unknown", content: [paragraph("AC-UNSUPPORTED: Confirm payout")] },
      paragraph("AC-FULL: Confirm verification"),
      paragraph("AC-EMPTY: "),
      paragraph("AC-EMPTY: Ignore ambiguous ID"),
    ] },
    subtasks: [
      { key: "SHOP-9", id: "09", fields: { issuetype: { name: "Criterion" }, summary: "Invalid identity" } },
      { key: "SHOP-10", id: childId, fields: { issuetype: { name: "Criterion" }, summary: "A".repeat(550) } },
    ],
  }, "description", issueId);
  expect([...story.criteria.keys()]).toEqual(["AC-PREVIOUS", "AC-UNSUPPORTED", "AC-FULL", "SHOP-9", "SHOP-10"]);
  expect([...story.revision!.criteria.keys()]).toEqual(["AC-FULL", "SHOP-10"]);
  expect(story.revision?.issueId).toBe(issueId);
  expect(story.revision?.criteria.get("SHOP-10")).toEqual({ childId, text: "A".repeat(550) });
});

it("associates ADF headings and introductions with the criteria in their sections", async () => {
  const block = (type: string, text: string, level?: number) => ({
    type, attrs: { level }, content: [{ type: "text", text }],
  });
  const details = (business: string, parent = "UK accounts") => read({ description: { type: "doc", content: [
    block("paragraph", "Card settlements"),
    block("heading", parent, 1),
    block("heading", "Retail", 2),
    block("paragraph", "In person"),
    block("paragraph", "AC-VISA: Allow payout"),
    block("paragraph", "Except for merchants"),
    block("heading", business, 2),
    block("paragraph", "Verified before ordering"),
    block("paragraph", "AC-BUSINESS: Deny payout"),
  ] } });
  const before = (await details("Business")).revision!;
  const after = (await details("Commercial")).revision!;
  expect(before.context).toBe("Checkout\n\nCard settlements");
  expect(before.criteria.get("AC-VISA")).toEqual({
    text: "Allow payout\nExcept for merchants", scope: ["# UK accounts", "## Retail\nIn person"],
  });
  expect(after.criteria.get("AC-VISA")).toEqual(before.criteria.get("AC-VISA"));
  expect(before.criteria.get("AC-BUSINESS")).toEqual({
    text: "Deny payout", scope: ["# UK accounts", "## Business\nVerified before ordering"],
  });
  expect(after.criteria.get("AC-BUSINESS")?.scope).toEqual(["# UK accounts", "## Commercial\nVerified before ordering"]);
  const overLimit = (await details("B".repeat(4_000), "A".repeat(4_000))).revision!;
  expect(overLimit.criteria.has("AC-VISA")).toBe(true);
  expect(overLimit.criteria.has("AC-BUSINESS")).toBe(false);
});

it("evicts the oldest review when the panel reaches its review limit", async () => {
  const story = await read({ description: "AC-VISA: Check a card" });
  const scenario = { ...FeatureParser.create().parseFeatureContent("Feature: Card\nScenario: Payment\nGiven a card")!
    .scenarios[0]!, filePath: "/workspace/card.feature" };
  const reviews = new CriterionReviews();
  const version = "saved";
  for (let lineNumber = 2; lineNumber <= 502; lineNumber++) {
    expect(reviews.approve(key, "AC-VISA", story, { ...scenario, lineNumber }, version, 200)).toBe(true);
  }
  expect(reviews.evidence(key, "AC-VISA", story, scenario, version, 300)).toBe("Review needed");
  expect(reviews.evidence(key, "AC-VISA", story, { ...scenario, lineNumber: 3 }, version, 300)).toBe("Current");
  expect(reviews.evidence(key, "AC-VISA", story, { ...scenario, lineNumber: 502 }, version, 300)).toBe("Current");
});

it("keeps Jira requests on the trusted site and rejects incomplete or mismatched replies", async () => {
  const fetchImpl = vi.fn(async () => Response.json({ key: "SHOP-1", fields: {} }));
  for (const [host, issue, field] of [
    ["unrelated.example", key, "description"], [site, "../", "description"], [site, key, "description&extra"],
  ] as const) {
    expect(() => fetchStory({ ...connection, site: host, fetchImpl }, issue, field, "Criterion")).toThrow("Invalid");
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(fetchStory({ ...connection, fetchImpl }, key, "description", "Criterion")).rejects.toThrow("confirm");
  await expect(read({ summary: "" })).rejects.toThrow("summary");
  await expect(read({ summary: null })).rejects.toThrow("summary");
  await expect(fetchStory({ ...connection, fetchImpl: async () => new Response(null, { status: 404 }) }, key, "description", "Criterion"))
    .rejects.toThrow("Jira could not find this issue or the account cannot view it (HTTP 404).");
  for (const response of [Response.json(null), Response.json({ key })]) {
    await expect(fetchStory({ ...connection, fetchImpl: async () => response }, key, "description", "Criterion"))
      .rejects.toThrow("confirm");
  }
});

it("reads criteria from Jira task and decision items", async () => {
  const item = (type: string, value: string) => ({ type, attrs: { localId: value }, content: [
    { type: "text", text: value.slice(0, 5) }, { type: "text", text: value.slice(5), marks: [{ type: "strong" }] },
  ] });
  const story = await read({ description: { type: "doc", content: [
    { type: "taskList", attrs: { localId: "list" }, content: [
      item("taskItem", "AC-CARD: Approve a card"),
      { type: "taskList", content: [item("taskItem", "AC2: Send a receipt")] },
    ] },
    { type: "decisionList", content: [item("decisionItem", "AC-REFUND: Offer a refund")] },
  ] } });
  expect([...story.criteria]).toEqual([
    ["AC-CARD", { label: "Approve a card" }], ["AC-2", { displayId: "AC2", label: "Send a receipt" }],
    ["AC-REFUND", { label: "Offer a refund" }],
  ]);
  // Task state is not part of the review text, so these criteria cannot be reviewed.
  expect(story.revision?.criteria.size ?? 0).toBe(0);
});

it("reports criterion IDs that have no text on their line", async () => {
  const story = await read({ description: "AC-CARD:\nApprove a card\nAC2\nSend a receipt\nAC-REFUND: Offer a refund\nAC-REFUND\nCARD" });
  expect([...story.criteria.keys()]).toEqual(["AC-REFUND"]);
  expect(story.notice).toContain("Skipped 2 criterion IDs without text on the same line: AC2, AC-CARD.");
  expect((await read({ description: "AC1:\nGiven a card" })).notice).toBe("Showing identified criteria from Jira.");
});

const scope = { site, key, field: "description" };
const savedScope = JSON.stringify([site, "SHOP", scope.field]);
const patternKey = "storyExplorer.titlePatterns.v1";

it.each([
  ["AC 5 - Verify identity", "Verify identity", "AC-5"],
  ["Check (MAIL) | Notify customer\nCheck (FAX) | Send receipt", "Notify customer", "AC-MAIL"],
  ["Condition: Verify identity\nCondition: Take payment", "Verify identity", undefined],
])("suggests a pattern for %s and shows the extracted title", async (description, title, normalizedId) => {
  const source = (await read({ description })).patternSource!;
  const match = matchTitlePattern(source, suggestTitlePattern(source)!);
  const first = match.preview!({}, new Map()).rows[0]!;
  expect(first.title).toBe(title);
  expect(first.normalizedId).toBe(normalizedId);
});

it("keeps the built-in criterion and subtask when preview storage is full", async () => {
  const task = { key: "SHOP-9", fields: { issuetype: { name: "Criterion" }, summary: "Verify identity" } };
  for (const fields of [
    { description: "AC7: Pay\n" + "\n".repeat(1000), subtasks: [task] },
    { description: "AC7: Pay\n" + "x".repeat(65536), subtasks: [task] },
    { description: "AC7: Pay", subtasks: Array(201).fill(task) },
  ]) {
    const story = await read(fields);
    const patterns = new StoryTitlePatterns(memento());
    expect(patterns.loaded(scope, story).criteria.get("AC-7")?.label).toBe("Pay");
    expect(story.children.has("SHOP-9")).toBe(true);
    expect(patterns.view(scope, story)).toMatchObject({ canPreview: false, notice: expect.stringContaining("preview limit") });
  }
});

it("rejects invalid captures and overly broad or complex expressions without replacing built-in IDs", async () => {
  const source = (await read({ description: "AC1: Pay\nX-Y: Unusable ID\nScenario: Refund" })).patternSource!;
  for (const pattern of ["", "x".repeat(201), "a\nb"]) {
    expect(matchTitlePattern(source, pattern).notice).toContain("one-line");
  }
  expect(matchTitlePattern(source, "(?<title>(abcdef){220})").notice).toContain("too complex");
  expect(matchTitlePattern(source, "(?<title>.{300,})").notice).toContain("repetitions");
  expect(matchTitlePattern(source, "(?<title>.+)", { remaining: 0 }).notice).toContain("matching limit");
  const result = matchTitlePattern(source, "(?<id>[^:]+): (?<title>.+)").preview!({}, new Map());
  expect(result.rows[0]?.notice).toContain("built-in");
  expect(result.rows[1]?.notice).toContain("captured ID is invalid");
  expect(result.matches.size).toBe(1);
  const manual = matchTitlePattern(source, "Scenario: (?<title>.+)").preview!({}, new Map([[2, "bad id"]]));
  expect(manual.rows[0]?.notice).toContain("valid stable ID");
  expect(manual.canApply).toBe(false);
});

it("reports both matching and combined limits and falls back to the original Jira criteria on reload", async () => {
  const titles = Array.from({ length: 201 }, (_, i) => "[" + i + "] Buy item " + i);
  const pattern = String.raw`^\[(?<id>\d+)\] (?<title>.+)$`;
  const state = memento();
  const patterns = new StoryTitlePatterns(state);
  const tooMany = await read({ description: titles.join("\n") });
  expect(matchTitlePattern(tooMany.patternSource!, pattern).notice).toContain("More than 200");
  const mixed = await read({ description: ["AC-CARD: Use card", ...titles.slice(0, 200)].join("\n") });
  await state.update(patternKey, { [savedScope]: { pattern, ids: {} } });
  const loaded = patterns.loaded(scope, mixed);
  expect([...loaded.criteria.keys()]).toEqual(["AC-CARD"]);
  expect(loaded.notice).toContain("criterion limit");
  const match = matchTitlePattern(mixed.patternSource!, pattern).preview!({}, new Map());
  expect(match.canApply).toBe(false);
  expect(match.notice).toContain("200-criterion");
  await state.update(patternKey, { [savedScope]: { pattern: "(", ids: {} } });
  expect(patterns.loaded(scope, mixed).notice).toContain("valid regular expression");
});

it("does not apply a stale preview, an unassigned title or an ID for a different source line", async () => {
  const state = memento();
  const patterns = new StoryTitlePatterns(state);
  const story = await read({ description: "Scenario: Deliver receipt\nScenario: Cancel receipt" });
  const current = () => patterns.view(scope, story);
  const request = { key, sourceRevision: current().sourceRevision };
  await patterns.change(scope, story, { ...request, type: "patternReset" });
  await patterns.change(scope, story, { ...request, type: "patternSuggest", pattern: "", request: 1 });
  const preview = current().preview!.revision;
  const apply = { ...request, preview, type: "patternApply" } as const;
  const assign = { ...request, preview, type: "patternAssign", line: 0, id: "SEND" } as const;
  await patterns.change(scope, story, { ...assign, line: 42 });
  await patterns.change(scope, story, { ...assign, key: "SHOP-143" });
  await patterns.change(scope, story, { ...assign, sourceRevision: 0 });
  await patterns.change(scope, story, apply);
  expect(state.get(patternKey)).toBeUndefined();
  expect(current().preview?.canApply).toBe(false);
  await patterns.change(scope, story, assign);
  expect(current().preview?.canApply).toBe(true);
  await patterns.change(scope, story, { ...request, type: "patternPreview", pattern: "Scenario: (?<title>Cancel .+)", request: 2 });
  await patterns.change(scope, story, apply);
  expect(state.get(patternKey)).toBeUndefined();
  expect(current().preview?.rows.map(row => row.title)).toEqual(["Cancel receipt"]);
  const unreadable = await read({});
  const missing = patterns.view(scope, unreadable);
  await patterns.change(scope, unreadable, { ...apply, sourceRevision: missing.sourceRevision });
  expect(patterns.view(scope, unreadable).preview).toBeUndefined();
});

it("recovers from invalid stored assignments and refuses an extra scope without evicting another project", async () => {
  const state = memento();
  const patterns = new StoryTitlePatterns(state);
  const story = await read({ description: "Scenario: Deliver receipt" });
  const pattern = "^Scenario: (?<title>.+)$";
  const assignments = Object.fromEntries(Array.from({ length: 401 }, (_, index) =>
    [index.toString(16).padStart(64, "0"), "AC-SEND"]));
  for (const ids of [null, { bad: {}, [key]: { badHash: "AC-BAD", ["a".repeat(64)]: "?" } }, { [key]: assignments }]) {
    await state.update(patternKey, { [savedScope]: { pattern, ids } });
    expect(patterns.loaded(scope, story).criteria.size).toBe(0);
  }
  const otherProjects = Object.fromEntries(Array.from({ length: 50 }, (_, index) =>
    [JSON.stringify([site, "TEAM" + index, scope.field]), { pattern, ids: {} }]));
  await state.update(patternKey, otherProjects);
  const sourceRevision = patterns.view(scope, story).sourceRevision;
  await patterns.change(scope, story, { type: "patternSuggest", key, sourceRevision, request: 1, pattern: "" });
  const preview = patterns.view(scope, story).preview!.revision;
  await patterns.change(scope, story, { type: "patternAssign", key, sourceRevision, preview, line: 0, id: "SEND" });
  await patterns.change(scope, story, { type: "patternApply", key, sourceRevision, preview });
  expect(patterns.view(scope, story).notice).toContain("workspace limit");
  expect(state.get(patternKey)).toEqual(otherProjects);
});

it("updates the stable ID for a saved expression and permits reset if a field becomes unreadable", async () => {
  const state = memento();
  const patterns = new StoryTitlePatterns(state);
  const story = await read({ description: "Scenario: Deliver receipt" });
  const pattern = "^Scenario: (?<title>.+)$";
  await state.update(patternKey, { [savedScope]: { pattern, ids: { "SHOP-1": { ["a".repeat(64)]: "AC-OTHER" } } } });
  const sourceRevision = patterns.view(scope, story).sourceRevision;
  await patterns.change(scope, story, { type: "patternPreview", key, sourceRevision, request: 1, pattern });
  const preview = patterns.view(scope, story).preview!.revision;
  await patterns.change(scope, story, { type: "patternAssign", key, sourceRevision, preview, line: 0, id: "SEND" });
  const applied = await patterns.change(scope, story, { type: "patternApply", key, sourceRevision, preview });
  expect(applied?.criteria.get("AC-SEND")?.label).toBe("Deliver receipt");
  const missing = await read({});
  await patterns.change(scope, missing, { type: "patternReset", key, sourceRevision: patterns.view(scope, missing).sourceRevision });
  expect(state.get(patternKey)).toEqual({});
  expect(patterns.loaded(scope, story).criteria.size).toBe(0);
});

it("skips an unmatched optional title and keeps text outside the capture in the review", async () => {
  const story = await read({ description: "Skipped\nRule: Pay [must be audited]" });
  const source = story.patternSource!;
  const match = matchTitlePattern(source, "Skipped|Rule: (?<title>Pay) .+").preview!({}, new Map([[1, "PAY"]]));
  expect(match.rows[0]?.notice).toContain("title must contain");
  expect(source.build(match.matches).revision?.criteria.get("AC-PAY")?.text).toBe("Rule: Pay [must be audited]");
});
