import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Lexer } from "marked";
import { describe, expect, it, vi } from "vitest";
import { captureDefectFile, inFolder, readDefectFile, screenshotType, usableDefectFile } from "../../defects/defect-evidence";
import {
  createJiraBug, defectIssueKey, jiraCloudSite, normalizeJiraBugDraft, verifyDefectIssue,
} from "../../defects/jira-defects";
import { Logger } from "../../utils/logger";
import { defectMarkdown } from "../../webview/defect-markdown";
import { DEFECT_DESCRIPTION_LIMIT, DEFECT_TEXT_LIMIT, parseDefectsClientMessage } from "../../webview/defects-protocol";

describe("Defects message admission", () => {
  const target = { runId: "run-01", failureId: "failure-01" };

  it.each([
    null, [], "", { type: "create" }, { type: "link", runId: "../bad", failureId: "failure-01", site: "acme.atlassian.net" },
    { type: "select", runId: "r", failureId: "bad/1" }, { type: "bogus", ...target },
    { type: "removeRuns", runIds: [] }, { type: "removeRuns", runIds: new Array(31).fill("same") },
    { type: "removeRuns", runIds: [123] }, { type: "saveTemplate", text: false },
    { type: "saveTemplate", text: "x".repeat(DEFECT_TEXT_LIMIT + 1) },
    { type: "edit", ...target, field: "constructor", value: "x" }, { type: "edit", ...target, value: "x" },
    { type: "edit", ...target, field: "description", value: 3 }, { type: "edit", ...target, field: "mode", value: "other" },
    { type: "edit", ...target, field: "priority", value: "x".repeat(101) },
    { type: "toggle", ...target, evidenceId: "bad/path" }, { type: "preview", ...target },
    { type: "attach", ...target, site: "x".repeat(101), submissionId: 1, evidenceIds: [] },
    { type: "link", ...target, site: 1, submissionId: 1, evidenceIds: [] },
    { type: "create", ...target, site: "acme.atlassian.net", submissionId: 1 },
    { type: "create", ...target, site: "acme.atlassian.net", project: "x".repeat(65), submissionId: 1, evidenceIds: [] },
  ])("rejects an invalid message %#", (message) => {
    expect(parseDefectsClientMessage(message)).toBeUndefined();
  });

  it("keeps deduplicated cleanup IDs and drops unrelated message fields", () => {
    expect(parseDefectsClientMessage({ type: "removeRuns", runIds: ["one", "one", "two"], path: "/workspace" }))
      .toEqual({ type: "removeRuns", runIds: ["one", "two"] });
    expect(parseDefectsClientMessage({ type: "create", ...target, site: "acme.atlassian.net", project: "SHOP", credentials: "ignored",
      submissionId: 3, evidenceIds: ["same", "same"] }))
      .toEqual({ type: "create", ...target, site: "acme.atlassian.net", project: "SHOP", submissionId: 3, evidenceIds: ["same"] });
  });

  it("accepts the extra example space in a description edit and rejects anything larger", () => {
    const message = { type: "edit", ...target, field: "description", revision: 1, value: "x".repeat(DEFECT_DESCRIPTION_LIMIT) };
    expect(parseDefectsClientMessage(message)).toEqual(message);
    expect(parseDefectsClientMessage({ ...message, value: `${message.value}x` })).toBeUndefined();
  });

  it("allows bounded drafts and leaves empty form fields for the reporting workflow to validate", () => {
    const text = "x".repeat(DEFECT_TEXT_LIMIT);
    expect(parseDefectsClientMessage({ type: "saveTemplate", text })).toEqual({ type: "saveTemplate", text });
    const link = { type: "link", ...target, site: "", issue: "", submissionId: 1, evidenceIds: [] };
    expect(parseDefectsClientMessage(link)).toMatchObject(link);
    const bounded = { ...link, site: "x".repeat(100), issue: "X".repeat(90) };
    expect(parseDefectsClientMessage(bounded)).toMatchObject(bounded);
    expect(parseDefectsClientMessage({ ...bounded, issue: "X".repeat(91) })).toBeUndefined();
  });
});

