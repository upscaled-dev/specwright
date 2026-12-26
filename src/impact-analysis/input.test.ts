import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { run } from "./cli";
import { gitChanges } from "./git";
import { impactRequest } from "./input";
import type { MapGraph } from "../webview/framework-map-protocol";
import sample from "./example/graph.json";
import { analyzeImpact } from "./index";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => {vi.resetAllMocks();});

const head = "1".repeat(40);
const base = "2".repeat(40);
const map = path.join(__dirname, "example/graph.json");
const input = path.join(__dirname, "example/request.json");

function objects(...values: string[]) {
  for (const value of values) {vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(value));}
}

it("handles only explicit CLI arguments and keeps Git opt-in", () => {
  expect(() => run([])).toThrow(/Usage/);
  expect(() => run([map, input, "--remote", base, head])).toThrow(/Usage/);
  expect(() => run([map, input, "--git", base, head])).toThrow(/either/);
  expect(() => run([map, __dirname])).toThrow(/JSON file/);
  expect(JSON.parse(run([map, input]))).toMatchObject({ total: 3, mapped: 2 });
  expect(execFileSync).not.toHaveBeenCalled();
});

it("reads additions and deletions only by validated object ID, with fetching disabled", () => {
  const zero = "0".repeat(40);
  objects(base, head, `:000000 100644 ${zero} ${head} A\0a b.js\0:100644 000000 ${base} ${zero} D\0b.ts\0`, "after", "before");
  expect(gitChanges(base, head)).toEqual([
    { file: "a b.js", before: null, after: "after" }, { file: "b.ts", before: "before", after: null },
  ]);
  expect(execFileSync).toHaveBeenLastCalledWith("git", expect.arrayContaining(["--no-lazy-fetch", "cat-file", "blob", base]),
    expect.objectContaining({ env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: "" }) }));
});

it("reads stored committer times only for dated Git and rejects either future commit before diffing", () => {
  const cutoff = 1_000_000;
  objects(base, "999\n", head, "1000\n", "");
  expect(gitChanges(base, head, cutoff)).toEqual([]);
  expect(execFileSync).toHaveBeenCalledWith("git",
    expect.arrayContaining(["--no-lazy-fetch", "show", "--format=%ct", "--no-show-signature"]),
    expect.objectContaining({ env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: "" }) }));
  objects(base, "1001\n");
  expect(() => gitChanges(base, head, cutoff)).toThrow(/commits must be recorded by the replay cutoff/);
  objects(base, "1000\n", head, "1001\n");
  expect(() => gitChanges(base, head, cutoff)).toThrow(/commits must be recorded by the replay cutoff/);
  for (const invalid of [" ", "9007199254740992"]) {
    objects(base, invalid);
    expect(() => gitChanges(base, head, cutoff)).toThrow(/valid Git committer timestamp/);
  }
});

it("rejects invalid revisions, unavailable objects, malformed diffs, links and binary input", () => {
  expect(() => gitChanges("--help", head)).toThrow(/commit IDs/);
  expect(execFileSync).not.toHaveBeenCalled();
  vi.mocked(execFileSync).mockImplementationOnce(() => {throw new Error("private error");});
  expect(() => gitChanges(base, head)).toThrow(/Cannot read local/);
  objects(base.padEnd(64, "0"));
  expect(() => gitChanges(base, head)).toThrow(/full commit IDs/);
  objects(base, head, "truncated");
  expect(() => gitChanges(base, head)).toThrow(/Invalid or oversized/);
  objects(base, head, `:120000 120000 ${head} ${base} M\0link.ts\0`);
  expect(() => gitChanges(base, head)).toThrow(/regular files/);
  objects(base, head, `:100644 100644 ${head} ${base} M\0a.ts\0`, "private\0");
  expect(() => gitChanges(base, head)).toThrow(/binary/);
});

it("rejects unexpected fields, repeated paths, empty source pairs and excessive combined source", () => {
  const item = { file: "a.ts", before: "", after: "body" };
  for (const value of [
    null, { git: "HEAD" }, { changes: [item, item] }, { changes: [{ ...item, before: null, after: null }] },
    { changes: [{ ...item, before: "字".repeat(200000) }] },
    { changes: Array.from({ length: 5 }, (_, i) => ({ ...item, file: `${i}.ts`, after: "x".repeat(524288) })) },
    { requirements: [{ id: "A", text: "a", extra: true }] }, { requirements: "pay" }, { synonyms: [["only"]] },
  ]) {expect(() => impactRequest(value)).toThrow();}
});

