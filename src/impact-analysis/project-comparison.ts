import { localCriterionId } from "../stories/criterion-id";
import { contextSpans, criterionWording, type ProjectIssue, type readProject } from "./project-input";
import { compareRules, exceptionIn, maxRulePassageLength } from "./rule-comparison";

type Snapshot = ReturnType<typeof readProject>;

const negativeWording = /n['‘’ʼʻ＇]t\b|\b(?:cannot|not|no|never|without)\b/i;

// An unchanged exemption can still exclude the amount that changed.
function restriction(text: string) {
  return !!exceptionIn(text) || negativeWording.test(text)
    || /[\d<>≤≥=]|\b(?:exclude\w*|waiv\w*|skip\w*|override\w*|ignore\w*|if|when|below|above|under|over|minimum|maximum)\b/i.test(text);
}

function source(snapshot: Snapshot, issue: ProjectIssue, id: string, paired?: string) {
  const { key, id: issueId, updated, summary, description, descriptionIncomplete, criteria } = issue;
  const context = contextSpans(description, criteria).map(({ start, end }) => description.slice(start, end));
  const criterion = criteria.find(item => item.id === id);
  const companion = criteria.filter(item => item.id !== id && item.id !== paired).map(item => criterionWording(item.text));
  const qualification = [summary, ...context, ...companion].find(restriction);
  const wording = criterion && criterionWording(criterion.text);
  const wordingStart = criterion && wording !== undefined ? criterion.end - wording.length : undefined;
  return { scope: snapshot.scope, key, issueId, updated, summary, context, qualification, criterion, wordingStart, wording,
    ...(descriptionIncomplete && { descriptionIncomplete }) };
}

export function checkProjectRules(snapshot: Snapshot, key: string, first: string, second: string) {
  const id = localCriterionId(second);
  if (!id || id === localCriterionId(first)) {throw new Error("Choose two distinct criteria.");}
  return compare(snapshot, snapshot, key, first, id);
}

export function compareProjectRules(before: Snapshot, after: Snapshot, key: string, criterion: string) {
  if (before.scope.site !== after.scope.site || before.scope.project !== after.scope.project) {
    throw new Error("Compare snapshots of the same Jira site and project.");
  }
  if (Date.parse(before.scope.capturedAt) >= Date.parse(after.scope.capturedAt)) {
    throw new Error("The second capture must be later than the first.");
  }
  return compare(before, after, key, criterion);
}

function compare(before: Snapshot, after: Snapshot, key: string, criterion: string, paired?: string) {
  const id = localCriterionId(criterion);
  const original = before.issues.find(item => item.key === key);
  if (!original || !id) {throw new Error("Choose a known original issue and a valid criterion ID.");}
  const current = after.issues.find(item => item.id === original.id);
  const left = source(before, original, id, paired);
  const right = current && source(after, current, paired ?? id, id);
  const confirm = (question: string) => ({ status: "confirmation-required", question, before: left, after: right ?? { scope: after.scope } });
  const identityQuestion = "Confirm the issue and criterion identities, including any rename, split or merge.";
  if (!right || key !== current?.key) {return confirm(identityQuestion);}
  if ((original.updated && Date.parse(original.updated) > Date.parse(before.scope.capturedAt))
    || (current.updated && Date.parse(current.updated) > Date.parse(after.scope.capturedAt))
    || (!paired && original.updated && current.updated && (Date.parse(original.updated) > Date.parse(current.updated)
      || (Date.parse(original.updated) === Date.parse(current.updated) && left.wording !== right.wording)))) {
    return confirm("Check the source revisions against the capture times.");
  }
  const incomplete = left.descriptionIncomplete || right.descriptionIncomplete
    ? "A Jira description is incomplete. Check the original criteria in Jira." : undefined;
  if (!left.wording || !right.wording || original.criteria.length !== current.criteria.length
    || original.criteria.some((item, i) => current.criteria[i]?.id !== item.id)) {
    return confirm(incomplete ?? identityQuestion);
  }
  if (original.summary !== current.summary || JSON.stringify(left.context) !== JSON.stringify(right.context)
    || original.criteria.some((item, i) => item.id !== id && item.text !== current.criteria[i]?.text)) {
    return confirm(incomplete ?? "Confirm the scope of the changed context or companion criteria.");
  }
  const mode = paired ? "same-snapshot" : "revisions";
  if (Math.max(left.wording.length, right.wording.length) > maxRulePassageLength) {
    return { ...confirm(incomplete ?? `Review the original criteria. One or both rule passages exceed the ${
      maxRulePassageLength.toLocaleString("en-US")}-character comparison limit.`), mode };
  }
  const comparison = compareRules(left.wording, right.wording);
  if (incomplete || left.qualification || right.qualification) {
    return {
      ...confirm(incomplete ?? "Does the surrounding restriction or exemption apply to this rule?"),
      mode,
      comparison: { ...comparison, evidence: { overlap: "unknown" as const } },
    };
  }
  // A reversal across revisions is a change. Only simultaneous rules can conflict.
  if (!paired) {delete comparison.evidence.conflict;}
  return { status: "compared", mode, before: left, after: right, comparison };
}
