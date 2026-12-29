import * as vscode from "vscode";
import type { ConnectionTreeStatus } from "../connections/connections-panel";

type Destination = {
  readonly label: string;
  readonly command: string;
  readonly icon: string;
  readonly arguments?: unknown[];
};

type ConnectionSource = {
  readonly onDidChange: vscode.Event<void>;
  treeStatus(): Promise<ConnectionTreeStatus>;
};

type NavigationNode = Destination | { readonly label: "Connections" } | {
  readonly label: "Jira Cloud (Defects)" | "Xray";
  readonly description: string;
};

const DESTINATIONS = {
  workspace: [
    { label: "Overview", command: "playwrightBddRunner.openWorkspaceOverview", icon: "home" },
    { label: "Story Explorer", command: "playwrightBddRunner.openStoryExplorer", icon: "book" },
    { label: "Coverage", command: "playwrightBddRunner.openCoverage", icon: "checklist" },
  ],
  automation: [
    { label: "Framework Map", command: "playwrightBddRunner.openFrameworkMap", icon: "type-hierarchy" },
    { label: "Impact Analysis", command: "playwrightBddRunner.reviewImpact", icon: "pulse" },
    { label: "Test Explorer", command: "playwrightBddRunner.openTesting", icon: "beaker" },
  ],
  quality: [
    { label: "Test Insights", command: "playwrightBddRunner.openTestInsights", icon: "graph" },
    { label: "Defects", command: "playwrightBddRunner.showDefects", icon: "bug" },
  ],
  settings: [
    { label: "Specwright Settings", command: "workbench.action.openSettings", icon: "settings-gear", arguments: ["@ext:upscaled-dev.specwright"] },
  ],
} as const satisfies Record<string, readonly Destination[]>;

type WorkspaceNavigationPanel = keyof typeof DESTINATIONS;

export class WorkspaceNavigationTreeDataProvider implements vscode.TreeDataProvider<NavigationNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<NavigationNode | undefined>();
  public readonly onDidChangeTreeData = this.changed.event;
  private connectionSource: ConnectionSource | undefined;
  private connectionSubscription: vscode.Disposable | undefined;

  constructor(private readonly panel: WorkspaceNavigationPanel) {}

  public setConnectionSource(source: ConnectionSource): void {
    this.connectionSubscription?.dispose();
    this.connectionSource = source;
    this.connectionSubscription = source.onDidChange(() => this.changed.fire(undefined));
    this.changed.fire(undefined);
  }

  public dispose(): void {
    this.connectionSubscription?.dispose();
    this.changed.dispose();
  }

  public getTreeItem(node: NavigationNode): vscode.TreeItem {
    const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
    if (node.label === "Connections") {
      item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
      item.iconPath = new vscode.ThemeIcon("plug");
      item.command = { command: "playwrightBddRunner.openConnections", title: node.label };
      return item;
    }
    if ("description" in node) {
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon(node.label === "Xray" ? "beaker" : "bug");
      item.command = { command: "playwrightBddRunner.openConnections", title: node.label };
      return item;
    }
    const destination = node as Destination;
    item.iconPath = new vscode.ThemeIcon(destination.icon);
    item.command = destination.arguments
      ? { command: destination.command, title: destination.label, arguments: destination.arguments }
      : { command: destination.command, title: destination.label };
    return item;
  }

  public getChildren(): NavigationNode[];
  public getChildren(node: NavigationNode): vscode.ProviderResult<NavigationNode[]>;
  public getChildren(node?: NavigationNode): vscode.ProviderResult<NavigationNode[]> {
    if (this.panel !== "settings") {return [...DESTINATIONS[this.panel]];}
    if (node?.label === "Connections") {
      return this.connectionChildren();
    }
    return [...DESTINATIONS.settings, { label: "Connections" }];
  }

  private async connectionChildren(): Promise<NavigationNode[]> {
    const status = await this.connectionSource?.treeStatus().catch(() => undefined);
    return [
      { label: "Jira Cloud (Defects)", description: status?.jira ?? "Unavailable" },
      { label: "Xray", description: status?.xray ?? "Unavailable" },
    ];
  }
}
