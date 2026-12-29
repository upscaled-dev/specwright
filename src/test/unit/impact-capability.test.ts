import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { LiveCapabilityReview, approvedCapability, openVerifiedImpactLocation, reopenCapability, serveLiveCapability } from "../../commands/impact-capability";
import type { ChangeReview } from "../../commands/impact-change-review";
import { frameworkMapLabel } from "../../framework-map/presentation";
import { FrameworkRetrieval } from "../../framework-map/retrieval";
import type { FrameworkScan } from "../../framework-map/scan";
import { bindImpactGraph, rankDerivedCriterion, rankImpact } from "../../impact-analysis";
import { ImpactCheckoutError } from "../../impact-analysis/checkout";
import { capabilityFileBytes, capabilityObservations, capabilityPaths, capabilityText, readCapabilitySnapshot,
  withinCapabilityDates } from "../../impact-analysis/capability-snapshot";
import { emptyKnowledge, withKnowledgeRule } from "../../impact-analysis/team-knowledge";
import { publishKnowledge } from "../../impact-analysis/team-knowledge-store";
import { readWorkspaceJson } from "../../impact-analysis/workspace-json";
import type { RunArtifact } from "../../traceability/contracts";
import { sourceFileVersion } from "../../traceability/file-version";
import { capabilityPreview, isCapabilityAction, validCapabilityDates, type CapabilityAction,
  type CapabilityPin } from "../../webview/impact-capability-protocol";
import type { MapGraph } from "../../webview/framework-map-protocol";
import { validKnowledgeScope } from "../../webview/impact-knowledge-protocol";

const scope = { project: "SHOP", domain: "payments" };
const rule = { capability: "Card settlement", criterion: "@AC_SHOP-143_1", wording: "Settlement keeps the card scope." };
const branch = "SHOP-143-settlement";
const revision = "b".repeat(40);
const source = { repositoryId: "a".repeat(64), revision, graphFingerprint: "c".repeat(64) };
const date = Date.parse("2026-12-29T10:00:00Z");
const signal = new AbortController().signal;
const visa = { id: "visa", type: "Example", title: "Settle Visa", file: "settlement.feature", line: 8 } as const;
const amex = { id: "amex", type: "Example", title: "Settle Amex", file: "settlement.feature", line: 9 } as const;
const graph: MapGraph = { schemaVersion: 2, scope: "full", nodes: [
  visa, amex,
  { id: "visa-step", type: "Step", title: "Given I settle Visa", file: "settlement.feature", line: 4 },
  { id: "amex-step", type: "Step", title: "Given I settle Amex", file: "settlement.feature", line: 4 },
  { id: "registration", type: "Step definition", title: "I settle {word}", file: "features/steps/settlement.ts", line: 4 },
  { id: "settle", type: "Handler", title: "settle", file: "settlement.ts", line: 3 },
], edges: [
  { from: "visa", to: "visa-step" }, { from: "amex", to: "amex-step" }, { from: "visa-step", to: "registration" },
  { from: "registration", to: "settle" },
] };
let root: string;

beforeEach(async () => {root = await fs.mkdtemp(path.join(os.tmpdir(), "impact-capability-"));});
afterEach(async () => {vi.restoreAllMocks(); await fs.rm(root, { force: true, recursive: true });});

function artifact(createdAt = date, patch: Partial<NonNullable<RunArtifact["impact"]>> = {}): RunArtifact {
  return { id: "settlement-run", createdAt, state: "complete", shards: [], results: [], preflight: [], selection: { kind: "suite" },
    impact: {
      root, branch, revision: { base: revision, head: revision }, source,
      selection: { mode: "criterion", target: rule.criterion },
      rows: [{ file: visa.file, line: visa.line, label: visa.title, reason: "Mapped" }],
      runtime: {
        fingerprint: "d".repeat(64), environment: "local checkout", incomplete: false,
        attempts: [{
          file: visa.file, line: visa.line, project: "checkout", projectId: "checkout", invocation: 1, repetition: 1, attempt: 1,
          status: "failed", truncated: false, locations: [
            { kind: "step", file: "settlement.ts", line: 11 }, { kind: "assertion", outcome: "failed", file: "settlement.ts", line: 12 },
          ],
        }],
      }, ...patch,
    } };
}

