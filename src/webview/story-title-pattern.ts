import type { StoryAction, StoryPatternView, StoryView } from "./story-protocol";

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

interface MatchRow {
  label: HTMLElement;
  notice: HTMLElement;
  input?: HTMLInputElement;
}

export function installStoryTitlePattern(post: (action: StoryAction) => void): (view: StoryView) => void {
  const section = element("title-pattern-editor");
  const input = element<HTMLInputElement>("title-pattern");
  const suggest = element<HTMLButtonElement>("suggest-pattern");
  const preview = element<HTMLButtonElement>("preview-pattern");
  const apply = element<HTMLButtonElement>("apply-pattern");
  const reset = element<HTMLButtonElement>("reset-pattern");
  const list = element("pattern-preview");
  const rows = new Map<number, MatchRow>();
  let model: StoryPatternView | undefined;
  let key = "";
  let busy = false;
  let edits = 0;
  let serial = 0;
  let pending: { request: number; edits: number } | undefined;

  const updateControls = (): void => {
    const editable = !!model?.canPreview && !busy;
    input.disabled = suggest.disabled = preview.disabled = !editable;
    reset.disabled = busy || !model?.saved;
    const previewMatchesInput = model?.pattern === input.value && model.preview?.rows.every(row =>
      row.manualId === undefined || rows.get(row.line)?.input?.value === row.manualId);
    apply.disabled = !editable || !!pending || !model?.preview?.canApply || !previewMatchesInput;
  };

  const request = (type: "patternSuggest" | "patternPreview"): void => {
    if (!model) {return;}
    pending = { request: ++serial, edits };
    updateControls();
    post({ type, key, sourceRevision: model.sourceRevision, pattern: input.value, request: pending.request });
  };
  suggest.onclick = () => request("patternSuggest");
  preview.onclick = () => request("patternPreview");
  reset.onclick = () => {if (model) {post({ type: "patternReset", key, sourceRevision: model.sourceRevision });}};
  apply.onclick = () => {if (model?.preview) {post({ type: "patternApply", key, sourceRevision: model.sourceRevision, preview: model.preview.revision });}};
  input.oninput = () => {edits++; updateControls();};
  input.onkeydown = event => {if (event.key === "Enter") {preview.click();}};

  return view => {
    const next = view.view === "detail" && !view.form ? view.titlePattern : undefined;
    const sameSource = next && next.sourceRevision === model?.sourceRevision;
    const previousPreview = sameSource ? model?.preview?.revision : undefined;
    model = next;
    key = view.view === "detail" ? view.story.key : "";
    busy = view.busy;
    section.hidden = !next;
    if (!sameSource) {
      pending = undefined;
      input.value = next?.pattern ?? "";
    } else if (pending && pending.request === next.request) {
      if (pending.edits === edits) {input.value = next.pattern;}
      pending = undefined;
    }
    element("pattern-scope").textContent = next?.scope ?? "";
    element("pattern-notice").textContent = next?.notice ?? "";
    const matches = next?.preview?.rows ?? [];
    list.hidden = !matches.length;
    if (!sameSource || previousPreview !== next?.preview?.revision) {
      list.replaceChildren();
      rows.clear();
    }
    for (const row of matches) {
      let rendered = rows.get(row.line);
      if (!rendered) {
        const item = document.createElement("li");
        const label = document.createElement("strong");
        const source = document.createElement("code");
        const notice = document.createElement("small");
        source.textContent = row.source;
        item.append(label, source, notice);
        list.append(item);
        rendered = { label, notice };
        if (row.manualId !== undefined) {
          const field = document.createElement("input");
          field.type = "text";
          field.maxLength = 51;
          field.value = row.manualId;
          field.setAttribute("aria-label", `Stable ID for ${row.title}`);
          field.placeholder = "Stable ID, e.g. AC-CARD";
          field.oninput = () => {
            updateControls();
            if (model?.preview) {post({ type: "patternAssign", key, sourceRevision: model.sourceRevision,
              preview: model.preview.revision, line: row.line, id: field.value });}
          };
          item.append(field);
          rendered.input = field;
        }
        rows.set(row.line, rendered);
      }
      rendered.label.textContent = row.normalizedId ? `${row.normalizedId} · ${row.title}` : row.title;
      rendered.notice.textContent = row.notice ?? "";
      if (rendered.input) {rendered.input.disabled = busy;}
    }
    updateControls();
  };
}
