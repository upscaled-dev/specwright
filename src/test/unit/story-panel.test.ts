import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { RE2JS } from "re2js";
import type { DefectRun } from "../../defects/defect-history";
import { retainImpactAnalysis, type ImpactRunReview, type ImpactStoryScope } from "../../impact-analysis/run-review";
import { storyCatalog } from "../../stories/story-catalog";
import { StoryPanel } from "../../stories/story-panel";
import { StoryBrowser } from "../../stories/story-browser";
import { renderStoryDocument } from "../../stories/story-document";
import { isStoryAction, type StoryView, type StoryAction } from "../../webview/story-protocol";
import { sourceFileVersion } from "../../traceability/file-version";
import { nodeEvidenceFs } from "../../traceability/evidence-resolution";
import { buildTraceabilitySnapshot } from "../../traceability/traceability-model";
import { resolveBatchSelection } from "../../traceability/batch-selection";
import type { BatchSelection, PreflightDecision, RemoteMetadataSnapshot, RunArtifact } from "../../traceability/contracts";
import { ArtifactBuilder, RunArtifactStore, scopeArtifactDetails, type ArtifactCaptureTarget } from "../../traceability/run-artifact-store";
import { normalizePath, outlineRef, scenarioRefFromScenario, type ScenarioRef } from "../../traceability/scenario-ref";
import { EXECUTION_LIMITS } from "../../core/execution-limits";
import { startExecution } from "../../core/run-contracts";
import type { TestExecutor } from "../../core/test-executor";
import { withExecutionClientContext } from "../../ui/execution-client-context";
import { executionTargets } from "../../commands/run-publish-selection";
import { invocationsAfterExclusions } from "../../traceability/preflight-flow";
import { runnableRuns } from "../../traceability/publish-flow";
import { Logger } from "../../utils/logger";
import { JIRA_SITE_KEY } from "../../defects/jira-connection-setup";
import jiraSpw46 from "./fixtures/jira-spw-46.json";
import { captureHandlers, makeContext, memento, writeTempFeature } from "./helpers/command-manager-harness";
import { applyWsEdit, type EditEntry } from "./helpers/workspace-edit";
import { FakeTestController } from "./helpers/fake-test-controller";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));

const feature = `Feature: Payments
  @REQ_SHOP-142 @AC_SHOP-142_CARD @TEST_SHOP-6
  Scenario Outline: Authorize <method>
    Given a "<method>"
    Examples:
      | method |
      | Visa |
      | Amex |
  @REQ_SHOP-143
  Scenario: Receipt
    Given payment
`;

const splitFeature = `Feature: Payments
  @REQ_SHOP-142 @TEST_SHOP-6
  Scenario Outline: Authorize <method>
    Given a "<method>"
    Examples: common
      | method |
      | Visa |
    @TEST_SHOP-7
    Examples: separate
      | method |
      | Amex |
  @REQ_SHOP-142
  Scenario: Receipt
    Given payment
`;

const windowStub = vscode.window as unknown as {
  __resetWebviewPanels(): void;
  __webviewPanels: Array<{ __revealCount: number; webview: { __posted: StoryView[] }; __receive(value: unknown): Promise<void> }>;
};
const artifacts: RunArtifact[] = [];
const directories: string[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => {resolve = accept;});
  return { promise, resolve };
}

afterEach(() => {
  windowStub.__resetWebviewPanels();
  for (const dir of directories.splice(0)) {fs.rmSync(dir, { recursive: true, force: true });}
  artifacts.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(options: {
  xray?: boolean; site?: string; error?: boolean; additionalFeatures?: string[]; file?: string; content?: string;
  runStore?: RunArtifactStore; sparseProvider?: boolean;
  openSavedImpact?: (scope: ImpactStoryScope) => void;
} = {}) {
  const content = options.content ?? feature;
  const file = options.file ?? writeTempFeature(content);
  if (!options.file) {directories.push(path.dirname(file));}
  const files = [file, ...(options.additionalFeatures ?? []).map(relative => {
    const source = path.join(path.dirname(file), relative);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, content);
    return source;
  })];
  const change = new vscode.EventEmitter<void>();
  const reset = new vscode.EventEmitter<void>();
  const shared = makeContext();
  const site = "fixture.atlassian.net";
  vi.spyOn(shared.config, "xraySiteUrl", "get").mockReturnValue(site);
  shared.runArtifactStore = options.runStore ?? {
    list: () => artifacts, onDidChange: change.event, coverageGapAfter: () => undefined,
  } as typeof shared.runArtifactStore;
  const state = memento();
  await state.update(JIRA_SITE_KEY, options.site ?? site);
  const parsed = shared.featureParser.parseFeatureContent(content)!.scenarios.sort((a, b) => a.lineNumber - b.lineNumber);
  const cases = files.flatMap(filePath => parsed.map(s => ({ ...s, filePath })));
  const controller = new FakeTestController();
  const group = controller.createTestItem("group", "Cards");
  controller.items.add(group);
  const items = cases.map(s => controller.createTestItem(`${s.filePath}:${s.lineNumber}`, s.name, vscode.Uri.file(s.filePath)));
  items.forEach(item => group.children.add(item));
  controller.items.add(items[0]!);
  controller.items.add(controller.createTestItem("unmapped", "Ignore"));
  const version = sourceFileVersion(file)!;
  const versions = new Map(files.map(source => [source, source === file ? version : sourceFileVersion(source)!]));
  const testIdToScenarioMap = new Map(items.map((item, index) => {
    const scenario = cases[index]!;
    return [item.id, options.sparseProvider ? { ...scenario, steps: [], gherkin: undefined } : scenario];
  }));
  const sourceVersionFor = vi.fn((item: (typeof items)[number]) => versions.get(item.uri!.fsPath));
  const runHandler = vi.fn();
  const discovery = new vscode.EventEmitter<void>();
  const overviewSnapshot = vi.fn().mockResolvedValue({});
  if (options.error) {overviewSnapshot.mockRejectedValueOnce(new Error());}
  const metadata: RemoteMetadataSnapshot = { syncedAt: 12, stale: false, errors: [], fetchedScopes: [],
    completeProjects: ["SHOP"], catalogueProjects: ["SHOP"], verifiedAbsentKeys: [],
    tests: new Map([["SHOP-6", { key: "SHOP-6", coverageKeys: ["SHOP-777"] }]]) };
  const snapshot = buildTraceabilitySnapshot([{ filePath: file, scenarios: cases }], {}, shared.traceabilityAdapter.keyGrammar, metadata);
  const getJiraCredentials = vi.fn().mockResolvedValue({ email: "tester@example.invalid", token: "dummy" });
  const getSnapshot = vi.fn(() => snapshot);
  const getMetadata = vi.fn(() => metadata);
  const refreshExternalRunSource = vi.fn();
  const defects: DefectRun[] = [];
  const panel = new StoryPanel({
    context: { extensionUri: shared.extensionUri, workspaceState: state }, shared, controller,
    provider: {
      overviewSnapshot, refreshExternalRunSource, onDidChangeDiscovery: discovery.event, sourceVersionFor,
      testIdToScenarioMap,
      registeredRunProfiles: [{ kind: vscode.TestRunProfileKind.Run, label: "Run", runHandler }],
    },
    traceability: {
      traceabilityPanelActive: !!options.xray, getSnapshot,
      getActiveAdapter: () => ({ metadata: { snapshot: getMetadata } }), onDidChangeSnapshot: reset.event,
    },
    defects: { onDidChangeRunEvidence: change.event, list: () => defects },
    credentials: { getJiraCredentials, onDidChange: reset.event },
    openSavedImpact: options.openSavedImpact,
  } as unknown as ConstructorParameters<typeof StoryPanel>[0]);
  await panel.open("stories");
  const host = windowStub.__webviewPanels.at(-1)!;
  const view = () => host.webview.__posted.at(-1)!;
  await vi.waitFor(() => expect(view().busy).toBe(false));
  const send = async (action: StoryAction) => {
    await host.__receive({ revision: view().revision, ...action });
    return view();
  };
  const story = (key = "SHOP-142", criterion = "") => send({ type: "story", key, criterion });
  const detail = () => {
    const data = view();
    if (data.view !== "detail") {throw new Error("Expected a story");}
    return data;
  };
  return { defects, overviewSnapshot, refreshExternalRunSource, send, story, view, detail, change, reset, discovery, host, metadata, items, file, panel, shared,
    getSnapshot, getMetadata, getJiraCredentials, state, version, runHandler, cases, versions, testIdToScenarioMap, sourceVersionFor };
}

function passedScenarios(h: Awaited<ReturnType<typeof open>>, cases = h.cases, selection: BatchSelection = { kind: "suite" }) {
  const builder = new ArtifactBuilder(selection, scenario => ({ scenario, testKey: "SHOP-6" }));
  builder.addShard({ workingDir: path.dirname(h.file), command: "run", success: true, exitCode: 0,
    fileVersions: new Map([...h.versions].map(([file, version]) => [normalizePath(file), version])),
    details: cases.map(s => ({ featurePath: s.filePath, lineNumber: s.lineNumber, scenarioName: s.name,
      ...(s.isScenarioOutline ? { outlineName: s.outlineName } : {}), status: "passed" })) });
  return { ...builder.seal("complete"), startedAt: Date.now() + 1000 };
}

function recordPassedScenarios(h: Awaited<ReturnType<typeof open>>): void {
  artifacts.push(passedScenarios(h));
  h.change.fire();
}

function scopedRunGateway(h: Awaited<ReturnType<typeof open>>, store: RunArtifactStore, mappedScenarios: readonly ScenarioRef[]) {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
  return makeContext({ runArtifactStore: store, mappedScenarios, featureParser: h.shared.featureParser,
    testExecutor: {
      registerArtifactSink: () => ({ dispose: () => undefined }),
      runScenarioWithOutput: async ({ artifactBatch }: { artifactBatch: number }, target: ArtifactCaptureTarget) => {
        const workingDir = path.dirname(h.file);
        const details = scopeArtifactDetails(h.cases.map(s => ({ featurePath: s.filePath, lineNumber: s.lineNumber,
          scenarioName: s.name, ...(s.isScenarioOutline ? { outlineName: s.outlineName } : {}), status: "failed" })), target, workingDir);
        store.contributeShard(artifactBatch, { workingDir, command: "run", success: false, exitCode: 1,
          fileVersions: new Map([[normalizePath(h.file), h.version]]), details, invocation: target.scenario });
        return { success: false, output: "", duration: 1, scenarioDetails: details };
      },
    } as unknown as TestExecutor,
  }).executionGateway;
}

async function mountStoryPanel(h: Awaited<ReturnType<typeof open>>) {
  const bundle = await browserClientCode("story-explorer");
  const webview = { asWebviewUri: (resource: vscode.Uri) => resource } as vscode.Webview;
  const dom = new JSDOM(renderStoryDocument(webview, h.shared.extensionUri!), { runScripts: "outside-only" });
  const posted: unknown[] = [];
  Object.defineProperty(dom.window, "acquireVsCodeApi", {
    value: () => ({ postMessage: (message: unknown) => posted.push(message) }),
  });
  dom.window.eval(bundle);
  const { document } = dom.window;
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
  const show = (): void => {
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: h.view() }));
  };
  const queue = (input: () => void) => {
    const before = posted.length;
    input();
    expect(posted).toHaveLength(before + 1);
    const message = posted.at(-1);
    return async (): Promise<void> => {
      await h.host.__receive(message);
      show();
    };
  };
  const act = (input: () => void): Promise<void> => queue(input)();
  const click = (selector: string) => act(() => find(selector).click());
  const queueClick = (selector: string) => queue(() => find(selector).click());
  const select = (selector: string, value: string) => act(() => {
    const dropdown = find<HTMLSelectElement>(selector);
    dropdown.value = value;
    dropdown.dispatchEvent(new dom.window.Event("change"));
  });
  const search = (value: string) => act(() => {
    const query = find<HTMLInputElement>("#query");
    query.value = value;
    query.dispatchEvent(new dom.window.Event("input"));
  });
  const fill = (selector: string, value: string): void => {
    const field = find<HTMLInputElement>(selector);
    field.value = value;
    field.dispatchEvent(new dom.window.Event("input"));
  };
  const editIds = async (fields: readonly [selector: string, value: string][]): Promise<void> => {
    const before = posted.length;
    for (const [selector, value] of fields) {
      fill(selector, value);
    }
    expect(posted).toHaveLength(before + fields.length);
    for (const message of posted.slice(before)) {
      await h.host.__receive(message);
      show();
    }
  };
  const ready = async (): Promise<void> => {
    expect(posted[0]).toEqual({ type: "ready" });
    const before = h.host.webview.__posted.length;
    await h.host.__receive(posted[0]);
    expect(h.host.webview.__posted).toHaveLength(before + 1);
    show();
  };
  const submitPattern = () => act(() => {
    const input = find("#title-pattern");
    for (const key of ["Tab", "Enter"]) {input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key }));}
  });
  return { click, queueClick, select, search, fill, editIds, ready, find, show, document, submitPattern, close: () => dom.window.close() };
}

