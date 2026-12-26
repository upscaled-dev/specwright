import * as vscode from "vscode";
import { docStringMask, EXAMPLES_KEYWORDS, opensScenario, SCENARIO_KEYWORDS } from "../parsers/gherkin-slice";
import { KeyGrammar } from "./contracts";
import { appendTags, computeLinkEdit, computeUnlinkEdit, type LinkEdit } from "./link-scenario";
import type { ScenarioRef } from "./scenario-ref";
import type { WorkspaceTrust } from "../core/workspace-trust";

// What a tag write can answer: the caller's success label, the file already saying it, or a refusal.
export type TagWrite<Written extends string> = Written | "unchanged" | "rejected";

function isOutline(line: string): boolean {
  return line.startsWith("Scenario Outline:") || line.startsWith("Scenario Template:");
}

function declarationHolds(lines: readonly string[], scenario: ScenarioRef): boolean {
  const index = scenario.line - 1;
  const line = lines[index]?.trim();
  if (!line) {return false;}
  if (scenario.kind !== "examplesBlock" &&
    (!opensScenario(line, scenario.name) || isOutline(line) !== (scenario.kind === "outline"))) {return false;}
  const fenced = docStringMask(lines.slice(0, scenario.line));
  if (fenced[index]) {return false;}
  if (scenario.kind !== "examplesBlock") {return true;}

  const keyword = EXAMPLES_KEYWORDS.find((candidate) => line.startsWith(candidate));
  if (!keyword || line.slice(keyword.length).trim() !== (scenario.examplesBlockName ?? "")) {return false;}
  if (scenario.outlineName === undefined) {return true;}
  for (let i = index - 1; i >= 0; i--) {
    if (fenced[i]) {continue;}
    const preceding = (lines[i] ?? "").trim();
    if (/^(?:Feature|Rule|Background):/.test(preceding)) {return false;}
    if (SCENARIO_KEYWORDS.some((candidate) => preceding.startsWith(candidate))) {
      return isOutline(preceding) && opensScenario(preceding, scenario.outlineName);
    }
  }
  return false;
}

export function tagTarget(doc: vscode.TextDocument, scenario: ScenarioRef): { lines: string[] } | { error: string } {
  if (doc.isDirty || doc.isClosed) {return { error: "Save and reopen the feature before trying again." };}
  const lines = doc.getText().split("\n");
  return declarationHolds(lines, scenario) ? { lines } : { error: "Feature declaration changed" };
}

interface PreparedTagEdit {
  readonly edit: vscode.WorkspaceEdit;
  readonly next: ScenarioRef;
  stillApplied(lines: readonly string[]): boolean;
  readonly restore?: { readonly original: string; readonly applied: string; readonly edit: vscode.WorkspaceEdit };
}

async function restoreOwnTagEdit(
  doc: vscode.TextDocument, version: number, restore: NonNullable<PreparedTagEdit["restore"]>, trust: WorkspaceTrust
): Promise<void> {
  // The inverse is only safe while the document still contains exactly our edit.
  if (doc.isClosed || doc.version !== version + 1 || doc.getText() !== restore.applied || !trust.available) {return;}
  try {
    if (!(await vscode.workspace.applyEdit(restore.edit))) {return;}
    if (doc.isDirty && !doc.isClosed && doc.version === version + 2 && doc.getText() === restore.original && trust.available) {
      await doc.save();
    }
  } catch {
    // The caller asks the user to inspect the feature when its connection has changed.
  }
}

// A planner returns undefined when the requested tag state already holds, or rejects a stale source.
async function writeTagEdit<Written extends string>(
  scenario: ScenarioRef,
  written: Written,
  build: (doc: vscode.TextDocument, uri: vscode.Uri, lines: readonly string[]) => PreparedTagEdit | "rejected" | undefined,
  workspaceTrust: WorkspaceTrust,
  reviewCurrent?: () => boolean,
  ownsConnection?: () => boolean
): Promise<TagWrite<Written>> {
  const uri = vscode.Uri.file(scenario.filePath);
  const doc = await vscode.workspace.openTextDocument(uri);
  const target = tagTarget(doc, scenario);
  if ("error" in target) {
    if (reviewCurrent) {throw new Error(target.error);}
    return "rejected";
  }
  if (reviewCurrent && !reviewCurrent()) {throw new Error("Stale scenario");}
  if (ownsConnection && !ownsConnection()) {return "rejected";}
  const version = doc.version;
  const change = build(doc, uri, target.lines);
  if (change === "rejected") {return change;}
  if (!change) {return "unchanged";}
  workspaceTrust.require();
  let applied = false;
  try {
    applied = await vscode.workspace.applyEdit(change.edit);
    if (!applied || (ownsConnection && !ownsConnection())) {return "rejected";}
    // The edit should advance the version once. Concurrent edits and undo can also leave a clean buffer.
    if (doc.isClosed || doc.version !== version + 1) {return "rejected";}
    // Autosave can finish while the edit is pending.
    if (!doc.isDirty) {return written;}
    if (reviewCurrent && !reviewCurrent()) {return "rejected";}
    workspaceTrust.require();
    if (!(await doc.save()) || doc.isClosed || (ownsConnection && !ownsConnection())) {return "rejected";}
    if (doc.version === version + 1) {return written;}
    // Save participants can change the version. Check the declaration and tag in the saved text.
    const saved = tagTarget(doc, change.next);
    return "lines" in saved && change.stillApplied(saved.lines) ? written : "rejected";
  } catch (error) {
    if (ownsConnection && !ownsConnection()) {return "rejected";}
    throw error;
  } finally {
    if (applied && change.restore && ownsConnection && !ownsConnection()) {
      await restoreOwnTagEdit(doc, version, change.restore, workspaceTrust);
    }
  }
}

