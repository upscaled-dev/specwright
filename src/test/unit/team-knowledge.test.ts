import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { JSDOM } from "jsdom";
import { ImpactKnowledgeSession, knowledgeForSearch } from "../../commands/impact-knowledge";
import { impactKnowledgeDocument } from "../../commands/impact-knowledge-document";
import { bindImpactGraph, rankImpact } from "../../impact-analysis";
import * as graphStorage from "../../framework-map/storage";
import { approvedKnowledge, emptyKnowledge, knowledgeSynonyms, nextKnowledge, reviewKnowledgeTerms, validSharedRule,
  withKnowledgeRule, withKnowledgeTerm } from "../../impact-analysis/team-knowledge";
import { loadKnowledge, publishKnowledge } from "../../impact-analysis/team-knowledge-store";
import type { RunArtifact } from "../../traceability/contracts";
import type { MapGraph } from "../../webview/framework-map-protocol";
import { isKnowledgeAction, type KnowledgeAction, type KnowledgeEvidence, type KnowledgeRule } from "../../webview/impact-knowledge-protocol";
import type { CapabilityAction } from "../../webview/impact-capability-protocol";
import { mountImpactKnowledge } from "../../webview/impact-knowledge";

const scope = { project: "SHOP", domain: "payments" };
const pair = { term: "refund", alternative: "void" };
const rule: KnowledgeRule = { capability: "Payment recovery", criterion: "@AC_SHOP-143_1", wording: "A settled charge requires a refund." };
const signal = new AbortController().signal;
let root: string;

beforeEach(async () => {root = await fs.mkdtemp(path.join(os.tmpdir(), "impact-knowledge-"));});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const versionPath = (version: number) => path.join(root, ".specwright", `impact-knowledge.SHOP.payments.v${version}.json`);

it("offers repeated scoped usages and keeps reviewed distinctions separate from supporting examples", () => {
  const first = { origin: "requirement", reference: "SHOP-143", text: "Refund a completed payment" } as const;
  const history = { origin: "confirmed-defect", reference: "SHOP-192", text: "Void an unpaid charge" } as const;
  const examples: KnowledgeEvidence[] = [first, first, history,
    { origin: "rerun", reference: "Run checkout-2", text: "Refund Visa" },
    { origin: "reviewer-correction", reference: "Current review", text: "Refund a settled payment rather than void it." }];
  expect(reviewKnowledgeTerms(pair, examples)).toMatchObject({
    eligible: true, supporting: [first, history, { origin: "rerun" }], conflicting: [{ origin: "reviewer-correction" }],
  });
  expect(reviewKnowledgeTerms(pair, [first, first, { ...history, text: "Void is different from refund" }])).toMatchObject({
    eligible: false, supporting: [first], conflicting: [{ origin: "confirmed-defect" }],
  });
  const secret = reviewKnowledgeTerms(pair, [{ ...first, text: "Refund with token=private-settlement-token" }]);
  expect(secret.supporting[0]?.text).not.toContain("private-settlement-token");
  const product = { term: "bond", alternative: "deposit" };
  const correction = { origin: "reviewer-correction", reference: "Current review", text: "These are different products." } as const;
  const negated = reviewKnowledgeTerms(product, [
    { ...first, text: "A bond is not a deposit." }, { ...history, text: "A bond and a deposit are different." }, correction,
  ]);
  expect(negated).toMatchObject({ eligible: false, supporting: [] });
  expect(negated.conflicting).toHaveLength(3);
  expect(negated.conflicting).toContainEqual(correction);
  const full = Array.from({ length: 17 }, (_, index) => ({ ...first, text: `A bond usage ${index}` }));
  const reserved = reviewKnowledgeTerms(product, [...full, { ...history, text: "A deposit usage" },
    { origin: "rerun", reference: "Run 1", text: "Bond use in retry" }]);
  expect(reserved.eligible).toBe(true);
  expect(reserved.supporting).toHaveLength(16);
  expect(reserved.supporting.map(({ origin }) => origin)).toEqual(expect.arrayContaining(["requirement", "confirmed-defect", "rerun"]));
  expect(reserved.supporting.some(({ text }) => text.includes("deposit"))).toBe(true);
});