function review(): ChangeReview {
  return {
    checkout: { root, branch, repositoryId: source.repositoryId, revision: { base: revision, head: revision } },
    selection: { mode: "criterion", target: rule.criterion, baseline: "HEAD" }, source, versions: new Map(), afterSources: [],
  };
}

const pin: CapabilityPin = { scope, rule, story: "SHOP-143", knowledgeVersion: 1, branch, source };
const dates = { from: "2026-12-29", to: "2026-12-29" };
const baseAction = { instance: "capability", revision: 1, filter: "Visa", dates, indexes: [0, 1] } as const;

it("keeps the external 1,000-ID budget and ranks all 2,005 internally resolved exact criterion rows", () => {
  const nodes = Array.from({ length: 2005 }, (_, index) => ({
    id: `ledger-${index + 1}`, type: "Example" as const, title: `Archive transfer ${index + 1}`, file: "ledger.feature", line: index + 6,
  }));
  const bound = bindImpactGraph({ schemaVersion: 2, scope: "full", nodes, edges: [] }, "checkout", revision);
  const linked = nodes.map(({ id }) => id);
  const request = { source: bound.source, requirements: [{ id: "SHOP-143.AC-1", text: "Card settlement" }] };
  expect(() => rankImpact(bound, { ...request, requirements: [{ ...request.requirements[0]!, linked }] })).toThrow(/oversized requirements/u);
  const derived = rankDerivedCriterion(bound, request, { base: revision, head: revision }, linked);
  expect(derived.candidates).toHaveLength(2005);
  expect(derived.candidates.find(({ node }) => node.id === "ledger-2005")?.linked).toEqual(["SHOP-143.AC-1"]);
  const live = new LiveCapabilityReview(root, { scope, knowledgeVersion: 1, rule, token: "approved" }, review(), bound.graph, nodes);
  expect(live.preview({ ...baseAction, type: "capability-preview", filter: "Archive transfer", indexes: [1, 2004] }, []))
    .toMatchObject({ exampleCount: 2005, selectedCount: 2, observationCount: 0, complete: false });
});