describe("Defect Markdown boundaries", () => {
  it("maps nested lists, line breaks, and emphasis to ADF and preserves empty list items", () => {
    const description = ["- # Heading in a list", "  - **bold and *italic* with `code`**", "-", "",
      "First line\\", "Second line with \\* literal and ***__both__*** marks", "", "```", "```"].join("\r\n");
    const { content } = defectMarkdown(description);
    expect(content).toEqual([
      { type: "bulletList", content: [
        { type: "listItem", content: [
          { type: "paragraph", content: [{ type: "text", text: "Heading in a list" }] },
          { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [
            { type: "text", text: "bold and ", marks: [{ type: "strong" }] },
            { type: "text", text: "italic", marks: [{ type: "strong" }, { type: "em" }] },
            { type: "text", text: " with ", marks: [{ type: "strong" }] },
            { type: "text", text: "code", marks: [{ type: "code" }] },
          ] }] }] },
        ] },
        { type: "listItem", content: [{ type: "paragraph", content: [] }] },
      ] },
      { type: "paragraph", content: [
        { type: "text", text: "First line" }, { type: "hardBreak" }, { type: "text", text: "Second line with " },
        { type: "text", text: "*" }, { type: "text", text: " literal and " },
        { type: "text", text: "both", marks: [{ type: "em" }, { type: "strong" }] }, { type: "text", text: " marks" },
      ] },
      { type: "codeBlock", content: [] },
    ]);
  });

  it.each([
    ["-\n  - nested", "bulletList", "bulletList"],
    ["1.\n   1. nested", "orderedList", "orderedList"],
    ["-\n  1. nested", "bulletList", "orderedList"],
    ["1.\n   - nested", "orderedList", "bulletList"],
  ])("starts an empty parent with a paragraph before its nested list: %s", (source, parent, nested) => {
    expect(defectMarkdown(source).content).toMatchObject([{ type: parent, content: [
      { type: "listItem", content: [
        { type: "paragraph", content: [] },
        { type: nested, content: [{ type: "listItem", content: [
          { type: "paragraph", content: [{ type: "text", text: "nested" }] },
        ] }] },
      ] },
    ] }]);
  });

  it("keeps unsupported blocks literal and stops descending deeply nested lists", () => {
    const { content } = defectMarkdown("> System notice **literal**\n\n    console.log('diagnostic')");
    expect(content).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "> System notice **literal**" }] },
      { type: "codeBlock", content: [{ type: "text", text: "console.log('diagnostic')" }] },
    ]);
    const nestedList = Array.from({ length: 18 }, (_, index) => `${"  ".repeat(index)}- Step ${index + 1}`).join("\n");
    const nestedDocument = JSON.stringify(defectMarkdown(nestedList));
    expect(nestedDocument).toContain('"text":"- Step 13"');
    expect(nestedDocument).toContain("- Step 18");
    expect(nestedDocument.match(/"type":"bulletList"/g)).toHaveLength(12);
  });

  it("bounds input and preserves it as text when Markdown nesting or lexing fails", () => {
    const nested = `${"> ".repeat(20)}${"message ".repeat(DEFECT_DESCRIPTION_LIMIT)}`;
    const lexer = vi.spyOn(Lexer, "lex").mockImplementationOnce(() => {throw new RangeError("Maximum call stack size exceeded");});
    try {
      expect(defectMarkdown(nested).content).toEqual([{ type: "paragraph", content: [
        { type: "text", text: nested.slice(0, DEFECT_DESCRIPTION_LIMIT) },
      ] }]);
      expect(lexer).not.toHaveBeenCalled();
      expect(defectMarkdown("## Heading\n<em>literal</em>").content).toEqual([{ type: "paragraph", content: [
        { type: "text", text: "## Heading" }, { type: "hardBreak" }, { type: "text", text: "<em>literal</em>" },
      ] }]);
      expect(lexer).toHaveBeenCalledOnce();
    } finally {
      lexer.mockRestore();
    }
  });
});

