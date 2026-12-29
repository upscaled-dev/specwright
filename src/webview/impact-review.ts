import { matchesCapability } from "./impact-capability-protocol";
import { mountCapability } from "./impact-capability";
import { impactEvidenceSections, validTraceEnvironment, type CommittedImpactSelection, type ImpactAction, type ImpactEvidenceKind,
  type ImpactView } from "./impact-protocol";
import { renderRuntimeObservations } from "./impact-runtime";
import { renderImpactBenchmark } from "./impact-benchmark";
import { impactEvidenceSection } from "./impact-evidence-section";
import { mountImpactKnowledge } from "./impact-knowledge";
import { mountImpactObservations } from "./impact-observation";

declare function acquireVsCodeApi(): { postMessage(action: ImpactAction): void };

const vscode = acquireVsCodeApi();
const instance = document.body.dataset["instance"] ?? "";
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const search = byId<HTMLFormElement>("search");
const mode = byId<HTMLSelectElement>("mode");
const requirement = byId<HTMLTextAreaElement>("requirement");
const baseline = byId<HTMLInputElement>("baseline");
const changeTarget = byId<HTMLInputElement>("change-target");
const impactWording = byId<HTMLTextAreaElement>("impact-wording");
const analyze = byId<HTMLButtonElement>("analyze");
const filter = byId<HTMLInputElement>("filter");
const review = byId<HTMLButtonElement>("review");
const trace = byId<HTMLInputElement>("impact-trace");
const environment = byId<HTMLInputElement>("impact-environment");
const benchmark = byId<HTMLButtonElement>("impact-benchmark");
const benchmarkEnvironment = byId<HTMLInputElement>("impact-benchmark-environment");
const benchmarkHistory = byId<HTMLInputElement>("impact-benchmark-history");
const benchmarkResult = byId("impact-benchmark-result");
const clear = byId<HTMLButtonElement>("clear");
const savedRuns = byId<HTMLButtonElement>("saved-runs");
const folders = search.querySelectorAll<HTMLInputElement>('input[name="folder"]');
const folderIndex = (): number | undefined => {
  if (!folders.length) {return 0;}
  const checked = [...folders].find(folder => folder.checked);
  return checked ? Number(checked.value) : undefined;
};
const selected = new Set<number>();
const pageSize = 50;
let results: Extract<ImpactView, { type: "results" }> | undefined;
let matches: number[] = [];
let page = 0;
let busy = false;
let savedDetailId: string | undefined;
let savedRunIds = new Set<string>();
const teamKnowledge = mountImpactKnowledge(instance, folderIndex, action => {
  if (action.type === "capability-explore") {resetResults();}
  setBusy(true, action.type === "capability-explore" ? "Tracing linked examples…" : "Reviewing team knowledge…");
  vscode.postMessage(action);
}, resetResults);
const observationLibrary = mountImpactObservations(instance, folderIndex, action => {
  setBusy(true, "Reviewing runtime observations…");
  vscode.postMessage(action);
});

const capability = mountCapability(instance, folderIndex, filter, () => matches, selected, action => {
  setBusy(true, "Reviewing capability evidence…");
  vscode.postMessage(action);
});
capability.setBusy(false);

const targets = {
  criterion: ["Jira criterion tag", "Example: @AC_SHOP-142_1"],
  branch: ["Local branch name", "Example: SHOP-142-payments"],
  "pull-request": ["Pull request number", "Example: 17"],
} as const satisfies Record<CommittedImpactSelection["mode"], readonly [string, string]>;

function selectionMode(): CommittedImpactSelection["mode"] | undefined {
  const value = mode.value;
  return value === "criterion" || value === "branch" || value === "pull-request" ? value : undefined;
}

function reviewFields(): void {
  const selection = selectionMode();
  const committed = byId<HTMLFieldSetElement>("committed");
  const wording = byId<HTMLFieldSetElement>("wording");
  committed.hidden = !selection;
  committed.disabled = busy || !selection;
  wording.hidden = !!selection;
  wording.disabled = busy || !!selection;
  byId("impact-wording-field").hidden = selection !== "criterion";
  impactWording.disabled = busy || selection !== "criterion";
  if (selection) {
    const [label, placeholder] = targets[selection];
    byId("change-target-label").textContent = label;
    changeTarget.placeholder = placeholder;
  }
  analyze.textContent = selection ? "Review change" : "Find tests";
}

