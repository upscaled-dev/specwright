import * as path from "node:path";
import * as vscode from "vscode";
import { captureDefectFile, readDefectFile } from "../defects/defect-evidence";
import { portablePath } from "../framework-map/storage";
import { redactFrameworkMapText } from "../framework-map/presentation";
import { readHistory } from "../impact-analysis/defect-input";
import { reviewHistory } from "../impact-analysis/defect-history";
import { loadKnowledge, publishKnowledge } from "../impact-analysis/team-knowledge-store";
import { emptyKnowledge, knowledgeSynonyms, nextKnowledge, reviewKnowledgeTerms, sameKnowledgeScope, validSharedRule,
  withKnowledgeRule, withKnowledgeTerm, type ApprovedKnowledge } from "../impact-analysis/team-knowledge";
import { criterionTag } from "../stories/criterion-id";
import type { RunArtifact } from "../traceability/contracts";
import { samePath } from "../utils/path-keys";
import { truncate } from "../utils/text";
import { projectFromKey } from "../xray/xray-adapter";
import type { KnowledgeAction, KnowledgeEvidence, KnowledgeProposal, KnowledgeScope, KnowledgeTerms, KnowledgeView } from "../webview/impact-knowledge-protocol";

const emptyView = (scope: KnowledgeScope): KnowledgeView => ({ scope, version: 0, versions: [], glossary: [], rules: [] });
const maxUses = 64;
type Loaded = Awaited<ReturnType<typeof loadKnowledge>>;
type Proposal = { readonly terms: KnowledgeTerms; readonly token: string; readonly uses: KnowledgeEvidence[] };
type VersionStamp = { readonly version: number; readonly token: string };

export function knowledgeProjectFor(tag: string): string | undefined {
  const criterion = criterionTag(tag);
  return criterion ? projectFromKey(criterion.key) : undefined;
}

function rerunEvidence(artifacts: readonly RunArtifact[], root: string, scope: KnowledgeScope): KnowledgeEvidence[] {
  const seen = new Set<string>();
  const evidence: KnowledgeEvidence[] = [];
  for (const { impact, id, results, state } of [...artifacts].reverse()) {
    if (!impact || state !== "complete" || !samePath(impact.root, root) || impact.selection.mode !== "criterion" ||
        knowledgeProjectFor(impact.selection.target) !== scope.project) {continue;}
    for (const result of results) {
      const { filePath, line } = result.scenario;
      const file = path.relative(root, filePath).split(path.sep).join("/");
      const rows = result.iterations?.length ? result.iterations : [{ ...result, sourceLine: line }];
      for (const { sourceLine, attempts } of rows) {
        const row = impact.rows.find(row => row.file === file && row.line === sourceLine);
        if (!row) {continue;}
        const identity = `${row.file}:${row.line}@${impact.revision.head}`;
        if (attempts > 1 || seen.has(identity)) {
          evidence.push({ origin: "rerun", reference: `Run ${id} · ${row.file}:${row.line} · ${attempts} attempt${attempts === 1 ? "" : "s"}`,
            text: row.label });
          if (evidence.length > maxUses) {evidence.shift();}
        }
        seen.add(identity);
      }
    }
  }
  return evidence;
}

async function defectEvidence(root: string, scope: KnowledgeScope, file: string | undefined, signal: AbortSignal): Promise<KnowledgeEvidence[]> {
  if (file === undefined) {return [];}
  if (!portablePath(file) || !file.toLowerCase().endsWith(".json")) {throw new Error("Choose a workspace-relative defect JSON file.");}
  const ref = await captureDefectFile(path.join(root, file), root);
  const bytes = ref && await readDefectFile(ref, 4 * 1024 * 1024, signal);
  if (!bytes) {throw new Error("The defect export is unavailable.");}
  const history = readHistory(JSON.parse(bytes.toString("utf8")) as unknown);
  if (history.scope.project !== scope.project) {throw new Error("The defect export is outside the selected project.");}
  return reviewHistory(history).confirmed.slice(0, maxUses).map(({ key, title }) => ({
    origin: "confirmed-defect", reference: `${key} · ${history.scope.site} · ${history.scope.suite}`, text: title,
  }));
}

