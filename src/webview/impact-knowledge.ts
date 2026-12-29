import type { CapabilityAction } from "./impact-capability-protocol";
import { element } from "./impact-evidence-section";
import { validKnowledgeRelation, validKnowledgeRule, validKnowledgeScope, validKnowledgeTerm, validKnowledgeText,
  type KnowledgeAction, type KnowledgeEvidence, type KnowledgeScope, type KnowledgeView } from "./impact-knowledge-protocol";

type Payload = KnowledgeAction extends infer Action ? Action extends KnowledgeAction
  ? Omit<Action, "instance" | "folder" | "scope"> : never : never;
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(`impact-knowledge-${id}`) as T;

const originLabels = { requirement: "Requirement wording", "confirmed-defect": "Confirmed defect", rerun: "Saved rerun",
  "reviewer-correction": "Reviewer correction" } as const;

function showEvidence(parent: HTMLElement, kind: "supporting" | "conflicting", uses: readonly KnowledgeEvidence[]): void {
  const section = element(parent, "section");
  section.dataset["knowledgeEvidence"] = kind;
  element(section, "h4", kind === "supporting" ? "Supporting examples" : "Conflicting examples");
  if (!uses.length) {element(section, "p", "None recorded."); return;}
  const list = element(section, "ul");
  for (const { origin, reference, text } of uses) {
    const item = element(list, "li", `${originLabels[origin]} · ${reference}: ${text}`);
    item.dataset["origin"] = origin;
  }
}

