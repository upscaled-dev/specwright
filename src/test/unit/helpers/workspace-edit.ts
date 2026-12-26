import * as vscode from "vscode";
import { vi } from "vitest";

export interface EditEntry {
  op: string;
  range?: { start: { line: number }; end?: { line: number } };
  position?: { line: number };
  text: string;
}

// Replays the entries a stubbed WorkspaceEdit recorded so a test can assert the resulting file
// byte-exactly, EOLs included, rather than the shape of the edit.
export function applyWsEdit(text: string, entries: EditEntry[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const parts = text.split(eol);
  for (const e of entries) {
    if (e.op === "insert" && e.position) {
      const content = e.text.endsWith(eol) ? e.text.slice(0, -eol.length) : e.text;
      parts.splice(e.position.line, 0, content);
    } else if (e.op === "replace" && e.range) {
      parts[e.range.start.line] = e.text;
    } else if (e.op === "delete" && e.range?.end) {
      parts.splice(e.range.start.line, e.range.end.line - e.range.start.line);
    }
  }
  return parts.join(eol);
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
