import { criterionLabel, type StoryLinkAction, type StoryLinkForm, type StoryView } from "./story-protocol";

export function installStoryLinkForm(post: (action: StoryLinkAction) => void): (view: StoryView) => void {
  const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const form = element<HTMLFormElement>("link-form");
  const fields = {
    key: element<HTMLInputElement>("link-key"),
    query: element<HTMLInputElement>("link-query"),
    localId: element<HTMLInputElement>("link-local-id"),
  };
  const scope = element<HTMLSelectElement>("link-scope");
  const criteria = element("link-criteria");
  const previous = element<HTMLButtonElement>("link-previous");
  const next = element<HTMLButtonElement>("link-next");
  const load = element<HTMLButtonElement>("link-load");
  const cancel = element<HTMLButtonElement>("link-cancel");
  const save = element<HTMLButtonElement>("link-save");
  const preview = element("link-preview-section");
  let current: StoryLinkForm | undefined;
  let revision: number | undefined;
  let busy = false;
  let waiting: "jira" | "save" | undefined;
  let expectedPreview = 0;
  const pendingFields = new Map<keyof typeof fields, number>();

  function fresh(): boolean {
    return current !== undefined && current.preview >= expectedPreview;
  }

  function updateControls(): void {
    if (!current) {return;}
    const locked = busy || current.saving || waiting !== undefined;
    const pending = locked || !fresh();
    fields.key.disabled = locked;
    fields.query.disabled = locked;
    fields.localId.disabled = locked || current.preview < (pendingFields.get("key") ?? 0);
    for (const check of criteria.querySelectorAll<HTMLInputElement>("input")) {check.disabled = pending;}
    scope.disabled = pending || current.scopes.length === 0;
    previous.disabled = pending || current.page <= 1;
    next.disabled = pending || current.page >= current.pages;
    load.disabled = pending;
    cancel.disabled = current.saving || waiting === "save";
    save.disabled = pending || current.tags.length === 0 || !!current.error;
    preview.hidden = !fresh() || current.tags.length === 0;
  }

  // A render can acknowledge an earlier edit while a newer keystroke is still in transit.
  function change(action: StoryLinkAction, field?: keyof typeof fields): void {
    if (!current) {return;}
    expectedPreview = Math.max(expectedPreview, current.preview) + 1;
    if (field) {pendingFields.set(field, expectedPreview);}
    updateControls();
    post(action);
  }

  function showText(id: string, value: string): void {
    const node = element(id);
    node.hidden = !value;
    if (node.textContent !== value) {node.textContent = value;}
  }

  for (const field of ["key", "query", "localId"] as const) {
    const input = fields[field];
    input.addEventListener("input", () => {
      if (!input.disabled && !input.readOnly) {change({ type: "linkField", field, value: input.value }, field);}
    });
  }
  scope.addEventListener("change", () => {
    if (!scope.disabled && scope.value) {change({ type: "linkScope", id: Number(scope.value) });}
  });
  previous.addEventListener("click", () => {
    if (current) {change({ type: "linkPage", page: current.page - 1 });}
  });
  next.addEventListener("click", () => {
    if (current) {change({ type: "linkPage", page: current.page + 1 });}
  });
  load.addEventListener("click", () => {
    if (!current?.jira) {return;}
    waiting = "jira";
    change({ type: "linkLoad" });
  });
  cancel.addEventListener("click", () => post({ type: "linkCancel" }));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (save.disabled || !current) {return;}
    waiting = "save";
    updateControls();
    post({ type: "linkSave", preview: current.preview });
  });
  document.addEventListener("keydown", (event) => {
    if (current && !cancel.disabled && event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      post({ type: "linkCancel" });
    }
  });

  return (view): void => {
    const model = view.form;
    form.hidden = !model;
    if (!model) {
      if (current) {
        for (const field of Object.values(fields)) {field.value = "";}
        scope.replaceChildren();
        criteria.replaceChildren();
        element("link-stories").replaceChildren();
        element("link-preview").replaceChildren();
        showText("link-target", "");
        showText("link-hint", "");
        showText("link-error", "");
      }
      current = undefined;
      return;
    }
    const opening = current === undefined || revision !== view.revision;
    if (opening) {
      pendingFields.clear();
      expectedPreview = model.preview;
      waiting = undefined;
    }
    revision = view.revision;
    current = model;
    busy = view.busy;
    if (model.error) {expectedPreview = model.preview;}
    if (!busy && (waiting === "save" || (waiting === "jira" && fresh()))) {waiting = undefined;}

    const heading = element("link-heading");
    heading.textContent = model.mode === "story" ? "Link to story" : "Link to acceptance criterion";
    fields.key.readOnly = model.fixedStory;
    if (model.fixedStory) {fields.key.removeAttribute("list");}
    else {fields.key.setAttribute("list", "link-stories");}
    for (const field of ["key", "query", "localId"] as const) {
      if (model.preview < (pendingFields.get(field) ?? 0)) {continue;}
      if (fields[field].value !== model[field]) {fields[field].value = model[field];}
      pendingFields.delete(field);
    }
    const suggestions = element<HTMLDataListElement>("link-stories");
    if (model.stories.length !== suggestions.options.length ||
        model.stories.some((key, index) => key !== suggestions.options[index]?.value)) {
      suggestions.replaceChildren(...model.stories.map((key) => new Option(key, key)));
    }
    const placeholder = new Option(model.scopes.length ? "Choose a scenario or Examples block" : "No matching scenarios or Examples blocks", "");
    placeholder.disabled = true;
    scope.replaceChildren(placeholder, ...model.scopes.map((row) => new Option(
      [row.label, row.description, row.detail].filter(Boolean).join(" · "), String(row.id),
    )));
    scope.value = model.scopes.some((row) => row.id === model.scopeId) ? String(model.scopeId) : "";
    showText("link-target", model.target);
    element("link-pager").hidden = model.pages <= 1;
    showText("link-range", `Page ${model.page} of ${model.pages}`);

    const criterionMode = model.mode === "criterion";
    element("link-criterion-fields").hidden = !criterionMode;
    element("link-local-field").hidden = !(criterionMode && model.local);
    load.hidden = !(criterionMode && model.jira);
    const active = document.activeElement;
    const focusedCheck = active instanceof HTMLInputElement && criteria.contains(active) ? active.value : undefined;
    criteria.replaceChildren(...model.criteria.map(criterion => {
      const { id } = criterion;
      const check = document.createElement("input");
      check.type = "checkbox";
      check.value = id;
      check.checked = model.selected.includes(id);
      check.addEventListener("change", () => change({ type: "linkCheck", id, checked: check.checked }));
      const row = document.createElement("label");
      row.append(check, criterionLabel(criterion));
      return row;
    }));
    const progress = model.saving ? "Saving link…" : busy ? view.notice : "";
    showText("link-hint", progress || model.hint);
    showText("link-error", model.error);
    element("link-preview").replaceChildren(...model.tags.map((tag) => {
      const item = document.createElement("li");
      const code = document.createElement("code");
      code.textContent = tag;
      item.append(code);
      return item;
    }));
    updateControls();
    if (opening) {
      (busy ? heading : model.fixedStory ? fields.query : fields.key).focus();
    } else if (focusedCheck !== undefined) {
      for (const check of criteria.querySelectorAll<HTMLInputElement>("input")) {
        if (check.value === focusedCheck) {check.focus(); break;}
      }
    }
  };
}
