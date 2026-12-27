import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { run } from "./cli";
import project from "./example/project.json";
import { readProject } from "./project-input";

const { issues, ...scope } = project;
const issue = { ...issues[0]!, id: "12345678901234567890123456789012", summary: 'Review "payouts", please' };
const { key, id, ...fields } = issue;
const api = { id, key, fields: { ...fields, components: [{ name: "Settlement" }] } };
const csv = 'key,id,summary,description,updated,labels,components\r\n'
  + `SHOP-142,${id},"Review ""payouts"", please","${fields.description}",${fields.updated},payments,Settlement\r\n`;

it("reopens matching CSV, Jira pages and JSON and locates the original numbered rule", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "project-"));
  try {
    const output = [{ issues: [issue] }, { pages: [{ isLast: true, issues: [api] }] }, { csv }].map(source => {
      const file = path.join(dir, "input");
      writeFileSync(file, "csv" in source ? source.csv : JSON.stringify({ ...scope, ...source }));
      const options = "csv" in source ? ["--csv", scope.site, scope.project, scope.capturedAt] : [];
      return JSON.parse(run(["--search", file, "SHOP-142 AC1", ...options]));
    });
    expect(output.map(row => row.scope.source)).toEqual(["json", "jira", "csv"]);
    for (const row of output) {
      expect(row.results).toEqual(output[0].results);
      expect(row.scope).toMatchObject({ ...scopeWithoutVersion(), issues: 1, criteria: 2 });
      const hit = row.results[0];
      expect(hit.issue).toMatchObject({ id, key, summary: fields.summary });
      expect(hit.criterion.id).toBe("AC-1");
      expect(fields.description.slice(hit.criterion.start, hit.criterion.end)).toBe("AC1- The bank must review payouts above USD 5,000.");
    }
  } finally {rmSync(dir, { recursive: true, force: true });}
});

function scopeWithoutVersion() {
  return { site: scope.site, project: scope.project, capturedAt: scope.capturedAt, complete: true };
}

it("keeps raw wording, canonical Jira aliases, CRLF offsets and ADF paragraph boundaries", () => {
  const description = "Before\r\nAC03- Repeat repeat >= USD 5,000.00\r\nUnless exempt.\r\nAC 2: Refund";
  const item = (value: unknown) => readProject({ ...scope, issues: [{ id, key, summary: "Order", description: value }] }).issues[0]!;
  const result = item(description);
  expect(result.criteria.map(row => row.id)).toEqual(["AC-3", "AC-2"]);
  for (const hit of result.criteria) {expect(description.slice(hit.start, hit.end)).toBe(hit.text);}
  expect(result.criteria[0]?.text).toContain("repeat >= USD 5,000.00\r\nUnless exempt.");
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const adf = { type: "doc", content: [paragraph("Open"), paragraph("AC1- Approve"), paragraph("Unless exempt")] };
  expect(item(adf).description).toBe("Open\nAC1- Approve\nUnless exempt");
  expect(item("AC1- First\nAC01- Duplicate").criteria).toEqual([]);
  expect(item(null).criteria).toEqual([]);
  expect(item({ type: "doc" })).toEqual(item(null));
  expect(item("Unnumbered text").criteria).toEqual([]);
});

it("preserves text and offsets from incomplete Jira document lines", () => {
  const paragraph = (text: string, marks?: object[]) => ({ type: "paragraph", content: [{ type: "text", text, marks }] });
  const description = { type: "doc", content: [
    paragraph("AC1- Check the payout"),
    { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [paragraph("Table receipt")] }] }] },
    paragraph("AC2- Open the receipt", [{ type: "link", attrs: { href: "https://example.invalid/receipt" } }]),
    { type: "media" },
  ] };
  const item = readProject({ ...scope, issues: [{ ...issue, description }] }).issues[0]!;
  expect(item.descriptionIncomplete).toBe(true);
  expect(item.description).toContain("Table receipt");
  expect(item.description).not.toContain("https://example.invalid");
  expect(item.criteria.map(({ text, start, end }) => item.description.slice(start, end) === text)).toEqual([true, true]);
  expect(item.criteria[1]?.text).toBe("AC2- Open the receipt");
});

