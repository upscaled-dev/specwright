import * as path from "node:path";
import type * as vscode from "vscode";
import type { RunArtifact, RunArtifactOutcome } from "../traceability/contracts";
import type { DefectRun } from "../defects/defect-history";
import type { FailureTarget } from "../defects/defect-navigation";
import type { Scenario } from "../types";
import type { CriterionEvidence, StoryCriterion, StoryRow, StorySummary } from "../webview/story-protocol";
import { isOutlineExampleRow, scenarioDisplayName } from "../parsers/feature-parser";
import { extractKeys, type KeyExtractionGrammar } from "../traceability/tag-extraction";
import { artifactKeyResolver, type TraceabilitySnapshot } from "../traceability/traceability-model";
import { predatesRun } from "../traceability/file-version";
import { scenarioSelectionRefs } from "../traceability/batch-selection";
import { normalizePath, refIdentity, scenarioRefFromScenario, underFolder } from "../traceability/scenario-ref";
import type { JiraStory } from "./jira-story";
import { CriterionReviews } from "./criterion-evidence";
import { criterionTag } from "./criterion-id";

export interface StoryTarget {
  item: vscode.TestItem;
  scenario: Scenario;
  version: string | undefined;
  source: string;
}

export interface Story {
  summary: StorySummary;
  criteria: Map<string, StoryCriterion>;
  rows: (StoryRow & { criterionEvidence?: ReadonlyMap<string, CriterionEvidence> })[];
}

export function emptyStory(key: string): Story {
  return { summary: { key, total: 0, passed: 0, failed: 0, criteria: 0, unmapped: 0 }, criteria: new Map(), rows: [] };
}

function location(file: string, line: number): string {return `${normalizePath(file)}:${line}`;}

type CatalogTarget = Omit<StoryTarget, "item">;

interface RunEvidence {
  status: StoryRow["status"];
  name: string;
  version: string | undefined;
  kind: "scenario" | "outline" | "examplesBlock";
  startedAt: number | undefined;
  failure?: FailureTarget;
  label?: string;
}

