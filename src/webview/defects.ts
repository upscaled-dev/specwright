import {
  DEFECT_DESCRIPTION_EXAMPLE, type DefectDetail, type DefectField, type DefectRunRow, type DefectsClientMessage,
  type DefectsHostMessage, type FailureRow,
} from "./defects-protocol";
import { renderDefectMarkdown } from "./defect-markdown-preview";
import { applyMarkdownFormat, markdownFormats, type MarkdownFormat } from "./markdown-formatting";
import { DefectsTeamView } from "./defects-team";

const vscode = acquireVsCodeApi();

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function post(message: DefectsClientMessage): void {vscode.postMessage(message);}

const search = element<HTMLInputElement>("search");
const runStatus = element<HTMLSelectElement>("run-status");
const dateRange = element<HTMLSelectElement>("date-range");
const failureStatus = element<HTMLSelectElement>("failure-status");
const summary = element<HTMLInputElement>("summary");
const description = element<HTMLTextAreaElement>("description");
const templateText = element<HTMLTextAreaElement>("template-text");
const templatePreview = element<HTMLDetailsElement>("template-preview-toggle");
const project = element<HTMLInputElement>("project");
const priority = element<HTMLInputElement>("priority");
const issue = element<HTMLInputElement>("issue");
const submit = element<HTMLButtonElement>("submit");
const screenshot = element<HTMLImageElement>("screenshot");
const video = element<HTMLVideoElement>("video");
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

let runs: readonly DefectRunRow[] = [];
let site: string | undefined;
let trusted = false;
let busy = false;
let lastSubmissionId = 0;
let pendingSubmission: number | undefined;
let runId: string | undefined;
let failureId: string | undefined;
let detail: DefectDetail | undefined;
let mode: "create" | "link" = "create";
let previewDescription = false;
let descriptionExample: string | undefined;
let previewEvidenceId: string | undefined;
let listedFailures: readonly FailureRow[] = [];
let editingFailureId: string | undefined;
let editRevision = 0;
const fieldRevisions = new Map<DefectField, number>();
const evidenceEdits = new Map<string, boolean>();
let managing = false;
const cleanupIds = new Set<string>();

function dateGroup(createdAt: number): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (createdAt >= today.getTime()) {return "Today";}
  today.setDate(today.getDate() - 1);
  return createdAt >= today.getTime() ? "Yesterday" : dateFormat.format(createdAt);
}

function timestampCutoff(days: number): number {
  if (!days) {return 0;}
  const first = new Date();
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() + 1 - days);
  return first.getTime();
}

function buttonRow(name: string, metadata: string, selected: boolean, action: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = selected ? "row selected" : "row";
  button.setAttribute("aria-pressed", String(selected));
  const heading = document.createElement("span");
  heading.className = "rowTitle";
  heading.textContent = name;
  const info = document.createElement("span");
  info.className = "rowStatus";
  info.textContent = metadata;
  button.append(heading, info);
  button.addEventListener("click", action);
  return button;
}

const team = new DefectsTeamView(post, buttonRow, focusFailure, drawMode);

function query(): string {return search.value.trim().toLowerCase();}

function matchesFailure(failure: FailureRow, term: string): boolean {
  return [failure.name, failure.project, failure.environment, failure.key].some((text) => text?.toLowerCase().includes(term));
}