export function mountImpactKnowledge(instance: string, folder: () => number | undefined,
  send: (action: KnowledgeAction | Extract<CapabilityAction, { type: "capability-explore" }>) => void, changed: () => void) {
  const panel = document.getElementById("impact-knowledge") as HTMLElement;
  const toggle = document.getElementById("impact-team-knowledge") as HTMLButtonElement;
  const use = byId<HTMLInputElement>("use");
  const input = (id: string) => byId<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id).value.trim();
  const proposal = byId("proposals");
  const history = byId("versions");
  const status = byId("status");
  const decision = byId("decision");
  let active: KnowledgeView | undefined;
  let busy = false;
  const scope = (): KnowledgeScope | undefined => {
    const candidate = { project: input("project").toUpperCase(), domain: input("domain").toLowerCase() };
    return validKnowledgeScope(candidate) ? candidate : undefined;
  };
  const terms = () => ({ term: input("term").normalize("NFKC").toLowerCase(), alternative: input("alternative").normalize("NFKC").toLowerCase() });
  const rule = () => ({ capability: input("capability"), criterion: input("criterion"), wording: input("rule") });
  const controls = (): void => {
    const ready = !busy && !!scope() && folder() !== undefined;
    const { term, alternative } = terms();
    byId<HTMLButtonElement>("load").disabled = !ready;
    byId<HTMLButtonElement>("review").disabled = !ready || !validKnowledgeTerm(term) || !validKnowledgeTerm(alternative) || term === alternative;
    byId<HTMLButtonElement>("approve-rule").disabled = !ready || !validKnowledgeRule(rule());
    byId<HTMLButtonElement>("add-correction").disabled = !ready || !active?.proposal || !validKnowledgeText(input("correction"), 512);
    byId<HTMLButtonElement>("approve").disabled = !ready || !active?.proposal?.eligible || !validKnowledgeRelation(input("relationship"));
    use.disabled = !ready;
  };
  const request = (payload: Payload): void => {
    const selected = scope();
    const index = folder();
    if (selected && index !== undefined && !busy) {send({ ...payload, instance, scope: selected, folder: index });}
  };

  function render(view: KnowledgeView): void {
    active = view;
    status.textContent = view.message ?? (view.version ? `Approved version ${view.version}` : "No approved knowledge for this scope.");
    proposal.replaceChildren();
    decision.hidden = !view.proposal;
    if (view.proposal) {
      const { term, alternative, supporting, conflicting, eligible } = view.proposal;
      const pair = element(proposal, "section");
      pair.dataset["term"] = term;
      pair.dataset["alternative"] = alternative;
      element(pair, "h3", `${view.scope.project} · ${view.scope.domain} · ${term} and ${alternative}`);
      showEvidence(pair, "supporting", supporting);
      showEvidence(pair, "conflicting", conflicting);
      if (!eligible) {element(pair, "p", "Record repeated uses of both terms to review a shared decision.");}
    }
    history.replaceChildren();
    if (view.versions.length) {
      element(history, "h3", "Approved versions");
      for (const version of [...view.versions].reverse().concat(0)) {
        if (version === view.version) {element(history, "p", `Version ${version} · current`); continue;}
        const rollback = element(history, "button", version ? `Rollback to version ${version}` : "Restore empty knowledge") as HTMLButtonElement;
        rollback.type = "button";
        rollback.dataset["knowledgeRollback"] = String(version);
        rollback.onclick = () => request({ type: "knowledge-rollback", version });
      }
    }
    if (view.glossary.length) {
      element(history, "h3", "Approved glossary");
      for (const { term, alternative, relation } of view.glossary) {element(history, "p", `${term} · ${alternative} · ${relation}`);}
    }
    if (view.rules.length) {
      element(history, "h3", "Approved business rules");
      const search = element(element(history, "label", "Find a capability, story or criterion "), "input");
      search.id = "impact-knowledge-search";
      search.type = "search";
      const rules = element(history, "div");
      search.oninput = () => {
        const term = search.value.trim().toLowerCase();
        rules.querySelectorAll("p").forEach(row => {row.hidden = !row.textContent.toLowerCase().includes(term);});
      };
      for (const { capability, criterion, wording } of view.rules) {
        const row = element(rules, "p", `${capability} · ${criterion} · ${wording}`);
        row.dataset["knowledgeRule"] = criterion;
        const explore = element(row, "button", "Explore tests");
        explore.dataset["knowledgeExplore"] = criterion;
        explore.onclick = () => {
          const index = folder();
          if (index !== undefined && !busy) {
            send({ type: "capability-explore", instance, folder: index, scope: view.scope, criterion, version: view.version });
          }
        };
      }
    }
    controls();
  }

  const reset = (): void => {
    active = undefined;
    status.textContent = "";
    proposal.replaceChildren();
    history.replaceChildren();
    decision.hidden = true;
    controls();
  };
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    controls();
  };
  panel.addEventListener("input", event => {
    if (event.target === byId("project") || event.target === byId("domain")) {
      reset();
      if (use.checked) {changed();}
    } else if (event.target === byId("term") || event.target === byId("alternative")) {
      active = undefined;
      proposal.replaceChildren();
      decision.hidden = true;
    }
    controls();
  });
  use.onchange = changed;
  byId("load").onclick = () => request({ type: "knowledge-load" });
  byId("review").onclick = () => {
    byId<HTMLSelectElement>("relationship").value = "";
    const value = input("history");
    request({ type: "knowledge-review", ...terms(), ...(value && { history: value }) });
  };
  byId("add-correction").onclick = () => {
    request({ type: "knowledge-correction", text: input("correction") });
    byId<HTMLInputElement>("correction").value = "";
  };
  byId("approve").onclick = () => {
    const relation = input("relationship");
    if (validKnowledgeRelation(relation)) {request({ type: "knowledge-approve", relation });}
  };
  byId("approve-rule").onclick = () => request({ type: "knowledge-rule", ...rule() });
  controls();
  return {
    searchScope: () => (use.checked ? scope() : undefined),
    changeFolder() {
      use.checked = false;
      for (const id of ["project", "domain", "term", "alternative", "history", "correction", "relationship", "capability", "criterion", "rule"]) {
        byId<HTMLInputElement>(id).value = "";
      }
      reset();
    },
    setBusy(value: boolean) {busy = value; panel.inert = value; toggle.disabled = value; controls();},
    show(index: number, view: KnowledgeView) {
      const selected = scope();
      if (folder() === index && selected?.project === view.scope.project && selected.domain === view.scope.domain) {render(view);}
    },
  };
}
