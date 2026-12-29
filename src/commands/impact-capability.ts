import * as vscode from "vscode";
import { captureDefectFile } from "../defects/defect-evidence";
import { FrameworkRetrieval } from "../framework-map/retrieval";
import type { FrameworkScan } from "../framework-map/scan";
import { loadKnowledge } from "../impact-analysis/team-knowledge-store";
import { capabilityFileBytes, capabilityFilter, capabilityObservations, capabilityPaths, capabilityText,
  readCapabilitySnapshot } from "../impact-analysis/capability-snapshot";
import { readWorkspaceJson, writeWorkspaceJson } from "../impact-analysis/workspace-json";
import { sourceTextFingerprint } from "../traceability/file-version";
import type { RunArtifact } from "../traceability/contracts";
import { criterionTag } from "../stories/criterion-id";
import { capabilityExampleLimit, capabilityPreview, matchesCapability, type CapabilityAction, type CapabilityDates,
  type CapabilityPaths, type CapabilityPin, type CapabilitySnapshot } from "../webview/impact-capability-protocol";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import type { ImpactView } from "../webview/impact-protocol";
import { ImpactCheckoutError } from "../impact-analysis/checkout";
import { staleChange, type ChangeReview } from "./impact-change-review";

type Explore = Extract<CapabilityAction, { type: "capability-explore" }>;
type Preview = Extract<CapabilityAction, { type: "capability-preview" }>;
type Export = Extract<CapabilityAction, { type: "capability-export" }>;
type Reopen = Extract<CapabilityAction, { type: "capability-reopen" }>;
type LiveAction = Exclude<CapabilityAction, Explore | Reopen>;

const stale = "The capability review changed. Open the approved rule and review the current sources again.";
const earlier = "Preview the current filtered capability evidence before exporting.";

export async function approvedCapability(root: string, action: Explore, displayedToken: string | undefined, signal: AbortSignal) {
  const { current } = await loadKnowledge(root, action.scope, signal);
  const rule = current.snapshot.rules.find(rule => rule.criterion === action.criterion);
  if (!rule || current.snapshot.version !== action.version || current.token !== displayedToken) {throw new ImpactCheckoutError(stale);}
  return { scope: action.scope, rule, knowledgeVersion: action.version, token: current.token };
}

export class LiveCapabilityReview {
  public readonly pin: CapabilityPin;
  private readonly retrieval: FrameworkRetrieval;
  private inspection: { readonly index: number; readonly sources: ReadonlyMap<string, MapNode> } | undefined;
  private prepared: { readonly signature: string; readonly snapshot: CapabilitySnapshot } | undefined;

  public constructor(private readonly root: string, approved: Awaited<ReturnType<typeof approvedCapability>>,
    current: ChangeReview, graph: MapGraph, private readonly rows: readonly MapNode[]) {
    const { capability, criterion, wording } = approved.rule;
    const story = criterionTag(criterion)?.key;
    if (!story) {throw new ImpactCheckoutError(stale);}
    this.pin = {
      scope: approved.scope, story, knowledgeVersion: approved.knowledgeVersion,
      rule: { criterion, capability: capabilityText(capability, 80), wording: capabilityText(wording, 512) },
      branch: current.checkout.branch, source: current.source,
    };
    this.retrieval = new FrameworkRetrieval(graph);
  }

  public inspect(index: number, dates: CapabilityDates, artifacts: readonly RunArtifact[]): CapabilityPaths | undefined {
    const node = this.rows[index];
    if (!node) {this.inspection = undefined; return undefined;}
    const { sources, examples, ...paths } = capabilityPaths(this.retrieval, [{ node, selected: false }], 80, 160);
    this.inspection = { index, sources };
    return { ...paths, ...capabilityObservations(artifacts, this.root, this.pin, examples, dates) };
  }

  public source(index: number, alias: string): MapNode | undefined {
    return index === this.inspection?.index ? this.inspection.sources.get(alias) : undefined;
  }

  public preview(action: Preview, artifacts: readonly RunArtifact[]) {
    this.prepared = undefined;
    const signature = this.signature(action);
    const snapshot = this.snapshot(action, artifacts);
    this.prepared = { signature, snapshot };
    return capabilityPreview(snapshot);
  }

  public async export(action: Export, artifacts: () => readonly RunArtifact[], signal: AbortSignal, verify: () => Promise<void>): Promise<void> {
    if (this.prepared?.signature !== this.signature(action)) {throw new Error(earlier);}
    const reviewed = this.prepared.snapshot;
    const bytes = JSON.stringify(reviewed);
    await writeWorkspaceJson(this.root, action.path, reviewed, capabilityFileBytes, signal, async () => {
      await verify();
      if (JSON.stringify(this.snapshot(action, artifacts())) !== bytes) {throw new Error(earlier);}
    });
  }