function rollbackPreview(current: ApprovedKnowledge, prior: ApprovedKnowledge): string {
  const list = (snapshot: ApprovedKnowledge) => [
    ...snapshot.glossary.map(({ term, alternative, relation }) => `${term} · ${alternative} · ${relation}`),
    ...snapshot.rules.map(({ capability, criterion, wording }) => `${capability} · ${criterion} · ${wording}`),
  ];
  const retained = new Set(list(prior));
  const removed = list(current).filter(entry => !retained.has(entry));
  const target = prior.version ? `Restore version ${prior.version}.` : "Restore empty knowledge.";
  const lines = removed.slice(0, 5).map(entry => truncate(entry, 180));
  if (removed.length > lines.length) {lines.push(`And ${removed.length - lines.length} more.`);}
  return [target, `Current version ${current.version}.`, ...(lines.length ? ["Remove these current entries:", ...lines] : [])].join("\n");
}

export type KnowledgeSearch = { readonly scope: KnowledgeScope; readonly token: string; readonly synonyms: string[][] };

export async function knowledgeForSearch(root: string, scope: KnowledgeScope, signal: AbortSignal): Promise<KnowledgeSearch> {
  const { current } = await loadKnowledge(root, scope, signal);
  return { scope, token: current.token, synonyms: knowledgeSynonyms(current.snapshot.glossary) };
}

/** The review transcript is held by this panel, while approved decisions go to the version store. */
export class ImpactKnowledgeSession {
  private requirements: Array<{ root: string; scope: KnowledgeScope; use: KnowledgeEvidence }> = [];
  private draft: { root: string; scope: KnowledgeScope; proposal: Proposal } | undefined;
  private reviewed: { root: string; scope: KnowledgeScope; head: string; versions: ReadonlyMap<number, string> } | undefined;

  public displayedToken(root: string, scope: KnowledgeScope, version: number): string | undefined {
    const viewed = this.reviewed;
    if (!viewed || !samePath(root, viewed.root) || !sameKnowledgeScope(scope, viewed.scope)) {return undefined;}
    const token = viewed.versions.get(version);
    return token === viewed.head ? token : undefined;
  }

  public rememberRequirement(root: string, scope: KnowledgeScope, text: string, criterion?: string): void {
    const clean = redactFrameworkMapText(text);
    if (!clean || (criterion !== undefined && knowledgeProjectFor(criterion) !== scope.project) ||
        this.requirements.some(row => samePath(row.root, root) && sameKnowledgeScope(row.scope, scope) && row.use.text === clean)) {return;}
    this.requirements.push({ root, scope, use: { origin: "requirement", reference: criterion ?? "Impact Analysis", text: clean } });
    if (this.requirements.length > maxUses) {this.requirements.shift();}
  }

  public async handle(root: string, action: KnowledgeAction, artifacts: readonly RunArtifact[], signal: AbortSignal): Promise<KnowledgeView> {
    const { scope } = action;
    if (action.type === "knowledge-load" || action.type === "knowledge-review") {this.draft = undefined;}
    let loaded: Loaded | undefined;
    try {
      loaded = await loadKnowledge(root, scope, signal);
      if (action.type === "knowledge-load") {this.rememberVersions(root, loaded); return this.view(loaded);}
      if (action.type === "knowledge-review") {
        const uses = [
          ...this.requirements.filter(row => samePath(row.root, root) && sameKnowledgeScope(row.scope, scope)).map(row => row.use),
          ...await defectEvidence(root, scope, action.history, signal),
          ...rerunEvidence(artifacts, root, scope),
        ];
        const proposal: Proposal = { terms: { term: action.term, alternative: action.alternative }, token: loaded.current.token, uses };
        this.draft = { root, scope, proposal };
        this.rememberVersions(root, loaded);
        return this.view(loaded, reviewKnowledgeTerms(proposal.terms, uses));
      }
      if (action.type === "knowledge-rule" || action.type === "knowledge-rollback") {
        return await this.approveRuleOrVersion(root, action, loaded, signal);
      }
      const draft = this.draft;
      if (!draft || !samePath(draft.root, root) || !sameKnowledgeScope(draft.scope, scope) || draft.proposal.token !== loaded.current.token) {
        return this.view(loaded, undefined, "Review the current terms before making a decision.");
      }
      const { proposal } = draft;
      if (action.type === "knowledge-correction") {
        if (proposal.uses.filter(use => use.origin === "reviewer-correction").length < 16) {
          proposal.uses.push({ origin: "reviewer-correction", reference: "Current review", text: redactFrameworkMapText(action.text) });
        }
        return this.view(loaded, reviewKnowledgeTerms(proposal.terms, proposal.uses));
      }
      const evidence = reviewKnowledgeTerms(proposal.terms, proposal.uses);
      if (!evidence.eligible) {return this.view(loaded, evidence, "Record repeated uses of both terms before approving.");}
      return await this.confirm(root, loaded, withKnowledgeTerm(loaded.current.snapshot, { ...proposal.terms, relation: action.relation }),
        `${proposal.terms.term} and ${proposal.terms.alternative} · ${action.relation}`, signal, evidence);
    } catch (error) {
      const message = signal.aborted ? "Knowledge review canceled." :
        error instanceof Error && !(error instanceof SyntaxError) && !("code" in error) ? error.message
          : "Shared knowledge is unavailable. Review the workspace copies before changing them.";
      return loaded ? this.view(loaded, undefined, message) : { ...emptyView(scope), message };
    }
  }

