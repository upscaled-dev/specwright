import * as vscode from "vscode";
import { usableDefectFile, type DefectFile } from "../defects/defect-evidence";
import { scanFramework } from "../framework-map/scan";
import { rankImpact } from "../impact-analysis";
import { impactRequest } from "../impact-analysis/input";
import { suggestionComparisonWarnings } from "../impact-analysis/suggestion-comparison";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import { OUTLINE_ID_SEPARATOR } from "../test-providers/constants";
import { visitDiscoveredLeaves } from "../test-providers/discovered-leaves";
import type { PlaywrightBddTestProvider } from "../test-providers/playwright-bdd-test-provider";
import { sourceFileVersion } from "../traceability/file-version";
import type { PlaywrightBddExtensionContext, Scenario } from "../types";
import { plural, truncate } from "../utils/text";
import { createNonce } from "../utils/webview";
import type { MapNode } from "../webview/framework-map-protocol";
import { isImpactAction, type ImpactAction, type ImpactView } from "../webview/impact-protocol";
import { withCancellableProgress } from "./cancellable-progress";
import { renderImpactDocument } from "./impact-document";

export type ImpactReviewProvider = Pick<PlaywrightBddTestProvider,
  "overviewSnapshot" | "registeredRunProfiles" | "sourceVersionFor" | "testIdToScenarioMap">;

type TestTree = Pick<vscode.TestController, "items">;
type Ranking = ReturnType<typeof rankImpact>;
type CompareSuggestions = Ranking["compareSuggestions"];
type LiveTest = { item: vscode.TestItem; scenario: Scenario };
type ReviewTarget = LiveTest & { source: DefectFile };
type ReviewItem = { label: string; description: string; detail: string; node: MapNode; target: ReviewTarget | undefined };
type ReviewContext = Pick<PlaywrightBddExtensionContext, "config" | "featureParser" | "workspaceTrust" | "executionGateway">;
type Review = { folder: vscode.WorkspaceFolder; compare: CompareSuggestions; rows: readonly ReviewItem[] };
type ImpactSession = {
  panel: vscode.WebviewPanel;
  instance: string;
  lifetime: AbortController;
  folders: readonly vscode.WorkspaceFolder[];
  controller: TestTree;
  provider: ImpactReviewProvider;
  busy: boolean;
  revision: number;
  review?: Review | undefined;
  pending?: ImpactView | undefined;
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

function dirtySources() {
  const files = new Set<string>();
  const versions = new Set<string>();
  for (const { isDirty, uri } of vscode.workspace.textDocuments) {
    if (!isDirty || uri.scheme !== "file" || files.has(uri.fsPath)) {continue;}
    files.add(uri.fsPath);
    const version = sourceFileVersion(uri.fsPath);
    if (version) {versions.add(version);}
  }
  return { files, versions };
}

function exactTest(node: MapNode, source: DefectFile | undefined, files: ReturnType<typeof discoveredTests>,
  dirty: ReturnType<typeof dirtySources>, provider: ImpactReviewProvider): ReviewTarget | undefined {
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

async function confirmRun(compare: CompareSuggestions, rows: readonly ReviewItem[], selected: readonly ReviewItem[],
  active: () => boolean): Promise<boolean> {
  const prompt = `Run ${selected.length} selected ${plural(selected.length, "test")}?`;
  const lines = selected.slice(0, confirmationRows).map(displayLocation);
  const remaining = selected.length - lines.length;
  if (remaining > 0) {lines.push(`And ${remaining} more selected ${plural(remaining, "test")}.`);}
  const options = { modal: true, detail: lines.join("\n") };
  const choice = await vscode.window.showInformationMessage(prompt, options, "Run", "Compare suggestions");
  if (choice === "Run") {return true;}
  if (choice !== "Compare suggestions" || !active() || !await compareSuggestions(compare, rows) || !active()) {return false;}
  return await vscode.window.showInformationMessage(prompt, options, "Run") === "Run";
}

async function runSelected(context: ReviewContext, controller: TestTree, provider: ImpactReviewProvider,
  folder: vscode.WorkspaceFolder, selected: readonly ReviewItem[], active: () => boolean): Promise<void> {
  await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: "Running selected impact tests", cancellable: true,
  }, async (_, token) => {
    if (token.isCancellationRequested || !active()) {return;}
    const sources = new Set(selected.map(({ target }) => target?.source));
    for (const source of sources) {
      const usable = source && await usableDefectFile(source);
      if (token.isCancellationRequested || !active()) {return;}
      if (!usable) {warn(changed); return;}
    }
    // Source checks can yield to a Testing refresh. Settle discovery before validating the full selection.
    await provider.overviewSnapshot();
    if (token.isCancellationRequested || !active()) {return;}
    const current = discoveredTests(controller, provider);
    const dirty = dirtySources();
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
    await profile.runHandler(new vscode.TestRunRequest([...items], undefined, profile), token);
  });
}

export class ImpactReviewPanel implements vscode.Disposable {
  private session: ImpactSession | undefined;

  constructor(private readonly context: ReviewContext) {}

