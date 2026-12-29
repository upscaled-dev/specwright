import type { ImpactAction, ImpactView } from "./impact-protocol";

declare function acquireVsCodeApi(): { postMessage(action: ImpactAction): void };

const vscode = acquireVsCodeApi();
const instance = document.body.dataset["instance"] ?? "";
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const search = byId<HTMLFormElement>("search");
const requirement = byId<HTMLTextAreaElement>("requirement");
const analyze = byId<HTMLButtonElement>("analyze");
const filter = byId<HTMLInputElement>("filter");
const review = byId<HTMLButtonElement>("review");
const clear = byId<HTMLButtonElement>("clear");
const folders = search.querySelectorAll<HTMLInputElement>('input[name="folder"]');
const selected = new Set<number>();
const pageSize = 50;
let results: Extract<ImpactView, { type: "results" }> | undefined;
let matches: number[] = [];
let page = 0;
let busy = false;

function controls(): void {
  analyze.disabled = busy || !requirement.value.trim() || (folders.length > 0 && !search.querySelector(":checked"));
  clear.disabled = review.disabled = busy || !selected.size;
  const total = results?.rows.length ?? 0;
  byId("counts").textContent = `${matches.length} of ${total} ${total === 1 ? "test" : "tests"} · ${selected.size} selected`;
}

function setBusy(value: boolean, notice: string): void {
  busy = value;
  requirement.disabled = value;
  folders.forEach(folder => {folder.disabled = value;});
  byId("results").inert = value;
  byId("notice").textContent = notice;
  controls();
}

function renderRows(): void {
  if (!results) {return;}
  const rows = byId("rows");
  rows.replaceChildren();
  for (const index of matches.slice(page * pageSize, (page + 1) * pageSize)) {
    const row = results.rows[index];
    if (!row) {continue;}
    const choice = document.createElement("label");
    choice.className = "choice";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = selected.has(index);
    box.disabled = !row.available;
    box.addEventListener("change", () => {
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
    rows.append(choice);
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
    if (!term || row.label.toLowerCase().includes(term) || row.description.toLowerCase().includes(term)) {matches.push(i);}
  });
  page = 0;
  renderRows();
}

function resetResults(): void {
  byId("notice").textContent = "";
  results = undefined;
  selected.clear();
  matches = [];
  filter.value = "";
  byId("results").hidden = true;
  byId("rows").replaceChildren();
  controls();
}

search.addEventListener("input", resetResults);
search.addEventListener("submit", event => {
  event.preventDefault();
  if (analyze.disabled) {return;}
  const folder = Number(new FormData(search).get("folder") ?? 0);
  resetResults();
  setBusy(true, "Finding tests…");
  vscode.postMessage({ type: "analyze", instance, folder, text: requirement.value.trim() });
});
filter.addEventListener("input", applyFilter);
clear.onclick = () => {selected.clear(); renderRows();};
byId("previous").onclick = () => {page--; renderRows(); byId("heading").focus();};
byId("next").onclick = () => {page++; renderRows(); byId("heading").focus();};
review.onclick = () => {
  if (!results || review.disabled) {return;}
  setBusy(true, "Reviewing selection…");
  vscode.postMessage({ type: "review", instance, revision: results.revision, indexes: [...selected].sort((a, b) => a - b) });
};

window.addEventListener("message", ({ data }: MessageEvent<ImpactView>) => {
  if (data?.type === "results") {
    results = data;
    byId("warnings").textContent = data.warnings.join("\n");
    byId("results").hidden = false;
    applyFilter();
    setBusy(false, "");
    byId("heading").focus();
  } else if (data?.type === "notice" || data?.type === "idle") {
    if (data.type === "notice") {resetResults();}
    setBusy(false, data.type === "notice" ? data.message : "");
    if (results) {review.focus();} else {requirement.focus();}
  }
});