describe("Story Explorer", () => {
  it("drops stale related stories and leaves a reloaded title unassigned after it changes", async () => {
    const h = await open();
    const transport = vi.fn(async (url: string) => Response.json({
      key: /SHOP-\d+/u.exec(url)?.[0], fields: { summary: "Receipts", description: "Scenario: Deliver receipt" },
    }));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-143"]');
      await page.click("#jira");
      transport.mockResolvedValueOnce(Response.json({ key: "SHOP-143", fields: {} }));
      await page.click("#jira");
      expect(page.find("#jira-notice").textContent).toContain("stale");
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      page.fill("#title-pattern", "^Scenario: (?<title>.+)$");
      await page.submitPattern();
      await page.editIds([["#pattern-preview input", "SEND"]]);
      await page.click("#apply-pattern");
      expect(page.find("#criterion").textContent).toContain("Deliver receipt");
      await page.click("#preview-pattern");
      await page.editIds([["#pattern-preview input", "MAIL"]]);
      await page.click("#apply-pattern");
      expect(page.find("#criterion option[value='AC-MAIL']").textContent).toContain("Deliver receipt");
      transport.mockResolvedValueOnce(Response.json({ key: "SHOP-142", fields: { summary: "Receipts", description: "Scenario: Revoke receipt" } }));
      await page.click("#jira");
      await page.click("#preview-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("Needs a stable ID");
      expect(page.find("#criterion").textContent).not.toContain("Revoke receipt");
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-143"]');
      expect(page.find("#title-pattern-editor").hidden).toBe(true);
      expect(page.find("#jira-notice").textContent).not.toContain("stale");
    } finally {page.close();}
  });

  it("opens saved impact runs from the matching story and prevents unrelated story access", async () => {
    const file = writeTempFeature(feature);
    const root = path.dirname(file);
    directories.push(root);
    const sourceBinding = { repositoryId: "a".repeat(64), revision: "b".repeat(40), sourceState: "committed" as const };
    const scenario: ScenarioRef = { filePath: file, line: 7, name: "Authorize <method>", kind: "outline", outlineName: "Authorize <method>" };
    const state = memento();
    const row = { file: path.basename(file), line: 7, label: "Authorize Visa", reason: "Mapped to SHOP-142 AC-CARD" };
    const approval: ImpactRunReview = { root, branch: "payments", selection: { mode: "criterion", target: "@AC_SHOP-142_CARD" },
      revision: { base: "c".repeat(40), head: sourceBinding.revision }, source: { repositoryId: sourceBinding.repositoryId,
        revision: sourceBinding.revision, graphFingerprint: "d".repeat(64) }, rows: [row] };
    const analysis = retainImpactAnalysis(approval, [{ ...row, kind: "direct" }], []);
    expect(analysis).toBeDefined();
    await state.update("specwright.runArtifacts", [{ id: "approved-visa", createdAt: 123, state: "complete", preflight: [], shards: [],
      selection: { kind: "scenario", scenario }, results: [{ scenario, outcome: "failed", attempts: 1, flaky: false, durationMs: 1,
        evidenceRefs: [], sourceBinding, iterations: [{ name: "Authorize Visa", sourceLine: 7, outcome: "failed", attempts: 1,
          durationMs: 1, sourceBinding }] }], impact: { ...approval, analysis } }]);
    const workspaceFolders = vscode.workspace.workspaceFolders;
    Object.assign(vscode.workspace, { workspaceFolders: [{ name: "Payments", index: 0, uri: vscode.Uri.file(root) }] });
    try {
      const openSavedImpact = vi.fn();
      const h = await open({ file, runStore: new RunArtifactStore(state, Logger.create()), openSavedImpact });
      const client = await mountStoryPanel(h);
      try {
        await client.ready();
        await client.click('[aria-label="Open story SHOP-142"]');
        await client.select("#criterion", "AC-CARD");
        expect(client.find("#saved-impact").hidden).toBe(false);
        await client.click("#saved-impact");
        expect(openSavedImpact).toHaveBeenCalledExactlyOnceWith({ key: "SHOP-142", criterion: "AC-CARD" });
        await client.click("#back");
        await client.click('[aria-label="Open story SHOP-143"]');
        expect(client.find("#saved-impact").hidden).toBe(true);
        await h.send({ type: "savedImpact" });
        expect(openSavedImpact).toHaveBeenCalledOnce();
        expect(h.getJiraCredentials).not.toHaveBeenCalled();
      } finally {client.close();}
    } finally {Object.assign(vscode.workspace, { workspaceFolders });}
  });

  it("keeps loaded criteria and approvals after a failed Jira reload, then expires only the changed requirement", async () => {
    const h = await open();
    const details = (requirement: string) => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Card authorization", description: `AC-CARD: ${requirement}\nAC-REFUND: Refund a payment`,
    } });
    const fetchStory = vi.fn(async () => details("Authorize a funded card"));
    vi.stubGlobal("fetch", fetchStory);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.select("#criterion", "AC-CARD");
      expect(page.find("#heading").textContent).toContain("Card authorization");
      expect(page.find<HTMLSelectElement>("#criterion").selectedOptions[0]?.textContent).toContain("Authorize a funded card");
      await page.click('[aria-label^="Review criterion link for Authorize Visa"]');
      await page.click("#review-save");
      recordPassedScenarios(h);
      page.show();
      expect(page.find("#rows").textContent).toMatch(/Authorize Visa.*Passed.*Current/);

      fetchStory.mockResolvedValueOnce(Response.json({ message: "private diagnostic" }, {
        status: 503, headers: { "Retry-After": "120" },
      }));
      await page.click("#jira");
      expect(page.find("#heading").textContent).toContain("Card authorization");
      expect(page.find<HTMLSelectElement>("#criterion").selectedOptions[0]?.textContent).toContain("Authorize a funded card");
      expect(page.find("#rows").textContent).toMatch(/Authorize Visa.*Passed.*Current/);
      expect(page.find("#jira-notice").textContent).toContain("stale");
      expect(page.find("#jira-notice").textContent).not.toContain("private diagnostic");
      expect(page.find("#rows").querySelector('button[aria-label^="Review criterion link"]')).toBeNull();
      await page.click("#back");
      expect(page.find("#rows").textContent).toMatch(/SHOP-142.*Card authorization.*Stale Jira details/);
      await page.click("#coverage");
      expect(page.find("#rows").textContent).toMatch(/Authorize a funded card.*Stale Jira details.*1 current pass/);
      await page.click('[aria-label^="Open SHOP-142, AC-CARD"]');
      await page.click("#jira");
      expect(page.find("#jira-notice").textContent).not.toContain("stale");
      expect(page.find("#rows").textContent).toMatch(/Authorize Visa.*Passed.*Current/);

      fetchStory.mockResolvedValueOnce(details("Authorize after checking the balance"));
      await page.click("#jira");
      expect(page.find<HTMLSelectElement>("#criterion").selectedOptions[0]?.textContent).toContain("checking the balance");
      expect(page.find("#rows").textContent).toMatch(/Authorize Visa.*Passed.*Requirement changed/);
    } finally {
      page.close();
    }
  });

  it("explains a successful Jira load with no matched criteria in detail and the link form", async () => {
    const h = await open();
    vi.spyOn(h.shared.config, "storyCriteriaField", "get").mockReturnValue("customfield_17420");
    vi.spyOn(h.shared.config, "storyCriterionType", "get").mockReturnValue("Acceptance Check");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Card authorization",
      description: "AC-CARD: A criterion in the unconfigured field",
      customfield_17420: "1. Authorize a funded card",
      subtasks: [{ key: "SHOP-221", fields: { issuetype: { name: "Task" }, summary: "Verify card funds" } }],
    } })));
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      expect(page.find("#heading").textContent).toBe("SHOP-142 · Card authorization");
      const guidance = /Jira story loaded.*No explicit criteria matched.*customfield_17420.*AC1: Title.*subtask type.*Story Explorer settings/;
      expect(page.find("#jira-notice").textContent).toMatch(guidance);
      expect(page.find("#jira-notice").textContent).toContain("Kept 1 local mapping with no unique match in Jira.");
      expect(Array.from(page.find<HTMLSelectElement>("#criterion").options, option => option.value)).toEqual(["", "AC-CARD"]);
      expect(page.find("#rows").textContent).toContain("Authorize Visa");

      await page.click("#linkCriterion");
      await page.click("#link-load");
      expect(page.find("#link-hint").textContent).toMatch(guidance);
      expect(page.find("#link-error").hidden).toBe(true);
      expect(page.find("#link-criteria").childElementCount).toBe(0);
    } finally {
      page.close();
    }
  });

  it("suggests and applies Jira regex matches, then refreshes the project cache when the pattern changes or resets", async () => {
    const h = await open();
    const paragraph = (...text: string[]) => ({ type: "paragraph", content: text.map(value => ({ type: "text", text: value })) });
    const transport = vi.fn(async (url: string) => {
      const key = new URL(url).pathname.split("/").at(-1);
      const content = key === "SHOP-142" ? [
        paragraph("Our checkout team prepared this story."), paragraph("[A", "C07] Confirm the seat"),
        paragraph("Given an available seat"), paragraph("[AC08] Send the invoice"), paragraph("AC-CARD: Keep the built-in card check"),
      ] : [paragraph("[AC10] Collect the receipt"), paragraph("Check (MAIL) | Email the receipt")];
      return Response.json({ id: key === "SHOP-142" ? "200" : "201", key, fields: {
        summary: "Authorize purchase", description: { version: 1, type: "doc", content },
      } });
    });
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    const available = () => Array.from(page.find<HTMLSelectElement>("#criterion").options, option => option.value);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      expect(page.find("#title-pattern-editor").hidden).toBe(true);
      await page.click("#jira");
      await page.click("#suggest-pattern");
      const learned = page.find<HTMLInputElement>("#title-pattern").value;
      expect(learned).toContain("(?<id>");
      expect(learned).toContain("(?<title>");
      expect(page.find("#pattern-preview").textContent).toContain("[AC07] Confirm the seat");
      expect(page.find("#pattern-preview").textContent).toContain("AC-7 · Confirm the seat");
      expect(page.find("#pattern-preview").textContent).not.toContain("Our checkout team");
      expect(available()).toEqual(["", "AC-CARD"]);
      await page.click("#apply-pattern");
      expect(page.find("#pattern-notice").textContent).toContain("Title pattern saved");
      expect(page.find("#pattern-scope").textContent).toContain("fixture.atlassian.net · SHOP · description · This workspace");
      expect(available()).toEqual(expect.arrayContaining(["AC-7", "AC-8", "AC-CARD"]));
      expect(transport).toHaveBeenCalledOnce();
      await page.click("#linkCriterion");
      await page.select("#link-scope", "0");
      await page.click('#link-criteria input[value="AC-7"]');
      expect(page.find("#link-preview").textContent).toContain("@AC_SHOP-142_7");
      await page.click("#link-cancel");
      await page.click("#back");

      await page.click('[aria-label="Open story SHOP-143"]');
      await page.click("#jira");
      expect(page.find<HTMLInputElement>("#title-pattern").value).toBe(learned);
      expect(available()).toContain("AC-10");
      const edited = String.raw`^Check \((?<id>[A-Z]+)\) \| (?<title>.+)$`;
      page.fill("#title-pattern", edited);
      expect(page.find<HTMLButtonElement>("#apply-pattern").disabled).toBe(true);
      await page.click("#preview-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("AC-MAIL · Email the receipt");
      expect(available()).toContain("AC-10");
      await page.click("#apply-pattern");
      expect(available()).toContain("AC-MAIL");
      expect(available()).not.toContain("AC-10");

      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-142"]');
      expect(page.find<HTMLInputElement>("#title-pattern").value).toBe(edited);
      expect(available()).toEqual(["", "AC-CARD"]);
      await page.click("#preview-pattern");
      expect(page.find("#pattern-notice").textContent).toContain("No lines matched");
      expect(page.find<HTMLButtonElement>("#reset-pattern").disabled).toBe(false);
      await page.click("#reset-pattern");
      expect(page.find<HTMLInputElement>("#title-pattern").value).toBe("");
      expect(page.find("#pattern-notice").textContent).toContain("reset for this scope");
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-143"]');
      expect(available()).toEqual([""]);
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {page.close();}
  });

  it("keeps title-only matches in preview until unique stable IDs are assigned and saves hashes only", async () => {
    const h = await open();
    const details = { id: "200", key: "SHOP-142", fields: { summary: "Invoice story", description: [
      "Scenario: Confirm the seat", "Scenario: Send the invoice", "Scenario: Repeated title", "Scenario: Repeated title",
    ].join("\n") } };
    const transport = vi.fn(async () => Response.json(details));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      const preview = page.find("#pattern-preview");
      expect(preview.textContent).toContain("Needs a stable ID");
      expect(preview.textContent).toContain("This title repeats");
      expect(preview.querySelectorAll("input")).toHaveLength(2);
      expect(page.find<HTMLButtonElement>("#apply-pattern").disabled).toBe(true);
      const compile = vi.spyOn(RE2JS, "compile");
      await page.editIds([
        ['[aria-label="Stable ID for Confirm the seat"]', "AC-SEAT"],
        ['[aria-label="Stable ID for Send the invoice"]', "AC-INVOICE"],
      ]);
      expect(preview.textContent).toContain("AC-SEAT · Confirm the seat");
      expect(preview.textContent).toContain("AC-INVOICE · Send the invoice");
      expect(compile).not.toHaveBeenCalled();
      await page.click("#apply-pattern");
      const saved = JSON.stringify(h.state.get("storyExplorer.titlePatterns.v1"));
      expect(saved).toMatch(/[a-f\d]{64}/u);
      expect(saved).not.toContain("Confirm the seat");
      expect(saved).not.toContain("Send the invoice");
      await page.click("#jira");
      expect(Array.from(page.find<HTMLSelectElement>("#criterion").options, option => option.value)).toEqual(
        expect.arrayContaining(["AC-SEAT", "AC-INVOICE"]));
      expect(page.find("#criterion").textContent).not.toContain("Repeated title");
      expect(page.find("#pattern-notice").textContent).toContain("removes its previous title-only assignments");
    } finally {page.close();}
  });

  it.each([
    ["missing title capture", "^(?<id>[0-9]+): .+$", "named title capture"],
    ["unsupported backreference", String.raw`^(?<title>.+) \1$`, "Backreferences and lookaround are unsupported"],
    ["large counted repetitions", "^(?<title>(a{20}){20})$", "too many counted repetitions"],
  ])("rejects a pattern with %s without changing Jira criteria", async (_, regex, guidance) => {
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
      summary: "Purchase story", description: "AC1: Confirm the seat",
    } })));
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      page.fill("#title-pattern", regex);
      await page.click("#preview-pattern");
      expect(page.find("#pattern-notice").textContent).toContain(guidance);
      expect(page.find<HTMLButtonElement>("#apply-pattern").disabled).toBe(true);
      expect(page.find("#criterion").textContent).toContain("Confirm the seat");
      expect(h.state.get("storyExplorer.titlePatterns.v1")).toBeUndefined();
    } finally {page.close();}
  });

  it("preserves later typing when a Jira pattern response arrives", async () => {
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
      summary: "Purchase story", description: "[AC07] Confirm the seat\n[AC08] Send the invoice",
    } })));
    const page = await mountStoryPanel(h);
    const field = page.find<HTMLInputElement>("#title-pattern");
    const apply = page.find<HTMLButtonElement>("#apply-pattern");
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      const suggested = field.value;
      expect(suggested).toContain("(?<title>");
      page.fill("#title-pattern", "(?<title>[");
      const invalidPreview = page.queueClick("#preview-pattern");
      const validPattern = String.raw`^\[AC(?<id>0[78])\] (?<title>.+)$`;
      page.fill("#title-pattern", validPattern);
      await invalidPreview();
      expect(field.value).toBe(validPattern);
      expect(apply.disabled).toBe(true);

      const delayedSuggestion = page.queueClick("#suggest-pattern");
      page.fill("#title-pattern", validPattern.replace("[78]", "8"));
      await delayedSuggestion();
      expect(field.value).toBe(validPattern.replace("[78]", "8"));
      expect(apply.disabled).toBe(true);
      await page.click("#preview-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("AC-8 · Send the invoice");
      expect(page.find("#pattern-preview").textContent).not.toContain("Confirm the seat");
      expect(apply.disabled).toBe(false);
      await page.click("#suggest-pattern");
      expect(field.value).toBe(suggested);
      expect(page.find("#pattern-preview").textContent).toContain("AC-7 · Confirm the seat");
    } finally {page.close();}
  });

  it("reports a regex collision with a built-in ID and hides the pattern source after Jira access is denied", async () => {
    const h = await open();
    const transport = vi.fn(async () => Response.json({ key: "SHOP-142", fields: { summary: "Collision example",
      description: "AC1: Keep the original check\n[AC01] Conflicting check\n[AC02] Unique check" } }));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("This ID conflicts with another criterion");
      await page.click("#apply-pattern");
      expect(page.find("#criterion").textContent).toContain("Keep the original check");
      expect(page.find("#criterion").textContent).not.toContain("Conflicting check");
      expect(page.find("#criterion").textContent).toContain("Unique check");
      transport.mockResolvedValueOnce(Response.json({}, { status: 403 }));
      await page.click("#jira");
      expect(page.find("#title-pattern-editor").hidden).toBe(true);
      expect(page.find("#pattern-preview").textContent).toBe("");
      expect(page.find("#criterion").textContent).not.toContain("Unique check");
    } finally {page.close();}
  });

  it("keeps assigned IDs when Jira renumbers and reorders a numbered list", async () => {
    const h = await open();
    const response = (description: string) => Response.json({ key: "SHOP-142", fields: { summary: "Deposits", description } });
    const transport = vi.fn(async () => response("1. Process deposit\n2) Collect proof"));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    const ids = () => Array.from(page.find<HTMLSelectElement>("#criterion").options, option => option.value);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      expect(page.find<HTMLInputElement>("#title-pattern").value).not.toContain("(?<id>");
      expect(page.find("#pattern-preview").textContent).toContain("Needs a stable ID");
      await page.editIds([
        ['[aria-label="Stable ID for Process deposit"]', "AC-DEPOSIT"],
        ['[aria-label="Stable ID for Collect proof"]', "AC-PROOF"],
      ]);
      await page.click("#apply-pattern");
      expect(ids()).toEqual(["", "AC-DEPOSIT", "AC-PROOF", "AC-CARD"]);
      transport.mockResolvedValueOnce(response("1. Collect proof\n2) Process deposit\n3. Review payment"));
      await page.click("#jira");
      expect(ids()).toEqual(["", "AC-PROOF", "AC-DEPOSIT", "AC-CARD"]);
      expect(page.find('#criterion option[value="AC-DEPOSIT"]').textContent).toContain("Process deposit");
      expect(page.find('#criterion option[value="AC-PROOF"]').textContent).toContain("Collect proof");
      expect(page.find("#criterion").textContent).not.toContain("Review payment");
      await page.click("#linkCriterion");
      await page.select("#link-scope", "0");
      await page.click('#link-criteria input[value="AC-DEPOSIT"]');
      expect(page.find("#link-preview").textContent).toContain("@AC_SHOP-142_DEPOSIT");
      expect(page.find("#link-criteria").textContent).toContain("Process deposit");
    } finally {page.close();}
  });

  it("abstains from a bracketed word and preserves a delimited named ID", async () => {
    const h = await open();
    const response = (description: string) => Response.json({ key: "SHOP-142", fields: { summary: "Deposits", description } });
    const transport = vi.fn(async () => response("[ACCEPTED] Updated help text"));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      expect(page.find("#pattern-notice").textContent).toContain("No supported format was found");
      expect(page.find("#pattern-preview").textContent).toBe("");
      transport.mockResolvedValueOnce(response("[AC-AC1] Process deposit"));
      await page.click("#jira");
      await page.click("#suggest-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("AC-AC1 · Process deposit");
      await page.click("#apply-pattern");
      expect(page.find<HTMLSelectElement>("#criterion").options[1]?.value).toBe("AC-AC1");
      transport.mockResolvedValueOnce(response("AC-AC1: Process deposit"));
      await page.click("#jira");
      await page.click("#suggest-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("AC-AC1 · Process deposit");
      expect(page.find("#pattern-preview").textContent).toContain("Already recognized as a built-in criterion");
    } finally {page.close();}
  });

  it.each([
    ["oversized", "X".repeat(501)], ["empty", ""],
  ])("rejects a duplicate captured ID even when one matching title is %s", async (_, invalidTitle) => {
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: { summary: "Deposits",
      description: `[AC31] Process deposit\n[AC031] ${invalidTitle}\n[AC3] Collect proof`,
    } })));
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      page.fill("#title-pattern", String.raw`^\[AC(?<id>[0-9]+)\] ?(?<title>.*)$`);
      await page.click("#preview-pattern");
      expect(page.find("#pattern-preview").textContent).toContain("This ID conflicts with another criterion");
      await page.click("#apply-pattern");
      expect(Array.from(page.find<HTMLSelectElement>("#criterion").options, option => option.value)).toEqual(["", "AC-3", "AC-CARD"]);
      await page.click("#linkCriterion");
      await page.select("#link-scope", "0");
      expect(page.find("#link-criteria").querySelector('input[value="AC-31"]')).toBeNull();
      await page.click('#link-criteria input[value="AC-3"]');
      expect(page.find("#link-preview").textContent).toContain("@AC_SHOP-142_3");
    } finally {page.close();}
  });

  it("resets custom criteria after cancelling a pending link-form reload", async () => {
    const h = await open();
    const details = () => Response.json({ key: "SHOP-142", fields: { summary: "Deposits",
      description: "[AC31] Process deposit\nAC-PROOF: Collect proof",
    } });
    const transport = vi.fn(async () => details());
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      await page.click("#apply-pattern");
      expect(page.find("#criterion").textContent).toContain("Process deposit");
      await page.click("#linkCriterion");
      const started = deferred<void>();
      const response = deferred<Response>();
      transport.mockImplementationOnce(() => {started.resolve(); return response.promise;});
      const loading = page.click("#link-load");
      await started.promise;
      await page.click("#link-cancel");
      response.resolve(details());
      await loading;
      await page.click("#reset-pattern");
      expect(h.state.get("storyExplorer.titlePatterns.v1")).toEqual({});
      expect(page.find("#criterion").textContent).toContain("Collect proof");
      expect(page.find("#criterion").textContent).not.toContain("Process deposit");
      await page.click("#linkCriterion");
      await page.select("#link-scope", "0");
      expect(page.find("#link-criteria").querySelector('input[value="AC-31"]')).toBeNull();
      expect(page.find('#link-criteria input[value="AC-PROOF"]')).not.toBeNull();
    } finally {page.close();}
  });

  it("keeps the current criteria when a workspace pattern write fails", async () => {
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
      summary: "Deposits", description: "[AC31] Process deposit",
    } })));
    const page = await mountStoryPanel(h);
    const key = "storyExplorer.titlePatterns.v1";
    const update = vi.spyOn(h.state, "update");
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#suggest-pattern");
      update.mockRejectedValueOnce(new Error("Read-only storage"));
      await page.click("#apply-pattern");
      expect(page.find("#pattern-notice").textContent).toContain("Could not save the title pattern");
      expect(page.find("#criterion").textContent).not.toContain("Process deposit");
      expect(h.state.get(key)).toBeUndefined();
      await page.click("#apply-pattern");
      expect(page.find("#criterion").textContent).toContain("Process deposit");
      const saved = h.state.get(key);
      update.mockRejectedValueOnce(new Error("Read-only storage"));
      await page.click("#reset-pattern");
      expect(page.find("#pattern-notice").textContent).toContain("Could not reset the saved title pattern");
      expect(page.find("#criterion").textContent).toContain("Process deposit");
      expect(h.state.get(key)).toEqual(saved);
    } finally {page.close();}
  });

  it("bounds regex work for a loaded field and across the related story cache", async () => {
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json({
      key: /SHOP-\d+/u.exec(url)?.[0], fields: { summary: "Deposits",
        description: ["[AC07] Process deposit", "[AC08] Collect proof", "Scenario: Review payment", "a".repeat(15_000)].join("\n"),
      },
    })));
    const page = await mountStoryPanel(h);
    const ids = () => Array.from(page.find<HTMLSelectElement>("#criterion").options, option => option.value);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      page.fill("#title-pattern", "^(?:Scenario: )?(?<title>.*?)(?:a?){255}$");
      await page.click("#preview-pattern");
      expect(page.find("#pattern-notice").textContent).toContain("exceed the matching limit");
      expect(page.find<HTMLButtonElement>("#apply-pattern").disabled).toBe(true);
      await page.click("#suggest-pattern");
      await page.click("#apply-pattern");
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-143"]');
      await page.click("#jira");
      expect(ids()).toEqual(["", "AC-7", "AC-8"]);
      await page.click("#back");
      await page.search("SHOP-145");
      await page.click('[aria-label="Open story SHOP-145"]');
      await page.click("#jira");
      expect(ids()).toEqual(["", "AC-7", "AC-8"]);
      await page.click("#back");
      await page.search("SHOP-144");
      await page.click('[aria-label="Open story SHOP-144"]');
      await page.click("#jira");
      expect(ids()).toEqual(["", "AC-7", "AC-8"]);
      page.fill("#title-pattern", String.raw`^\[AC(?<id>07)\] (?<title>.*?)(?:a?){20}$`);
      await page.click("#preview-pattern");
      await page.click("#apply-pattern");
      expect(ids()).toEqual(["", "AC-7"]);
      await page.click("#back");
      await page.search("SHOP-143");
      await page.click('[aria-label="Open story SHOP-143"]');
      expect(ids()).toEqual([""]);
      expect(page.find("#jira-notice").textContent).toContain("Load Jira details to apply the saved title pattern");
      await page.click("#jira");
      expect(ids()).toEqual(["", "AC-7"]);
      await page.click("#reset-pattern");
      await page.click("#back");
      await page.search("SHOP-145");
      await page.click('[aria-label="Open story SHOP-145"]');
      expect(ids()).toEqual([""]);
      expect(page.find("#jira-notice").textContent).not.toContain("apply the saved title pattern");
    } finally {page.close();}
  });

  it.each([
    ["criterion limit", /200.*criteria.*Jira/],
    ["invalid field", /stories\.criteriaField.*description.*customfield_12345/],
    ["missing credentials", /No Jira credentials are saved.*Settings > Connections/],
    [401, /Jira rejected the saved credentials \(HTTP 401\).*Settings > Connections/],
    [403, /Jira denied access to this issue \(HTTP 403\).*account can view it/],
    [404, /Jira could not find this issue or the account cannot view it \(HTTP 404\).*Check the issue key/],
  ] as const)("shows safe guidance after an initial %s failure in detail and the link form", async (failure, guidance) => {
    const h = await open();
    const field = vi.spyOn(h.shared.config, "storyCriteriaField", "get");
    const sensitive = "private #field=token";
    if (failure === "invalid field") {field.mockReturnValue(sensitive);}
    if (failure === "missing credentials") {h.getJiraCredentials.mockResolvedValue(undefined);}
    const fetchStory = vi.fn(async () => typeof failure === "number" ? Response.json({ message: sensitive }, { status: failure }) :
      Response.json({ key: "SHOP-142", fields: { summary: "Card authorization", description: Array.from({ length: 201 }, (_, i) =>
        `AC-ITEM_${i}: Check item ${i}`).join("\n") } }));
    vi.stubGlobal("fetch", fetchStory);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      expect(page.find("#notice").textContent).toMatch(guidance);
      expect(page.find("#notice").textContent).not.toContain(sensitive);
      expect(page.find("#jira-notice").hidden).toBe(true);
      expect(page.find("#rows").textContent).toContain("Authorize Visa");
      expect(page.find("#heading").textContent).not.toContain("Card authorization");
      await page.click("#linkCriterion");
      await page.click("#link-load");
      expect(page.find("#link-error").textContent).toMatch(guidance);
      expect(page.find("#link-error").textContent).not.toContain(sensitive);
      expect(page.find<HTMLButtonElement>("#link-load").disabled).toBe(false);
      expect(page.find<HTMLInputElement>("#link-local-id").disabled).toBe(false);
      expect(fetchStory).toHaveBeenCalledTimes(failure === "invalid field" || failure === "missing credentials" ? 0 : 2);
    } finally {
      page.close();
    }
  });

  it.each([401, 403, 404, "missing credentials", "credentials", "site", "trust"] as const)("clears stale Jira details when access is lost through %s", async lost => {
    const h = await open();
    const transport = vi.fn(async (url: string) => Response.json(url.includes("/SHOP-143?") ? {
      id: "101", key: "SHOP-143", fields: { summary: "Payment receipt", description: "AC-RECEIPT: Record a payment" },
    } : { id: "100", key: "SHOP-142", fields: {
      summary: "Restricted card story", description: "AC-CARD: Approve a restricted card",
    } }));
    vi.stubGlobal("fetch", transport);
    await h.story("SHOP-143");
    await h.send({ type: "jira" });
    expect(h.detail().story.title).toBe("Payment receipt");
    await h.send({ type: "back" });
    await h.story();
    await h.send({ type: "jira" });
    await h.send({ type: "filter", criterion: "AC-CARD" });
    transport.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "120" } }));
    await h.send({ type: "jira" });
    expect(h.detail().jiraNotice).toContain("stale");
    expect(h.detail().story.title).toBe("Restricted card story");

    if (lost === "trust") {await h.shared.workspaceTrust.dispose();}
    else if (lost === "credentials") {h.reset.fire();}
    else if (lost === "site") {
      await h.state.update(JIRA_SITE_KEY, "another.atlassian.net");
      await h.host.__receive({ type: "ready" });
    }
    else {
      if (lost === "missing credentials") {h.getJiraCredentials.mockResolvedValueOnce(undefined);}
      else {transport.mockResolvedValueOnce(Response.json({ message: "restricted diagnostic" }, { status: lost }));}
      await h.send({ type: "jira" });
      expect(h.detail().notice).not.toContain("restricted diagnostic");
    }
    expect(h.detail().story.title).toBeUndefined();
    expect(h.detail().jiraNotice).not.toContain("stale");
    expect(h.detail().criteria).toMatchObject([{ id: "AC-CARD", label: "Local mapping" }]);
    expect(h.detail().rows.map(row => row.name)).toEqual(["Authorize Visa", "Authorize Amex"]);
    await h.send({ type: "back" });
    await h.story("SHOP-143");
    expect(h.detail().story.title).toBe(lost === 403 || lost === 404 ? "Payment receipt" : undefined);
  });

  it("keeps a rejected load scoped to its story when another story opens before it finishes", async () => {
    const h = await open();
    const transport = vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Card authorization", description: "AC-CARD: Authorize a funded card",
    } }));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-143"]');

      const started = deferred<void>();
      const response = deferred<Response>();
      transport.mockImplementationOnce(() => {started.resolve(); return response.promise;});
      const loading = page.click("#jira");
      await started.promise;
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-142"]');
      response.resolve(Response.json({ key: "SHOP-143", fields: { summary: "Receipts", description: Array.from({ length: 201 }, (_, i) =>
        `AC-ITEM_${i}: Check item ${i}`).join("\n") } }));
      await loading;
      expect(page.find("#heading").textContent).toContain("Card authorization");
      expect(page.find("#notice").textContent).not.toContain("Too many acceptance criteria");
      await page.click("#linkCriterion");
      expect(page.find("#link-error").hidden).toBe(true);
      await page.click("#link-cancel");
      await page.click("#back");
      expect(page.find("#notice").textContent).not.toContain("Too many acceptance criteria");
      await page.click('[aria-label="Open story SHOP-143"]');
      expect(page.find("#notice").textContent).toContain("Too many acceptance criteria");
    } finally {
      page.close();
    }
  });

  it("acts on a 404 before the body arrives and requires a new review after access returns", async () => {
    const h = await open({ content: feature.replace("@REQ_SHOP-143", "@REQ_SHOP-143 @AC_SHOP-143_RECEIPT") });
    const transport = vi.fn(async (url: string) => Response.json(url.includes("/SHOP-143?") ? {
      id: "101", key: "SHOP-143", fields: { summary: "Payment receipt", description: "AC-RECEIPT: Record a payment" },
    } : { id: "100", key: "SHOP-142", fields: {
      summary: "Confidential story title", description: "AC-CARD: Confidential card criterion",
    } }));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-143"]');
      await page.click("#jira");
      await page.select("#criterion", "AC-RECEIPT");
      await page.click('[aria-label^="Review criterion link for Receipt"]');
      await page.click("#review-save");
      expect(page.find("#rows").textContent).toMatch(/Receipt.*Rerun needed/);
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.select("#criterion", "AC-CARD");
      await page.click('[aria-label^="Review criterion link for Authorize Visa"]');
      await page.click("#review-save");
      expect(page.find("#rows").textContent).toContain("Rerun needed");

      page.find("#linkCriterion").focus();
      await page.click("#linkCriterion");
      const body = deferred<"read" | "cancelled">();
      const refusal = new Response(new ReadableStream({
        pull: () => {body.resolve("read");},
        cancel: () => {body.resolve("cancelled");},
      }, { highWaterMark: 0 }), { status: 404 });
      transport.mockResolvedValueOnce(refusal);
      const loading = page.click("#link-load");
      const handling = await body.promise;
      if (handling === "read") {await page.click("#link-cancel");}
      await loading;
      expect(handling).toBe("cancelled");
      expect(page.find("#link-error").textContent).toContain("HTTP 404");
      expect(page.document.body.textContent).not.toContain("Confidential story title");
      expect(page.document.body.textContent).not.toContain("Confidential card criterion");
      await page.click("#link-cancel");
      expect(page.document.activeElement).toBe(page.find("#linkCriterion"));
      expect(page.find("#heading").textContent).toBe("SHOP-142");

      await page.click("#jira");
      expect(page.find("#rows").textContent).toMatch(/Authorize Visa.*Review needed/);
      await page.click("#back");
      await page.click('[aria-label="Open story SHOP-143"]');
      await page.select("#criterion", "AC-RECEIPT");
      expect(page.find("#rows").textContent).toMatch(/Receipt.*Rerun needed/);
    } finally {
      page.close();
    }
  });

  it("clears a closed link form and hidden criterion selector when Jira access is revoked", async () => {
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Private story title", description: "AC-CARD: Private criterion text",
    } })));
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#jira");
      await page.click("#linkCriterion");
      expect(page.find("#link-criteria").textContent).toContain("Private criterion text");
      await page.click("#link-cancel");
      expect(page.find("#link-form").textContent).not.toContain("Private criterion text");
      await page.click("#back");
      expect(page.find("#criterion").textContent).not.toContain("Private criterion text");
      await h.shared.workspaceTrust.dispose();
      page.show();
      expect(page.document.body.textContent).not.toContain("Private story title");
      expect(page.document.body.textContent).not.toContain("Private criterion text");
    } finally {
      page.close();
    }
  });

  it("keeps a numbered Jira criterion and its review linked through spelling changes", async () => {
    const key = "SPW-41";
    const h = await open({ content: `Feature: Cards
  @REQ_SPW-41 @AC_SPW-41_01 @AC_SPW-41_1
  Scenario: Approve a valid card
    Given a valid card
    When I pay
    Then the payment is approved
  @REQ_SPW-41 @AC_SPW-41_AC1
  Scenario: Record the legacy check
    Given a prior payment
` });
    let marker = "AC1-";
    const steps = "Given a valid card\nAnd a funded account\nWhen I pay\nThen approve the payment\nBut omit the card number";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key, fields: {
      summary: "Cards", description: `${marker} ${steps}\nAC-AC1: Legacy check`,
    } })));
    await h.story(key);
    await h.send({ type: "jira" });
    await h.send({ type: "coverage" });
    for (const query of ["AC1", "ac 01"]) {
      const coverage = await h.send({ type: "search", query });
      expect(coverage).toMatchObject({ view: "coverage", criteria: expect.arrayContaining([
        expect.objectContaining({ id: "AC-1", displayId: "AC1", label: "Given a valid card", total: 1 }),
      ]) });
    }
    await h.story(key, "AC-1");
    expect(h.detail().rows).toMatchObject([{ name: "Approve a valid card", criteria: ["AC1"], coverage: "Review needed" }]);
    const { click, close, find, show } = await mountStoryPanel(h);
    try {
      show();
      expect(find("#rows").textContent).toMatch(/Approve a valid card.*AC1.*Review needed/);
      await click('[aria-label^="Review criterion link for Approve a valid card"]');
      const review = find("#review-text").textContent;
      expect(review).toContain(steps);
      expect(review).toContain("Then the payment is approved");
      await click("#review-save");
      expect(find("#rows").textContent).toMatch(/Approve a valid card.*AC1.*Rerun needed/);
    } finally {
      close();
    }
    marker = "AC 01:";
    await h.send({ type: "jira" });
    expect(h.detail()).toMatchObject({ criterion: "AC-1", rows: [{ criteria: ["AC 01"], coverage: "Rerun needed" }] });
    await h.send({ type: "filter", criterion: "AC-AC1" });
    expect(h.detail().rows).toMatchObject([{ name: "Record the legacy check", criteria: ["AC-AC1"] }]);
  });

  it("keeps the APEX-142 pass as history until the revised assertion is reviewed and rerun", async () => {
    const key = "APEX-142";
    const criterion = "AC-APPROVE";
    const content = `Feature: Payouts
  @REQ_APEX-142 @AC_APEX-142_APPROVE
  Scenario: Regular payout
    When a teller requests a payout
    Then access is allowed
`;
    const h = await open({ content, sparseProvider: true });
    let assumption = "The teller must allow a payout";
    let otherCriterion = "The teller may cancel";
    let updated = "2026-12-25";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key, fields: {
      summary: "Transfers", description: `For bank tellers\n${criterion}: ${assumption}\nExcept for merchants\nAC-CANCEL: ${otherCriterion}`,
      updated,
    } })));
    let time = Date.now() + 5_000;
    vi.spyOn(Date, "now").mockImplementation(() => time);
    const record = (state: RunArtifact["state"] = "complete", startedAt = time): void => {
      artifacts.unshift({ ...passedScenarios(h), state, startedAt });
      h.change.fire();
    };
    record();
    const { click, close, find, show } = await mountStoryPanel(h);
    const approve = async (): Promise<void> => {
      await click('[aria-label^="Review criterion link for Regular payout"]');
      await click("#review-save");
    };
    try {
      await h.send({ type: "coverage" });
      show();
      expect(find("#rows").textContent).toMatch(/APEX-142.*Local test results.*1 passed/);
      await click('[aria-label^="Open APEX-142"]');
      await click("#jira");
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Review needed/);
      time += 10;
      await approve();
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Rerun needed/);
      time += 10;
      record();
      show();
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Current/);

      updated = "2026-12-26";
      otherCriterion = "The teller may inspect a transaction";
      await click("#jira");
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Current/);
      assumption = "The teller must not allow a payout";
      await click("#jira");
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Requirement changed/);
      await click("#back");
      expect(find("#rows").textContent).toMatch(/must not allow a payout.*0 current passes.*requirement changed/);
      await click('[aria-label*="AC-APPROVE"]');
      time += 10;
      record();
      show();
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Requirement changed/);

      const revised = content.replace("access is allowed", "access is denied");
      fs.writeFileSync(h.file, revised);
      h.versions.set(h.file, sourceFileVersion(h.file)!);
      const changed = { ...h.shared.featureParser.parseFeatureContent(revised)!.scenarios[0]!, filePath: h.file };
      h.testIdToScenarioMap.set(h.items[0]!.id, { ...changed, steps: [], gherkin: undefined });
      h.cases[0] = changed;
      h.discovery.fire();
      await vi.waitFor(() => expect(h.view().busy).toBe(false));
      show();
      expect(find("#rows").textContent).toMatch(/Regular payout.*No result.*Previous result passed.*Requirement changed/);
      const source = vi.spyOn(vscode.window, "showTextDocument");
      await click('[aria-label^="Open source"]');
      expect(source).toHaveBeenCalledWith(h.items[0]!.uri, expect.objectContaining({ selection: changed.range }));
      time += 10;
      await click('[aria-label^="Review criterion link for Regular payout"]');
      const preview = find("#review-text").textContent;
      expect(preview).toContain("Transfers\n\nFor bank tellers");
      expect(preview).toContain("The teller must not allow a payout\nExcept for merchants");
      expect(preview).toContain("Then access is denied");
      await click("#review-save");
      record();
      show();
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Rerun needed/);
      time += 10;
      record("partial");
      show();
      expect(find("#rows").textContent).toMatch(/Regular payout.*No result.*Previous result passed.*Rerun needed/);
      time += 10;
      record();
      show();
      expect(find("#rows").textContent).toMatch(/Regular payout.*Passed.*Current/);
      await click("#back");
      expect(find("#rows").textContent).toMatch(/must not allow a payout.*1 current pass/);
    } finally {
      close();
    }
  });

  it("binds review to a visible exact Examples row and refuses stale and incomplete review messages", async () => {
    const h = await open({ sparseProvider: true });
    let issueId: string | undefined = "100";
    const transport = vi.fn(async () => Response.json({ id: issueId, key: "SHOP-142", fields: {
      summary: "Payments", description: "AC-CARD: Only authorize eligible cards",
    } }));
    vi.stubGlobal("fetch", transport);
    await h.story();
    await h.send({ type: "jira" });
    await h.send({ type: "filter", criterion: "AC-CARD" });
    const reviewRevision = h.detail().reviewRevision!;
    await h.send({ type: "reviewSave", reviewRevision, id: 0 });
    await h.send({ type: "reviewOpen", reviewRevision, id: 2 });
    expect(h.detail().review).toBeUndefined();
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Review needed", "Review needed"]);

    await h.send({ type: "reviewOpen", reviewRevision, id: 0 });
    expect(h.detail().review).toMatchObject({
      name: "Authorize Visa", source: expect.stringMatching(/:7$/), text: { example: "| Visa |" },
    });
    const pending = h.detail();
    await h.send({ type: "search", query: "Amex" });
    await h.host.__receive({ type: "reviewSave", id: 0, revision: pending.revision,
      reviewRevision: pending.reviewRevision });
    expect(h.detail().review).toBeUndefined();
    expect(h.detail().rows.map(row => row.name)).toEqual(["Authorize Amex"]);
    await h.send({ type: "search", query: "" });
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Review needed", "Review needed"]);
    await h.send({ type: "reviewOpen", reviewRevision: h.detail().reviewRevision!, id: 0 });
    await h.send({ type: "reviewSave", reviewRevision: h.detail().reviewRevision!, id: 0 });
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Rerun needed", "Review needed"]);
    recordPassedScenarios(h);
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Current", "Review needed"]);
    issueId = undefined;
    await h.send({ type: "jira" });
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Baseline unknown", "Baseline unknown"]);
    expect(h.detail().rows.map(row => row.status)).toEqual(["Passed", "Passed"]);
    expect(h.detail().reviewRevision).toBeUndefined();
    issueId = "100";
    await h.send({ type: "jira" });
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Requirement changed", "Review needed"]);
    h.reset.fire();
    await h.send({ type: "jira" });
    await h.send({ type: "filter", criterion: "AC-CARD" });
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Review needed", "Review needed"]);
  });

  it("leaves mixed test outcomes unattributed after two Examples rows change places", async () => {
    const h = await open({ sparseProvider: true });
    let criterion = "Only authorize eligible cards";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Payments", description: `AC-CARD: ${criterion}`,
    } })));
    await h.story();
    await h.send({ type: "jira" });
    await h.send({ type: "filter", criterion: "AC-CARD" });
    await h.send({ type: "reviewOpen", id: 0, reviewRevision: h.detail().reviewRevision! });
    await h.send({ type: "reviewSave", id: 0, reviewRevision: h.detail().reviewRevision! });
    const builder = new ArtifactBuilder({ kind: "suite" });
    builder.addShard({ workingDir: path.dirname(h.file), command: "run", success: false, exitCode: 1,
      fileVersions: new Map([[normalizePath(h.file), h.version]]),
      details: h.cases.slice(0, 2).map((scenario, index) => ({
        featurePath: scenario.filePath, lineNumber: scenario.lineNumber, scenarioName: `Reporter name ${index}`,
        outlineName: scenario.isScenarioOutline ? scenario.outlineName : undefined, status: index ? "passed" : "failed",
      })),
    });
    const outcome = { ...builder.seal("complete"), startedAt: Date.now() + 1_000 };
    artifacts.push(outcome);
    h.change.fire();
    expect(h.detail().rows.map(row => [row.name, row.status, row.history])).toEqual([
      ["Authorize Visa", "Failed", "Failed"], ["Authorize Amex", "Passed", "Passed"],
    ]);
    expect(h.detail().rows[0]?.coverage).toBe("Current");
    const conflicting = outcome.results[0]!;
    const iterations = conflicting.iterations!.map(row => ({ ...row, outcome: "passed" as const }));
    artifacts.unshift({ ...outcome, id: "conflicting", results: [...outcome.results, { ...conflicting, iterations }] });
    h.change.fire();
    expect(h.detail().rows[0]).toMatchObject({ name: "Authorize Visa", coverage: "Rerun needed" });
    artifacts.shift();
    criterion = "Decline cards with inactive accounts";
    await h.send({ type: "jira" });
    expect(h.detail().rows.map(row => row.coverage)).toEqual(["Requirement changed", "Review needed"]);

    const swapped = feature.replace("| Visa |\n      | Amex |", "| Amex |\n      | Visa |");
    fs.writeFileSync(h.file, swapped);
    h.versions.set(h.file, sourceFileVersion(h.file)!);
    const scenarios = h.shared.featureParser.parseFeatureContent(swapped)!.scenarios;
    for (const [index, item] of h.items.entries()) {
      h.testIdToScenarioMap.set(item.id, { ...scenarios[index]!, filePath: h.file, steps: [], gherkin: undefined });
    }
    await h.send({ type: "refresh" });
    expect(h.detail().rows.map(row => [row.name, row.status, row.history, row.coverage])).toEqual([
      ["Authorize Amex", "No result", undefined, "Review needed"], ["Authorize Visa", "No result", undefined, "Review needed"],
    ]);
  });

  it("discards open and in-flight reviews after source or Jira connection changes", async () => {
    const h = await open({ sparseProvider: true });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Payments", description: "AC-CARD: Only authorize eligible cards",
    } })));
    await h.story();
    const load = async (): Promise<void> => {
      await h.send({ type: "jira" });
      await h.send({ type: "filter", criterion: "AC-CARD" });
    };
    const openReview = () => h.send({ type: "reviewOpen", id: 0, reviewRevision: h.detail().reviewRevision! });
    const confirm = (preview = h.detail()) => h.host.__receive({
      type: "reviewSave", id: 0, revision: preview.revision, reviewRevision: preview.reviewRevision,
    });
    await load();
    await openReview();
    const beforeReset = h.detail();
    expect(beforeReset.review?.name).toBe("Authorize Visa");
    h.reset.fire();
    await load();
    await confirm(beforeReset);
    expect(h.detail().rows[0]?.coverage).toBe("Review needed");

    let markRead!: () => void;
    let release!: () => void;
    const readReached = new Promise<void>(resolve => {markRead = resolve;});
    const holdRead = new Promise<void>(resolve => {release = resolve;});
    const read = nodeEvidenceFs.read;
    vi.spyOn(nodeEvidenceFs, "read").mockImplementationOnce(async (...args) => {
      const bytes = await read(...args);
      markRead();
      await holdRead;
      return bytes;
    });
    const pending = openReview();
    await readReached;
    try {
      h.reset.fire();
      await load();
      await openReview();
      const afterReset = h.detail();
      expect(afterReset.review?.text.example).toBe("| Visa |");
      release();
      await pending;
      expect(h.detail()).toBe(afterReset);
    } finally {
      release();
      await pending;
    }

    fs.writeFileSync(`${h.file}.new`, feature);
    fs.renameSync(`${h.file}.new`, h.file);
    await confirm();
    expect(h.detail().review).toBeUndefined();
    expect(h.detail().notice).toContain("Feature changed");
    expect(h.detail().rows[0]?.coverage).toBe("Review needed");
  });

  it("keeps the reviewed Jira section when a neighboring section changes", async () => {
    const h = await open({ content: feature.replace("@AC_SHOP-142_CARD", "@AC_SHOP-142_CARD @AC_SHOP-142_BUSINESS") });
    let business = "Business";
    const block = (type: string, text: string) => ({ type, attrs: { level: 2 }, content: [{ type: "text", text }] });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Payments", description: { type: "doc", content: [
        block("heading", "Retail"),
        block("paragraph", "AC-CARD: Authorize card"),
        block("heading", business),
        block("paragraph", "AC-BUSINESS: Authorize card"),
      ] },
    } })));
    await h.story();
    await h.send({ type: "jira" });
    for (const [criterion, heading] of [["AC-CARD", "Retail"], ["AC-BUSINESS", "Business"]] as const) {
      await h.send({ type: "filter", criterion });
      await h.send({ type: "reviewOpen", id: 0, reviewRevision: h.detail().reviewRevision! });
      expect(h.detail().review?.text.context).toBe(`Payments\n\n## ${heading}`);
      await h.send({ type: "reviewSave", id: 0, reviewRevision: h.detail().reviewRevision! });
    }
    recordPassedScenarios(h);
    business = "Commercial";
    await h.send({ type: "jira" });
    expect(h.detail().rows[0]?.coverage).toBe("Requirement changed");
    await h.send({ type: "reviewOpen", id: 0, reviewRevision: h.detail().reviewRevision! });
    expect(h.detail().review?.text.context).toBe("Payments\n\n## Commercial");
    await h.send({ type: "filter", criterion: "AC-CARD" });
    expect(h.detail().rows[0]?.coverage).toBe("Current");
  });

  it("expires a subtask review when the parent eligibility heading content changes", async () => {
    const h = await open();
    let country = "UK";
    let mixed = false;
    const block = (type: string, text: string) => ({ type, attrs: { level: 2 }, content: [{ type: "text", text }] });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Payments", description: { type: "doc", content: [
        block("heading", "Eligibility"),
        block("paragraph", `Only ${country} residents`),
        ...(mixed ? [block("paragraph", "AC-OTHER: Keep payment reference")] : []),
      ] },
      subtasks: [{ id: "200", key: "SHOP-143", fields: { summary: "Issue receipt",
        issuetype: { name: "Acceptance Criterion" } } }],
    } })));
    await h.story();
    await h.send({ type: "jira" });
    await h.send({ type: "filter", criterion: "SHOP-143" });
    await h.send({ type: "reviewOpen", id: 2, reviewRevision: h.detail().reviewRevision! });
    expect(h.detail().review).toMatchObject({
      name: "Receipt", text: { context: "Payments\n\n## Eligibility\nOnly UK residents", criterion: "Issue receipt" },
    });
    await h.send({ type: "reviewSave", id: 2, reviewRevision: h.detail().reviewRevision! });
    recordPassedScenarios(h);
    expect(h.detail().rows[0]?.coverage).toBe("Current");
    country = "US";
    await h.send({ type: "jira" });
    expect(h.detail().rows[0]).toMatchObject({ name: "Receipt", status: "Passed", coverage: "Requirement changed" });
    mixed = true;
    await h.send({ type: "jira" });
    expect(h.detail().rows[0]?.coverage).toBe("Baseline unknown");
  });

  it.each([
    ["a different outline name", feature.replace("Authorize", "Decline")],
    ["a long scenario", feature.replace('Given a "<method>"', `Given ${"a".repeat(8_001)}`)],
    ["a large file", feature + "#".repeat(512 * 1024)],
    ["too many lines", feature + "\n".repeat(8_000)],
    ["invalid UTF-8", Buffer.concat([Buffer.from(feature), Buffer.from([0xff])])],
  ])("withholds review when the saved source has %s", async (_description, source) => {
    const file = writeTempFeature(feature);
    directories.push(path.dirname(file));
    fs.writeFileSync(file, source);
    const h = await open({ file, content: feature, sparseProvider: true });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Payments", description: "AC-CARD: Only authorize eligible cards",
    } })));
    await h.story();
    await h.send({ type: "jira" });
    await h.send({ type: "filter", criterion: "AC-CARD" });
    await h.send({ type: "reviewOpen", id: 0, reviewRevision: h.detail().reviewRevision! });
    expect(h.detail().review).toBeUndefined();
    expect(h.detail().notice).toBe(
      "Could not show the full saved scenario for review. Select the scenario source path to inspect the saved feature.",
    );
    await h.send({ type: "reviewSave", id: 0, reviewRevision: h.detail().reviewRevision! });
    expect(h.detail().rows[0]?.coverage).toBe("Review needed");
  });

  it("guides an oversized preview to the saved source while review stays pending", async () => {
    const h = await open({ content: feature + "#".repeat(512 * 1024), sparseProvider: true });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Payments", description: "AC-CARD: Only authorize eligible cards",
    } })));
    const { click, close, find, show } = await mountStoryPanel(h);
    try {
      await h.story();
      show();
      await click("#jira");
      await h.send({ type: "filter", criterion: "AC-CARD" });
      show();
      await click('[aria-label^="Review criterion link for Authorize Visa"]');
      const row = "#rows tr:first-child";
      expect(find(row).textContent).toMatch(/Authorize Visa.*Review needed/);
      expect(find("#criterion-review").hidden).toBe(true);
      expect(find("#notice").hidden).toBe(false);
      expect(find("#notice").textContent).toContain("Select the scenario source path to inspect the saved feature.");
      const source = vi.spyOn(vscode.window, "showTextDocument");
      await click(`${row} .source-button`);
      expect(h.cases[0]!.range.start.line).toBe(6);
      expect(source).toHaveBeenCalledExactlyOnceWith(h.items[0]!.uri, {
        selection: h.cases[0]!.range, preview: false,
      });
      expect(find(row).textContent).toMatch(/Authorize Visa.*Review needed/);
    } finally {
      close();
    }
  });

  it("runs the selected leaf, keeps its exact source and ignores obsolete or forged messages", async () => {
    const h = await open();
    const revision = h.view().revision;
    await h.host.__receive({ type: "ready" });
    await h.send({ type: "search", query: "Visa" });
    await h.story();
    expect(h.detail().rows.map(r => r.name)).toEqual(["Authorize Visa", "Authorize Amex"]);
    const show = vi.spyOn(vscode.window, "showTextDocument");
    await h.send({ type: "source", id: 0 });
    expect(show).toHaveBeenCalledWith(h.items[0]!.uri, expect.objectContaining({ selection: h.cases[0]!.range }));
    await h.host.__receive({ type: "select", revision, id: 0, selected: true });
    await h.send({ type: "select", id: 2, selected: true });
    await h.send({ type: "run" });
    expect(h.runHandler).not.toHaveBeenCalled();
    await h.send({ type: "select", id: 0, selected: true });
    await h.send({ type: "run" });
    expect(h.runHandler.mock.calls[0]?.[0].include).toEqual([h.items[0]]);
    expect(h.getJiraCredentials).not.toHaveBeenCalled();
    fs.appendFileSync(h.file, "\n# changed");
    await h.send({ type: "run" });
    expect(h.view().notice).toContain("Feature changed");
    expect(h.runHandler).toHaveBeenCalledOnce();
    await h.send({ type: "source", id: 0 });
    expect(show).toHaveBeenCalledOnce();
    await h.send({ type: "back" });
    expect(h.view().query).toBe("Visa");
    await h.panel.open("coverage");
    expect(h.view()).toMatchObject({ view: "coverage", total: 1 });
    h.panel.dispose();
  });

  it("reads each selected feature once per run and rechecks that feature on the next run", async () => {
    const h = await open({ additionalFeatures: ["other.feature"] });
    await h.story();
    const ids = h.detail().rows.map(row => row.id);
    expect(ids).toEqual([0, 1, 3, 4]);
    for (const id of ids) {await h.send({ type: "select", id, selected: true });}
    const stat = vi.spyOn(fs, "statSync");
    const sourceReads = () => stat.mock.calls.map(([file]) => file).filter(file => typeof file === "string" && h.versions.has(file));
    await h.send({ type: "run" });
    expect(h.runHandler.mock.calls[0]?.[0].include).toEqual(ids.map(id => h.items[id]));
    expect(sourceReads()).toEqual([...h.versions.keys()]);
    stat.mockClear();
    fs.appendFileSync(h.items[4]!.uri!.fsPath, "\n# changed");
    await h.send({ type: "run" });
    expect(h.view().notice).toContain("Feature changed");
    expect(h.runHandler).toHaveBeenCalledOnce();
    expect(sourceReads()).toEqual([...h.versions.keys()]);
  });

  it.each(["mismatched version", "missing version", "changed identity", "unsaved edits"])(
    "rejects a selected example with %s even when another example shares its file", async reason => {
      const h = await open();
      const second = h.items[1]!;
      const documents = vscode.workspace.textDocuments;
      try {
        if (reason === "mismatched version" || reason === "missing version") {
          h.sourceVersionFor.mockImplementation(item => item === second
            ? reason === "missing version" ? undefined : "previous-version" : h.version);
          await h.send({ type: "refresh" });
        } else if (reason === "changed identity") {
          h.testIdToScenarioMap.set(second.id, { ...h.cases[1]! });
        } else {
          Reflect.set(vscode.workspace, "textDocuments", [{ uri: second.uri, isDirty: true }]);
        }
        await h.story();
        await h.send({ type: "select", id: 0, selected: true });
        await h.send({ type: "select", id: 1, selected: true });
        expect(h.detail().selected).toBe(2);
        await h.send({ type: "run" });
        expect(h.detail()).toMatchObject({ selected: 0, notice: expect.stringContaining("Feature changed") });
        expect(h.runHandler).not.toHaveBeenCalled();
      } finally {
        Reflect.set(vscode.workspace, "textDocuments", documents);
      }
    });

  it("keeps separate row evidence across a successful run, a cancelled rerun and an in-flight edit", async () => {
    const h = await open();
    const builder = new ArtifactBuilder({ kind: "suite" });
    builder.addShard({ workingDir: path.dirname(h.file), command: "run", success: false, exitCode: 1,
      fileVersions: new Map([[normalizePath(h.file), h.version]]), details: [7, 8].map(lineNumber => ({
        featurePath: h.file, lineNumber, scenarioName: "same", outlineName: "Authorize <method>",
        status: lineNumber === 7 ? "passed" : "failed",
      })) });
    const run = { ...builder.seal("complete"), startedAt: Date.now() + 1000 };
    expect(run.results.flatMap(r => r.iterations?.map(i => i.sourceLine))).toEqual([7, 8]);
    artifacts.push(run);
    h.change.fire();
    await h.story();
    const outcomes = () => h.detail().rows.map(row => row.status);
    expect(outcomes()).toEqual(["Passed", "Failed"]);
    const visa = run.results[0]!.scenario;
    artifacts.unshift(new ArtifactBuilder({ kind: "scenario", scenario: visa }).seal("cancelled"));
    h.change.fire();
    expect(outcomes()).toEqual(["No result", "Failed"]);
    artifacts[0] = new ArtifactBuilder({ kind: "multi-select", scenarios: run.results.map(r => r.scenario) }).seal("partial");
    h.change.fire();
    expect(outcomes()).toEqual(["No result", "No result"]);
    for (const [kind, line] of [["outline", 3], ["examplesBlock", 5]] as const) {
      artifacts[0] = new ArtifactBuilder({ kind: "scenario", scenario: { ...visa, kind, line } }).seal("cancelled");
      h.change.fire();
      expect(outcomes()).toEqual(["No result", "No result"]);
    }
    for (const filePath of [h.file, "other.feature"]) {
      artifacts[0] = new ArtifactBuilder({ kind: "feature", filePath }).seal("cancelled");
      h.change.fire();
      expect(outcomes()).toEqual(filePath === h.file ? ["No result", "No result"] : ["Passed", "Failed"]);
    }
    artifacts[0] = { ...run, startedAt: 1 };
    h.change.fire();
    expect(outcomes()).toEqual(["No result", "No result"]);
  });

  it("clears interrupted folder evidence only inside the selected directory boundary", async () => {
    const h = await open({ additionalFeatures: ["checks/card.feature", "checks/nested/card.feature", "checks-copy/card.feature"] });
    recordPassedScenarios(h);
    await h.story("SHOP-143");
    const outcomes = () => h.detail().rows.map(row => row.status);
    expect(outcomes()).toEqual(["Passed", "Passed", "Passed", "Passed"]);
    const folderPath = `${normalizePath(path.dirname(h.file))}\\checks/`;
    for (const state of ["cancelled", "partial"] as const) {
      artifacts.unshift(new ArtifactBuilder({ kind: "folder", folderPath }).seal(state));
      h.change.fire();
      expect(outcomes()).toEqual(["Passed", "No result", "No result", "Passed"]);
      artifacts.shift();
    }
  });

  it("clears a named line-zero selection only for that target in its feature", async () => {
    const h = await open({ additionalFeatures: ["other.feature"] });
    recordPassedScenarios(h);
    const outcomes = () => h.detail().rows.map(row => row.status);
    await h.story();
    expect(outcomes()).toEqual(["Passed", "Passed", "Passed", "Passed"]);
    artifacts.unshift(new ArtifactBuilder({ kind: "scenario", scenario: outlineRef(h.file, "Authorize <method>") }).seal("cancelled"));
    h.change.fire();
    expect(outcomes()).toEqual(["No result", "No result", "Passed", "Passed"]);
    await h.send({ type: "back" });
    await h.story("SHOP-143");
    expect(outcomes()).toEqual(["Passed", "Passed"]);
    artifacts[0] = new ArtifactBuilder({ kind: "scenario", scenario: { filePath: h.file, line: 0, name: "Receipt", kind: "scenario" } }).seal("partial");
    h.change.fire();
    expect(outcomes()).toEqual(["No result", "Passed"]);
    await h.send({ type: "back" });
    await h.story();
    expect(outcomes()).toEqual(["Passed", "Passed", "Passed", "Passed"]);
  });

  it("keeps a split Examples block's evidence across parent runs and claims it when explicitly selected", async () => {
    const saved = memento();
    const store = new RunArtifactStore(saved, Logger.create());
    const h = await open({ content: splitFeature, runStore: store });
    const mapped = h.getSnapshot().links.map(link => link.scenario);
    const outline = mapped.find(ref => ref.kind === "outline")!;
    const block = mapped.find(ref => ref.kind === "examplesBlock")!;
    expect([outline.line, block.line]).toEqual([3, 9]);
    const gateway = scopedRunGateway(h, store, mapped);
    store.append(passedScenarios(h));
    await h.story();
    const outcomes = (view: ReturnType<typeof h.detail>) => view.rows.map(row => [row.name, row.status]);
    expect(outcomes(h.detail())).toEqual([["Authorize Visa", "Passed"], ["Authorize Amex", "Passed"], ["Receipt", "Passed"]]);

    const run = (refs: ScenarioRef[], cancelled = false) => startExecution(gateway, withExecutionClientContext({ mode: "run",
      targets: refs.map(scenario => ({ kind: "scenario", scenario })) }, { selection: { kind: "multi-select", scenarios: refs } }),
    cancelled ? { signal: AbortSignal.abort() } : undefined);
    const complete = await run([outline]);
    expect(complete.state).toBe("complete");
    expect(outcomes(h.detail())).toEqual([["Authorize Visa", "Failed"], ["Authorize Amex", "Passed"], ["Receipt", "Passed"]]);
    const cancelled = await run([outlineRef(h.file, outline.name)], true);
    expect(cancelled.state).toBe("cancelled");
    expect(outcomes(h.detail())).toEqual([["Authorize Visa", "No result"], ["Authorize Amex", "Passed"], ["Receipt", "Passed"]]);

    const reloaded = new RunArtifactStore(saved, Logger.create());
    const reopened = await open({ file: h.file, content: splitFeature, runStore: reloaded });
    await reopened.story();
    expect(outcomes(reopened.detail())).toEqual(outcomes(h.detail()));

    expect((await run([block])).state).toBe("complete");
    expect(outcomes(h.detail())).toEqual([["Authorize Visa", "No result"], ["Authorize Amex", "Failed"], ["Receipt", "Passed"]]);
    await run([outline, block], true);
    expect(outcomes(h.detail())).toEqual([["Authorize Visa", "No result"], ["Authorize Amex", "No result"], ["Receipt", "Passed"]]);
  });

  it("keeps split evidence for an outline selected with a whole feature in another file", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const h = await open({ content: splitFeature, additionalFeatures: ["whole.feature"], runStore: store });
    const whole = path.join(path.dirname(h.file), "whole.feature");
    const snapshot = buildTraceabilitySnapshot([h.file, whole].map(filePath => ({
      filePath, scenarios: h.cases.filter(s => s.filePath === filePath),
    })), {}, h.shared.traceabilityAdapter.keyGrammar);
    const mapped = snapshot.links.map(link => link.scenario);
    const outline = mapped.find(ref => ref.filePath === h.file && ref.kind === "outline")!;
    const wholeOutline = mapped.find(ref => ref.filePath === whole && ref.kind === "outline")!;
    const wholeReceipt = scenarioRefFromScenario(h.cases.find(s => s.filePath === whole && s.name === "Receipt")!);
    const gateway = scopedRunGateway(h, store, mapped);
    store.append(passedScenarios(h));
    await h.story();
    const outcomes = () => h.detail().rows.map(row => [path.basename(row.source), row.name, row.status]);
    expect(h.detail().rows.map(row => row.status)).toEqual(Array(6).fill("Passed"));

    const selection = { kind: "multi-select", scenarios: [wholeOutline, wholeReceipt, outline] } as const;
    const intent = withExecutionClientContext({ mode: "run", targets: [
      { kind: "path", path: whole }, { kind: "scenario", scenario: outline },
    ] }, { selection, initiatedBy: "test-explorer" });
    expect((await startExecution(gateway, intent, { signal: AbortSignal.abort() })).state).toBe("cancelled");
    expect(outcomes()).toEqual([
      ["tmp.feature:7", "Authorize Visa", "No result"],
      ["tmp.feature:11", "Authorize Amex", "Passed"],
      ["tmp.feature:13", "Receipt", "Passed"],
      ["whole.feature:7", "Authorize Visa", "No result"],
      ["whole.feature:11", "Authorize Amex", "No result"],
      ["whole.feature:13", "Receipt", "No result"],
    ]);
    expect(store.latest()).toMatchObject({ selection, coverage: { splitBlocks: { [normalizePath(h.file)]: [9] } } });
    expect(store.latest()?.coverage?.scenarios).toBeUndefined();
  });

  it("keeps prior evidence for a scenario excluded from the prepared per-scenario run", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const h = await open({ content: splitFeature, runStore: store });
    const gateway = scopedRunGateway(h, store, []);
    store.append(passedScenarios(h));
    await h.story();
    const selected = [h.cases[0]!, h.cases[2]!].map(scenarioRefFromScenario);
    const excluded = selected[1]!;
    const decisions: PreflightDecision[] = [{ scenario: excluded, state: "unmapped", outcome: "exclude" }];
    const invocations = invocationsAfterExclusions(selected.map(ref => ({ kind: "scenario", ref })), [excluded]);
    const intent = withExecutionClientContext({ mode: "run", targets: executionTargets(invocations) },
      { selection: { kind: "multi-select", scenarios: selected }, decisions, initiatedBy: "traceability-tree" });
    expect((await startExecution(gateway, intent)).state).toBe("complete");
    expect(h.detail().rows.map(row => [row.name, row.status])).toEqual([
      ["Authorize Visa", "Failed"], ["Authorize Amex", "Passed"], ["Receipt", "Passed"],
    ]);
    expect((await startExecution(gateway, intent, { signal: AbortSignal.abort() })).state).toBe("cancelled");
    expect(h.detail().rows.map(row => [row.name, row.status])).toEqual([
      ["Authorize Visa", "No result"], ["Authorize Amex", "Passed"], ["Receipt", "Passed"],
    ]);
  });

  it("keeps another project's passes when an all-mapped project run is cancelled without exclusions", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const content = splitFeature.replace("@TEST_SHOP-6", "@TEST_QA-6").replace("@TEST_SHOP-7", "@TEST_OTHER-7");
    const h = await open({ content, runStore: store });
    const snapshot = h.getSnapshot();
    const gateway = scopedRunGateway(h, store, snapshot.links.map(link => link.scenario));
    store.append(passedScenarios(h));
    await h.story();
    expect(h.detail().rows.map(row => row.status)).toEqual(["Passed", "Passed", "Passed"]);

    const selection = { kind: "all-mapped", project: "QA" } as const;
    const { scenarios, invocations } = resolveBatchSelection(selection, snapshot, {
      projectOf: h.shared.traceabilityAdapter.keyGrammar.projectOf,
    });
    expect(scenarios.map(ref => [ref.kind, ref.line])).toEqual([["outline", 3]]);
    const intent = withExecutionClientContext({ mode: "run", targets: executionTargets(invocations) },
      { selection, initiatedBy: "traceability-tree" });
    expect((await startExecution(gateway, intent, { signal: AbortSignal.abort() })).state).toBe("cancelled");
    expect(h.detail().rows.map(row => [row.name, row.status])).toEqual([
      ["Authorize Visa", "No result"], ["Authorize Amex", "Passed"], ["Receipt", "Passed"],
    ]);
    expect(store.latest()?.coverage?.scenarios).toEqual(scenarios);
  });

  it.each(["complete", "cancelled"] as const)(
    "does not present older passes as current after an oversized %s run, including after reload", async state => {
      const saved = memento();
      const logger = Logger.create();
      const store = new RunArtifactStore(saved, logger);
      const h = await open({ runStore: store });
      const earlier = passedScenarios(h);
      store.append(earlier);
      await h.story();
      const outcomes = (view: ReturnType<typeof h.detail>) => view.rows.map(row => row.status);
      expect(outcomes(h.detail())).toEqual(["Passed", "Passed"]);

      const batch = store.beginBatch({ kind: "suite" });
      store.contributeShard(batch, { workingDir: path.dirname(h.file),
        command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace), success: false, exitCode: 1,
        details: [{ featurePath: h.file, lineNumber: 7, scenarioName: "Authorize Visa",
          outlineName: "Authorize <method>", status: "failed" }] });
      expect(store.sealBatch(batch, state)).toBeUndefined();
      expect(outcomes(h.detail())).toEqual(["No result", "No result"]);
      expect(h.detail().notice).toContain("Evidence from a recent run is unavailable");
      expect(runnableRuns(store.list()).map(run => run.id)).toEqual([earlier.id]);

      h.panel.dispose();
      const reloaded = new RunArtifactStore(saved, logger);
      const reopened = await open({ file: h.file, runStore: reloaded });
      await reopened.story();
      expect(outcomes(reopened.detail())).toEqual(["No result", "No result"]);
      const onlyVisa = reopened.cases[0]!;
      reopened.runHandler.mockImplementationOnce(() => {
        reloaded.append(passedScenarios(reopened, [onlyVisa], { kind: "scenario", scenario: scenarioRefFromScenario(onlyVisa) }));
      });
      await reopened.send({ type: "select", id: 0, selected: true });
      await reopened.send({ type: "run" });
      expect(reopened.runHandler.mock.calls[0]?.[0].include).toEqual([reopened.items[0]]);
      expect(outcomes(reopened.detail())).toEqual(["Passed", "No result"]);
      expect(reopened.detail().notice).toContain("Evidence from a recent run is unavailable");
      expect(runnableRuns(reloaded.list()).at(-1)?.id).toBe(earlier.id);
    });

  it("withholds stale passes behind an unreadable run until the examples are rerun", async () => {
    const key = "specwright.runArtifacts";
    const gapKey = `${key}.coverageGapAfter`;
    const saved = memento();
    const logger = Logger.create();
    const content = "Feature: Checkout\n\n  @REQ_SHOP-142 @TEST_SHOP-6\n  Scenario: Checkout\n    Given a valid card";
    const fixture = await open({ content, additionalFeatures: ["unrelated.feature"] });
    const checkout = fixture.cases[0]!;
    const earlier = passedScenarios(fixture, [checkout]);
    const future = {
      ...earlier, version: 2, id: "failed-checkout",
      results: earlier.results.map(result => ({ ...result, outcome: "failed" })),
    };
    await saved.update(key, [future, earlier]);
    fixture.panel.dispose();

    const store = new RunArtifactStore(saved, logger);
    const h = await open({ file: fixture.file, content, runStore: store });
    await h.story();
    expect(h.detail().rows).toMatchObject([{ name: "Checkout", status: "No result" }]);
    expect(h.detail().story).toMatchObject({ passed: 0 });
    expect(h.detail().notice).toContain("unavailable");

    const unrelated = fixture.cases[1]!;
    store.append(passedScenarios(fixture, [unrelated], { kind: "scenario", scenario: scenarioRefFromScenario(unrelated) }));
    expect(h.detail().rows).toMatchObject([{ name: "Checkout", status: "No result" }]);
    expect(saved.get(key)).toContainEqual(future);
    expect(saved.get(gapKey)).toBeUndefined();
    h.panel.dispose();

    const reloaded = new RunArtifactStore(saved, logger);
    const reopened = await open({ file: fixture.file, content, runStore: reloaded });
    await reopened.story();
    expect(reopened.detail().rows).toMatchObject([{ name: "Checkout", status: "No result" }]);
    expect(reopened.detail().story).toMatchObject({ passed: 0 });
    expect(reopened.detail().notice).toContain("unavailable");
    reopened.runHandler.mockImplementationOnce(() => reloaded.append(
      passedScenarios(reopened, [checkout], { kind: "scenario", scenario: scenarioRefFromScenario(checkout) })
    ));
    await reopened.send({ type: "select", id: 0, selected: true });
    await reopened.send({ type: "run" });
    expect(reopened.runHandler.mock.calls[0]?.[0].include).toEqual([reopened.items[0]]);
    expect(reopened.detail().rows).toMatchObject([{ name: "Checkout", status: "Passed" }]);
    expect(reopened.detail().story).toMatchObject({ passed: 1 });
    expect(reopened.detail().notice).not.toContain("Evidence from a recent run is unavailable");
  });

  it("warns about an oversized first run until a completed run is retained", async () => {
    const store = new RunArtifactStore(memento(), Logger.create());
    const h = await open({ runStore: store });
    await h.story();
    const oversized = new ArtifactBuilder({ kind: "suite" });
    oversized.addShard({ workingDir: path.dirname(h.file),
      command: "x".repeat(EXECUTION_LIMITS.artifactBytesPerWorkspace), success: true, exitCode: 0, details: [] });
    store.append(oversized.seal("complete"));
    expect(h.detail().rows.map(row => row.status)).toEqual(["No result", "No result"]);
    expect(h.detail().notice).toContain("Evidence from a recent run is unavailable");
    store.append(new ArtifactBuilder({ kind: "suite" }).seal("cancelled"));
    expect(h.detail().notice).toContain("Evidence from a recent run is unavailable");
    store.append(passedScenarios(h));
    expect(h.detail().rows.map(row => row.status)).toEqual(["Passed", "Passed"]);
    expect(h.detail().notice).toBe("");
  });

  it("opens only the unique failure for this source line in the same retained run", async () => {
    const h = await open();
    const builder = new ArtifactBuilder({ kind: "suite" });
    builder.addShard({ workingDir: path.dirname(h.file), command: "run", success: false, exitCode: 1,
      fileVersions: new Map([[normalizePath(h.file), h.version]]), details: [{
        featurePath: h.file, lineNumber: 10, scenarioName: "Receipt", status: "failed",
      }] });
    const run = { ...builder.seal("complete"), startedAt: Date.now() + 1000 };
    artifacts.push(run);
    const failure = { id: "failure", name: "Receipt", sourceRoot: path.dirname(h.file), source: path.basename(h.file),
      sourceLine: 10, outcome: "failed", attempt: 0, evidence: [], steps: [], error: "Declined",
      report: { kind: "linked", key: "SHOP-305", site: "fixture.atlassian.net" } } as const;
    const record: DefectRun = { id: run.id, name: "Run", count: 1, omitted: 0, pinned: false, status: "failed",
      createdAt: run.startedAt, failures: [failure] };
    h.defects.push(record);
    h.change.fire();
    await h.story("SHOP-143");
    expect(h.detail().rows[0]).toMatchObject({ status: "Failed", failure: "SHOP-305" });
    const execute = vi.spyOn(vscode.commands, "executeCommand");
    await h.send({ type: "failure", id: 2 });
    expect(execute).toHaveBeenCalledWith("playwrightBddRunner.showDefects", { runId: run.id, failureId: "failure" });
    h.defects[0] = { ...record, failures: [failure, { ...failure, id: "other" }] };
    h.change.fire();
    expect(h.detail().rows[0]?.failure).toBeUndefined();
    await h.send({ type: "failure", id: 2 });
    expect(execute).toHaveBeenCalledOnce();
    const interrupted = new ArtifactBuilder({ kind: "suite" }).seal("partial");
    const selection = { kind: "suite", scenarios: { unexpected: true } } as const;
    artifacts.unshift({ ...interrupted, selection });
    h.change.fire();
    expect(h.detail().rows[0]?.status).toBe("No result");
  });

  it.each([
    ["stories", "Story Explorer", "openStoryExplorer", "openCoverage", "Coverage"],
    ["coverage", "Coverage", "openCoverage", "openStoryExplorer", "Story Explorer"],
  ] as const)("restores %s context through the same command after following an exact failure", async (
    origin, listHeading, openCommand, otherCommand, otherHeading,
  ) => {
    const { key, fields } = jiraSpw46.response;
    const cases = Array.from({ length: 51 }, (_, index) => `      | ${index + 1} |`).join("\n");
    const h = await open({ content: `Feature: Jira criteria
  @REQ_${key} @AC_${key}_1
  Scenario Outline: Read card <number>
    Given a Jira story with numbered criteria
    Examples:
      | number |
${cases}
  @REQ_${key} @AC_${key}_1
  Scenario: Check a different story
    Given a different Jira story
` });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(jiraSpw46.response)));
    const name = "Read card 51";
    const sourceLine = 57;
    const first = h.cases.find(item => item.lineNumber === 7)!;
    const last = h.cases.find(item => item.lineNumber === sourceLine)!;
    const builder = new ArtifactBuilder({ kind: "suite" });
    builder.addShard({
      workingDir: path.dirname(h.file), command: "run", success: false, exitCode: 1,
      fileVersions: new Map([[normalizePath(h.file), h.version]]),
      details: [first, last].map(item => ({
        featurePath: h.file, lineNumber: item.lineNumber, scenarioName: item.name,
        outlineName: "Read card <number>", status: "failed",
      })),
    });
    const run = { ...builder.seal("complete"), startedAt: Date.now() + 1000 };
    artifacts.push(run);
    h.defects.push({
      id: run.id, name: "Card checks", count: 2, omitted: 0, pinned: false, status: "failed", createdAt: run.startedAt,
      failures: ([[7, "other-card", "SPW-45"], [sourceLine, "selected-card", "SPW-44"]] as const).map(([line, id, report]) => ({
        id, name: "Card check", sourceRoot: path.dirname(h.file), source: path.basename(h.file),
        sourceLine: line, outcome: "failed", attempt: 0, evidence: [], steps: [], error: "Wrong criterion text",
        report: { kind: "linked", key: report, site: "fixture.atlassian.net" },
      })),
    });
    h.change.fire();
    const openDefects = vi.fn();
    const handlers = captureHandlers({ ...h.shared, stories: h.panel, defects: { open: openDefects } });
    const execute = vi.spyOn(vscode.commands, "executeCommand").mockImplementation(
      ((command: string, ...args: unknown[]) => handlers.get(command)!(...args)) as typeof vscode.commands.executeCommand,
    );
    const invoke = (command: string) => vscode.commands.executeCommand(`playwrightBddRunner.${command}`);
    const failureButton = `[aria-label^="Open failure for ${name}"]`;
    const checkbox = `#rows input[aria-label^="Select ${name}"]`;
    const assertFailure = ({ find }: Awaited<ReturnType<typeof mountStoryPanel>>) => {
      expect(find("#heading").textContent).toBe(`${key} · ${fields.summary}`);
      expect(find<HTMLSelectElement>("#criterion").selectedOptions[0]?.text).toBe("AC1 · Read numbered criteria and their complete review text");
      expect(find<HTMLInputElement>("#query").value).toBe("Read card");
      expect(find("#range").textContent).toContain("Page 2 of 2");
      expect(find("#rows tr strong").textContent).toBe(name);
      expect(find<HTMLInputElement>(checkbox).checked).toBe(true);
      expect(find("#selected").textContent).toBe("1 selected");
      expect(find(failureButton).textContent).toBe("SPW-44");
    };

    await invoke(openCommand);
    const before = await mountStoryPanel(h);
    try {
      await before.ready();
      await before.search(key);
      expect(before.find("#heading").textContent).toBe(listHeading);
      await before.click(".story-key");
      await before.click("#jira");
      await before.select("#criterion", "AC-1");
      await before.search("Read card");
      await before.click("#next");
      await before.click(checkbox);
      assertFailure(before);
      await before.click(failureButton);
      const target = { runId: run.id, failureId: "selected-card" };
      expect(execute).toHaveBeenCalledWith("playwrightBddRunner.showDefects", target);
      expect(openDefects).toHaveBeenCalledExactlyOnceWith(target);
    } finally {
      before.close();
    }

    const reveals = h.host.__revealCount;
    await invoke(openCommand);
    expect(windowStub.__webviewPanels.at(-1)).toBe(h.host);
    expect(h.host.__revealCount).toBe(reveals + 1);
    const after = await mountStoryPanel(h);
    try {
      await after.ready();
      assertFailure(after);
      expect(after.find(".source-button").textContent).toBe(`${h.file}:${sourceLine}`);
      const showSource = vi.spyOn(vscode.window, "showTextDocument");
      await after.click(".source-button");
      expect(showSource).toHaveBeenCalledExactlyOnceWith(h.items[50]!.uri, {
        selection: new vscode.Range(56, 0, 56, 0), preview: false,
      });

      await after.click("#back");
      expect(after.find("#heading").textContent).toBe(listHeading);
      expect(after.find<HTMLInputElement>("#query").value).toBe(key);
      await invoke(openCommand);
      after.show();
      expect(after.find<HTMLInputElement>("#query").value).toBe(key);
      await after.click(`#${origin}`);
      expect(after.find<HTMLInputElement>("#query").value).toBe("");
      await after.click(".story-key");
      await invoke(otherCommand);
      after.show();
      expect(after.find("#heading").textContent).toBe(otherHeading);
      expect(after.find<HTMLInputElement>("#query").value).toBe("");
    } finally {
      after.close();
    }
  });

  it("never treats a text ID as a matching Jira subtask key when the text field is missing", async () => {
    const h = await open();
    const scenario = { ...h.cases[0]!, tags: ["@REQ_SHOP-142", "@AC_SHOP-142_123", "@AC_SHOP-142_0123"] };
    const jira = new Map([["SHOP-142", { title: "Payment", readable: false, notice: "",
      criteria: new Map([["AC-123", { label: "Subtask" }]]), children: new Set(["AC-123"]) }]]);
    const { stories } = storyCatalog([{ scenario, source: h.file, version: h.version }],
      h.shared.traceabilityAdapter.keyGrammar, undefined, jira, [], []);
    expect(stories.get("SHOP-142")!.criteria.get("AC-123")!.total).toBe(0);
    expect([...stories.get("SHOP-142")!.criteria.keys()]).toEqual(["AC-123"]);
  });

  it("shares a bounded tag preview across thousands of story links per example", async () => {
    const h = await open();
    const tags = Array.from({ length: 5000 }, (_, i) => `@REQ_SHOP-${i + 1}`);
    const targets = Array.from({ length: 10 }, () => ({
      scenario: { ...h.cases[0]!, tags }, source: h.file, version: h.version,
    }));
    const { stories } = storyCatalog(targets, h.shared.traceabilityAdapter.keyGrammar, undefined, new Map(), [], []);
    const first = stories.get("SHOP-1")!.rows;
    expect(first).toHaveLength(10);
    expect(first[0]!.tags.at(-1)).toBe("+4970 more tags");
    expect(first[0]!.tags).toBe(stories.get("SHOP-5000")!.rows[0]!.tags);
  });

  it("uses an explicit Jira read with Xray off, keeps gaps separate and discards disconnected details", async () => {
    const h = await open();
    const transport = vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
      summary: "Payments", description: "AC-CARD: Authorize card\nAC-NEW: Future",
      subtasks: [{ key: "SHOP-143", fields: { summary: "Receipt", issuetype: { name: "Acceptance Criterion" } } }],
    } }));
    vi.stubGlobal("fetch", transport);
    await h.story();
    expect(transport).not.toHaveBeenCalled();
    await h.send({ type: "jira" });
    expect(transport).toHaveBeenCalledWith("https://fixture.atlassian.net/rest/api/3/issue/SHOP-142?fields=summary,subtasks,description",
      expect.objectContaining({ method: "GET", redirect: "error" }));
    expect(h.detail().story).toMatchObject({ title: "Payments", criteria: 3, unmapped: 1, total: 3 });
    await h.send({ type: "filter", criterion: "SHOP-143" });
    expect(h.detail().rows.map(r => r.name)).toEqual(["Receipt"]);
    await h.send({ type: "filter", criterion: "AC-NEW" });
    expect(h.detail().rows).toEqual([]);
    h.reset.fire();
    expect(h.detail().story.title).toBeUndefined();
    expect(h.detail().rows).toHaveLength(2);
    h.getJiraCredentials.mockResolvedValue(undefined);
    await h.send({ type: "jira" });
    expect(h.view().notice).toContain("unavailable");
    expect(transport).toHaveBeenCalledOnce();
  });

  it("preserves selection, loaded criteria and a reviewed link across unrelated settings changes", async () => {
    const configuration = new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
    vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation(configuration.event);
    const changeSetting = (changed: string) => configuration.fire({
      affectsConfiguration: setting => changed === setting || changed.startsWith(`${setting}.`),
    });
    const h = await open();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
      summary: "Payments", description: "AC-NEXT: Pay later", subtasks: [],
    } })));
    await h.story();
    await h.send({ type: "jira" });
    await h.send({ type: "select", id: 0, selected: true });
    const selection = h.detail();
    expect(selection).toMatchObject({ selected: 1, criteria: [
      expect.objectContaining({ id: "AC-NEXT", label: "Pay later" }), expect.objectContaining({ id: "AC-CARD", total: 2 })] });
    changeSetting("playwrightBddRunner.testInsights.retentionDays");
    expect(h.detail()).toEqual(selection);
    await h.send({ type: "linkCriterion" });
    await h.send({ type: "linkCheck", id: "AC-NEXT", checked: true });
    const review = await h.send({ type: "linkScope", id: 1 });
    expect(review.form?.tags).toEqual(["@REQ_SHOP-142", "@AC_SHOP-142_NEXT"]);
    changeSetting("playwrightBddRunner.testInsights.retentionDays");
    expect(h.view()).toEqual(review);
    changeSetting("playwrightBddRunner.stories.criteriaField");
    expect(h.detail().form).toBeUndefined();
    expect(h.detail().selected).toBe(0);
    expect(h.detail().story.title).toBeUndefined();
    expect(h.detail().criteria.map(criterion => criterion.id)).toEqual(["AC-CARD"]);
  });

  it.each([{ stale: true }, { truncated: true }, { errors: ["incomplete"] }, { syncedAt: 13 }])(
    "rechecks remote scope before running and keeps local mappings %j", async change => {
      const h = await open({ xray: true });
      await h.story("SHOP-777");
      expect(h.detail().rows[0]?.tags).toContain("Xray · SHOP-777");
      await h.send({ type: "select", id: 0, selected: true });
      h.getMetadata.mockReturnValue({ ...h.metadata, ...change });
      await h.send({ type: "run" });
      expect(h.runHandler).not.toHaveBeenCalled();
      expect(h.detail().rows).toEqual([]);
      await h.send({ type: "back" });
      await h.story();
      expect(h.detail().rows).toHaveLength(2);
    }
  );

  it("keeps discovery warnings visible while browsing stories until discovery recovers", async () => {
    const h = await open({});
    const warning = "Test discovery is incomplete. Could not parse broken.feature.";
    h.overviewSnapshot.mockResolvedValueOnce({ warning });
    await h.send({ type: "refresh" });
    expect(h.view().notice).toContain(warning);
    await h.story();
    expect(h.detail().rows).toHaveLength(2);
    expect(h.detail().notice).toContain(warning);
    await h.send({ type: "refresh" });
    expect(h.view().notice).not.toContain(warning);
  });

  it("recovers discovery, suppresses a different tenant's mappings and gates the board", async () => {
    const h = await open({ xray: true, error: true, site: "other.atlassian.net" });
    expect(h.view().notice).toContain("retry");
    await h.send({ type: "refresh" });
    await h.story("SHOP-777");
    expect(h.view().view).toBe("stories");
    const execute = vi.spyOn(vscode.commands, "executeCommand");
    await h.send({ type: "xray" });
    expect(execute).toHaveBeenCalledWith("playwrightBddRunner.traceability.openBoard");
    h.discovery.fire();
    await vi.waitFor(() => expect(h.view().busy).toBe(false));
    await h.story();
    expect(h.detail().rows).toHaveLength(2);
  });

  it("checks capacity before requesting credentials and still refreshes previously loaded stories", async () => {
    const h = await open();
    const fetchStory = vi.fn(async (url: string) => Response.json({
      key: new URL(url).pathname.split("/").at(-1), fields: { summary: "Checkout", description: null },
    }));
    vi.stubGlobal("fetch", fetchStory);
    const load = async (key: string) => {
      await h.send({ type: "search", query: key });
      await h.story(key);
      await h.send({ type: "jira" });
    };
    for (let i = 1; i <= 50; i++) {
      await load(`SHOP-${1000 + i}`);
      await h.send({ type: "back" });
    }
    await load("SHOP-2000");
    expect(h.view().notice).toContain("50 loaded");
    expect(h.getJiraCredentials).toHaveBeenCalledTimes(50);
    await h.send({ type: "back" });
    await load("SHOP-1001");
    expect(fetchStory).toHaveBeenCalledTimes(51);
    expect(h.detail().story.title).toBe("Checkout");
  });

  it("finds an untagged Jira key without inventing a mapping", async () => {
    const h = await open();
    await h.send({ type: "search", query: "shop-999" });
    await h.story("SHOP-999");
    expect(h.detail().story.total).toBe(0);
    await h.send({ type: "back" });
    await h.send({ type: "search", query: "unrelated" });
    expect(h.view().total).toBe(0);
    expect(new StoryBrowser().visibleRow(0)).toBeUndefined();
  });

  it("shows a Jira refusal without claiming that an unmapped story has no criteria", async () => {
    const h = await open();
    const transport = vi.fn(async () => Response.json({ key: "SHOP-999", id: "100", fields: {
      summary: "Payment receipts", description: "AC-RECEIPT: Email a receipt",
    } }));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.search("shop-999");
      await page.click('[aria-label="Open story SHOP-999"]');
      expect(page.find("#jira-notice").textContent).toContain("Load Jira details");
      await page.click("#jira");
      expect(page.find("#heading").textContent).toBe("SHOP-999 · Payment receipts");
      await page.select("#criterion", "AC-RECEIPT");
      expect(page.find<HTMLSelectElement>("#criterion").selectedOptions[0]?.textContent).toContain("Email a receipt");
      expect(page.find("#criterion-note").textContent).toContain("Mapping gap");

      transport.mockResolvedValueOnce(Response.json({ message: "private diagnostic" }, { status: 403 }));
      await page.click("#jira");
      expect(page.find("#notice").textContent).toContain("HTTP 403");
      expect(page.find("#heading").textContent).toBe("SHOP-999");
      expect(page.find("#criterion-field").hidden).toBe(true);
      expect(page.find("#criterion-note").hidden).toBe(true);
      await page.click("#back");
      expect(page.find("#rows").textContent).toMatch(/SHOP-999.*No known criteria/);
    } finally {
      page.close();
    }
  });

  it("limits messages to the rendered revision and rejects commands, paths and non-integer IDs", () => {
    for (const value of [null, {}, { type: "source", id: "0" }, { type: "story", key: "SHOP-1" },
      { type: "page", page: -1 }, { type: "page", page: 2.1 }, { type: "source", id: 0, path: "/other" },
      { type: "select", id: 1, selected: 1 }, { type: "search", query: "x".repeat(201) }, { type: "exec" }]) {
      expect(isStoryAction(value && { ...value, revision: 1 }, 1)).toBe(false);
    }
  });
});

