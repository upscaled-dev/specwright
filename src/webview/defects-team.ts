import type { DefectCase, DefectsClientMessage, DefectsHostMessage, TrackedDefect, TrackingState } from "./defects-protocol";

type TrackedDetail = Extract<DefectsHostMessage, { type: "trackedDetail" }>;
type Associated = Extract<DefectsHostMessage, { type: "associated" }>;
type Target = Pick<Associated, "runId" | "failureId">;
type Row = (name: string, metadata: string, selected: boolean, action: () => void) => HTMLButtonElement;

const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function text(id: string, value: string): void {element(id).textContent = value;}

function item(tag: string, value: string): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function options(select: HTMLSelectElement, entries: readonly string[]): void {
  const previous = select.value;
  select.options.length = 1;
  for (const value of [...new Set(entries)].filter(Boolean).sort()) {select.add(new Option(value, value));}
  if ([...select.options].some(({ value }) => value === previous)) {select.value = previous;}
}

export class DefectsTeamView {
  private state: TrackingState | undefined;
  private tab: "failed" | "tracked" = "failed";
  private selected: string | undefined;
  private detail: TrackedDetail | undefined;
  private associated: Associated | undefined;
  private choice: string | undefined;
  private locked = false;
  private readonly search = element<HTMLInputElement>("tracked-search");
  private readonly project = element<HTMLSelectElement>("tracked-project");
  private readonly status = element<HTMLSelectElement>("tracked-status");
  private readonly owner = element<HTMLSelectElement>("tracked-owner");

  constructor(
    private readonly post: (message: DefectsClientMessage) => void,
    private readonly row: Row,
    private readonly focus: (target: Target) => void,
    private readonly changed: () => void,
  ) {
    for (const tab of ["failed", "tracked"] as const) {
      element(`${tab}-tab`).addEventListener("click", () => {
        this.showTab(tab);
        this.post({ type: "trackingTab", tab });
      });
    }
    this.search.addEventListener("input", () => this.drawList());
    for (const filter of [this.project, this.status, this.owner]) {filter.addEventListener("change", () => this.drawList());}
    element("tracked-refresh").addEventListener("click", () => this.post({ type: "trackingRefresh" }));
    element("tracked-review").addEventListener("click", () => {
      if (this.detail?.local) {this.focus(this.detail.local);}
    });
    element("tracked-open").addEventListener("click", () => this.issueAction("openTrackedIssue"));
    element("tracked-transition").addEventListener("click", () => this.issueAction("transitionIssue"));
    element("clear-associated").addEventListener("click", () => {this.clearChoice(); this.changed();});
  }

  public get epoch(): number | undefined {return this.state?.epoch;}
  public get suite(): string | undefined {return this.state?.suite;}
  public get writable(): boolean {return !this.state || this.state.health === "ready";}
  public get issue(): string | undefined {return this.choice;}

  public connect(state: TrackingState | undefined, invalid: boolean): void {
    if (state?.epoch !== this.state?.epoch || state?.health === "denied") {
      this.resetFailure();
      this.detail = undefined;
      this.selected = undefined;
    }
    this.state = state;
    element("defects-tabs").hidden = !state;
    element("tracking-config").hidden = !invalid;
    if (!state) {this.showTab("failed"); return;}
    options(this.project, state.projects);
    options(this.status, state.issues.map(({ status }) => status));
    options(this.owner, state.issues.map(({ assignee }) => assignee));
    text("tracked-sync", state.syncedAt ? `Last sync ${time.format(state.syncedAt)}` : "Waiting for first sync");
    const notices: Record<TrackingState["health"], string> = {
      ready: state.incomplete ? "Jira returned an incomplete list. Refine your project scope and refresh." : "",
      disconnected: "Connect Jira Cloud to see tracked defects.",
      loading: "Refreshing tracked defects…",
      offline: "Jira is unavailable. Showing the last confirmed results. Jira changes are disabled.",
      denied: "Jira denied access. Check your credentials and project permissions.",
      unavailable: "Tracking is unavailable. Check Jira access and refresh.",
    };
    text("tracked-notice", notices[state.health]);
    if (state.health !== "ready") {this.detail = undefined;}
    if (this.tab === "tracked") {this.drawList();}
    this.drawAssociated();
  }

  public showTab(tab: "failed" | "tracked"): void {
    this.tab = tab === "tracked" && this.state ? "tracked" : "failed";
    element("failed-view").hidden = this.tab !== "failed";
    element("tracked-view").hidden = this.tab !== "tracked";
    for (const id of ["search", "run-status", "date-range", "filters", "copy", "export", "submit"]) {
      element(id).hidden = this.tab === "tracked";
    }
    element("failed-tab").setAttribute("aria-pressed", String(this.tab === "failed"));
    element("tracked-tab").setAttribute("aria-pressed", String(this.tab === "tracked"));
    if (this.tab === "tracked") {this.drawList();}
  }

  public controls(locked: boolean): void {
    this.locked = locked;
    element<HTMLButtonElement>("tracked-refresh").disabled = this.state?.health === "loading" || this.state?.health === "disconnected";
    element<HTMLButtonElement>("tracked-transition").disabled = !this.writable || this.locked;
    element<HTMLButtonElement>("clear-associated").disabled = locked;
    for (const button of document.querySelectorAll<HTMLButtonElement>("#associated-list button")) {
      button.disabled = !this.writable || this.locked;
    }
  }

