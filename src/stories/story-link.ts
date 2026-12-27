import * as vscode from "vscode";
import { defectIssueKey } from "../defects/jira-defects";
import { isOutlineExampleRow } from "../parsers/feature-parser";
import { TAG_TOKEN_PATTERN } from "../parsers/tag-regex";
import { prefixesOverlap } from "../traceability/tag-diagnostics";
import { tagFor } from "../traceability/link-scenario";
import { normalizePath, type ScenarioRef } from "../traceability/scenario-ref";
import { extractKeys, malformedTestTags, type KeyExtractionGrammar } from "../traceability/tag-extraction";
import type { TraceabilitySnapshot } from "../traceability/traceability-model";
import { storyKeysFor, type storyCatalog, type StoryTarget } from "./story-catalog";
import { MAX_CRITERIA, type JiraStory } from "./jira-story";
import type { StoryAction, StoryLinkForm } from "../webview/story-protocol";
import { PAGE_SIZE } from "./story-browser";
import { criterionTag, localCriterionId } from "./criterion-id";

interface Scope {
  id: number;
  label: string;
  description: string;
  detail: string;
  ref: ScenarioRef;
  targets: StoryTarget[];
}

// A Gherkin tag belongs to a declaration, never an individual example row.
// Keep separately mapped Examples blocks out of the board's outline-level action.
function linkScopes(targets: StoryTarget[], grammar: KeyExtractionGrammar, board?: ScenarioRef): Scope[] {
  const scopes = new Map<string, Scope>();
  const file = board && normalizePath(board.filePath);
  for (const target of targets) {
    const { scenario: s } = target;
    const filePath = s.filePath;
    if (file && normalizePath(filePath) !== file) {continue;}
    const example = isOutlineExampleRow(s);
    const name = s.isScenarioOutline ? s.outlineName : s.name;
    const line = example ? s.examplesBlockLineNumber : s.isScenarioOutline ? s.outlineLineNumber : s.lineNumber;
    const kind = example ? "examplesBlock" : s.isScenarioOutline ? "outline" : "scenario";
    if (board) {
      if ((board.outlineName ?? board.name) !== name) {continue;}
      if (example && board.kind === "outline") {
        if (board.line !== s.outlineLineNumber || extractKeys(s.examplesBlockTags ?? [], grammar).testKeys.length) {continue;}
      } else if (board.kind !== kind || board.line !== line ||
        (example && board.examplesBlockName !== s.examplesBlockName)) {continue;}
    }
    const id = `${filePath}:${line}`;
    const existing = scopes.get(id);
    if (existing) {existing.targets.push(target); continue;}
    const label = example ? `${name} · Examples${s.examplesBlockName ? ` · ${s.examplesBlockName}` : ""}` : name;
    scopes.set(id, { id: scopes.size, label, detail: "", description: `${vscode.workspace.asRelativePath(target.item.uri ?? filePath)}:${line}`,
      ref: { filePath, line, kind, name, ...(example ? { examplesBlockName: s.examplesBlockName } : {}) }, targets: [target] });
  }
  for (const scope of scopes.values()) {
    if (scope.ref.kind === "examplesBlock") {
      scope.detail = scope.targets.length === 1 ? "1 example in this block" : `All ${scope.targets.length} examples in this block`;
    }
  }
  return [...scopes.values()];
}

// Only omit a requirement if every example already has the mapping.
function sharedKeys(scope: Scope, keysFor: ReturnType<typeof storyKeysFor>): Set<string> {
  let common: Set<string> | undefined;
  for (const { scenario } of scope.targets) {
    const { keys } = keysFor(scenario);
    if (!common) {common = keys;}
    else {for (const id of common) {if (!keys.has(id)) {common.delete(id);}}}
    if (!common.size) {break;}
  }
  return common ?? new Set();
}

const validTag = new RegExp(`^${TAG_TOKEN_PATTERN}$`);

export class StoryLink {
  private readonly scopes: Scope[];
  private readonly checked = new Set<string>();
  private filtered: Scope[];
  private query = "";
  private localId = "";
  private scopeId = -1;
  private covered: Set<string> | undefined;
  private page = 1;
  private preview = 1;
  private key: string;
  private view: StoryLinkForm | undefined;
  public error = "";