it("feeds only approved equivalence into the real ranker and rejects contradictory or unsafe approval data", () => {
  const original = emptyKnowledge(scope);
  const related = withKnowledgeTerm(original, { ...pair, relation: "related" });
  const distinct = withKnowledgeTerm(related, { ...pair, relation: "distinct" });
  const equivalent = withKnowledgeTerm(distinct, { ...pair, relation: "equivalent" });
  const graph: MapGraph = { schemaVersion: 1, scope: "full", edges: [], nodes: [
    { id: "visa", type: "Scenario", file: "payments.feature", line: 1, title: "Refund a paid card" },
    { id: "amex", type: "Scenario", file: "payments.feature", line: 2, title: "Void a canceled card" },
  ] };
  const source = bindImpactGraph(graph, "checkout", "a".repeat(40));
  const found = (glossary: typeof equivalent.glossary) => rankImpact(source, {
    requirements: [{ id: "AC", text: "refund" }], synonyms: knowledgeSynonyms(glossary),
  }).candidates.map(({ node }) => node.id);
  expect(found(related.glossary)).toEqual(["visa"]);
  expect(found(distinct.glossary)).toEqual(["visa"]);
  expect(found(equivalent.glossary)).toEqual(["visa", "amex"]);
  const linked = withKnowledgeTerm(equivalent, { term: "reverse", alternative: "refund", relation: "equivalent" });
  expect(knowledgeSynonyms(linked.glossary)).toEqual([["refund", "reverse", "void"]]);
  expect(() => withKnowledgeTerm(linked, { term: "reverse", alternative: "void", relation: "distinct" })).toThrow(/conflicts/u);
  expect(validSharedRule({ ...rule, wording: "Use Authorization: Bearer do-not-share" }, scope)).toBe(false);
  const credentialRule = { ...rule, wording: "Connect to postgresql://demo:dummy-value@db.local/bank to read transactions." };
  expect(validSharedRule(credentialRule, scope)).toBe(false);
  expect(approvedKnowledge({ ...equivalent, rules: [credentialRule] })).toBe(false);
  expect(validSharedRule({ ...rule, criterion: "@AC_SHOP-OTHER-143_1" }, scope)).toBe(false);
  expect(validSharedRule(rule, scope)).toBe(true);
  expect(validSharedRule({ ...rule, criterion: "@AC_BANK-45_APPROVE" }, { ...scope, project: "BANK" })).toBe(true);
  expect(approvedKnowledge({ ...equivalent, evidence: ["private"] })).toBe(false);
  expect(approvedKnowledge({ ...equivalent, glossary: [...equivalent.glossary, ...equivalent.glossary] })).toBe(false);
  expect(approvedKnowledge({ ...equivalent, glossary: [null] })).toBe(false);
  const chain = "abcdefghi".split("").map(letter => `term${letter}`);
  expect(() => nextKnowledge(original, { rules: [], glossary: chain.slice(1).map((term, index) =>
    ({ term: chain[index]!, alternative: term, relation: "equivalent" })) })).toThrow(/conflicts/u);
});

