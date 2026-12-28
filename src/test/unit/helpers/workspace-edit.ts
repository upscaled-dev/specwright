import * as vscode from "vscode";
import { vi } from "vitest";
import { stripCr } from "../../../parsers/gherkin-slice";

interface EditPosition {
  line: number;
  character: number;
}

export interface EditEntry {
  op: string;
  range?: { start: EditPosition; end: EditPosition };
  position?: EditPosition;
  text: string;
}

// Clamped to the line and the document, as an editor does.
function offsetAt(text: string, { line, character }: EditPosition): number {
  const lines = text.split("\n");
  if (line >= lines.length) {return text.length;}
  const before = lines.slice(0, line).reduce((total, each) => total + each.length + 1, 0);
  return before + Math.min(character, stripCr(lines[line] ?? "").length);
}

// Replays the entry a stubbed WorkspaceEdit recorded for one file so a test can assert the resulting file
// byte-exactly, EOLs included, rather than the shape of the edit.
export function applyWsEdit(text: string, entries: EditEntry[]): string {
  // VS Code reads every entry against the original text, which this replay does not model.
  if (entries.length > 1) {throw new Error("applyWsEdit replays one entry per file");}
  const [entry] = entries;
  const start = entry?.range?.start ?? entry?.position;
  if (!entry || !start) {return text;}
  return text.slice(0, offsetAt(text, start)) + entry.text + text.slice(offsetAt(text, entry.range?.end ?? start));
}

export function editableDocument(initial: string, filePath = "/ws/a.feature") {
  let text = initial;
  const eol = initial.includes("\r\n") ? "\r\n" : "\n";
  const doc = {
    uri: vscode.Uri.file(filePath),
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: eol === "\r\n" ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
    getText: () => text,
    lineAt: (line: number) => ({
      text: text.split(eol)[line] ?? "",
      rangeIncludingLineBreak: new vscode.Range(line, 0, line + 1, 0),
    }),
    save: vi.fn(async () => {
      doc.isDirty = false;
      return true;
    }),
  };
  const setText = (value: string): void => {
    text = value;
    doc.version++;
    doc.isDirty = true;
  };
  return {
    doc,
    setText,
    applyEdit: (edit: vscode.WorkspaceEdit): boolean => {
      setText(applyWsEdit(text, (edit as unknown as { __entries: EditEntry[] }).__entries));
      return true;
    },
  };
}

export function stubEditableDocument(initial: string, filePath?: string) {
  const editor = editableDocument(initial, filePath);
  vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(editor.doc as unknown as vscode.TextDocument);
  const apply = vi.spyOn(vscode.workspace, "applyEdit").mockImplementation(async (edit) => editor.applyEdit(edit));
  return { ...editor, apply };
}