function showRows(resetRun = false, keepEditing = false): void {
  const term = query();
  const cutoff = timestampCutoff(Number(dateRange.value));
  const visible = runs.filter((run) =>
    run.createdAt >= cutoff && (runStatus.value === "all" || run.status === runStatus.value) &&
    (run.name.toLowerCase().includes(term) || run.failures.some((failure) => matchesFailure(failure, term)))
  );
  const run = (!resetRun ? visible.find(({ id }) => id === runId) : undefined) ?? visible[0];
  for (const id of cleanupIds) {
    if (!visible.some((entry) => entry.id === id)) {cleanupIds.delete(id);}
  }
  runId = run?.id;
  const list = element("runs");
  const restoreFocus = list.contains(document.activeElement);
  list.replaceChildren();
  let previousDate: string | undefined;
  for (const row of visible) {
    const day = dateGroup(row.createdAt);
    if (previousDate !== day) {
      const label = document.createElement("h3");
      label.textContent = day;
      list.append(label);
      previousDate = day;
    }
    const failed = row.failures.length + row.omitted;
    const outcome = failed ? `${failed} failed` : row.status;
    const info = `${timeFormat.format(row.createdAt)} · ${row.count} tests · ${outcome}`;
    const select = buttonRow(row.pinned ? `${row.name} (pinned)` : row.name, info, row.id === runId, () => {
      runId = row.id;
      showRows();
    });
    if (failed) {select.querySelector(".rowStatus")?.classList.add("failed");}
    if (managing) {
      const wrapper = document.createElement("div");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = cleanupIds.has(row.id);
      checkbox.setAttribute("aria-label", `Clean up ${row.name} at ${timeFormat.format(row.createdAt)}`);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {cleanupIds.add(row.id);}
        else {cleanupIds.delete(row.id);}
        updateCleanupAction();
      });
      wrapper.className = "run-choice";
      wrapper.append(checkbox, select);
      list.append(wrapper);
    } else {list.append(select);}
  }
  if (!visible.length) {list.textContent = "No runs match these filters.";}
  if (restoreFocus) {list.querySelector<HTMLButtonElement>(".selected")?.focus({ preventScroll: true });}
  element("run-actions").hidden = run === undefined || managing;
  element("management-actions").hidden = !managing;
  updateCleanupAction();
  element("pin").textContent = run?.pinned ? "Unpin run" : "Pin run";
  element("failure-heading").textContent = run ? `Failures (${run.failures.length + run.omitted})` : "Failures";
  listedFailures = run?.failures.filter((failure) =>
    (failureStatus.value === "all" || failure.status === failureStatus.value ||
      (keepEditing && failureStatus.value === "Unreported" && failure.status === "Draft" && failure.id === editingFailureId)) &&
    (!term || run.name.toLowerCase().includes(term) || matchesFailure(failure, term))
  ) ?? [];
  const nextFailure = listedFailures.find(({ id }) => id === failureId) ?? listedFailures[0];
  updateSelection(nextFailure?.id);
  showFailures(run?.omitted ?? 0);
}

function showFailures(omitted: number): void {
  const failures = element("failures");
  const restoreFocus = failures.contains(document.activeElement);
  failures.replaceChildren();
  for (const row of listedFailures) {
    const button = buttonRow(row.name, [row.project, row.key ?? row.status].filter(Boolean).join(" · "), row.id === failureId, () => {
      updateSelection(row.id);
      showFailures(omitted);
    });
    button.classList.add("failure");
    button.querySelector(".rowStatus")?.setAttribute("data-accent", String(row.status !== "Unreported"));
    failures.append(button);
  }
  if (!listedFailures.length) {failures.textContent = "No failures match these filters.";}
  if (restoreFocus) {failures.querySelector<HTMLButtonElement>(".selected")?.focus({ preventScroll: true });}
  if (omitted) {
    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = `${omitted} failures exceeded the run history limit.`;
    failures.append(note);
  }
  const index = listedFailures.findIndex(({ id }) => id === failureId);
  element("position").textContent = index < 0 ? "" : `${index + 1} of ${listedFailures.length}`;
  element<HTMLButtonElement>("previous").disabled = index <= 0;
  element<HTMLButtonElement>("next").disabled = index < 0 || index === listedFailures.length - 1;
}

function updateSelection(id: string | undefined): void {
  if (failureId === id) {return;}
  failureId = id;
  editingFailureId = undefined;
  fieldRevisions.clear();
  evidenceEdits.clear();
  detail = undefined;
  descriptionExample = undefined;
  team.resetFailure();
  previewEvidenceId = undefined;
  element("review-fields").hidden = true;
  element("empty-review").hidden = id !== undefined;
  element("failure-info").hidden = true;
  element("add").hidden = true;
  element("evidence-total").textContent = "";
  element("evidence-list").replaceChildren();
  clearImage();
  actionButtons();
  sendForSelected("select");
}

function clearImage(): void {
  screenshot.hidden = true;
  screenshot.removeAttribute("src");
  element("enlarge-evidence").hidden = true;
  if (video.hasAttribute("src")) {
    video.removeAttribute("src");
    video.load();
  }
  video.hidden = true;
  element("file-text").hidden = true;
  element("file-text").textContent = "";
  element("preview-message").textContent = "";
}

function sendForSelected(type: "select" | "add" | "copy" | "source" | "openIssue" | "keepLocal" | "releaseCreate"): void {
  if (runId && failureId) {post({ type, runId, failureId });}
}

function controlsLocked(): boolean {return pendingSubmission !== undefined || busy;}