it("keeps selection across pages within the same filter and rejects actions outside the visible page", async () => {
  const h = await open();
  const { storyCatalog } = await import("../../stories/story-catalog");
  const targets = Array.from({ length: 101 }, (_, id) => ({
    item: h.items[0]! as unknown as vscode.TestItem, version: h.version, source: `payments:12${id}`,
    scenario: { ...h.cases[0]!, name: `Card ${id}`, lineNumber: id + 1, substitutedName: `Card ${id}` },
  }));
  const { stories } = storyCatalog(targets, h.shared.traceabilityAdapter.keyGrammar, undefined, new Map(), [], []);
  const browser = new StoryBrowser();
  const state = { jira: false, jiraNotice: "", xray: false, busy: false, notice: "" };
  const render = () => browser.render(stories, state);
  render();
  browser.navigate({ type: "story", key: "SHOP-142", criterion: "" });
  expect(render()).toMatchObject({ total: 101, page: 1 });
  browser.navigate({ type: "select", id: 0, selected: true });
  browser.navigate({ type: "page", page: 3 });
  expect(render()).toMatchObject({ rows: [{ id: 100, selected: false }], selected: 1 });
  browser.navigate({ type: "select", id: 0, selected: false });
  expect(browser.selected.size).toBe(1);
  browser.navigate({ type: "select", id: 100, selected: true });
  browser.navigate({ type: "select", id: 100, selected: false });
  browser.navigate({ type: "clear" });
  browser.navigate({ type: "search", query: "payments:12100" });
  expect(render()).toMatchObject({ total: 1, page: 1, selected: 0 });
  browser.navigate({ type: "filter", criterion: "wrong" });
  browser.navigate({ type: "coverage" });
  browser.navigate({ type: "search", query: "CARD" });
  expect(render()).toMatchObject({ total: 1 });
  browser.navigate({ type: "story", key: "SHOP-142", criterion: "AC-CARD" });
  expect(render()).toMatchObject({ origin: "coverage", criterion: "AC-CARD", total: 101 });
  browser.navigate({ type: "back" });
  browser.navigate({ type: "stories" });
  browser.navigate({ type: "search", query: "Card 100" });
  expect(render()).toMatchObject({ total: 1 });
});

