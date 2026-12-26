import { associatedCases, caseLabel, matchesDefectCase, trackingId } from "../defects/defect-tracking-scope";
import { defectIssueKey } from "../defects/jira-defects";
import { criterionTag } from "../stories/criterion-id";
import { type DefectCase, DEFECT_SUMMARY_LIMIT, trackedExecutionCases } from "../webview/defects-protocol";
import { projectFromKey } from "../xray/xray-adapter";
import { record } from "../webview/protocol-validation";
import { utcTimestamp } from "./input";
import { issueId, issueIdentity, maxIssues, projectScope } from "./project-input";

type Run = {
  runId: string;
  attempt?: number;
  identity: DefectCase;
  kind: "original" | "verification" | "later";
  outcome: "failed" | "passed" | "timed-out" | "skipped";
  project?: string;
  environment?: string;
  revision?: string;
  failedStep?: string;
  flaky?: boolean;
  mixedEnvironments?: boolean;
  multipleProjects?: boolean;
};

export type Report = {
  id: string;
  key: string;
  title: string;
  classification: "confirmed" | "flaky" | "infrastructure" | "untriaged";
  duplicateOf?: string;
  cases: DefectCase[];
  reopened: string[];
  trigger?: string;
  expected?: string;
  actual?: string;
  versions: string[];
  resolution?: string;
  criteria: string[];
  fixes: string[];
  runs: Run[];
};

export type History = {
  scope: { site: string; project: string; suite: string; capturedAt: string; complete: true };
  reports: Report[];
};

function text(value: unknown, limit = 4096) {
  if (typeof value !== "string" || value.length > limit || !value.trim()) {throw new Error("Invalid defect evidence.");}
  return value;
}

function list(value: unknown, limit = 100): unknown[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value) || value.length > limit) {throw new Error("Invalid defect evidence list.");}
  return value;
}

function selected<T extends string>(value: unknown, choices: readonly T[]): T {
  const choice = choices.find(item => item === value);
  if (!choice) {throw new Error("Unknown defect classification or result.");}
  return choice;
}

export function historyTarget(id: unknown, example?: unknown): DefectCase {
  if (typeof id !== "string" || !trackingId(id) || (example !== undefined && (typeof example !== "string" || !trackingId(example)))) {
    throw new Error("Expected a tracked case ID and optional example ID.");
  }
  return { id, example };
}

function checkAccess(row: Record<string, unknown>, scope: History["scope"]) {
  for (const marker of ["private", "draft", "restricted"]) {
    if (row[marker] !== undefined && row[marker] !== false) {throw new Error("Remove private or draft evidence before importing.");}
  }
  for (const field of ["site", "suite"] as const) {
    if (row[field] !== undefined && row[field] !== scope[field]) {throw new Error("Defect evidence is outside the export scope.");}
  }
}

// Keep only the reviewed run fields. Error payloads and attachments stay in Defects.
function runEvidence(value: unknown, cases: DefectCase[], scope: History["scope"]): Run {
  if (!record(value) || !record(value["identity"])) {throw new Error("Missing defect run identity.");}
  checkAccess(value, scope);
  checkAccess(value["identity"], scope);
  const identity = historyTarget(value["identity"]["id"], value["identity"]["example"]);
  if (!matchesDefectCase({ cases }, identity)) {throw new Error("The run does not match a linked case and example.");}
  const run: Run = {
    runId: text(value["runId"], 128), identity,
    kind: selected(value["kind"], ["original", "verification", "later"]),
    outcome: selected(value["outcome"], ["failed", "passed", "timed-out", "skipped"]),
  };
  const attempt = value["attempt"];
  if (attempt !== undefined) {
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) {throw new Error("Invalid attempt number.");}
    run.attempt = attempt;
  }
  for (const field of ["project", "environment", "revision", "failedStep"] as const) {
    if (value[field] !== undefined) {run[field] = text(value[field], 512);}
  }
  for (const field of ["flaky", "multipleProjects", "mixedEnvironments"] as const) {
    const flag = value[field];
    if (flag === undefined) {continue;}
    if (typeof flag !== "boolean") {throw new Error("Invalid defect run flags.");}
    run[field] = flag;
  }
  return run;
}

function readReport(row: unknown, scope: History["scope"]): Report {
  if (!record(row)) {throw new Error("Invalid defect report.");}
  checkAccess(row, scope);
  // A report carries a Jira project. A run's project identifies the test configuration.
  if (row["project"] !== undefined && row["project"] !== scope.project) {throw new Error("Defect is outside the project scope.");}
  const { id, key } = issueIdentity(row["id"], row["key"], scope.project);
  const tracking = { suite: scope.suite, projects: [scope.project] };
  const labels = list(row["caseLabels"], 30).map(label => text(label, 128));
  const linked = associatedCases(tracking, labels);
  if (linked.length !== labels.length || linked.some((identity, i) => caseLabel(tracking, identity) !== labels[i])) {
    throw new Error("Invalid or out-of-scope tracked case.");
  }
  const cases = [...trackedExecutionCases({ cases: linked })];
  // A single execution can contain retries and multiple projects or examples.
  const observations = new Map<string, Run>();
  for (const item of list(row["runs"])) {
    const run = runEvidence(item, cases, scope);
    observations.set(JSON.stringify(run), run);
  }
  const result: Report = {
    id, key, cases, runs: [...observations.values()], title: text(row["title"], DEFECT_SUMMARY_LIMIT),
    classification: selected(row["classification"], ["confirmed", "flaky", "infrastructure", "untriaged"]),
    reopened: list(row["reopened"]).map(value => {
      if (typeof value !== "string" || utcTimestamp(value) === undefined || value > scope.capturedAt) {
        throw new Error("Invalid defect reopening time.");
      }
      return value;
    }),
    versions: list(row["versions"]).map(value => text(value, 128)),
    fixes: list(row["fixes"]).map(value => text(value, 256)),
    criteria: list(row["criteria"]).map(value => {
      const tag = criterionTag(text(value, 128));
      if (!tag || defectIssueKey(tag.key) !== tag.key || projectFromKey(tag.key) !== scope.project) {
        throw new Error("Invalid or out-of-scope criterion link.");
      }
      return `@AC_${tag.key}_${tag.id.slice(3)}`;
    }),
  };
  const duplicate = row["duplicateOf"];
  if (duplicate !== undefined) {
    if (!issueId(duplicate)) {throw new Error("Invalid duplicate issue ID.");}
    result.duplicateOf = duplicate;
  }
  for (const field of ["trigger", "expected", "actual", "resolution"] as const) {
    if (row[field] !== undefined) {result[field] = text(row[field]);}
  }
  return result;
}

export function readHistory(value: unknown): History {
  if (!record(value) || value["version"] !== 1 || value["complete"] !== true || !Array.isArray(value["reports"])) {
    throw new Error("Expected a complete version 1 defect export.");
  }
  const { suite, capturedAt } = value;
  if (typeof suite !== "string" || !trackingId(suite) || typeof capturedAt !== "string" || utcTimestamp(capturedAt) === undefined) {
    throw new Error("Expected a tracked suite and UTC capture time.");
  }
  const scope: History["scope"] = { ...projectScope(value["site"], value["project"]), suite, capturedAt, complete: true };
  checkAccess(value, scope);
  const reports = list(value["reports"], maxIssues).map(row => readReport(row, scope));
  return { scope, reports };
}
