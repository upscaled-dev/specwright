import type * as vscode from "vscode";
import type { Scenario } from "../types";

export function visitDiscoveredLeaves(
  items: vscode.TestItemCollection,
  scenarios: ReadonlyMap<string, Scenario>,
  visit: (item: vscode.TestItem, scenario: Scenario) => void,
): void {
  items.forEach(item => {
    if (item.children.size) {visitDiscoveredLeaves(item.children, scenarios, visit); return;}
    const scenario = scenarios.get(item.id);
    if (scenario && item.uri) {visit(item, scenario);}
  });
}