it("keeps local AC tags with a missing field, blocks duplicate IDs and refuses competing subtask parents", async () => {
  const h = await open();
  const task = { key: "SHOP-143", fields: { summary: "Receipt", issuetype: { name: "Acceptance Criterion" } } };
  const read = vi.fn()
    .mockResolvedValueOnce(Response.json({ key: "SHOP-142", fields: { summary: "Cards", subtasks: [task] } }))
    .mockResolvedValueOnce(Response.json({ key: "SHOP-222", fields: { summary: "Refund", subtasks: [task] } }))
    .mockResolvedValueOnce(Response.json({ key: "SHOP-142", fields: { summary: "Cards", description: "AC-CARD: One\nAC-CARD: Two" } }));
  vi.stubGlobal("fetch", read);
  await h.story();
  await h.send({ type: "jira" });
  expect(h.detail().criteria.map(c => c.id)).toEqual(["SHOP-143", "AC-CARD"]);
  expect(h.detail().jiraNotice).toContain("unavailable");
  await h.send({ type: "back" });
  await h.send({ type: "search", query: "SHOP-222" });
  await h.story("SHOP-222");
  await h.send({ type: "jira" });
  expect(h.detail().rows).toEqual([]);
  const conflict = (await h.send({ type: "linkCriterion" })).form!;
  expect(conflict.criteria).toEqual([]);
  expect(conflict.hint).toContain("conflicting parents");
  await h.send({ type: "linkScope", id: 0 });
  expect((await h.send({ type: "linkCheck", id: "SHOP-143", checked: true })).form?.tags).toEqual([]);
  await h.send({ type: "linkCancel" });
  await h.send({ type: "back" });
  await h.send({ type: "search", query: "Cards" });
  await h.story();
  expect(h.detail().rows).toHaveLength(2);
  await h.send({ type: "jira" });
  expect(h.detail().criteria).toMatchObject([{ id: "AC-CARD", label: "Local mapping, no unique match found in Jira", total: 2 }]);
  expect(h.detail().jiraNotice).toContain("Duplicate");
  expect(h.detail().story.criteria).toBe(0);
  expect((await h.send({ type: "linkCriterion" })).form?.criteria).toEqual([]);
  await h.send({ type: "linkScope", id: 0 });
  expect((await h.send({ type: "linkCheck", id: "AC-CARD", checked: true })).form).toMatchObject({ selected: [], tags: [] });
});

