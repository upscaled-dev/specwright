import * as assert from "node:assert/strict";
import { expect } from "@playwright/test";
import * as vscode from "vscode";
import { connectProgressUi } from "./progress-ui";

suite("Feature path settings in the workbench", () => {
  test("adds, edits and removes globs while keeping the legacy path in Testing", async function () {
    if (process.env["SPECWRIGHT_INTEGRATION_TEST"] !== "feature-path-settings.test.js") {this.skip();}
    const ui = await connectProgressUi();
    assert.ok(ui);
    try {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      assert.ok(root);
      const settings = vscode.Uri.joinPath(root, ".vscode", "settings.json");
      const setting = "playwrightBddRunner.testFilePattern";
      const original = "{ui,checkout}/**/*.feature";
      const added = "api/**/*.feature";
      const narrowed = "api/payments.feature";
      const savedPaths = async (): Promise<unknown> => {
        const contents = Buffer.from(await vscode.workspace.fs.readFile(settings)).toString("utf8");
        return (JSON.parse(contents) as Record<string, unknown>)[setting];
      };

      const { page } = ui;
      page.setDefaultTimeout(10_000);
      const sidebar = page.locator(".part.sidebar");
      await page.locator(".activitybar [aria-label^=Specwright]").first().click();
      const specwrightSettings = sidebar.getByText("Specwright Settings", { exact: true });
      const settingsHeader = sidebar.locator(".pane-header").filter({ has: page.getByText("Settings", { exact: true }) });
      await expect(settingsHeader).toBeVisible();
      if (!await specwrightSettings.isVisible()) {await settingsHeader.click();}
      await specwrightSettings.click();
      await page.locator(".settings-target-container").getByText("Workspace", { exact: true }).click();
      await page.locator(".settings-header .search-container .monaco-editor").click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.insertText(`@id:${setting}`);
      const row = page.locator(`[data-key="${setting}"]`);
      const list = row.locator(".setting-list-widget");
      const addItem = row.getByRole("button", { name: "Add Item", exact: true });
      await expect(addItem).toBeVisible();
      await expect(list.getByText(original, { exact: true })).toBeVisible();
      await addItem.click();
      const input = list.locator(".setting-list-edit-row input");
      await input.fill(added);
      await list.getByRole("button", { name: "OK", exact: true }).click();
      await expect.poll(savedPaths).toEqual([original, added]);

      await sidebar.getByText("Test Explorer", { exact: true }).click();
      const scenario = (name: string | RegExp) => sidebar.getByRole("treeitem").filter({ hasText: name });
      const expand = async (feature: string): Promise<void> => {
        const group = scenario(feature);
        await expect(group).toBeVisible();
        if (await group.getAttribute("aria-expanded") === "false") {await group.locator(".monaco-tl-twistie").click();}
      };
      await expand("Storefront payments");
      await expand("API payments");
      await expect(scenario("Submit a storefront payment")).toBeVisible();
      await expect(scenario("Process an API payment")).toBeVisible();
      await expect(scenario(/Archived payments|Replay an archived payment/)).toHaveCount(0);
      await scenario("Process an API payment").dblclick();
      const apiFeature = vscode.Uri.joinPath(root, "api", "payments.feature").toString();
      await expect.poll(() => {
        const editor = vscode.window.activeTextEditor;
        return [editor?.document.uri.toString(), editor?.selection.start.line];
      }).toEqual([apiFeature, 2]);

      await page.getByRole("tab", { name: /Settings/ }).click();
      const item = (glob: string) => list.locator(".setting-list-row").filter({ has: page.getByText(glob, { exact: true }) });
      await item(added).hover();
      await item(added).getByRole("button", { name: "Edit Item", exact: true }).click();
      await input.fill(narrowed);
      await list.getByRole("button", { name: "OK", exact: true }).click();
      await expect.poll(savedPaths).toEqual([original, narrowed]);
      await item(narrowed).hover();
      await item(narrowed).getByRole("button", { name: "Remove Item", exact: true }).click();
      await expect.poll(savedPaths).toEqual([original]);
      await expect(scenario(/API payments|Process an API payment/)).toHaveCount(0);
      await expand("Storefront payments");
      await expect(scenario("Submit a storefront payment")).toBeVisible();
    } finally {await ui.dispose();}
  });
});
