import { expect, it, vi } from "vitest";
import { fetchStory } from "../../stories/jira-story";
import { Logger } from "../../utils/logger";

const key = "SHOP-142";
const site = "tenant.atlassian.net";
const connection = {
  site, credentials: { email: "user@example.invalid", token: "dummy" }, logger: Logger.create(),
};
function read(fields: object, field = "description") {
  const fetchImpl = vi.fn(async () => Response.json({ key, fields: { summary: "Checkout", ...fields } }));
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
  expect([...story.criteria]).toEqual([["AC-VISA", "Approve"], ["AC-42", "Decline"], ["SHOP-12", "Refund"]]);
  expect([...story.children]).toEqual(["SHOP-12"]);
});

it("does not guess between duplicate IDs, unavailable fields and an empty list", async () => {
  const duplicate = await read({ description: "AC-1: First\nac-1: Second\nAC-2: Unique" });
  expect([...duplicate.criteria]).toEqual([["AC-2", "Unique"]]);
  expect(duplicate.notice).toContain("Duplicate");
  for (const fields of [{}, { description: false }, { description: { type: "doc" } }]) {
    expect((await read(fields)).readable).toBe(false);
  }
  expect((await read({ description: null })).notice).toContain("no explicit criteria");
  await expect(read({ description: Array.from({ length: 201 }, (_, i) => `AC-${i}: Test`).join("\n") }))
    .rejects.toThrow("Too many");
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
  for (const response of [new Response(null, { status: 404 }), Response.json(null), Response.json({ key })]) {
    await expect(fetchStory({ ...connection, fetchImpl: async () => response }, key, "description", "Criterion"))
      .rejects.toThrow("confirm");
  }
});