it("surfaces run errors and refuses source, board and failure actions without a matching row", async () => {
  const h = await open();
  const command = vi.spyOn(vscode.commands, "executeCommand");
  await h.send({ type: "xray" });
  await h.send({ type: "source", id: 0 });
  await h.send({ type: "jira" });
  await h.story();
  await h.send({ type: "failure", id: 0 });
  expect(command).not.toHaveBeenCalled();
  await h.send({ type: "select", id: 0, selected: true });
  vi.spyOn(h.shared.executionGateway, "running", "get").mockReturnValueOnce(true);
  await h.send({ type: "run" });
  expect(h.view().notice).toContain("unavailable");
  h.runHandler.mockRejectedValueOnce(new Error("failed"));
  await h.send({ type: "run" });
  expect(h.view().notice).toContain("could not finish");
  expect(h.view().busy).toBe(false);
});

it("discards in-flight Jira data when credentials or the panel are retired", async () => {
  const h = await open();
  await h.story();
  let finish!: () => void;
  h.getJiraCredentials.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  const pending = h.send({ type: "jira" });
  await vi.waitFor(() => expect(h.getJiraCredentials).toHaveBeenCalledOnce());
  await h.send({ type: "jira" });
  expect(h.getJiraCredentials).toHaveBeenCalledOnce();
  h.reset.fire();
  finish();
  await pending;
  expect(h.view().busy).toBe(false);
  expect(h.detail().story.title).toBeUndefined();
});

