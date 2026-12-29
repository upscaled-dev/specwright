import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as evidence from "../../defects/defect-evidence";
import { exportObservations, observationFileBytes, readObservationExport, reviewObservations } from "../../impact-analysis/observation-exchange";
import { ObservationImportStore, writeObservationExport } from "../../impact-analysis/observation-import-store";
import type { RunArtifact } from "../../traceability/contracts";
import { sourceTextFingerprint } from "../../traceability/file-version";
import type { RuntimeObservations } from "../../webview/impact-protocol";

const signal = new AbortController().signal;
const revision = "a".repeat(40);
const source = { repositoryId: "c".repeat(64), revision, graphFingerprint: "b".repeat(64) };
const runId = "f2b96258-e356-4ff9-8c32-cf20800eb611";
const branch = "SHOP-142-payments";
const runtime: RuntimeObservations = { environment: "local checkout", incomplete: false, attempts: [
  { file: "features/settlement.feature", line: 8, project: "checkout", projectId: "checkout",
    invocation: 1, repetition: 1, attempt: 1, environment: "staging", status: "failed", truncated: false,
    locations: [{ kind: "step", file: "features/steps/settlement.ts", line: 11 },
      { kind: "assertion", file: "features/steps/settlement.ts", line: 12, outcome: "failed" }] },
  { file: "features/settlement.feature", line: 8, project: "checkout", projectId: "checkout",
    invocation: 1, repetition: 1, attempt: 2, environment: "staging", status: "passed", truncated: false,
    locations: [{ kind: "assertion", file: "features/steps/settlement.ts", line: 16, outcome: "passed" }] },
  { file: "features/settlement.feature", line: 9, project: "checkout", projectId: "checkout",
    invocation: 1, repetition: 1, attempt: 1, status: "passed", truncated: false, locations: [] },
] };
const envelope = () => readObservationExport({ schemaVersion: 1, origin: "melbourne", runId, branch, source, ...runtime });
let root: string;

beforeEach(async () => {root = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-exchange-"));});
afterEach(async () => {vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true });});

function savedRun(): RunArtifact {
  return { id: runId, createdAt: 1, state: "complete", shards: [], preflight: [], results: [], selection: { kind: "suite" },
    impact: { root, branch, selection: { mode: "branch", target: branch }, revision: { base: "d".repeat(40), head: revision },
      source, rows: [{ file: "features/settlement.feature", line: 8, label: "Visa", reason: "Mapped" }],
      runtime: { ...runtime, fingerprint: "e".repeat(64) } } };
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) {return value.map(reverseKeys).reverse();}
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).reverse().map(([key, entry]) => [key, reverseKeys(entry)]));
  }
  return value;
}

it("exports the portable fields from a verified named saved run and preserves real UUID and branch syntax", async () => {
  const artifact = savedRun();
  const exported = exportObservations(artifact, "melbourne");
  expect(exported).toEqual(envelope());
  expect(readObservationExport({ ...exported, branch: "feat/#932" }).branch).toBe("feat/#932");
  expect(readObservationExport({ ...exported, branch: "feat/réservations" }).branch).toBe("feat/réservations");
  expect(readObservationExport({ ...exported, branch: "@" }).branch).toBe("@");
  for (const invalid of ["feat/x..y", "foo/bar.lock", "topic/.staging", "main.", "HEAD"]) {
    expect(() => readObservationExport({ ...exported, branch: invalid })).toThrow(/named branch/u);
  }
  // Reverse envelope and nested key order without changing the ordered observations within each attempt.
  const reordered = { ...reverseKeys(exported) as typeof exported, attempts: [...exported.attempts].reverse().map(attempt => ({
    ...reverseKeys(attempt) as typeof attempt, locations: attempt.locations.map(location => reverseKeys(location)),
  })) };
  expect(readObservationExport(reordered)).toEqual(exported);
  expect(JSON.stringify(exported)).not.toContain(root);
  const directory = path.join(root, "exports");
  await fs.mkdir(directory);
  await writeObservationExport(root, "exports/settlement-run.json", exported, signal);
  const bytes = await fs.readFile(path.join(directory, "settlement-run.json"), "utf8");
  expect(readObservationExport(JSON.parse(bytes) as unknown)).toEqual(exported);
  await expect(writeObservationExport(root, "exports/settlement-run.json", exported, signal)).rejects.toThrow(/new JSON/u);
  expect(await fs.readFile(path.join(directory, "settlement-run.json"), "utf8")).toBe(bytes);
  expect(await fs.readdir(directory)).toEqual(["settlement-run.json"]);
  expect(() => exportObservations({ ...artifact, impact: { ...artifact.impact!, branch: null } }, "melbourne")).toThrow(/named branch/u);
});

