import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { run } from "./cli";
import { gitChanges } from "./git";
import { impactRequest } from "./input";
import type { MapGraph } from "../webview/framework-map-protocol";
import sample from "./example/graph.json";
import request from "./example/request.json";
import { analyzeImpact } from "./index";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

const head = "1".repeat(40);
const base = "2".repeat(40);
const map = path.join(__dirname, "example/graph.json");
const input = path.join(__dirname, "example/request.json");

function objects(...values: string[]) {
  for (const value of values) {vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(value));}
}

const blob = (id: string, text: string) => `${id} blob ${Buffer.byteLength(text)}\n${text}\n`;

async function repositories() {
  const { execFileSync: exec } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const root = mkdtempSync(path.join(tmpdir(), "impact-git-"));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const repository = (name: string) => {
    const cwd = path.join(root, name);
    const git = (args: string[], input: string | Buffer = "") => exec("git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", ...args],
      { cwd, env: clean, input, encoding: "utf8" }).trim();
    exec("git", ["init", "--bare", "--quiet", cwd], { env: clean });
    const commit = (...rows: string[]) => git(["commit-tree", git(["mktree"], rows.join("")), "-m", "fixture"]);
    const row = (file: string, text: string | Buffer, mode = "100644") => `${mode} blob ${git(["hash-object", "-w", "--stdin"], text)}\t${file}\n`;
    return { cwd, commit, row };
  };
  const readFrom = (cwd: string) => vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], options: object) =>
    exec(file, args, { ...options, cwd })) as typeof execFileSync);
  return { root, repository, readFrom };
}

const blobReads = () => vi.mocked(execFileSync).mock.calls.filter(([, args]) => args?.includes("cat-file"));

it("accepts unread entries only with full object IDs and without charging them to the source limits", () => {
  const accepts = (...changes: object[]) => () => impactRequest({ changes });
  const source = { file: "a.ts", before: "", after: "body" };
  const unread = { file: "alias.ts", before: base, after: head, unread: true };
  const full = Array.from({ length: 4 }, (_, i) => ({ ...source, file: `${i}.ts`, after: "x".repeat(524288) }));
  expect(accepts(...full, unread, { ...unread, file: "logo.png", before: null, after: "a".repeat(64) })).not.toThrow();
  for (const flag of [false, null, 1, "true"]) {
    expect(accepts({ ...source, unread: flag })).toThrow(/set of changes/);
    expect(accepts({ ...unread, unread: flag })).toThrow(/set of changes/);
  }
  for (const id of ["", "text", head.slice(1), "A".repeat(40), 1, "x".repeat(524289)]) {
    expect(accepts({ ...unread, before: id })).toThrow(/set of changes/);
    expect(accepts({ ...unread, after: id })).toThrow(/set of changes/);
  }
});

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
  objects(base, head, `:000000 100644 ${zero} ${head} A\0a b.js\0:100644 000000 ${base} ${zero} D\0b.ts\0`,
    blob(head, "after") + blob(base, "before"));
  expect(gitChanges(base, head)).toEqual([
    { file: "a b.js", before: null, after: "after" }, { file: "b.ts", before: "before", after: null },
  ]);
  expect(execFileSync).toHaveBeenLastCalledWith("git", expect.arrayContaining(["--no-lazy-fetch", "cat-file", "--batch"]),
    expect.objectContaining({ input: `${head}\n${base}\n`, env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: "" }) }));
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

