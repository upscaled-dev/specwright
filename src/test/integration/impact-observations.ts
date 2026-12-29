import * as assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { expect, type Frame } from "@playwright/test";
import type { RuntimeObservations } from "../../webview/impact-protocol";

const original = "settlement-run.json";
const conflict = "changed-event.json";
const other = "other-branch.json";
export const exchangeFiles = [original, conflict, other, "review.txt"];

export async function exportObservations(panel: Frame, root: string, head: string): Promise<void> {
  await panel.locator("#impact-observation-origin").fill("melbourne");
  await panel.locator("#impact-observation-export-path").fill(original);
  await panel.locator("#impact-observation-export").click();
  const status = panel.locator("#impact-observation-status");
  await expect(status).toContainText(/exported|saved/i);
  const raw = readFileSync(path.join(root, original), "utf8");
  for (const privateText of [root, "Retry accepted", "postgresql://", "example.atlassian.net"]) {
    assert.ok(!raw.includes(privateText));
  }
  const run = JSON.parse(raw) as RuntimeObservations & {
    branch: string; source: { revision: string }; origin: string; schemaVersion: number;
  };
  assert.equal(run.schemaVersion, 1);
  assert.equal(run.branch, "SHOP-142-payments");
  assert.equal(run.source.revision, head);
  assert.equal(run.origin, "melbourne");
  assert.equal(run.attempts.length, 3);
  const failed = run.attempts.find(attempt => attempt.status === "failed");
  assert.equal(failed?.attempt, 1);
  assert.equal(failed.line, 8);
  const locations = failed.locations.map(location => location.kind === "assertion" && location.line === 16
    ? { ...location, line: 20 } : location);
  assert.notDeepEqual(locations, failed.locations);
  writeFileSync(path.join(root, conflict), JSON.stringify({ ...run, attempts: [{ ...failed, locations }] }));
  writeFileSync(path.join(root, other), JSON.stringify({ ...run, branch: "other" }));
}

export async function verifyObservationImport(panel: Frame, root: string, head: string, peer: boolean): Promise<void> {
  await panel.locator("#impact-observation-history").click();
  const history = panel.locator("#impact-observation-library");
  await expect(history.locator('[data-observation-count="accepted"]')).toHaveAttribute("data-value", "0");
  await expect(panel.locator("#impact-observation-history")).toBeEnabled();
  const input = panel.locator("#impact-observation-import-path");
  const submit = panel.locator("#impact-observation-import");
  const sequence = peer ? [other, conflict, original, original] : [original, original, conflict, other];
  const expected = peer ? [[3, 0], [4, 0], [5, 1], [5, 1]] : [[3, 0], [3, 0], [2, 1], [5, 1]];
  for (const [index, file] of sequence.entries()) {
    await input.fill(file);
    await submit.click();
    await expect(submit).toBeEnabled();
    const [accepted, conflicts] = expected[index]!;
    for (const [name, value] of Object.entries({ accepted, conflicts, variants: conflicts ? 2 : 0 })) {
      await expect(history.locator(`[data-observation-count="${name}"]`)).toHaveAttribute("data-value", String(value));
    }
  }
  const branch = history.locator('[data-observation-branch="SHOP-142-payments"]');
  const accepted = branch.locator('[data-observation-state="accepted"]');
  await expect(accepted).toHaveCount(2);
  await expect(history.locator('[data-observation-branch="other"] [data-observation-state="accepted"]')).toHaveCount(3);
  for (const text of [head, "melbourne", "local-acceptance", "staging", "checkout", "features/settlement.feature:8", "settlement.ts:20"]) {
    await expect(branch).toContainText(text);
  }
  const disputed = branch.locator('[data-observation-state="conflict"]');
  const details = (await disputed.allTextContents()).join(" ");
  assert.ok(details.includes("settlement.ts:16") && details.includes("settlement.ts:20"));
  const review = path.join(root, "review.txt");
  if (!peer) {writeFileSync(review, await history.innerText());}
  else {assert.equal(await history.innerText(), readFileSync(review, "utf8"));}
}
