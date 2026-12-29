import * as assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { expect, type Frame, type Locator, type Page } from "@playwright/test";
import type { CapabilitySnapshot } from "../../webview/impact-capability-protocol";
import { fixtureGit } from "../unit/helpers/git-worktree-fixture";
import { samePath } from "../../utils/path-keys";

const criterion = "@AC_SHOP-143_1";
const pinned = "#impact-capability-context";
const explore = `[data-knowledge-explore="${criterion}"]`;
const field = (panel: Frame, id: string) => panel.locator("#impact-capability-" + id);
const result = (panel: Frame, label: string) => panel.locator("#rows .result-row").filter({ hasText: label });

async function ready(panel: Frame): Promise<void> {
  await expect(panel.locator("#mode")).toBeEnabled({ timeout: 25_000 });
}

async function openMap(panel: Frame, head: string): Promise<void> {
  await panel.locator("#impact-team-knowledge").click();
  await panel.locator("#impact-knowledge-project").fill("SHOP");
  await panel.locator("#impact-knowledge-domain").fill("payments");
  await panel.locator("#impact-knowledge-load").click();
  await expect(panel.locator(explore)).toBeVisible();
  await ready(panel);
  const search = panel.locator("#impact-knowledge-search");
  await search.fill("order cancellation");
  await expect(panel.locator(explore)).toBeHidden();
  await search.fill("Card settlement");
  await panel.locator(explore).click();
  const context = panel.locator(pinned);
  await expect(context).toContainText(head, { timeout: 30_000 });
  for (const text of ["Card settlement", "SHOP-143", "Settle a card payment once after approval."]) {
    await expect(context).toContainText(text);
  }
}

async function source(panel: Frame, button: Locator, root: string, file: string, line: number): Promise<void> {
  await button.click();
  await expect.poll(() => {
    const editor = vscode.window.activeTextEditor;
    return editor && samePath(editor.document.uri.fsPath, path.join(root, file)) ? editor.selection.start.line + 1 : undefined;
  }, { timeout: 25_000, message: `Open ${file} at ${line}` }).toBe(line);
  await vscode.commands.executeCommand("playwrightBddRunner.reviewImpact");
  await ready(panel);
}

async function preview(panel: Frame, head: string, filter: string, count: number): Promise<void> {
  await ready(panel);
  await field(panel, "from").fill("2000-01-01");
  await field(panel, "to").fill("2099-12-31");
  await field(panel, "preview").click();
  const detail = field(panel, "preview-detail");
  for (const text of [head, "2000-01-01", "2099-12-31", filter.toLowerCase(), count + " examples", /omitted|excluded/i, /complete|partial/i]) {
    await expect(detail).toContainText(text, { timeout: 25_000 });
  }
}

async function save(panel: Frame, root: string, file: string) {
  await ready(panel);
  await field(panel, "export-path").fill(file);
  await field(panel, "export").click();
  const target = path.join(root, file);
  await expect.poll(() => {
    try {return JSON.parse(readFileSync(target, "utf8")) !== undefined;}
    catch {return false;}
  }, { timeout: 25_000 }).toBe(true);
  const saved = readFileSync(target, "utf8");
  for (const text of [root, "appendFileSync", "postgresql://", "example.atlassian.net", "Retry accepted", "fixture-private-value"]) {
    assert.equal(saved.includes(text), false);
  }
  await expect(field(panel, "status")).toContainText(/saved|exported/i);
  return JSON.parse(saved) as CapabilitySnapshot;
}

export async function verifyCapability(panel: Frame, root: string, head: string): Promise<void> {
  await openMap(panel, head);
  const visa = result(panel, "Settle Visa refund");
  await source(panel, visa.getByRole("button", { name: /Open test/ }), root, "features/settlement.feature", 8);
  await visa.locator("[data-capability-inspect]").click();
  const flow = field(panel, "path");
  await expect(flow).toContainText("I settle [redacted]");
  for (const [name, line] of [["features/settlement.feature", 4], ["features/steps/settlement.ts", 4], ["settlement.ts", 3]] as const) {
    const target = flow.locator("[data-capability-source]").filter({ hasText: name + ":" + line });
    await source(panel, target.first(), root, name, line);
  }
  const runtime = flow.locator("[data-capability-runtime]");
  await expect(runtime).toContainText("settlement.ts:16");
  await expect(runtime).toContainText("settlement.ts:20");
  await expect(runtime).not.toContainText("settlement.ts:12");
  await panel.locator("#filter").fill("Settle Visa refund");
  await expect(panel.locator("#counts")).toContainText("1 of 2 tests");
  await field(panel, "to").fill("2000-01-01");
  await field(panel, "preview").click();
  await expect(field(panel, "preview-detail")).toContainText("0 observations", { timeout: 25_000 });
  await preview(panel, head, "Settle Visa refund", 1);
  const saved = await save(panel, root, "visa.json");
  assert.deepEqual(saved.examples.map(row => row.label), ["Settle Visa refund"]);
  assert.deepEqual(saved.observations.map(row => row.attempt.attempt).sort(), [1, 2]);
  assert.equal(saved.pin.source.revision, head);
  assert.ok(saved.edges.length > 1);
}

