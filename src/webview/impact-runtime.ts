import type { ImpactApprovalRow, RuntimeAttempt, RuntimeObservations } from "./impact-protocol";
import { element as text, impactEvidenceSection } from "./impact-evidence-section";

function locations(parent: HTMLElement, attempt: RuntimeAttempt, assertions: boolean): void {
  const group = impactEvidenceSection(parent, assertions ? "assertions" : "reached",
    assertions ? "Assertion evidence" : "Reached step locations", "h5");
  const matching = attempt.locations.filter(location => (location.kind === "assertion") === assertions);
  if (!matching.length) {text(group, "p", "Unknown"); return;}
  const list = document.createElement("ul");
  for (const location of matching) {
    const detail = location.kind === "assertion" ? ` · ${location.outcome}` : location.kind === "bdd-step" ? " · BDD step" : "";
    text(list, "li", `${location.file}:${location.line}${detail}`);
  }
  group.append(list);
}

const attemptStatus = { passed: "Passed", failed: "Failed", timedOut: "Timed out", skipped: "Skipped", interrupted: "Interrupted" } as const;
const rowKey = ({ file, line }: Pick<ImpactApprovalRow, "file" | "line">) => `${file}:${line}`;
const projectName = ({ project }: RuntimeAttempt) => project || "Default project";

export function renderRuntimeObservations(parent: HTMLElement, rows: readonly Pick<ImpactApprovalRow, "file" | "line" | "label">[],
  runtime: RuntimeObservations | undefined, state: string): void {
  const content = impactEvidenceSection(parent, "runtime", "Runtime observations");
  if (!runtime) {text(content, "p", "Runtime observations are unknown for this run."); return;}
  text(content, "p", `Environment ${runtime.environment} (run label)`);
  text(content, "p", "Unobserved paths are unknown. Step locations do not measure coverage.");
  if (runtime.incomplete || state !== "complete") {text(content, "p", "Some runtime observations are unavailable.");}
  const byRow = new Map<string, RuntimeAttempt[]>();
  const projectIds = new Map<string, string | null>();
  for (const attempt of runtime.attempts) {
    const key = rowKey(attempt);
    const matches = byRow.get(key) ?? [];
    matches.push(attempt);
    byRow.set(key, matches);
    const name = projectName(attempt);
    const priorId = projectIds.get(name);
    projectIds.set(name, priorId === undefined || priorId === attempt.projectId ? attempt.projectId : null);
  }
  for (const row of rows) {
    const key = rowKey(row);
    const group = document.createElement("div");
    group.dataset["runtimeRow"] = key;
    text(group, "h4", `${row.label} (${key})`);
    const attempts = byRow.get(key);
    if (!attempts?.length) {text(group, "p", "Runtime observations are unknown for this test.");}
    for (const attempt of attempts ?? []) {
      const item = document.createElement("div");
      item.dataset["attempt"] = String(attempt.attempt);
      item.dataset["project"] = attempt.project;
      item.dataset["projectId"] = attempt.projectId;
      const repetition = attempt.repetition > 1 ? ` · Repetition ${attempt.repetition}` : "";
      const name = projectName(attempt);
      const project = projectIds.get(name) === null ? `${name} (${attempt.projectId || "default ID"})` : name;
      const environment = attempt.environment ? ` · Environment ${attempt.environment}` : "";
      text(item, "p", `${project} · Attempt ${attempt.attempt} · ${attemptStatus[attempt.status]}${repetition}${environment}`);
      if (attempt.truncated) {text(item, "p", "Some locations are unknown for this attempt.");}
      locations(item, attempt, false);
      locations(item, attempt, true);
      group.append(item);
    }
    content.append(group);
  }
}