it("recomputes canonical, branch-isolated conflicts from the same actual imports in either order", async () => {
  const original = envelope();
  const variant = readObservationExport({ ...original, attempts: original.attempts.map((attempt, index) => index === 0
    ? { ...attempt, status: "passed", locations: [{ kind: "assertion", file: "features/steps/settlement.ts", line: 25, outcome: "passed" }] }
    : attempt) });
  const other = readObservationExport({ ...original, branch: "other" });
  const originalPath = path.join(root, "original.json");
  await fs.writeFile(originalPath, JSON.stringify(original));
  await fs.writeFile(path.join(root, "copy.json"), JSON.stringify({ ...original, source: { graphFingerprint: source.graphFingerprint, revision,
    repositoryId: source.repositoryId }, attempts: [...original.attempts].reverse() }));
  await fs.writeFile(path.join(root, "other.json"), JSON.stringify(other));
  await fs.writeFile(path.join(root, "conflict.json"), JSON.stringify(variant));

  const first = new ObservationImportStore(path.join(root, "first-private"));
  const second = new ObservationImportStore(path.join(root, "second-private"));
  expect(await first.import(root, "original.json", signal)).toMatchObject({ duplicate: false, library: { accepted: 3, conflicts: 0 } });
  expect(await first.import(root, "copy.json", signal)).toMatchObject({ duplicate: true, library: { accepted: 3, conflicts: 0 } });
  await first.import(root, "conflict.json", signal);
  const report = (await first.import(root, "other.json", signal)).library;
  for (const filename of ["other.json", "conflict.json", "copy.json", "original.json"]) {await second.import(root, filename, signal);}
  expect(report).toEqual(await second.review(root, signal));
  expect(await new ObservationImportStore(path.join(root, "first-private")).review(root, signal)).toEqual(report);
  expect(report).toMatchObject({ accepted: 5, conflicts: 1, variants: 2,
    branches: [{ branch }, { branch: "other" }] });
  const conflicted = report.branches[0]?.observations.find(({ state }) => state === "conflict");
  expect(conflicted?.variants.map(({ attempt }) => attempt.status)).toEqual(["failed", "passed"]);
  expect(conflicted?.variants[1]).toMatchObject({ origin: "melbourne", revision, graphFingerprint: source.graphFingerprint,
    attempt: { environment: "staging", projectId: "checkout", attempt: 1, locations: [{ line: 25, outcome: "passed" }] } });
  const later = readObservationExport({ ...original, source: { ...source, revision: "d".repeat(40) } });
  expect(reviewObservations([original, later])).toMatchObject({ accepted: 6, conflicts: 0 });
});

it("declines invalid paths, credentials, malformed and oversized imports without altering accepted evidence", async () => {
  const original = envelope();
  await fs.writeFile(path.join(root, "valid.json"), JSON.stringify(original));
  await fs.writeFile(path.join(root, "malformed.json"), "{ invalid");
  await fs.writeFile(path.join(root, "large.json"), "x".repeat(observationFileBytes + 1));
  const store = new ObservationImportStore(path.join(root, "private"));
  const first = await store.import(root, "valid.json", signal);
  const attempts = original.attempts;
  const example = attempts[0]!;
  for (const forbidden of [
    { ...original, root: "/private/workspace" }, { ...original, branch: "" }, { ...original, attempts: [example, example] },
    { ...original, environment: "postgresql://account:secret@local/db" }, { ...original, environment: "/private/workspace" },
    { ...original, environment: "checkout=/Users/alice/checkout" }, { ...original, environment: "file:///Users/alice/checkout" },
    { ...original, environment: "ci=C:\\Users\\alice\\project" },
    { ...original, environment: "local[/Users/alice/checkout]" }, { ...original, environment: "build@/Users/alice/checkout" },
    { ...original, attempts: [{ ...example, project: "checkout=/Users/alice/checkout" }] },
    { ...original, attempts: [{ ...example, locations: [{ kind: "step", file: "../outside.ts", line: 1 }] }] },
  ]) {
    expect(() => readObservationExport(forbidden)).toThrow(/valid.*runtime observation/u);
  }
  await expect(store.import(root, "malformed.json", signal)).rejects.toThrow(/valid UTF-8 JSON/u);
  await expect(store.import(root, "large.json", signal)).rejects.toThrow(/size limit/u);
  await expect(store.import(root, "../escape.json", signal)).rejects.toThrow(/workspace-relative/u);
  await expect(writeObservationExport(root, "../escape.json", original, signal)).rejects.toThrow(/workspace-relative/u);
  for (const reserved of ["graph.json", "CAPABILITIES.json", ".specwright/impact-knowledge.SHOP.payments.v1.json"]) {
    await expect(writeObservationExport(root, reserved, original, signal)).rejects.toThrow(/reserved/u);
  }
  await fs.symlink(root, path.join(root, "linked"), "junction");
  await expect(writeObservationExport(root, "linked/out.json", original, signal)).rejects.toThrow(/unsafe/u);
  expect(await store.review(root, signal)).toEqual(first.library);
});

