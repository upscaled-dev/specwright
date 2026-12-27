import { defectIssueKey } from "../defects/jira-defects";
import {
  canReviewCriterion, type StoryAction, type StoryCriterionReview, type StoryLinkForm, type StoryRow, type StoryView,
} from "../webview/story-protocol";
import { emptyStory, type Story } from "./story-catalog";
import { localCriterionId } from "./criterion-id";

export const PAGE_SIZE = 50;

function matches(row: StoryRow, query: string): boolean {
  return row.name.toLowerCase().includes(query) || row.source.toLowerCase().includes(query);
}

export class StoryBrowser {
  private list: "stories" | "coverage" = "stories";
  private index = { query: "", page: 1 };
  private detail = { query: "", page: 1 };
  private criterion = "";
  private reviewRevision = 0;
  public key = "";
  public readonly selected = new Set<number>();
  public view: StoryView | undefined;
  public revision = 0;

  public navigate(action: StoryAction): void {
    const current = this.key ? this.detail : this.index;
    switch (action.type) {
      case "stories": case "coverage":
        this.list = action.type;
        this.index = { query: "", page: 1 };
        this.back();
        break;
      case "back": this.back(); break;
      case "story": {
        const visible = this.view;
        const known = visible?.view === "stories"
          ? !action.criterion && visible.stories.some(s => s.key === action.key)
          : visible?.view === "coverage" && visible.criteria.some(c => c.key === action.key && c.id === action.criterion);
        if (!known) {return;}
        this.key = action.key;
        this.criterion = action.criterion;
        this.detail = { query: "", page: 1 };
        this.revision++;
        break;
      }
      case "filter":
        if (this.view?.view !== "detail" || (action.criterion && !this.view.criteria.some(c => c.id === action.criterion))) {return;}
        this.criterion = action.criterion;
        this.detail.page = 1;
        this.selected.clear();
        break;
      case "page": current.page = action.page; break;
      case "search":
        current.query = action.query;
        current.page = 1;
        this.selected.clear();
        break;
      case "clear": this.selected.clear(); break;
      case "select":
        const row = this.visibleRow(action.id);
        if (!row || row.status === "Not runnable") {return;}
        if (action.selected) {this.selected.add(action.id);}
        else {this.selected.delete(action.id);}
        break;
    }
  }

  private back(): void {
    this.key = "";
    this.selected.clear();
    this.revision++;
  }

  public visibleRow(id: number): StoryRow | undefined {
    return this.view?.view === "detail" ? this.view.rows.find(r => r.id === id) : undefined;
  }

  public render(
    stories: ReadonlyMap<string, Story>,
    state: { busy: boolean; notice: string; xray: boolean; jira: boolean; jiraNotice: string; staleStories?: string[] },
    form?: StoryLinkForm,
    review?: StoryCriterionReview,
  ): StoryView {
    // Keep the underlying search and paging state, but skip hidden results while editing.
    if (form) {
      this.view = { view: "stories", form, revision: this.revision, busy: state.busy, notice: state.notice,
        xray: state.xray, query: "", page: 1, pageSize: PAGE_SIZE, total: 0, stories: [] };
      return this.view;
    }
    const current = this.key ? this.detail : this.index;
    const query = current.query.toLowerCase().trim();
    const { busy, notice, xray, jira, jiraNotice, staleStories } = state;
    const page = (total: number) => {
      current.page = Math.min(current.page, Math.max(1, Math.ceil(total / PAGE_SIZE)));
      return { ...current, revision: this.revision, total, pageSize: PAGE_SIZE, busy, notice, xray,
        ...(staleStories?.length ? { staleStories } : {}) };
    };
    const slice = <T>(rows: T[]): T[] => rows.slice((current.page - 1) * PAGE_SIZE, current.page * PAGE_SIZE);
    if (this.key) {
      const story = stories.get(this.key) ?? emptyStory(this.key);
      if (!story.criteria.has(this.criterion)) {this.criterion = "";}
      const rows = this.criterion || query ? story.rows.filter(row =>
        (!this.criterion || row.criteria.includes(this.criterion)) && (!query || matches(row, query))) : story.rows;
      const visible = slice(rows).map(({ criterionEvidence, ...row }) => {
        const coverage = criterionEvidence?.get(this.criterion);
        const criteria = row.criteria.map(id => story.criteria.get(id)?.displayId ?? id);
        return { ...row, criteria, selected: this.selected.has(row.id), ...(coverage ? { coverage } : {}) };
      });
      const reviewable = jira && !staleStories?.includes(this.key) && !busy && visible.some(row => canReviewCriterion(row.coverage));
      const activeReview = reviewable && review?.key === this.key && review.criterion === this.criterion &&
        visible.some(row => row.id === review.id && canReviewCriterion(row.coverage));
      const criteria = [...story.criteria.values()];
      const kept = criteria.filter(c => c.unlisted).length;
      const keptNotice = kept ? ` Kept ${kept} local ${kept === 1 ? "mapping" : "mappings"} with no unique match in Jira.` : "";
      this.view = { ...page(rows.length), view: "detail", origin: this.list, story: story.summary, jira,
        jiraNotice: jiraNotice + keptNotice, criteria, criterion: this.criterion, selected: this.selected.size,
        rows: visible, ...(reviewable ? { reviewRevision: ++this.reviewRevision } : {}),
        ...(activeReview ? { review } : {}) };
    } else if (this.list === "coverage") {
      const id = localCriterionId(query);
      const criteria = [...stories.values()].flatMap(s => [...s.criteria.values()]).filter(c =>
        !query || c.id === id || [c.key, c.label, c.id, c.displayId ?? ""].some(v => v.toLowerCase().includes(query)));
      this.view = { ...page(criteria.length), view: "coverage", criteria: slice(criteria) };
    } else {
      const visible = [...stories.values()].filter(s => !query || s.summary.key.toLowerCase().includes(query)
        || (s.summary.title ?? "").toLowerCase().includes(query) || s.rows.some(r => matches(r, query)));
      const key = defectIssueKey(query);
      if (key && !stories.has(key)) {visible.unshift(emptyStory(key));}
      this.view = { ...page(visible.length), view: "stories", stories: slice(visible).map(s => s.summary) };
    }
    return this.view;
  }
}