it("limits inspection to exact graph paths and includes only local same-revision, branch and dated observations", () => {
  const retrieval = new FrameworkRetrieval(graph);
  const projected = capabilityPaths(retrieval, [{ node: visa, selected: true }, { node: amex, selected: false }]);
  expect(projected.examples).toEqual([
    { id: "n1", file: visa.file, line: 8, label: "Settle Visa", selected: true },
    { id: "n2", file: amex.file, line: 9, label: "Settle Amex", selected: false },
  ]);
  expect(projected.unresolved).toEqual([{ node: "n4", reason: "missing-step", count: 0 }]);
  expect(projected.nodes.map(({ file, line }) => [file, line])).toContainEqual(["features/steps/settlement.ts", 4]);
  expect(projected.nodes.map(({ file, line }) => [file, line])).toContainEqual(["settlement.ts", 3]);
  const bounded = capabilityPaths(retrieval, [{ node: visa, selected: true }], 2, 1);
  expect(bounded.nodes).toHaveLength(2);
  expect(bounded.omittedEdges).toBe(1);
  expect(() => capabilityPaths(retrieval, [{ node: visa, selected: true }, { node: amex, selected: false }], 1))
    .toThrow(/Too many matching/u);
  const shared = new FrameworkRetrieval({ ...graph, edges: [...graph.edges, { from: "amex-step", to: "registration" }] });
  const pathsWithShared = capabilityPaths(shared, [{ node: { ...visa, title: "" }, selected: true }, { node: amex, selected: false }]);
  expect(pathsWithShared.examples[0]?.label).toBe("Example");
  expect(pathsWithShared.nodes.filter(({ file }) => file === "features/steps/settlement.ts")).toHaveLength(1);
  const mislinked = new FrameworkRetrieval({ ...graph, nodes: [...graph.nodes,
    { id: "other-step", type: "Step definition", title: "I settle via a different project", file: "different.ts", line: 1 }],
  edges: [...graph.edges, { from: "visa-step", to: "other-step" }] });
  expect(capabilityPaths(mislinked, [{ node: visa, selected: true }]).unresolved).toMatchObject([{ reason: "ambiguous-step", count: 2 }]);
  const recordings = [
    artifact(), artifact(date, { branch: "other" }), artifact(date, { root: path.join(root, "other") }),
    artifact(date, { source: { ...source, graphFingerprint: "f".repeat(64) } }), artifact(date - 86_400_000),
    artifact(date, { source: { ...source, revision: "1".repeat(40) } }),
  ];
  const runtime = capabilityObservations(recordings, root, pin, projected.examples, dates);
  expect(runtime.observations).toHaveLength(1);
  expect(runtime.observations[0]?.attempt.locations.map(({ kind, line }) => [kind, line])).toEqual([["step", 11], ["assertion", 12]]);
  const snapshot = readCapabilitySnapshot({ schemaVersion: 1, kind: "impact-capability", pin, filter: "settle", dates,
    examples: projected.examples, nodes: projected.nodes, edges: projected.edges, unresolved: projected.unresolved,
    omittedEdges: projected.omittedEdges, ...runtime });
  expect(capabilityPreview(snapshot)).toMatchObject({ complete: false, exampleCount: 2, selectedCount: 1, unresolvedCount: 1 });
  expect(capabilityPreview({ ...snapshot, unresolved: [] }).complete).toBe(false);
  const wrongRows = capabilityObservations(recordings, root, pin, projected.examples.slice(1), dates);
  expect(wrongRows.observations).toHaveLength(0);
  const captured = artifact();
  const altered = artifact(date, { runtime: { ...captured.impact!.runtime!, environment: "checkout=/home/other" } });
  const enough = capabilityObservations([altered, ...Array.from({ length: 129 }, (_, index) => ({ ...captured, id: `run-${index}` }))],
    root, pin, projected.examples, dates);
  expect(enough.observations).toHaveLength(128);
  expect(enough.omittedObservations).toBe(2);
});