function beginSubmission(): number {
  pendingSubmission = ++lastSubmissionId;
  actionButtons();
  updateCleanupAction();
  return pendingSubmission;
}

function actionButtons(): void {
  const locked = controlsLocked();
  const reporting = detail?.report?.key !== undefined;
  submit.textContent = reporting ? "Attach selected" : team.issue ? `Link failure to ${team.issue.key}` : mode === "link" ? "Link existing" : "Create bug";
  const checked = new Set(checkedFiles());
  const availableFiles = detail?.evidence.some((entry) => checked.has(entry.id) && !entry.submitted && !entry.uncertain);
  submit.disabled = !detail || !trusted || !site || locked || !team.writable || (reporting && !availableFiles);
  element<HTMLButtonElement>("disconnect").disabled = locked || !trusted;
  element<HTMLButtonElement>("share-with-team").disabled = locked || !trusted || !site || !team.writable;
  element<HTMLButtonElement>("keep-local").disabled = locked;
  team.controls(locked, trusted);
  element<HTMLButtonElement>("copy").disabled = !detail || locked;
  element<HTMLButtonElement>("export").disabled = !detail || locked;
  for (const id of ["add", "connection", "pin", "remove", "template", "save-template", "link-mode", "release-create"]) {
    element<HTMLButtonElement>(id).disabled = locked || (!trusted && (id === "add" || id === "connection"));
  }
  element<HTMLButtonElement>("new-bug").disabled = locked || detail?.report?.kind === "creating";
  for (const field of [summary, description, project, priority, issue, templateText]) {
    field.disabled = locked;
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-markdown-format]")) {
    const target = button.dataset["markdownTarget"] === "template" ? templateText : description;
    button.disabled = locked || target.readOnly || (target === description && previewDescription);
  }
  for (const checkbox of document.querySelectorAll<HTMLInputElement>("#evidence-list input")) {
    checkbox.disabled = locked || checkbox.hasAttribute("data-unavailable");
  }
}

function drawMode(): void {
  const report = detail?.report;
  const hasKey = report?.key !== undefined;
  const recoverySite = report?.kind === "creating" ? report.site : undefined;
  element("modes").hidden = hasKey;
  element("new-bug").setAttribute("aria-pressed", String(!team.issue && mode === "create"));
  element("link-mode").setAttribute("aria-pressed", String(!team.issue && mode === "link"));
  element("jira-fields").hidden = hasKey || Boolean(team.issue) || mode !== "create";
  element("issue-field").hidden = hasKey || Boolean(team.issue) || mode !== "link";
  element("association").hidden = !hasKey;
  element("check-jira").hidden = recoverySite === undefined;
  element("check-jira-site").textContent = recoverySite ?? "";
  element("open-issue").textContent = report?.key ?? "";
  const receipt = report?.tracking;
  const shared = receipt?.suite === team.suite;
  element("tracking-receipt").textContent = receipt && shared ? receipt.pending ? "Tracking pending" : "Shared with team" : "";
  const share = element("share-with-team");
  share.hidden = !hasKey || !team.suite || !site || report?.site !== site || Boolean(shared && !receipt?.pending);
  share.textContent = shared && receipt?.pending ? "Retry tracking" : "Share with team";
  element("keep-local").hidden = !receipt?.pending;
  drawDescriptionExample();
  drawDescription();
  actionButtons();
}

function setEdit(field: DefectField, value: string): void {
  if (!controlsLocked() && runId && failureId) {
    editingFailureId = failureId;
    fieldRevisions.set(field, ++editRevision);
    post({ type: "edit", runId, failureId, field, value, revision: editRevision });
  }
}

function updateCleanupAction(): void {
  element<HTMLButtonElement>("remove-unreadable").disabled = controlsLocked();
  const remove = element<HTMLButtonElement>("remove-selected");
  remove.textContent = cleanupIds.size ? `Clean up selected runs (${cleanupIds.size})…` : "Clean up selected runs…";
  remove.disabled = controlsLocked() || cleanupIds.size === 0;
}

function drawDescription(): void {
  const view = element("description-preview");
  description.hidden = previewDescription;
  element("description-formatting").hidden = previewDescription;
  view.hidden = !previewDescription;
  element("edit-view").setAttribute("aria-pressed", String(!previewDescription));
  element("preview-view").setAttribute("aria-pressed", String(previewDescription));
  updateDescriptionHint();
  if (previewDescription) {renderDefectMarkdown(view, withoutDescriptionExample(description.value));}
  actionButtons();
}

