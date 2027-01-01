import { DEFAULT_FEATURE_PATTERN, MAX_ONE_SHOT_GLOBS } from "./glob-limits";
import { DIAGRAM_FILTERS, mapNodeLocation, validFeatureFolder, validPlaywrightPath, type MapAction, type MapMessage, type MapNode } from "./framework-map-protocol";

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
const diagramFilters = DIAGRAM_FILTERS.map(({ type, id }) => ({ type, control: input(id) }));
const number = (count: number) => count.toLocaleString("en-US");
const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MiB`;
let view: View | undefined;
let filter: Filter = "scenarios";
let page = 0;
let pages = 1;
let busy = false;
let zoom: number | "fit" | undefined;
let scale = 1;
let searchTimer: number | undefined;
let preferredTraceOrigin: string | undefined;

function send(action: MapAction): void {
  if (!busy || action.type === "cancel" || action.type === "show-logs") {vscode.postMessage(action);}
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
  window.clearTimeout(searchTimer);
  filter = value;
  const playwright = view?.scope === "playwright";
  element("picker-title").textContent = value === "candidates" ? "Focus a scenario or example"
    : value === "scenarios" ? playwright ? "Choose a Playwright test" : "Choose a scenario or example"
    : value === "usage" ? playwright ? "Tests using this node" : "Scenarios using this node" : value === "steps" ? "Scenario steps"
      : value === "setup" ? "Hooks and fixtures" : value === "related" ? "Connections" : "Find a node";
  element("evidence-options").hidden = value !== "nodes" || view?.scope === "focus" || playwright;
  evidence.checked = false;
  element("evidence-info").hidden = exportEvidence.hidden = element("search-summary").hidden = true;
  element("test-discovery-controls").hidden = true;
  element("test-discovery-status").textContent = "";
  button("load-tests").disabled = false;
  query.value = "";
  results.replaceChildren();
  element("page").textContent = "";
  for (const id of ["first", "prev", "next", "last"]) {button(id).disabled = true;}
  picker.showModal();
  if (value === "candidates") {send({ type: "discover" });}
  else {search(0);}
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
button("load-tests").onclick = () => send({ type: "load-tests" });
button("picker-close").onclick = () => picker.close();

function showInspector(open: boolean): void {
  element("board").classList.toggle("collapsed", !open);
  button("toggle").setAttribute("aria-pressed", String(open));
}

function choose(target: EventTarget | null): void {
  if (!(target instanceof Element)) {return;}
  const item = target.closest("[data-node]");
  const id = item?.getAttribute("data-node");
  if (!id) {return;}
  const focus = picker.open && filter === "candidates";
  if (picker.open) {picker.close();}
  showInspector(true);
  const stepId = item?.getAttribute("data-step");
  preferredTraceOrigin = stepId ?? undefined;
  if (focus) {send({ type: "focus", id }); return;}
  send({ type: "select", id, ...(stepId && stepId !== id && { stepId }) });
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
  const widthFit = canvas.clientWidth / width;
  const fitted = Math.min(1.2, widthFit, canvas.clientHeight / height);
  if (typeof zoom === "number") {scale = zoom;}
  else if (zoom === "fit") {scale = Math.max(0.01, fitted);}
  else if (svg.dataset["layout"] === "sequence") {scale = Math.max(0.85, Math.min(1, widthFit));}
  else {scale = Math.max(0.15, fitted);}
  svg.style.width = `${Math.round(width * scale)}px`;
  svg.style.height = `${Math.round(height * scale)}px`;
  button("fit").textContent = typeof zoom === "number" ? `${Math.round(zoom * 100)}%` : "Fit";
  button("fit").setAttribute("aria-pressed", String(zoom === "fit"));
}
new ResizeObserver(sizeDiagram).observe(canvas);
const activeCard = () => canvas.querySelector<SVGElement>('[aria-pressed="true"]');
function revealDiagramSelection(selected = activeCard()): void {
  const diagram = view?.diagram;
  const trace = diagram?.traceStepId;
  const preferOrigin = !!trace && !diagram?.usage && trace === preferredTraceOrigin;
  if (selected && !preferOrigin) {
    selected.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
  const traced = [...canvas.querySelectorAll<SVGElement>('g[data-node][data-traced="true"]')];
  const origin = traced.find((card) => card.getAttribute("data-node") === trace)
    ?? canvas.querySelector<SVGElement>("[data-trace-origin]");
  const target = origin ?? selected ?? traced.find((card) => card.getAttribute("data-node") !== diagram?.scenario.id);
  target?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function adjustZoom(next: typeof zoom): void {
  zoom = next;
  sizeDiagram();
  revealDiagramSelection();
}
button("fit").onclick = () => adjustZoom(zoom === "fit" ? undefined : "fit");
button("in").onclick = () => adjustZoom(Math.min(scale * 1.25, 2));
button("out").onclick = () => adjustZoom(Math.max(scale / 1.25, 0.01));
button("example").onclick = () => browse("scenarios");
button("focus").onclick = () => browse("candidates");
button("find").onclick = () => browse("nodes");
function showFilters(open: boolean): void {
  element("diagram-filters").hidden = !open;
  button("filters").setAttribute("aria-expanded", String(open));
}
button("filters").onclick = () => showFilters(element("diagram-filters").hidden === true);
for (const { control } of diagramFilters) {
  control.onchange = () => send({ type: "diagram-filters", hidden: diagramFilters.filter(({ control }) => control.checked).map(({ type }) => type) });
}
button("reset-filters").onclick = () => {
  if (document.activeElement === button("reset-filters")) {diagramFilters[0]?.control.focus();}
  send({ type: "diagram-filters", hidden: [] });
};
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
const pathsDialog = element<HTMLDialogElement>("paths-dialog");
button("paths-open").onclick = () => send({ type: "paths" });
button("paths-close").onclick = () => pathsDialog.close();

function showPaths({ index, available, selected }: Extract<MapMessage, { type: "paths" }>): void {
  if (index !== view?.index || busy) {return;}
  function choices(id: string, paths: readonly string[], current: readonly string[]) {
    const inputs = paths.map(path => {
      const control = document.createElement("input");
      control.type = "checkbox";
      control.checked = current.includes(path);
      control.value = path;
      const label = document.createElement("label");
      label.append(control, path);
      return label;
    });
    element(id).replaceChildren(...inputs);
    return () => Array.from(element(id).querySelectorAll<HTMLInputElement>("input:checked"), item => item.value);
  }
  const previous = selected && "playwright" in selected ? available : selected ?? available;
  const features = choices("feature-paths", available?.features ?? [], previous?.features ?? []);
  const steps = choices("step-paths", available?.steps ?? [], previous?.steps ?? []);
  const foldersInput = element<HTMLTextAreaElement>("feature-folders");
  const allowFolders = available?.features.includes(DEFAULT_FEATURE_PATTERN);
  element("folder-options").hidden = !allowFolders;
  foldersInput.value = allowFolders ? previous?.folders.join("\n") ?? "" : "";
  const source = element<HTMLSelectElement>("paths-source");
  const playwrightInput = input("playwright-path");
  const isPlaywright = selected && "playwright" in selected;
  source.value = isPlaywright ? "playwright" : "gherkin";
  playwrightInput.value = isPlaywright ? selected.playwright : "";
  const error = element("paths-error");
  function renderSource() {
    const playwright = source.value === "playwright";
    element("gherkin-paths").hidden = playwright;
    element("playwright-paths").hidden = !playwright;
    error.textContent = !playwright && !available ? "Check the feature and step definition paths in Settings." : "";
  }
  source.onchange = renderSource;
  renderSource();
  button("paths-scan").onclick = () => {
    if (source.value === "playwright") {
      const playwright = playwrightInput.value.trim();
      if (!validPlaywrightPath(playwright)) {
        error.textContent = "Enter a workspace-relative test folder or glob using forward slashes.";
        return;
      }
      pathsDialog.close();
      send({ type: "scan-paths", index, paths: { playwright } });
      return;
    }
    if (!available) {return;}
    const folders = [...new Set(foldersInput.value.split("\n").map(line => line.trim()).filter(Boolean))];
    const paths = { features: features(), steps: steps(), folders };
    if (!paths.features.length || (available.steps.length && !paths.steps.length)) {
      error.textContent = "Select a feature path and a step definition path.";
    } else if (folders.length && (paths.features.length !== 1 || paths.features[0] !== DEFAULT_FEATURE_PATTERN)) {
      error.textContent = "Select only **/*.feature to narrow the scan by folder.";
    } else if (folders.length > MAX_ONE_SHOT_GLOBS || !folders.every(validFeatureFolder)) {
      error.textContent = `Enter up to ${MAX_ONE_SHOT_GLOBS} relative folders, such as apps/shop/ui. Use forward slashes and omit wildcards.`;
    } else {
      pathsDialog.close();
      send({ type: "scan-paths", index, paths });
    }
  };
  pathsDialog.showModal();
}

button("scan").onclick = () => send({ type: "scan" });
button("cancel").onclick = () => send({ type: "cancel" });
button("show-logs").onclick = () => send({ type: "show-logs" });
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
  const blocked = !view?.diagram || view.stale || view.saved || view.scope === "cache";
  const fullBlocked = blocked || view?.scope !== "full";
  const storageBlocked = fullBlocked || !view?.canStore;
  for (const id of ["controls", "diagram-filters", "board", "storage", "export-form", "picker"]) {element(id).inert = busy;}
  root.disabled = busy;
  button("focus").disabled = busy || !view?.canFocus;
  button("paths-open").disabled = button("scan").disabled = button("refresh").disabled = busy || !view || view.index < 0;
  const livePaths = view?.scope === "paths" || view?.scope === "playwright";
  button("storage-open").disabled = button("scan").disabled || livePaths;
  button("check").disabled = busy || view?.scope !== "full";
  button("save").disabled = busy || storageBlocked || !(view?.snapshot === "absent" || (view?.snapshot === "different" && replace.checked));
  button("source").disabled = blocked || !!view?.diagram?.sourceUnavailable;
  button("export").disabled = button("export-save").disabled = fullBlocked;
  const fullExport = exportsDialog.querySelector<HTMLInputElement>('input[value="full"]');
  if (fullExport) {fullExport.disabled = !view?.canStore;}
  if (fullBlocked) {exportEvidence.disabled = true;}
  cache.disabled = livePaths || (!view?.cached && storageBlocked);
}

function revealWithin(item: HTMLElement, container: HTMLElement): void {
  const viewportTop = container.getBoundingClientRect().top + container.clientTop;
  const viewportBottom = viewportTop + container.clientHeight;
  const { top, bottom } = item.getBoundingClientRect();
  if (top < viewportTop) {container.scrollTop += top - viewportTop;}
  else if (bottom > viewportBottom) {container.scrollTop += bottom - viewportBottom;}
}

function render(state: View, previousTrace: string | undefined): void {
  const { diagram, saved, stale, snapshot, compactStorage, canStore, notice, scope, canFocus } = state;
  const playwright = scope === "playwright";
  root.replaceChildren(...state.roots.map((name) => new Option(name)));
  root.selectedIndex = state.index;
  root.hidden = state.roots.length < 2;
  const outdated = stale ? "Map out of date. Refresh before saving or opening source." : "";
  element("banner").textContent = saved ? "Saved graph · Read-only. Use Storage to return to the live map."
    : scope === "cache" ? "Local cache · Read-only. Refresh to scan the folder."
      : scope === "focus" ? `Focused scenario or example · Scan the folder for all scenarios and usages. ${outdated}`.trim()
        : scope === "paths" ? `Selected paths only · Scan folder for all usages, storage and exports. ${outdated}`.trim()
          : playwright ? `Playwright Test · Live only. Storage, exports and Impact Analysis are unavailable. ${outdated}`.trim() : outdated;
  element("notice").textContent = notice;
  const storageNotice = scope === "full" && !canStore ? "The live graph could not be prepared for storage. Refresh to retry." : "";
  const sizeNotice = compactStorage && scope === "full" && !saved
    ? `Compact snapshot ${mib(compactStorage.storedBytes)} · Full JSON ${mib(compactStorage.bytes)}` : "";
  element("snapshot-storage").textContent = storageNotice;
  const cases = playwright ? state.total === 1 ? "Playwright test declaration" : "Playwright test declarations"
    : state.total === 1 ? diagram?.scenario.type === "Example" ? "example" : "scenario" : "scenarios and examples";
  const counts = `${number(state.total)} ${cases} · ${number(state.nodes)} nodes · ${number(state.edges)} edges`;
  element("counts").textContent = element("storage-counts").textContent = counts;
  element("destination").textContent = `${state.roots[state.index] ?? ""}/.specwright/graph.json`;
  const descriptions = {
    absent: "No saved graph yet.", current: "Saved graph matches this workspace.",
    different: "The saved graph differs from the live graph.", protected: "Existing file is unreadable or incompatible. It will not be replaced.",
    unavailable: "Refresh to check repository storage.",
  };
  const status = scope === "full" ? descriptions[snapshot] : "Scan the folder to check repository storage.";
  element("status").textContent = [notice, status, storageNotice, sizeNotice].filter(Boolean).join(" ");
  replace.checked = false;
  element("confirm").hidden = snapshot !== "different" || saved || !canStore;
  button("browse").hidden = !saved && snapshot !== "different" && snapshot !== "current";
  button("browse").textContent = saved ? "Return to live graph" : "Browse saved graph";
  cache.checked = state.cached;
  for (const { type, control } of diagramFilters) {control.checked = state.hidden.includes(type);}
  button("reset-filters").disabled = !state.hidden.length;
  button("focus").hidden = !canFocus;
  button("paths-open").hidden = state.index < 0;
  button("scan").hidden = state.index < 0 || scope === "full" || scope === "cache";
  button("refresh").hidden = state.index < 0 || scope === "empty";
  element("board").hidden = element("controls").hidden = !diagram;
  element("empty").hidden = !!diagram || state.index < 0;
  const gaps = state.skippedFiles;
  element("scan-gaps").hidden = !gaps?.total;
  element("scan-gaps-summary").textContent = gaps?.total
    ? `Incomplete analysis in ${number(gaps.total)} ${gaps.total === 1 ? "file" : "files"}${gaps.total > gaps.rows.length ? ` (first ${gaps.rows.length} shown)` : ""}` : "";
  element("scan-gaps-list").replaceChildren(...(gaps?.rows ?? []).map(({ file, reason }) => {
    const item = document.createElement("li");
    item.textContent = `${file} · ${reason}`;
    return item;
  }));
  element("empty-title").textContent = scope === "empty" ? "Open a framework map"
    : playwright ? "No Playwright test declarations to display" : "No scenarios to display";
  element("empty-help").textContent = scope === "empty" ? canFocus
    ? "Choose a scenario or example from Testing, or scan the folder." : "Scan the folder to see its scenarios."
    : playwright ? gaps?.total ? "Review the files with incomplete analysis." : "Check the test folder or glob in Scan paths."
      : "Check the selected paths. Use a JSON list for multiple feature globs, then refresh.";
  availability();
  if (!diagram) {
    showFilters(false);
    if (picker.open) {picker.close();}
    for (const id of ["heading", "summary", "scope", "canvas", "kind", "title", "source", "source-unavailable", "snippet",
      "related", "setup", "steps", "results"]) {element(id).replaceChildren();}
    return;
  }
  const { scenario, selected, steps, setup, related, usage, svg, traceStepId } = diagram;
  const tracedRows = new Set(diagram.tracedRows);
  element("heading").textContent = diagram.heading;
  element("summary").textContent = diagram.summary;
  element("scope").textContent = `${diagram.heading} · ${diagram.summary}`;
  button("flow").textContent = playwright ? "Test flow" : "Scenario flow";
  button("flow").setAttribute("aria-pressed", String(!usage));
  button("usage").setAttribute("aria-pressed", String(usage));
  button("usage").hidden = scope === "focus";
  button("usage").disabled = usage || selected.type === "Scenario" || selected.type === "Example" || selected.type === "Playwright test";
  button("all-usage").hidden = !usage;
  button("gherkin").hidden = element("gherkin-steps").hidden = playwright;
  button("gherkin").disabled = !steps.length;
  const example = button("example");
  example.hidden = scope === "focus";
  const label = example.querySelector("span");
  const source = example.querySelector("small");
  if (label && source) {label.textContent = scenario.title; source.textContent = mapNodeLocation(scenario);}
  // The host builds the SVG exclusively from escaped labels and bounded numeric coordinates.
  const hadFocus = canvas.contains(document.activeElement);
  canvas.innerHTML = svg;
  sizeDiagram();
  const active = activeCard();
  if (hadFocus) {active?.focus({ preventScroll: true });}
  revealDiagramSelection(active);
  element("kind").textContent = selected.type;
  element("title").textContent = selected.title;
  button("source").textContent = mapNodeLocation(selected);
  const sourceUnavailable = element("source-unavailable");
  sourceUnavailable.textContent = diagram.sourceUnavailable ?? "";
  sourceUnavailable.hidden = !diagram.sourceUnavailable;
  const callGaps = selected.callGaps;
  const gapsText = callGaps && [
    callGaps.unclassifiedCalls && `${number(callGaps.unclassifiedCalls)} unresolved ${callGaps.unclassifiedCalls === 1 ? "call or read" : "calls or reads"}`,
    callGaps.skippedBodies && `${number(callGaps.skippedBodies)} skipped nested ${callGaps.skippedBodies === 1 ? "body" : "bodies"}`,
    callGaps.uninspectedBodies && `${number(callGaps.uninspectedBodies)} uninspected ${callGaps.uninspectedBodies === 1 ? "body" : "bodies"}`,
  ].filter(Boolean).join(" · ");
  element("call-gaps").textContent = gapsText ? `Incomplete call analysis · ${gapsText}` : "";
  element("call-gaps").hidden = !gapsText;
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
    for (const node of related) {
      const item = nodeButton(node, mapNodeLocation(node));
      item.classList.toggle("trace-unrelated", !!traceStepId && !tracedRows.has(node.id));
      links.append(item);
    }
  }
  button("all-related").hidden = diagram.relatedCount <= related.length || selected.type === "Example" || selected.type === "Scenario";
  element("scenario-setup").hidden = !setup.length;
  button("all-setup").hidden = diagram.setupCount <= setup.length;
  element("setup").replaceChildren(...setup.map((node) => {
    const item = nodeButton(node, mapNodeLocation(node));
    item.setAttribute("aria-pressed", String(node.id === selected.id));
    item.classList.toggle("trace-unrelated", !!traceStepId && !tracedRows.has(node.id));
    return item;
  }));
  button("all-steps").hidden = diagram.stepCount <= steps.length;
  const stepList = element("steps");
  const focusedStep = stepList.contains(document.activeElement) ? document.activeElement?.getAttribute("data-step") : undefined;
  const stepButtons = steps.map(({ step, count, target }) => {
    const item = nodeButton(step, target ? mapNodeLocation(target) : count ? `${count} matching definitions` : "Missing definition");
    item.dataset["step"] = step.id;
    if (target) {item.dataset["node"] = target.id;}
    item.setAttribute("aria-pressed", String(step.id === traceStepId));
    item.classList.toggle("trace-unrelated", !!traceStepId && step.id !== traceStepId);
    return item;
  });
  stepList.replaceChildren(...stepButtons);
  const stepButton = (id: string) => stepButtons.find((item) => item.dataset["step"] === id);
  if (focusedStep) {stepButton(focusedStep)?.focus({ preventScroll: true });}
  const traced = traceStepId && (traceStepId !== previousTrace || traceStepId === focusedStep) ? stepButton(traceStepId) : undefined;
  if (traced) {
    revealWithin(traced, stepList);
    revealWithin(traced, element("inspector"));
  }
}

window.addEventListener("message", (event: MessageEvent<MapMessage>) => {
  const message = event.data;
  if (message.type === "view") {
    const previousTrace = view?.diagram?.traceStepId;
    view = message;
    render(message, previousTrace);
  } else if (message.type === "paths") {
    showPaths(message);
  } else if (message.type === "busy") {
    busy = message.busy;
    element("scan-status").hidden = !message.scan;
    element("scan-progress").textContent = message.scan === "focus" ? "Scanning scenario…"
      : message.scan === "paths" ? "Scanning selected paths…" : "Scanning folder…";
    availability();
  } else if (message.type === "notice") {
    element("notice").textContent = message.text;
  } else if (message.type === "test-discovery" && picker.open && filter === "candidates") {
    const { state } = message;
    button("load-tests").disabled = state === "loading";
    element("test-discovery-status").textContent = state === "loading" ? "Loading tests from Testing…"
      : state === "failed" ? "Could not load tests. Try again or scan the folder." : "";
    if (state === "ready") {search(0);}
  } else if (message.type === "results" && picker.open && message.query === query.value && message.filter === filter) {
    page = message.page;
    pages = message.pages;
    element("search-summary").textContent = message.summary;
    element("search-summary").hidden = !message.summary;
    element("test-discovery-controls").hidden = !message.canLoad;
    exportEvidence.disabled = !message.total || view?.scope !== "full" || view.stale || view.saved;
    results.replaceChildren(...message.rows.map((node) => nodeButton(node,
      [node.type, mapNodeLocation(node), node.reason].filter(Boolean).join(" · "))));
    if (!message.total) {
      results.textContent = !query.value.trim() && filter === "candidates"
        ? message.summary ? "" : message.canLoad ? "Testing has no discovered scenarios in this folder yet. Select Load tests."
          : "Testing has no discovered scenarios in this folder yet. Close this picker to scan the folder or try again."
        : filter === "evidence" && !query.value.trim() ? "Enter a search to find evidence." : "No matches.";
    }
    results.scrollTop = 0;
    button("first").disabled = button("prev").disabled = page === 0;
    button("next").disabled = button("last").disabled = page + 1 >= pages;
    const label = filter === "evidence" ? message.total === 1 ? "result" : "results" : message.total === 1 ? "match" : "matches";
    element("page").textContent = `${number(message.total)} ${label} · Page ${page + 1} of ${pages}`;
  }
});
send({ type: "ready" });