it("exports the reviewed set and reopens only a validated portable read-only snapshot", async () => {
  const known = withKnowledgeRule(emptyKnowledge(scope), rule);
  const saved = await publishKnowledge(root, known, "", signal);
  const explore = { type: "capability-explore", instance: "capability", folder: 0, scope, criterion: rule.criterion, version: 1 } as const;
  await expect(approvedCapability(root, explore, "stale", signal)).rejects.toThrow(/changed/u);
  const approved = await approvedCapability(root, explore, saved.current.token, signal);
  const live = new LiveCapabilityReview(root, approved, review(), graph, [visa, amex]);
  const observe = [artifact()];
  expect(live.inspect(0, dates, observe)?.observations).toHaveLength(1);
  expect(live.source(0, "n4")).toMatchObject({ file: "settlement.ts", line: 3 });
  expect(live.source(1, "n4")).toBeUndefined();
  expect(live.preview({ ...baseAction, type: "capability-preview" }, observe)).toMatchObject({
    exampleCount: 1, selectedCount: 1, nodeCount: 4, edgeCount: 3, observationCount: 1, complete: true,
  });
  const action = { ...baseAction, type: "capability-export", path: "visa.json" } as const;
  await expect(live.export({ ...action, filter: "Amex" }, () => observe, signal, async () => {})).rejects.toThrow(/Preview/u);
  await expect(live.export({ ...action, path: "capabilities.json" }, () => observe, signal, async () => {})).rejects.toThrow(/new file/u);
  await expect(live.export(action, () => [], signal, async () => {})).rejects.toThrow(/Preview/u);
  await expect(fs.stat(path.join(root, "visa.json"))).rejects.toThrow();
  await live.export(action, () => observe, signal, async () => {});
  const snapshot = readCapabilitySnapshot(await readWorkspaceJson(root, "visa.json", capabilityFileBytes, signal));
  expect(snapshot.examples).toEqual([{ id: "n1", file: "settlement.feature", line: 8, label: "Settle Visa", selected: true }]);
  expect(snapshot).toMatchObject({ pin: { ...pin, story: "SHOP-143" }, filter: "visa", dates,
    observations: [{ attempt: { file: "settlement.feature", line: 8 } }] });
  expect(JSON.stringify(snapshot)).not.toContain(root);
  expect(() => readCapabilitySnapshot({ ...snapshot, edges: [{ from: "n1", to: "n999" }] })).toThrow();
  expect(() => readCapabilitySnapshot({ ...snapshot, edges: [{ from: "n1", to: "n4" }] })).toThrow();
  expect(() => readCapabilitySnapshot({ ...snapshot, observations: [...snapshot.observations, ...snapshot.observations] })).toThrow();
  const dangling = { ...snapshot, nodes: snapshot.nodes.slice(0, 2), edges: snapshot.edges.slice(0, 1) };
  expect(() => readCapabilitySnapshot(dangling)).toThrow();
  expect(() => readCapabilitySnapshot({ ...dangling,
    unresolved: [{ node: "n2", reason: ["missing-step"], count: 0 }] })).toThrow();
  expect(readCapabilitySnapshot({ ...dangling, omittedEdges: 1, unresolved: [{ node: "n2", reason: "omitted-path", count: 1 }] }))
    .toMatchObject({ omittedEdges: 1 });
  expect(() => readCapabilitySnapshot({ ...snapshot, pin: { ...snapshot.pin, story: "SHOP-200" } })).toThrow();
  expect(() => readCapabilitySnapshot({ ...snapshot, observations: [{ ...snapshot.observations[0], recordedAt: Number.MAX_SAFE_INTEGER }] })).toThrow();
  expect(() => readCapabilitySnapshot({ ...snapshot, filter: "file:///private/work" })).toThrow();
  const extraRoot = { id: "n5", type: "Scenario", file: "outside.feature", line: 10, label: "Outside" };
  for (const input of [
    null,
    { ...snapshot, nodes: [...snapshot.nodes, extraRoot] },
    { ...snapshot, examples: [{ ...snapshot.examples[0], selected: "yes" }] },
    { ...snapshot, examples: [{ ...snapshot.examples[0], id: "n4" }] },
    { ...snapshot, examples: [{ ...snapshot.examples[0], id: "n999" }] },
    { ...snapshot, observations: [{ ...snapshot.observations[0], attempt: { ...snapshot.observations[0]?.attempt, line: 9 } }] },
    { ...snapshot, unresolved: [null] },
    { ...snapshot, unresolved: [{ node: 3, reason: "unresolved-call", count: 1 }] },
    { ...snapshot, unresolved: [{ node: "n999", reason: "unresolved-call", count: 1 }] },
    { ...snapshot, unresolved: [{ node: "n3", reason: "missing-step", count: 0 }] },
    { ...snapshot, unresolved: [{ node: "n2", reason: "ambiguous-step", count: 1 }] },
    { ...snapshot, unresolved: [{ node: "n2", reason: "omitted-path", count: 2 }], omittedEdges: 2 },
    { ...snapshot, unresolved: [
      { node: "n3", reason: "unresolved-call", count: 1 }, { node: "n3", reason: "unresolved-call", count: 2 },
    ] },
  ]) {expect(() => readCapabilitySnapshot(input)).toThrow();}
});

it("validates UTC dates, bounded requests, and removes nested absolute paths and query values", () => {
  expect(validCapabilityDates({ from: "2026-02-30" })).toBe(false);
  expect(validCapabilityDates({ from: "2026-12-30", to: "2026-12-29" })).toBe(false);
  expect(validCapabilityDates(dates)).toBe(true);
  expect(withinCapabilityDates(Date.parse("2026-12-30T00:00:00Z"), dates)).toBe(false);
  expect(withinCapabilityDates(Date.parse("2026-12-29T23:59:59Z"), dates)).toBe(true);
  const text = capabilityText("local[/Users/alice/checkout] or build@C:\\Users\\alice\\project linked with ?value=secret");
  for (const hidden of ["alice", "checkout", "secret"]) {expect(text).not.toContain(hidden);}
  for (const query of ['Given I set the password to "NOT_REAL_graph55"', 'Given I open "search?params[pin]=NOT_REAL_graph57"']) {
    expect(capabilityText(query)).not.toContain("NOT_REAL");
  }
  expect(isCapabilityAction({ ...baseAction, type: "capability-preview" }, validKnowledgeScope)).toBe(true);
  expect(isCapabilityAction({ ...baseAction, type: "capability-preview", indexes: [2, 2] }, validKnowledgeScope)).toBe(false);
  expect(isCapabilityAction({ ...baseAction, type: "capability-export" }, validKnowledgeScope)).toBe(false);
});