describe("Defects evidence boundaries", () => {
  it("rechecks the captured version and rejects files outside the producing workspace", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-defect-evidence-"));
    const workspace = path.join(root, "workspace");
    const file = path.join(workspace, "browser.log");
    const outside = path.join(root, "outside.log");
    try {
      await fs.mkdir(workspace);
      await fs.writeFile(file, "Original failure");
      await fs.writeFile(outside, "Personal file");
      expect(inFolder(workspace, workspace)).toBe(false);
      expect(await captureDefectFile(outside, workspace)).toBeUndefined();
      expect(await captureDefectFile("relative.png")).toBeUndefined();
      expect(await captureDefectFile(workspace)).toBeUndefined();

      const evidence = await captureDefectFile(file, workspace);
      expect(evidence).toMatchObject({ file, size: 16 });
      expect(await captureDefectFile(file, workspace, "unverified")).toBeUndefined();
      expect(await readDefectFile(evidence!, 2)).toBeUndefined();
      expect(await readDefectFile(evidence!, 32)).toEqual(Buffer.from("Original failure"));

      await fs.writeFile(file, "Changed latest retry");
      expect(await usableDefectFile(evidence!)).toBeUndefined();
      expect(await readDefectFile(evidence!, 32)).toBeUndefined();
      await fs.unlink(file);
      expect(await captureDefectFile(file, workspace)).toBeUndefined();
      expect(await usableDefectFile(evidence!)).toBeUndefined();
      if (process.platform !== "win32") {
        await fs.symlink(outside, file);
        expect(await captureDefectFile(file, workspace)).toBeUndefined();
        expect(await captureDefectFile(file)).toBeUndefined();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("checks screenshot format claims against the file bytes", () => {
    const jpg = Buffer.from([255, 216, 255]);
    expect(screenshotType("browser.JPG", jpg)).toBe("image/jpeg");
    expect(screenshotType("browser.png", jpg)).toBeUndefined();
    expect(screenshotType("browser.jpeg", Buffer.from("other bytes"))).toBeUndefined();
    expect(screenshotType("browser.svg", jpg)).toBeUndefined();
  });
});

describe("Defects Jira transport", () => {
  const site = "acme.atlassian.net";
  const credentials = { email: "tester@example.com", token: "test-token" };
  const draft = { project: "SHOP", summary: "Payment declined", description: "Checkout was declined.", priority: "High" };
  const connection = { site, credentials, logger: Logger.create(), signal: new AbortController().signal };

  it.each(["https://acme.atlassian.net@outside.test", "https://acme.atlassian.net:443", "acme.atlassian.net/path", "http://acme.atlassian.net", "acme.atlassian.net.evil", ""])(
    "refuses an unrelated or non-cloud destination %s", (value) => {expect(jiraCloudSite(value)).toBeUndefined();}
  );

  it("normalizes a Cloud site and validates destination keys before creating", async () => {
    expect(jiraCloudSite(" https://ACME.atlassian.net/ ")).toBe(site);
    expect(defectIssueKey(" shop-42 ")).toBe("SHOP-42");
    expect(defectIssueKey(" ab-cd-123 ")).toBe("AB-CD-123");
    expect(defectIssueKey("SHOP-")).toBeUndefined();
    expect(defectIssueKey(`${"A".repeat(65)}-123`)).toBeUndefined();
    expect(defectIssueKey(`SHOP-${"1".repeat(20)}`)).toBeUndefined();
    expect(defectIssueKey(`SHOP-${"1".repeat(100)}`)).toBeUndefined();
    expect(normalizeJiraBugDraft({ ...draft, project: " ab-cd " }).project).toBe("AB-CD");
    expect(() => normalizeJiraBugDraft({ ...draft, project: "A".repeat(65) })).toThrow("Enter the Jira project");
    expect(() => normalizeJiraBugDraft({ ...draft, summary: " " })).toThrow("Enter a summary");
    expect(() => normalizeJiraBugDraft({ ...draft, project: "external/path" })).toThrow("Enter the Jira project");
    const transport = vi.fn();
    await expect(createJiraBug({ ...connection, site: "evil.test", fetchImpl: transport }, draft)).rejects.toThrow("Jira Cloud");
    expect(transport).not.toHaveBeenCalled();
  });

  it("cancels an already aborted request before any dispatch", async () => {
    const transport = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(createJiraBug({ ...connection, signal: controller.signal, fetchImpl: transport }, draft))
      .rejects.toThrow("The Jira request was cancelled");
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    [400, { errorMessages: ["Check test-token"] }, "Check [redacted]"],
    [400, { message: "Invalid body" }, "Check the project, priority, and required fields."],
    [401, {}, "Jira authentication failed"],
    [403, {}, "Jira denied permission"],
    [404, {}, "Jira could not find the selected project"],
    [429, {}, "Jira refused the write because of rate limiting (HTTP 429): try again later."],
  ])("reports a definite HTTP %s rejection without retrying creation", async (status, body, message) => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      expect(JSON.parse(String(init.body)) as unknown).toMatchObject({ fields: { priority: { name: "High" } } });
      return Response.json(body, { status });
    });
    await expect(createJiraBug({ ...connection, fetchImpl: transport }, draft)).rejects.toThrow(message);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    [201, "Unexpected HTML response"],
    [201, JSON.stringify({ key: "invalid" })],
    [201, "x".repeat(300 * 1024)],
    [408, "Request timeout"],
    [502, "Bad gateway"],
    [503, "Unavailable"],
  ])("treats an ambiguous HTTP %s response as a single unknown create", async (status, body) => {
    const transport = vi.fn(async () => new Response(body, { status }));
    await expect(createJiraBug({ ...connection, fetchImpl: transport }, draft)).rejects.toMatchObject({ code: "REMOTE_OUTCOME_UNKNOWN" });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([[403, "Jira denied access to this issue"], [404, "Jira could not find this issue"]])(
    "reports inability to verify an existing issue after HTTP %s", async (status, message) => {
      await expect(verifyDefectIssue({
        ...connection, fetchImpl: async () => new Response(null, { status }),
      }, "SHOP-9")).rejects.toThrow(message);
    }
  );
});
