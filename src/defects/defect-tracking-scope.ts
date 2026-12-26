import { JIRA_PROJECT_KEY_SHAPE } from "../xray/xray-adapter";
import type { DefectCase, TrackedDefect } from "../webview/defects-protocol";

const ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const MAX_PROJECTS = 12;

export interface DefectTrackingScope {
  readonly suite: string;
  readonly projects: readonly string[];
}

export function trackingId(value: string): string | undefined {
  return ID.test(value) ? value : undefined;
}

export function trackingScope(suite: string, projects: readonly string[]): DefectTrackingScope | undefined {
  const id = typeof suite === "string" ? trackingId(suite) : undefined;
  if (!id || !Array.isArray(projects) || !projects.length || projects.length > MAX_PROJECTS ||
    !projects.every((project) => typeof project === "string")) {return undefined;}
  const keys = [...new Set(projects.map((project) => project.trim().toUpperCase()))];
  return keys.every((project) => project.length <= 64 && JIRA_PROJECT_KEY_SHAPE.test(project))
    ? { suite: id, projects: keys } : undefined;
}

export function suiteLabel(scope: DefectTrackingScope): string {
  return `sw-${scope.suite}`;
}

export function caseLabel(scope: DefectTrackingScope, identity: DefectCase): string {
  return [`sw1.${scope.suite}`, identity.id, identity.example].filter(Boolean).join(".");
}

export function matchesDefectCase(issue: Pick<TrackedDefect, "cases">, identity: DefectCase): boolean {
  return issue.cases.some(({ id, example }) => id === identity.id && example === identity.example);
}

export function associatedCases(scope: DefectTrackingScope, labels: readonly string[]): DefectCase[] {
  const cases: DefectCase[] = [];
  for (const label of labels) {
    const [version, suite, id, example, extra] = label.split(".");
    if (version !== "sw1" || suite !== scope.suite || !id || !trackingId(id) || extra !== undefined) {continue;}
    if (example !== undefined && !trackingId(example)) {continue;}
    cases.push({ id, example });
    if (cases.length >= 30) {break;}
  }
  return cases;
}
