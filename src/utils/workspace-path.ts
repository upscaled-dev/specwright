import * as vscode from "vscode";
import { workspaceRelativePath } from "./working-dir";

export function toWorkspaceRelative(
  filePath: string,
  caseInsensitive: boolean = process.platform === "win32"
): string {
  return workspaceRelativePath(filePath, vscode.workspace.workspaceFolders, caseInsensitive);
}