it("distinguishes an empty project from unavailable fields, an invalid export and an incomplete page sequence", () => {
  expect(readProject({ ...scope, issues: [] }).issues).toEqual([]);
  const next = { isLast: false, nextPageToken: "page2", issues: [api] };
  const last = { isLast: true, requestToken: "page2", issues: [] };
  expect(readProject({ ...scope, pages: [next, last] }).issues).toHaveLength(1);
  for (const pages of [null, [], [next], [null], [{ isLast: true }], [next, { ...last, requestToken: "page3" }],
    [{ ...next, nextPageToken: "" }, last], [next, { ...next, requestToken: "page2" }, last], [{ ...next, isLast: true }]]) {
    expect(() => readProject({ ...scope, pages })).toThrow(/Jira/);
  }
  for (const invalid of [null, { version: 2 }, { site: "There" }, { project: "bad" }, { project: 42 }, { project: "X".repeat(65) },
    { project: "/" }, { site: null }, { capturedAt: 0 }, { capturedAt: "now" }, { capturedAt: "2026-01-01" }, { complete: false },
    { pages: [] }, { issues: {} }, { issues: undefined }]) {
    expect(() => readProject(invalid && { ...project, ...invalid })).toThrow();
  }
  for (const invalid of [null, { id: 1 }, { id: "0" }, { id: "01" }, { id: "1".repeat(33) }, { id: "１" },
    { key: "WRONG-1" }, { key: "unavailable" }, { key: null },
    { summary: " " }, { summary: 0 }, { summary: "x".repeat(2001) }, { description: {} },
    { description: undefined }, { description: { type: "doc", content: {} } },
    { description: "x".repeat(65537) },
    { description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "X".repeat(65537) }] }] } },
    { description: "AC1- First\n".repeat(201) }, { labels: [{}] }, { components: null }, { labels: ["X".repeat(257)] },
    { labels: Array(101) }, { updated: false }, { updated: "invalid" }, { updated: "X".repeat(65) }]) {
    expect(() => readProject({ ...scope, issues: [invalid && { ...issue, ...invalid }] })).toThrow();
  }
  expect(() => readProject({ ...scope, pages: [{ isLast: true, issues: [{ key, id }] }] })).toThrow(/fields/);
  for (const second of [{ ...issue, id: "7" }, { ...issue, key: "SHOP-1" }]) {
    expect(() => readProject({ ...scope, issues: [issue, second] })).toThrow(/Duplicate/);
  }
});

it("rejects malformed CSV, unbounded imports and invalid CLI arguments", () => {
  const header = "key,id,summary,description\n";
  for (const bad of ["", "id", "secret", "id,id", header + "a", header + '"oops', header + "a,b,c,d,e,f,g,h"]) {
    expect(() => readProject({ ...scope, csv: bad })).toThrow(/CSV/);
  }
  expect(readProject({ ...scope, csv: header + "SHOP-1,1,Title," }).issues[0]?.description).toBe("");
  const rows = (n: number, description: string) => Array.from({ length: n }, (_, i) => ({
    id: String(i + 1), key: "SHOP-" + (i + 1), summary: "Test", description,
  }));
  const many = Array.from({ length: 200 }, (_, i) => "AC" + i + "- Rule").join("\n");
  for (const values of [rows(10001, ""), rows(251, many)]) {
    expect(() => readProject({ ...scope, issues: values })).toThrow(/limit/);
  }
  for (const args of [[], ["f"], ["f", "key", "no"], ["f", "key", "2", "1"], ["f", "key", "--csv"],
    ["f", "key", "--csv", "s", "p", "utc", "1", "extra"]]) {
    expect(() => run(["--search", ...args])).toThrow(/Usage/);
  }
  expect(() => run(["--search", "missing", "q", "--csv", "s", "p", "utc"])).toThrow(/CSV/);
});

it("separates Jira list markers and following headings from criterion wording", () => {
  const content = (text: string) => [{ type: "text", text }];
  const description = { type: "doc", content: [
    { type: "bulletList", content: ["AC1- Perform audit", "AC2- Grant access"].map(text => ({
      type: "listItem", content: [{ type: "paragraph", content: content(text) }],
    })) },
    { type: "heading", attrs: { level: 1 }, content: content("Exceptions") },
    { type: "paragraph", content: content("Regional permits") },
  ] };
  const [row] = readProject({ ...scope, issues: [{ ...issue, description }] }).issues;
  expect(row?.criteria.map(c => c.text)).toEqual(["AC1- Perform audit", "AC2- Grant access"]);
  for (const c of row!.criteria) {expect(row!.description.slice(c.start, c.end)).toBe(c.text);}
  expect(row?.description).toContain("Exceptions\nRegional permits");
});

it("bounds CSV tags before splitting and reports the file limit separately", () => {
  for (const count of [100, 1_000_000]) {
    expect(() => readProject({ ...scope, csv: csv.replace("payments", "|".repeat(count)) })).toThrow(/tags/);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "project-limit-"));
  try {
    const file = path.join(dir, "large.json");
    writeFileSync(file, Buffer.alloc(16 * 1024 * 1024 + 1));
    expect(() => run(["--search", file, "SHOP-142"])).toThrow(/16777216 byte file size limit/);
  } finally {rmSync(dir, { recursive: true, force: true });}
});

it("imports a CSV that starts with a byte order mark and ends with blank lines", () => {
  const [plain] = readProject({ ...scope, csv }).issues;
  for (const text of [`\uFEFF${csv}`, `${csv}\r\n`, `\uFEFF${csv}\n\n`]) {
    expect(readProject({ ...scope, csv: text }).issues).toEqual([plain]);
  }
  expect(() => readProject({ ...scope, csv: `\uFEFF\uFEFF${csv}` })).toThrow(/CSV header/);
});

it.each([
  ["plain text", "x".repeat(12 * 1024 * 1024)],
  ["escaped quotes", '""'.repeat(6 * 1024 * 1024)],
])("applies the text limit to a 12 MB quoted CSV field of %s and rejects it when unclosed", (_, text) => {
  const header = "key,id,summary,description\n";
  expect(() => readProject({ ...scope, csv: `${header}SHOP-1,1,Title,"${text}"\n` })).toThrow(/Description exceeds the text limit/);
  expect(() => readProject({ ...scope, csv: `${header}SHOP-1,1,Title,"${text}` })).toThrow(/Invalid project CSV field/);
}, 30_000);
