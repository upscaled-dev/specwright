import * as vscode from "vscode";
import { usableDefectFile, type DefectFile } from "../defects/defect-evidence";
import { scanFramework } from "../framework-map/scan";
import { rankImpact } from "../impact-analysis";
import { ImpactCheckoutError, resolveImpactCheckout } from "../impact-analysis/checkout";
import { impactRequest } from "../impact-analysis/input";
import { displayImpactRows, matchesImpactStory, retainImpactAnalysis, validImpactRunReview, type ImpactRunReview,
  type ImpactStoryScope } from "../impact-analysis/run-review";
import { runtimeObservationRequest, type RuntimeObservationRequest } from "../core/runtime-observation-capture";
import { suggestionComparisonWarnings } from "../impact-analysis/suggestion-comparison";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import { criterionTag } from "../stories/criterion-id";
import { OUTLINE_ID_SEPARATOR } from "../test-providers/constants";
import { visitDiscoveredLeaves } from "../test-providers/discovered-leaves";
import { bindImpactRunRequest } from "../test-providers/test-explorer-run-plan";
import type { PlaywrightBddTestProvider } from "../test-providers/playwright-bdd-test-provider";
import { sourceFileVersion } from "../traceability/file-version";
import type { RunArtifact } from "../traceability/contracts";
import type { PlaywrightBddExtensionContext, Scenario } from "../types";
import type { ImpactExecutionCapture } from "../ui/execution-client-context";
import { plural, truncate } from "../utils/text";
import { createNonce } from "../utils/webview";
import type { MapNode } from "../webview/framework-map-protocol";
import { isImpactAction, type ImpactAction, type ImpactApprovalRow, type ImpactEvidenceKind, type ImpactView } from "../webview/impact-protocol";
import { withCancellableProgress } from "./cancellable-progress";
import {
  analyzeCommittedChange, committedEvidence, dirtyImpactSources, staleChange, verifyChangeReview, verifyImpactCheckout,
  verifyImpactSourceVersions, type ChangeReview, type ChangedSource,
} from "./impact-change-review";
import { renderImpactDocument } from "./impact-document";
import { runImpactBenchmark } from "./impact-benchmark";
import { ImpactKnowledgeSession, knowledgeForSearch, knowledgeProjectFor, type KnowledgeSearch } from "./impact-knowledge";
import { sameKnowledgeScope } from "../impact-analysis/team-knowledge";
import type { KnowledgeAction } from "../webview/impact-knowledge-protocol";
import type { ObservationAction } from "../webview/impact-observation-protocol";
import { handleObservationExport, handleObservationLibrary } from "./impact-observation";
import { samePath } from "../utils/path-keys";
import { approvedCapability, LiveCapabilityReview, openVerifiedImpactLocation, reopenCapability, serveLiveCapability } from "./impact-capability";
import { capabilityText } from "../impact-analysis/capability-snapshot";
import type { CapabilityAction } from "../webview/impact-capability-protocol";

export type ImpactReviewProvider = Pick<PlaywrightBddTestProvider,
  "overviewSnapshot" | "registeredRunProfiles" | "sourceVersionFor" | "testIdToScenarioMap">;

type TestTree = Pick<vscode.TestController, "items">;
type Ranking = ReturnType<typeof rankImpact>;
type CompareSuggestions = Ranking["compareSuggestions"];
type LiveTest = { item: vscode.TestItem; scenario: Scenario };
type ReviewTarget = LiveTest & { source: DefectFile };
type ReviewItem = { label: string; description: string; detail: string; node: MapNode; target: ReviewTarget | undefined;
  evidence?: { kind: ImpactEvidenceKind; test: DefectFile | undefined; change: ChangedSource | undefined } };
type ReviewContext = Pick<PlaywrightBddExtensionContext,
  "config" | "featureParser" | "workspaceTrust" | "executionGateway" | "traceabilityAdapter" | "runArtifactStore" | "observationImports">;
type Review = { folder: vscode.WorkspaceFolder; rows: readonly ReviewItem[]; compare?: CompareSuggestions; change?: ChangeReview;
  unresolved?: readonly string[]; rank?: () => Ranking; knowledge?: KnowledgeSearch; capability?: LiveCapabilityReview };
const deliveryOrder = ["main", "saved-runs", "saved-run", "benchmark", "knowledge", "observations", "capability"] as const;
type PendingView = typeof deliveryOrder[number];
type ImpactSession = {
  panel: vscode.WebviewPanel;
  instance: string;
  lifetime: AbortController;
  folders: readonly vscode.WorkspaceFolder[];
  controller: TestTree;
  provider: ImpactReviewProvider;
  knowledge: ImpactKnowledgeSession;
  busy: boolean;
  ready?: true | undefined;
  savedRunsOpen?: true | undefined;
  savedStory?: ImpactStoryScope | undefined;
  activeSavedRun?: string | undefined;
  revision: number;
  review?: Review | undefined;
  pending: Map<PendingView, ImpactView>;
  posting?: true | undefined;
  flushRequested?: true | undefined;
};