it("creates immutable deterministic versions and rejects stale writers, occupying files and unsafe directories", async () => {
  const initial = await loadKnowledge(root, scope, signal);
  expect(initial.versions).toEqual([]);
  const first = withKnowledgeTerm(initial.current.snapshot, { ...pair, relation: "equivalent" });
  await publishKnowledge(root, first, initial.current.token, signal);
  const contents = await fs.readFile(versionPath(1), "utf8");
  const head = await loadKnowledge(root, scope, signal);
  expect(head.current.snapshot).toEqual(first);
  expect(head.current.token).not.toBe("");
  expect((await loadKnowledge(root, { ...scope, domain: "orders" }, signal)).current.snapshot.glossary).toEqual([]);

  const second = withKnowledgeRule(first, rule);
  const competing = withKnowledgeRule(first, { ...rule, wording: "Use the original charge receipt for a refund." });
  const results = await Promise.allSettled([publishKnowledge(root, second, head.current.token, signal),
    publishKnowledge(root, competing, head.current.token, signal)]);
  expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((await fs.readdir(path.dirname(versionPath(1)))).sort()).toEqual([path.basename(versionPath(1)), path.basename(versionPath(2))]);
  expect(await fs.readFile(versionPath(1), "utf8")).toBe(contents);
  await expect(publishKnowledge(root, second, head.current.token, signal)).rejects.toThrow(/changed/u);
  const latest = await loadKnowledge(root, scope, signal);
  await fs.writeFile(versionPath(3), "unrecognized JSON");
  await expect(loadKnowledge(root, scope, signal)).rejects.toThrow();
  await expect(publishKnowledge(root, nextKnowledge(latest.current.snapshot, first), latest.current.token, signal)).rejects.toThrow();
  expect(await fs.readFile(versionPath(3), "utf8")).toBe("unrecognized JSON");

  const other = path.join(root, "other");
  await fs.mkdir(other);
  await fs.symlink(path.dirname(versionPath(1)), path.join(other, ".specwright"), "junction");
  await expect(loadKnowledge(other, scope, signal)).rejects.toThrow(/Unsafe snapshot directory/u);
});

