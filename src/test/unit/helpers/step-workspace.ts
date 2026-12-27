import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { vi } from "vitest";
import { ExtensionConfig } from "../../../core/extension-config";
import { StepResolver } from "../../../providers/step-resolver";
import { StepUsageIndex } from "../../../providers/step-usage-index";
import { Logger } from "../../../utils/logger";
import { fakeDoc } from "./command-manager-harness";

export const STEPS = "checkout.steps.ts";
export const FEATURE = "checkout.feature";

/** Saved step and feature files on disk, read by the real resolver and usage index. */
export function stepWorkspace(steps: string, feature: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "step-workspace-"));
  const uriOf = (name: string): vscode.Uri => vscode.Uri.file(path.join(root, name));
  fs.writeFileSync(uriOf(STEPS).fsPath, steps);
  fs.writeFileSync(uriOf(FEATURE).fsPath, feature);
  vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (pattern) =>
    [uriOf(String(pattern).endsWith(".feature") ? FEATURE : STEPS)]);
  vi.spyOn(vscode.workspace.fs, "readFile").mockImplementation(async (uri) => fs.readFileSync(uri.fsPath));

  const resolver = new StepResolver();
  const config = { testFilePattern: "**/*.feature", stepDefinitionPaths: ["**/*.steps.ts"] } as unknown as ExtensionConfig;
  const index = new StepUsageIndex(config, resolver, Logger.create());
  return {
    resolver,
    index,
    globs: config.stepDefinitionPaths,
    document: (name: string, text = fs.readFileSync(uriOf(name).fsPath, "utf-8")): vscode.TextDocument =>
      ({ ...fakeDoc(text, uriOf(name).fsPath), fileName: uriOf(name).fsPath }),
    dispose: (): void => {
      index.dispose();
      resolver.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
