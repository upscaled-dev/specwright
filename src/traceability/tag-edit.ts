import * as vscode from "vscode";
import { FeatureParser, isOutlineExampleRow } from "../parsers/feature-parser";
import { docStringMask, opensScenario, scenarioGherkinSlice, stripCr } from "../parsers/gherkin-slice";
import { collectTagNames } from "../parsers/tag-regex";
import { KeyGrammar } from "./contracts";
import {
  addedInheritedTestKeys, appendTags, computeLinkEdit, computeUnlinkEdit, inheritedTestRefusal, ownTags, ownTestKeys, testKeys, type LinkEdit,
} from "./link-scenario";
import type { ScenarioRef } from "./scenario-ref";
import type { WorkspaceTrust } from "../core/workspace-trust";
import type { Logger } from "../utils/logger";
import { plural } from "../utils/text";

// What a tag write can answer: the caller's success label, the file already saying it, or a refusal.
export type TagWrite<Written extends string> = Written | "unchanged" | "rejected";

// Quiet, because the board's own parse already logged this file and a real Logger opens an output channel.
const parser = FeatureParser.create({ warn: () => undefined, error: () => undefined } as unknown as Logger);

// Declaration lines, top to bottom, with the steps under each.
type Declarations = ReadonlyMap<number, readonly string[]>;

// The parser built the ref, untitled scenarios included, so the parser says which lines declare it or a namesake:
// the same ref but for the line.
function declarations(text: string, ref: ScenarioRef): Declarations {
  return new Map(parser.parseFeatureContent(text)?.scenarios.flatMap((scenario): Array<[number, readonly string[]]> => {
    if (ref.kind === "examplesBlock") {
      return isOutlineExampleRow(scenario) && (scenario.examplesBlockName ?? "") === (ref.examplesBlockName ?? "") &&
        (ref.outlineName === undefined || scenario.outlineName === ref.outlineName)
        ? [[scenario.examplesBlockLineNumber, scenario.steps]] : [];
    }
    if (scenario.isScenarioOutline) {
      return ref.kind === "outline" && scenario.outlineName === ref.name ? [[scenario.outlineLineNumber, scenario.steps]] : [];
    }
    return ref.kind === "scenario" && scenario.name === ref.name ? [[scenario.lineNumber, scenario.steps]] : [];
  }));
}

// Formatting moves a scenario but keeps its name and steps. Twins that share both are told apart by their order,
// which proves nothing once one is gained or lost.
function lineAfterSave(before: Declarations, after: Declarations, line: number): number | undefined {
  const text = (steps: readonly string[] = []): string => steps.map((step) => step.replaceAll(/\s+/g, " ")).join("\n");
  const twins = (declared: Declarations): number[] =>
    [...declared.keys()].filter((at) => text(declared.get(at)) === text(before.get(line)));
  const from = twins(before);
  const to = twins(after);
  return to.length === from.length ? to[from.indexOf(line)] : undefined;
}

// The one guard on a recorded scenario. A remote create asks it first, so no test is made that the tag
// write would then refuse. Its line must still declare it, unless `recordedIn` gives the text the line was
// recorded in: then the scenario may have moved since.
export function tagTarget(
  doc: vscode.TextDocument, scenario: ScenarioRef, recordedIn?: string
): { lines: string[]; ref: ScenarioRef } | { error: string } {
  if (doc.isDirty || doc.isClosed) {return { error: "Save and reopen the feature before trying again." };}
  const text = doc.getText();
  const declared = declarations(text, scenario);
  const line = recordedIn === undefined ? scenario.line : lineAfterSave(declarations(recordedIn, scenario), declared, scenario.line);
  return line !== undefined && declared.has(line) ? { lines: text.split("\n"), ref: { ...scenario, line } }
    : { error: "Feature declaration changed" };
}

/** Why no test can be named after this scenario: the parser's stand-in name must not become a remote title. */
export function titleRefusal(doc: vscode.TextDocument, scenario: ScenarioRef): string | undefined {
  const text = doc.getText();
  return opensScenario(text.split("\n")[scenario.line - 1], "") && declarations(text, scenario).has(scenario.line)
    ? "Give the scenario a title before creating a test from it." : undefined;
}

// A batch works from the board's untagged scenarios, so it leaves one that was tagged since alone.
function ownTestRefusal(lines: readonly string[], line: number, grammar: KeyGrammar): string | undefined {
  const keys = [...new Set(ownTestKeys(lines, line, grammar))];
  return keys.length === 0 ? undefined : `the scenario already has ${plural(keys.length, "a test tag", "these test tags")}: ${keys.join(", ")}.`;
}

/**
 * What a remote create may send: text from a read the guard has checked. Throws the reason when there is none.
 * `untaggedIn` is the saved text that listed the scenario as untagged: it is found again from there, and
 * turned down if it has a test tag by now.
 */