// The idempotent `@TEST_<key>` insert, shared by linking an existing test and authoring a new one.
export function applyTagInsert(
  scenario: ScenarioRef,
  key: string,
  grammar: KeyGrammar,
  workspaceTrust: WorkspaceTrust,
  { sourceCurrent, ownsConnection }: { readonly sourceCurrent?: () => boolean; readonly ownsConnection?: () => boolean } = {}
): Promise<TagWrite<"inserted">> {
  return insertTags(scenario, workspaceTrust, (lines) => {
    if (sourceCurrent && !sourceCurrent()) {return "rejected";}
    return computeLinkEdit(lines, scenario.line, key, grammar);
  }, undefined, ownsConnection);
}

// A story may cover several requirements. Add the reviewed tags together without remapping any.
export function addStoryTags(
  scenario: ScenarioRef, tags: readonly string[], workspaceTrust: WorkspaceTrust, current: () => boolean
): Promise<TagWrite<"inserted">> {
  return insertTags(scenario, workspaceTrust, (lines) => appendTags(lines, scenario.line, tags.join(" ")), current);
}

function insertTags(
  scenario: ScenarioRef, workspaceTrust: WorkspaceTrust, plan: (lines: readonly string[]) => LinkEdit | "rejected",
  reviewCurrent?: () => boolean,
  ownsConnection?: () => boolean
): Promise<TagWrite<"inserted">> {
  return writeTagEdit(scenario, "inserted", (doc, uri, lines) => {
    const edit = plan(lines);
    if (edit === "rejected") {return edit;}
    if (edit.kind === "unchanged") {
      return undefined;
    }
    const wsEdit = new vscode.WorkspaceEdit();
    const line = doc.lineAt(edit.line);
    if (edit.kind === "insertLine") {
      const eol = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
      wsEdit.insert(uri, new vscode.Position(edit.line, 0), `${edit.text}${eol}`);
    } else {
      // Range from the document's own line length (EOL-excluded), never the "\n"-split string, so a
      // CRLF line's trailing "\r" is never dragged into the replacement.
      wsEdit.replace(uri, new vscode.Range(edit.line, 0, edit.line, line.text.length), edit.text);
    }
    const restore = ownsConnection ? prepareTagRestore(uri, lines, edit, line.text, doc.eol) : undefined;
    return {
      edit: wsEdit,
      next: edit.kind === "insertLine" ? { ...scenario, line: scenario.line + 1 } : scenario,
      stillApplied: (saved) => saved[edit.line]?.trim() === edit.text.trim(),
      ...(restore ? { restore } : {}),
    };
  }, workspaceTrust, reviewCurrent, ownsConnection);
}

function prepareTagRestore(uri: vscode.Uri, lines: readonly string[], change: Exclude<LinkEdit, { kind: "unchanged" }>, originalLine: string, documentEol: vscode.EndOfLine): NonNullable<PreparedTagEdit["restore"]> {
  const edit = new vscode.WorkspaceEdit();
  const applied = [...lines];
  if (change.kind === "insertLine") {
    edit.delete(uri, new vscode.Range(change.line, 0, change.line + 1, 0));
    applied.splice(change.line, 0, change.text + (documentEol === vscode.EndOfLine.CRLF ? "\r" : ""));
  } else {
    edit.replace(uri, new vscode.Range(change.line, 0, change.line, change.text.length), originalLine);
    applied[change.line] = change.text + (lines[change.line]?.endsWith("\r") ? "\r" : "");
  }
  return { original: lines.join("\n"), applied: applied.join("\n"), edit };
}

// The removal twin of applyTagInsert: drops the `@TEST_<key>` tag from the scenario's tag lines as
// an undoable, git-visible WorkspaceEdit. A lone tag takes its whole line and terminator with it.
export async function applyTagRemove(
  scenario: ScenarioRef,
  key: string,
  grammar: KeyGrammar,
  workspaceTrust: WorkspaceTrust,
  onRemoved?: (ref: ScenarioRef) => void
): Promise<TagWrite<"removed">> {
  let next = scenario;
  const result = await writeTagEdit(scenario, "removed", (doc, uri, lines) => {
    const edit = computeUnlinkEdit(lines, scenario.line, key, grammar);
    if (edit.kind === "unchanged") {
      return undefined;
    }
    const wsEdit = new vscode.WorkspaceEdit();
    if (edit.kind === "deleteLine") {
      wsEdit.delete(uri, doc.lineAt(edit.line).rangeIncludingLineBreak);
      next = { ...scenario, line: scenario.line - 1 };
    } else {
      const lineLength = doc.lineAt(edit.line).text.length;
      wsEdit.replace(uri, new vscode.Range(edit.line, 0, edit.line, lineLength), edit.text);
    }
    return {
      edit: wsEdit,
      next,
      stillApplied: (saved) => computeUnlinkEdit(saved, next.line, key, grammar).kind === "unchanged",
    };
  }, workspaceTrust);
  if (result === "removed") {onRemoved?.(next);}
  return result;
}