describe("story linking form", () => {
  function editor(initial = feature) {
    let text = initial;
    const doc = {
      version: 1, isDirty: false, isClosed: false, eol: vscode.EndOfLine.LF, getText: () => text,
      lineAt: (n: number) => ({ text: text.split("\n")[n] }),
      save: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(doc as unknown as vscode.TextDocument);
    const apply = vi.spyOn(vscode.workspace, "applyEdit").mockImplementation(async edit => {
      text = applyWsEdit(text, (edit as unknown as { __entries: EditEntry[] }).__entries);
      doc.isDirty = true;
      doc.version++;
      return true;
    });
    return { doc, apply };
  }

  const keyField = (value: string) => ({ type: "linkField", field: "key", value } as const);
  const local = (value: string) => ({ type: "linkField", field: "localId", value } as const);
  const scope = (id: number) => ({ type: "linkScope", id } as const);
  const save = (preview: number) => ({ type: "linkSave", preview } as const);

  it("keeps the visible criterion and target after a failed form reload and requires a fresh preview to save", async () => {
    const h = await open();
    const { apply, doc } = editor();
    const transport = vi.fn(async () => Response.json({ id: "100", key: "SHOP-142", fields: {
      summary: "Card payments", description: "AC-REFUND: Refund a duplicate payment",
    } }));
    vi.stubGlobal("fetch", transport);
    const page = await mountStoryPanel(h);
    try {
      await page.ready();
      await page.click('[aria-label="Open story SHOP-142"]');
      await page.click("#linkCriterion");
      await page.click("#link-load");
      await page.select("#link-scope", "1");
      const check = '#link-criteria input[value="AC-REFUND"]';
      await page.click(check);
      const preview = h.view().form!.preview;
      expect(page.find("#link-target").textContent).toMatch(/Receipt .*:10/);
      expect(page.find("#link-preview").textContent).toContain("@AC_SHOP-142_REFUND");

      transport.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "120" } }));
      await page.click("#link-load");
      expect(page.find("#link-error").textContent).toContain("stale");
      expect(page.find("#link-criteria").textContent).toContain("Refund a duplicate payment");
      expect(page.find<HTMLInputElement>(check).checked).toBe(true);
      expect(page.find<HTMLButtonElement>("#link-save").disabled).toBe(true);
      expect(page.find<HTMLButtonElement>("#link-load").disabled).toBe(false);
      await h.send(save(preview));
      await h.send(save(h.view().form!.preview));
      expect(apply).not.toHaveBeenCalled();

      await page.click("#link-load");
      await page.click(check);
      await page.click("#link-save");
      expect(doc.getText()).toBe(feature.replace("  @REQ_SHOP-143\n", "  @REQ_SHOP-143 @REQ_SHOP-142 @AC_SHOP-142_REFUND\n"));
      expect(h.refreshExternalRunSource).toHaveBeenCalledExactlyOnceWith(h.file);
      expect(page.find("#link-form").hidden).toBe(true);
    } finally {
      page.close();
    }
  });

  it("loads all five captured Jira criteria and credits only the linked, reviewed scenario", async () => {
    const { key, fields } = jiraSpw46.response;
    const [, ...definitionBlocks] = fields.description.content;
    const titles = definitionBlocks.filter(block => block.type === "paragraph")
      .map(block => block.content[0]!.text.replace(/^AC\d+- /, ""));
    const steps = definitionBlocks[1]!.content[0]!.text;
    const content = `Feature: Jira criteria
  @REQ_SPW-46
  Scenario: Read the numbered criteria
    Given a Jira story with numbered criteria
  @REQ_SPW-46
  Scenario: Read a different story
    Given a different Jira story
`;
    const h = await open({ content });
    const { doc } = editor(content);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(jiraSpw46.response)));
    const { click, select, find, show, close } = await mountStoryPanel(h);
    try {
      await h.story(key);
      show();
      await click("#jira");
      expect(find("#heading").textContent).toBe(`${key} · ${fields.summary}`);
      expect(Array.from(find<HTMLSelectElement>("#criterion").options, option => [option.value, option.text])).toEqual([
        ["", "All tests"],
        ...titles.map((title, index) => [`AC-${index + 1}`, `AC${index + 1} · ${title} (mapping gap)`]),
      ]);

      await click("#linkCriterion");
      await select("#link-scope", "0");
      expect(find("#link-target").textContent).toContain("Read the numbered criteria");
      await click('#link-criteria input[value="AC-1"]');
      expect(find("#link-preview").textContent).toBe("@AC_SPW-46_1");
      await click("#link-save");
      expect(doc.getText()).toBe(content.replace("@REQ_SPW-46\n", "@REQ_SPW-46 @AC_SPW-46_1\n"));
      expect(h.refreshExternalRunSource).toHaveBeenCalledWith(h.file);
      fs.writeFileSync(h.file, doc.getText());
      const linked = { ...h.shared.featureParser.parseFeatureContent(doc.getText())!.scenarios[0]!, filePath: h.file };
      h.versions.set(h.file, sourceFileVersion(h.file)!);
      h.cases[0] = linked;
      h.testIdToScenarioMap.set(h.items[0]!.id, linked);
      h.discovery.fire();
      await vi.waitFor(() => expect(h.view().busy).toBe(false));
      show();

      await select("#criterion", "AC-1");
      expect(find("#rows").textContent).toMatch(/Read the numbered criteria.*Review needed/);
      await click('[aria-label^="Review criterion link for Read the numbered criteria"]');
      const [, criterion, savedScenario] = find("#review-text").querySelectorAll("pre");
      expect(criterion?.textContent).toBe(`${titles[0]}\n${steps}`);
      expect(savedScenario?.textContent).toContain("Scenario: Read the numbered criteria\n    Given a Jira story with numbered criteria");
      await click("#review-save");
      expect(find("#rows").textContent).toContain("Rerun needed");

      h.runHandler.mockImplementationOnce(() => {
        artifacts.push(passedScenarios(h, [linked], { kind: "scenario", scenario: scenarioRefFromScenario(linked) }));
        h.change.fire();
      });
      await click('#rows input[type="checkbox"]');
      await click("#run");
      expect(h.runHandler.mock.calls[0]?.[0].include).toEqual([h.items[0]]);
      expect(find("#rows").textContent).toMatch(/Read the numbered criteria.*Passed.*Current/);
      const source = vi.spyOn(vscode.window, "showTextDocument");
      await click("#rows .source-button");
      expect(source).toHaveBeenCalledExactlyOnceWith(h.items[0]!.uri, {
        selection: new vscode.Range(2, 0, 2, 0), preview: false,
      });
      await click("#back");
      await click("#coverage");
      const coverage = Array.from(find("#rows").querySelectorAll("tr"), row => row.textContent);
      expect(coverage).toEqual([
        expect.stringContaining("1 current pass"),
        ...Array.from({ length: 4 }, () => expect.stringContaining("Mapping gap")),
      ]);
    } finally {
      close();
    }
  });

  it("shows the Jira spelling and saves a canonical tag without duplicating an older alias", async () => {
    const content = `Feature: Cards
  @REQ_SPW-41 @AC_SPW-41_01
  Scenario: Existing approval
    Given a card
  @REQ_SPW-41
  Scenario: New approval
    Given a card
`;
    const h = await open({ content });
    const { doc } = editor(content);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SPW-41", fields: {
      summary: "Cards", description: "AC01: Approve the card",
    } })));
    await h.story("SPW-41");
    await h.send({ type: "linkCriterion" });
    await h.send({ type: "linkLoad" });
    expect(h.view().form?.criteria).toEqual([{ id: "AC-1", displayId: "AC01", label: "Approve the card" }]);
    await h.send(scope(0));
    expect((await h.send({ type: "linkCheck", id: "AC-1", checked: true })).form).toMatchObject({ tags: [], hint: "This mapping already exists. No changes needed." });
    const preview = (await h.send(scope(1))).form!;
    expect(preview.tags).toEqual(["@AC_SPW-41_1"]);
    await h.send(save(preview.preview));
    expect(doc.getText()).toBe(content.replace("@REQ_SPW-41\n", "@REQ_SPW-41 @AC_SPW-41_1\n"));
    expect(h.refreshExternalRunSource).toHaveBeenCalledWith(h.file);
  });

  it("adds only the reviewed tags, keeps the prior requirement and refreshes one file", async () => {
    const h = await open();
    const { doc, apply } = editor();
    await h.story();
    await h.send({ type: "linkCriterion" });
    const form = (await h.send(scope(1))).form!;
    expect(form.scopes.map(s => s.label)).toEqual(["Authorize <method> · Examples", "Receipt"]);
    expect(form.fixedStory).toBe(true);
    await h.send(keyField("OTHER-2"));
    await h.send({ type: "linkCheck", id: "FORGED-2", checked: true });
    await h.send({ type: "linkCheck", id: "AC-CARD", checked: true });
    expect((await h.send(local("bad @TEST_HACK-1"))).form?.tags).toEqual([]);
    const review = (await h.send(local("ac-receipt"))).form!;
    expect(review.tags).toEqual(["@REQ_SHOP-142", "@AC_SHOP-142_CARD", "@AC_SHOP-142_RECEIPT"]);
    await h.send(save(form.preview));
    expect(apply).not.toHaveBeenCalled();
    await h.send(save(review.preview));
    expect(doc.getText()).toEqual(feature.replace("@REQ_SHOP-143", "@REQ_SHOP-143 " + review.tags.join(" ")));
    expect(doc.save).toHaveBeenCalledOnce();
    expect(h.refreshExternalRunSource).toHaveBeenCalledWith(h.file);
    expect(h.view().form).toBeUndefined();
    expect(h.getJiraCredentials).not.toHaveBeenCalled();
  });

  it("scopes the board to the exact file, honors synced links and cancels without a write", async () => {
    const h = await open({ xray: true });
    const { apply } = editor();
    const name = "Authorize <method>";
    const ref = { filePath: h.file, line: 3, name, kind: "outline" } as const;
    await h.panel.linkFromBoard({ ...ref, line: 19 }, "story");
    expect(h.view().form?.error).toContain("No matching");
    await h.panel.linkFromBoard(ref, "story");
    expect(h.view().form?.target).toContain("All 2 examples");
    expect((await h.send(keyField("shop-777"))).form?.hint).toContain("already");
    expect((await h.send(keyField("SHOP-142"))).form?.tags).toEqual([]);
    expect((await h.send(keyField("bad"))).form?.tags).toEqual([]);
    const next = (await h.send(keyField("SHOP-805"))).form!;
    expect(next.tags).toEqual(["@REQ_SHOP-805"]);
    h.getMetadata.mockReturnValue({ ...h.metadata, stale: true });
    expect((await h.send(save(next.preview))).form?.error).toContain("changed");
    await h.send({ type: "linkCancel" });
    expect(h.view().form).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  });

  it("reuses the Jira child key and writes one Examples tag without touching the outline", async () => {
    const h = await open();
    const { doc } = editor();
    await h.story();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
      summary: "Cards", description: "AC-CARD: Pay by card", subtasks: [
        { key: "SHOP-500", fields: { issuetype: { name: "Acceptance Criterion" }, summary: "Pay" } },
      ],
    } })));
    await h.send({ type: "linkCriterion" });
    await h.send({ type: "linkField", field: "query", value: "Authorize" });
    expect((await h.send(scope(1))).form?.scopeId).toBe(-1);
    await h.send(scope(0));
    await h.send({ type: "linkLoad" });
    expect(h.view().form?.local).toBe(false);
    await h.send(local("FAKE"));
    await h.send({ type: "linkCheck", id: "AC-CARD", checked: true });
    expect(h.view().form?.hint).toContain("already");
    const review = (await h.send({ type: "linkCheck", id: "SHOP-500", checked: true })).form!;
    expect(review.tags).toEqual(["@REQ_SHOP-500"]);
    await h.send(save(review.preview));
    expect(doc.getText()).toBe(feature.replace("    Examples:", "    @REQ_SHOP-500\n    Examples:"));
  });

  it("refuses changed files, dirty buffers and rejected saves without claiming success", async () => {
    const h = await open();
    const { apply, doc } = editor();
    await h.story();
    await h.send({ type: "linkStory" });
    const review = (await h.send(scope(1))).form!;
    doc.isDirty = true;
    expect((await h.send(save(review.preview))).form?.error).toContain("save the feature");
    expect(apply).not.toHaveBeenCalled();
    doc.isDirty = false;
    apply.mockResolvedValueOnce(false);
    const retry = (await h.send(scope(1))).form!;
    expect((await h.send(save(retry.preview))).form?.error).toContain("Could not save");
    fs.appendFileSync(h.file, "# external edit\n");
    const stale = (await h.send(scope(1))).form!;
    expect((await h.send(save(stale.preview))).form?.error).toContain("changed");
    expect(apply).toHaveBeenCalledOnce();
    expect(h.refreshExternalRunSource).not.toHaveBeenCalled();
  });

  it("uses custom requirement prefixes and rejects ambiguous or multiline tags", async () => {
    const h = await open();
    await h.story();
    for (const prefix of ["STORY_", "TEST_", "REQ_\n@other"]) {
      vi.spyOn(h.shared.config, "traceabilityReqTagPrefix", "get").mockReturnValue(prefix);
      await h.send({ type: "linkStory" });
      const form = (await h.send(scope(1))).form!;
      if (prefix === "STORY_") {expect(form.tags).toEqual(["@STORY_SHOP-142"]);}
      else {expect(form.error).toContain("prefixes");}
      await h.send({ type: "linkCancel" });
    }
  });

  it("requires another review when a different feature takes the same test key between preview and save", async () => {
    const h = await open({ xray: true });
    const { apply } = editor();
    await h.story("SHOP-777");
    await h.send({ type: "linkCriterion" });
    await h.send(scope(0));
    const review = (await h.send(local("visa"))).form!;
    expect(review.tags).toEqual(["@AC_SHOP-777_VISA"]);
    const original = h.getSnapshot();
    const other = path.join(path.dirname(h.file), "second.feature");
    const duplicate = buildTraceabilitySnapshot([
      { filePath: h.file, scenarios: h.cases },
      { filePath: other, scenarios: h.cases.map(s => ({ ...s, filePath: other })) },
    ], {}, h.shared.traceabilityAdapter.keyGrammar, h.metadata);
    expect(duplicate.syncedAt).toBe(original.syncedAt);
    h.getSnapshot.mockReturnValue(duplicate);
    expect((await h.send(save(review.preview))).form?.error).toContain("changed");
    expect(apply).not.toHaveBeenCalled();
    await h.send({ type: "linkCancel" });
    await h.panel.linkFromBoard({ filePath: h.file, line: 3, name: "Authorize <method>", kind: "outline" }, "criterion");
    await h.send(keyField("SHOP-777"));
    const second = (await h.send(local("visa"))).form!;
    expect(second.tags).toEqual(["@REQ_SHOP-777", "@AC_SHOP-777_VISA"]);
    h.getSnapshot.mockReturnValue(original);
    expect((await h.send(save(second.preview))).form?.error).toContain("changed");
    expect(apply).not.toHaveBeenCalled();
  });

  it("will not save or report success after a concurrent undo", async () => {
    const h = await open();
    const { apply, doc } = editor();
    await h.story();
    await h.send({ type: "linkStory" });
    const form = (await h.send(scope(1))).form!;
    apply.mockImplementationOnce(async () => {
      doc.version += 2;
      doc.isDirty = false;
      return true;
    });
    expect((await h.send(save(form.preview))).form?.error).toContain("Could not save");
    expect(doc.save).not.toHaveBeenCalled();
    expect(h.refreshExternalRunSource).not.toHaveBeenCalled();
  });

  it("guards the active Test prefix against a local AC tag conflict", async () => {
    const h = await open();
    vi.spyOn(h.shared.config, "traceabilityTestTagPrefix", "get").mockReturnValue("AC_");
    await h.story();
    await h.send({ type: "linkCriterion" });
    await h.send(scope(1));
    const form = (await h.send(local("visa"))).form!;
    expect(form.error).toContain("prefixes");
    expect(form.tags).toEqual([]);
  });

  it("keeps one save in flight and recovers when discovery fails after a successful edit", async () => {
    const h = await open({ xray: true });
    const { apply, doc } = editor();
    await h.story();
    expect(h.detail()).toMatchObject({ story: { key: "SHOP-142", total: 2 } });
    await h.panel.linkFromBoard({ filePath: h.file, line: 10, kind: "scenario", name: "Receipt" }, "story");
    const form = (await h.send(keyField("SHOP-900"))).form!;
    let release!: () => void;
    const pending = new Promise<void>(resolve => {release = resolve;});
    doc.save.mockImplementationOnce(async () => {await pending; return true;});
    h.refreshExternalRunSource.mockRejectedValueOnce(new Error("watcher"));
    const saving = h.send(save(form.preview));
    await vi.waitFor(() => expect(doc.save).toHaveBeenCalledOnce());
    await h.panel.open("stories");
    await h.send(save(form.preview));
    await h.send({ type: "linkCancel" });
    expect(h.view().form?.saving).toBe(true);
    release();
    await saving;
    expect(apply).toHaveBeenCalledOnce();
    expect(h.view().notice).toContain("refresh discovery");
    expect(h.view()).toMatchObject({ view: "stories", query: "SHOP-900", stories: [{ key: "SHOP-900" }] });
  });

  it("cancels a pending Jira read and falls back to local IDs after connection failure", async () => {
    const h = await open();
    await h.send({ type: "linkStory" });
    expect(h.view().form).toBeUndefined();
    await h.story();
    await h.send({ type: "linkCriterion" });
    let done!: () => void;
    h.getJiraCredentials.mockReturnValueOnce(new Promise<void>(resolve => {done = resolve;}));
    const pending = h.send({ type: "linkLoad" });
    await vi.waitFor(() => expect(h.getJiraCredentials).toHaveBeenCalledOnce());
    await h.send({ type: "linkLoad" });
    await h.send({ type: "linkCancel" });
    done();
    await pending;
    expect(h.view().form).toBeUndefined();
    await h.send({ type: "linkCriterion" });
    h.getJiraCredentials.mockResolvedValueOnce(undefined);
    expect((await h.send({ type: "linkLoad" })).form?.error).toContain("unavailable");
    await h.send(scope(1));
    expect((await h.send(local("refund"))).form?.tags).toContain("@AC_SHOP-142_REFUND");
  });

  it("allows only bounded form actions with the current revision", () => {
    for (const value of [keyField("A".repeat(101)), local("x".repeat(52)), scope(1.5), save(-0.4),
      { type: "linkField", field: "tags", value: "TAG" }, { type: "linkPage", page: 0 },
      { type: "linkCheck", id: "SHOP-1", checked: "true" }, { type: "linkSave", preview: 1, path: "/b" }]) {
      expect(isStoryAction({ ...value, revision: 2 }, 2)).toBe(false);
    }
  });
});

