import * as vscode from "vscode";
import { FeatureParser, isOutlineExampleRow } from "../parsers/feature-parser";
import { opensScenario, scenarioGherkinSlice, stripCr } from "../parsers/gherkin-slice";
import { KeyGrammar } from "./contracts";
import { appendTags, computeLinkEdit, computeUnlinkEdit, inheritedTestRefusal, type LinkEdit } from "./link-scenario";
import type { ScenarioRef } from "./scenario-ref";
import type { WorkspaceTrust } from "../core/workspace-trust";
import type { Logger } from "../utils/logger";

// What a tag write can answer: the caller's success label, the file already saying it, or a refusal.
export type TagWrite<Written extends string> = Written | "unchanged" | "rejected";

// Quiet, because the board's own parse already logged this file and a real Logger opens an output channel.
const parser = FeatureParser.create({ warn: () => undefined, error: () => undefined } as unknown as Logger);

// The parser built the ref, untitled scenarios included, so the parser says whether the line still declares it.
function declarationHolds(text: string, ref: ScenarioRef): boolean {
  return parser.parseFeatureContent(text)?.scenarios.some((scenario) => {
    if (ref.kind === "examplesBlock") {
      return isOutlineExampleRow(scenario) && scenario.examplesBlockLineNumber === ref.line &&
        (scenario.examplesBlockName ?? "") === (ref.examplesBlockName ?? "") &&
        (ref.outlineName === undefined || scenario.outlineName === ref.outlineName);
    }
    return scenario.isScenarioOutline
      ? ref.kind === "outline" && scenario.outlineLineNumber === ref.line && scenario.outlineName === ref.name
      : ref.kind === "scenario" && scenario.lineNumber === ref.line && scenario.name === ref.name;
  }) ?? false;
}

// The one guard on a recorded scenario. A remote create asks it first, so no test is made that the tag
// write would then refuse.
export function tagTarget(doc: vscode.TextDocument, scenario: ScenarioRef): { lines: string[] } | { error: string } {
  if (doc.isDirty || doc.isClosed) {return { error: "Save and reopen the feature before trying again." };}
  const text = doc.getText();
  return declarationHolds(text, scenario) ? { lines: text.split("\n") } : { error: "Feature declaration changed" };
}

/** Why no test can be named after this scenario: the parser's stand-in name must not become a remote title. */
export function titleRefusal(doc: vscode.TextDocument, scenario: ScenarioRef): string | undefined {
  const text = doc.getText();
  return opensScenario(text.split("\n")[scenario.line - 1], "") && declarationHolds(text, scenario)
    ? "Give the scenario a title before creating a test from it." : undefined;
}

/** What a remote create may send: text from a read the guard has checked. Throws the reason when there is none. */
export async function readCreateSource(scenario: ScenarioRef, grammar: KeyGrammar): Promise<{ doc: vscode.TextDocument; gherkin: string }> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(scenario.filePath));
  const target = tagTarget(doc, scenario);
  if ("error" in target) {throw new Error(target.error);}
  if (scenario.kind === "examplesBlock") {throw new Error("Create the test from the scenario outline.");}
  const refusal = titleRefusal(doc, scenario) ?? inheritedTestRefusal(target.lines, scenario.line, grammar);
  if (refusal) {throw new Error(refusal);}
  return { doc, gherkin: scenarioGherkinSlice(target.lines, scenario.line) };
}