  private approveRuleOrVersion(root: string, action: Extract<KnowledgeAction, { type: "knowledge-rule" | "knowledge-rollback" }>,
    loaded: Loaded, signal: AbortSignal): Promise<KnowledgeView> {
    const { snapshot } = loaded.current;
    const displayed = this.reviewed;
    const sameScope = displayed && samePath(root, displayed.root) && sameKnowledgeScope(snapshot.scope, displayed.scope);
    const sameView = sameScope && displayed.head === loaded.current.token;
    if (!sameView && (snapshot.version > 0 || sameScope)) {
      if (snapshot.version > 0) {this.rememberVersions(root, loaded);}
      return Promise.resolve(this.view(loaded, undefined, "Review the current version before approving."));
    }
    if (action.type === "knowledge-rule") {
      const { capability, criterion, wording } = action;
      const rule = { capability, criterion, wording };
      if (!validSharedRule(rule, snapshot.scope)) {return Promise.resolve(this.view(loaded, undefined, "Enter a valid rule for this project without credential-like text."));}
      return this.confirm(root, loaded, withKnowledgeRule(snapshot, rule), `${capability} · ${criterion}\n${wording}`, signal);
    }
    const prior = action.version === 0 ? { snapshot: emptyKnowledge(snapshot.scope), token: "" }
      : loaded.versions.find(({ snapshot }) => snapshot.version === action.version);
    if (!prior || prior.snapshot.version >= snapshot.version) {return Promise.resolve(this.view(loaded, undefined, "Choose an earlier approved version."));}
    if (prior.snapshot.version > 0 && displayed?.versions.get(prior.snapshot.version) !== prior.token) {
      this.rememberVersions(root, loaded);
      return Promise.resolve(this.view(loaded, undefined, "The earlier version changed. Review the versions and try again."));
    }
    return this.confirm(root, loaded, nextKnowledge(snapshot, prior.snapshot), rollbackPreview(snapshot, prior.snapshot),
      signal, undefined, { version: prior.snapshot.version, token: prior.token });
  }

  private async confirm(root: string, loaded: Loaded, next: ApprovedKnowledge, detail: string, signal: AbortSignal,
    proposal?: KnowledgeProposal, rollback?: VersionStamp): Promise<KnowledgeView> {
    signal.throwIfAborted();
    const scope = next.scope;
    const label = rollback ? "Rollback knowledge" : "Approve knowledge";
    const answer = await vscode.window.showInformationMessage(`${label} for ${scope.project} · ${scope.domain}?`,
      { modal: true, detail: `Workspace ${root}\n${detail}` }, label);
    if (answer !== label) {return this.view(loaded, proposal, "No shared changes were saved.");}
    signal.throwIfAborted();
    const approved = await publishKnowledge(root, next, loaded.current.token, signal, rollback);
    this.draft = undefined;
    this.rememberVersions(root, approved);
    return { ...this.view(approved, undefined, `Approved version ${next.version}.`), changed: true };
  }

  private rememberVersions(root: string, { current, versions }: Loaded): void {
    this.reviewed = { root, scope: current.snapshot.scope, head: current.token,
      versions: new Map(versions.map(({ snapshot, token }) => [snapshot.version, token])) };
  }

  private view(loaded: Loaded, proposal?: KnowledgeProposal, message?: string): KnowledgeView {
    const { scope, version, glossary, rules } = loaded.current.snapshot;
    return { scope, version, glossary, rules, versions: loaded.versions.map(({ snapshot }) => snapshot.version),
      ...(proposal && { proposal }), ...(message && { message }) };
  }
}
