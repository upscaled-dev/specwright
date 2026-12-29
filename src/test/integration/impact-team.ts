import * as assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { expect, type Frame, type Page } from "@playwright/test";
import { fixtureGit } from "../unit/helpers/git-worktree-fixture";

const correction = "These are different operations before authorisation.";
const modal = (page: Page) => page.locator(".monaco-dialog-box:visible");

async function scope(panel: Frame): Promise<void> {
  await panel.locator("#impact-team-knowledge").click();
  await expect(panel.locator("#impact-knowledge")).toBeVisible();
  await panel.locator("#impact-knowledge-project").fill("SHOP");
  await panel.locator("#impact-knowledge-domain").fill("payments");
}

async function search(panel: Frame, query: string): Promise<string[]> {
  await panel.locator("#mode").selectOption("wording");
  await panel.locator("#requirement").fill(query);
  await panel.locator("#analyze").click();
  await expect(panel.locator("#analyze")).toBeEnabled({ timeout: 15_000 });
  return panel.locator("#rows label.choice").allTextContents();
}

function reviewedFiles(root: string): string[] {
  const folder = path.join(root, ".specwright");
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".json"))
    .map(name => readFileSync(path.join(folder, name), "utf8"));
}

export async function checkTeamKnowledge(panel: Frame, page: Page, root: string): Promise<void> {
  const head = fixtureGit(root, ["rev-parse", "HEAD"]);
  await scope(panel);
  const versions = panel.locator("#impact-knowledge-versions");
  await panel.locator("#impact-knowledge-capability").fill("Card settlement");
  await panel.locator("#impact-knowledge-criterion").fill("@AC_SHOP-143_1");
  const rule = panel.locator("#impact-knowledge-rule");
  await rule.fill("Use postgresql://test:example@database.invalid/payments");
  await panel.locator("#impact-knowledge-approve-rule").click();
  await expect(panel.locator("#impact-knowledge-status")).toContainText("credential");
  await expect(modal(page)).toBeHidden();
  await rule.fill("Settle a card payment once after approval.");
  await panel.locator("#impact-knowledge-approve-rule").click();
  await expect(modal(page)).toContainText("Card settlement");
  await modal(page).getByRole("button", { name: "Approve knowledge", exact: true }).click();
  await expect(versions).toContainText("Card settlement");
  await panel.locator("#impact-knowledge-use").check();
  const before = await search(panel, "refund");
  assert.ok(before.some(row => row.includes("Settle Visa refund")));
  assert.ok(before.every(row => !row.includes("Settle Amex void")));
  await search(panel, "refund or void a duplicate card payment");
  await search(panel, "refund or void an unsettled charge");
  await panel.locator("#impact-knowledge-term").fill("refund");
  await panel.locator("#impact-knowledge-alternative").fill("void");
  await panel.locator("#impact-knowledge-history").fill("defects.json");
  await panel.locator("#impact-knowledge-review").click();
  await expect(panel.locator("#impact-knowledge-proposals")).toContainText("refund");
  await panel.locator("#impact-knowledge-correction").fill(correction);
  await panel.locator("#impact-knowledge-add-correction").click();
  const evidence = panel.locator("#impact-knowledge-proposals");
  await expect(panel.locator("#impact-knowledge-project")).toHaveValue("SHOP");
  await expect(panel.locator("#impact-knowledge-domain")).toHaveValue("payments");
  await expect(evidence.locator("h3")).toContainText("SHOP · payments");
  await expect(evidence.locator('[data-knowledge-evidence="supporting"]')).toContainText("refund");
  await expect(evidence.locator('[data-knowledge-evidence="conflicting"]')).toContainText(correction);
  for (const origin of ["requirement", "confirmed-defect", "rerun", "reviewer-correction"]) {
    await expect(evidence.locator(`[data-origin="${origin}"]`).first()).toBeVisible();
  }
  const relationship = panel.locator("#impact-knowledge-relationship");
  await relationship.selectOption("equivalent");
  await panel.locator("#impact-knowledge-approve").click();
  await expect(modal(page)).toContainText("void");
  await modal(page).getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(await search(panel, "refund"), before);
  await panel.locator("#impact-knowledge-review").click();
  await relationship.selectOption("equivalent");
  await panel.locator("#impact-knowledge-approve").click();
  await modal(page).getByRole("button", { name: "Approve knowledge", exact: true }).click();
  await expect(versions).toContainText("void");
  const expanded = await search(panel, "refund");
  assert.ok(expanded.some(row => row.includes("Settle Amex void")));
  await panel.locator("#impact-knowledge-domain").fill("shipping");
  assert.deepEqual(await search(panel, "refund"), before);
  await panel.locator("#impact-knowledge-domain").fill("payments");
  assert.deepEqual(await search(panel, "refund"), expanded);
  const payload = reviewedFiles(root).join("\n");
  for (const term of ["refund", "void", "Card settlement", "@AC_SHOP-143_1"]) {assert.ok(payload.includes(term));}
  for (const text of [correction, "unsettled charge", "example.atlassian.net", "defects.json", root]) {
    assert.ok(!payload.includes(text), "Private input entered the reviewed file");
  }
  assert.equal(fixtureGit(root, ["rev-parse", "HEAD"]), head);
  writeFileSync(path.join(root, "rankings.json"), JSON.stringify({ before, expanded, head }));
}

export async function checkPeerKnowledge(panel: Frame, page: Page, root: string): Promise<void> {
  const { before, expanded, head } = JSON.parse(readFileSync(path.join(root, "rankings.json"), "utf8"));
  await panel.locator('input[name="folder"][value="0"]').check();
  await scope(panel);
  await panel.locator("#impact-knowledge-load").click();
  await expect(panel.locator("#impact-knowledge-versions")).toContainText("Card settlement");
  await panel.locator("#impact-knowledge-use").check();
  assert.deepEqual(await search(panel, "refund"), expanded);
  const versions = panel.locator("#impact-knowledge-versions");
  await expect(versions).not.toContainText(correction);
  await versions.locator('[data-knowledge-rollback="1"]').click();
  await modal(page).getByRole("button", { name: "Rollback knowledge" }).click();
  await expect(versions).toContainText("Version 3");
  await expect(versions).not.toContainText("equivalent");
  await expect(versions).toContainText("Card settlement");
  assert.deepEqual(await search(panel, "refund"), before);
  await versions.locator('[data-knowledge-rollback="0"]').click();
  await expect(modal(page)).toContainText("Card settlement");
  await modal(page).getByRole("button", { name: "Rollback knowledge" }).click();
  await expect(versions).toContainText("Version 4");
  await expect(versions).not.toContainText("Card settlement");
  assert.deepEqual(await search(panel, "refund"), before);
  await panel.locator("#impact-knowledge-rule").fill("My private rule draft");
  await panel.locator('input[name="folder"][value="1"]').check();
  await expect(panel.locator("#impact-knowledge-rule")).toHaveValue("");
  await expect(panel.locator("#impact-knowledge-use")).not.toBeChecked();
  await expect(versions).toBeEmpty();
  await panel.locator('input[name="folder"][value="0"]').check();
  assert.equal(fixtureGit(root, ["rev-parse", "HEAD"]), head);
}