function withoutDescriptionExample(text: string): string {
  if (!descriptionExample) {return text;}
  const offset = text.indexOf(descriptionExample);
  if (offset < 0 || (offset > 0 && text[offset - 1] !== "\n")) {return text;}
  const after = text.slice(offset + descriptionExample.length);
  return after && !after.startsWith("\n") ? text : text.slice(0, offset) + after.replace(/^\n{1,2}/, "");
}

function drawDescriptionExample(): void {
  if (detail?.report || team.issue || mode === "link") {
    if (descriptionExample) {
      description.value = withoutDescriptionExample(description.value);
      descriptionExample = undefined;
    }
  } else if (detail?.offerDescriptionExample && !descriptionExample && !fieldRevisions.has("description")) {
    descriptionExample = DEFECT_DESCRIPTION_EXAMPLE;
    for (let items = 2; description.value.includes(descriptionExample); items += 1) {
      descriptionExample = `## Impact\nExample: Checkout fails with ${items} items in the cart.`;
    }
    description.value = `${descriptionExample}\n\n${description.value}`;
  }
}

function updateDescriptionHint(): void {
  element("description-example-hint").hidden = previewDescription || description.value === withoutDescriptionExample(description.value);
}

function drawTemplatePreview(): void {
  if (templatePreview.open) {renderDefectMarkdown(element("template-preview"), templateText.value);}
}

function previewFile(id: string, name: string): void {
  if (!runId || !failureId) {return;}
  previewEvidenceId = id;
  clearImage();
  screenshot.alt = name;
  post({ type: "preview", runId, failureId, evidenceId: id });
}