const title = "Impact Analysis (Experimental)";
const recovery = "If a test appears in several groups, use Group tests by and choose Feature. Save any changes, refresh Testing, then select Find tests again.";
const changed = `A selected test is no longer current or cannot be matched to one discovered test. ${recovery}`;
const trustRequired = "Trust this workspace to analyze impact.";
const folderChanged = "Workspace folders changed. Reopen Impact Analysis and choose a workspace folder.";
const confirmationRows = 8;

function warn(message: string): void {
  vscode.window.showWarningMessage(message).then(undefined, () => undefined);
}

function currentFolder(folder: vscode.WorkspaceFolder): boolean {
  return vscode.workspace.workspaceFolders?.some(({ uri }) => uri.toString() === folder.uri.toString()) ?? false;
}

function discoveredTests(controller: TestTree, provider: ImpactReviewProvider) {
  const files = new Map<string, Map<number, LiveTest | null>>();
  visitDiscoveredLeaves(controller.items, provider.testIdToScenarioMap, (item, scenario) => {
    const lines = files.get(scenario.filePath) ?? new Map<number, LiveTest | null>();
    lines.set(scenario.lineNumber, lines.has(scenario.lineNumber) ? null : { item, scenario });
    files.set(scenario.filePath, lines);
  });
  return files;
}

function exactTest(node: MapNode, source: DefectFile | undefined, files: ReturnType<typeof discoveredTests>,
  dirty: ReturnType<typeof dirtyImpactSources>, provider: ImpactReviewProvider): ReviewTarget | undefined {
  if (!source || dirty.files.has(source.file) || dirty.versions.has(source.version)) {return undefined;}
  const test = files.get(source.file)?.get(node.line);
  if (!test) {return undefined;}
  const { item, scenario } = test;
  const exactKind = node.type === "Example" ? isOutlineExampleRow(scenario) : node.type === "Scenario" && !scenario.isScenarioOutline;
  return exactKind && !item.canResolveChildren && !item.id.includes(OUTLINE_ID_SEPARATOR) &&
    item.uri?.scheme === "file" && item.uri.fsPath === source.file && item.range?.start.line === node.line - 1 &&
    provider.sourceVersionFor(item) === source.version ? { ...test, source } : undefined;
}

function reason(ranking: Ranking, node: MapNode): string {
  const signals = ranking.criteria[0]?.sides[0]?.ranked?.explain(node).signals;
  const signal = signals?.find(match => match.terms.length > 0) ?? signals?.[0];
  const match = signal?.path.at(-1);
  const terms = signal?.terms.slice(0, 5).join(", ");
  return match ? `Matched ${terms ? `${terms} in ` : "wording in "}${match === node ? "the test title" : `“${match.title}”`}`
    : "Matched requirement wording";
}

function displayLocation({ label, description }: ReviewItem): string {
  const location = description.length > 120 ? `…${description.slice(-119)}` : description;
  return `${truncate(label, 100)} (${location})`;
}

function approvalRow({ node, label, detail }: ReviewItem): ImpactApprovalRow {
  return { file: node.file, line: node.line, label, reason: detail };
}

async function compareSuggestions(compare: CompareSuggestions, rows: readonly ReviewItem[]): Promise<boolean> {
  const comparison = compare();
  if (comparison.status === "unavailable") {
    return await vscode.window.showWarningMessage(suggestionComparisonWarnings[comparison.reason],
      { modal: true }, "Back to confirmation") === "Back to confirmation";
  }
  const labels = new Map(rows.map(row => [row.node.id, row]));
  const list = (ids: readonly string[]) => ids.flatMap((id, i) => {
    const row = labels.get(id);
    return row ? [`${i + 1}. ${displayLocation(row)}`] : [];
  }).join("\n");
  const detail = [
    `Showing ${comparison.baseline.length} of ${comparison.total} suggestions per method.`,
    `Current order\n${list(comparison.baseline)}`,
    `Maximal marginal relevance (experimental)\n${list(comparison.mmr.map(({ id }) => id))}`,
  ].join("\n\n");
  return await vscode.window.showInformationMessage("Suggestion comparison", { modal: true, detail },
    "Back to confirmation") === "Back to confirmation";
}

