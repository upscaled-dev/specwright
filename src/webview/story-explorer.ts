import { canReviewCriterion, criterionLabel, type StoryAction, type StoryCriterion, type StoryRow, type StorySummary, type StoryView } from "./story-protocol";
import { installStoryLinkForm } from "./story-link-form";
import { installStoryTitlePattern } from "./story-title-pattern";

const vscode = acquireVsCodeApi();

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const button = (id: string): HTMLButtonElement => element(id);
const query = element<HTMLInputElement>("query");
const criterion = element<HTMLSelectElement>("criterion");
const rows = element<HTMLTableSectionElement>("rows");
const heading = element("heading");
let current: StoryView | undefined;
let returnFocus = "";
let linkReturnFocus: HTMLElement | string | undefined;

function post(action: StoryAction): void {
  if (current) {vscode.postMessage({ ...action, revision: current.revision });}
}

const renderLinkForm = installStoryLinkForm(post);
const renderTitlePattern = installStoryTitlePattern(post);

function cell(row: HTMLTableRowElement, value = ""): HTMLTableCellElement {
  const node = row.insertCell();
  node.textContent = value;
  return node;
}

function appendText(parent: HTMLElement, tag: "strong" | "small" | "span", text: string): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function link(parent: HTMLElement, label: string, accessibleName: string, focusKey: string, activate: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "link-button";
  node.textContent = label;
  node.setAttribute("aria-label", accessibleName);
  node.dataset["focusKey"] = focusKey;
  node.addEventListener("click", activate);
  parent.append(node);
  return node;
}

function storyLink(parent: HTMLElement, key: string, targetCriterion?: StoryCriterion): void {
  const id = targetCriterion?.id ?? "";
  const focusKey = JSON.stringify([key, id]);
  const label = targetCriterion ? `Open ${key}, ${criterionLabel(targetCriterion)}` : `Open story ${key}`;
  link(parent, key, label, focusKey, () => {
    returnFocus = focusKey;
    post({ type: "story", key, criterion: id });
  }).classList.add("story-key");
}

function count(total: number, singular: string, plural = `${singular}s`): string {
  return `${total.toLocaleString("en-US")} ${total === 1 ? singular : plural}`;
}

function evidence(parent: HTMLElement, status: string, className = ""): void {
  appendText(parent, "span", status).className = `evidence ${className}`;
}

function evidenceSummary(parent: HTMLElement, total: number, passed: number, failed: number, empty: string): void {
  if (total === 0) {
    evidence(parent, empty, "evidence-gap");
    return;
  }
  const missing = total - passed - failed;
  if (failed > 0) {evidence(parent, `${failed} failed`, "evidence-failed");}
  if (passed > 0) {evidence(parent, `${passed} passed`, "evidence-passed");}
  if (missing > 0) {evidence(parent, `${missing} incomplete`, "evidence-gap");}
}

function showStaleDetails(parent: HTMLElement, key: string): void {
  if (current?.staleStories?.includes(key)) {appendText(parent, "small", "Stale Jira details");}
}

function renderStory(row: HTMLTableRowElement, story: StorySummary): void {
  storyLink(cell(row), story.key);
  const summary = cell(row);
  if (story.title) {appendText(summary, "strong", story.title);}
  appendText(summary, story.title ? "small" : "span", story.criteria > 0
    ? `${story.criteria - story.unmapped} of ${count(story.criteria, "criterion", "criteria")} mapped`
    : "No known criteria");
  showStaleDetails(summary, story.key);
  cell(row, count(story.total, "test"));
  evidenceSummary(cell(row), story.total, story.passed, story.failed, "No linked tests");
}

