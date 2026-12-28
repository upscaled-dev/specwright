import type { MapAction, MapMessage, MapNode } from "./framework-map-protocol";

declare function acquireVsCodeApi(): { postMessage(message: MapAction): void };
const vscode = acquireVsCodeApi();
type View = Extract<MapMessage, { type: "view" }>;
type Filter = Extract<MapAction, { type: "search" }>["filter"];
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const canvas = element("canvas");
const picker = element<HTMLDialogElement>("picker");
const storage = element<HTMLDialogElement>("storage");
const exportsDialog = element<HTMLDialogElement>("export-form");
const root = element<HTMLSelectElement>("root");
const query = input("query");
const results = element("results");
const evidence = input("evidence");
const exportEvidence = button("export-evidence");
const replace = input("replace");
const cache = input("cache");
const number = (count: number) => count.toLocaleString("en-US");
const location = (node: MapNode) => `${node.file}:${node.line}`;
let view: View | undefined;
let filter: Filter = "scenarios";
let page = 0;
let pages = 1;
let busy = false;
let zoom: number | undefined;
let scale = 1;
let searchTimer: number | undefined;

function send(action: MapAction): void {
  if (!busy) {vscode.postMessage(action);}
}

function nodeButton(node: MapNode, detail: string): HTMLButtonElement {
  const item = document.createElement("button");
  item.dataset["node"] = node.id;
  const label = document.createElement("span");
  label.textContent = node.title;
  const small = document.createElement("small");
  small.textContent = detail;
  item.append(label, small);
  return item;
}

function search(target: number): void {
  window.clearTimeout(searchTimer);
  if (picker.open) {send({ type: "search", query: query.value, filter, page: target });}
}

function browse(value: Filter): void {
  filter = value;
  element("picker-title").textContent = value === "scenarios" ? "Choose a scenario or example"
    : value === "usage" ? "Scenarios using this node" : value === "steps" ? "Scenario steps"
      : value === "setup" ? "Hooks and fixtures" : value === "related" ? "Connections" : "Find a node";
  element("evidence-options").hidden = value !== "nodes";
  evidence.checked = false;
  element("evidence-info").hidden = exportEvidence.hidden = element("search-summary").hidden = true;
  query.value = "";
  results.replaceChildren();
  picker.showModal();
  search(0);
}
evidence.onchange = () => {
  filter = evidence.checked ? "evidence" : "nodes";
  element("evidence-info").hidden = exportEvidence.hidden = !evidence.checked;
  exportEvidence.disabled = true;
  results.replaceChildren();
  search(0);
};
exportEvidence.onclick = () => {
  picker.close();
  send({ type: "export", format: "evidence" });
};
query.oninput = () => {
  exportEvidence.disabled = true;
  element("search-summary").hidden = true;
  results.replaceChildren();
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => search(0), 100);
};
picker.onkeydown = (event) => {
  const first = results.querySelector("button");
  if (event.target === query && event.key === "Enter" && !event.isComposing) {
    // Closing the dialog restores focus to its launcher. Do not activate it again.
    event.preventDefault();
    first?.click();
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const focus = document.activeElement;
    if (focus !== query && !results.contains(focus)) {return;}
    event.preventDefault();
    if (event.key === "ArrowDown") {(focus === query ? first : focus?.nextElementSibling as HTMLElement)?.focus();}
    else if (focus !== query) {((focus?.previousElementSibling as HTMLElement | null) ?? query).focus();}
  }
};
button("first").onclick = () => search(0);
button("prev").onclick = () => search(page - 1);
button("next").onclick = () => search(page + 1);
button("last").onclick = () => search(pages - 1);
button("picker-close").onclick = () => picker.close();

function showInspector(open: boolean): void {
  element("board").classList.toggle("collapsed", !open);
  button("toggle").setAttribute("aria-pressed", String(open));
}