function evidenceBySource(
  runs: RunArtifact[], defects: readonly DefectRun[], targets: readonly CatalogTarget[], coverageGapAfter: string | null | undefined,
  keepHistory: boolean,
) {
  const evidence = new Map<string, RunEvidence | undefined>();
  const history = new Map<string, RunEvidence>();
  let truncatedByGap = false;
  let blocked = false;
  for (const run of runs) {
    if (run.id === coverageGapAfter) {truncatedByGap = true; break;}
    const failures = new Map<string, { target: FailureTarget; label: string } | undefined>();
    for (const failure of defects.find(d => d.id === run.id)?.failures ?? []) {
      if (!failure.sourceRoot || !failure.sourceLine) {continue;}
      const key = location(path.join(failure.sourceRoot, failure.source), failure.sourceLine);
      failures.set(key, failures.has(key) ? undefined : {
        target: { runId: run.id, failureId: failure.id }, label: failure.report?.key ?? "Review failure",
      });
    }
    const observed = keepHistory ? new Map<string, RunEvidence | undefined>() : undefined;
    for (const result of run.results) {
      const { scenario, sourceVersion } = result;
      const record = (line: number, outcome: RunArtifactOutcome): void => {
        const key = location(scenario.filePath, line);
        if (evidence.has(key) && !observed) {return;}
        const status = run.state !== "complete" || !predatesRun(sourceVersion, run.startedAt) ? "No result"
          : outcome === "passed" ? "Passed" : outcome === "failed" || outcome === "timed-out" ? "Failed" : "No result";
        const failure = status === "Failed" && failures.get(key);
        const entry: RunEvidence = { status, name: scenario.outlineName ?? scenario.name, version: sourceVersion,
          kind: scenario.kind, startedAt: status === "Passed" || status === "Failed" ? run.startedAt : undefined,
          ...(failure ? { failure: failure.target, label: failure.label } : {}) };
        if (!blocked && !evidence.has(key)) {evidence.set(key, entry);}
        if (observed?.has(key)) {
          const earlier = observed.get(key);
          if (earlier) {earlier.startedAt = undefined;}
          observed.set(key, undefined);
        } else {observed?.set(key, entry);}
      };
      if (scenario.kind === "scenario") {record(scenario.line, result.outcome);}
      else {
        for (const row of result.iterations ?? []) {
          if (row.sourceLine) {record(row.sourceLine, row.outcome);}
        }
      }
    }
    for (const [key, result] of observed ?? []) {
      if (result?.startedAt !== undefined && !history.has(key)) {history.set(key, result);}
    }
    if (blocked) {continue;}
    // A newer selection claims missing rows too. Testing can select an outline or
    // Examples declaration instead of its individual example lines.
    const { selection } = run;
    const refs = run.coverage?.scenarios ?? scenarioSelectionRefs(selection);
    const incomplete = run.state !== "complete";
    const feature = incomplete && selection.kind === "feature" ? normalizePath(selection.filePath) : undefined;
    const folder = incomplete && selection.kind === "folder" ? selection.folderPath : undefined;
    if (incomplete && ((!refs && !feature && !folder) || refs?.some(ref => !ref.filePath))) {
      if (!keepHistory) {break;}
      blocked = true;
      continue;
    }
    const missing = (key: string): void => {
      if (!evidence.has(key)) {evidence.set(key, undefined);}
    };
    const files = new Set(feature ? [feature] : []);
    const outlines = new Set<string>();
    const blocks = new Set<string>();
    const names = new Set<string>();
    for (const ref of refs ?? []) {
      if (ref.line > 0) {
        const key = location(ref.filePath, ref.line);
        missing(key);
        if (ref.kind === "outline") {outlines.add(key);}
        if (ref.kind === "examplesBlock") {blocks.add(key);}
      } else if (ref.name && ref.kind !== "examplesBlock") {
        const name = ref.kind === "outline" ? ref.outlineName ?? ref.name : ref.name;
        names.add(refIdentity({ ...ref, line: 0, name }));
      } else if (incomplete) {
        files.add(normalizePath(ref.filePath));
      }
    }
    if (!files.size && !folder && !outlines.size && !blocks.size && !names.size) {continue;}
    const separateBlocks = new Set(Object.entries(run.coverage?.splitBlocks ?? {}).flatMap(([file, lines]) =>
      lines.map(line => location(file, line))));
    for (const { scenario } of targets) {
      const file = normalizePath(scenario.filePath);
      const named = names.size > 0 && names.has(refIdentity({ ...scenarioRefFromScenario(scenario), line: 0 }));
      let selected = named;
      if (isOutlineExampleRow(scenario)) {
        const block = location(file, scenario.examplesBlockLineNumber);
        selected = blocks.has(block) || (!separateBlocks.has(block) && (named || outlines.has(location(file, scenario.outlineLineNumber))));
      }
      if (selected || files.has(file) || (folder && underFolder(file, folder))) {
        missing(location(file, scenario.lineNumber));
      }
    }
  }
  return { evidence, history, truncatedByGap: truncatedByGap && !blocked };
}

function count(target: StoryCriterion | StorySummary, status: StoryRow["status"]): void {
  target.total++;
  if (status === "Passed") {target.passed++;}
  if (status === "Failed") {target.failed++;}
}

export function storyKeysFor(grammar: KeyExtractionGrammar, snapshot: TraceabilitySnapshot | undefined) {
  const resolve = artifactKeyResolver(snapshot);
  const coverage = new Map(snapshot?.links.map(link => [link.testKey, link.meta?.coverageKeys]));
  return (scenario: Scenario) => {
    const { reqKeys, testKeys } = extractKeys(scenario.tags ?? [], grammar);
    const test = resolve(scenarioRefFromScenario(scenario))?.testKey;
    const remote = test && testKeys.includes(test) ? coverage.get(test) ?? [] : [];
    const local = new Set(reqKeys);
    return { local, remote, keys: new Set([...local, ...remote]) };
  };
}

