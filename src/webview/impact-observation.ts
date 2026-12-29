import { element } from "./impact-evidence-section";
import { validObservationOrigin, type ObservationAction, type ObservationLibrary, type PortableObservation,
  type ReviewedObservation } from "./impact-observation-protocol";

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const pageSize = 40;

function variant(parent: HTMLElement, { origin, originId, runId, revision, graphFingerprint, environment, incomplete, attempt }: PortableObservation): void {
  const content = element(parent, "div");
  content.dataset["observationOrigin"] = origin;
  content.dataset["observationRevision"] = revision;
  content.dataset["observationProject"] = attempt.projectId;
  content.dataset["observationAttempt"] = String(attempt.attempt);
  element(content, "p", `${attempt.file}:${attempt.line} · Project ${attempt.project || "Default project"} (${attempt.projectId || "default ID"})`);
  element(content, "p", `Attempt ${attempt.attempt} · Repetition ${attempt.repetition} · Invocation ${attempt.invocation} · ${attempt.status}`);
  const projectEnvironment = attempt.environment ? ` · Project environment ${attempt.environment}` : "";
  element(content, "p", `Origin ${origin} (${originId}) · Run ${runId} · Environment ${environment} (run label)${projectEnvironment}`);
  element(content, "p", `Revision ${revision} · Graph ${graphFingerprint}`);
  if (incomplete || attempt.truncated) {element(content, "p", "Some observations are unknown.");}
  if (!attempt.locations.length) {element(content, "p", "Reached locations and assertions are unknown."); return;}
  const list = element(content, "ul");
  for (const location of attempt.locations) {
    const label = location.kind === "assertion" ? `Assertion · ${location.outcome}` :
      location.kind === "bdd-step" ? "BDD step" : "Test step";
    element(list, "li", `${location.file}:${location.line} · ${label}`);
  }
}

function showObservation(parent: HTMLElement, observation: ReviewedObservation): void {
  const row = element(parent, "article");
  row.dataset["observationState"] = observation.state;
  if (observation.state === "conflict") {element(row, "h4", "Conflicting observations quarantined");}
  for (const candidate of observation.variants) {variant(row, candidate);}
}

function addField(parent: HTMLElement, id: string, caption: string, limit: number): HTMLInputElement {
  const label = element(parent, "label", caption);
  const input = element(label, "input") as HTMLInputElement;
  input.type = "text";
  input.id = id;
  input.maxLength = limit;
  return input;
}

export function mountImpactObservations(instance: string, folder: () => number | undefined, send: (action: ObservationAction) => void) {
  const toggle = byId<HTMLButtonElement>("impact-observation-history");
  const section = byId("impact-observation-library");
  const list = byId("impact-observation-review");
  const path = byId<HTMLInputElement>("impact-observation-import-path");
  const importButton = byId<HTMLButtonElement>("impact-observation-import");
  const status = byId("impact-observation-status");
  let exportControl: { button: HTMLButtonElement; origin: HTMLInputElement; path: HTMLInputElement } | undefined;
  let library: ObservationLibrary | undefined;
  let page = 0;
  let busy = false;

  const controls = (): void => {
    toggle.disabled = busy || folder() === undefined;
    importButton.disabled = toggle.disabled || path.value.trim() === "";
    if (exportControl) {
      exportControl.button.disabled = busy || !validObservationOrigin(exportControl.origin.value.trim()) || exportControl.path.value.trim() === "";
    }
  };

  function render(): void {
    list.replaceChildren();
    if (!library) {return;}
    element(list, "p", "Imported observations are unverified. Conflicting variants stay outside accepted evidence.");
    const counts = { accepted: "Accepted", conflicts: "Conflicting identities", variants: "Quarantined variants" } as const;
    for (const name of Object.keys(counts) as (keyof typeof counts)[]) {
      const row = element(list, "p", `${counts[name]} ${library[name]}`);
      row.dataset["observationCount"] = name;
      row.dataset["value"] = String(library[name]);
    }
    const start = page * pageSize;
    let offset = 0;
    for (const { branch, observations } of library.branches) {
      const visible = observations.slice(Math.max(0, start - offset), Math.max(0, start + pageSize - offset));
      offset += observations.length;
      if (!visible.length) {continue;}
      const group = element(list, "section");
      group.dataset["observationBranch"] = branch;
      element(group, "h3", `Branch ${branch}`);
      for (const observation of visible) {showObservation(group, observation);}
    }
    if (offset > pageSize) {
      const previous = element(list, "button", "Previous observations") as HTMLButtonElement;
      const next = element(list, "button", "Next observations") as HTMLButtonElement;
      previous.disabled = page === 0;
      next.disabled = start + pageSize >= offset;
      previous.onclick = () => {page--; render();};
      next.onclick = () => {page++; render();};
    }
  }

  toggle.onclick = () => {
    const index = folder();
    if (index === undefined || busy) {return;}
    section.hidden = !section.hidden;
    toggle.setAttribute("aria-expanded", String(!section.hidden));
    if (!section.hidden) {send({ type: "observation-history", instance, folder: index });}
  };
  path.oninput = controls;
  importButton.onclick = () => {
    const index = folder();
    if (index !== undefined && !importButton.disabled) {send({ type: "observation-import", instance, folder: index, path: path.value.trim() });}
  };
  controls();
  return {
    setBusy(value: boolean) {busy = value; section.inert = value; controls();},
    changeFolder() {
      path.value = "";
      status.textContent = "";
      section.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      library = undefined;
      render();
      controls();
    },
    show(index: number, updated?: ObservationLibrary, message?: string, clear?: true) {
      if (folder() !== index || section.hidden) {return;}
      status.textContent = message ?? "";
      if (updated || clear) {library = updated; page = 0; render();}
    },
    showExportMessage(message: string) {status.textContent = message;},
    attachExport(parent: HTMLElement, run?: { readonly id: string; readonly branch: string | null; readonly attempts: number }) {
      exportControl = undefined;
      if (!run?.branch || !run.attempts) {return;}
      const container = element(parent, "div");
      const origin = addField(container, "impact-observation-origin", "Observation origin", 80);
      const path = addField(container, "impact-observation-export-path", "New workspace-relative JSON file", 512);
      const button = element(container, "button", "Export runtime observations") as HTMLButtonElement;
      button.id = "impact-observation-export";
      button.type = "button";
      exportControl = { origin, path, button };
      origin.oninput = path.oninput = controls;
      button.onclick = () => {
        if (!button.disabled) {send({ type: "observation-export", instance, id: run.id, origin: origin.value.trim(), path: path.value.trim() });}
      };
      controls();
    },
  };
}