  public showDetail(message: TrackedDetail): void {
    if (message.epoch !== this.epoch || message.id !== this.selected || !this.state?.issues.some(({ id }) => id === message.id)) {return;}
    this.detail = message;
    this.drawDetail(message.issue, message);
  }

  public resetFailure(): void {
    this.associated = undefined;
    this.choice = undefined;
    this.drawAssociated();
  }

  public clearChoice(): void {
    this.choice = undefined;
    this.drawAssociated();
  }

  public showAssociated(message: Associated, selection: Target | undefined): void {
    if (message.epoch !== this.epoch || message.runId !== selection?.runId || message.failureId !== selection.failureId) {return;}
    this.associated = message;
    this.drawAssociated();
  }

  private caseLabel(identity: DefectCase): string {
    const name = this.state?.caseNames?.find((entry) =>
      entry.identity.id === identity.id && entry.identity.example === identity.example)?.name;
    return [name ?? `Unmapped case ${identity.id}`, identity.example].filter(Boolean).join(" / ");
  }

  private drawList(): void {
    const query = this.search.value.trim().toLowerCase();
    const issues = (this.state?.issues ?? []).filter((issue) =>
      (!this.project.value || issue.project === this.project.value) &&
      (!this.status.value || issue.status === this.status.value) &&
      (!this.owner.value || issue.assignee === this.owner.value) &&
      [issue.key, issue.title, ...issue.cases.map((identity) => this.caseLabel(identity)), ...issue.cases.map(({ id }) => id)]
        .some((value) => value.toLowerCase().includes(query)));
    const selected = issues.find(({ id }) => id === this.selected) ?? issues[0];
    const changed = this.selected !== selected?.id;
    this.selected = selected?.id;
    if (changed) {this.detail = undefined;}
    element("tracked-list").replaceChildren(...issues.map((issue) => this.row(
      `${issue.key} · ${issue.title}`,
      [issue.status, issue.assignee || "Unassigned", issue.updated && timeOf(issue.updated)].filter(Boolean).join(" · "),
      issue.id === this.selected, () => {this.selected = issue.id; this.detail = undefined; this.drawList(); this.issueAction("trackedIssue");},
    )));
    text("tracked-count", issues.length ? `${issues.length} of ${this.state?.issues.length} tracked defects` : "No defects match this view.");
    this.drawDetail(this.detail?.issue ?? selected, this.detail);
    if (changed && selected) {this.issueAction("trackedIssue");}
  }

  private drawDetail(issue: TrackedDefect | undefined, detail: TrackedDetail | undefined): void {
    element("tracked-empty").hidden = Boolean(issue);
    element("tracked-detail").hidden = !issue;
    if (!issue) {
      for (const id of ["tracked-open", "tracked-title", "tracked-issue-status", "tracked-local", "tracked-activity-notice"]) {text(id, "");}
      for (const id of ["tracked-metadata", "tracked-cases", "tracked-activity"]) {element(id).replaceChildren();}
      return;
    }
    text("tracked-open", issue.key);
    text("tracked-title", issue.title);
    text("tracked-issue-status", issue.status);
    const metadata: readonly (readonly [string, string])[] = [
      ["Assignee", issue.assignee || "Unassigned"], ["Priority", issue.priority || "None"],
      ["Resolution", issue.resolution || "Unresolved"], ["Reported by", issue.reporter || "Unknown"],
    ];
    element("tracked-metadata").replaceChildren(...metadata.flatMap(([label, value]) => [item("dt", label), item("dd", value)]));
    const exactCases = new Set(issue.cases.filter(({ example }) => example !== undefined).map(({ id }) => id));
    const cases = issue.cases.filter(({ id, example }) => example !== undefined || !exactCases.has(id));
    element("tracked-cases").replaceChildren(...cases.map((identity) => item("li", this.caseLabel(identity))));
    text("tracked-local", detail?.local ? `Failed in ${detail.local.name}` : "No matching local failure.");
    element("tracked-review").hidden = !detail?.local;
    text("tracked-activity-notice", detail?.notice ?? (detail?.activity?.length === 0 ? "No Jira activity was returned." : ""));
    element("tracked-activity").replaceChildren(...(detail?.activity ?? []).map((event) =>
      item("li", [event.author, event.text, event.at && timeOf(event.at)].filter(Boolean).join(" · "))));
  }

  private issueAction(type: "trackedIssue" | "openTrackedIssue" | "transitionIssue"): void {
    if (this.selected && this.epoch) {this.post({ type, id: this.selected, epoch: this.epoch });}
  }

  private drawAssociated(): void {
    element("associated-defects").hidden = !this.state || !this.associated;
    const issues = this.associated?.issues ?? [];
    if (!issues.some(({ key }) => key === this.choice)) {this.choice = undefined;}
    text("associated-notice", this.associated?.notice ?? "");
    element("clear-associated").hidden = !this.choice;
    element("associated-list").replaceChildren(...issues.map((issue) => this.row(
      `${issue.key} · ${issue.title}`, [issue.status, issue.reporter && `Reported by ${issue.reporter}`].filter(Boolean).join(" · "),
      issue.key === this.choice, () => {this.choice = issue.key; this.drawAssociated(); this.changed();},
    )));
    this.controls(this.locked);
  }
}

function timeOf(value: string): string {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? time.format(timestamp) : "";
}