function choose(target: EventTarget | null): void {
  if (!(target instanceof Element)) {return;}
  const id = target.closest("[data-node]")?.getAttribute("data-node");
  if (!id) {return;}
  if (picker.open) {picker.close();}
  showInspector(true);
  send({ type: "select", id });
}
for (const container of [results, canvas, element("inspector")]) {
  container.onclick = (event) => choose(event.target);
}
canvas.onkeydown = (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    choose(event.target);
  }
};
function sizeDiagram(): void {
  const svg = canvas.querySelector("svg");
  if (!svg) {return;}
  const width = Number(svg.getAttribute("width"));
  const height = Number(svg.getAttribute("height"));
  scale = zoom ?? Math.max(0.15, Math.min(1.2, canvas.clientWidth / width, canvas.clientHeight / height));
  svg.style.width = `${Math.round(width * scale)}px`;
  svg.style.height = `${Math.round(height * scale)}px`;
  button("fit").textContent = zoom ? `${Math.round(zoom * 100)}%` : "Fit";
}
new ResizeObserver(sizeDiagram).observe(canvas);
button("fit").onclick = () => {zoom = undefined; sizeDiagram();};
button("in").onclick = () => {zoom = Math.min(scale + 0.2, 2); sizeDiagram();};
button("out").onclick = () => {zoom = Math.max(scale - 0.2, 0.15); sizeDiagram();};
button("example").onclick = () => browse("scenarios");
button("find").onclick = () => browse("nodes");
button("all-steps").onclick = () => browse("steps");
button("all-setup").onclick = () => browse("setup");
button("all-related").onclick = () => browse("related");
button("all-usage").onclick = () => browse("usage");
button("toggle").onclick = () => showInspector(element("board").classList.contains("collapsed"));
button("gherkin").onclick = () => {
  showInspector(true);
  const step = element("steps").querySelector("button");
  step?.focus();
  step?.click();
};
button("flow").onclick = () => send({ type: "flow" });
button("usage").onclick = () => send({ type: "usage" });
button("source").onclick = () => send({ type: "source" });
button("refresh").onclick = () => send({ type: "refresh" });
root.onchange = () => send({ type: "root", index: root.selectedIndex });
button("export").onclick = () => {
  const first = exportsDialog.querySelector("input");
  if (first) {first.checked = true;}
  exportsDialog.showModal();
};
button("export-close").onclick = () => exportsDialog.close();
button("export-save").onclick = () => {
  const format = exportsDialog.querySelector<HTMLInputElement>("input:checked")?.value;
  if (format === "full" || format === "view" || format === "svg") {
    exportsDialog.close();
    send({ type: "export", format });
  }
};
button("storage-open").onclick = () => {
  storage.showModal();
  send({ type: "check" });
};
button("storage-close").onclick = () => storage.close();
button("check").onclick = () => send({ type: "check" });
button("browse").onclick = () => {
  storage.close();
  send({ type: view?.saved ? "live" : "saved" });
};
replace.onchange = () => availability();
button("save").onclick = () => send({ type: "save", replace: replace.checked });
cache.onchange = () => send({ type: "cache", enabled: cache.checked });

function availability(): void {
  const blocked = !view || view.stale || view.saved || !view.diagram;
  for (const id of ["controls", "board", "storage"]) {element(id).inert = busy;}
  root.disabled = button("refresh").disabled = busy;
  button("storage-open").disabled = busy || !view || view.index < 0;
  button("save").disabled = busy || blocked || !(view?.snapshot === "absent" || (view?.snapshot === "different" && replace.checked));
  button("source").disabled = blocked || !!view?.diagram?.sourceUnavailable;
  button("export").disabled = button("export-save").disabled = blocked;
  if (blocked) {exportEvidence.disabled = true;}
  cache.disabled = !view?.cached && blocked;
}