it("uses real approved files for scoped search and rollbacks while keeping the review examples private", async () => {
  const session = new ImpactKnowledgeSession();
  const input = { instance: "knowledge", folder: 0, scope };
  session.rememberRequirement(root, scope, "Refund the settled card.", "@AC_SHOP-143_1");
  session.rememberRequirement(root, scope, "Void a pending Amex card.", "@AC_SHOP-143_1");
  session.rememberRequirement(root, { ...scope, domain: "other" }, "Void an unrelated bank record.");
  session.rememberRequirement(root, scope, "Refund outside the selected project.", "@AC_OTHER-143_1");
  const history = "defects.json";
  await fs.writeFile(path.join(root, history), JSON.stringify({
    version: 1, complete: true, capturedAt: "2026-01-01T00:00:00.000Z", site: "checkout.atlassian.net", project: "SHOP",
    suite: "checkout", reports: [{ id: "9", key: "SHOP-192", title: "A refund event displayed as void", classification: "confirmed" }],
  }));
  const file = "payments.feature";
  const head = "a".repeat(40);
  const artifact: RunArtifact = {
    id: "settlement", createdAt: 1, shards: [], preflight: [], state: "complete", selection: { kind: "suite" },
    impact: { root, branch: "payments", selection: { mode: "criterion", target: "@AC_SHOP-143_1" },
      revision: { base: "b".repeat(40), head }, source: { repositoryId: "checkout", revision: head, graphFingerprint: "c".repeat(64) },
      rows: [{ file, line: 12, label: "Refund the Visa settlement", reason: "Mapped" }] },
    results: [{ scenario: { filePath: path.join(root, file), line: 4, name: "Settle", kind: "outline" }, outcome: "passed",
      attempts: 2, flaky: true, durationMs: 1, evidenceRefs: [],
      iterations: [{ name: "Refund the Visa settlement", sourceLine: 12, outcome: "passed", durationMs: 1, attempts: 2 }] }],
  };
  const view = await session.handle(root, { ...input, type: "knowledge-review", ...pair, history }, [artifact], signal);
  expect(view.proposal).toMatchObject({ eligible: true, supporting: [
    { origin: "requirement", text: "Refund the settled card." }, { origin: "requirement", text: "Void a pending Amex card." },
    { origin: "confirmed-defect", text: "A refund event displayed as void" }, { origin: "rerun", text: "Refund the Visa settlement" },
  ] });
  const source = artifact.results[0]!;
  const single = { ...source, scenario: { ...source.scenario, line: 12, kind: "scenario" as const }, attempts: 1 };
  delete (single as { iterations?: unknown }).iterations;
  const normal = { ...artifact, results: [{ ...single, scenario: { ...single.scenario, line: 90 } }, single] };
  const twoRuns = await session.handle(root, { ...input, type: "knowledge-review", ...pair, history },
    [{ ...normal, id: "later", createdAt: 2 }, { ...normal, id: "original", createdAt: 1 }], signal);
  expect(twoRuns.proposal?.supporting.filter(({ origin }) => origin === "rerun")).toMatchObject([{ reference: expect.stringContaining("Run later") }]);
  expect(twoRuns.proposal?.supporting.some(({ reference }) => reference.includes("Run original"))).toBe(false);
  expect((await session.handle(root, { ...input, type: "knowledge-correction", text: "Refund a settled card rather than void it." }, [], signal))
    .proposal?.conflicting).toHaveLength(1);
  const modal = vi.spyOn(vscode.window, "showInformationMessage");
  modal.mockImplementation(() => Promise.resolve(undefined));
  expect(await session.handle(root, { ...input, type: "knowledge-approve", relation: "equivalent" }, [], signal))
    .toMatchObject({ version: 0, message: "No shared changes were saved." });
  await expect(fs.stat(versionPath(1))).rejects.toThrow();
  modal.mockImplementation(() => Promise.resolve("Approve knowledge" as never));
  expect(await session.handle(root, { ...input, type: "knowledge-approve", relation: "equivalent" }, [], signal))
    .toMatchObject({ version: 1, changed: true, glossary: [{ ...pair, relation: "equivalent" }] });
  const data = await fs.readFile(versionPath(1), "utf8");
  for (const privateText of ["settlement", "SHOP-192", "rather than", "pending Amex", "requirement"]) {expect(data).not.toContain(privateText);}
  expect(await knowledgeForSearch(root, scope, signal)).toMatchObject({ synonyms: [["refund", "void"]] });
  expect(await session.handle(root, { ...input, type: "knowledge-rule", ...rule }, [], signal))
    .toMatchObject({ version: 2, rules: [rule] });
  modal.mockImplementation(() => Promise.resolve("Rollback knowledge" as never));
  expect(await session.handle(root, { ...input, type: "knowledge-rollback", version: 1 }, [], signal))
    .toMatchObject({ version: 3, rules: [], versions: [1, 2, 3] });
  expect(await fs.readFile(versionPath(1), "utf8")).toBe(data);
});

