import * as path from "node:path";
import * as vscode from "vscode";
import { isOutlineExampleRow } from "../parsers/scenario-display";
import { visitDiscoveredLeaves } from "../test-providers/discovered-leaves";
import type { PlaywrightBddTestProvider } from "../test-providers/playwright-bdd-test-provider";
import { excludedDirFragments, isUnderExcludedDir } from "../utils/discovery-excludes";
import { relativeChildPath } from "../utils/working-dir";
import type { MapNode } from "../webview/framework-map-protocol";
import { frameworkMapLabel, MAX_NODES, scenarioNodeId } from "./presentation";
import { portablePath } from "./storage";

export const focusUnavailable = "This test is no longer current. Refresh Testing and choose it again, or scan the folder.";

export interface FocusTarget {
  readonly node: MapNode;
  readonly version: string;
}

/** Discovery is a picker index only. The selected file and all step definitions are verified from disk. */
export function discoveredScenarios(folder: vscode.WorkspaceFolder, controller: Pick<vscode.TestController, "items">,
  provider: Pick<PlaywrightBddTestProvider, "hasCurrentDiscovery" | "testIdToScenarioMap" | "sourceVersionFor">): FocusTarget[] {
  if (!provider.hasCurrentDiscovery) {return [];}
  const excluded = excludedDirFragments(folder.uri);
  const targets = new Map<string, FocusTarget>();
  visitDiscoveredLeaves(controller.items, provider.testIdToScenarioMap, (item, scenario) => {
    const { uri } = item;
    const line = scenario.lineNumber;
    if (targets.size > MAX_NODES || uri?.scheme !== "file" || !uri.fsPath.endsWith(".feature")
      || uri.fsPath !== scenario.filePath || item.canResolveChildren || item.range?.start.line !== line - 1
      || vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== folder.uri.fsPath) {return;}
    const file = relativeChildPath(folder.uri.fsPath, uri.fsPath)?.split(path.sep).join("/");
    if (!file || !portablePath(file) || isUnderExcludedDir(`/${file}`, excluded)) {return;}
    const id = scenarioNodeId(file, line);
    if (targets.has(id)) {return;}
    const version = provider.sourceVersionFor(item);
    if (!version || (scenario.isScenarioOutline && !isOutlineExampleRow(scenario))) {return;}
    // Discovery titles for rows can include every cell, even secrets. Only the map parser can redact those.
    const type = scenario.isScenarioOutline ? "Example" : "Scenario";
    const title = frameworkMapLabel(scenario.isScenarioOutline ? scenario.outlineName : scenario.name) || type;
    targets.set(id, { node: { id, title, file, line, type }, version });
  });
  if (targets.size > MAX_NODES) {throw new Error("Framework Map exceeds the scenario limit. Narrow playwrightBddRunner.testFilePattern in Workspace settings.");}
  return [...targets.values()];
}