export async function readCreateSource(
  scenario: ScenarioRef, grammar: KeyGrammar, untaggedIn?: string
): Promise<{ doc: vscode.TextDocument; gherkin: string }> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(scenario.filePath));
  const target = tagTarget(doc, scenario, untaggedIn);
  if ("error" in target) {throw new Error(target.error);}
  if (scenario.kind === "examplesBlock") {throw new Error("Create the test from the scenario outline.");}
  const { lines, ref } = target;
  const refusal = titleRefusal(doc, ref) ?? (untaggedIn === undefined ? undefined : ownTestRefusal(lines, ref.line, grammar)) ??
    inheritedTestRefusal(lines, ref.line, grammar);
  if (refusal) {throw new Error(refusal);}
  return { doc, gherkin: scenarioGherkinSlice(lines, ref.line) };
}

const CHANGED_DURING_EDIT = "the file changed while the tag was being updated. Check the scenario's tags.";

// One test tag per scenario, so a save may not bring in a key that our edit did not leave.
function addedKeyRefusal(left: ReadonlySet<string>, saved: ReadonlySet<string>): string | undefined {
  const keys = [...saved];
  if (keys.every((key) => left.has(key))) {return undefined;}
  return keys.length === 1 ? `saving the file left the scenario linked to ${keys[0]} through a test tag on it, its Feature or its Rule.`
    : `saving the file left the scenario with these test tags, including any on its Feature or Rule: ${keys.join(", ")}. Keep the one you want and remove any others.`;
}

interface TagWriteOptions {
  // The text the scenario's line was recorded in, when the file may have moved it since. See `tagTarget`.
  readonly recordedIn?: string | undefined;
  readonly reviewCurrent?: () => boolean;
  readonly ownsConnection?: () => boolean;
  // Hears why the scenario was turned down, or, with `applied`, how a save changed the file after our edit.
  readonly onRefused?: (reason: string, applied?: boolean) => void;
  // Hears where the scenario stands and what text was observed once our edit reached the file.
  readonly onMoved?: ((target: { ref: ScenarioRef; lines: readonly string[] } | undefined) => void) | undefined;
}

interface PreparedTagEdit {
  readonly edit: vscode.WorkspaceEdit;
  readonly next: ScenarioRef;
  // Why the saved text does not hold what our edit left, or undefined when it does.
  lost(left: readonly string[], saved: readonly string[], line: number): string | undefined;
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
  build: (doc: vscode.TextDocument, uri: vscode.Uri, lines: readonly string[], ref: ScenarioRef) => PreparedTagEdit | "rejected" | undefined,
  workspaceTrust: WorkspaceTrust,
  { recordedIn, reviewCurrent, ownsConnection, onRefused, onMoved }: TagWriteOptions
): Promise<TagWrite<Written>> {
  const uri = vscode.Uri.file(scenario.filePath);
  const doc = await vscode.workspace.openTextDocument(uri);
  const target = tagTarget(doc, scenario, recordedIn);
  if ("error" in target) {
    if (reviewCurrent) {throw new Error(target.error);}
    onRefused?.(target.error);
    return "rejected";
  }
  if (reviewCurrent && !reviewCurrent()) {throw new Error("Stale scenario");}
  if (ownsConnection && !ownsConnection()) {return "rejected";}
  const version = doc.version;
  const change = build(doc, uri, target.lines, target.ref);
  if (change === "rejected") {return change;}
  if (!change) {return "unchanged";}
  workspaceTrust.require();
  let applied = false;
  // The text our edit left, once nothing else is known to have changed it.
  let left: string | undefined;
  const lineNow = (text: string): number | undefined => {
    if (left === undefined || doc.isClosed) {return undefined;}
    return doc.version === version + 1 ? change.next.line
      : lineAfterSave(declarations(left, change.next), declarations(text, change.next), change.next.line);
  };
  try {
    applied = await vscode.workspace.applyEdit(change.edit);
    if (!applied || (ownsConnection && !ownsConnection())) {return "rejected";}
    // The edit should advance the version once. Concurrent edits and undo can also leave a clean buffer.
    if (doc.isClosed || doc.version !== version + 1) {
      if (!doc.isClosed && !doc.isDirty) {onRefused?.(CHANGED_DURING_EDIT, true);}
      return "rejected";
    }
    left = doc.getText();
    // Autosave can finish while the edit is pending.
    if (!doc.isDirty) {return written;}
    if (reviewCurrent && !reviewCurrent()) {return "rejected";}
    workspaceTrust.require();
    if (!(await doc.save()) || doc.isClosed || (ownsConnection && !ownsConnection())) {return "rejected";}
    if (doc.version === version + 1) {return written;}
    // Save participants can rewrite the text. Find the scenario again and check its tags there.
    const saved = doc.getText();
    const line = doc.isDirty ? undefined : lineNow(saved);
    const reason = line === undefined ? CHANGED_DURING_EDIT : change.lost(left.split("\n"), saved.split("\n"), line);
    if (reason === undefined) {return written;}
    onRefused?.(reason, true);
    return "rejected";
  } catch (error) {
    if (ownsConnection && !ownsConnection()) {return "rejected";}
    throw error;
  } finally {
    if (applied && change.restore && ownsConnection && !ownsConnection()) {
      await restoreOwnTagEdit(doc, version, change.restore, workspaceTrust);
    }
    if (applied && onMoved) {
      const saved = doc.getText();
      const line = lineNow(saved);
      onMoved(line === undefined ? undefined : { ref: { ...change.next, line }, lines: saved.split("\n") });
    }
  }
}