it("previews and restores the empty baseline and rejects approvals from a stale reviewed version", async () => {
  const first = withKnowledgeTerm(emptyKnowledge(scope), { ...pair, relation: "equivalent" });
  await publishKnowledge(root, first, "", signal);
  const reviewer = new ImpactKnowledgeSession();
  const input = { instance: "knowledge", folder: 0, scope };
  expect(await reviewer.handle(root, { ...input, type: "knowledge-load" }, [], signal)).toMatchObject({ version: 1 });
  const head = await loadKnowledge(root, scope, signal);
  const rules = [rule, ...Array.from({ length: 5 }, (_, index) => ({
    ...rule, criterion: `@AC_SHOP-${150 + index}_1`,
  }))];
  await publishKnowledge(root, nextKnowledge(first, { glossary: first.glossary, rules }), head.current.token, signal);
  const modal = vi.spyOn(vscode.window, "showInformationMessage");
  const corrected = { ...rule, wording: "Use a refund after settlement." };
  expect(await reviewer.handle(root, { ...input, type: "knowledge-rule", ...corrected }, [], signal))
    .toMatchObject({ version: 2, message: "Review the current version before approving." });
  expect(modal).not.toHaveBeenCalled();
  const firstFile = await fs.readFile(versionPath(1), "utf8");
  await fs.writeFile(versionPath(1), firstFile.replace('"equivalent"', '"distinct"'));
  expect(await reviewer.handle(root, { ...input, type: "knowledge-rollback", version: 1 }, [], signal))
    .toMatchObject({ version: 2, message: "The earlier version changed. Review the versions and try again." });
  expect(modal).not.toHaveBeenCalled();
  modal.mockImplementation(() => Promise.resolve("Rollback knowledge" as never));
  const rollback = await reviewer.handle(root, { ...input, type: "knowledge-rollback", version: 0 }, [], signal);
  expect(rollback).toMatchObject({ version: 3, changed: true, glossary: [], rules: [] });
  expect(modal).toHaveBeenCalledWith(expect.stringContaining("SHOP · payments"), expect.objectContaining({
    detail: expect.stringMatching(/Restore empty knowledge[\s\S]*refund · void · equivalent[\s\S]*Payment recovery · @AC_SHOP-143_1/u),
  }), "Rollback knowledge");
  expect((await loadKnowledge(root, scope, signal)).versions.map(({ snapshot }) => snapshot.version)).toEqual([1, 2, 3]);
  await fs.rename(path.dirname(versionPath(1)), path.join(root, "archived"));
  modal.mockClear();
  expect((await reviewer.handle(root, { ...input, type: "knowledge-rule", ...corrected }, [], signal)).message)
    .toBe("Review the current version before approving.");
  expect(modal).not.toHaveBeenCalled();
});

it("refuses unsafe, unsupported, gapped and oversized scoped versions", async () => {
  const directory = path.dirname(versionPath(1));
  const first = withKnowledgeTerm(emptyKnowledge(scope), { ...pair, relation: "equivalent" });
  await expect(loadKnowledge(root, { ...scope, domain: "../outside" }, signal)).rejects.toThrow(/project and domain/u);
  await fs.mkdir(directory);
  await fs.writeFile(versionPath(2), JSON.stringify({ ...first, version: 2 }));
  await fs.writeFile(versionPath(4), JSON.stringify({ ...first, version: 4 }));
  await expect(loadKnowledge(root, scope, signal)).rejects.toThrow(/unavailable/u);
  await fs.unlink(versionPath(2));
  await fs.unlink(versionPath(4));
  await fs.writeFile(versionPath(0), "{}");
  await expect(loadKnowledge(root, scope, signal)).rejects.toThrow(/unavailable/u);
  await fs.unlink(versionPath(0));
  await fs.mkdir(versionPath(1));
  await expect(loadKnowledge(root, scope, signal)).rejects.toThrow(/unavailable/u);
  await fs.rmdir(versionPath(1));
  await fs.writeFile(versionPath(1), "x".repeat(129 * 1024));
  await expect(loadKnowledge(root, scope, signal)).rejects.toThrow(/unavailable/u);
  await fs.writeFile(versionPath(1), JSON.stringify({ ...first, scope: { ...scope, domain: "other" } }));
  await expect(loadKnowledge(root, scope, signal)).rejects.toThrow(/unavailable/u);
  await fs.unlink(versionPath(1));
  await expect(publishKnowledge(root, { ...first, version: 0 }, "", signal)).rejects.toThrow(/invalid/u);
  const tooLarge = { ...first, rules: Array.from({ length: 100 }, (_, index) => ({
    ...rule, criterion: `@AC_SHOP-${100 + index}_1`, wording: "€".repeat(500),
  })) };
  await expect(publishKnowledge(root, tooLarge, "", signal)).rejects.toThrow(/too large/u);
  expect(await fs.readdir(directory)).toEqual([]);
});