function renderCriterion(row: HTMLTableRowElement, item: StoryCriterion): void {
  storyLink(cell(row), item.key, item);
  showStaleDetails(cell(row, criterionLabel(item)), item.key);
  cell(row, count(item.total, "test"));
  const result = cell(row);
  if (!item.evidence) {
    appendText(result, "small", "Local test results");
    evidenceSummary(result, item.total, item.passed, item.failed, "Mapping gap");
    return;
  }
  if (!item.total) {evidence(result, "Mapping gap", "evidence-gap"); return;}
  evidence(result, count(item.passed, "current pass", "current passes"), item.passed ? "evidence-passed" : "");
  if (item.failed) {evidence(result, count(item.failed, "current failure"), "evidence-failed");}
  for (const [state, total] of Object.entries(item.evidence)) {
    if (state !== "Current") {evidence(result, `${total} ${state.toLowerCase()}`, "evidence-gap");}
  }
}

const rowEvidenceStyle: Record<StoryRow["status"], string> = {
  Passed: "evidence-passed",
  Failed: "evidence-failed",
  "No result": "evidence-gap",
  "Not runnable": "evidence-gap",
};

type DetailView = Extract<StoryView, { view: "detail" }>;

function sendReview(type: "reviewOpen" | "reviewSave", view: DetailView, id: number): void {
  if (view.reviewRevision) {vscode.postMessage({ type, id, revision: view.revision, reviewRevision: view.reviewRevision });}
}

function renderTest(row: HTMLTableRowElement, test: StoryRow, view: DetailView, jiraCriterion: boolean): void {
  const check = document.createElement("input");
  check.type = "checkbox";
  check.checked = test.selected;
  check.disabled = view.busy || test.status === "Not runnable";
  check.dataset["focusKey"] = `select-${test.id}`;
  check.setAttribute("aria-label", `Select ${test.name} at ${test.source}`);
  check.addEventListener("change", () => post({ type: "select", id: test.id, selected: check.checked }));
  cell(row).append(check);
  const testCell = cell(row);
  appendText(testCell, "strong", test.name);
  link(testCell, test.source, `Open source ${test.source}`, `source-${test.id}`, () => {
    post({ type: "source", id: test.id });
  }).classList.add("source-button");
  if (test.tags.length) {appendText(testCell, "small", test.tags.join(" · "));}
  cell(row, test.criteria.join(", ") || "Story link only");
  const result = cell(row);
  evidence(result, test.status, rowEvidenceStyle[test.status]);
  if (test.history && test.history !== test.status) {appendText(result, "small", `Previous result ${test.history.toLowerCase()}`);}
  if (jiraCriterion) {
    const coverage = cell(row);
    if (test.coverage) {evidence(coverage, test.coverage, test.coverage === "Current" ? "" : "evidence-gap");}
    if (view.reviewRevision && canReviewCriterion(test.coverage)) {
      link(coverage, "Review link", `Review criterion link for ${test.name} at ${test.source}`,
        `review-${test.id}`, () => sendReview("reviewOpen", view, test.id));
    }
  }
  const failure = cell(row);
  if (test.failure) {
    link(failure, test.failure, `Open failure for ${test.name} at ${test.source} (${test.failure})`, `failure-${test.id}`, () => {
      post({ type: "failure", id: test.id });
    });
  }
}

function renderTable<T>(columns: string[], items: T[], renderRow: (row: HTMLTableRowElement, item: T) => void): void {
  element("columns").replaceChildren(...columns.map((label) => {
    const header = document.createElement("th");
    header.scope = "col";
    header.textContent = label;
    return header;
  }));
  rows.replaceChildren();
  for (const item of items) {renderRow(rows.insertRow(), item);}
}

function showText(id: string, value: string): void {
  const node = element(id);
  node.hidden = !value;
  if (node.textContent !== value) {node.textContent = value;}
}

function focusRow(key: string): boolean {
  const control = Array.from(rows.querySelectorAll<HTMLElement>("[data-focus-key]")).find(
    (node) => node.dataset["focusKey"] === key,
  );
  control?.focus();
  return document.activeElement === control;
}

