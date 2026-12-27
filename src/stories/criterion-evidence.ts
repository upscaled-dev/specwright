import { realpath } from "node:fs/promises";
import { opensScenario, scenarioGherkinSlice } from "../parsers/gherkin-slice";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import { nodeEvidenceFs } from "../traceability/evidence-resolution";
import { normalizePath } from "../traceability/scenario-ref";
import type { Scenario } from "../types";
import type { CriterionEvidence } from "../webview/story-protocol";
import { MAX_REVIEW_TEXT, type JiraStory } from "./jira-story";

const MAX_REVIEWS = 500;
const MAX_REVIEW_FEATURE_BYTES = 512 * 1024;
const MAX_REVIEW_FEATURE_LINES = 8_000;

function requirement(story: JiraStory | undefined, criterion: string) {
  const revision = story?.revision;
  const entry = revision?.criteria.get(criterion);
  if (revision && entry) {
    const { site, issueId, context } = revision;
    return { site, issueId, context, ...entry };
  }
  return undefined;
}

type Requirement = NonNullable<ReturnType<typeof requirement>>;

function sameRequirement(a: Requirement, b: Requirement | undefined): boolean {
  return !!b && a.site === b.site && a.issueId === b.issueId && a.childId === b.childId &&
    a.context === b.context && a.text === b.text && a.scope?.length === b.scope?.length &&
    (a.scope?.every((part, i) => part === b.scope?.[i]) ?? true);
}

function reviewableScenario(scenario: Scenario): boolean {
  const { filePath, lineNumber } = scenario;
  return !!filePath && Number.isSafeInteger(lineNumber) && lineNumber > 0 && !!scenario.name.trim() &&
    (!scenario.isScenarioOutline || isOutlineExampleRow(scenario) && !!scenario.outlineName.trim() &&
      lineNumber > scenario.examplesBlockLineNumber && scenario.examplesBlockLineNumber > scenario.outlineLineNumber);
}

function scenarioRevision(scenario: Scenario, version: string): string {
  return JSON.stringify([version, scenario.isScenarioOutline, scenario.name,
    scenario.isScenarioOutline && scenario.outlineName,
    scenario.isScenarioOutline && scenario.outlineLineNumber,
    isOutlineExampleRow(scenario) && scenario.examplesBlockLineNumber]);
}

interface Approval {
  readonly key: string;
  readonly criterion: string;
  readonly requirement: Requirement;
  readonly scenario: string;
  readonly after: number;
  expired?: boolean;
}

function criterionEvidence(
  required: Requirement | undefined,
  scenario: Scenario,
  version: string,
  approval: Approval,
  startedAt: number | undefined,
): CriterionEvidence {
  const changed = approval.scenario !== scenarioRevision(scenario, version);
  if (changed && scenario.isScenarioOutline) {return "Review needed";}
  if (approval.expired || !sameRequirement(approval.requirement, required)) {return "Requirement changed";}
  if (changed) {return "Test changed";}
  return startedAt !== undefined && startedAt > approval.after ? "Current" : "Rerun needed";
}

function reviewKey(key: string, criterion: string, scenario: Scenario): string {
  return JSON.stringify([key, criterion, normalizePath(scenario.filePath), scenario.lineNumber]);
}

export class CriterionReviews {
  private readonly approvals = new Map<string, Approval>();

  public clear(key?: string): void {
    if (key === undefined) {this.approvals.clear(); return;}
    for (const [id, approval] of this.approvals) {
      if (approval.key === key) {this.approvals.delete(id);}
    }
  }

  public loaded(key: string, jira: JiraStory): void {
    for (const approval of this.approvals.values()) {
      if (approval.key === key && !sameRequirement(approval.requirement, requirement(jira, approval.criterion))) {
        approval.expired = true;
      }
    }
  }

  public evidence(key: string, criterion: string, story: JiraStory, scenario: Scenario,
    version: string | undefined, startedAt: number | undefined): CriterionEvidence {
    if (!version || !story.revision?.criteria.has(criterion) || !reviewableScenario(scenario)) {return "Baseline unknown";}
    const approval = this.approvals.size ? this.approvals.get(reviewKey(key, criterion, scenario)) : undefined;
    if (!approval) {return "Review needed";}
    return criterionEvidence(requirement(story, criterion), scenario, version, approval, startedAt);
  }

  public approve(key: string, criterion: string, story: JiraStory, scenario: Scenario,
    version: string | undefined, after: number): boolean {
    const required = requirement(story, criterion);
    if (!required || !version || !reviewableScenario(scenario)) {return false;}
    const revision = scenarioRevision(scenario, version);
    const identity = reviewKey(key, criterion, scenario);
    this.approvals.delete(identity);
    this.approvals.set(identity, { key, criterion, requirement: required, scenario: revision, after });
    if (this.approvals.size > MAX_REVIEWS) {
      const oldest = this.approvals.keys().next();
      if (!oldest.done) {this.approvals.delete(oldest.value);}
    }
    return true;
  }
}

export async function reviewText(
  story: JiraStory, criterion: string, scenario: Scenario, version: string, signal: AbortSignal,
) {
  const required = requirement(story, criterion);
  if (!required) {return undefined;}
  try {
    const file = await realpath(scenario.filePath);
    signal.throwIfAborted();
    const content = await nodeEvidenceFs.read(file, MAX_REVIEW_FEATURE_BYTES, version, signal);
    if (!content) {return undefined;}
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(content).split("\n");
    if (lines.length > MAX_REVIEW_FEATURE_LINES) {return undefined;}
    const header = scenario.isScenarioOutline ? scenario.outlineLineNumber : scenario.lineNumber;
    const title = scenario.isScenarioOutline ? scenario.outlineName : scenario.name;
    if (!opensScenario(lines[header - 1], title)) {return undefined;}
    const gherkin = scenarioGherkinSlice(lines, header);
    if (gherkin.length > MAX_REVIEW_TEXT) {return undefined;}
    const example = scenario.isScenarioOutline ? gherkin.split("\n")[scenario.lineNumber - header]?.trim() : undefined;
    if (scenario.isScenarioOutline && (!example?.startsWith("|") || !example.endsWith("|"))) {return undefined;}
    const context = [required.context, ...(required.scope ?? [])].join("\n\n");
    return { context, criterion: required.text, gherkin, ...(example ? { example } : {}) };
  } catch {
    return undefined;
  }
}