function render(state: View): void {
  const { diagram, saved, stale, snapshot, notice } = state;
  root.replaceChildren(...state.roots.map((name) => new Option(name)));
  root.selectedIndex = state.index;
  root.hidden = state.roots.length < 2;
  element("banner").textContent = saved ? "Saved graph · Read-only. Use Storage to return to the live map."
    : stale ? "Map out of date. Refresh before saving or opening source." : "";
  element("notice").textContent = notice;
  const counts = `${number(state.total)} scenarios and examples · ${number(state.nodes)} nodes · ${number(state.edges)} edges`;
  element("counts").textContent = element("storage-counts").textContent = counts;
  element("destination").textContent = `${state.roots[state.index] ?? ""}/.specwright/graph.json`;
  const descriptions = {
    absent: "No saved graph yet.", current: "Saved graph matches this workspace.",
    different: "The saved graph differs from the live graph.", protected: "Existing file is unreadable or incompatible. It will not be replaced.",
    unavailable: "Refresh to check repository storage.",
  };
  element("status").textContent = [notice, descriptions[snapshot]].join(" ").trim();
  replace.checked = false;
  element("confirm").hidden = snapshot !== "different" || saved;
  button("browse").hidden = !saved && snapshot !== "different" && snapshot !== "current";
  button("browse").textContent = saved ? "Return to live graph" : "Browse saved graph";
  cache.checked = state.cached;
  element("board").hidden = element("controls").hidden = !diagram;
  element("empty").hidden = !!diagram;
  availability();
  if (!diagram) {return;}
  const { scenario, selected, steps, setup, related, usage, svg } = diagram;
  element("heading").textContent = diagram.heading;
  element("summary").textContent = diagram.summary;
  element("scope").textContent = `${diagram.heading} · ${diagram.summary}`;
  button("flow").setAttribute("aria-pressed", String(!usage));
  button("usage").setAttribute("aria-pressed", String(usage));
  button("usage").disabled = usage || selected.type === "Scenario" || selected.type === "Example";
  button("all-usage").hidden = !usage;
  button("gherkin").disabled = !steps.length;
  const example = button("example");
  const label = example.querySelector("span");
  const source = example.querySelector("small");
  if (label && source) {label.textContent = scenario.title; source.textContent = location(scenario);}
  // The host builds the SVG exclusively from escaped labels and bounded numeric coordinates.
  const hadFocus = canvas.contains(document.activeElement);
  canvas.innerHTML = svg;
  sizeDiagram();
  const active = canvas.querySelector<SVGElement>('[aria-pressed="true"]');
  if (hadFocus) {active?.focus({ preventScroll: true });}
  active?.scrollIntoView({ block: "nearest", inline: "nearest" });
  element("kind").textContent = selected.type;
  element("title").textContent = selected.title;
  button("source").textContent = location(selected);
  const sourceUnavailable = element("source-unavailable");
  sourceUnavailable.textContent = diagram.sourceUnavailable ?? "";
  sourceUnavailable.hidden = !diagram.sourceUnavailable;
  element("snippet").textContent = diagram.snippet;
  element("snippet").hidden = !diagram.snippet;
  const links = element("related");
  links.replaceChildren();
  if (selected.type === "Step") {
    const hint = document.createElement("h3");
    hint.textContent = !related.length ? "Missing definition" : related.length === 1 ? "Step definition" : "Ambiguous · matching definitions";
    links.append(hint);
  }
  if (selected.type !== "Example" && selected.type !== "Scenario") {
    for (const node of related) {links.append(nodeButton(node, location(node)));}
  }
  button("all-related").hidden = diagram.relatedCount <= related.length || selected.type === "Example" || selected.type === "Scenario";
  element("scenario-setup").hidden = !setup.length;
  button("all-setup").hidden = diagram.setupCount <= setup.length;
  element("setup").replaceChildren(...setup.map((node) => {
    const item = nodeButton(node, location(node));
    item.setAttribute("aria-pressed", String(node.id === selected.id));
    return item;
  }));
  button("all-steps").hidden = diagram.stepCount <= steps.length;
  element("steps").replaceChildren(...steps.map(({ step, count, target }) => {
    const item = nodeButton(step, target ? location(target) : count ? `${count} matching definitions` : "Missing definition");
    if (target) {item.dataset["node"] = target.id;}
    item.setAttribute("aria-pressed", String(step.id === selected.id || target?.id === selected.id));
    return item;
  }));
}

window.addEventListener("message", (event: MessageEvent<MapMessage>) => {
  const message = event.data;
  if (message.type === "view") {
    view = message;
    render(message);
  } else if (message.type === "busy") {
    busy = message.busy;
    availability();
  } else if (message.type === "notice") {
    element("notice").textContent = message.text;
  } else if (message.type === "results" && picker.open && message.query === query.value && message.filter === filter) {
    page = message.page;
    pages = message.pages;
    element("search-summary").textContent = message.summary;
    element("search-summary").hidden = !message.summary;
    exportEvidence.disabled = !message.total || !view || view.stale || view.saved;
    results.replaceChildren(...message.rows.map((node) => nodeButton(node,
      [node.type, location(node), node.reason].filter(Boolean).join(" · "))));
    if (!message.total) {results.textContent = filter === "evidence" && !query.value.trim() ? "Enter a search to find evidence." : "No matches.";}
    results.scrollTop = 0;
    button("first").disabled = button("prev").disabled = page === 0;
    button("next").disabled = button("last").disabled = page + 1 >= pages;
    const label = filter === "evidence" ? "results" : "matches";
    element("page").textContent = `${number(message.total)} ${label} · Page ${page + 1} of ${pages}`;
  }
});
send({ type: "ready" });