function renderReview(view: DetailView | undefined): void {
  const form = element<HTMLFormElement>("criterion-review");
  const review = view?.review;
  form.hidden = !review;
  const body = element("review-text");
  body.replaceChildren();
  const title = element("review-heading");
  title.textContent = review ? `Review ${review.name} at ${review.source}` : "";
  form.onsubmit = null;
  if (!view || !review) {return;}
  const field = (name: string, content: string): void => {
    appendText(body, "strong", name);
    const block = document.createElement("pre");
    block.textContent = content;
    body.append(block);
  };
  field(`Jira story ${review.key}`, review.text.context);
  field(view.criteria.find(criterion => criterion.id === review.criterion)?.displayId ?? review.criterion, review.text.criterion);
  field("Saved scenario", review.text.gherkin);
  if (review.text.example) {field("Selected example", review.text.example);}
  appendText(body, "small", "Confirm that this test checks the criterion. Then rerun the test to update coverage.");
  form.onsubmit = event => {
    event.preventDefault();
    sendReview("reviewSave", view, review.id);
  };
}

function renderDetail(view: DetailView): void {
  heading.textContent = view.story.title ? `${view.story.key} · ${view.story.title}` : view.story.key;
  const criteria = view.criteria.map((item) => new Option(
    `${criterionLabel(item)}${item.total === 0 ? " (mapping gap)" : ""}`, item.id,
  ));
  criterion.replaceChildren(new Option("All tests", ""), ...criteria);
  criterion.value = view.criterion;
  criterion.disabled = view.busy;
  element("criterion-field").hidden = criteria.length === 0;
  const selectedCriterion = view.criteria.find((item) => item.id === view.criterion);
  const jiraCriterion = !!selectedCriterion?.evidence;
  const criterionNote = selectedCriterion?.total === 0 ? "Mapping gap. No test is explicitly linked to this criterion."
    : selectedCriterion?.unlisted ? "Jira does not define this ID or defines it more than once, and the linked tests keep their tags."
    : jiraCriterion && view.staleStories?.includes(view.story.key) ? "Reload Jira details before reviewing this criterion."
    : jiraCriterion ? "Review each linked test against the loaded Jira criterion, then rerun it to update coverage." : "";
  showText("criterion-note", criterionNote);
  showText("selected", `${view.selected.toLocaleString("en-US")} selected`);
  button("clear").disabled = view.busy || view.selected === 0;
  button("run").disabled = view.busy || view.selected === 0;
  renderTable(["Select", "Test and source", "Criteria", "Latest test result",
    ...(jiraCriterion ? ["Criterion evidence"] : []), "Failure"], view.rows,
    (row, test) => renderTest(row, test, view, jiraCriterion));
}