async function confirmRun(compare: CompareSuggestions | undefined, rows: readonly ReviewItem[], selected: readonly ReviewItem[],
  active: () => boolean): Promise<boolean> {
  const prompt = `Run ${selected.length} selected ${plural(selected.length, "test")}?`;
  const lines = selected.slice(0, confirmationRows).map(displayLocation);
  const remaining = selected.length - lines.length;
  if (remaining > 0) {lines.push(`And ${remaining} more selected ${plural(remaining, "test")}.`);}
  const options = { modal: true, detail: lines.join("\n") };
  if (!compare) {return await vscode.window.showInformationMessage(prompt, options, "Run") === "Run";}
  const choice = await vscode.window.showInformationMessage(prompt, options, "Run", "Compare suggestions");
  if (choice === "Run") {return true;}
  if (choice !== "Compare suggestions" || !active() || !await compareSuggestions(compare, rows) || !active()) {return false;}
  return await vscode.window.showInformationMessage(prompt, options, "Run") === "Run";
}

async function runSelected(context: ReviewContext, controller: TestTree, provider: ImpactReviewProvider,
  folder: vscode.WorkspaceFolder, selected: readonly ReviewItem[], active: () => boolean,
  committed?: { capture: ImpactExecutionCapture; beforeRun: (token: vscode.CancellationToken) => Promise<void> }): Promise<void> {
  await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: "Running selected impact tests", cancellable: true,
  }, async (_, token) => {
    if (token.isCancellationRequested || !active()) {return;}
    const sources = new Set(selected.map(({ target }) => target?.source));
    for (const source of sources) {
      const usable = source && await usableDefectFile(source);
      if (token.isCancellationRequested || !active()) {return;}
      if (!usable) {
        if (committed) {throw new ImpactCheckoutError(staleChange);}
        warn(changed);
        return;
      }
    }
    // Source checks can yield to a Testing refresh. Settle discovery before validating the full selection.
    await provider.overviewSnapshot();
    if (token.isCancellationRequested || !active()) {return;}
    await committed?.beforeRun(token);
    if (token.isCancellationRequested || !active()) {return;}
    const current = discoveredTests(controller, provider);
    const dirty = dirtyImpactSources();
    const items = new Set<vscode.TestItem>();
    const sameSources = [...sources].every(source => source && sourceFileVersion(source.file) === source.version &&
      vscode.workspace.getWorkspaceFolder(vscode.Uri.file(source.file))?.uri.fsPath === folder.uri.fsPath);
    for (const { node, target } of selected) {
      const test = exactTest(node, target?.source, current, dirty, provider);
      if (!test || test.item !== target?.item || test.scenario !== target.scenario || items.has(test.item)) {
        warn(changed);
        return;
      }
      items.add(test.item);
    }
    if (!sameSources) {warn(changed); return;}
    const profile = provider.registeredRunProfiles.find(p => p.kind === vscode.TestRunProfileKind.Run && p.label === "Run");
    if (!profile || context.executionGateway.running) {
      warn("Run unavailable. Wait for the active run to finish or refresh Testing, then review again.");
      return;
    }
    const request = new vscode.TestRunRequest([...items], undefined, profile);
    if (committed) {bindImpactRunRequest(request, committed.capture);}
    await profile.runHandler(request, token);
  });
}

export class ImpactReviewPanel implements vscode.Disposable {
  private session: ImpactSession | undefined;

  constructor(private readonly context: ReviewContext) {}