it("keeps non-sensitive step wording and source lines while masking quoted and truncated values in portable paths", async () => {
  const sourceLabels = [
    ['Given the password is "NOT_REAL_LONG_' + "x".repeat(292) + '"', "[sensitive label]"],
    ['Given the "password" field contains "NOT_REAL_PASSWORD"', "[sensitive label]"],
    ['When I enter "NOT_REAL_PW" in the password field', "[sensitive label]"],
    ['Given I settle "Visa"', "Given I settle [redacted]"],
    ['Given I archive transfer "NOT_REAL_LONG_' + "x".repeat(292) + '"', "Given I archive transfer [redacted]"],
    ["Given I don't settle the same card twice", "Given I don't settle the same card twice"],
    ['When I enter "NOT_REAL_CUST"', "When I enter [redacted]", "literal"],
    ['Given I enter "NOT_REAL_OTHER"', "Given I enter [redacted]", "parameter"],
  ] as const;
  const steps = sourceLabels.map(([title], index) => ({
    id: `label-${index}`, type: "Step" as const, title: frameworkMapLabel(title), file: "password/settlement.feature", line: index + 1,
  }));
  expect(steps[0]?.title).toContain("NOT_REAL_LONG_");
  expect(steps[0]?.title.endsWith('"')).toBe(false);
  const registrations = [
    { id: "literal", type: "Step definition", title: frameworkMapLabel('I enter "NOT_REAL_CUST"'), file: "steps.ts", line: 4 },
    { id: "parameter", type: "Step definition", title: "I enter {string}", file: "steps.ts", line: 8 },
  ] as const;
  const linked = { ...graph, nodes: [...graph.nodes, ...steps, ...registrations], edges: [...graph.edges, ...steps.flatMap(({ id }, index) => [
    { from: visa.id, to: id }, { from: id, to: sourceLabels[index]?.[2] ?? "registration" },
  ])] };
  const live = new LiveCapabilityReview(root, { scope, rule, knowledgeVersion: 1, token: "approved" }, review(), linked, [visa, amex]);
  const inspected = live.inspect(0, dates, []);
  expect(inspected?.nodes.filter(node => node.file === steps[0]?.file).map(({ label, line }) => [label, line]))
    .toEqual(sourceLabels.map(([, label], index) => [label, index + 1]));
  live.preview({ ...baseAction, type: "capability-preview" }, []);
  await live.export({ ...baseAction, type: "capability-export", path: "labels.json" }, () => [], signal, async () => {});
  const snapshot = readCapabilitySnapshot(await readWorkspaceJson(root, "labels.json", capabilityFileBytes, signal));
  expect(snapshot.nodes).toContainEqual(expect.objectContaining({ file: "password/settlement.feature", line: 4, label: "Given I settle [redacted]" }));
  expect(snapshot.nodes.filter(node => node.file === "steps.ts").map(({ label, line }) => [label, line]))
    .toEqual([["I enter [redacted]", 4], ["I enter {string}", 8]]);
  expect(JSON.stringify(snapshot)).not.toContain("NOT_REAL");
  const nodes = snapshot.nodes.map(node => node.label === "Given I settle [redacted]" ? { ...node, label: 'Given I settle "Visa"' } : node);
  expect(() => readCapabilitySnapshot({ ...snapshot, nodes })).toThrow();
});

