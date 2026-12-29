import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  changedSourceLines, checkoutChanges, resolveImpactCheckout, verifyStagedSources, verifyUnavailableSources,
} from "../../impact-analysis/checkout";
import {
  displayImpactRows, impactArtifactVersions, impactReviewForArtifact, matchesImpactResults, matchesImpactStory, matchesImpactTargets,
  retainImpactAnalysis, validImpactRunReview, type ImpactRunReview,
} from "../../impact-analysis/run-review";
import type { RunArtifact } from "../../traceability/contracts";
import type { CommittedImpactSelection, RuntimeObservations } from "../../webview/impact-protocol";
import { fixtureGit } from "./helpers/git-worktree-fixture";

const signal = new AbortController().signal;
const handler = "features/pay.ts";
let root: string;
let base: string;
let head: string;

const git = (...args: string[]) => fixtureGit(root, ["-c", "core.autocrlf=false", ...args]);
const resolve = (mode: CommittedImpactSelection["mode"], target: string, baseline = "main", folder = root) =>
  resolveImpactCheckout(folder, { mode, target, baseline }, signal);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "impact-local-"));
  git("init", "-q", "-b", "main");
  await fs.mkdir(path.join(root, "features"));
  await fs.writeFile(path.join(root, handler), "export function pay() {\n  return false;\n}\n");
  git("add", handler);
  git("commit", "-qm", "original payment");
  base = git("rev-parse", "HEAD");
  git("switch", "-qc", "cards");
  await fs.writeFile(path.join(root, handler), "export function pay() {\n  return true;\n}\n");
  git("commit", "-qm", "adjust payment", "--", handler);
  head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/12/head", head);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

it("resolves a detached local pull request without inventing a branch or accepting the wrong checkout", async () => {
  git("switch", "--detach", "-q", head);
  const checkout = await resolve("pull-request", "12", base);
  expect(checkout).toMatchObject({ branch: null, revision: { base, head } });
  expect(await checkoutChanges(checkout, signal)).toEqual([{
    file: handler, before: "export function pay() {\n  return false;\n}\n", after: "export function pay() {\n  return true;\n}\n",
  }]);
  expect((await changedSourceLines(checkout, [handler], signal)).get(handler)).toEqual([{ start: 2, end: 2 }]);
  await expect(resolve("branch", "cards")).rejects.toThrow(/check it out/);
  await expect(resolve("branch", "cards", base, path.join(root, "features"))).rejects.toThrow(/repository root/);
  await expect(resolve("pull-request", "13")).rejects.toThrow(/refs\/pull\/13/);
  await expect(resolve("pull-request", "12/head")).rejects.toThrow(/number/);
  await expect(resolve("branch", "--help")).rejects.toThrow(/branch/);
  await expect(resolve("branch", "cards", "HEAD~1")).rejects.toThrow(/baseline/);
  await expect(resolve("branch", "cards", "missing")).rejects.toThrow(/baseline/);
  await expect(verifyStagedSources({ ...checkout, revision: { base, head: "e".repeat(40) } }, [handler], signal))
    .rejects.toThrow(/verify the Git index/);
  git("update-ref", "refs/archive/saved", head);
  git("symbolic-ref", "HEAD", "refs/archive/saved");
  await expect(resolve("criterion", "@AC_SHOP-142_1")).rejects.toThrow(/local branch or commit/);
}, 20_000);

it("distinguishes a missing optional import from a hidden deletion and a cancelled lookup", async () => {
  const checkout = await resolve("branch", "cards");
  const probes = new Set(["features/pay.mjs", "features/pay/index.ts"]);
  await verifyUnavailableSources(checkout, probes, [handler, "notes.txt", "features/pay.mjs"], signal);
  git("rm", "--cached", "-q", handler);
  await expect(verifyUnavailableSources(checkout, probes, [], signal)).rejects.toThrow(/Tracked source features\/pay.ts/);
  git("restore", "--staged", handler);
  git("update-index", "--skip-worktree", handler);
  await fs.unlink(path.join(root, handler));
  await expect(verifyUnavailableSources(checkout, probes, [handler], signal)).rejects.toThrow(/Tracked source features\/pay.ts/);
  const cancelled = AbortSignal.abort(new Error("Review closed"));
  await expect(changedSourceLines(checkout, [handler], cancelled)).rejects.toThrow("Review closed");
  const unavailable = { ...checkout, revision: { base: "e".repeat(40), head } };
  expect((await changedSourceLines(unavailable, [handler], signal)).size).toBe(0);
});