  public open(extensionUri: vscode.Uri | undefined, provider: ImpactReviewProvider | undefined,
    controller: TestTree | undefined): void {
    this.context.workspaceTrust.require();
    if (this.session) {
      this.session.panel.reveal();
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
      panel, instance: createNonce(), lifetime: new AbortController(), folders, provider, controller, busy: false, revision: 0,
    };
    this.session = session;
    const subscriptions = [
      vscode.workspace.onDidChangeWorkspaceFolders(() => panel.dispose()),
      panel.onDidChangeViewState(() => this.flush(session)),
      panel.webview.onDidReceiveMessage((message: unknown) => this.receive(session, message)),
    ];
    panel.onDidDispose(() => {
      session.lifetime.abort();
      session.review = undefined;
      session.pending = undefined;
      if (this.session === session) {this.session = undefined;}
      for (const subscription of subscriptions) {subscription.dispose();}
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
    session.pending = view;
    this.flush(session);
  }

  private flush(session: ImpactSession): void {
    if (session.lifetime.signal.aborted || !session.panel.visible || !session.pending) {return;}
    if (session.pending.type === "results" && !this.context.workspaceTrust.available) {
      session.review = undefined;
      session.pending = { type: "notice", message: trustRequired };
    }
    const view = session.pending;
    session.panel.webview.postMessage(view).then(posted => {
      if (posted && session.pending === view) {session.pending = undefined;}
    }, () => undefined);
  }

  private async receive(session: ImpactSession, message: unknown): Promise<void> {
    if (session !== this.session || session.busy || !isImpactAction(message) || message.instance !== session.instance) {return;}
    const trust = this.context.workspaceTrust;
    if (!trust.available) {
      session.review = undefined;
      this.send(session, { type: "notice", message: trustRequired });
      return;
    }
    session.busy = true;
    try {
      await trust.run(signal => (message.type === "analyze" ? this.analyze(session, message, signal) : this.review(session, message, signal)),
        session.lifetime.signal);
    } catch {
      if (message.type === "analyze") {
        this.send(session, { type: "notice", message: trust.available
          ? "Could not scan the workspace. Check workspace access and feature syntax, then try again." : trustRequired });
      } else if (!session.lifetime.signal.aborted) {
        warn(trust.available ? "Could not run the selected tests. Refresh Testing and review again." : trustRequired);
      }
    } finally {
      session.busy = false;
      if (message.type === "review") {this.send(session, { type: "idle" });}
    }
  }

  private async analyze(session: ImpactSession, action: Extract<ImpactAction, { type: "analyze" }>, signal: AbortSignal): Promise<void> {
    session.review = undefined;
    const revision = ++session.revision;
    const folder = session.folders[action.folder];
    if (!folder || !currentFolder(folder)) {this.send(session, { type: "notice", message: folderChanged }); return;}
    const request = { requirements: [{ id: "Requirement", text: action.text.trim() }] };
    try {impactRequest(request);}
    catch {this.send(session, { type: "notice", message: "Enter requirement wording up to 100 words (2,048 characters)." }); return;}
    const { config, featureParser, workspaceTrust } = this.context;
    const { controller, provider } = session;
    const result = await withCancellableProgress({
      location: vscode.ProgressLocation.Notification, title: "Scanning the workspace for impact review", cancellable: true,
    }, async (_, progressSignal) => {
      const scanning = AbortSignal.any([signal, progressSignal]);
      try {
        const scan = await scanFramework(folder, config, featureParser, scanning);
        scanning.throwIfAborted();
        workspaceTrust.require();
        const ranking = rankImpact(scan.graph, request);
        const discovery = await provider.overviewSnapshot();
        return scanning.aborted ? undefined : { scan, ranking, discovery };
      } catch (error) {
        if (!scanning.aborted) {throw error;}
        return undefined;
      }
    });
    if (!workspaceTrust.available) {this.send(session, { type: "notice", message: trustRequired }); return;}
    if (!result || signal.aborted) {this.send(session, { type: "notice", message: "Impact analysis was canceled." }); return;}
    if (!currentFolder(folder)) {this.send(session, { type: "notice", message: folderChanged }); return;}
    const { scan, ranking, discovery } = result;
    const files = discoveredTests(controller, provider);
    const dirty = dirtySources();
    const rows = ranking.candidates.map(({ node }): ReviewItem => {
      const target = exactTest(node, scan.sources.get(node.file)?.ref, files, dirty, provider);
      return { node, target, label: node.title, description: `${node.file}:${node.line}`,
        detail: `${reason(ranking, node)}${target ? "" : ". Exact discovered test unavailable."}` };
    });
    const unavailable = rows.filter(row => !row.target).length;
    const warnings = [...ranking.warnings];
    if (ranking.unresolvedCalls) {warnings.push("Some calls could not be resolved. The suggested tests may be incomplete.");}
    if ("warning" in discovery && typeof discovery.warning === "string") {warnings.push(discovery.warning);}
    if (unavailable) {
      warnings.push(`${unavailable} ${plural(unavailable, "suggestion")} could not be matched to a current discovered test. ${recovery}`);
    }
    if (!rows.length) {
      const matches = ranking.criteria[0]?.sides[0]?.textMatches;
      if (matches !== null) {
        warnings.unshift(matches === 0 ? "No tests matched the requirement wording." : "No tests were suggested for the requirement wording.");
      }
      this.send(session, { type: "notice", message: warnings.join(" ") || "Text analysis is unavailable." });
      return;
    }
    session.review = { folder, compare: ranking.compareSuggestions, rows };
    this.send(session, {
      type: "results", revision, warnings,
      rows: rows.map(({ label, description, detail, target }) => ({ label, description, detail, available: !!target })),
    });
  }

  private async review(session: ImpactSession, action: Extract<ImpactAction, { type: "review" }>, signal: AbortSignal): Promise<void> {
    const review = session.review;
    if (!review || action.revision !== session.revision) {return;}
    const { folder, compare, rows } = review;
    const active = () => !signal.aborted && this.context.workspaceTrust.available && currentFolder(folder);
    if (!active()) {return;}
    const selected: ReviewItem[] = [];
    for (const index of action.indexes) {
      const row = rows[index];
      if (!row?.target) {return;}
      selected.push(row);
    }
    if (!await confirmRun(compare, rows, selected, active) || !active()) {return;}
    await runSelected(this.context, session.controller, session.provider, folder, selected, active);
  }
}
