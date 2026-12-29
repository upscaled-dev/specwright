import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { ExtensionConfig } from "../../core/extension-config";
import { TestDiscoveryManager } from "../../core/test-discovery-manager";
import { featurePatterns, findFeatureFilesInFolder } from "../../utils/feature-paths";
import { Logger } from "../../utils/logger";

describe("TestDiscoveryManager", () => {
  it("loads overlapping folder globs once per source and does not inherit paths from a parent folder", async () => {
    const before = vscode.workspace.workspaceFolders;
    const parent = { uri: vscode.Uri.file("/monorepo"), index: 0, name: "monorepo" };
    const child = { uri: vscode.Uri.file("/monorepo/packages/api"), index: 1, name: "api" };
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [parent, child];
    const ui = vscode.Uri.file("/monorepo/apps/shop/ui/cart.feature");
    const api = vscode.Uri.file("/monorepo/packages/api/checks/checkout.feature");
    const ignored = vscode.Uri.file("/monorepo/packages/api/ignored.feature");
    const scratch = vscode.Uri.file("/monorepo/apps/shop/ui/.vscode-test/copy.feature");
    const generated = vscode.Uri.file("/monorepo/packages/api/checks/generated/bdd/copied.feature");
    const defaults = vscode.workspace.getConfiguration();
    let paths = ["checks/**/*.feature", "checks/checkout.feature"];
    const settings = vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((_section, resource) =>
      ({
        ...defaults,
        get: (key: string, fallback: unknown) => {
          if (key === "testFilePattern" && resource === child.uri) {return [...paths];}
          return key === "featuresGenDir" ? "generated/bdd" : fallback;
        },
      } as vscode.WorkspaceConfiguration));
    const find = vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (include) => {
      if (typeof include === "string") {return [];}
      if (include.baseUri.fsPath === child.uri.fsPath) {return [generated, api];}
      return [ignored, scratch, api, ui];
    });
    const logger = Logger.create();
    const warn = vi.spyOn(logger, "warn");
    const manager = TestDiscoveryManager.create(logger, ExtensionConfig.create());
    try {
      await expect(manager.discoverTestFiles()).resolves.toEqual([ui.fsPath, api.fsPath]);
      expect(find).toHaveBeenCalledTimes(3);
      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({ pattern: "checks/**/*.feature", baseUri: expect.objectContaining({ fsPath: child.uri.fsPath }) }),
        expect.stringContaining("**/generated/bdd/**")
      );
      paths = [...paths].reverse();
      await expect(manager.discoverTestFiles()).resolves.toEqual([ui.fsPath, api.fsPath]);
      expect(find).toHaveBeenCalledTimes(3);

      paths = ["checks/**/*.feature", " "];
      await expect(manager.discoverTestFiles()).resolves.toEqual([ui.fsPath]);
      expect(find).toHaveBeenCalledTimes(4);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("testFilePattern for api"));
    } finally {
      manager.dispose();
      settings.mockRestore();
      find.mockRestore();
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = before;
    }
  });

  it("evicts old patterns and expires cached files before rediscovery", async () => {
    const folders = vscode.workspace.workspaceFolders;
    const logger = Logger.create();
    const debug = vi.spyOn(logger, "debug");
    const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([vscode.Uri.file("/workspace/features/checkout.feature")]);
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: vscode.Uri.file("/workspace") }];
    vi.useFakeTimers();
    try {
      const manager = TestDiscoveryManager.create(logger, ExtensionConfig.create());
      for (let index = 0; index <= 100; index += 1) {
        vi.setSystemTime(index);
        await manager.discoverTestFiles({ pattern: `features/checkout-${index}.feature` });
      }
      await manager.discoverTestFiles({ pattern: "features/checkout-1.feature" });
      expect(find).toHaveBeenCalledTimes(101);
      await manager.discoverTestFiles({ pattern: "features/checkout-0.feature" });
      expect(find).toHaveBeenCalledTimes(102);
      vi.setSystemTime(300_102);
      await expect(manager.discoverTestFiles({ pattern: "features/checkout-100.feature" }))
        .resolves.toEqual(["/workspace/features/checkout.feature"]);
      expect(find).toHaveBeenCalledTimes(103);
      expect(debug).toHaveBeenCalledWith("Cache cleanup completed", expect.objectContaining({ deletedEntries: 99, remainingEntries: 1 }));
    } finally {
      vi.useRealTimers();
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = folders;
      find.mockRestore();
      debug.mockRestore();
    }
  });
  it("records discovery duration as structured logger data", async () => {
    const logger = Logger.create();
    const info = vi.spyOn(logger, "info");
    vi.spyOn(vscode.workspace, "findFiles").mockResolvedValue([]);
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
      { uri: vscode.Uri.file("/workspace") },
    ];
    const manager = TestDiscoveryManager.create(logger, ExtensionConfig.create());

    try {
      await manager.discoverTestFiles({ pattern: "private/secret/**/*.feature" });
      expect(JSON.stringify(info.mock.calls)).not.toContain("private/secret");
      expect(info).toHaveBeenCalledWith(
        "Test discovery completed",
        expect.objectContaining({ durationMs: expect.any(Number) })
      );
    } finally {
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    }
  });
});

describe("bounded feature discovery", () => {
  it("counts distinct owned sources against the limit and stops between globs on cancellation", async () => {
    const before = vscode.workspace.workspaceFolders;
    const folder = { name: "app", uri: vscode.Uri.file("/app"), index: 0 };
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [folder];
    const first = vscode.Uri.file("/app/one/cart.feature");
    const second = vscode.Uri.file("/app/two/refund.feature");
    const find = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValueOnce([first]).mockResolvedValueOnce([second, first]);
    const source = new vscode.CancellationTokenSource();
    const patterns = featurePatterns(folder, ["two/**/*.feature", "one/**/*.feature"]);
    try {
      await expect(findFeatureFilesInFolder(folder, patterns, 2, source.token)).resolves.toEqual([first, second]);
      expect(find).toHaveBeenNthCalledWith(1, expect.objectContaining({ pattern: "one/**/*.feature" }), expect.any(String), 3, source.token);
      find.mockReset().mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);
      await expect(findFeatureFilesInFolder(folder, patterns, 1, source.token)).resolves.toBeUndefined();
      expect(find).toHaveBeenCalledTimes(2);

      find.mockReset().mockImplementation(async () => {
        source.cancel();
        return [first];
      });
      await expect(findFeatureFilesInFolder(folder, patterns, 2, source.token)).resolves.toBeUndefined();
      expect(find).toHaveBeenCalledOnce();
    } finally {
      source.dispose();
      find.mockRestore();
      (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = before;
    }
  });

  it("keeps brace expressions and literal commas as single globs", () => {
    expect(featurePatterns(undefined, "{ui,api}/**/*.feature")).toEqual(["{ui,api}/**/*.feature"]);
    expect(featurePatterns(undefined, "apps/ui,beta/**/*.feature")).toEqual(["apps/ui,beta/**/*.feature"]);
  });
});