it("checks staged changes beyond the first path batch and rejects checkout aliases", async () => {
  const checkout = await resolve("branch", "cards");
  await fs.appendFile(path.join(root, handler), "// later edit\n");
  git("add", handler);
  const paths = Array.from({ length: 200 }, (_, i) => `features/${"x".repeat(95)}${i}.ts`);
  await expect(verifyStagedSources(checkout, [...paths, handler], signal)).rejects.toThrow(/staged/);
  const alias = path.join(root, "alias");
  await fs.symlink(root, alias, "junction");
  await expect(resolve("branch", "cards", base, alias)).rejects.toThrow(/canonical/);
});

const visa = { file: "checkout.feature", line: 8, label: "Visa", reason: "Mapped to SHOP-142 AC-1" };

async function paymentReview(): Promise<ImpactRunReview> {
  const checkout = await resolve("branch", "cards");
  return {
    root, branch: "cards", revision: checkout.revision, selection: { mode: "criterion", target: "@AC_SHOP-142_01" },
    source: { repositoryId: checkout.repositoryId, revision: head, graphFingerprint: "a".repeat(64) }, rows: [visa],
  };
}

it("matches exact approved locations and refuses duplicate, foreign or oversized retained evidence", async () => {
  const row = visa;
  const proof: ImpactRunReview = {
    ...await paymentReview(), selection: { mode: "branch", target: "cards" },
  };
  expect(validImpactRunReview(proof)).toBe(true);
  for (const rows of [[row, row], [{ ...row, line: 0 }], [{ ...row, file: "../outside.feature" }],
    [{ ...row, reason: "x".repeat(4097) }], Array.from({ length: 300 }, (_, line) => ({ ...row, line: line + 1, reason: "x".repeat(4000) }))]) {
    expect(validImpactRunReview({ ...proof, rows })).toBe(false);
  }
  expect(validImpactRunReview({ ...proof, branch: "other" })).toBe(false);
  const target = { filePath: path.join(root, row.file), line: row.line };
  const binding = { repositoryId: proof.source.repositoryId, revision: head, sourceState: "committed" as const };
  expect(matchesImpactTargets(proof, [target])).toBe(true);
  expect(matchesImpactTargets(proof, [target, target])).toBe(false);
  expect(matchesImpactTargets(proof, [{ ...target, line: 9 }])).toBe(false);
  expect(matchesImpactResults(proof, [{ ...target, sourceBinding: binding }])).toBe(true);
  expect(matchesImpactResults(proof, [{ ...target, sourceBinding: { ...binding, revision: base } }])).toBe(false);
  expect(matchesImpactResults(proof, [{ ...target, sourceBinding: { ...binding, sourceState: "local" } }])).toBe(false);
});

it("keeps the last approved example before optional evidence, with accurate truncation counts", async () => {
  const approval = await paymentReview();
  const candidates = Array.from({ length: 1001 }, (_, i) => ({ ...visa, kind: "wording" as const, line: i + 9 }));
  const warnings = Array.from({ length: 102 }, (_, i) => "Changed source " + i);
  const direct = { ...visa, kind: "direct" as const };
  expect(retainImpactAnalysis(approval, [direct, direct], warnings)).toBeUndefined();
  expect(retainImpactAnalysis(approval, candidates, warnings)).toBeUndefined();
  expect(retainImpactAnalysis(approval, [{ ...direct, reason: "Changed" }], warnings)).toBeUndefined();
  const analysis = retainImpactAnalysis(approval, [...candidates, direct], warnings);
  assert.ok(analysis);
  expect(analysis.rows).toHaveLength(999);
  expect(analysis.approvedKinds).toEqual(["direct"]);
  expect(analysis.unresolved).toEqual(warnings.slice(0, 100));
  expect(analysis).toMatchObject({ omittedRows: 2, omittedWarnings: 2 });
  expect(validImpactRunReview({ ...approval, analysis })).toBe(true);
  const long = candidates.map(row => ({ ...row, reason: "€".repeat(4000) }));
  const bounded = retainImpactAnalysis(approval, [...long, direct], ["a".repeat(4097)]);
  assert.ok(bounded);
  expect(bounded.omittedRows).toBeGreaterThan(900);
  expect(bounded.omittedWarnings).toBe(1);
  expect(bounded.approvedKinds).toEqual(["direct"]);
  expect(validImpactRunReview({ ...approval, analysis: bounded })).toBe(true);
});