it("continues approving and rolling back when older immutable versions are archived", async () => {
  const first = withKnowledgeTerm(emptyKnowledge(scope), { ...pair, relation: "equivalent" });
  await fs.mkdir(path.dirname(versionPath(1)));
  await Promise.all(Array.from({ length: 64 }, (_, i) => {
    const version = i + 10;
    return fs.writeFile(versionPath(version), JSON.stringify({ ...first, version }));
  }));
  const { current, versions } = await loadKnowledge(root, scope, signal);
  expect(versions[0]?.snapshot.version).toBe(10);
  expect(current.snapshot.version).toBe(73);
  const approved = await publishKnowledge(root, nextKnowledge(current.snapshot, emptyKnowledge(scope)), current.token, signal,
    { version: 0, token: "" });
  expect(approved.current.snapshot).toMatchObject({ version: 74, glossary: [], rules: [] });
  expect(approved.versions[0]?.snapshot.version).toBe(11);
  expect(await fs.readFile(versionPath(10), "utf8")).toBe(JSON.stringify({ ...first, version: 10 }));
});

it("stops a staged approval when trust ends during the last awaited directory check", async () => {
  const controller = new AbortController();
  const original = graphStorage.checkedSpecwrightDirectory;
  let checked = 0;
  const directory = vi.spyOn(graphStorage, "checkedSpecwrightDirectory").mockImplementation(async (folder, create) => {
    const owner = await original(folder, create);
    if (++checked === 6) {controller.abort();}
    return owner;
  });
  const approved = withKnowledgeTerm(emptyKnowledge(scope), { ...pair, relation: "equivalent" });
  await expect(publishKnowledge(root, approved, "", controller.signal)).rejects.toThrow();
  expect(controller.signal.aborted).toBe(true);
  expect(directory).toHaveBeenCalledTimes(7);
  expect(await fs.readdir(path.dirname(versionPath(1)))).toEqual([]);
});

it("leaves the scope unchanged after invalid or canceled review, history and rule actions", async () => {
  const session = new ImpactKnowledgeSession();
  const input = { instance: "knowledge", folder: 0, scope };
  const review = { ...input, type: "knowledge-review" as const, ...pair };
  expect((await session.handle(root, { ...input, type: "knowledge-approve", relation: "equivalent" }, [], signal)).message)
    .toBe("Review the current terms before making a decision.");
  expect((await session.handle(root, { ...input, type: "knowledge-rollback", version: 0 }, [], signal)).message)
    .toBe("Choose an earlier approved version.");
  expect((await session.handle(root, { ...review, history: "../outside.json" }, [], signal)).message).toContain("workspace-relative");
  expect((await session.handle(root, { ...review, history: "absent.json" }, [], signal)).message).toContain("unavailable");
  const history = "invalid.json";
  await fs.writeFile(path.join(root, history), "not JSON");
  expect((await session.handle(root, { ...review, history }, [], signal)).message).toContain("unavailable");
  await fs.writeFile(path.join(root, history), JSON.stringify({
    version: 1, complete: true, capturedAt: "2026-01-01T00:00:00.000Z", site: "checkout.atlassian.net",
    project: "OTHER", suite: "checkout", reports: [],
  }));
  expect((await session.handle(root, { ...review, history }, [], signal)).message).toContain("outside the selected project");
  const controller = new AbortController();
  controller.abort();
  expect((await session.handle(root, review, [], controller.signal)).message).toBe("Knowledge review canceled.");
  const secret = { ...rule, wording: "Connect to postgresql://demo:dummy-value@db.local/bank to read transactions." };
  expect((await session.handle(root, { ...input, type: "knowledge-rule", ...secret }, [], signal)).message).toContain("credential-like");
  const largeUses = Array.from({ length: 65 }, (_, index) => `Refund case ${index}.`);
  for (const text of largeUses) {session.rememberRequirement(root, scope, text);}
  const proposal = (await session.handle(root, review, [{ state: "cancelled" } as RunArtifact], signal)).proposal;
  expect(proposal?.eligible).toBe(false);
  expect(proposal?.supporting[0]?.text).toBe("Refund case 1.");
  expect((await session.handle(root, { ...input, type: "knowledge-approve", relation: "equivalent" }, [], signal)).message)
    .toBe("Record repeated uses of both terms before approving.");
  for (let index = 0; index < 17; index++) {
    await session.handle(root, { ...input, type: "knowledge-correction", text: `Different products ${index}` }, [], signal);
  }
  expect((await loadKnowledge(root, scope, signal)).versions).toEqual([]);
});

