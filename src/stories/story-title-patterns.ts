import type { Memento } from "vscode";
import { defectIssueKey } from "../defects/jira-defects";
import { boundedText, record } from "../webview/protocol-validation";
import { TITLE_PATTERN_LIMIT, type StoryPatternAction, type StoryPatternView } from "../webview/story-protocol";
import { projectFromKey } from "../xray/xray-adapter";
import { localCriterionId } from "./criterion-id";
import type { JiraStory } from "./jira-story";
import { matchTitlePattern, suggestTitlePattern } from "./jira-title-pattern";

const STORAGE_KEY = "storyExplorer.titlePatterns.v1";
const SCOPE_LIMIT = 50;
const ASSIGNMENT_LIMIT = 400;

interface Scope {
  readonly site: string;
  readonly key: string;
  readonly field: string;
}

interface SavedPattern {
  readonly pattern: string;
  readonly ids: Record<string, Record<string, string>>;
}

type ResolveMatches = NonNullable<ReturnType<typeof matchTitlePattern>["preview"]>;

interface Draft {
  readonly story: JiraStory;
  readonly pattern: string;
  readonly revision: number;
  readonly request?: number;
  readonly inputs: Map<number, string>;
  readonly resolve?: ResolveMatches;
  result?: ReturnType<ResolveMatches>;
  notice?: string;
}

function scopeKey(scope: Scope): string {return JSON.stringify([scope.site, projectFromKey(scope.key), scope.field]);}

function storedIds(input: unknown): SavedPattern["ids"] {
  const ids: SavedPattern["ids"] = {};
  if (!record(input) || Object.keys(input).length > ASSIGNMENT_LIMIT) {return ids;}
  let count = 0;
  for (const [story, assignments] of Object.entries(input)) {
    if (defectIssueKey(story) !== story || !record(assignments)) {continue;}
    for (const [hash, id] of Object.entries(assignments)) {
      if (++count > ASSIGNMENT_LIMIT) {return {};}
      if (/^[a-f\d]{64}$/u.test(hash) && typeof id === "string" && localCriterionId(id) === id) {
        (ids[story] ??= {})[hash] = id;
      }
    }
  }
  return ids;
}

export class StoryTitlePatterns {
  private draft: Draft | undefined;
  private serial = 0;
  private readonly revisions = new WeakMap<JiraStory, number>();

  constructor(private readonly state: Memento) {}

  public clear(): void {this.draft = undefined;}

  private get savedPatterns(): Record<string, unknown> {
    const saved = this.state.get<unknown>(STORAGE_KEY);
    return record(saved) ? saved : {};
  }

  private saved(scope: Scope): SavedPattern | undefined {
    const value = this.savedPatterns[scopeKey(scope)];
    return record(value) && boundedText(value["pattern"], TITLE_PATTERN_LIMIT) && value["pattern"]
      ? { pattern: value["pattern"], ids: storedIds(value["ids"]) } : undefined;
  }

  private revision(story: JiraStory): number {
    const existing = this.revisions.get(story);
    if (existing !== undefined) {return existing;}
    const revision = ++this.serial;
    this.revisions.set(story, revision);
    return revision;
  }

  public loaded(scope: Scope, story: JiraStory, budget?: { remaining: number }): JiraStory {
    const saved = this.saved(scope);
    const source = story.patternSource;
    if (!source) {return story;}
    const builtIn = budget || story.titlePattern ? source.build(new Map()) : story;
    if (!saved) {return builtIn;}
    const match = matchTitlePattern(source, saved.pattern, budget);
    if (!match.preview) {
      const guidance = match.limited && budget ? "Load Jira details to apply the saved title pattern." : `Saved title pattern: ${match.notice}`;
      return { ...builtIn, notice: `${builtIn.notice} ${guidance}` };
    }
    const preview = match.preview(saved.ids[scope.key] ?? {}, new Map());
    try {return { ...source.build(preview.matches), titlePattern: saved.pattern };}
    catch {return { ...builtIn, notice: `${builtIn.notice} The saved title pattern exceeds the criterion limit.` };}
  }