it("omits invalid optional evidence before applying dates without losing the verified path", () => {
  const live = new LiveCapabilityReview(root, { scope, rule, knowledgeVersion: 1, token: "approved" }, review(), graph, [visa, amex]);
  const artifacts = [artifact(), artifact(Number.MAX_SAFE_INTEGER), { ...artifact(), id: "file:///Users/alice/run" }, artifact(date - 86_400_000)];
  expect(live.inspect(0, dates, artifacts)).toMatchObject({ nodes: expect.arrayContaining([
    expect.objectContaining({ label: "settle", file: "settlement.ts", line: 3 }),
  ]), omittedObservations: 2, observations: [{ runId: "settlement-run" }] });
  expect(live.preview({ ...baseAction, type: "capability-preview" }, artifacts))
    .toMatchObject({ omittedObservations: 2, observationCount: 1, complete: false });
});

it("routes live inspection, source jumps, preview and export and requires an inspected node", async () => {
  const live = new LiveCapabilityReview(root, { scope, rule, knowledgeVersion: 1, token: "approved" }, review(), graph, [visa, amex]);
  const open = vi.fn(async () => {});
  const verified = vi.fn(async () => ({ sources: new Map() }) as FrameworkScan);
  const results = () => [artifact()];
  const active = { instance: "capability", revision: 1 } as const;
  const inspect = { ...active, type: "capability-inspect", index: 0, dates } as const;
  const sourceAction = { ...active, type: "capability-source", index: 0, node: "n4" } as const;
  const preview = { ...baseAction, type: "capability-preview" } as const;
  const write = { ...baseAction, type: "capability-export", path: "settlement.json" } as const;
  const operate = (action: typeof inspect | typeof sourceAction | typeof preview | typeof write, scan = verified) =>
    serveLiveCapability(live, action, scan, results, open, signal);
  expect(await operate(sourceAction)).toBeUndefined();
  expect(open).not.toHaveBeenCalled();
  expect(await operate(inspect)).toMatchObject({ type: "capability-path", index: 0, path: { observations: [{ runId: "settlement-run" }] } });
  expect(await operate(sourceAction)).toBeUndefined();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ file: "settlement.ts", line: 3 }));
  expect(live.inspect(50, dates, results())).toBeUndefined();
  expect(live.source(0, "n4")).toBeUndefined();
  expect(await operate(preview)).toMatchObject({ type: "capability-preview", preview: { exampleCount: 1 } });
  expect(await serveLiveCapability(live, { ...write, path: "graph.json" }, verified, results, open, signal))
    .toMatchObject({ type: "capability-exported", message: expect.stringContaining("new file") });
  expect(await operate(write)).toMatchObject({ type: "capability-exported", message: expect.stringContaining("Exported") });
  const reopen = { ...active, type: "capability-reopen", folder: 0, path: "settlement.json" } as const;
  expect(await reopenCapability(root, reopen, signal)).toMatchObject({ type: "capability-reopened", snapshot: { filter: "visa" } });
  expect(await reopenCapability(root, { ...reopen, path: "missing.json" }, signal)).toMatchObject({
    type: "capability-reopened", message: expect.stringContaining("unreadable"),
  });

  const failed = vi.fn(async () => {throw new Error("Source files could not be opened.");});
  expect(await operate(inspect, failed)).toMatchObject({ type: "capability-path", path: undefined, message: "Source files could not be opened." });
  expect(await operate(preview, failed)).toMatchObject({ type: "capability-preview", message: "Source files could not be opened." });
  expect(await operate(write, failed)).toMatchObject({ type: "capability-exported", message: "Source files could not be opened." });
  await expect(operate(preview, vi.fn(async () => {throw new ImpactCheckoutError("Source changed.");}))).rejects.toThrow("Source changed.");
  expect(() => live.preview({ ...preview, indexes: [500] }, [])).toThrow(/Preview/u);
  expect(() => live.preview({ ...preview, filter: "local[/Users/alice/checkout]" }, [])).toThrow(/private values/u);
});

