import { capabilityExampleLimit, capabilityFilterLimit, capabilityPreview, matchesCapability, validCapabilityDates, type CapabilityAction, type CapabilityPaths,
  type CapabilityPin, type CapabilityPreview, type CapabilitySnapshot } from "./impact-capability-protocol";
import { element } from "./impact-evidence-section";
import type { ImpactView } from "./impact-protocol";
import { renderRuntimeObservations } from "./impact-runtime";

const field = <T extends HTMLElement = HTMLElement>(name: string) => document.getElementById(`impact-capability-${name}`) as T;
const input = (name: string) => field<HTMLInputElement>(name);
const button = (name: string) => field<HTMLButtonElement>(name);

function context(parent: HTMLElement, { rule, scope, story, knowledgeVersion, branch, source }: CapabilityPin): void {
  element(parent, "h3", [rule.capability, story, rule.criterion].join(" · "));
  element(parent, "p", rule.wording);
  element(parent, "small", `${scope.project} · ${scope.domain} · Version ${knowledgeVersion} · ${branch ?? "Detached HEAD"} · ${source.revision}`);
}

function summary(parent: HTMLElement, view: CapabilityPreview): void {
  const { dates, filter, exampleCount, selectedCount, nodeCount, edgeCount, unresolvedCount, observationCount } = view;
  context(parent, view.pin);
  element(parent, "p", `Filter · ${filter || "All tests"} · Observations (UTC) ${dates.from ?? "any start"} to ${dates.to ?? "any end"}`);
  element(parent, "p", `${exampleCount} examples · ${selectedCount} checked in this filter · ${nodeCount} nodes · ${edgeCount} links · ${observationCount} observations`);
  element(parent, "p", `${view.complete ? "Complete" : "Partial"} · ${unresolvedCount} unresolved · Omitted ${view.omittedEdges} links and ${view.omittedObservations} observations`);
  element(parent, "small", "The map excludes source bodies and unrelated examples. Review labels for sensitive data before sharing. Unobserved paths remain unknown.");
}

const gaps = {
  "ambiguous-step": "Multiple matching definitions",
  "missing-step": "No matching step definition",
  "unresolved-call": "Unresolved calls",
  "omitted-path": "Path omitted at the map limit",
};

function paths(parent: HTMLElement, graph: CapabilityPaths, focus: string, open?: (id: string) => void): void {
  const links = new Map<string, string[]>();
  for (const { from, to } of graph.edges) {
    const list = links.get(from) ?? [];
    list.push(to);
    links.set(from, list);
  }
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const example = nodes.get(focus);
  if (!example) {return;}
  const reachable = new Set([focus]);
  for (const id of reachable) {
    for (const next of links.get(id) ?? []) {reachable.add(next);}
  }
  element(parent, "h3", example.label);
  const list = element(parent, "ol");
  for (const id of reachable) {
    const node = nodes.get(id);
    if (!node) {continue;}
    const row = element(list, "li", `${id} · ${node.type} · ${node.label} `);
    const ref = `${node.file}:${node.line}`;
    if (open) {
      const source = element(row, "button", ref);
      source.dataset["capabilitySource"] = id;
      source.onclick = () => open(id);
    } else {element(row, "span", ref);}
    const targets = links.get(id);
    if (targets) {element(row, "small", `Links to ${targets.join(", ")}`);}
  }
  for (const gap of graph.unresolved) {
    const node = nodes.get(gap.node);
    if (node && reachable.has(gap.node)) {
      element(parent, "p", `${node.label} · ${gaps[gap.reason]}${gap.count ? ` (${gap.count})` : ""}`);
    }
  }
  if (graph.omittedEdges || graph.omittedObservations) {element(parent, "p", "Some links or observations were omitted from this map.");}
  const runtime = element(parent, "section");
  runtime.dataset["capabilityRuntime"] = "";
  const observations = graph.observations.filter(({ attempt }) => attempt.file === example.file && attempt.line === example.line);
  if (!observations.length) {
    element(runtime, "p", graph.omittedObservations ? "Saved observations may be incomplete for this example."
      : "No saved observations match this example and date range.");
  }
  for (const { attempt, runId, environment, recordedAt, incomplete } of observations) {
    element(runtime, "h4", `Run ${runId} · ${new Date(recordedAt).toISOString()} · Invocation ${attempt.invocation} · Project ID ${attempt.projectId || "default"}`);
    renderRuntimeObservations(runtime, [example], { environment, incomplete, attempts: [attempt] }, "complete");
  }
}