it("rejects invalid revisions, unavailable objects, malformed diffs and binary input", () => {
  expect(() => gitChanges("--help", head)).toThrow(/commit IDs/);
  expect(execFileSync).not.toHaveBeenCalled();
  vi.mocked(execFileSync).mockImplementationOnce(() => {throw new Error("private error");});
  expect(() => gitChanges(base, head)).toThrow(/Cannot read local/);
  objects(base.padEnd(64, "0"));
  expect(() => gitChanges(base, head)).toThrow(/full commit IDs/);
  objects(base, head, "truncated");
  expect(() => gitChanges(base, head)).toThrow(/Invalid or oversized/);
  for (const meta of [`:100644 100600 ${head} ${base} M`, `:100644 100644 ${head} ${base} X`, `:100644 100644 ${head} short M`]) {
    objects(base, head, `${meta}\0image.png\0`);
    expect(() => gitChanges(base, head)).toThrow(/Invalid Git diff entry/);
  }
  objects(base, head, `:100644 100644 ${head} ${base} M\0a.ts\0`, blob(head, "private\0"));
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

it("names a glossary entry that holds only common words", () => {
  for (const [entry, other] of [["IT", "technology"], ["but", "however"], ["InThe", "inside"]]) {
    expect(() => impactRequest({ changes: [], synonyms: [[other, entry]] })).toThrow(`"${entry}"`);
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

it("reads fifty files in one blob request from the working directory's repository, despite an inherited GIT_DIR", async () => {
  const { root, repository, readFrom } = await repositories();
  try {
    // Same text twice, no text and text that imitates a batch header.
    const files = Array.from({ length: 50 }, (_, i): [string, string] =>
      [`${String(i).padStart(2, "0")}.ts`, ["same", "", `${head} blob 4\nfake\n`][i % 3]!]);
    const { cwd, commit, row } = repository("checkout");
    const start = commit();
    const end = commit(...files.map(([file, text]) => row(file, text)));
    const other = repository("other");
    other.commit(other.row("other.ts", "other"));
    vi.stubEnv("GIT_DIR", other.cwd);
    readFrom(cwd);
    expect(gitChanges(start, end)).toEqual(files.map(([file, after]) => ({ file, before: null, after })));
    expect(blobReads()).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it("analyzes the source edit and names the lockfile, image, links and submodule in the same Git comparison without reading them", async () => {
  const { root, repository, readFrom } = await repositories();
  try {
    const { cwd, commit, row } = repository("checkout");
    const { before, after } = request.changes[0]!;
    const start = commit(row("checkout.ts", before), row("linked.ts", "target.ts"), row("package-lock.json", "{}"),
      row("removed.lock", "old"), row("run.sh", "echo"));
    const end = commit(row("checkout.ts", after), row("alias.ts", "private-target", "120000"),
      row("linked.ts", "target.ts", "120000"), row("package-lock.json", "{\"lockfileVersion\":3}"), row("run.sh", "echo", "100755"),
      row("screenshot.png", "\x89PNG\0"), `160000 commit ${head}\tvendor.js\n`);
    readFrom(cwd);
    const empty = path.join(root, "input.json");
    writeFileSync(empty, "{}");
    const args = [map, empty, "--git", start, end];
    const output = run(args);
    const report = JSON.parse(output);
    expect(report).toMatchObject({ mapped: 2, changed: [{ title: "Checkout.submit" }] });
    // An executable bit flip on run.sh is not a content change.
    const unsupported = ["alias.ts", "linked.ts", "package-lock.json", "screenshot.png", "vendor.js"];
    expect(report.warnings).toEqual([
      ...unsupported.map((file) => `Source changes in ${file} use an unsupported file type.`),
      "Source file removed.lock was removed. The after graph may omit its former callers.",
    ]);
    expect(output).not.toContain("private-target");

    const [sourceEdit] = gitChanges(start, end).filter(({ unread }) => !unread);
    expect(sourceEdit).toEqual({ file: "checkout.ts", before, after });
    const sourceIds = [before, after].map((text) => row("checkout.ts", text).split(/[ \t]/)[2]);
    expect(blobReads()).toHaveLength(2);
    for (const [, , options] of blobReads()) {expect(options).toMatchObject({ input: `${sourceIds.join("\n")}\n` });}

    const { importReview } = JSON.parse(run([...args, "--review-imports"]));
    const skipped = (...files: string[]) => files.map((file) => ({ file, reason: "unsupported" }));
    expect(importReview.before.skipped).toEqual(skipped("linked.ts", "package-lock.json", "removed.lock", "run.sh"));
    expect(importReview.after.skipped).toEqual(skipped("alias.ts", "linked.ts", "package-lock.json", "run.sh", "screenshot.png", "vendor.js"));
    expect(JSON.parse(run([...args, "--pilot"])).changedFiles)
      .toEqual(["alias.ts", "checkout.ts", "linked.ts", "package-lock.json", "removed.lock", "screenshot.png", "vendor.js"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it("gives a deleted or mode-only unsupported file the same report in Git mode as in an explicit request", async () => {
  const { root, repository, readFrom } = await repositories();
  try {
    const { cwd, commit, row } = repository("checkout");
    const start = commit(row("notes.md", "old"), row("run.sh", "echo"));
    const end = commit(row("run.sh", "echo", "100755"));
    readFrom(cwd);
    const file = path.join(root, "input.json");
    const report = (value: object, ...args: string[]) => {
      writeFileSync(file, JSON.stringify(value));
      return { ...JSON.parse(run([map, file, ...args, "--review-imports"])), revision: undefined };
    };
    const actual = report({}, "--git", start, end);
    expect(actual).toEqual(report({ changes: [
      { file: "notes.md", before: "old", after: null }, { file: "run.sh", before: "echo", after: "echo" },
    ] }));
    expect(actual.warnings).toEqual(["Source file notes.md was removed. The after graph may omit its former callers."]);
    expect(actual.importReview.after.skipped).toEqual([{ file: "run.sh", reason: "unsupported" }]);
    expect(blobReads()).toHaveLength(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it("reports the first unreadable, binary or oversized file even when the batch is cut short", () => {
  const limit = 512 * 1024;
  const text = "x".repeat(limit);
  const changed = (count: number) => Array.from({ length: count }, (_, i) =>
    `:000000 100644 ${"0".repeat(40)} ${head} A\0${i}.ts\0`).join("");
  const fail = (stdout?: string) => vi.mocked(execFileSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("private error"), stdout !== undefined && { stdout: Buffer.from(stdout) });
  });
  objects(base, head, changed(4), blob(head, text).repeat(4));
  expect(gitChanges(base, head)).toHaveLength(4);
  objects(base, head, changed(9));
  fail(blob(head, text).repeat(6).slice(0, 6 * limit));
  expect(() => gitChanges(base, head)).toThrow(/binary or oversized source/);
  for (const output of [blob(head, `${text}x`), `${head} missing\n`, `${head} blob 9\ncut`]) {
    objects(base, head, changed(1), output);
    expect(() => gitChanges(base, head)).toThrow(/Cannot read local/);
  }
  for (const output of [undefined, blob(head, "complete")]) {
    objects(base, head, changed(1));
    fail(output);
    expect(() => gitChanges(base, head)).toThrow(/Cannot read local/);
  }
  objects(base, head, `${changed(1)}:000000 160000 ${"0".repeat(40)} ${head} A\0module\0`, blob(head, "private\0"));
  expect(() => gitChanges(base, head)).toThrow(/binary/);
});

it.each([
  ["more than 50 files", Array.from({ length: 51 }, (_, i) => [`${i}.ts`, "x"] as const), /at most 50 files/],
  ["invalid UTF-8", [["a.ts", Buffer.from([0x61, 0xff])] as const], /Cannot read local/],
])("rejects %s in a real repository", async (_name, files, reason) => {
  const { root, repository, readFrom } = await repositories();
  try {
    const { cwd, commit, row } = repository("checkout");
    const start = commit();
    const end = commit(...files.map(([file, text]) => row(file, text)));
    readFrom(cwd);
    const requestFile = path.join(root, "input.json");
    writeFileSync(requestFile, "{}");
    expect(() => run([map, requestFile, "--git", start, end])).toThrow(reason);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
