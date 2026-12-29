import * as vscode from "vscode";
import type { ExecutionDiagnostic } from "../core/run-contracts";

export function discoveryWarning(diagnostics: readonly ExecutionDiagnostic[]): string | undefined {
  const issues = diagnostics.filter(item => item.severity !== "info");
  const first = issues[0];
  if (!first) {return undefined;}
  const more = issues.length > 1 ? ` (+${issues.length - 1} more)` : "";
  return `Test discovery is incomplete. ${first.message}${more}`;
}

/** Publish only diagnostics from the discovery pass that supplied the visible tests. */
export class DiscoveryWarnings {
  private readonly problems = vscode.languages.createDiagnosticCollection("specwright-discovery");
  private diagnostics: readonly ExecutionDiagnostic[] = [];

  public get message(): string | undefined {return discoveryWarning(this.diagnostics);}

  public updateFile(filePath: string, issue?: ExecutionDiagnostic): void {
    if (!issue && this.diagnostics.length === 0) {return;}
    const next = this.diagnostics.filter(item => item.filePath !== filePath);
    if (issue) {next.push(issue);}
    this.update(next);
  }

  public update(diagnostics: readonly ExecutionDiagnostic[]): void {
    this.problems.clear();
    for (const { filePath, severity, message, code } of diagnostics) {
      if (!filePath || severity === "info") {continue;}
      const problem = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), message,
        severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
      problem.source = "Specwright";
      problem.code = code;
      this.problems.set(vscode.Uri.file(filePath), [problem]);
    }
    const summary = discoveryWarning(diagnostics);
    if (summary && summary !== this.message) {vscode.window.showWarningMessage(summary);}
    this.diagnostics = diagnostics;
  }

  public dispose(): void {this.problems.dispose();}
}