function controls(): void {
  const filled = selectionMode() ? baseline.value.trim() && changeTarget.value.trim() : requirement.value.trim();
  analyze.disabled = busy || !filled || (folders.length > 0 && ![...folders].some(folder => folder.checked));
  const tracing = !!results?.change && trace.checked;
  byId("impact-runtime").hidden = !results?.change;
  trace.disabled = busy;
  byId("impact-environment-field").hidden = !tracing;
  environment.disabled = busy || !tracing;
  byId("impact-benchmark-options").hidden = !results?.change;
  benchmark.disabled = busy || !results?.change || !validTraceEnvironment(benchmarkEnvironment.value.trim());
  clear.disabled = busy || !selected.size;
  review.disabled = clear.disabled || (tracing && !validTraceEnvironment(environment.value.trim()));
  const total = results?.rows.length ?? 0;
  byId("counts").textContent = `${matches.length} of ${total} ${total === 1 ? "test" : "tests"} · ${selected.size} selected`;
}

function setBusy(value: boolean, notice: string): void {
  busy = value;
  savedRuns.disabled = value;
  teamKnowledge.setBusy(value);
  observationLibrary.setBusy(value);
  capability.setBusy(value);
  mode.disabled = value;
  requirement.disabled = value;
  folders.forEach(folder => {folder.disabled = value;});
  byId("results").inert = value;
  byId("notice").textContent = notice;
  reviewFields();
  controls();
}

function savedBranch(branch: string | null): string {
  return branch === null ? "Detached HEAD" : `Branch ${branch}`;
}

function renderSavedRuns({ runs, story }: Extract<ImpactView, { type: "saved-runs" }>): void {
  if (story) {
    byId("saved").hidden = false;
    savedRuns.setAttribute("aria-expanded", "true");
  }
  if (byId("saved").hidden) {return;}
  savedRunIds = new Set(runs.map(run => run.id));
  byId("saved-heading").textContent = story ? `Saved impact runs for ${story}` : "Saved impact runs";
  const list = byId("saved-run-list");
  list.replaceChildren();
  byId("saved-notice").textContent = runs.length ? "" : "No saved impact runs.";
  if (savedDetailId && !savedRunIds.has(savedDetailId)) {renderSavedRun(undefined);}
  for (const run of runs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "workspace-action workspace-action--quiet";
    button.dataset["runId"] = run.id;
    button.textContent = `${new Date(run.createdAt).toLocaleString()} · ${savedBranch(run.branch)} · ${run.selected} selected`;
    button.onclick = () => {if (!busy) {vscode.postMessage({ type: "saved-run", instance, id: run.id });}};
    list.append(button);
  }
}

function showUnresolved(parent: HTMLElement, messages: readonly string[]): void {
  if (!messages.length) {return;}
  const section = impactEvidenceSection(parent, "unresolved", "Unresolved changes");
  const list = document.createElement("ul");
  for (const message of messages) {
    const item = document.createElement("li");
    item.textContent = message;
    list.append(item);
  }
  section.append(list);
}

function evidenceGroups(parent: HTMLElement, kinds: ReadonlySet<ImpactEvidenceKind>): Map<ImpactEvidenceKind, HTMLElement> {
  const groups = new Map<ImpactEvidenceKind, HTMLElement>();
  for (const kind of Object.keys(impactEvidenceSections) as ImpactEvidenceKind[]) {
    if (kinds.has(kind)) {groups.set(kind, impactEvidenceSection(parent, kind, impactEvidenceSections[kind]));}
  }
  return groups;
}

function renderSavedRun(run: Extract<ImpactView, { type: "saved-run" }>["run"]): void {
  if (byId("saved").hidden || (run && !savedRunIds.has(run.id))) {return;}
  savedDetailId = run?.id;
  const detail = byId("saved-run-detail");
  detail.replaceChildren();
  detail.hidden = !run;
  byId("saved-notice").textContent = run ? "" : "This impact run is unavailable in the current list.";
  if (!run) {observationLibrary.attachExport(detail); return;}
  const { base, head, repositoryId, graphFingerprint, rows } = run;
  for (const text of [`Run ${run.id} · ${run.state}`, savedBranch(run.branch), `Base commit ${base}`,
    `Head commit ${head}`, `Repository ${repositoryId}`, `Graph fingerprint ${graphFingerprint}`, ...(run.criterion ? [run.criterion] : [])]) {
    const line = document.createElement("p");
    line.textContent = text;
    detail.append(line);
  }
  const groups = evidenceGroups(detail, new Set(rows.flatMap(row => (row.kind ? [row.kind] : []))));
  const approvals = new Map<HTMLElement, HTMLUListElement>();
  for (const row of rows) {
    const section = row.kind ? groups.get(row.kind) ?? detail : detail;
    let list = approvals.get(section);
    if (!list) {
      list = document.createElement("ul");
      approvals.set(section, list);
      section.append(list);
    }
    const item = document.createElement("li");
    item.textContent = `${row.label} (${row.file}:${row.line})`;
    if (row.outcome !== undefined) {
      const state = document.createElement("small");
      const outcome = row.outcome.charAt(0).toUpperCase() + row.outcome.slice(1).replace("-", " ");
      state.textContent = `${row.selected ? "Selected" : "Unselected"} · ${outcome}`;
      item.append(state);
    }
    const reason = document.createElement("small");
    reason.textContent = row.reason;
    item.append(reason);
    list.append(item);
  }
  const analysis = run.analysis;
  if (analysis) {
    showUnresolved(detail, analysis.unresolved);
    if (analysis.omittedRows || analysis.omittedWarnings) {
      const limits = document.createElement("p");
      const tests = `${analysis.omittedRows} ${analysis.omittedRows === 1 ? "test" : "tests"}`;
      const warnings = `${analysis.omittedWarnings} ${analysis.omittedWarnings === 1 ? "warning" : "warnings"}`;
      limits.textContent = `Saved evidence limit reached. ${tests} and ${warnings} omitted.`;
      detail.append(limits);
    }
  } else {
    const limits = document.createElement("p");
    limits.textContent = "This run retained approved rows only.";
    detail.append(limits);
  }
  renderRuntimeObservations(detail, run.rows.filter(row => row.selected), run.runtime, run.state);
  observationLibrary.attachExport(detail, { id: run.id, branch: run.branch, attempts: run.runtime?.attempts.length ?? 0 });
}

