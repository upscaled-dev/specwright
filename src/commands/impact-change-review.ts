import * as path from "node:path";
import * as vscode from "vscode";
import { isScenario } from "../framework-map/browser";
import type { FrameworkScan } from "../framework-map/scan";
import { bindImpactGraph, rankDerivedCriterion, rankImpact } from "../impact-analysis";
import {
  changedSourceLines, checkoutChanges, ImpactCheckoutError, resolveImpactCheckout, sameImpactCheckout, verifyCommittedSources,
  verifyStagedSources, verifyUnavailableSources, type ImpactCheckout,
} from "../impact-analysis/checkout";
import { sameImpactSource, type ImpactSource } from "../impact-analysis/snapshot";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import { criterionTag } from "../stories/criterion-id";
import { storyKeysFor } from "../stories/story-catalog";
import { sourceFileVersion } from "../traceability/file-version";
import { stateless, type KeyExtractionGrammar } from "../traceability/tag-extraction";
import type { CommittedImpactSelection } from "../webview/impact-protocol";

export type ChangeReview = {
  checkout: ImpactCheckout;
  selection: CommittedImpactSelection;
  source: ImpactSource;
  versions: ReadonlyMap<string, string>;
  afterSources: readonly string[];
  criterion?: readonly string[];
};

export type ChangedSource = { file: string; line: number };

export const staleChange = "The checked-out change or framework map has changed. Select Review change to review the current sources.";