it("stops on a malformed change or glossary instead of treating it as an empty comparison", () => {
  for (const bad of [{ changes: {} }, { changes: [null] }, { changes: [{ file: "a.ts" }] },
    { changes: Array(51).fill("file") }, { synonyms: { login: "signin" } }]) {
    expect(() => impactRequest(bad)).toThrow(/set of changes|single-word/);
  }
});

it("requires complete versioned requirement entries and keeps existing request bounds", () => {
  const changed = { id: "SHOP-142.1", before: "prior", after: "next" };
  const legacy = { id: "SHOP-142.2", text: "legacy" };
  expect(impactRequest({ requirements: [legacy, changed] }).requirements).toEqual([legacy, changed]);
  for (const requirements of [
    [null], [{ ...changed, id: 1 }], [{ ...changed, id: "contains spaces" }], [{ ...changed, id: "x".repeat(101) }],
    [changed, { ...legacy, id: changed.id }], [{ ...changed, linked: [1] }], [{ ...changed, text: "mixed" }],
    [{ id: changed.id, before: "prior" }], [{ id: changed.id, after: "next" }],
    [{ ...changed, before: null, after: null }], [{ ...changed, before: undefined }], [{ ...changed, after: false }],
    [{ ...changed, before: "   " }], [{ ...changed, after: "..." }], [{ ...changed, before: "x".repeat(2049) }],
    [{ ...changed, after: "word ".repeat(101) }], [{ ...changed, before: "> ".repeat(101) }],
    Array.from({ length: 9 }, (_, i) => ({ ...changed, id: `AC-${i}` })),
  ]) {expect(() => impactRequest({ requirements })).toThrow(/Invalid or oversized requirements/);}
  expect(impactRequest({ requirements: [{ ...changed, before: "word ".repeat(100), after: null }] }).requirements).toHaveLength(1);
});

it("accepts bounded literal groups only with requirements", () => {
  const requirements = [{ id: "AC1", text: "refund" }];
  const constraints = { all: Array(15).fill("pay SHOP-142 >= -12.50USD"), none: ["word ".repeat(100)] };
  expect(impactRequest({ requirements, constraints }).constraints).toEqual(constraints);
  expect(() => impactRequest({ changes: [], constraints })).toThrow(/Constraints require text requirements/);
  for (const invalid of [
    null, [], {}, Object.assign(Object.create({ all: ["pay"] }), { any: ["refund"] }),
    { all: [] }, { all: "pay" }, { any: [null] }, { any: Array(1) }, { all: ["pay"], other: ["refund"] },
    { all: ["pay"], none: undefined }, { all: Array(15).fill("pay"), any: ["pay", "refund"] },
    { none: ["  "] }, { none: ["..."] }, { any: ["pay\x00"] }, { all: ["x".repeat(2049)] },
    { any: ["x".repeat(65)] }, { any: ["word ".repeat(101)] },
  ]) {
    expect(() => impactRequest({ requirements, constraints: invalid })).toThrow(/Constraints require text requirements/);
  }
});

it("compares new, unchanged and ambiguous registrations without assigning an arbitrary ID", () => {
  const file = "steps.ts";
  const added = "When('I pay with {string}', async () => {});";
  const before = `// Fresh file\n${added}\n${added}`;
  const after = before.replace("=> {}", "=> { const [, value] = pair; use(value); }");
  const compare = (start: string | null, end: string) => analyzeImpact(sample as MapGraph,
    { changes: [{ file, before: start, after: end }] });
  expect(compare(null, "// Fresh file\n" + added).mapped).toBe(2);
  expect(compare(before, before)).toMatchObject({ total: 0, warnings: [] });
  expect(compare(before, after).warnings).toEqual([expect.stringContaining("unique graph node")]);
  const handler = "// Fresh file\nWhen('I pay with {string}', () => { const [, x] = pair; send(x); });";
  expect(compare(handler, handler.replace("send(x);", "send(x);;"))).toMatchObject({ total: 0, warnings: [] });
});
