import { caseLabel, matchesDefectCase } from "../defects/defect-tracking-scope";
import { TitleSearch, words } from "../framework-map/search";
import { trackedExecutionCases, type DefectCase } from "../webview/defects-protocol";
import type { MapNode } from "../webview/framework-map-protocol";
import { projectFromKey } from "../xray/xray-adapter";
import type { History, Report } from "./defect-input";
import { isContentTerm } from "./terms";

type Issue = Pick<Report, "id" | "key" | "classification"> & {
  duplicateOf: Report["duplicateOf"];
  title: string;
  evidence: Map<string, Report>;
};
type Group = {
  id: string;
  key: string;
  title: string;
  classification: Report["classification"];
  members: { id: string; key: string }[];
  cases: readonly DefectCase[];
  reopened: { id: string; key: string; at: string }[];
  evidence: Report[];
};
type Clue = {
  id: string; key: string; title: string; classification: Report["classification"];
  source: { id: string; key: string }; terms: string[];
};
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Compare values independently of JSON field order. Preserve trace order and
// distinguish runs that share a local ID but carry different observations.
function evidenceKey({
  title, trigger, expected, actual, resolution, versions, criteria, fixes, cases, reopened, runs,
}: Report): string {
  return JSON.stringify([
    title, trigger, expected, actual, resolution, versions, criteria, fixes,
    cases.map(({ id, example }) => [id, example]), reopened,
    runs.map(run => [
      run.runId, run.attempt, run.identity.id, run.identity.example, run.kind, run.outcome, run.project, run.environment,
      run.revision, run.failedStep, run.flaky, run.mixedEnvironments, run.multipleProjects,
    ]),
  ]);
}

function issuesFor({ scope, reports }: History) {
  const issues = new Map<string, Issue>();
  const keys = new Map<string, string>();
  for (const report of reports) {
    const { id, key, classification, duplicateOf } = report;
    if (projectFromKey(key) !== scope.project) {throw new Error("Defect report is outside the project scope.");}
    const prior = issues.get(id);
    if (prior && (prior.key !== key || prior.classification !== classification || prior.duplicateOf !== duplicateOf)) {
      throw new Error("Conflicting defect identity, classification or duplicate reference.");
    }
    if (keys.has(key) && keys.get(key) !== id) {throw new Error("Conflicting IDs for a defect key.");}
    keys.set(key, id);
    const issue = prior ?? { id, key, classification, duplicateOf, title: report.title, evidence: new Map<string, Report>() };
    if (compareText(report.title, issue.title) < 0) {issue.title = report.title;}
    issue.evidence.set(evidenceKey(report), report);
    issues.set(id, issue);
  }
  return issues;
}

function groupIssues(issues: Map<string, Issue>) {
  const roots = new Map<string, Issue>();

  // Resolve each chain iteratively and remember the canonical issue for every
  // dependency visited. Even a long chain is traversed only once.
  function canonical(issue: Issue) {
    const visited = new Set<string>();
    let current = issue;
    while (!roots.has(current.id) && current.duplicateOf !== undefined) {
      if (visited.has(current.id)) {throw new Error("Cycle in confirmed defect duplicates.");}
      visited.add(current.id);
      const next = issues.get(current.duplicateOf);
      if (!next) {throw new Error("Unknown duplicate defect in this project scope.");}
      if (current.classification !== "confirmed" || next.classification !== "confirmed") {
        throw new Error("Only confirmed defects can be grouped as duplicates.");
      }
      current = next;
    }
    const root = roots.get(current.id) ?? current;
    roots.set(root.id, root);
    for (const id of visited) {roots.set(id, root);}
    return root;
  }

  const clusters = new Map<Issue, Issue[]>();
  for (const issue of issues.values()) {
    const root = canonical(issue);
    const members = clusters.get(root) ?? [];
    members.push(issue);
    clusters.set(root, members);
  }
  return clusters;
}