// The idempotent `@TEST_<key>` insert, shared by linking an existing test and authoring a new one. `untaggedIn`
// means what it does in `readCreateSource`; without it a tag already there is replaced.
export function applyTagInsert(
  scenario: ScenarioRef,
  key: string,
  grammar: KeyGrammar,
  workspaceTrust: WorkspaceTrust,
  { sourceCurrent, override, untaggedIn, ...options }: {
    readonly sourceCurrent?: () => boolean; readonly override?: boolean; readonly untaggedIn?: string;
  } & Omit<TagWriteOptions, "reviewCurrent" | "recordedIn"> = {}
): Promise<TagWrite<"inserted">> {
  return insertTags(scenario, workspaceTrust, (lines, line) => {
    if (sourceCurrent && !sourceCurrent()) {return "rejected";}
    const refusal = (untaggedIn === undefined ? undefined : ownTestRefusal(lines, line, grammar)) ?? inheritedTestRefusal(lines, line, grammar, key);
    if (refusal) {
      options.onRefused?.(refusal);
      return "rejected";
    }
    return computeLinkEdit(lines, line, key, grammar, grammar.testPrefix, override);
  }, { ...options, recordedIn: untaggedIn }, grammar);
}

// A story may cover several requirements. Add the reviewed tags together without remapping any.
export function addStoryTags(
  scenario: ScenarioRef, tags: readonly string[], workspaceTrust: WorkspaceTrust, current: () => boolean
): Promise<TagWrite<"inserted">> {
  return insertTags(scenario, workspaceTrust, (lines, line) => appendTags(lines, line, tags.join(" ")), { reviewCurrent: current });
}

function insertTags(
  scenario: ScenarioRef, workspaceTrust: WorkspaceTrust, plan: (lines: readonly string[], line: number) => LinkEdit | "rejected",
  options: TagWriteOptions, grammar?: KeyGrammar
): Promise<TagWrite<"inserted">> {
  return writeTagEdit(scenario, "inserted", (doc, uri, lines, ref) => {
    const edit = plan(lines, ref.line);
    if (edit === "rejected") {return edit;}
    if (edit.kind === "refused") {
      options.onRefused?.(edit.reason);
      return "rejected";
    }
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
    const next = { ...ref, line: ref.line + shift };
    return {
      edit: wsEdit,
      next,
      lost: (left, saved, line) => {
        const own = ownTags(saved, line);
        return (grammar && addedKeyRefusal(testKeys(left, next.line, grammar), testKeys(saved, line, grammar))) ??
          ([...collectTagNames(written, docStringMask(written))].every((tag) => own.has(tag)) ? undefined : CHANGED_DURING_EDIT);
      },
      ...(restore ? { restore } : {}),
    };
  }, workspaceTrust, options);
}

function prepareTagRestore(uri: vscode.Uri, lines: readonly string[], change: Extract<LinkEdit, { kind: "insertLine" | "replaceLine" }>, documentEol: vscode.EndOfLine): NonNullable<PreparedTagEdit["restore"]> {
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
export function applyTagRemove(
  scenario: ScenarioRef,
  key: string,
  grammar: KeyGrammar,
  workspaceTrust: WorkspaceTrust,
  onMoved?: TagWriteOptions["onMoved"],
  options: Pick<TagWriteOptions, "onRefused"> = {}
): Promise<TagWrite<"removed">> {
  return writeTagEdit(scenario, "removed", (doc, uri, lines) => {
    const edit = computeUnlinkEdit(lines, scenario.line, key, grammar);
    if (edit.kind === "refused") {
      options.onRefused?.(edit.reason);
      return "rejected";
    }
    if (edit.kind === "unchanged") {
      return undefined;
    }
    const wsEdit = new vscode.WorkspaceEdit();
    let next = scenario;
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
      lost: (left, saved, line) => {
        const before = testKeys(left, next.line, grammar);
        const after = testKeys(saved, line, grammar);
        const unlinked = grammar.canonicalizeKey(key);
        const copies = (lines: readonly string[], at: number): number =>
          ownTestKeys(lines, at, grammar).filter((own) => own === unlinked).length;
        const addedInherited = addedInheritedTestKeys({ lines: left, line: next.line }, { lines: saved, line }, grammar);
        // Saving can move remaining copies. An enclosing declaration that already carried the key can keep it.
        return copies(saved, line) > copies(left, next.line) || (after.has(unlinked) && !before.has(unlinked)) || addedInherited.has(unlinked)
          ? `the scenario still has a test tag for ${key} after the file was saved. Check the tags above the scenario, its Feature and its Rule.`
          : addedKeyRefusal(before, after) ?? addedKeyRefusal(new Set(), addedInherited);
      },
    };
  }, workspaceTrust, { ...options, onMoved });
}