export function storyCatalog(
  targets: readonly CatalogTarget[], grammar: KeyExtractionGrammar, snapshot: TraceabilitySnapshot | undefined,
  jira: ReadonlyMap<string, JiraStory>, runs: RunArtifact[], defects: readonly DefectRun[], coverageGapAfter?: string | null,
  reviews = new CriterionReviews(),
) {
  const stories = new Map<string, Story>();
  const failures = new Map<number, FailureTarget>();
  const { evidence, history, truncatedByGap } = evidenceBySource(runs, defects, targets, coverageGapAfter, jira.size > 0);
  let evidenceGap = coverageGapAfter === null;
  const parentOf = new Map<string, string | undefined>();
  for (const [key, details] of jira) {
    const story = emptyStory(key);
    story.summary.title = details.title;
    for (const [id, criterion] of details.criteria) {
      story.criteria.set(id, { key, id, ...criterion, total: 0, passed: 0, failed: 0, evidence: {} });
      if (details.children.has(id)) {parentOf.set(id, parentOf.has(id) ? undefined : key);}
    }
    stories.set(key, story);
  }
  const keysFor = storyKeysFor(grammar, snapshot);
  const sources = new Map<string, number>();
  if (jira.size) {
    for (const { scenario } of targets) {
      const key = location(scenario.filePath, scenario.lineNumber);
      sources.set(key, (sources.get(key) ?? 0) + 1);
    }
  }
  for (const [id, { scenario, source, version }] of targets.entries()) {
    const tags = scenario.tags ?? [];
    const { local, remote, keys } = keysFor(scenario);
    if (!keys.size) {continue;}
    const mappings = new Map<string, Set<string>>();
    const associate = (key: string, criterion?: string): void => {
      const ids = mappings.get(key) ?? new Set<string>();
      if (criterion) {ids.add(criterion);}
      mappings.set(key, ids);
    };
    for (const key of keys) {
      associate(key);
      const parent = parentOf.get(key);
      if (parent) {associate(parent, key);}
    }
    for (const tag of tags) {
      const criterion = criterionTag(tag);
      if (!criterion || !keys.has(criterion.key)) {continue;}
      const { key, id: ref } = criterion;
      if (!jira.get(key)?.children.has(ref)) {associate(key, ref);}
    }
    const sourceKey = location(scenario.filePath, scenario.lineNumber);
    const prior = evidence.get(sourceKey);
    const title = scenario.isScenarioOutline ? scenario.outlineName : scenario.name;
    const verified = prior && version && prior.version === version && prior.name === title ? prior : undefined;
    if (verified?.failure) {failures.set(id, verified.failure);}
    const runnable = !scenario.isScenarioOutline || isOutlineExampleRow(scenario);
    const status = runnable ? verified?.status ?? "No result" : "Not runnable";
    const historical = history.get(sourceKey);
    const sameTest = (result: RunEvidence): boolean => result.name === title &&
      (result.kind !== "scenario") === scenario.isScenarioOutline;
    const reviewVersion = sources.get(sourceKey) === 1 ? version : undefined;
    const runStart = verified && sameTest(verified) ? verified.startedAt : undefined;
    evidenceGap ||= runnable && truncatedByGap && !evidence.has(sourceKey);
    const labels = tags.slice(0, 30).map(t => t.slice(0, 160));
    if (tags.length > labels.length) {labels.push(`+${tags.length - labels.length} more tags`);}
    for (const [key, ids] of mappings) {
      const story = stories.get(key) ?? emptyStory(key);
      stories.set(key, story);
      const visibleTags = !local.has(key) && remote.includes(key) ? [...labels, `Xray · ${key}`] : labels;
      const details = jira.get(key);
      const criterionEvidence = details && ids.size && runnable ? new Map<string, CriterionEvidence>() : undefined;
      // A row line identifies an outline example only within the saved file revision.
      const lastResult = details && runnable && historical && sameTest(historical) &&
        (!scenario.isScenarioOutline || historical.version === version) ? historical.status : undefined;
      story.rows.push({ id, name: scenarioDisplayName(scenario), source, tags: visibleTags, status, criteria: [...ids],
        selected: false, ...(verified?.label ? { failure: verified.label } : {}),
        ...(lastResult === "Passed" || lastResult === "Failed" ? { history: lastResult } : {}),
        ...(criterionEvidence ? { criterionEvidence } : {}) });
      count(story.summary, status);
      for (const cid of ids) {
        const criterion: StoryCriterion = story.criteria.get(cid) ?? { key, id: cid, total: 0, passed: 0, failed: 0,
          ...(details?.readable ? { label: "Local mapping, no unique match found in Jira", unlisted: true } : { label: "Local mapping" }),
          ...(details ? { evidence: {} } : {}) };
        if (details && criterion.evidence && criterionEvidence) {
          const state = reviews.evidence(key, cid, details, scenario, reviewVersion, runStart);
          criterionEvidence.set(cid, state);
          criterion.evidence[state] = (criterion.evidence[state] ?? 0) + 1;
          count(criterion, state === "Current" ? status : "No result");
        } else if (runnable) {count(criterion, status);}
        story.criteria.set(cid, criterion);
      }
    }
  }
  for (const { summary, criteria } of stories.values()) {
    const listed = [...criteria.values()].filter(c => !c.unlisted);
    summary.criteria = listed.length;
    summary.unmapped = listed.filter(c => !c.total).length;
  }
  return { stories, failures, parentOf, evidenceGap };
}