interface TagWriteOptions {
  readonly reviewCurrent?: () => boolean;
  readonly ownsConnection?: () => boolean;
  // Hears why the guard turned the scenario down, before anything was written.
  readonly onRefused?: (reason: string) => void;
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
  { reviewCurrent, ownsConnection, onRefused }: TagWriteOptions
): Promise<TagWrite<Written>> {
  const uri = vscode.Uri.file(scenario.filePath);
  const doc = await vscode.workspace.openTextDocument(uri);
  const target = tagTarget(doc, scenario);
  if ("error" in target) {
    if (reviewCurrent) {throw new Error(target.error);}
    onRefused?.(target.error);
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
  { sourceCurrent, override, ...options }: { readonly sourceCurrent?: () => boolean; readonly override?: boolean } & Omit<TagWriteOptions, "reviewCurrent"> = {}
): Promise<TagWrite<"inserted">> {
  return insertTags(scenario, workspaceTrust, (lines) => {
    if (sourceCurrent && !sourceCurrent()) {return "rejected";}
    const refusal = inheritedTestRefusal(lines, scenario.line, grammar, key);
    if (refusal) {
      options.onRefused?.(refusal);
      return "rejected";
    }
    return computeLinkEdit(lines, scenario.line, key, grammar, grammar.testPrefix, override);
  }, options);
}

// A story may cover several requirements. Add the reviewed tags together without remapping any.
export function addStoryTags(
  scenario: ScenarioRef, tags: readonly string[], workspaceTrust: WorkspaceTrust, current: () => boolean
): Promise<TagWrite<"inserted">> {
  return insertTags(scenario, workspaceTrust, (lines) => appendTags(lines, scenario.line, tags.join(" ")), { reviewCurrent: current });
}

function insertTags(
  scenario: ScenarioRef, workspaceTrust: WorkspaceTrust, plan: (lines: readonly string[]) => LinkEdit | "rejected",
  options: TagWriteOptions
): Promise<TagWrite<"inserted">> {
  return writeTagEdit(scenario, "inserted", (doc, uri, lines) => {
    const edit = plan(lines);
    if (edit === "rejected") {return edit;}
    if (edit.kind === "unchanged") {
      return undefined;
    }
    const wsEdit = new vscode.WorkspaceEdit();
    const written = edit.text.split("\n");
    let shift = 1;
    if (edit.kind === "insertLine") {
      const eol = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
      wsEdit.insert(uri, new vscode.Position(edit.line, 0), `${edit.text}${eol}`);
    } else {
      // Range from the document's own line length (EOL-excluded), never the "\n"-split string, so a
      // CRLF line's trailing "\r" is never dragged into the replacement.
      const lastLine = edit.lastLine ?? edit.line;
      wsEdit.replace(uri, new vscode.Range(edit.line, 0, lastLine, doc.lineAt(lastLine).text.length), edit.text);
      shift = written.length - (lastLine - edit.line + 1);
    }
    const restore = options.ownsConnection ? prepareTagRestore(uri, lines, edit, doc.eol) : undefined;
    return {
      edit: wsEdit,
      next: { ...scenario, line: scenario.line + shift },
      stillApplied: (saved) => written.every((text, i) => saved[edit.line + i]?.trim() === text.trim()),
      ...(restore ? { restore } : {}),
    };
  }, workspaceTrust, options);
}

function prepareTagRestore(uri: vscode.Uri, lines: readonly string[], change: Exclude<LinkEdit, { kind: "unchanged" }>, documentEol: vscode.EndOfLine): NonNullable<PreparedTagEdit["restore"]> {
  const edit = new vscode.WorkspaceEdit();
  const applied = [...lines];
  if (change.kind === "insertLine") {
    edit.delete(uri, new vscode.Range(change.line, 0, change.line + 1, 0));
    applied.splice(change.line, 0, change.text + (documentEol === vscode.EndOfLine.CRLF ? "\r" : ""));
  } else {
    const original = lines.slice(change.line, (change.lastLine ?? change.line) + 1);
    const written = change.text.split("\n");
    edit.replace(uri, new vscode.Range(change.line, 0, change.line + written.length - 1, written.at(-1)?.length ?? 0), stripCr(original.join("\n")));
    applied.splice(change.line, original.length, change.text + (original.at(-1)?.endsWith("\r") ? "\r" : ""));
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
  onRemoved?: (ref: ScenarioRef) => void,
  options: Pick<TagWriteOptions, "onRefused"> = {}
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
  }, workspaceTrust, options);
  if (result === "removed") {onRemoved?.(next);}
  return result;
}