function openButton(index: number, target: "test" | "change", label: string, location: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = "workspace-action workspace-action--quiet";
  button.type = "button";
  button.textContent = `${label} ${location}`;
  button.onclick = () => {
    if (!results || busy) {return;}
    setBusy(true, "Checking reviewed source…");
    vscode.postMessage({ type: "open", instance, revision: results.revision, index, target });
  };
  return button;
}

function renderRows(): void {
  if (!results) {return;}
  const rows = byId("rows");
  rows.replaceChildren();
  const visible = matches.slice(page * pageSize, (page + 1) * pageSize);
  const kinds = new Set<ImpactEvidenceKind>();
  for (const index of visible) {
    const kind = results.rows[index]?.kind;
    if (kind) {kinds.add(kind);}
  }
  const groups = evidenceGroups(rows, kinds);
  for (const index of visible) {
    const row = results.rows[index];
    if (!row) {continue;}
    const choice = document.createElement("label");
    choice.className = "choice";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = selected.has(index);
    box.disabled = !row.available;
    box.addEventListener("change", () => {
      capability.resetPreview();
      if (box.checked) {selected.add(index);} else {selected.delete(index);}
      controls();
    });
    const title = document.createElement("span");
    title.textContent = row.label;
    for (const text of [row.description, row.detail]) {
      const line = document.createElement("small");
      line.textContent = text;
      title.append(line);
    }
    choice.append(box, title);
    const section = row.kind ? groups.get(row.kind) ?? rows : rows;
    if (row.testSource || row.changedSource) {
      const entry = document.createElement("div");
      entry.className = "result-row";
      const actions = document.createElement("div");
      actions.className = "result-actions";
      if (row.testSource) {actions.append(openButton(index, "test", "Open test", row.description));}
      if (row.changedSource) {actions.append(openButton(index, "change", "Open changed source", row.changedSource));}
      if (results.capability) {capability.addInspect(actions, index);}
      entry.append(choice, actions);
      section.append(entry);
    } else {section.append(choice);}
  }
  if (!matches.length) {rows.textContent = "No tests match this filter.";}
  const pages = Math.ceil(matches.length / pageSize);
  byId("pages").hidden = pages <= 1;
  byId("page").textContent = `Page ${page + 1} of ${pages}`;
  byId<HTMLButtonElement>("previous").disabled = page === 0;
  byId<HTMLButtonElement>("next").disabled = page + 1 >= pages;
  controls();
}

function applyFilter(): void {
  const term = filter.value.trim().toLowerCase();
  matches = [];
  results?.rows.forEach((row, i) => {
    const match = row.file ? matchesCapability({ file: row.file, label: row.label }, term)
      : row.label.toLowerCase().includes(term) || row.description.toLowerCase().includes(term);
    if (match) {matches.push(i);}
  });
  capability.invalidate();
  page = 0;
  renderRows();
}

function resetResults(): void {
  byId("notice").textContent = "";
  results = undefined;
  capability.setReview();
  trace.checked = false;
  environment.value = "";
  benchmarkResult.hidden = true;
  benchmarkResult.replaceChildren();
  selected.clear();
  matches = [];
  filter.value = "";
  byId("results").hidden = true;
  const summary = byId("change-summary");
  summary.hidden = true;
  summary.textContent = "";
  byId("rows").replaceChildren();
  byId("impact-unresolved").replaceChildren();
  controls();
}