it("rejects a damaged slot, misplaced certificate and invalid UTF-8 without rewriting any private files", async () => {
  const original = envelope();
  const content = JSON.stringify(original);
  await fs.writeFile(path.join(root, "valid.json"), content);
  const file = original.attempts[0]?.file ?? "";
  const index = content.indexOf(file);
  expect(index).toBeGreaterThan(0);
  await fs.writeFile(path.join(root, "invalid-utf8.json"),
    Buffer.concat([Buffer.from(content.slice(0, index)), Buffer.from([0xff]), Buffer.from(content.slice(index))]));
  const storage = path.join(root, "private");
  const store = new ObservationImportStore(storage);
  await expect(store.import(root, "invalid-utf8.json", signal)).rejects.toThrow(/valid UTF-8 JSON/u);
  const loaded = await store.import(root, "valid.json", signal);
  const directory = path.join(storage, "impact-observations", sourceTextFingerprint(await fs.realpath(root)));
  const firstSlot = path.join(directory, "import-1.json");
  const secondSlot = path.join(directory, "import-2.json");
  const certified = await fs.readFile(firstSlot, "utf8");
  await fs.writeFile(secondSlot, certified.replace('"slot":1', '"slot":2'));
  await expect(store.review(root, signal)).rejects.toThrow(/damaged/u);
  await fs.unlink(secondSlot);
  const altered = certified.replace('"line":12', '"line":20');
  expect(altered).not.toBe(certified);
  await fs.writeFile(firstSlot, altered);
  await expect(store.review(root, signal)).rejects.toThrow(/damaged/u);
  await expect(store.import(root, "valid.json", signal)).rejects.toThrow(/damaged/u);
  expect(await fs.readFile(firstSlot, "utf8")).toBe(altered);
  await fs.writeFile(firstSlot, certified);
  expect(await store.review(root, signal)).toEqual(loaded.library);
});

it("retries a transient private read and refuses to use or refill a missing slot below retained data", async () => {
  const storage = path.join(root, "private");
  const store = new ObservationImportStore(storage);
  for (let slot = 1; slot <= 4; slot++) {
    const name = `from-${slot}.json`;
    await fs.writeFile(path.join(root, name), JSON.stringify({ ...envelope(), branch: `branch-${slot}` }));
    if (slot < 4) {await store.import(root, name, signal);}
  }
  const original = evidence.readDefectFile;
  let reads = 0;
  vi.spyOn(evidence, "readDefectFile").mockImplementation((file, limit, checking) => {
    if (file.file.endsWith("import-2.json") && ++reads === 1) {return Promise.resolve(undefined);}
    return original(file, limit, checking);
  });
  expect(await store.review(root, signal)).toMatchObject({ accepted: 9 });
  expect(reads).toBe(2);
  const slot = path.join(storage, "impact-observations", sourceTextFingerprint(await fs.realpath(root)), "import-2.json");
  const stored = await fs.readFile(slot, "utf8");
  await fs.unlink(slot);
  await expect(store.review(root, signal)).rejects.toThrow(/damaged/u);
  await expect(store.import(root, "from-4.json", signal)).rejects.toThrow(/damaged/u);
  await expect(fs.stat(slot)).rejects.toThrow();
  await fs.writeFile(slot, stored);
  expect(await store.review(root, signal)).toMatchObject({ accepted: 9 });
});

it("isolates folders, caps retained packages and converges after simultaneous immutable appends", async () => {
  const observation = envelope();
  const storage = path.join(root, "private");
  const otherFolder = path.join(root, "other-folder");
  await fs.mkdir(otherFolder);
  const first = new ObservationImportStore(storage);
  const competing = new ObservationImportStore(storage);
  expect(await first.review(root, signal)).toMatchObject({ accepted: 0, conflicts: 0 });
  for (let index = 1; index <= 17; index++) {
    await fs.writeFile(path.join(root, `file-${index}.json`), JSON.stringify({ ...observation, branch: `branch-${index}` }));
  }
  await Promise.all([first.import(root, "file-1.json", signal), competing.import(root, "file-2.json", signal)]);
  expect(await first.review(root, signal)).toMatchObject({ accepted: 6, conflicts: 0 });
  expect(await first.review(otherFolder, signal)).toMatchObject({ accepted: 0 });
  for (let index = 3; index <= 16; index++) {await first.import(root, `file-${index}.json`, signal);}
  await expect(first.import(root, "file-17.json", signal)).rejects.toThrow(/import limit/u);
  expect(await first.review(root, signal)).toMatchObject({ accepted: 48 });
  expect(await first.import(root, "file-16.json", signal)).toMatchObject({ duplicate: true });
  await expect(writeObservationExport(root, "oversized.json", { ...observation, origin: "x".repeat(observationFileBytes) }, signal))
    .rejects.toThrow(/size limit/u);

  const privateDirectory = path.join(storage, "impact-observations", sourceTextFingerprint(await fs.realpath(root)));
  const slot = path.join(privateDirectory, "import-1.json");
  const content = await fs.readFile(slot, "utf8");
  await fs.unlink(slot);
  await fs.mkdir(slot);
  await expect(first.review(root, signal)).rejects.toThrow(/unavailable/u);
  await fs.rmdir(slot);
  await fs.writeFile(slot, content);
  expect(await first.review(root, signal)).toMatchObject({ accepted: 48 });
});
