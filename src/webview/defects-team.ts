import { trackedExecutionCases, type DefectCase, type DefectVerification, type DefectsClientMessage, type DefectsHostMessage,
  type TrackedDefect, type TrackingState } from "./defects-protocol";
import { jiraIssueId } from "./jira-issue-id";

type TrackedDetail = Extract<DefectsHostMessage, { type: "trackedDetail" }>;
type Verification = Extract<DefectsHostMessage, { type: "verification" }>;
type IssueAction = Extract<DefectsClientMessage, { id: string; epoch: number }>["type"];
type Associated = Extract<DefectsHostMessage, { type: "associated" }>;
type Target = Pick<Associated, "runId" | "failureId">;
type Row = (name: string, metadata: string, selected: boolean, action: () => void) => HTMLButtonElement;

const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const STALE_ISSUE_NOTICE = "Refresh tracked defects to confirm this saved Jira issue before using its actions.";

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

function sameTrackedIssue(issue: TrackedDefect | undefined, selection: TrackedDefect | undefined): boolean {
  if (!issue || !selection) {return issue === selection;}
  const issueId = jiraIssueId(issue.id);
  const selectionId = jiraIssueId(selection.id);
  return issueId || selectionId ? issueId === selectionId : issue.key === selection.key;
}

export class DefectsTeamView {
  private state: TrackingState | undefined;
  private tab: "failed" | "tracked" = "failed";
  private selected: TrackedDefect | undefined;
  private detail: TrackedDetail | undefined;
  private verification: DefectVerification | undefined;
  private associated: Associated | undefined;
  private choice: TrackedDefect | undefined;
  private locked = false;
  private trusted = false;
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
    element("tracked-verify").addEventListener("click", () => this.issueAction("verifyFix"));
    element("tracked-verify-cancel").addEventListener("click", () => this.issueAction("cancelVerification"));
    element("clear-associated").addEventListener("click", () => {this.clearChoice(); this.changed();});
  }

  public get epoch(): number | undefined {return this.state?.epoch;}
  public get suite(): string | undefined {return this.state?.suite;}
  public get writable(): boolean {return !this.state || this.state.health === "ready";}
  public get issue(): TrackedDefect | undefined {return this.choice;}

  public connect(state: TrackingState | undefined, invalid: boolean): void {
    if (state?.epoch !== this.state?.epoch || state?.health === "denied") {
      this.resetFailure();
      this.detail = undefined;
      this.verification = undefined;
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
    for (const id of ["search", "run-status", "date-range", "copy", "export", "submit"]) {
      element(id).hidden = this.tab === "tracked";
    }
    element("failed-tab").setAttribute("aria-pressed", String(this.tab === "failed"));
    element("tracked-tab").setAttribute("aria-pressed", String(this.tab === "tracked"));
    if (this.tab === "tracked") {this.drawList();}
  }

  public controls(locked: boolean, trusted = this.trusted): void {
    this.locked = locked;
    this.trusted = trusted;
    const hasIssue = Boolean(jiraIssueId(this.selected?.id));
    element<HTMLButtonElement>("tracked-refresh").disabled = this.state?.health === "loading" || this.state?.health === "disconnected";
    element<HTMLButtonElement>("tracked-open").disabled = !hasIssue;
    element<HTMLButtonElement>("tracked-transition").disabled = !hasIssue || !this.writable || this.locked;
    element<HTMLButtonElement>("tracked-verify").disabled =
      !hasIssue || !this.detail || !this.writable || this.locked || !this.trusted || this.verification?.state === "running";
    element<HTMLButtonElement>("clear-associated").disabled = locked;
    for (const button of document.querySelectorAll<HTMLButtonElement>("#associated-list button")) {
      button.disabled = button.hasAttribute("data-stale") || !this.writable || this.locked;
    }
  }

  public showDetail(message: TrackedDetail): void {
    if (message.epoch !== this.epoch || message.id !== this.selected?.id || !this.state?.issues.some(({ id }) => id === message.id)) {return;}
    this.detail = message;
    this.drawDetail(message.issue, message);
  }

  public showVerification(message: Verification): void {
    if (message.epoch !== this.epoch || message.id !== this.selected?.id || !this.writable) {return;}
    this.verification = message.verification;
    this.drawVerification();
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

  private drawList(revealSelected = false): void {
    const list = element("tracked-list");
    const restoreFocus = list.contains(document.activeElement);
    const scrollTop = list.scrollTop;
    const query = this.search.value.trim().toLowerCase();
    const issues = (this.state?.issues ?? []).filter((issue) =>
      (!this.project.value || issue.project === this.project.value) &&
      (!this.status.value || issue.status === this.status.value) &&
      (!this.owner.value || issue.assignee === this.owner.value) &&
      [issue.key, issue.title, ...issue.cases.map((identity) => this.caseLabel(identity)), ...issue.cases.map(({ id }) => id)]
        .some((value) => value.toLowerCase().includes(query)));
    const previous = this.selected;
    const sameKey = previous && this.state?.issues.filter(({ key }) => key === previous.key);
    const candidate = sameKey?.length === 1 ? sameKey[0] : undefined;
    const repaired = !jiraIssueId(previous?.id) && jiraIssueId(candidate?.id) ? candidate : undefined;
    const selected = issues.find((issue) => sameTrackedIssue(issue, repaired ?? previous))
      ?? issues.find(({ key }) => key !== previous?.key);
    const changed = !sameTrackedIssue(previous, selected);
    this.selected = selected;
    if (changed) {this.detail = undefined; this.verification = undefined;}
    let selectedRow: HTMLButtonElement | undefined;
    list.replaceChildren(...issues.map((issue) => {
      const active = sameTrackedIssue(issue, selected);
      const row = this.row(
        `${issue.key} · ${issue.title}`,
        [issue.status, issue.assignee || "Unassigned", issue.updated && timeOf(issue.updated)].filter(Boolean).join(" · "),
        active, () => {
          if (!sameTrackedIssue(issue, this.selected)) {this.verification = undefined;}
          this.selected = issue;
          this.detail = undefined;
          this.drawList(true);
          this.issueAction("trackedIssue");
        },
      );
      if (active) {selectedRow = row;}
      return row;
    }));
    list.scrollTop = scrollTop;
    text("tracked-count", issues.length ? `${issues.length} of ${this.state?.issues.length} tracked defects` : "No defects match this view.");
    this.drawDetail(this.detail?.issue ?? selected, this.detail);
    if (revealSelected) {
      element("tracked-details").scrollIntoView?.({ block: "start" });
      (jiraIssueId(this.selected?.id) ? element("tracked-open") : selectedRow)?.focus({ preventScroll: true });
    } else if (restoreFocus) {selectedRow?.focus({ preventScroll: true });}
    if (changed && selected) {this.issueAction("trackedIssue");}
  }

  private drawDetail(issue: TrackedDefect | undefined, detail: TrackedDetail | undefined): void {
    element("tracked-empty").hidden = Boolean(issue);
    element("tracked-detail").hidden = !issue;
    this.drawVerification();
    if (!issue) {
      for (const id of ["tracked-open", "tracked-title", "tracked-issue-status", "tracked-local", "tracked-activity-notice"]) {text(id, "");}
      for (const id of ["tracked-metadata", "tracked-cases", "tracked-activity"]) {element(id).replaceChildren();}
      return;
    }
    text("tracked-open", issue.key);
    text("tracked-title", issue.title);
    text("tracked-issue-status", issue.status);
    const stale = !jiraIssueId(issue.id);
    const metadata: readonly (readonly [string, string])[] = [
      ["Assignee", issue.assignee || "Unassigned"], ["Priority", issue.priority || "None"],
      ["Resolution", issue.resolution || "Unresolved"], ["Reported by", issue.reporter || "Unknown"],
    ];
    element("tracked-metadata").replaceChildren(...metadata.flatMap(([label, value]) => [item("dt", label), item("dd", value)]));
    element("tracked-cases").replaceChildren(...trackedExecutionCases(issue).map((identity) => item("li", this.caseLabel(identity))));
    text("tracked-local", detail?.local ? `Failed in ${detail.local.name}` : stale ? "" : "No matching local failure.");
    element("tracked-review").hidden = !detail?.local;
    text("tracked-activity-notice", stale ? STALE_ISSUE_NOTICE
      : detail?.notice ?? (detail?.activity?.length === 0 ? "No Jira activity was returned." : ""));
    element("tracked-activity").replaceChildren(...(detail?.activity ?? []).map((event) =>
      item("li", [event.author, event.text, event.at && timeOf(event.at)].filter(Boolean).join(" · "))));
  }

  private drawVerification(): void {
    const verification = this.verification;
    const comparison = element("verification-comparison");
    element("tracked-verify-cancel").hidden = verification?.state !== "running";
    comparison.hidden = verification?.state !== "complete";
    this.controls(this.locked);
    if (verification?.state !== "complete") {
      text("verification-status", verification?.notice ?? "");
      delete comparison.dataset["runId"];
      element("verification-original").replaceChildren();
      element("verification-current").replaceChildren();
      return;
    }
    const { original, result, caseName, runId } = verification;
    const outcome = result.outcome === "passed" && result.flaky ? "passed after retry" : result.outcome.replace("-", " ");
    text("verification-status", `Verification ${outcome} · ${caseName}`);
    comparison.dataset["runId"] = runId;
    const evidence = item("ul", "");
    evidence.append(...(original?.evidence ?? []).map(({ name, unavailable }) =>
      item("li", unavailable ? `${name} (unavailable)` : name)));
    element("verification-original").replaceChildren(...(original ? [
      item("p", `${original.name} · ${original.outcome.replace("-", " ")}`),
      item("p", `Project: ${original.project ?? "Unknown"} · Environment: ${original.environment ?? "Unknown"}`),
      ...(original.failedStep ? [item("p", `Failed step: ${original.failedStep}`)] : []),
      item("pre", original.error),
      original.evidence.length ? evidence : item("p", "No original evidence files were captured."),
    ] : [item("p", "Original local failure and evidence are unavailable.")]));
    const project = result.multipleProjects ? "Multiple projects" : result.project ?? "Unknown";
    const environment = result.mixedEnvironments ? "Mixed or unreported" : result.environment ?? "Unknown";
    const projectChanged = original?.project &&
      (result.multipleProjects === true || (result.project !== undefined && original.project !== result.project));
    const environmentChanged = original?.environment &&
      (result.mixedEnvironments === true || (result.environment !== undefined && original.environment !== result.environment));
    element("verification-current").replaceChildren(
      item("p", `${caseName} · ${outcome}`),
      item("p", `Project: ${project}${projectChanged ? " (changed)" : ""} · Environment: ${environment}${environmentChanged ? " (changed)" : ""}`),
      ...(result.failedStep ? [item("p", `Failed step: ${result.failedStep}`)] : []),
      ...(result.error ? [item("pre", result.error)] : []),
    );
  }

  private issueAction(type: IssueAction): void {
    const id = jiraIssueId(this.selected?.id);
    if (id && this.epoch) {this.post({ type, id, epoch: this.epoch });}
  }

  private drawAssociated(): void {
    element("associated-defects").hidden = !this.state || !this.associated;
    const issues = this.associated?.issues ?? [];
    const isChoice = ({ key, id }: TrackedDefect): boolean => jiraIssueId(id) !== undefined &&
      id === this.choice?.id && key === this.choice?.key;
    if (!issues.some(isChoice)) {this.choice = undefined;}
    const stale = issues.some(({ id }) => !jiraIssueId(id));
    text("associated-notice", [this.associated?.notice, stale ? STALE_ISSUE_NOTICE : ""].filter(Boolean).join(" "));
    element("clear-associated").hidden = !this.choice;
    element("associated-list").replaceChildren(...issues.map((issue) => {
      const button = this.row(
        `${issue.key} · ${issue.title}`, [issue.status, issue.reporter && `Reported by ${issue.reporter}`].filter(Boolean).join(" · "),
        isChoice(issue), () => {
          this.choice = issue;
          this.drawAssociated();
          this.changed();
        },
      );
      button.toggleAttribute("data-stale", !jiraIssueId(issue.id));
      return button;
    }));
    this.controls(this.locked);
  }
}

function timeOf(value: string): string {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? time.format(timestamp) : "";
}