function render(view: StoryView): void {
  const previous = current;
  const changedView = previous?.view !== view.view;
  const active = document.activeElement;
  const focusKey = active instanceof HTMLElement ? active.dataset["focusKey"] : undefined;
  current = view;
  element("story-browser").hidden = view.form !== undefined;
  button("refresh").hidden = view.form !== undefined;
  renderLinkForm(view);
  renderTitlePattern(view);
  if (view.form) {
    if (!previous?.form) {
      linkReturnFocus = focusKey ?? (active instanceof HTMLElement ? active : undefined);
      heading.textContent = "";
      criterion.replaceChildren();
      rows.replaceChildren();
      showText("jira-notice", "");
      renderReview(undefined);
    }
    button("xray").hidden = true;
    return;
  }
  const detail = view.view === "detail";
  renderReview(detail ? view : undefined);
  element("results").hidden = false;
  element("view-switch").hidden = detail;
  element("selection").hidden = !detail;
  element("criterion-field").hidden = true;
  button("back").hidden = !detail;
  button("refresh").disabled = view.busy;
  button("xray").hidden = !view.xray;
  button("jira").hidden = !(detail && view.jira);
  button("jira").disabled = view.busy;
  button("saved-impact").hidden = !(detail && view.savedImpact);
  button("saved-impact").disabled = view.busy;
  for (const id of ["linkStory", "linkCriterion"]) {
    button(id).hidden = !detail;
    button(id).disabled = view.busy;
  }
  showText("notice", view.notice);
  showText("jira-notice", detail ? view.jiraNotice : "");
  if (!detail) {
    criterion.replaceChildren();
    showText("criterion-note", "");
  }
  query.placeholder = detail ? "Test name or source"
    : view.view === "coverage" ? "Story key or criterion" : "Story key or test name, e.g. SHOP-142";
  if (changedView || active !== query || query.value === previous?.query) {query.value = view.query;}
  for (const section of ["stories", "coverage"] as const) {
    button(section).setAttribute("aria-current", view.view === section ? "page" : "false");
  }
  let empty: string;
  switch (view.view) {
    case "stories":
      heading.textContent = "Story Explorer";
      showText("summary", "Find related tests by story key or test name.");
      renderTable(["Story", "Details", "Tests", "Evidence"], view.stories, renderStory);
      empty = view.query ? "No stories match this search." : "No stories are linked to workspace tests. Search for a story key to open it.";
      break;
    case "coverage":
      heading.textContent = "Coverage";
      showText("summary", "Explicit mappings provide criterion evidence. A story tag alone cannot confirm coverage.");
      renderTable(["Story", "Acceptance criterion", "Tests", "Evidence"], view.criteria, renderCriterion);
      empty = view.query ? "No explicit criteria match this search." : "No explicit acceptance criteria found.";
      break;
    case "detail":
      button("back").textContent = view.origin === "coverage" ? "Back to coverage" : "Back to stories";
      showText("summary", "Only explicit mappings count toward criterion coverage. No result means test evidence is missing.");
      renderDetail(view);
      empty = view.query ? "No tests match this search." : "No tests are mapped here.";
      break;
  }
  const totalPages = Math.max(1, Math.ceil(view.total / view.pageSize));
  const start = (view.page - 1) * view.pageSize + 1;
  const end = Math.min(view.page * view.pageSize, view.total);
  showText("range", view.total ? `${start}–${end} of ${view.total} · Page ${view.page} of ${totalPages}` : "0 results");
  showText("empty", rows.rows.length ? "" : empty);
  element("table-scroll").hidden = rows.rows.length === 0;
  button("previous").disabled = view.page <= 1;
  button("next").disabled = view.page >= totalPages;
  if (changedView || previous?.page !== view.page || previous?.query !== view.query) {element("table-scroll").scrollTop = 0;}
  const previousReview = previous?.view === "detail" ? previous.review : undefined;
  if (detail && view.review && previousReview?.id !== view.review.id) {
    element("review-heading").focus();
  } else if (detail && previousReview && !view.review && (focusKey || active?.closest("#criterion-review"))) {
    if (!focusRow(`review-${previousReview.id}`)) {focusRow(`source-${previousReview.id}`);}
  } else if (previous?.form) {
    const restore = linkReturnFocus;
    linkReturnFocus = undefined;
    if (typeof restore === "string") {
      if (!focusRow(restore)) {heading.focus();}
    } else {
      if (restore && restore !== document.body && !restore.closest("[hidden]")) {restore.focus();}
      if (document.activeElement !== restore || restore === document.body) {heading.focus();}
    }
  } else if (previous && changedView) {
    if (detail || previous.view !== "detail" || !focusRow(returnFocus)) {heading.focus();}
  } else if (focusKey && !focusRow(focusKey)) {
    element("table-scroll").focus();
  }
}

for (const type of ["refresh", "stories", "coverage", "back", "clear", "run", "jira", "xray", "linkStory", "linkCriterion"] as const) {
  button(type).addEventListener("click", () => post({ type }));
}
query.addEventListener("input", () => post({ type: "search", query: query.value }));
button("saved-impact").addEventListener("click", () => post({ type: "savedImpact" }));
criterion.addEventListener("change", () => post({ type: "filter", criterion: criterion.value }));
button("previous").addEventListener("click", () => {if (current) {post({ type: "page", page: current.page - 1 });}});
button("next").addEventListener("click", () => {if (current) {post({ type: "page", page: current.page + 1 });}});
button("review-cancel").addEventListener("click", () => post({ type: "reviewCancel" }));
window.addEventListener("message", (event: MessageEvent<StoryView>) => {
  const view = event.data;
  if (view?.view === "stories" || view?.view === "coverage" || view?.view === "detail") {render(view);}
});
vscode.postMessage({ type: "ready" });