function reviewedGroup(root: Issue, members: Issue[], scope: History["scope"]): Group {
  const tracking = { suite: scope.suite, projects: [scope.project] };
  const cases = new Map<string, DefectCase>();
  const reopened: Group["reopened"] = [];
  const reports: Report[] = [];
  members.sort((a, b) => compareText(a.key, b.key));
  for (const member of members) {
    const ordered = [...member.evidence].sort((a, b) => compareText(a[0], b[0])).map(([, report]) => report);
    const times = new Set<string>();
    for (const identity of trackedExecutionCases({ cases: ordered.flatMap(report => report.cases) })) {
      cases.set(caseLabel(tracking, identity), identity);
    }
    for (const report of ordered) {
      for (const time of report.reopened) {times.add(time);}
      reports.push(report);
    }
    for (const at of times) {reopened.push({ id: member.id, key: member.key, at });}
  }
  const orderedCases = [...cases].sort((a, b) => compareText(a[0], b[0])).map(([, identity]) => identity);
  return {
    id: root.id, key: root.key, title: root.title, classification: root.classification,
    members: members.map(({ id, key }) => ({ id, key })),
    cases: orderedCases,
    reopened: reopened.sort((a, b) => compareText(a.at, b.at) || compareText(a.key, b.key)),
    evidence: reports,
  };
}

function wording(groups: readonly Group[], query: string | undefined) {
  const wordingClues: Clue[] = [];
  if (query === undefined) {return { wordingClues, wordingLimited: false };}
  if (typeof query !== "string" || query.length > 2048) {throw new Error("Expected a size-limited defect wording query.");}
  const components = new Set(words(query));
  if (components.size > 100) {throw new Error("Defect wording query exceeds the term limit.");}
  if (!components.size) {return { wordingClues, wordingLimited: false };}
  const sources = new Map<MapNode, { group: Group; report: Report }>();
  for (const group of groups) {
    for (const report of group.evidence) {
      const node: MapNode = {
        id: String(sources.size), type: "Scenario", file: "history", line: sources.size + 1,
        title: [report.title, report.trigger, report.expected, report.actual].join(" "),
      };
      sources.set(node, { group, report });
    }
  }
  const index = new TitleSearch([...sources.keys()]);
  if (index.limited) {return { wordingClues, wordingLimited: true };}
  const terms = [...new Set(words(query, term => index.hasTerm(term)))].filter(isContentTerm);
  if (terms.length > 100) {throw new Error("Defect wording query exceeds the term limit.");}
  const ranked = [...index.termScores(terms, true)].sort((a, b) => b[1].value - a[1].value || a[0].line - b[0].line);
  const groupsSeen = new Set<string>();
  const required = Math.min(2, terms.length);
  for (const [node, { count }] of ranked) {
    const source = sources.get(node);
    if (!source || count < required || groupsSeen.has(source.group.id)) {continue;}
    const { group, report } = source;
    wordingClues.push({
      id: group.id, key: group.key, title: group.title, classification: group.classification,
      source: { id: report.id, key: report.key },
      terms: index.matchedTerms(node, terms),
    });
    groupsSeen.add(group.id);
    if (wordingClues.length === 10) {break;}
  }
  return { wordingClues, wordingLimited: false };
}

export function reviewHistory(data: History, target?: DefectCase, query?: string) {
  const { scope } = data;
  const groups = [...groupIssues(issuesFor(data))].map(([root, members]) => reviewedGroup(root, members, scope))
    .sort((a, b) => compareText(a.key, b.key));
  const selected = target ? groups.filter(group => matchesDefectCase(group, target)) : groups;
  const categories: Record<Report["classification"], Group[]> = {
    confirmed: [], flaky: [], infrastructure: [], untriaged: [],
  };
  let issues = 0;
  let reports = 0;
  for (const group of selected) {
    categories[group.classification].push(group);
    issues += group.members.length;
    reports += group.evidence.length;
  }
  const missingReproducers = groups.filter(group => group.classification === "confirmed" && !group.cases.length)
    .map(({ id, key }) => ({
      id, key, scope, prompt: "Is a regression test missing, or is there an existing case to link?",
    }));
  return {
    scope, ...(target && { target }),
    counts: {
      issues, reports, confirmed: categories.confirmed.length, flaky: categories.flaky.length,
      infrastructure: categories.infrastructure.length, untriaged: categories.untriaged.length,
    },
    ...categories, missingReproducers, ...wording(groups, query),
  };
}