function filesize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${sizeFormat.format(bytes / 1024)} KB`
    : `${sizeFormat.format(bytes / 1024 ** 2)} MB`;
}

function drawDetail(value: DefectDetail): void {
  if (value.runId !== runId || value.failureId !== failureId) {return;}
  const active = detail?.failureId === value.failureId ? document.activeElement?.id : undefined;
  detail = value;
  if (value.editRevision >= (fieldRevisions.get("mode") ?? 0)) {
    mode = value.report?.kind === "creating" ? "link" : value.fields.mode;
  }
  for (const [field, input, text] of [
    ["summary", summary, value.summary], ["project", project, value.fields.project],
    ["priority", priority, value.fields.priority], ["issue", issue, value.fields.issue],
  ] as const) {
    if (value.editRevision >= (fieldRevisions.get(field) ?? 0)) {input.value = text;}
  }
  if (value.editRevision >= (fieldRevisions.get("description") ?? 0) &&
      withoutDescriptionExample(description.value) !== value.description) {
    descriptionExample = undefined;
    description.value = value.description;
  }
  element("context").textContent = [value.name, value.project, value.environment, `Attempt ${value.attempt}`].filter(Boolean).join(" · ");
  element("review-fields").hidden = false;
  element("empty-review").hidden = true;
  element("failure-info").hidden = false;
  element("error").textContent = value.error;
  element("failure-location").textContent = value.playwright ? "Playwright test" : "Failed step";
  element("failed-step").textContent = value.playwright ? value.name : value.failedStep ?? "No failed Gherkin step was reported.";
  const source = element<HTMLButtonElement>("source");
  source.textContent = value.source;
  source.hidden = !value.source;
  source.disabled = !trusted;
  element("add").hidden = false;
  drawMode();
  const list = element("evidence-list");
  list.replaceChildren();
  if (!value.evidence.length) {list.textContent = "No matching files were recorded.";}
  for (const file of value.evidence) {
    const row = document.createElement("div");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = `attachment-${file.id}`;
    checkbox.checked = !file.unavailable && (evidenceEdits.get(file.id) ?? file.selected);
    checkbox.toggleAttribute("data-unavailable", file.unavailable === true);
    checkbox.setAttribute("aria-label", `Include ${file.name}`);
    checkbox.addEventListener("change", () => {
      if (!controlsLocked() && runId && failureId) {
        evidenceEdits.set(file.id, checkbox.checked);
        drawEvidenceTotal();
        actionButtons();
        post({ type: "toggle", runId, failureId, evidenceId: file.id, selected: checkbox.checked });
      }
    });
    const filename = document.createElement("button");
    filename.className = "text";
    filename.type = "button";
    filename.textContent = file.name;
    filename.disabled = file.unavailable === true;
    filename.addEventListener("click", () => previewFile(file.id, file.name));
    const number = document.createElement("span");
    number.textContent = file.uncertain ? "Check Jira" : file.unavailable ? "Unavailable" : file.submitted ? "Submitted" : filesize(file.size ?? 0);
    row.append(checkbox, filename, number);
    list.append(row);
  }
  if (active?.startsWith("attachment-")) {document.getElementById(active)?.focus();}
  drawEvidenceTotal();
  actionButtons();
  if (previewEvidenceId && !value.evidence.some((file) => file.id === previewEvidenceId && !file.unavailable)) {
    previewEvidenceId = undefined;
    clearImage();
  }
  const firstImage = value.evidence.find(({ name, unavailable }) => !unavailable && /\.(png|jpe?g)$/i.test(name));
  if (!previewEvidenceId && firstImage) {previewFile(firstImage.id, firstImage.name);}
}

function checkedFiles(): readonly string[] {
  return [...document.querySelectorAll<HTMLInputElement>("#evidence-list input:checked:not([data-unavailable])")]
    .map(({ id }) => id.slice("attachment-".length));
}

function drawEvidenceTotal(): void {
  const ids = new Set(checkedFiles());
  const bytes = detail?.evidence.reduce((total, file) => total + (ids.has(file.id) ? file.size ?? 0 : 0), 0) ?? 0;
  element("evidence-total").textContent = ids.size ? `${ids.size} selected · ${filesize(bytes)}` : "";
}

description.addEventListener("input", () => {
  updateDescriptionHint();
  setEdit("description", withoutDescriptionExample(description.value));
});

for (const [field, input] of [
  ["summary", summary], ["project", project], ["priority", priority], ["issue", issue],
] as const) {
  input.addEventListener("input", () => {
    if (field === "issue" && team.issue) {team.clearChoice(); mode = "link"; drawMode();}
    setEdit(field, input.value);
  });
}
for (const [id, selectedMode] of [["new-bug", "create"], ["link-mode", "link"]] as const) {
  element(id).addEventListener("click", () => {
    team.clearChoice();
    mode = selectedMode;
    setEdit("mode", mode);
    drawMode();
  });
}
for (const [id, preview] of [["edit-view", false], ["preview-view", true]] as const) {
  element(id).addEventListener("click", () => {previewDescription = preview; drawDescription();});
}
for (const [id, offset] of [["previous", -1], ["next", 1]] as const) {
  element(id).addEventListener("click", () => {
    const index = listedFailures.findIndex(({ id }) => id === failureId);
    updateSelection(listedFailures[index + offset]?.id);
    showRows();
  });
}
for (const type of ["pin", "remove"] as const) {
  element(type).addEventListener("click", () => {if (runId) {post({ type, runId });}});
}
element("manage-runs").addEventListener("click", () => {
  managing = !managing;
  element("manage-runs").setAttribute("aria-pressed", String(managing));
  cleanupIds.clear();
  showRows(false, true);
});
element("remove-selected").addEventListener("click", () => {
  if (cleanupIds.size) {post({ type: "removeRuns", runIds: [...cleanupIds] });}
});
element("remove-unreadable").addEventListener("click", () => post({ type: "removeUnreadable" }));
element("enlarge-evidence").addEventListener("click", () => {
  const image = element<HTMLImageElement>("enlarged-screenshot");
  image.src = screenshot.src;
  image.alt = screenshot.alt;
  element<HTMLDialogElement>("image-dialog").showModal();
});
for (const type of ["add", "copy", "source"] as const) {
  element(type).addEventListener("click", () => sendForSelected(type));
}
element("export").addEventListener("click", () => {
  if (!controlsLocked() && runId && failureId) {
    const evidenceIds = checkedFiles();
    post({ type: "export", runId, failureId, evidenceIds, submissionId: beginSubmission() });
  }
});
element("open-issue").addEventListener("click", () => sendForSelected("openIssue"));
element("keep-local").addEventListener("click", () => sendForSelected("keepLocal"));
element("release-create").addEventListener("click", () => sendForSelected("releaseCreate"));
element("connection").addEventListener("click", () => post({ type: "setup" }));
element("disconnect").addEventListener("click", () => post({ type: "disconnect" }));
element("share-with-team").addEventListener("click", () => {
  if (!controlsLocked() && runId && failureId && site) {
    post({ type: "share", runId, failureId, site, evidenceIds: [], epoch: team.epoch, submissionId: beginSubmission() });
  }
});
element("template").addEventListener("click", () => post({ type: "template" }));
templatePreview.addEventListener("toggle", drawTemplatePreview);
templateText.addEventListener("input", drawTemplatePreview);
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-markdown-format]")) {
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    const target = button.dataset["markdownTarget"] === "template" ? templateText : description;
    const format = button.dataset["markdownFormat"] as MarkdownFormat | undefined;
    if (format && markdownFormats.includes(format)) {applyMarkdownFormat(target, format);}
  });
}
element("save-template").addEventListener("click", () => {
  post({ type: "saveTemplate", text: templateText.value });
  element<HTMLDialogElement>("template-dialog").close();
});
submit.addEventListener("click", () => {
  if (controlsLocked() || !runId || !failureId || !site) {return;}
  const evidenceIds = checkedFiles();
  const selectedIssue = team.issue;
  const submission = { runId, failureId, site, evidenceIds, epoch: team.epoch, submissionId: beginSubmission() };
  if (detail?.report?.key) {post({ type: "attach", ...submission });}
  else if (selectedIssue && submission.epoch !== undefined) {
    post({ type: "contribute", ...submission, issue: selectedIssue.key, issueId: selectedIssue.id, epoch: submission.epoch });
  }
  else if (mode === "link") {post({ type: "link", ...submission, issue: issue.value });}
  else {post({ type: "create", ...submission, project: project.value });}
});
search.addEventListener("input", () => showRows());
runStatus.addEventListener("change", () => showRows(true));
dateRange.addEventListener("change", () => showRows(true));
failureStatus.addEventListener("change", () => showRows());

function focusFailure(target: { readonly runId: string; readonly failureId: string }): void {
  team.showTab("failed");
  if (team.suite) {post({ type: "trackingTab", tab: "failed" });}
  search.value = "";
  runStatus.value = "failed";
  dateRange.value = "0";
  failureStatus.value = "all";
  runId = target.runId;
  updateSelection(target.failureId);
  showRows();
  element("review").scrollIntoView?.({ block: "start" });
  element<HTMLElement>("review-heading").focus({ preventScroll: true });
}

window.addEventListener("message", (event: MessageEvent<DefectsHostMessage>) => {
  const message = event.data;
  switch (message?.type) {
    case "state":
      runs = message.runs;
      site = message.site;
      trusted = message.trusted;
      element("unreadable-runs").hidden = !message.hasUnreadableRuns;
      element("remove-unreadable").hidden = !message.hasUnreadableRuns;
      const notice = element("history-full");
      notice.hidden = message.retentionNotice === undefined;
      notice.textContent = message.retentionNotice === "draft-cleaned" ? "An older draft was cleaned up to make room."
        : "History is full. Clean up a saved run to record another.";
      element("connection").textContent = site ? `Jira Cloud · ${site}` : "Connect Jira Cloud";
      element("disconnect").hidden = !site;
      showRows(false, true);
      actionButtons();
      break;
    case "focus":
      focusFailure(message);
      break;
    case "detail": drawDetail(message.detail); break;
    case "tracking":
      team.connect(message.tracking, message.configError === true);
      drawMode();
      break;
    case "trackingTab": team.showTab(message.tab); break;
    case "trackedDetail": team.showDetail(message); break;
    case "verification": team.showVerification(message); break;
    case "associated":
      team.showAssociated(message, runId && failureId ? { runId, failureId } : undefined);
      drawMode();
      break;
    case "template":
      if (controlsLocked()) {break;}
      templateText.value = message.text;
      drawTemplatePreview();
      element<HTMLDialogElement>("template-dialog").showModal();
      break;
    case "settled":
      if (message.submissionId === pendingSubmission) {
        pendingSubmission = undefined;
        actionButtons();
        updateCleanupAction();
      }
      break;
    case "preview":
      if (message.failureId === failureId && message.evidenceId === previewEvidenceId) {
        if (message.image && /^data:image\/(png|jpeg);base64,/.test(message.image)) {
          screenshot.src = message.image;
          screenshot.hidden = false;
          element("enlarge-evidence").hidden = false;
        } else if (message.video?.startsWith("data:video/webm;base64,")) {
          video.src = message.video;
          video.hidden = false;
        } else if (message.text !== undefined) {
          element("file-text").textContent = message.text;
          element("file-text").hidden = false;
        } else {element("preview-message").textContent = "No preview is available for this file.";}
      }
      break;
    case "status":
      busy = message.busy;
      element("status").textContent = message.text;
      actionButtons();
      updateCleanupAction();
      break;
  }
});
post({ type: "ready" });