it("keeps story scope and outcomes tied to the checkout and exact row even for identical titles", async () => {
  const approval = await paymentReview();
  const direct = { ...visa, kind: "direct" as const };
  const inferred = { ...visa, line: 9, kind: "inferred" as const, reason: "Change path to pay" };
  const analysis = retainImpactAnalysis(approval, [direct, inferred], ["Unresolved payment"]);
  assert.ok(analysis);
  const review = { ...approval, analysis };
  const scope = { key: "SHOP-142", criterion: "AC-1" };
  expect(matchesImpactStory(review, scope, [root])).toBe(true);
  expect(matchesImpactStory(review, { key: "SHOP-142" }, [root])).toBe(true);
  expect(matchesImpactStory(review, scope, [path.join(root, "other")])).toBe(false);
  expect(matchesImpactStory(review, { ...scope, criterion: "AC-2" }, [root])).toBe(false);
  expect(matchesImpactStory(review, { key: "SHOP-14" }, [root])).toBe(false);
  const branch = { ...review, selection: { mode: "branch" as const, target: "cards" } };
  expect(matchesImpactStory(branch, scope, [root])).toBe(false);
  expect(validImpactRunReview(branch)).toBe(false);

  const scenario = { filePath: path.join(root, visa.file), line: 8, name: visa.label, kind: "scenario" as const };
  const sourceBinding = { repositoryId: review.source.repositoryId, revision: head, sourceState: "committed" as const };
  const failed = { outcome: "failed" as const, durationMs: 2, attempts: 1, sourceBinding };
  const result = { ...failed, scenario, flaky: false, evidenceRefs: [] };
  const artifact: RunArtifact = { id: "payment", createdAt: 1, state: "complete", shards: [], preflight: [],
    selection: { kind: "scenario", scenario }, results: [result] };
  expect(impactReviewForArtifact(artifact, review)).toEqual(review);
  expect(displayImpactRows(artifact, review)).toMatchObject([
    { line: 8, selected: true, outcome: "failed" }, { line: 9, selected: false, outcome: "no result" },
  ]);
  expect(displayImpactRows(artifact, approval)).toMatchObject([{ line: 8, outcome: "failed" }]);
  const edited = { ...analysis, rows: analysis.rows.map(row => row.line === 9 ? { ...row, kind: "direct" } : row) };
  expect(impactReviewForArtifact(artifact, { ...review, analysis: edited })).toEqual(approval);
  for (const malformed of [
    null, { ...analysis, extra: true }, { ...analysis, omittedRows: -1 }, { ...analysis, unresolved: [false] },
    { ...analysis, approvedKinds: [] }, { ...analysis, rows: [direct, direct] }, { ...analysis, rows: [{ ...direct, reason: "Changed" }] },
    { ...analysis, rows: [{ ...direct, kind: "constructor" }] }, { ...analysis, rows: [] },
  ]) {
    expect(impactReviewForArtifact(artifact, { ...review, analysis: malformed })).toEqual(approval);
  }
  const iteration = { ...failed, name: visa.label };
  for (const row of [iteration, { ...iteration, sourceLine: 9 }]) {
    expect(impactReviewForArtifact({ ...artifact, results: [{ ...result, iterations: [row] }] }, review)).toBeUndefined();
  }
  expect(impactReviewForArtifact({ ...artifact, results: [] }, review)).toBeUndefined();
  expect(impactReviewForArtifact({ ...artifact, selection: { kind: "all-mapped" } }, review)).toBeUndefined();
  expect(impactReviewForArtifact({ ...artifact, results: [{ ...result, sourceBinding: undefined }] }, review)).toBeUndefined();
  expect(impactReviewForArtifact(artifact, { ...review, source: {} })).toBeUndefined();
});