async function reopen(panel: Frame, file: string, revision: string): Promise<Locator> {
  await field(panel, "open").click();
  await field(panel, "open-path").fill(file);
  await field(panel, "read").click();
  const offline = field(panel, "reopen");
  await expect(offline).toContainText(revision, { timeout: 15_000 });
  await ready(panel);
  await expect(offline).toContainText("Read-only");
  await expect(offline).toContainText("Card settlement");
  await expect(offline.locator("[data-capability-source], input[type=checkbox]")).toHaveCount(0);
  return offline;
}

export async function verifyLargeCapability(panel: Frame, page: Page, root: string, head: string): Promise<void> {
  const old = fixtureGit(root, ["rev-parse", "HEAD^"]);
  const offline = await reopen(panel, "visa.json", old);
  await offline.getByRole("button", { name: /Settle Visa refund/ }).click();
  await expect(offline).toContainText("settlement.ts:20");
  await expect(offline).not.toContainText("Settle Amex void");
  await field(panel, "open").click();
  await openMap(panel, head);
  const transfer = (id: string) => result(panel, "Archive transfer " + id);
  const filter = panel.locator("#filter");
  await filter.fill("Archive transfer");
  await expect(panel.locator("#counts")).toContainText("2005");
  const first = transfer("0002");
  await first.getByRole("checkbox").check();
  await first.locator("[data-capability-inspect]").click();
  const flow = field(panel, "path");
  await expect(flow).toContainText(/missing|unresolved|no matching/i);
  await expect(flow).toContainText("the receipt is available");
  await expect(flow).toContainText("[sensitive label]");
  await expect(flow).not.toContainText("fixture-private-value");
  await source(panel, first.getByRole("button", { name: /Open test/ }), root, "features/ledger.feature", 10);
  await panel.locator("#next").click();
  await expect(transfer("0051")).toBeVisible();
  await expect(panel.locator(pinned)).toContainText("Card settlement");
  await filter.fill("Archive transfer 2005");
  await transfer("2005").getByRole("checkbox").check();
  await filter.fill("Archive transfer");
  await expect(panel.locator("#counts")).toContainText("2 selected");
  await preview(panel, head, "Archive transfer", 2005);
  const saved = await save(panel, root, "archive.json");
  assert.equal(saved.examples.length, 2005);
  assert.deepEqual(saved.examples.filter(row => row.selected).map(row => row.line).sort((a, b) => a - b), [10, 2013]);
  assert.ok(saved.examples.every(row => row.file === "features/ledger.feature"));
  await panel.locator("#review").click();
  const dialog = page.locator(".monaco-dialog-box:visible");
  await expect(dialog).toContainText("Archive transfer 0002", { timeout: 30_000 });
  await expect(dialog).toContainText("Archive transfer 2005");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  await expect(panel.locator("#saved-runs")).toBeEnabled({ timeout: 75_000 });
  const recorded = () => readFileSync(path.join(root, "transfers.txt"), "utf8").trim().split("\n").sort();
  assert.deepEqual(recorded(), ["0002", "2005"]);
  const feature = path.join(root, "features", "ledger.feature");
  const original = readFileSync(feature, "utf8");
  if (!await first.getByRole("checkbox").isChecked()) {await first.getByRole("checkbox").check();}
  writeFileSync(feature, original.replace("| 0002 |", "| 9999 |"));
  await panel.locator("#review").click();
  await expect(panel.locator("#notice")).toContainText(/has changed|changed since|no longer|commit your|save and commit/i, { timeout: 30_000 });
  await expect(dialog).toBeHidden();
  assert.deepEqual(recorded(), ["0002", "2005"]);
  writeFileSync(feature, original);
  const archive = await reopen(panel, "archive.json", head);
  await expect(archive).toContainText("2005 examples");
  await expect(archive.locator("[data-capability-example]")).toHaveCount(50);
  await archive.getByRole("button", { name: "Next examples" }).click();
  await expect(archive).toContainText("Archive transfer 0051");
  await archive.getByRole("searchbox").fill("Archive transfer 2005");
  await expect(archive.locator("[data-capability-selected]")).toHaveCount(1);
  await archive.getByRole("button", { name: /Archive transfer 2005/ }).click();
  await expect(archive).toContainText("features/steps/ledger.ts:4");
  await expect(archive).toContainText("No matching step definition");
  await field(panel, "open").click();
}