it("uses the exact verified source line and rejects changed, dirty, unavailable and canceled source", async () => {
  const file = "settlement.ts";
  const contents = ["first", "second", "third", ""].join("\n");
  const filename = path.join(root, file);
  await fs.writeFile(filename, contents);
  const version = sourceFileVersion(filename);
  if (!version) {throw new Error("Could not version capability source.");}
  const change = { ...review(), versions: new Map([[file, version]]) };
  const folder = { uri: vscode.Uri.file(root), name: "Checkout", index: 0 };
  const range = new vscode.Range(2, 0, 2, 5);
  const doc = { isDirty: false, lineCount: 4, getText: () => contents, lineAt: vi.fn(() => ({ range })) } as unknown as vscode.TextDocument;
  const open = vi.spyOn(vscode.workspace, "openTextDocument").mockImplementation(() => Promise.resolve(doc));
  const show = vi.spyOn(vscode.window, "showTextDocument").mockImplementation(() => Promise.resolve({} as vscode.TextEditor));
  const verified = async () => ({ sources: new Map([[file, { text: contents }]]) }) as FrameworkScan;
  await openVerifiedImpactLocation(folder, change, { file, line: 3 }, verified, () => true, signal);
  expect(doc.lineAt).toHaveBeenCalledWith(2);
  expect(show).toHaveBeenCalledWith(doc, { viewColumn: vscode.ViewColumn.Beside, selection: range });
  show.mockClear();
  await openVerifiedImpactLocation(folder, change, { file, line: 3 }, verified, () => false, signal);
  expect(show).not.toHaveBeenCalled();
  await expect(openVerifiedImpactLocation(folder, change, { file, line: 3 }, async () => ({ sources: new Map() }) as FrameworkScan,
    () => true, signal)).rejects.toThrow(/changed/u);
  open.mockImplementation(() => Promise.resolve({ ...doc, isDirty: true }));
  await expect(openVerifiedImpactLocation(folder, change, { file, line: 3 }, verified, () => true, signal)).rejects.toThrow(/changed/u);
  open.mockImplementation(() => Promise.resolve(doc));
  await expect(openVerifiedImpactLocation(folder, change, { file, line: 10 }, verified, () => true, signal)).rejects.toThrow(/changed/u);
  const abort = new AbortController();
  await expect(openVerifiedImpactLocation(folder, change, { file, line: 3 }, async () => {
    abort.abort();
    return verified();
  }, () => true, abort.signal)).rejects.toThrow();
  await fs.writeFile(filename, "changed");
  await expect(openVerifiedImpactLocation(folder, change, { file, line: 3 }, verified, () => true, signal)).rejects.toThrow(/changed/u);
  expect(show).not.toHaveBeenCalled();
});

it("validates every capability action and rejects unsupported arguments", () => {
  const local = { instance: "capability", folder: 0 } as const;
  const active = { instance: "capability", revision: 1 } as const;
  const approved = { ...local, type: "capability-explore", scope, criterion: rule.criterion, version: 1 } as const;
  const actions = [
    approved,
    { ...local, type: "capability-reopen", path: "settlement.json" },
    { ...active, type: "capability-inspect", index: 3, dates: {} },
    { ...active, type: "capability-source", index: 3, node: "n4" },
    { ...baseAction, type: "capability-preview" },
    { ...baseAction, type: "capability-export", path: "capability.json" },
  ] satisfies CapabilityAction[];
  for (const action of actions) {
    expect(isCapabilityAction(action, validKnowledgeScope)).toBe(true);
    expect(isCapabilityAction({ ...action, unexpected: true }, validKnowledgeScope)).toBe(false);
  }
  for (const invalid of [
    { ...approved, version: 0 }, { ...approved, scope: {} }, { ...approved, folder: -1 }, { ...approved, criterion: "" },
    { ...active, type: "capability-inspect", index: NaN, dates }, { ...active, type: "capability-source", index: 0, node: "" },
    { ...baseAction, type: "capability-preview", filter: "x".repeat(300) },
    { ...baseAction, type: "capability-preview", indexes: [0, -1] },
    { type: "unknown", instance: "capability", revision: 1 }, { type: "capability-path", revision: "1" },
  ]) {expect(isCapabilityAction(invalid, validKnowledgeScope)).toBe(false);}
  expect(validCapabilityDates(null)).toBe(false);
  expect(validCapabilityDates({ from: 123 })).toBe(false);
  expect(validCapabilityDates({ to: "02-01" })).toBe(false);
});