  private signature({ filter, dates, indexes }: Preview | Export): string {
    return JSON.stringify([filter.trim().toLowerCase(), dates.from ?? null, dates.to ?? null, [...indexes].sort((a, b) => a - b)]);
  }

  private snapshot({ filter, dates, indexes }: Preview | Export, artifacts: readonly RunArtifact[]): CapabilitySnapshot {
    const normalized = filter.trim().toLowerCase();
    if (capabilityFilter(normalized) !== normalized) {throw new Error("Remove private values from the capability filter before exporting.");}
    if (indexes.some(index => !this.rows[index])) {throw new Error(earlier);}
    const selected = new Set(indexes);
    const matching = this.rows.flatMap((node, index) =>
      (matchesCapability({ file: node.file, label: capabilityText(node.title) || node.type }, normalized)
        ? [{ node, selected: selected.has(index) }] : []));
    if (matching.length > capabilityExampleLimit) {throw new Error("Too many matching examples. Narrow the filter and preview again.");}
    const { examples, nodes, edges, unresolved, omittedEdges } = capabilityPaths(this.retrieval, matching);
    return readCapabilitySnapshot({ schemaVersion: 1, kind: "impact-capability", pin: this.pin, filter: normalized, dates,
      examples, nodes, edges, unresolved, omittedEdges, ...capabilityObservations(artifacts, this.root, this.pin, examples, dates) });
  }
}

export async function openVerifiedImpactLocation(folder: vscode.WorkspaceFolder, change: ChangeReview, location: { file: string; line: number },
  scan: () => Promise<FrameworkScan>, available: () => boolean, signal: AbortSignal): Promise<void> {
  const uri = vscode.Uri.joinPath(folder.uri, location.file);
  const version = change.versions.get(location.file);
  if (!version || !await captureDefectFile(uri.fsPath, folder.uri.fsPath, version)) {throw new ImpactCheckoutError(staleChange);}
  signal.throwIfAborted();
  const document = await vscode.workspace.openTextDocument(uri);
  const current = (await scan()).sources.get(location.file);
  if (!current || document.isDirty || document.lineCount < location.line ||
      sourceTextFingerprint(document.getText()) !== sourceTextFingerprint(current.text)) {throw new ImpactCheckoutError(staleChange);}
  signal.throwIfAborted();
  if (!available()) {return;}
  await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, selection: document.lineAt(location.line - 1).range });
}

export async function reopenCapability(root: string, action: Reopen, signal: AbortSignal): Promise<ImpactView> {
  try {
    const snapshot = readCapabilitySnapshot(await readWorkspaceJson(root, action.path, capabilityFileBytes, signal));
    return { type: "capability-reopened", folder: action.folder, snapshot };
  } catch (error) {
    return { type: "capability-reopened", folder: action.folder,
      message: error instanceof Error && !("code" in error) ? error.message : "The capability snapshot is unavailable." };
  }
}

export async function serveLiveCapability(capability: LiveCapabilityReview, action: LiveAction,
  scan: () => Promise<FrameworkScan>, artifacts: () => readonly RunArtifact[],
  open: (node: MapNode) => Promise<void>, signal: AbortSignal): Promise<ImpactView | undefined> {
  const { revision } = action;
  if (action.type === "capability-source") {
    const node = capability.source(action.index, action.node);
    if (node) {await open(node);}
    return undefined;
  }
  try {
    if (action.type === "capability-export") {
      await capability.export(action, artifacts, signal, async () => {await scan();});
      return { type: "capability-exported", revision, message: `Exported the reviewed capability to ${action.path}.` };
    }
    await scan();
    if (action.type === "capability-inspect") {
      return { type: "capability-path", revision, index: action.index, path: capability.inspect(action.index, action.dates, artifacts()) };
    }
    return { type: "capability-preview", revision, preview: capability.preview(action, artifacts()) };
  } catch (error) {
    if (error instanceof ImpactCheckoutError || signal.aborted) {throw error;}
    const message = error instanceof Error && !("code" in error) ? error.message : "The capability evidence is unavailable.";
    if (action.type === "capability-export") {return { type: "capability-exported", revision, message };}
    if (action.type === "capability-inspect") {return { type: "capability-path", revision, index: action.index, path: undefined, message };}
    return { type: "capability-preview", revision, message };
  }
}