it("keeps a local criterion mapping that the loaded Jira text does not contain", async () => {
  const h = await open();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
    summary: "Payments", description: "AC-NEW: Future", subtasks: [],
  } })));
  await h.story();
  const mapped = h.detail().criteria.find(({ id }) => id === "AC-CARD");
  expect(mapped).toMatchObject({ label: "Local mapping", total: 2 });
  await h.send({ type: "jira" });
  expect(h.detail().criteria).toMatchObject([
    { id: "AC-NEW", label: "Future", total: 0 },
    { id: "AC-CARD", label: "Local mapping, no unique match found in Jira", total: 2, evidence: { "Baseline unknown": 2 } },
  ]);
  expect(h.detail().rows.map(({ criteria }) => criteria)).toEqual([["AC-CARD"], ["AC-CARD"]]);
});

it.each([
  ["duplicated in", "AC-CARD: One\nAC-CARD: Two\nAC-NEXT: Pay later"], ["absent from", "AC-NEXT: Pay later"],
])("lists tests for a local ID %s Jira without offering it for new links", async (_state, description) => {
  const h = await open();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: { summary: "Payments", description, subtasks: [] } })));
  await h.story();
  await h.send({ type: "jira" });
  expect(h.detail().story).toMatchObject({ criteria: 1, unmapped: 1 });
  expect(h.detail().jiraNotice).toContain("Kept 1 local mapping with no unique match in Jira.");
  await h.send({ type: "filter", criterion: "AC-CARD" });
  expect(h.detail()).toMatchObject({ criterion: "AC-CARD", total: 2 });
  const filtered = (await h.send({ type: "linkCriterion" })).form!;
  expect(filtered.criteria.map(({ id }) => id)).toEqual(["AC-NEXT"]);
  expect(filtered).toMatchObject({ selected: [], error: "" });
  await h.send({ type: "linkScope", id: 1 });
  expect((await h.send({ type: "linkCheck", id: "AC-CARD", checked: true })).form).toMatchObject({ selected: [], tags: [] });
  expect((await h.send({ type: "linkCheck", id: "AC-NEXT", checked: true })).form?.tags)
    .toEqual(["@REQ_SHOP-142", "@AC_SHOP-142_NEXT"]);
  const page = await mountStoryPanel(h);
  try {
    await page.ready();
    expect(page.find<HTMLButtonElement>("#link-save").disabled).toBe(false);
  } finally {
    page.close();
  }
});

it("explains a kept mapping without asking for a review against Jira", async () => {
  const h = await open();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ key: "SHOP-142", fields: {
    summary: "Payments", description: "AC-NEXT: Pay later", subtasks: [
      { key: "SHOP-143", fields: { summary: "Receipt", issuetype: { name: "Acceptance Criterion" } } },
    ],
  } })));
  await h.story();
  await h.send({ type: "jira" });
  const page = await mountStoryPanel(h);
  try {
    await page.ready();
    await page.select("#criterion", "AC-CARD");
    expect(page.find("#criterion-note").textContent)
      .toBe("Jira does not define this ID or defines it more than once, and the linked tests keep their tags.");
    await page.select("#criterion", "SHOP-143");
    expect(page.find("#criterion-note").textContent).toContain("Review each linked test against the loaded Jira criterion");
  } finally {
    page.close();
  }
});
