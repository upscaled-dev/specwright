import * as assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { expect, type Frame, type Page } from "@playwright/test";
import { samePath } from "../../utils/path-keys";
import { fixtureGit } from "../unit/helpers/git-worktree-fixture";
import { verifyCapability, verifyLargeCapability } from "./impact-explorer";
import { exportObservations, verifyObservationImport } from "./impact-observations";
import { checkPeerKnowledge, checkTeamKnowledge } from "./impact-team";
import { activateExtension } from "./suite/fixture-host";
import { connectProgressUi } from "./suite/progress-ui";

type Reopen = "reopen" | "peer" | "explore" | "scale";

/** Each entry point should open the same committed example and the line edited inside its handler. */
export async function activate(root: string, outcome: string, mode: "run" | Reopen): Promise<void> {
  try {
    const checkout = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(checkout && samePath(checkout, root));
    if (mode === "run") {await verifyImpact(checkout);}
    else {await verifyReopenedEvidence(checkout, mode);}
    writeFileSync(outcome, "passed");
  } catch (error) {
    writeFileSync(outcome, error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    await vscode.commands.executeCommand("workbench.action.quit");
  }
}

async function webview(page: Page, selector: string): Promise<Frame> {
  let panel: Frame | undefined;
  await expect.poll(async () => {
    for (const frame of page.frames()) {
      if (await frame.locator(selector).count().catch(() => 0)) {panel = frame; return true;}
    }
    return false;
  }, { timeout: 10_000 }).toBe(true);
  assert.ok(panel);
  return panel;
}

async function verifyImpact(root: string): Promise<void> {
  const base = fixtureGit(root, ["rev-parse", "main"]);
  const head = fixtureGit(root, ["rev-parse", "HEAD"]);
  const ui = await connectProgressUi();
  assert.ok(ui);
  try {
    ui.page.setDefaultTimeout(10_000);
    const { runArtifacts } = await activateExtension();
    assert.ok(runArtifacts);
    await vscode.commands.executeCommand("playwrightBddRunner.discoverTests");
    const reveal = () => vscode.commands.executeCommand("playwrightBddRunner.reviewImpact");
    await ui.page.locator(".activitybar [aria-label^=Specwright]").first().click();
    await ui.page.locator(".part.sidebar .monaco-list-row").filter({ hasText: "Impact Analysis" }).click();
    let panel = await webview(ui.page, "#mode");
    for (const [mode, target] of [
      ["branch", "SHOP-142-payments"], ["pull-request", "17"], ["criterion", "@AC_SHOP-142_1"],
    ] as const) {
      await panel.locator("#mode").selectOption(mode);
      await panel.locator("#baseline").fill("main");
      await panel.locator("#change-target").fill(target);
      if (mode === "criterion") {await panel.locator("#impact-wording").fill("Wallet chargeback");}
      await panel.locator("#analyze").click();
      const results = panel.locator("#results");
      await expect(panel.locator("#change-summary")).toContainText(base, { timeout: 10_000 });
      await expect(panel.locator("#change-summary")).toContainText(head);
      if (mode === "criterion") {await expect(results).toContainText("SHOP-142");}
      await expect(results).toContainText("Review payment by Visa");
      await expect(results).toContainText("Review payment by Amex");
      await expect(results).not.toContainText("payment history");
      const visa = results.locator(".result-row").filter({ hasText: "Review payment by Visa" });
      for (const [name, file, line] of [
        [/Open test/i, "features/payments.feature", 8], [/Open changed source/i, "pay.ts", 4],
      ] as const) {
        await visa.getByRole("button", { name }).click({ timeout: 5_000 });
        await expect.poll(async () => {
          const editor = vscode.window.activeTextEditor;
          return editor && samePath(editor.document.uri.fsPath, path.join(root, file))
            ? editor.selection.start.line + 1 : panel?.locator("#notice").innerText();
        }, { timeout: 15_000, message: `Open ${file} from ${mode}` }).toEqual(line);
        await reveal();
        await expect(panel.locator("#mode")).toBeEnabled({ timeout: 10_000 });
      }
    }
    const visa = panel.getByRole("checkbox", { name: /Review payment by Visa/ });
    const amex = panel.getByRole("checkbox", { name: /Review payment by Amex/ });
    await panel.locator("#saved-runs").click();
    await expect(panel.locator("#saved-notice")).toContainText("No saved impact runs");
    await visa.check();
    await amex.check();
    await amex.uncheck();
    await panel.locator("#review").click();
    const confirm = ui.page.locator(".monaco-dialog-box:visible");
    await expect(confirm).toContainText("Review payment by Visa", { timeout: 15_000 });
    await expect(confirm).not.toContainText("Amex");
    await confirm.getByRole("button", { name: "Run", exact: true }).click();
    await expect.poll(() => runArtifacts.list().length, { timeout: 40_000 }).toBe(1);
    assert.equal(readFileSync(path.join(root, "executed.txt"), "utf8"), "Visa\n");
    const [saved] = runArtifacts.list();
    assert.ok(saved);
    assert.deepEqual(saved.results.map(r => [r.scenario.line, r.outcome, r.sourceBinding?.revision]), [[8, "failed", head]]);
    assert.equal(saved.impact?.branch, "SHOP-142-payments");
    assert.deepEqual(saved.impact.revision, { base, head });
    assert.deepEqual(saved.impact.rows.map(row => [row.file, row.line]), [["features/payments.feature", 8]]);
    await panel.locator("#saved-run-list button").click();
    const detail = panel.locator("#saved-run-detail");
    for (const text of ["SHOP-142-payments", base, head, "features/payments.feature:8", "Mapped to SHOP-142"]) {
      await expect(detail).toContainText(text);
    }
    await expect(detail).toContainText("Failed");
    await expect(detail.locator('[data-evidence="runtime"]')).toContainText("unknown for this run");
    await panel.locator("#saved-runs").click();
    await panel.locator("#change-target").fill("@AC_SHOP-142_3");
    await panel.locator("#analyze").click();
    await expect(panel.locator("#notice")).toContainText("No committed tests map to SHOP-142");
    await expect(panel.locator("#results")).toBeHidden();
    await panel.locator("#mode").selectOption("pull-request");
    await panel.locator("#change-target").fill("17");
    await panel.locator("#analyze").click();
    await expect(visa).toBeVisible();
    fixtureGit(root, ["update-ref", "refs/pull/17/head", base]);
    await panel.getByRole("button", { name: /Open changed source/i }).first().click();
    await expect(panel.locator("#notice")).toContainText("refs/pull/17/head");
    await expect(panel.locator("#results")).toBeHidden();
    await expect(panel.locator("#change-summary")).toBeHidden();

    // Switch tabs during a fresh scan. Reopening the report must also restore the completed scan.
    await panel.locator("#mode").selectOption("branch");
    await panel.locator("#change-target").fill("SHOP-142-payments");
    const progress = "Scanning the workspace for impact review";
    await expect(ui.page.locator(".notifications-toasts .notification-list-item").filter({ hasText: progress })).toHaveCount(0);
    await panel.locator("#analyze").click();
    const scanning = await ui.expectNotification(progress);
    await vscode.commands.executeCommand("playwrightBddRunner.openStoryExplorer");
    const story = await webview(ui.page, "#stories");
    await story.getByRole("button", { name: "Open story SHOP-142", exact: true }).click();
    const savedImpact = story.locator("#saved-impact");
    await story.locator("#criterion").selectOption("AC-2");
    await expect(savedImpact).toBeHidden();
    await story.locator("#criterion").selectOption("AC-1");
    await expect(savedImpact).toBeVisible();
    await expect(scanning).toBeHidden({ timeout: 20_000 });
    await savedImpact.click();
    panel = await webview(ui.page, "#saved-run-list");
    await expect(panel.locator("#mode")).toBeEnabled();
    await expect(panel.locator("#results")).toContainText("Review payment by Visa");
    await expect(panel.locator("#saved-heading")).toContainText("SHOP-142 AC-1");
    const button = panel.locator("#saved-run-list button");
    await expect(button).toHaveAttribute("data-run-id", saved.id);
    await button.click();
    const evidence = panel.locator("#saved-run-detail");
    for (const text of [base, head, "SHOP-142 AC-1"]) {await expect(evidence).toContainText(text);}
    const direct = evidence.locator('[data-evidence="direct"]');
    await expect(direct).toContainText("Direct criterion links");
    await expect(direct.locator("li").filter({ hasText: "Review payment by Visa" })).toContainText("Selected · Failed");
    await expect(direct.locator("li").filter({ hasText: "Review payment by Amex" })).toContainText("Unselected · No result");
    for (const [kind, heading, example] of [
      ["inferred", "Inferred change paths", "Offline purchase by debit"],
      ["wording", "Optional wording candidates", "Wallet chargeback"],
      ["unresolved", "Unresolved changes", "unknown.ts"],
    ] as const) {
      const group = evidence.locator(`[data-evidence="${kind}"]`);
      await expect(group).toContainText(heading);
      await expect(group).toContainText(example);
    }
    await expect(evidence).not.toContainText("payment history");
    await panel.locator("#saved-runs").click();
    await verifyAttemptPaths(root, panel, ui.page, head);
  } finally {
    await ui.dispose();
  }
}

async function verifyAttemptPaths(root: string, panel: Frame, page: Page, head: string): Promise<void> {
  await panel.locator("#mode").selectOption("criterion");
  await panel.locator("#change-target").fill("@AC_SHOP-143_1");
  await panel.locator("#analyze").click();
  for (const card of ["Visa", "Amex"]) {
    await panel.getByRole("checkbox", { name: "Settle " + card }).check();
  }
  const trace = panel.locator("#impact-trace");
  await expect(trace).not.toBeChecked();
  await trace.check();
  await panel.locator("#impact-environment").fill("local-acceptance");
  await panel.locator("#review").click();
  const confirm = page.locator(".monaco-dialog-box:visible");
  await expect(confirm).toContainText("Settle Visa", { timeout: 15_000 });
  await expect(confirm).toContainText("Settle Amex");
  await confirm.getByRole("button", { name: "Run", exact: true }).click();
  await expect(panel.locator("#saved-runs")).toBeEnabled({ timeout: 45_000 });
  const attempts = readFileSync(path.join(root, "attempts.txt"), "utf8").trim().split("\n").map(row => row.split(" "));
  assert.deepEqual(attempts.map(([card, attempt]) => [card, attempt]).sort(), [["Amex", "1"], ["Visa", "1"], ["Visa", "2"]]);
  assert.equal(new Set(attempts.filter(([, attempt]) => attempt === "1").map(([, , worker]) => worker)).size, 2);
  await inspectAttempts(panel, head);
}

async function verifyReopenedEvidence(root: string, mode: Reopen): Promise<void> {
  const ui = await connectProgressUi();
  assert.ok(ui);
  try {
    await activateExtension();
    await vscode.commands.executeCommand("playwrightBddRunner.reviewImpact");
    const panel = await webview(ui.page, "#mode");
    ui.page.setDefaultTimeout(10_000);
    const head = fixtureGit(root, ["rev-parse", "HEAD"]);
    if (mode === "explore" || mode === "scale") {
      await vscode.commands.executeCommand("playwrightBddRunner.discoverTests");
      if (mode === "explore") {await verifyCapability(panel, root, head);}
      else {await verifyLargeCapability(panel, ui.page, root, head);}
      return;
    }
    if (mode === "peer") {
      await checkPeerKnowledge(panel, ui.page, root);
      await verifyObservationImport(panel, root, head, true);
      return;
    }
    await inspectAttempts(panel, head);
    await exportObservations(panel, root, head);
    await verifyBenchmark(panel, ui.page, head, root);
    await checkTeamKnowledge(panel, ui.page, root);
    await verifyObservationImport(panel, root, head, false);
  } finally {
    await ui.dispose();
  }
}

async function inspectAttempts(panel: Frame, head: string): Promise<void> {
  await panel.locator("#saved-runs").click();
  const entries = panel.locator("#saved-run-list button");
  await expect(entries).toHaveCount(2);
  await entries.first().click();
  const detail = panel.locator("#saved-run-detail");
  await expect(detail).toContainText(head);
  const runtime = detail.locator('[data-evidence="runtime"]');
  await expect(runtime).toContainText("local-acceptance");
  await expect(runtime).toContainText("Unobserved paths are unknown");
  await expect(runtime).not.toContainText("Retry accepted");
  await expect(runtime.locator("[data-attempt]")).toHaveCount(3);
  for (const [line, attempt, reached, assertion] of [[8, 1, 15, 16], [8, 2, 19, 20], [9, 1, 11, 12]] as const) {
    const row = runtime.locator(`[data-runtime-row="features/settlement.feature:${line}"] [data-attempt="${attempt}"]`);
    await expect(row).toHaveAttribute("data-project", "checkout");
    await expect(row).toContainText("staging");
    const steps = row.locator('[data-evidence="reached"]');
    const checks = row.locator('[data-evidence="assertions"]');
    await expect(steps).toContainText("settlement.ts:" + reached);
    await expect(steps).toContainText("features/settlement.feature:4");
    const outcome = assertion === 16 ? "failed" : "passed";
    await expect(checks).toContainText(`settlement.ts:${assertion} · ${outcome}`);
    await expect(row).toContainText(`Attempt ${attempt} · ${outcome === "failed" ? "Failed" : "Passed"}`);
    for (const other of [11, 15, 19].filter(value => value !== reached)) {
      await expect(row).not.toContainText("settlement.ts:" + other);
      await expect(row).not.toContainText("settlement.ts:" + (other + 1));
    }
    await expect(steps).not.toContainText("settlement.ts:" + assertion);
  }
}

async function verifyBenchmark(panel: Frame, page: Page, head: string, root: string): Promise<void> {
  await panel.locator("#saved-runs").click();
  await panel.locator("#mode").selectOption("criterion");
  await panel.locator("#baseline").fill("main");
  await panel.locator("#change-target").fill("@AC_SHOP-142_1");
  await panel.locator("#impact-wording").fill("Receipt copy");
  await panel.locator("#analyze").click();
  await expect(panel.locator("#change-summary")).toContainText(head);
  await expect(panel.locator("#rows")).toContainText("Receipt for a cancelled cash transaction");
  await expect(panel.locator("#rows")).not.toContainText("Duplicate invoice");
  await panel.locator("#impact-benchmark-history").fill("defects.json");
  await panel.locator("#impact-benchmark-environment").fill("local-acceptance");
  await panel.locator("#impact-benchmark").click();
  const confirm = page.locator(".monaco-dialog-box:visible");
  await expect(confirm).toContainText(head, { timeout: 15_000 });
  await expect(confirm).toContainText("example.atlassian.net · SHOP · checkout");
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  const benchmark = panel.locator("#impact-benchmark");
  const result = panel.locator("#impact-benchmark-result");
  await expect(result).toBeVisible();
  await expect(result).toContainText("canceled before any tests ran");
  await expect(benchmark).toBeEnabled();
  const executions = () => readFileSync(path.join(root, "executed.txt"), "utf8").trim().split("\n").sort();
  assert.deepEqual(executions(), ["Visa"]);
  await benchmark.click();
  await expect(confirm).toContainText(head, { timeout: 15_000 });
  await confirm.getByRole("button", { name: "Run benchmark", exact: true }).click();
  await expect(result).toBeVisible({ timeout: 60_000 });
  assert.equal(await result.getAttribute("data-state"), "complete", await result.innerText());
  await expect(result).toContainText(head);
  await expect(result).toContainText("2 workers · 19 tests");
  await expect(result).toContainText(/[1-9]\d* runtime locations recorded/);
  assert.deepEqual(executions(), ["Amex", "Amex", "Debit", "Debit", "Visa", "Visa", "Visa"]);
  const evidence = (name: string) => result.locator(`[data-benchmark-evidence="${name}"]`);
  const visa = "Review payment by Visa";
  const cash = "Receipt for a cancelled cash transaction";
  await expect(evidence("baseline")).toContainText(visa);
  await expect(evidence("baseline")).not.toContainText(cash);
  await expect(evidence("history-added")).toContainText(cash);
  await expect(evidence("history-added")).not.toContainText("Duplicate invoice");
  const failures = evidence("failures");
  await expect(failures.locator("[data-case]")).toHaveCount(3);
  await expect(failures.locator('[data-case="features/payments.feature:8"]')).toContainText(visa);
  await expect(failures).not.toContainText("Settle Visa");
  const misses = evidence("misses");
  await expect(misses.locator("[data-case]")).toHaveCount(2);
  const ranking = misses.locator('[data-case="features/receipts.feature:19"]');
  await expect(ranking).toContainText(cash);
  await expect(ranking.locator("p")).toContainText("Ranking miss");
  const invoice = misses.locator('[data-case="features/receipts.feature:22"]');
  await expect(invoice).toContainText("Duplicate invoice");
  await expect(invoice.locator("p")).toContainText("Missing map connection");
  await invoice.locator("select").selectOption({ label: "Missing coverage" });
  await expect(invoice.locator("select option:checked")).toHaveText("Missing coverage");
  const elapsed = async (name: string) => {
    const metric = result.locator(`[data-benchmark-metric="${name}"]`);
    const value = Number(await metric.getAttribute("data-value"));
    assert.ok(Number.isFinite(value), await metric.innerText());
    return value;
  };
  for (const name of ["ranking-ms", "history-ranking-ms", "untraced-ms", "traced-ms"]) {
    assert.ok(await elapsed(name) > 0, name);
  }
  const extra = await elapsed("traced-ms") - await elapsed("untraced-ms");
  assert.ok(Math.abs(extra - await elapsed("additional-ms")) < 0.01);
}