search.addEventListener("input", event => {
  if (event.target === mode) {changeTarget.value = "";}
  if ([...folders].some(folder => folder === event.target)) {
    teamKnowledge.changeFolder();
    observationLibrary.changeFolder();
    capability.changeFolder();
  }
  reviewFields();
  resetResults();
});
search.addEventListener("submit", event => {
  event.preventDefault();
  if (analyze.disabled) {return;}
  const folder = folderIndex() ?? 0;
  const selection = selectionMode();
  const wording = selection === "criterion" ? impactWording.value.trim() : "";
  const knowledge = selection === undefined || selection === "criterion" ? teamKnowledge.searchScope() : undefined;
  resetResults();
  setBusy(true, selection ? "Reviewing committed change…" : "Finding tests…");
  vscode.postMessage(selection ? { type: "analyze-change", instance, folder, mode: selection,
    baseline: baseline.value.trim(), target: changeTarget.value.trim(), ...(wording && { wording }), ...(knowledge && { knowledge }) }
    : { type: "analyze", instance, folder, text: requirement.value.trim(), ...(knowledge && { knowledge }) });
});
filter.addEventListener("input", applyFilter);
savedRuns.onclick = () => {
  const saved = byId("saved");
  saved.hidden = !saved.hidden;
  savedRunIds.clear();
  savedRuns.setAttribute("aria-expanded", String(!saved.hidden));
  if (!saved.hidden) {
    savedDetailId = undefined;
    byId("saved-run-list").replaceChildren();
    byId("saved-run-detail").hidden = true;
    byId("saved-notice").textContent = "Loading saved impact runs…";
    vscode.postMessage({ type: "saved-runs", instance });
  } else {vscode.postMessage({ type: "close-saved-runs", instance });}
};
clear.onclick = () => {capability.resetPreview(); selected.clear(); renderRows();};
trace.onchange = controls;
environment.oninput = controls;
benchmarkEnvironment.oninput = controls;
benchmark.onclick = () => {
  if (!results?.change || benchmark.disabled) {return;}
  benchmarkResult.hidden = true;
  const history = benchmarkHistory.value.trim();
  setBusy(true, "Reviewing the full-suite benchmark…");
  vscode.postMessage({ type: "benchmark", instance, revision: results.revision, environment: benchmarkEnvironment.value.trim(),
    ...(history && { history }) });
};
byId("previous").onclick = () => {page--; renderRows(); byId("heading").focus();};
byId("next").onclick = () => {page++; renderRows(); byId("heading").focus();};
review.onclick = () => {
  if (!results || review.disabled) {return;}
  const traceEnvironment = results.change && trace.checked ? environment.value.trim() : undefined;
  trace.checked = false;
  environment.value = "";
  setBusy(true, "Reviewing selection…");
  vscode.postMessage({ type: "review", instance, revision: results.revision, indexes: [...selected].sort((a, b) => a - b),
    ...(traceEnvironment && { traceEnvironment }) });
};

window.addEventListener("message", ({ data }: MessageEvent<ImpactView>) => {
  if (data?.type === "saved-runs") {
    renderSavedRuns(data);
  } else if (data?.type === "saved-run") {
    renderSavedRun(data.run);
  } else if (data?.type === "benchmark") {
    if (results?.revision === data.revision) {renderImpactBenchmark(benchmarkResult, data.result);}
  } else if (data?.type === "knowledge") {
    teamKnowledge.show(data.folder, data.view);
  } else if (data?.type === "observation-library") {
    observationLibrary.show(data.folder, data.library, data.message, data.clear);
  } else if (data?.type === "observation-exported") {
    observationLibrary.showExportMessage(data.message);
  } else if (data?.type === "capability-reopened" || data?.type === "capability-preview" ||
      data?.type === "capability-path" || data?.type === "capability-exported") {
    if (data.type === "capability-reopened" && data.snapshot && data.folder === folderIndex()) {resetResults();}
    capability.show(data);
  } else if (data?.type === "results") {
    results = data;
    capability.setReview(data);
    byId("heading").textContent = data.capability ? "Linked tests" : "Suggested tests";
    const summary = byId("change-summary");
    const change = data.change;
    summary.hidden = !change;
    summary.textContent = change ? [change.criterion, `Base commit ${change.base}`, `Head commit ${change.head}`].filter(Boolean).join("\n") : "";
    byId("warnings").textContent = data.warnings.join("\n");
    const unresolved = byId("impact-unresolved");
    unresolved.replaceChildren();
    showUnresolved(unresolved, change?.unresolved ?? []);
    byId("results").hidden = false;
    applyFilter();
    setBusy(false, "");
    byId("heading").focus();
  } else if (data?.type === "notice" || data?.type === "idle") {
    if (data.type === "notice") {resetResults();}
    setBusy(false, data.type === "notice" ? data.message : "");
    if (data.type === "idle" && (results?.capability || !byId("impact-capability-reader").hidden)) {return;}
    if (results) {review.focus();} else if (selectionMode()) {changeTarget.focus();} else {requirement.focus();}
  }
});
vscode.postMessage({ type: "ready", instance });