function offline(parent: HTMLElement, snapshot: CapabilitySnapshot): void {
  element(parent, "h2", "Read-only map · Unverified file");
  summary(parent, capabilityPreview(snapshot));
  const search = element(element(parent, "label", "Find a saved example "), "input");
  search.type = "search";
  const rows = element(parent, "div");
  const detail = element(parent, "section");
  const size = 50;
  function render(start: number): void {
    rows.replaceChildren();
    detail.replaceChildren();
    const term = search.value.trim().toLowerCase();
    const matches = snapshot.examples.filter(row => matchesCapability(row, term));
    for (const row of matches.slice(start, start + size)) {
      const item = element(rows, "p");
      const inspect = element(item, "button", `${row.label} · ${row.file}:${row.line}`);
      inspect.dataset["capabilityExample"] = row.id;
      if (row.selected) {element(item, "strong", " Checked").dataset["capabilitySelected"] = row.id;}
      inspect.onclick = () => {
        detail.replaceChildren();
        paths(detail, snapshot, row.id);
        detail.scrollIntoView?.({ block: "nearest" });
      };
    }
    if (!matches.length) {element(rows, "p", "No saved examples match.");}
    if (start) {element(rows, "button", "Previous examples").onclick = () => render(start - size);}
    if (start + size < matches.length) {element(rows, "button", "Next examples").onclick = () => render(start + size);}
  }
  search.oninput = () => render(0);
  render(0);
}

type Reply = Extract<ImpactView, { type: `capability-${string}` }>;
type Results = Extract<ImpactView, { type: "results" }>;

export function mountCapability(instance: string, folder: () => number | undefined, filter: HTMLInputElement,
  matching: () => readonly number[], selected: ReadonlySet<number>, send: (action: CapabilityAction) => void) {
  const pin = field("context");
  const detail = field("preview-detail");
  const path = field("path");
  const reader = field("reader");
  const reopened = field("reopen");
  const from = input("from");
  const to = input("to");
  const output = input("export-path");
  const file = input("open-path");
  const dates = () => ({ ...(from.value && { from: from.value }), ...(to.value && { to: to.value }) });
  let revision: number | undefined;

  function resetPreview(): void {
    detail.replaceChildren();
    field("save").hidden = true;
    const error = !validCapabilityDates(dates()) ? "Use a valid date range with the start on or before the end."
      : matching().length > capabilityExampleLimit ? `Narrow the filter to ${capabilityExampleLimit} examples or fewer to preview a map.` : "";
    field("status").textContent = error;
    button("preview").disabled = !!error;
  }
  function invalidate(): void {
    resetPreview();
    path.replaceChildren();
  }
  from.oninput = to.oninput = invalidate;
  const request = () => ({ instance, dates: dates(), filter: filter.value.trim(), indexes: matching().filter(index => selected.has(index)) });
  button("preview").onclick = () => {
    resetPreview();
    if (revision !== undefined && !button("preview").disabled) {send({ type: "capability-preview", revision, ...request() });}
  };
  output.oninput = () => {button("export").disabled = !output.value.trim();};
  button("export").onclick = () => {
    if (revision !== undefined && !field("save").hidden) {
      send({ type: "capability-export", revision, ...request(), path: output.value.trim() });
    }
  };
  button("open").onclick = () => {
    reader.hidden = !reader.hidden;
    button("open").setAttribute("aria-expanded", String(!reader.hidden));
  };
  file.oninput = () => {reopened.replaceChildren(); button("read").disabled = !file.value.trim();};
  button("read").disabled = true;
  button("read").onclick = () => {
    const index = folder();
    reopened.replaceChildren();
    if (index !== undefined) {send({ type: "capability-reopen", instance, folder: index, path: file.value.trim() });}
  };
  return {
    resetPreview, invalidate,
    setBusy(busy: boolean) {
      reader.inert = busy;
      button("open").disabled = busy || folder() === undefined;
    },
    changeFolder() {
      reader.hidden = true;
      button("open").setAttribute("aria-expanded", "false");
      button("open").disabled = false;
      file.value = "";
      button("read").disabled = true;
      reopened.replaceChildren();
    },
    setReview(result?: Results) {
      revision = result?.capability ? result.revision : undefined;
      pin.replaceChildren();
      pin.hidden = field("options").hidden = !result?.capability;
      if (result?.capability) {
        context(pin, result.capability);
        filter.maxLength = capabilityFilterLimit;
      } else {filter.removeAttribute("maxlength");}
      output.value = from.value = to.value = "";
      invalidate();
    },
    addInspect(parent: HTMLElement, index: number) {
      const inspect = element(parent, "button", "Inspect path");
      inspect.dataset["capabilityInspect"] = String(index);
      inspect.onclick = () => {
        path.replaceChildren();
        if (revision !== undefined && validCapabilityDates(dates())) {
          send({ type: "capability-inspect", instance, revision, index, dates: dates() });
        }
      };
    },
    show(reply: Reply) {
      if (reply.type === "capability-reopened") {
        if (folder() !== reply.folder) {return;}
        reopened.textContent = reply.message ?? "";
        if (reply.snapshot) {offline(reopened, reply.snapshot);}
        return;
      }
      if (reply.revision !== revision) {return;}
      if (reply.type === "capability-path") {
        path.textContent = reply.message ?? "";
        const first = reply.path?.nodes[0];
        if (reply.path && first) {
          paths(path, reply.path, first.id, node => send({ type: "capability-source", instance, revision: reply.revision, index: reply.index, node }));
        }
      } else {
        field("status").textContent = reply.message ?? "";
        if (reply.type === "capability-preview") {
          detail.replaceChildren();
          field("save").hidden = !reply.preview;
          if (reply.preview) {summary(detail, reply.preview);}
          button("export").disabled = !output.value.trim();
        }
      }
    },
  };
}