it("keeps every approved test when a second copy of the reasons would exceed the storage budget", async () => {
  const rows = Array.from({ length: 800 }, (_, index) => ({
    file: "checkout.feature", line: index + 1, label: "Payment " + "z".repeat(210),
    reason: "Change path " + "z".repeat(210) + " → Given " + "q".repeat(222) + " → Given I pay using {string} → pay",
  }));
  const approval = { ...await paymentReview(), rows };
  expect(validImpactRunReview(approval)).toBe(true);
  const analysis = retainImpactAnalysis(approval, rows.map(row => ({ ...row, kind: "inferred" })), []);
  assert.ok(analysis);
  const review = { ...approval, analysis };
  expect(validImpactRunReview(review)).toBe(true);
  const expanded = rows.map(row => ({ ...row, reason: "x".repeat(1000) }));
  const nearLimit = { ...approval, rows: expanded };
  const remaining = 1024 * 1024 - Buffer.byteLength(JSON.stringify(nearLimit));
  const extra = Math.floor(remaining / expanded.length);
  for (const row of expanded) {row.reason += "x".repeat(extra);}
  expect(validImpactRunReview(nearLimit)).toBe(true);
  expect(retainImpactAnalysis(nearLimit, expanded.map(row => ({ ...row, kind: "inferred" })), [])).toBeUndefined();
  const visible = displayImpactRows({
    id: "cards", createdAt: 1, selection: { kind: "all-mapped" }, state: "complete", preflight: [], results: [], shards: [],
  }, review);
  expect(visible.map(row => row.line)).toEqual(rows.map(row => row.line));
  expect(visible.every(row => row.selected && row.kind === "inferred" && row.outcome === "no result")).toBe(true);
});

it("retains runtime evidence with the verified artifact and drops optional evidence that no longer matches it", async () => {
  const review = await paymentReview();
  const scenario = { filePath: path.join(root, visa.file), line: visa.line, name: visa.label, kind: "scenario" as const };
  const sourceBinding = { repositoryId: review.source.repositoryId, revision: head, sourceState: "committed" as const };
  const artifact: RunArtifact = { id: "payment", createdAt: 1, state: "complete", shards: [], preflight: [],
    selection: { kind: "scenario", scenario },
    results: [{ scenario, outcome: "passed", durationMs: 1, attempts: 2, sourceBinding, flaky: true, evidenceRefs: [] }] };
  const runtime: RuntimeObservations = {
    environment: "local checkout", incomplete: false,
    attempts: [{
      file: visa.file, line: visa.line, project: "checkout", projectId: "checkout", invocation: 1, repetition: 1,
      attempt: 2, status: "passed", truncated: false, locations: [{ file: handler, line: 1, kind: "assertion", outcome: "passed" }],
    }],
  };
  const saved = impactReviewForArtifact(artifact, review, runtime);
  assert.ok(saved?.runtime);
  expect(saved.runtime).toMatchObject(runtime);
  expect(impactReviewForArtifact(artifact, JSON.parse(JSON.stringify(saved)) as unknown)).toEqual(saved);
  expect([...impactArtifactVersions({ ...artifact, impact: saved })].map(version => version.impact?.runtime)).toEqual([
    saved.runtime, undefined, undefined,
  ]);
  expect(impactReviewForArtifact({ ...artifact, id: "other" }, saved)).toEqual(review);
  expect(impactReviewForArtifact(artifact, { ...saved, runtime: { ...saved.runtime, environment: "other" } })).toEqual(review);
  expect(impactReviewForArtifact(artifact, { ...saved, branch: "other" })).toEqual({ ...review, branch: "other" });
  const otherGraph = { ...review, source: { ...review.source, graphFingerprint: "b".repeat(64) } };
  expect(impactReviewForArtifact(artifact, { ...otherGraph, runtime: saved.runtime })).toEqual(otherGraph);
  const [attempt] = runtime.attempts;
  assert.ok(attempt);
  const malformed = [{ ...attempt, attempt: 3 }, { ...attempt, line: visa.line + 1 },
    { ...attempt, locations: [{ file: "../outside.ts", line: 1, kind: "step" }] }];
  for (const invalid of malformed) {
    expect(impactReviewForArtifact(artifact, { ...review, runtime: { ...saved.runtime, attempts: [invalid] } })).toEqual(review);
  }
  expect(impactReviewForArtifact(artifact, review, { ...runtime, attempts: [attempt, attempt] })).toEqual(review);
});
