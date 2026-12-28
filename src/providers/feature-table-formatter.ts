import * as vscode from "vscode";
import { docStringMask } from "../parsers/gherkin-slice";
import { findTableBlocks, formatTableBlock } from "./feature-table-formatter-helpers";

export class FeatureTableFormatter implements vscode.DocumentFormattingEditProvider {
  public provideDocumentFormattingEdits(document: vscode.TextDocument): vscode.TextEdit[] {
    const text = document.getText();
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    const blocks = findTableBlocks(lines, docStringMask(lines));

    const edits: vscode.TextEdit[] = [];
    for (const block of blocks) {
      const original = lines.slice(block.start, block.end + 1);
      const formatted = formatTableBlock(original);
      if (!formatted) {continue;}
      const range = new vscode.Range(block.start, 0, block.end, (lines[block.end] ?? "").length);
      edits.push(vscode.TextEdit.replace(range, formatted.join(newline)));
    }
    return edits;
  }
}
