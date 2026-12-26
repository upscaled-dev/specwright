import type { ProjectSearchAction, ProjectSearchView } from "./project-search-protocol";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

const vscode = acquireVsCodeApi();
const instance = document.body.dataset["instance"];
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const scopeForm = byId<HTMLFormElement>("scope-form");
const project = byId<HTMLInputElement>("project");
const from = byId<HTMLInputElement>("from");
const until = byId<HTMLInputElement>("until");
const timeZone = byId<HTMLInputElement>("timezone");
timeZone.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
const download = byId<HTMLButtonElement>("download");
const refresh = byId<HTMLButtonElement>("refresh");
const cancel = byId<HTMLButtonElement>("cancel");
const query = byId<HTMLInputElement>("query");
const searchForm = byId<HTMLFormElement>("search-form");
const search = byId<HTMLButtonElement>("search");
const previous = byId<HTMLButtonElement>("previous");
const next = byId<HTMLButtonElement>("next");
let state: ProjectSearchView | undefined;

function send(action: ProjectSearchAction): void {
  if (state) {vscode.postMessage({ ...action, instance, revision: state.revision });}
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function resultRow(row: NonNullable<ProjectSearchView["results"]>["rows"][number]): HTMLElement {
  const article = document.createElement("article");
  article.className = "project-result";
  const heading = document.createElement("h3");
  heading.textContent = `${row.key} · ${row.summary}`;
  const detail = document.createElement("p");
  detail.className = "workspace-status";
  const field = row.criterion ? `Criterion ${row.criterion}` : row.text ? "Description excerpt" : "Issue";
  detail.textContent = `${row.match} · ${field} · Updated ${new Date(row.updated).toLocaleString()}`;
  article.append(heading, detail);
  if (row.text) {
    const original = document.createElement("pre");
    original.textContent = row.text;
    article.append(original);
  }
  return article;
}

function render(view: ProjectSearchView): void {
  const { site, account, fields, canDownload, canRefresh, busy, notice, snapshot, results } = view;
  byId("site").textContent = site ?? "No saved Jira site";
  byId("account").textContent = account;
  byId("fields").textContent = fields.join(", ");
  byId<HTMLFieldSetElement>("scope-fields").disabled = !canDownload || !!busy;
  download.disabled = !canDownload || !!busy;
  refresh.hidden = !canRefresh;
  refresh.disabled = !!busy;
  cancel.hidden = busy !== "download";
  byId("notice").textContent = notice;

  if (!snapshot) {query.value = "";}
  else if (results && results.query !== state?.results?.query) {query.value = results.query;}
  byId("snapshot-panel").hidden = !snapshot;
  const capture = byId("snapshot");
  capture.replaceChildren();
  if (snapshot) {
    const { project, from, until, timeZone, capturedAt, issues, criteria, stale, refreshing } = snapshot;
    const time = document.createElement("time");
    time.dateTime = capturedAt;
    time.textContent = new Date(capturedAt).toLocaleString();
    const status = refreshing ? "Refreshing" : stale ? "Stale" : "Complete";
    const counts = `${countLabel(issues, "issue", "issues")}, ${countLabel(criteria, "criterion", "criteria")}`;
    capture.append(`${project} · ${from} to ${until} (exclusive), ${timeZone} · ${counts} · ${status} · Captured `, time);
  }

  searchForm.hidden = !snapshot?.issues;
  query.disabled = !!busy;
  search.disabled = !!busy;
  byId("result-count").textContent = results ? (results.total ? countLabel(results.total, "match", "matches") : "No matching issues or criteria.")
    : snapshot?.issues === 0 ? "No issues in the selected scope." : "";
  if (state?.results !== results) {byId("results").replaceChildren(...(results?.rows.map(resultRow) ?? []));}
  const pages = results ? Math.ceil(results.total / results.pageSize) : 0;
  byId("pagination").hidden = pages <= 1;
  byId("page").textContent = results && pages ? `Page ${results.page} of ${pages}` : "";
  previous.disabled = !results || results.page <= 1 || !!busy;
  next.disabled = !results || results.page >= pages || !!busy;
  state = view;
}

scopeForm.addEventListener("submit", event => {
  event.preventDefault();
  if (download.disabled) {return;}
  send({ type: "download", project: project.value, from: from.value, until: until.value, timeZone: timeZone.value });
});
refresh.addEventListener("click", () => send({ type: "refresh" }));
cancel.addEventListener("click", () => send({ type: "cancel" }));
searchForm.addEventListener("submit", event => {
  event.preventDefault();
  if (!search.disabled && query.value.trim()) {send({ type: "search", query: query.value });}
});
previous.addEventListener("click", () => {if (state?.results) {send({ type: "page", page: state.results.page - 1 });}});
next.addEventListener("click", () => {if (state?.results) {send({ type: "page", page: state.results.page + 1 });}});
window.addEventListener("message", (event: MessageEvent<ProjectSearchView>) => {
  const view = event.data;
  if (view?.type === "state" && view.instance === instance && (!state || state.revision <= view.revision)) {render(view);}
});
vscode.postMessage({ type: "ready", instance });
