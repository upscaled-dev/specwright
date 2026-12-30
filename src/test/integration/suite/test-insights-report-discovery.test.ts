import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, type Frame, type Page } from "@playwright/test";
import * as vscode from "vscode";
import { connectProgressUi } from "./progress-ui";

async function panel(page: Page, selector: string): Promise<Frame> {
  let found: Frame | undefined;
  await expect.poll(async () => {
    for (const frame of page.frames()) {
      if (await frame.locator(selector).count().catch(() => 0)) {found = frame; return true;}
    }
    return false;
  }, { timeout: 15_000 }).toBe(true);
  assert.ok(found);
  return found;
}

function externalReport(title: string): Uint8Array {
  return Buffer.from(JSON.stringify({
    config: { rootDir: "", projects: [] }, errors: [],
    stats: { startTime: new Date().toISOString(), duration: 12, expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [{ title: "receipts.spec.ts", specs: [{ title, file: "receipts.spec.ts", line: 3,
      tests: [{ expectedStatus: "passed", results: [{ status: "passed", duration: 12 }] }] }]}],
  }));
}

suite("Test Insights report discovery in the workbench", () => {
  test("shows native failures in both panels and scans only the configured report locations", async function () {
    if (process.env["SPECWRIGHT_INTEGRATION_TEST"] !== "test-insights-report-discovery.test.js") {this.skip();}
    this.timeout(90_000);
    const ui = await connectProgressUi();
    assert.ok(ui);
    try {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      assert.ok(root);
      const { page } = ui;
      page.setDefaultTimeout(15_000);
      const sidebar = page.locator(".part.sidebar");
      const specwright = page.locator(".activitybar [aria-label^=Specwright]").first();
      const openInsights = async () => {
        await sidebar.getByText("Test Insights", { exact: true }).click();
        return panel(page, "#scan-reports");
      };
      const nativeScenario = "Reject a native payment";
      await specwright.click();
      let insights = await openInsights();
      await expect(insights.locator("#message")).toContainText("No reports yet");
      await expect(insights.locator("#scan-reports")).toBeDisabled();
      await sidebar.getByText("Test Explorer", { exact: true }).click();
      const feature = sidebar.getByRole("treeitem").filter({ hasText: "Native payments" });
      await expect(feature).toBeVisible();
      if (await feature.getAttribute("aria-expanded") === "false") {await feature.locator(".monaco-tl-twistie").click();}
      const native = sidebar.getByRole("treeitem").filter({ hasText: nativeScenario });
      await native.hover();
      await native.getByRole("button", { name: "Run Test", exact: true }).click();
      await expect(native).toHaveAttribute("aria-label", /Failed/, { timeout: 45_000 });

      await specwright.click();
      await sidebar.getByText("Defects", { exact: true }).click();
      const defects = await panel(page, "#failures");
      await expect(defects.locator("#failures")).toContainText(nativeScenario, { timeout: 15_000 });
      insights = await openInsights();
      await expect(insights.locator("#cases")).toContainText(nativeScenario);
      await expect(insights.locator("#cases")).toContainText("Failed");
      await expect(insights.locator("#summary")).toContainText("Specwright");
      await expect(insights.locator("#scan-reports")).toBeDisabled();

      const directory = vscode.Uri.joinPath(root, "test-results", "reports");
      await vscode.workspace.fs.createDirectory(directory);
      const watched = vscode.Uri.joinPath(directory, "receipt.json");
      const ignored = vscode.Uri.joinPath(root, "test-results", "ignored.json");
      await vscode.workspace.fs.writeFile(ignored, externalReport("Print an unlisted receipt"));
      await insights.getByRole("button", { name: "Report locations", exact: true }).click();
      await page.locator(".settings-target-container").getByText("Workspace", { exact: true }).click();
      const settings = page.locator('[data-key="playwrightBddRunner.testInsights.reportPaths"]');
      await settings.getByRole("button", { name: "Add Item", exact: true }).click();
      await settings.locator(".setting-list-edit-row input").fill("test-results/reports/**/*.json");
      await settings.getByRole("button", { name: "OK", exact: true }).click();

      insights = await openInsights();
      await expect(insights.locator("#scan-notice")).toContainText("No Playwright JSON reports matched");
      const node = process.env["SPECWRIGHT_INSIGHTS_NODE"];
      assert.ok(node, "expected the test launcher to supply the CLI Node executable");
      const cli = vscode.Uri.joinPath(root, "node_modules", "@playwright", "test", "cli.js").fsPath;
      await promisify(execFile)(node, [cli, "test", "--config=external/playwright.config.cjs", "--reporter=json"], {
        cwd: root.fsPath,
        env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: watched.fsPath },
        timeout: 30_000,
      });
      await expect(insights.locator("#scope")).toContainText("2 runs · 2 results");
      await expect(insights.locator("#cases")).toContainText(nativeScenario);
      const selectImported = async (): Promise<void> => {
        const choice = insights.locator("#run-selection option").filter({ hasText: "Imported" }).last();
        await insights.locator("#run-selection").selectOption(await choice.getAttribute("value") ?? "");
      };
      await selectImported();
      await expect(insights.locator("#cases")).toContainText("Print a terminal receipt");
      await expect(insights.locator("#cases")).toContainText("Passed");
      await expect(insights.locator("#cases")).not.toContainText("Print an unlisted receipt");

      const copy = vscode.Uri.joinPath(directory, "receipt-copy.json");
      const external = await vscode.workspace.fs.readFile(watched);
      await vscode.workspace.fs.writeFile(copy, external);
      await expect(insights.locator("#scan-notice")).toContainText("skipped 1 duplicate");
      await insights.getByRole("button", { name: "Scan reports", exact: true }).click();
      await expect(insights.locator("#scan-notice")).toContainText("skipped 2 duplicates");
      await expect(insights.locator("#scope")).toContainText("2 runs · 2 results");

      const streamed = vscode.Uri.joinPath(directory, "streaming.json");
      await vscode.workspace.fs.writeFile(streamed, Buffer.from('{"suites":'));
      await expect(insights.locator("#scan-notice")).toContainText("rejected 1 file");
      await expect(insights.locator("#scope")).toContainText("2 runs · 2 results");
      await vscode.workspace.fs.writeFile(streamed, externalReport("Recover a streamed receipt"));
      await expect(insights.locator("#scope")).toContainText("3 runs · 3 results");
      await expect(insights.locator("#cases")).toContainText("Print a terminal receipt");
      await selectImported();
      await expect(insights.locator("#cases")).toContainText("Recover a streamed receipt");
    } finally {await ui.dispose();}
  });
});