  public view(scope: Scope, story: JiraStory): StoryPatternView {
    const saved = this.saved(scope);
    if (this.draft && this.draft.story !== story) {this.clear();}
    const draft = this.draft;
    let notice = draft?.notice ?? draft?.result?.notice;
    if (!notice) {
      if (story.patternLimit) {notice = "Jira details exceed the title pattern preview limit. Narrow the Jira field or subtasks and reload.";}
      else if (!story.patternSource) {notice = "The configured Jira field is unavailable for pattern preview.";}
      else if (saved) {notice = "Pattern saved. It applies on future Jira loads in this scope.";}
      else {notice = "Match a whole line with a named title capture, for example (?<title>.+). Use a named id capture or assign stable IDs in preview.";}
    }
    if (saved && Object.keys(saved.ids).length) {
      notice += " Changing or resetting the saved expression removes its previous title-only assignments for this scope.";
    }
    return { sourceRevision: this.revision(story), pattern: draft?.pattern ?? saved?.pattern ?? "",
      ...(draft?.request === undefined ? {} : { request: draft.request }),
      scope: `${scope.site} · ${projectFromKey(scope.key)} · ${scope.field} · This workspace`, notice,
      canPreview: !!story.patternSource, saved: !!saved,
      ...(draft?.result ? { preview: { revision: draft.revision, rows: draft.result.rows, canApply: draft.result.canApply } } : {}) };
  }

  public async change(scope: Scope, story: JiraStory, action: StoryPatternAction): Promise<JiraStory | undefined> {
    if (scope.key !== action.key || this.revision(story) !== action.sourceRevision) {return undefined;}
    const source = story.patternSource;
    const saved = this.saved(scope);
    const ids = saved?.ids[scope.key] ?? {};
    if (action.type === "patternReset") {
      if (!saved) {return undefined;}
      const reset = source?.build(new Map()) ?? { ...story };
      try {
        const patterns = { ...this.savedPatterns };
        delete patterns[scopeKey(scope)];
        await this.state.update(STORAGE_KEY, patterns);
      } catch {this.note(story, saved.pattern, "Could not reset the saved title pattern. Try again."); return undefined;}
      this.note(reset, "", "Title pattern and saved IDs reset for this scope.");
      return reset;
    }
    if (!source) {return undefined;}
    if (action.type === "patternSuggest" || action.type === "patternPreview") {
      const pattern = action.type === "patternSuggest" ? suggestTitlePattern(source) : action.pattern;
      if (pattern === undefined) {
        this.note(story, action.pattern, "No supported format was found. Enter a regular expression to preview matches.", action.request);
        return undefined;
      }
      const inputs = new Map<number, string>();
      const match = matchTitlePattern(source, pattern);
      if (!match.preview) {
        this.note(story, pattern, match.notice, action.request);
        return undefined;
      }
      this.draft = { story, pattern, request: action.request, revision: ++this.serial, inputs,
        resolve: match.preview, result: match.preview(pattern === saved?.pattern ? ids : {}, inputs) };
      return undefined;
    }
    const draft = this.draft;
    if (draft?.story !== story || !("preview" in action) || draft.revision !== action.preview) {return undefined;}
    if (action.type === "patternAssign") {
      if (!draft.resolve || !draft.result?.rows.some(row => row.line === action.line && row.manualId !== undefined)) {return undefined;}
      draft.inputs.set(action.line, action.id);
      draft.result = draft.resolve(draft.pattern === saved?.pattern ? ids : {}, draft.inputs);
      delete draft.notice;
      return undefined;
    }
    if (!draft.result?.canApply) {return undefined;}
    const { matches, assignments } = draft.result;
    const patterns = { ...this.savedPatterns };
    const nextIds = draft.pattern === saved?.pattern ? { ...saved.ids } : {};
    if (Object.keys(assignments).length) {nextIds[scope.key] = assignments;}
    else {delete nextIds[scope.key];}
    if ((!Object.hasOwn(patterns, scopeKey(scope)) && Object.keys(patterns).length >= SCOPE_LIMIT) ||
      Object.values(nextIds).reduce((sum, assignments) => sum + Object.keys(assignments).length, 0) > ASSIGNMENT_LIMIT) {
      draft.notice = "Saved title patterns reached the workspace limit. Reset an unused pattern or remove saved IDs and try again.";
      return undefined;
    }
    let applied: JiraStory;
    try {applied = { ...source.build(matches), titlePattern: draft.pattern };}
    catch {draft.notice = "The pattern would exceed the criterion limit. Narrow it before applying."; return undefined;}
    patterns[scopeKey(scope)] = { pattern: draft.pattern, ids: nextIds } satisfies SavedPattern;
    try {await this.state.update(STORAGE_KEY, patterns);}
    catch {draft.notice = "Could not save the title pattern. Try again."; return undefined;}
    this.note(applied, draft.pattern, "Title pattern saved for this scope.");
    return applied;
  }

  private note(story: JiraStory, pattern: string, notice: string, request?: number): void {
    this.draft = { story, pattern, revision: ++this.serial, inputs: new Map(), notice,
      ...(request === undefined ? {} : { request }) };
  }
}
