import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ProviderRegistry } from "../../core/provider-registry";
import type { ExtensionConfig } from "../../core/extension-config";
import type { FeatureParser } from "../../parsers/feature-parser";
import { WorkspaceNavigationTreeDataProvider } from "../../providers/workspace-navigation-tree-data-provider";
import type { Logger } from "../../utils/logger";

type View = { id: string; name: string; when?: string; visibility?: string; initialSize?: number };
type PackageJson = {
  contributes: {
    commands: Array<{ command: string }>;
    views: { specwright: View[] };
    menus: { "view/title": Array<{ command: string; when?: string }> };
  };
};

const manifest = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8"),
) as PackageJson;

describe("Specwright native navigation views", () => {
  it("contributes independent panels in the expected order and preserves the existing Steps gate", () => {
    const views = manifest.contributes.views.specwright;
    expect(views.map((view) => view.id)).toEqual([
      "playwrightBddRunner.workspace",
      "playwrightBddRunner.automation",
      "playwrightBddRunner.stepsExplorer",
      "playwrightBddRunner.quality",
      "playwrightBddRunner.traceability",
      "playwrightBddRunner.settings",
    ]);
    expect(views.map((view) => view.name)).toEqual([
      "Workspace", "Automation", "Step Definitions", "Quality", "Traceability", "Settings",
    ]);
    expect(views.find((view) => view.id === "playwrightBddRunner.automation")).toMatchObject({
      visibility: "visible", initialSize: 1,
    });
    expect(views.find((view) => view.id === "playwrightBddRunner.stepsExplorer")).toMatchObject({
      when: "config.playwrightBddRunner.enableStepsPanel", initialSize: 4,
    });
    expect(views.find((view) => view.id === "playwrightBddRunner.quality")).toMatchObject({
      visibility: "visible", initialSize: 1,
    });
    expect(views.find((view) => view.id === "playwrightBddRunner.settings")).toMatchObject({
      visibility: "collapsed", initialSize: 1,
    });
    expect(manifest.contributes.commands.map(({ command }) => command)).toContain("playwrightBddRunner.openSteps");
    expect(manifest.contributes.menus["view/title"].filter(({ when }) => when === "view == playwrightBddRunner.stepsExplorer")
      .map(({ command }) => command)).toEqual([
      "playwrightBddRunner.refreshStepsPanel",
      "playwrightBddRunner.exportSteps",
      "playwrightBddRunner.exportScenarios",
    ]);
  });

  it("registers flat providers for navigation panels only", () => {
    const register = vi.spyOn(vscode.window, "registerTreeDataProvider");
    const config = { addChangeListener: () => ({ dispose: () => {} }) } as unknown as ExtensionConfig;
    const registry = new ProviderRegistry(config, {} as FeatureParser, {} as Logger);

    try {
      expect(register.mock.calls.map(([viewId]) => viewId)).toEqual([
        "playwrightBddRunner.workspace",
        "playwrightBddRunner.automation",
        "playwrightBddRunner.quality",
        "playwrightBddRunner.settings",
      ]);
    } finally {
      registry.dispose();
      register.mockRestore();
    }
  });

  it.each([
    ["workspace", ["Overview", "Story Explorer", "Coverage"], ["playwrightBddRunner.openWorkspaceOverview", "playwrightBddRunner.openStoryExplorer", "playwrightBddRunner.openCoverage"], ["home", "book", "checklist"]],
    ["automation", ["Framework Map", "Impact Analysis", "Test Explorer"], ["playwrightBddRunner.openFrameworkMap", "playwrightBddRunner.reviewImpact", "playwrightBddRunner.openTesting"], ["type-hierarchy", "pulse", "beaker"]],
    ["quality", ["Test Insights", "Defects"], ["playwrightBddRunner.openTestInsights", "playwrightBddRunner.showDefects"], ["graph", "bug"]],
    ["settings", ["Specwright Settings", "Connections"], ["workbench.action.openSettings", "playwrightBddRunner.openConnections"], ["settings-gear", "plug"]],
  ] as const)("routes the %s panel through single-click themed rows", (panel, labels, commands, icons) => {
    const provider = new WorkspaceNavigationTreeDataProvider(panel);
    const items = provider.getChildren().map((node) => provider.getTreeItem(node));

    expect(items.map(({ label }) => label)).toEqual(labels);
    expect(items.map(({ command }) => (command as vscode.Command).command)).toEqual(commands);
    expect(items.map(({ iconPath }) => (iconPath as vscode.ThemeIcon).id)).toEqual(icons);
    expect(items.map(({ collapsibleState }) => collapsibleState)).toEqual(panel === "settings"
      ? [vscode.TreeItemCollapsibleState.None, vscode.TreeItemCollapsibleState.Collapsed]
      : items.map(() => vscode.TreeItemCollapsibleState.None));
    if (panel === "settings") {
      expect((items[0]?.command as vscode.Command).arguments).toEqual(["@ext:upscaled-dev.specwright"]);
    }
  });

  it("expands Connections into live Jira and Xray status rows that open the same editor", async () => {
    const provider = new WorkspaceNavigationTreeDataProvider("settings");
    provider.setConnectionSource({
      onDidChange: () => ({ dispose: () => {} }),
      treeStatus: async () => ({ jira: "Verified", xray: "Credentials saved" }),
    });
    const root = provider.getChildren().find((node) => node.label === "Connections")!;
    const items = await provider.getChildren(root);
    const rendered = (items ?? []).map((node) => provider.getTreeItem(node));

    expect(rendered.map(({ label, description }) => [label, description])).toEqual([
      ["Jira Cloud (Defects)", "Verified"], ["Xray", "Credentials saved"],
    ]);
    expect(rendered.map(({ command }) => (command as vscode.Command).command)).toEqual([
      "playwrightBddRunner.openConnections", "playwrightBddRunner.openConnections",
    ]);
  });
});