export function dirtyImpactSources() {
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

export function verifyImpactSourceVersions(root: string, sources: ChangeReview["versions"]): void {
  const { files, versions } = dirtyImpactSources();
  for (const [file, version] of sources) {
    const absolute = path.join(root, file);
    if (files.has(absolute) || versions.has(version) || sourceFileVersion(absolute) !== version) {
      throw new ImpactCheckoutError(`Save any open edits to ${file} and review the committed source again.`);
    }
  }
}

function localCriterion(scan: FrameworkScan, input: string, grammar: KeyExtractionGrammar) {
  const criterion = criterionTag(input);
  if (!criterion || !stateless(grammar.keyShape).test(criterion.key)) {
    throw new ImpactCheckoutError("Enter a Jira criterion tag such as @AC_SHOP-142_1.");
  }
  const { key, id } = criterion;
  const keysFor = storyKeysFor(grammar, undefined);
  const locations = new Set((scan.scenarios ?? []).flatMap(scenario => {
    if ((scenario.isScenarioOutline && !isOutlineExampleRow(scenario)) || !keysFor(scenario).local.has(key)) {return [];}
    const mapped = scenario.tags?.some(tag => {
      const mapping = criterionTag(tag);
      return mapping?.key === key && mapping.id === id;
    });
    const file = path.relative(scan.root, scenario.filePath).split(path.sep).join("/");
    return mapped ? [`${file}:${scenario.lineNumber}`] : [];
  }));
  const linked = scan.graph.nodes.filter(node => isScenario(node) && locations.has(`${node.file}:${node.line}`)).map(node => node.id);
  if (!linked.length) {throw new ImpactCheckoutError(`No committed tests map to ${key} ${id}. Check the local story and criterion tags, then review again.`);}
  return { id: `${key}.${id}`, text: `${key} ${id}`, linked };
}

export async function verifyImpactCheckout(review: ChangeReview, root: string, signal: AbortSignal): Promise<ImpactCheckout> {
  const current = await resolveImpactCheckout(root, review.selection, signal);
  signal.throwIfAborted();
  if (!sameImpactCheckout(current, review.checkout)) {throw new ImpactCheckoutError(staleChange);}
  return current;
}

async function verifyCheckout(review: ChangeReview, scan: FrameworkScan, signal: AbortSignal): Promise<void> {
  const current = await verifyImpactCheckout(review, scan.root, signal);
  await Promise.all([
    verifyStagedSources(current, scan.sources.keys(), signal),
    verifyUnavailableSources(current, scan.unavailable, review.afterSources, signal),
  ]);
  verifyImpactSourceVersions(scan.root, review.versions);
}

export async function analyzeCommittedChange(checkout: ImpactCheckout, selection: CommittedImpactSelection,
  scan: FrameworkScan, grammar: KeyExtractionGrammar, signal: AbortSignal, synonyms?: string[][]) {
  const versions = new Map([...scan.sources].map(([file, { ref }]) => [file, ref.version]));
  verifyImpactSourceVersions(scan.root, versions);
  await verifyCommittedSources(checkout, scan.sources, signal);
  const { base, head } = checkout.revision;
  const bound = bindImpactGraph(scan.graph, checkout.repositoryId, head);
  const criterion = selection.mode === "criterion" ? localCriterion(scan, selection.target, grammar) : undefined;
  const changes = await checkoutChanges(checkout, signal);
  const wording = selection.wording?.trim();
  const rank = () => {
    const request = {
      changes, source: bound.source, ...(criterion && { requirements: [{ id: criterion.id, text: wording ?? criterion.text }] }),
      ...(synonyms && { synonyms }),
    };
    const snapshot = criterion ? rankDerivedCriterion(bound, request, checkout.revision, criterion.linked) : rankImpact(bound, request, checkout.revision);
    return wording ? snapshot : { ...snapshot, candidates: snapshot.candidates.filter(row => row.mapped) };
  };
  const ranking = rank();
  const afterSources = changes.flatMap(({ file, after }) => (after === null ? [] : [file]));
  const review: ChangeReview = { checkout, selection, source: bound.source, afterSources, versions,
    ...(criterion && { criterion: criterion.linked }) };
  const bounded = new Set(changes.flatMap(({ file, after, unread }) => (!unread && typeof after === "string" ? [file] : [])));
  const paths = new Set(ranking.candidates.flatMap(({ path: route }) => {
    const last = route?.at(-1);
    return last && bounded.has(last.file) && scan.sources.has(last.file) && ranking.changedRanges.has(last.id) ? [last.file] : [];
  }));
  const lines = await changedSourceLines(checkout, paths, signal);
  await verifyCheckout(review, scan, signal);
  const locations = new Map<string, ChangedSource>();
  for (const { id, file } of ranking.changed) {
    const hunks = lines.get(file) ?? [];
    for (const range of ranking.changedRanges.get(id) ?? []) {
      const hunk = hunks.find(({ start, end }) => start <= range.end && range.start <= end);
      if (hunk) {
        locations.set(id, { file, line: Math.max(hunk.start, range.start) });
        break;
      }
    }
  }
  return { review, ranking, rank, locations, change: { base, head, ...(criterion && { criterion: criterion.text }) } };
}

export async function verifyChangeReview(review: ChangeReview, scan: FrameworkScan, grammar: KeyExtractionGrammar,
  signal: AbortSignal): Promise<void> {
  const current = bindImpactGraph(scan.graph, review.checkout.repositoryId, review.checkout.revision.head);
  if (!sameImpactSource(current.source, review.source) || scan.sources.size !== review.versions.size ||
    [...scan.sources].some(([file, { ref }]) => review.versions.get(file) !== ref.version)) {
    throw new ImpactCheckoutError(staleChange);
  }
  if (review.criterion) {
    const { linked } = localCriterion(scan, review.selection.target, grammar);
    if (linked.length !== review.criterion.length || linked.some((id, i) => id !== review.criterion?.[i])) {
      throw new ImpactCheckoutError(staleChange);
    }
  }
  await verifyCheckout(review, scan, signal);
}

export function committedEvidence({ node, path: route, linked }: ReturnType<typeof rankImpact>["candidates"][number],
  result: Awaited<ReturnType<typeof analyzeCommittedChange>>, sources: FrameworkScan["sources"]) {
  const source = sources.get(node.file)?.ref;
  const last = route?.at(-1);
  const changed = last && result.locations.get(last.id);
  const evidence = [
    ...(linked.length ? [`Mapped to ${result.change.criterion}`] : []),
    ...(route ? [`Change path ${route.map(({ title }) => title).join(" → ")}`] : []),
    ...(route && !changed ? ["The changed line is unavailable in this checkout."] : []),
  ];
  return { source, changed, detail: evidence.length ? evidence.join(". ") : undefined };
}
