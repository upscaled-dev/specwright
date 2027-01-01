import * as vscode from "vscode";
import { sourceTextFingerprint } from "../traceability/file-version";
import { fileInFolder } from "../utils/working-dir";
import type { LocatedPlaywrightCase } from "../core/standard-playwright/collection";

export function playwrightSourceRange({ line, column }: Pick<LocatedPlaywrightCase, "line" | "column">): vscode.Range {
  return new vscode.Range(line - 1, column - 1, line - 1, column - 1);
}

export async function readPlaywrightSource(
  root: string, location: Pick<LocatedPlaywrightCase, "file" | "line" | "column" | "sourceFingerprint">,
): Promise<{ document: vscode.TextDocument; selection: vscode.Range }> {
  const file = await fileInFolder(location.file, root);
  if (!file) {throw new Error("The source moved outside the workspace.");}
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  const { line, column, sourceFingerprint } = location;
  if (document.isDirty || sourceTextFingerprint(document.getText()) !== sourceFingerprint ||
      line > document.lineCount || column > document.lineAt(line - 1).text.length) {
    throw new Error("The source location changed.");
  }
  return { document, selection: playwrightSourceRange(location) };
}