  constructor(
    public readonly mode: StoryLinkForm["mode"],
    private readonly grammar: KeyExtractionGrammar,
    targets: StoryTarget[],
    private readonly snapshot: TraceabilitySnapshot | undefined,
    key: string,
    filter: string,
    public readonly board?: ScenarioRef
  ) {
    this.key = key;
    this.scopes = linkScopes(targets, grammar, board);
    this.filtered = this.scopes;
    if (board && this.scopes.length === 1) {this.scopeId = 0;}
    if (filter && mode === "criterion") {this.checked.add(filter);}
  }

  public get storyKey(): string | undefined {return defectIssueKey(this.key);}

  public get scope(): Scope | undefined {return this.scopes[this.scopeId];}

  public change(action: StoryAction): void {
    const view = this.view;
    if (!view) {return;}
    switch (action.type) {
      case "linkField":
        if (action.field === "key" && !view.fixedStory) {
          this.key = action.value;
          this.checked.clear();
          this.localId = "";
        } else if (action.field === "query") {
          this.query = action.value;
          const query = this.query.trim().toLowerCase();
          this.filtered = query ? this.scopes.filter(scope => scope.label.toLowerCase().includes(query) ||
            scope.description.toLowerCase().includes(query)) : this.scopes;
          this.page = 1;
          this.scopeId = -1;
        } else if (action.field === "localId" && view.local) {this.localId = action.value;}
        else {return;}
        break;
      case "linkScope":
        if (!view.scopes.some(s => s.id === action.id)) {return;}
        this.covered = undefined;
        this.scopeId = action.id;
        break;
      case "linkPage":
        if (action.page > view.pages) {return;}
        this.page = action.page;
        break;
      case "linkCheck":
        if (!view.criteria.some(c => c.id === action.id)) {return;}
        if (action.checked) {this.checked.add(action.id);}
        else {this.checked.delete(action.id);}
        break;
      default: return;
    }
    this.error = "";
    this.preview++;
  }

  public finishLoad(error: string, resetSelection: boolean): void {
    if (resetSelection) {
      this.checked.clear();
      this.localId = "";
    }
    this.error = error;
    this.preview++;
  }

  // Local duplicate mappings can change test ownership without advancing the remote sync time.
  public current(snapshot: TraceabilitySnapshot | undefined): boolean {
    if (snapshot === this.snapshot) {return true;}
    if (snapshot?.syncedAt !== this.snapshot?.syncedAt || !this.scope || !this.covered) {return false;}
    const keys = sharedKeys(this.scope, storyKeysFor(this.grammar, snapshot));
    return keys.size === this.covered.size && [...this.covered].every(id => keys.has(id));
  }

  public reviewed(preview: number): string[] | undefined {
    return this.view?.preview === preview && this.view.tags.length ? this.view.tags : undefined;
  }