  public open(extensionUri: vscode.Uri | undefined, provider: ImpactReviewProvider | undefined,
    controller: TestTree | undefined, story?: ImpactStoryScope): void {
    this.context.workspaceTrust.require();
    if (this.session) {
      if (story) {
        this.session.savedStory = story;
        this.session.savedRunsOpen = true;
        this.session.activeSavedRun = undefined;
        this.session.pending.delete("saved-runs");
        this.session.pending.delete("saved-run");
      }
      this.session.panel.reveal();
      if (story && this.session.ready) {this.showSavedRun(this.session);}
      this.flush(this.session);
      return;
    }
    const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === "file") ?? [];
    if (!folders.length || !extensionUri || !provider || !controller) {
      warn("Open a trusted local Playwright BDD workspace to review impact.");
      return;
    }
    const panel = vscode.window.createWebviewPanel("playwrightBddRunner.impactAnalysis", title, vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
    });
    const session: ImpactSession = {
      panel, instance: createNonce(), lifetime: new AbortController(), folders, provider, controller, busy: false, revision: 0, pending: new Map(),
      knowledge: new ImpactKnowledgeSession(),
      ...(story && { savedStory: story, savedRunsOpen: true as const }),
    };
    this.session = session;
    const refreshSavedRuns = () => {
      if (session.ready && session.savedRunsOpen && this.context.workspaceTrust.available) {this.showSavedRun(session);}
    };
    const subscriptions = [
      vscode.workspace.onDidChangeWorkspaceFolders(() => panel.dispose()),
      panel.onDidChangeViewState(() => {
        if (panel.visible) {refreshSavedRuns();}
        this.flush(session);
      }),
      panel.webview.onDidReceiveMessage((message: unknown) => this.receive(session, message)),
      this.context.runArtifactStore?.onDidChange(refreshSavedRuns),
    ];
    panel.onDidDispose(() => {
      session.lifetime.abort();
      session.review = undefined;
      session.pending.clear();
      if (this.session === session) {this.session = undefined;}
      for (const subscription of subscriptions) {subscription?.dispose();}
    });
    panel.webview.html = renderImpactDocument(panel.webview, extensionUri, session.instance, folders);
  }

  public dispose(): void {
    const session = this.session;
    this.session = undefined;
    session?.lifetime.abort();
    session?.panel.dispose();
  }

  private send(session: ImpactSession, view: ImpactView): void {
    if (session.lifetime.signal.aborted) {return;}
    const key = view.type === "saved-run" || view.type === "saved-runs" || view.type === "benchmark" || view.type === "knowledge" ? view.type
      : view.type === "observation-library" || view.type === "observation-exported" ? "observations"
        : view.type.startsWith("capability-") ? "capability" : "main";
    session.pending.set(key, view);
    this.flush(session);
  }

  private flush(session: ImpactSession): void {
    if (session.lifetime.signal.aborted || !session.panel.visible || !session.pending.size) {return;}
    if (session.posting) {session.flushRequested = true; return;}
    if (!this.context.workspaceTrust.available) {
      session.review = undefined;
      session.pending.clear();
      session.pending.set("main", { type: "notice", message: trustRequired });
    }
    const key = deliveryOrder.find(slot => session.pending.has(slot));
    if (!key) {return;}
    const view = session.pending.get(key);
    if (!view) {return;}
    session.posting = true;
    const finish = (posted: boolean): void => {
      session.posting = undefined;
      const retry = session.flushRequested;
      session.flushRequested = undefined;
      const current = session.pending.get(key) === view;
      if (posted && current) {session.pending.delete(key);}
      if (posted || !current || retry) {this.flush(session);}
    };
    session.panel.webview.postMessage(view).then(finish, () => finish(false));
  }

  private async receive(session: ImpactSession, message: unknown): Promise<void> {
    if (session !== this.session || session.busy || !isImpactAction(message) || message.instance !== session.instance) {return;}
    const trust = this.context.workspaceTrust;
    if (!trust.available) {
      session.review = undefined;
      this.send(session, { type: "notice", message: trustRequired });
      return;
    }
    if (message.type === "ready") {
      session.ready = true;
      if (session.savedRunsOpen) {this.showSavedRun(session);}
      return;
    }
    if (message.type === "saved-runs" || message.type === "close-saved-runs") {
      session.savedRunsOpen = message.type === "saved-runs" ? true : undefined;
      session.activeSavedRun = undefined;
      session.savedStory = undefined;
      session.pending.delete("saved-runs");
      session.pending.delete("saved-run");
      if (session.savedRunsOpen) {this.showSavedRun(session);}
      return;
    }
    if (message.type === "saved-run") {this.showSavedRun(session, message.id); return;}
    session.busy = true;
    const analysis = message.type === "analyze" || message.type === "analyze-change" || message.type === "capability-explore";
    let resume = !analysis;
    try {
      await trust.run(async signal => {
        if (message.type === "analyze" || message.type === "analyze-change") {return this.analyze(session, message, signal);}
        if (message.type === "capability-explore" || message.type === "capability-reopen" || message.type === "capability-inspect" ||
            message.type === "capability-source" || message.type === "capability-preview" || message.type === "capability-export") {
          return this.capability(session, message, signal);
        }
        if (message.type === "observation-export" || message.type === "observation-history" || message.type === "observation-import") {
          return this.observation(session, message, signal);
        }
        if ("scope" in message) {
          resume = !await this.updateKnowledge(session, message, signal);
          return;
        }
        if (session.review) {await this.verifyKnowledge(session.review, signal);}
        if (message.type === "benchmark") {return this.benchmark(session, message, signal);}
        return message.type === "open" ? this.openEvidence(session, message, signal) : this.review(session, message, signal);
      }, session.lifetime.signal);
    } catch (error) {
      if (!trust.available || error instanceof ImpactCheckoutError || message.type === "open") {
        session.review = undefined;
        resume = false;
        this.send(session, { type: "notice", message: !trust.available ? trustRequired
          : error instanceof ImpactCheckoutError ? error.message : staleChange });
      } else if (analysis) {
        this.send(session, { type: "notice", message: message.type === "analyze-change" || message.type === "capability-explore"
          ? "Could not review the local commits. Check Git object availability, source syntax and change size, then try again."
          : "Could not scan the workspace. Check workspace access and feature syntax, then try again." });
      } else if (!session.lifetime.signal.aborted) {
        if (message.type === "benchmark") {
          this.send(session, { type: "benchmark", revision: message.revision,
            result: { state: "unavailable", message: "A verified full-suite benchmark could not be produced." } });
        } else {warn(trust.available ? "Could not run the selected tests. Refresh Testing and review again." : trustRequired);}
      }
    } finally {
      session.busy = false;
      if (resume) {this.send(session, { type: "idle" });}
    }
  }

  private showSavedRun(session: ImpactSession, id?: string): void {
    const story = session.savedStory;
    const roots = session.folders.filter(currentFolder).map(folder => folder.uri.fsPath);
    type SavedArtifact = RunArtifact & { impact: ImpactRunReview };
    const visible = (artifact: RunArtifact): artifact is SavedArtifact => !!artifact.impact &&
      (!story || matchesImpactStory(artifact.impact, story, roots));
    const summary = ({ id, createdAt, impact }: SavedArtifact) => ({ id, createdAt, branch: impact.branch, selected: impact.rows.length });
    const runs = this.context.runArtifactStore?.list() ?? [];
    if (id === undefined) {
      const summaries = runs.filter(visible).map(summary);
      const pending = session.pending.get("saved-run");
      const pendingId = pending?.type === "saved-run" ? pending.run?.id : undefined;
      if (pendingId !== undefined && !summaries.some(run => run.id === pendingId)) {
        session.pending.delete("saved-run");
      }
      this.send(session, { type: "saved-runs", runs: summaries,
        ...(story && { story: story.criterion ? `${story.key} ${story.criterion}` : story.key }) });
      return;
    }
    const artifact = runs.find(run => run.id === id);
    if (!artifact || !visible(artifact)) {
      session.activeSavedRun = undefined;
      this.send(session, { type: "saved-run", run: undefined });
      return;
    }
    session.activeSavedRun = artifact.id;
    const { revision, source, selection, analysis, runtime } = artifact.impact;
    const criterion = selection.mode === "criterion" ? criterionTag(selection.target) : undefined;
    this.send(session, { type: "saved-run", run: { ...summary(artifact), state: artifact.state, ...revision,
      repositoryId: source.repositoryId, graphFingerprint: source.graphFingerprint, rows: displayImpactRows(artifact, artifact.impact),
      ...(criterion && { criterion: `${criterion.key} ${criterion.id}` }),
      ...(runtime && { runtime: { environment: runtime.environment, attempts: runtime.attempts, incomplete: runtime.incomplete } }),
      ...(analysis && { analysis: { unresolved: analysis.unresolved, omittedRows: analysis.omittedRows, omittedWarnings: analysis.omittedWarnings } }) } });
  }

  private async analyze(session: ImpactSession, action: Extract<ImpactAction, { type: "analyze" | "analyze-change" }>, signal: AbortSignal,
    pinned?: Awaited<ReturnType<typeof approvedCapability>>): Promise<void> {
    session.review = undefined;
    const revision = ++session.revision;
    const folder = session.folders[action.folder];
    if (!folder || !currentFolder(folder)) {this.send(session, { type: "notice", message: folderChanged }); return;}
    const wording = action.type === "analyze" ? action.text : action.wording;
    const request = wording ? { requirements: [{ id: "Requirement", text: wording.trim() }] } : undefined;
    try {if (request) {impactRequest(request);}}
    catch {this.send(session, { type: "notice", message: "Enter requirement wording up to 100 words (2,048 characters)." }); return;}
    const { config, featureParser, workspaceTrust } = this.context;
    const { controller, provider } = session;
    const result = await withCancellableProgress({
      location: vscode.ProgressLocation.Notification, title: "Scanning the workspace for impact review", cancellable: true,
    }, async (_, progressSignal) => {
      const scanning = AbortSignal.any([signal, progressSignal]);
      try {
        const checkout = action.type === "analyze-change" && await resolveImpactCheckout(folder.uri.fsPath, action, scanning);
        const scan = await scanFramework(folder, config, featureParser, scanning, action.type === "analyze-change"
          ? { includeScenarios: action.mode === "criterion", captureUnavailable: true } : {});
        scanning.throwIfAborted();
        workspaceTrust.require();
        const discovery = await provider.overviewSnapshot();
        let knowledge: KnowledgeSearch | undefined;
        let knowledgeWarning: string | undefined;
        if (action.knowledge) {
          const project = action.type === "analyze-change" ? knowledgeProjectFor(action.target) : action.knowledge.project;
          if (project !== action.knowledge.project) {knowledgeWarning = "Approved knowledge applies to its own project and domain.";}
          else {
            try {knowledge = await knowledgeForSearch(folder.uri.fsPath, action.knowledge, scanning);}
            catch {knowledgeWarning = "Approved knowledge is unavailable for this review.";}
          }
        }
        const committed = checkout && action.type === "analyze-change" ? await analyzeCommittedChange(checkout, action,
          scan, this.context.traceabilityAdapter.keyGrammar, scanning, knowledge?.synonyms) : undefined;
        const ranking = committed?.ranking ?? rankImpact(scan.graph, { ...request, ...(knowledge && { synonyms: knowledge.synonyms }) });
        return scanning.aborted ? undefined : { scan, ranking, discovery, committed, knowledge, knowledgeWarning };
      } catch (error) {
        if (!scanning.aborted) {throw error;}
        return undefined;
      }
    });
    if (!workspaceTrust.available) {this.send(session, { type: "notice", message: trustRequired }); return;}
    if (!result || signal.aborted) {this.send(session, { type: "notice", message: "Impact analysis was canceled." }); return;}
    if (!currentFolder(folder)) {this.send(session, { type: "notice", message: folderChanged }); return;}
    const { scan, ranking, discovery, committed, knowledge, knowledgeWarning } = result;
    if (pinned && (!committed || knowledge?.token !== pinned.token)) {
      throw new ImpactCheckoutError("Approved knowledge changed. Load the current rule and explore again.");
    }
    if (action.knowledge && wording) {
      session.knowledge.rememberRequirement(folder.uri.fsPath, action.knowledge, wording,
        action.type === "analyze-change" ? action.target : undefined);
    }
    const files = discoveredTests(controller, provider);
    const dirty = dirtyImpactSources();
    const rows = ranking.candidates.map((candidate): ReviewItem => {
      const { node } = candidate;
      const target = exactTest(node, scan.sources.get(node.file)?.ref, files, dirty, provider);
      const evidence = committed && committedEvidence(candidate, committed, scan.sources);
      const kind = candidate.linked.length ? "direct" : candidate.path ? "inferred" : "wording";
      return { node, target, label: pinned ? capabilityText(node.title) || node.type : node.title, description: `${node.file}:${node.line}`,
        detail: `${evidence?.detail ?? reason(ranking, node)}${target ? "" : ". Exact discovered test unavailable."}`,
        ...(evidence && { evidence: { kind, test: evidence.source, change: evidence.changed } }) };
    });
    const unavailable = rows.filter(row => !row.target).length;
    const unresolved = committed ? [...new Set(ranking.sourceWarnings)] : [];
    const warnings = ranking.warnings.filter(warning => !unresolved.includes(warning));
    if (knowledgeWarning) {warnings.push(knowledgeWarning);}
    if (ranking.unresolvedCalls) {warnings.push("Some calls could not be resolved. The suggested tests may be incomplete.");}
    if ("warning" in discovery && typeof discovery.warning === "string") {warnings.push(discovery.warning);}
    if (unavailable) {
      warnings.push(`${unavailable} ${plural(unavailable, "suggestion")} could not be matched to a current discovered test. ${recovery}`);
    }
    if (!rows.length && !committed) {
      const matches = ranking.criteria[0]?.sides[0]?.textMatches;
      if (matches !== null) {
        warnings.unshift(matches === 0 ? "No tests matched the requirement wording." : "No tests were suggested for the requirement wording.");
      }
      this.send(session, { type: "notice", message: warnings.join(" ") || "Text analysis is unavailable." });
      return;
    }
    if (!rows.length) {warnings.unshift("No tests were mapped to this committed change.");}
    const capability = pinned && committed ? new LiveCapabilityReview(folder.uri.fsPath, pinned, committed.review, scan.graph, rows.map(row => row.node)) : undefined;
    session.review = { folder, rows, ...(capability && { capability }), ...(knowledge && { knowledge }), ...(committed ? { change: committed.review, unresolved, rank: committed.rank }
      : { compare: ranking.compareSuggestions }) };
    this.send(session, {
      type: "results", revision, warnings, ...(committed && { change: { ...committed.change, ...(unresolved.length && { unresolved }) } }),
      ...(capability && { capability: capability.pin }),
      rows: rows.map(({ label, description, detail, target, evidence, node }) => ({ label, description, detail, available: !!target,
        ...(capability && { file: node.file }),
        ...(evidence?.test && { testSource: true as const }),
        ...(evidence && { kind: evidence.kind }),
        ...(evidence?.change && { changedSource: `${evidence.change.file}:${evidence.change.line}` }) })),
    });
  }

  private async currentChange(folder: vscode.WorkspaceFolder, change: ChangeReview, signal: AbortSignal) {
    const { config, featureParser, traceabilityAdapter } = this.context;
    try {
      const scan = await scanFramework(folder, config, featureParser, signal,
        { includeScenarios: change.selection.mode === "criterion", captureUnavailable: true });
      await verifyChangeReview(change, scan, traceabilityAdapter.keyGrammar, signal);
      return scan;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ImpactCheckoutError) {throw error;}
      throw new ImpactCheckoutError(staleChange);
    }
  }

  private async openEvidence(session: ImpactSession, action: Extract<ImpactAction, { type: "open" }>, signal: AbortSignal): Promise<void> {
    const review = session.review;
    if (!review?.change || action.revision !== session.revision) {return;}
    const { folder, change } = review;
    const row = review.rows[action.index];
    const location = action.target === "change" ? row?.evidence?.change : row?.evidence?.test && row.node;
    if (!location || !currentFolder(folder)) {return;}
    await withCancellableProgress({
      location: vscode.ProgressLocation.Notification, title: "Checking reviewed impact source", cancellable: true,
    }, async (_, progressSignal) => {
      const checking = AbortSignal.any([signal, progressSignal]);
      try {
        await openVerifiedImpactLocation(folder, change, location, () => this.currentChange(folder, change, checking),
          () => currentFolder(folder) && this.context.workspaceTrust.available, checking);
      } catch (error) {
        if (!checking.aborted) {throw error;}
      }
    });
  }

  private async review(session: ImpactSession, action: Extract<ImpactAction, { type: "review" }>, signal: AbortSignal): Promise<void> {
    const review = session.review;
    if (!review || action.revision !== session.revision) {return;}
    const { folder, compare, rows, change } = review;
    if (action.traceEnvironment && !change) {return;}
    const active = () => !signal.aborted && this.context.workspaceTrust.available && currentFolder(folder);
    if (!active()) {return;}
    const selected: ReviewItem[] = [];
    for (const index of action.indexes) {
      const row = rows[index];
      if (!row?.target) {return;}
      selected.push(row);
    }
    const approved: ImpactRunReview | undefined = change && {
      root: folder.uri.fsPath, branch: change.checkout.branch, revision: change.checkout.revision,
      source: change.source, selection: { mode: change.selection.mode, target: change.selection.target },
      rows: selected.map(approvalRow),
    };
    if (approved && !validImpactRunReview(approved)) {
      warn("The impact selection is too large to save. Select fewer tests and review again.");
      return;
    }
    const analysis = approved && retainImpactAnalysis(approved,
      rows.flatMap(row => (row.evidence ? [{ ...approvalRow(row), kind: row.evidence.kind }] : [])), review.unresolved ?? []);
    const approval = approved && analysis ? { ...approved, analysis } : approved;
    let runtime: RuntimeObservationRequest | undefined;
    if (change) {
      const scan = await withCancellableProgress({
        location: vscode.ProgressLocation.Notification, title: "Checking the reviewed change", cancellable: true,
      }, async (_, progressSignal) => {
        const checking = AbortSignal.any([signal, progressSignal]);
        try {
          const current = await this.currentChange(folder, change, checking);
          return checking.aborted ? undefined : current;
        }
        catch (error) {if (!checking.aborted) {throw error;}}
        return undefined;
      });
      if (!scan || !active()) {return;}
      if (action.traceEnvironment) {runtime = runtimeObservationRequest(action.traceEnvironment, scan.sources);}
    }
    if (!await confirmRun(compare, rows, selected, active) || !active()) {return;}
    const committed = change && approval ? {
      capture: { review: approval, ...(runtime && { runtime }), verify: (checking: AbortSignal) => this.context.workspaceTrust.run(async trusted => {
        await verifyImpactCheckout(change, folder.uri.fsPath, trusted);
        verifyImpactSourceVersions(folder.uri.fsPath, change.versions);
        await this.verifyKnowledge(review, trusted);
      }, checking) },
      beforeRun: async (token: vscode.CancellationToken) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() => controller.abort());
        const checking = AbortSignal.any([signal, controller.signal]);
        try {await this.currentChange(folder, change, checking);}
        catch (error) {if (!checking.aborted) {throw error;}}
        finally {subscription.dispose();}
      },
    } : undefined;
    await runSelected(this.context, session.controller, session.provider, folder, selected, active, committed);
  }

  private async benchmark(session: ImpactSession, action: Extract<ImpactAction, { type: "benchmark" }>, signal: AbortSignal): Promise<void> {
    const { review } = session;
    if (!review?.change || !review.rank || action.revision !== session.revision) {return;}
    const { folder, change, rank } = review;
    const active = () => !signal.aborted && this.context.workspaceTrust.available && currentFolder(folder) && !this.context.executionGateway.running;
    const profile = session.provider.registeredRunProfiles.find(p => p.kind === vscode.TestRunProfileKind.Run && p.label === "Run");
    const result = await runImpactBenchmark(this.context.config, profile, change, action, rank,
      checking => this.currentChange(folder, change, checking), active, signal);
    if (result) {this.send(session, { type: "benchmark", revision: action.revision, result });}
  }

  private async verifyKnowledge(review: Review, signal: AbortSignal): Promise<void> {
    if (!review.knowledge) {return;}
    try {
      const current = await knowledgeForSearch(review.folder.uri.fsPath, review.knowledge.scope, signal);
      if (review.knowledge.token === current.token) {return;}
    } catch {signal.throwIfAborted();}
    throw new ImpactCheckoutError("Approved knowledge changed. Review the current tests again.");
  }

  private async updateKnowledge(session: ImpactSession, action: KnowledgeAction, signal: AbortSignal): Promise<boolean> {
    const folder = session.folders[action.folder];
    if (!folder || !currentFolder(folder)) {return false;}
    const view = await session.knowledge.handle(folder.uri.fsPath, action, this.context.runArtifactStore?.list() ?? [], signal);
    const reviewed = session.review?.knowledge;
    const invalidated = !!view.changed && !!reviewed && session.review?.folder === folder && sameKnowledgeScope(reviewed.scope, action.scope);
    if (invalidated) {
      session.review = undefined;
      this.send(session, { type: "notice", message: "Approved knowledge changed. Review the current tests again." });
    }
    this.send(session, { type: "knowledge", folder: action.folder, view });
    return invalidated;
  }

  private async observation(session: ImpactSession, action: ObservationAction, signal: AbortSignal): Promise<void> {
    if (action.type === "observation-export") {
      const artifact = session.savedRunsOpen && session.activeSavedRun === action.id
        ? this.context.runArtifactStore?.list().find(run => run.id === action.id) : undefined;
      const root = artifact?.impact?.root;
      if (!root || !artifact || !session.folders.some(folder => currentFolder(folder) && samePath(folder.uri.fsPath, root))) {
        this.send(session, { type: "observation-exported", message: "Open a saved runtime run from this workspace first." });
        return;
      }
      this.send(session, await handleObservationExport(root, artifact, action, signal));
      return;
    }
    const folder = session.folders[action.folder];
    if (folder && currentFolder(folder)) {
      this.send(session, await handleObservationLibrary(folder.uri.fsPath, this.context.observationImports, action, signal));
    }
  }

  private async capability(session: ImpactSession, action: CapabilityAction, signal: AbortSignal): Promise<void> {
    if (action.type === "capability-explore" || action.type === "capability-reopen") {
      const folder = session.folders[action.folder];
      if (!folder || !currentFolder(folder)) {this.send(session, { type: "notice", message: folderChanged }); return;}
      if (action.type === "capability-reopen") {
        const view = await reopenCapability(folder.uri.fsPath, action, signal);
        if (view.type === "capability-reopened" && view.snapshot) {session.review = undefined;}
        this.send(session, view);
        return;
      }
      session.review = undefined;
      const displayed = session.knowledge.displayedToken(folder.uri.fsPath, action.scope, action.version);
      const pinned = await approvedCapability(folder.uri.fsPath, action, displayed, signal);
      await this.analyze(session, { type: "analyze-change", instance: action.instance, folder: action.folder,
        mode: "criterion", baseline: "HEAD", target: action.criterion, knowledge: action.scope }, signal, pinned);
      return;
    }
    const { review } = session;
    if (!review?.change || !review.capability || action.revision !== session.revision || !currentFolder(review.folder)) {return;}
    const { folder, change, capability } = review;
    const scan = async () => {
      await this.verifyKnowledge(review, signal);
      const current = await this.currentChange(folder, change, signal);
      await this.verifyKnowledge(review, signal);
      verifyImpactSourceVersions(folder.uri.fsPath, change.versions);
      return current;
    };
    const view = await serveLiveCapability(capability, action, scan, () => this.context.runArtifactStore?.list() ?? [],
      node => openVerifiedImpactLocation(folder, change, node, scan, () => currentFolder(folder) && this.context.workspaceTrust.available, signal), signal);
    if (view) {this.send(session, view);}
  }
}
