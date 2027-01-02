import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import * as vscode from "vscode";
import { connectProgressUi, webview } from "../suite/progress-ui";

const EXTENSION_ID = "upscaled-dev.specwright";

interface SmokeApi {
  testProvider?: {
    testIdToScenarioMap: ReadonlyMap<string, unknown>;
  };
}

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<SmokeApi>(EXTENSION_ID);
  assert.ok(extension, `Installed extension ${EXTENSION_ID} was not found`);

  const extras = readdirSync(extension.extensionPath).filter(name =>
    name.startsWith(".specwright-") || name === "packages" || name === "playwright-report"
  );
  const artifacts = readdirSync(join(extension.extensionPath, "dist")).filter(name =>
    name.startsWith("local-") || /\.(?:vsix(?:\.sha256)?|artifact-set\.json|sbom\.cdx\.json)$/.test(name)
  );
  assert.deepEqual([...extras, ...artifacts], [], "Installed extension contains test or release artifacts");

  const { testProvider } = await extension.activate();
  assert.ok(testProvider, "Installed extension did not expose its test provider");

  await vscode.commands.executeCommand("testing.refreshTests");

  await expect.poll(() => [...testProvider.testIdToScenarioMap.keys()], { timeout: 10_000 })
    .toContainEqual(expect.stringContaining("sample.feature:"));

  const ui = await connectProgressUi();
  assert.ok(ui, "The installed Playwright check needs the workbench inspection port");
  try {
    const { page } = ui;
    page.setDefaultTimeout(15_000);
    const side = page.locator(".part.sidebar");
    const explorer = side.getByText("Test Explorer", { exact: true });
    if (!await explorer.isVisible()) {await page.locator(".activitybar [aria-label^=Specwright]").first().click();}
    await explorer.click();
    await side.locator('.action-label[aria-label*="Load Playwright tests"]').first().click();
    const dialog = page.locator(".monaco-dialog-box");
    await expect(dialog).toContainText("playwright.config.ts");
    await dialog.getByRole("button", { name: /Load/ }).click();

    const rows = side.getByRole("treeitem");
    const expand = async (row: Locator) => {
      if (await row.getAttribute("aria-expanded") === "false") {await row.locator(".monaco-tl-twistie").click();}
    };
    const controller = rows.filter({ hasText: "Playwright Tests" });
    const project = rows.filter({ has: page.getByText("Specwright", { exact: true }) });
    await expect(controller.or(project).first()).toBeVisible({ timeout: 35_000 });
    if (!await project.count()) {await expand(controller);}
    await expand(project);

    const readOnly = rows.filter({ hasText: "reads a product" });
    await readOnly.hover();
    await expectReadOnly(readOnly);
    await readOnly.locator('[aria-label*="Open Playwright Source"]').click();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(root);
    await expect.poll(() => {
      const editor = vscode.window.activeTextEditor;
      return editor && [editor.document.uri.fsPath, editor.selection.start.line, editor.selection.start.character];
    }).toEqual([join(root, "tests", "catalog.spec.ts"), 17, 13]);

    const selected = rows.filter({ hasText: "offers Run Playwright Test inline in Testing" });
    await selected.hover();
    // Check the CLI runtime, not the extension host's embedded Node.
    const supported = execFileSync("node", ["-p", "require(process.argv[1]).supportsProofRuntime()",
      require.resolve("../../../core/standard-playwright/evidence")], { encoding: "utf8", timeout: 5_000 }).trim();
    const run = selected.locator('.action-label[aria-label*="Run Playwright Test"]');
    if (supported === "true") {
      await expect(selected.locator('.action-label[aria-label*="Debug Playwright Test"]')).toHaveCount(1);
      await run.click();
      await expect(selected).toHaveAttribute("aria-label", /Passed/, { timeout: 35_000 });
      await expect(rows.filter({ hasText: "hides Run Playwright Test" })).toHaveAttribute("aria-label", /Not yet run/);
    } else {
      assert.equal(supported, "false");
      await expectReadOnly(selected);
    }
    await checkFrameworkMap(page, root);
  } finally {
    await ui.dispose();
  }
}

async function expectReadOnly(row: Locator): Promise<void> {
  await expect(row).toContainText("Read-only");
  await expect(row.locator('[aria-label*="Run Playwright Test"],[aria-label*="Debug Playwright Test"]')).toHaveCount(0);
}

async function checkFrameworkMap(page: Page, root: string): Promise<void> {
  await page.locator(".activitybar [aria-label^=Specwright]").first().click();
  await page.locator(".part.sidebar").getByText("Framework Map", { exact: true }).click();
  const map = await webview(page, "#paths-open");
  await map.locator("#paths-open").click();
  await map.locator("#paths-source").selectOption("playwright");
  await map.locator("#playwright-path").fill("tests");
  await map.locator("#paths-scan").click();
  await map.locator("#example").click();
  await map.locator("#query").fill("reads a product");
  await map.locator("#results button").filter({ hasText: "reads a product" }).click();

  const openSource = async (file: string, line: number, column: number, text: string | RegExp) => {
    await map.locator("#source").click();
    await expect.poll(() => {
      const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.fsPath === join(root, "tests", file));
      return editor && [editor.selection.start.line + 1, editor.selection.start.character + 1,
        editor.document.getText(editor.selection), vscode.window.tabGroups.activeTabGroup.activeTab?.label,
        vscode.window.tabGroups.all.length];
    }).toEqual([line, column, text instanceof RegExp ? expect.stringMatching(text) : text, "Framework Map", 2]);
  };
  await openSource("catalog.spec.ts", 18, 3, /^catalogTest\("reads a product"[\s\S]*\}\)$/u);
  await map.locator("#setup button").filter({ hasText: "catalog", hasNotText: "is ready" }).first().click();
  await openSource("catalog.fixtures.ts", 37, 3, "catalog");
  await map.locator("#usage").click();
  await map.locator("#all-usage").click();
  const results = map.locator("#results button");
  await expect(results).toHaveCount(2);
  await expect(results.getByText("Catalog › reads a product", { exact: true })).toBeVisible();
  await expect(results.getByText("Catalog › checks product availability", { exact: true })).toBeVisible();
  await results.filter({ hasText: "checks product availability" }).click();
  await expect(map.locator("#heading")).toContainText("checks product availability");
  await openSource("catalog.spec.ts", 24, 3, /^catalogTest\("checks product availability"[\s\S]*\}\)$/u);
}