  public render(
    { stories, parentOf }: ReturnType<typeof storyCatalog>, jira: ReadonlyMap<string, JiraStory>, connected: boolean, saving: boolean,
    staleNotice?: string,
  ): StoryLinkForm {
    const key = this.storyKey;
    const details = key ? jira.get(key) : undefined;
    const criterion = this.mode === "criterion";
    const local = criterion && !!key && !details?.readable;
    const code = local ? localCriterionId(this.localId) : undefined;
    const story = key && criterion ? stories.get(key) : undefined;
    const ambiguous = (id: string): boolean => !!details?.children.has(id) && parentOf.get(id) !== key;
    const listed = [...story?.criteria.values() ?? []].filter(c => !c.unlisted);
    // The detail filter can name a kept mapping, which the form does not offer and the user could not uncheck.
    for (const id of this.checked) {if (story?.criteria.get(id)?.unlisted) {this.checked.delete(id);}}
    const criteria: StoryLinkForm["criteria"] = [];
    let conflict = false;
    for (const { id, label, displayId } of listed) {
      if (ambiguous(id)) {conflict = true; continue;}
      if (criteria.length < MAX_CRITERIA || this.checked.has(id)) {
        criteria.push({ id, label, ...(displayId ? { displayId } : {}) });
      }
    }
    const ids = new Set(this.checked);
    if (code) {ids.add(code);}
    const scopes = this.filtered.slice((this.page - 1) * PAGE_SIZE, this.page * PAGE_SIZE)
      .map(({ id, label, description, detail }) => ({ id, label, description, detail }));
    const suggestions: string[] = [];
    const keyQuery = this.key.trim().toUpperCase();
    if (this.board) {
      for (const candidate of stories.keys()) {
        if (candidate.includes(keyQuery)) {suggestions.push(candidate);}
        if (suggestions.length >= PAGE_SIZE) {break;}
      }
    }
    const scope = this.scope;
    let error = (criterion ? staleNotice : undefined) ?? this.error;
    let tags: string[] = [];
    let hint = details?.notice ?? "";
    if (conflict) {hint = "A subtask has conflicting parents. Reload both Jira stories before linking that subtask.";}
    else if (listed.length > MAX_CRITERIA) {
      hint = `Showing the first ${MAX_CRITERIA} criteria. Enter another local ID to link it.`;
    }
    if (!error) {
      if ([...this.checked].some(id => !listed.some(c => c.id === id) || ambiguous(id))) {error = "Criterion unavailable. Reload the story and review its mappings.";}
      else if (!this.scopes.length) {error = "No matching scenarios. Refresh discovery and try again.";}
      else if (!key) {hint = "Enter a story key such as SHOP-142.";}
      else if (local && this.localId.trim() && !code) {error = "Use up to 48 letters, digits or underscores for the criterion ID.";}
      else if (code && details?.children.has(code)) {error = "Choose the Jira subtask with this ID instead.";}
      else if (criterion && !ids.size) {hint ||= "Choose a criterion or enter a local ID.";}
      else if (scope) {
        const planned = this.tags(scope, key, ids, details);
        if (!planned) {error = "Check the configured requirement and test tag prefixes.";}
        else if (!planned.length) {hint = "This mapping already exists. No changes needed.";}
        else {tags = planned;}
      }
    }
    this.view = {
      saving, mode: this.mode, key: this.key, fixedStory: !this.board, stories: suggestions,
      query: this.query, scopes, scopeId: this.scopeId, page: this.page, pages: Math.max(1, Math.ceil(this.filtered.length / PAGE_SIZE)),
      target: scope ? [scope.label, scope.description, scope.detail].filter(Boolean).join(" · ") : "",
      criteria, selected: [...this.checked], local, localId: this.localId, jira: criterion && connected && !!key,
      hint, tags, preview: this.preview, error,
    };
    return this.view;
  }

  private tags(scope: Scope, key: string, ids: Set<string>, details: JiraStory | undefined): string[] | undefined {
    const required = new Set<string>();
    const text = new Set<string>();
    if (this.mode === "story") {required.add(key);}
    for (const id of ids) {
      if (details?.children.has(id)) {required.add(id);}
      else {
        required.add(key);
        text.add(id);
      }
    }
    this.covered ??= sharedKeys(scope, storyKeysFor(this.grammar, this.snapshot));
    const missing = new Set<string>();
    for (const id of required) {
      if (!this.covered.has(id)) {missing.add(tagFor(this.grammar.reqPrefix, id));}
    }
    const existing = new Set<string>();
    for (const tag of scope.targets[0]?.scenario.tags ?? []) {
      const criterion = criterionTag(tag);
      if (criterion?.key === key) {existing.add(criterion.id);}
    }
    for (const id of text) {if (!existing.has(id)) {missing.add(`@AC_${key}_${id.slice(3)}`);}}
    const tags = [...missing];
    const { reqKeys, testKeys } = extractKeys(tags, this.grammar);
    if (prefixesOverlap(this.grammar) || tags.some(tag => !validTag.test(tag)) || testKeys.length ||
      malformedTestTags(tags, this.grammar).length ||
      reqKeys.some(id => !required.has(id)) ||
      [...required].some(id => missing.has(tagFor(this.grammar.reqPrefix, id)) && !reqKeys.includes(id))) {return undefined;}
    return tags;
  }
}