it("opens the scoped controls, renders proposal evidence and explicitly requests the rule and empty restore", () => {
  const dom = new JSDOM(`<button id="impact-team-knowledge"></button>${impactKnowledgeDocument}`);
  vi.stubGlobal("document", dom.window.document);
  try {
    const find = (id: string) => dom.window.document.getElementById(`impact-knowledge-${id}`) as HTMLInputElement;
    const enter = (id: string, value: string) => {
      find(id).value = value;
      find(id).dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    const send = vi.fn<(action: KnowledgeAction | Extract<CapabilityAction, { type: "capability-explore" }>) => void>();
    const refresh = vi.fn();
    const selection: { folder?: number } = {};
    const panel = mountImpactKnowledge("knowledge", () => selection.folder, send, refresh);
    const toggle = dom.window.document.getElementById("impact-team-knowledge");
    toggle?.click();
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(find("review").disabled).toBe(true);
    selection.folder = 0;
    enter("project", "shop");
    enter("domain", "payments");
    find("use").click();
    expect(panel.searchScope()).toEqual(scope);
    expect(refresh).toHaveBeenCalledOnce();
    find("load").click();
    expect(send.mock.lastCall?.[0]).toMatchObject({ type: "knowledge-load", scope });
    enter("term", "Refund");
    enter("alternative", "Void");
    enter("history", "defects.json");
    find("review").click();
    expect(send.mock.lastCall?.[0]).toMatchObject({ type: "knowledge-review", ...pair, history: "defects.json" });
    const evidence = reviewKnowledgeTerms(pair, [
      { origin: "requirement", reference: "Impact Analysis", text: "Refund the card" },
      { origin: "confirmed-defect", reference: "SHOP-192", text: "Void an unpaid authorization" },
      { origin: "reviewer-correction", reference: "Current review", text: "A refund differs from a void." },
    ]);
    const view = { scope, version: 1, versions: [1], rules: [rule], glossary: [{ ...pair, relation: "equivalent" as const }], proposal: evidence };
    panel.show(1, view);
    expect(find("proposals").children).toHaveLength(0);
    panel.show(0, view);
    expect(find("proposals").textContent).toContain("SHOP · payments · refund and void");
    expect(find("proposals").querySelector('[data-origin="reviewer-correction"]')?.textContent).toContain("Current review");
    enter("correction", "The refund and void happen at different times.");
    find("add-correction").click();
    expect(send.mock.lastCall?.[0]).toMatchObject({ type: "knowledge-correction", text: "The refund and void happen at different times." });
    enter("relationship", "equivalent");
    find("approve").click();
    expect(send.mock.lastCall?.[0]).toMatchObject({ type: "knowledge-approve", relation: "equivalent" });
    enter("capability", rule.capability);
    enter("criterion", rule.criterion);
    enter("rule", rule.wording);
    find("approve-rule").click();
    expect(send.mock.lastCall?.[0]).toMatchObject({ type: "knowledge-rule", ...rule });
    const reset = find("versions").querySelector<HTMLButtonElement>('[data-knowledge-rollback="0"]');
    reset?.click();
    expect(send.mock.lastCall?.[0]).toMatchObject({ type: "knowledge-rollback", version: 0 });
    expect(send.mock.calls.every(([action]) => isKnowledgeAction(action))).toBe(true);
    panel.setBusy(true);
    expect(find("review").disabled).toBe(true);
    panel.setBusy(false);
    panel.changeFolder();
    expect(find("proposals").textContent).toBe("");
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
});
