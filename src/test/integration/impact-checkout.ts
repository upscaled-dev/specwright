import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import { exchangeFiles } from "./impact-observations";
import { fixtureGit } from "../unit/helpers/git-worktree-fixture";

function createImpactCheckout(temp: string, extension: string) {
  const profile = path.join(temp, "profile");
  fs.mkdirSync(path.join(profile, "User"), { recursive: true });
  fs.writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify({
    "window.dialogStyle": "custom", "workbench.startupEditor": "none", "update.mode": "none",
    "playwrightBddRunner.playwrightCommand": "npx playwright test",
    "playwrightBddRunner.bddgenCommand": "npx bddgen",
    "playwrightBddRunner.batchSelectedTests": true,
  }));
  const root = path.join(temp, "checkout");
  fs.mkdirSync(root);
  fs.symlinkSync(path.join(extension, "node_modules"), path.join(root, "node_modules"), "junction");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "impact-fixture", private: true }));
  fs.writeFileSync(path.join(root, "playwright.config.ts"), `import { defineBddConfig } from "playwright-bdd";
export default { workers: 2, fullyParallel: true, projects: [{ name: "checkout", metadata: { environment: "staging" } }], reporter: "list", testDir: defineBddConfig({ features: "features/**/*.feature", steps: ["features/steps/**/*.ts"] }) };
`);
  const git = (...args: string[]) => fixtureGit(root, ["-c", "core.autocrlf=false", ...args]);
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(root, "features", "steps"), { recursive: true });
  fs.writeFileSync(path.join(root, "features", "payments.feature"), `Feature: Checkout
  @REQ_SHOP-142 @AC_SHOP-142_1
  Scenario Outline: Review payment by <card>
    Given I pay using "<card>"

    Examples:
      | card |
      | Visa |
      | Amex |

  @REQ_SHOP-142 @AC_SHOP-142_2
  Scenario: Review payment history
    Given I have an account

  Scenario: Offline purchase by debit
    Given I pay using "Debit"

  Scenario: Wallet chargeback
    Given I have an account
`);
  fs.writeFileSync(path.join(root, "features", "steps", "payments.ts"), `import { createBdd } from "playwright-bdd";
import { pay } from "../../pay";
const { Given } = createBdd();
Given("I pay using {string}", pay);
Given("I have an account", async () => {});
`);
  fs.writeFileSync(path.join(root, "features", "settlement.feature"), `Feature: Settlement
  @REQ_SHOP-143 @AC_SHOP-143_1 @retries:1
  Scenario Outline: Settle <card> <action>
    Given I settle "<card>"

    Examples:
      | card | action |
      | Visa | refund |
      | Amex | void   |
`);
  fs.writeFileSync(path.join(root, "features", "steps", "settlement.ts"), `import { createBdd } from "playwright-bdd";
import { settle } from "../../settlement";
const { Given } = createBdd();
Given("I settle {string}", settle);
`);
  fs.writeFileSync(path.join(root, "settlement.ts"), `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
export async function settle({ $testInfo }, card: string) {
  const attempt = $testInfo.retry + 1;
  appendFileSync("attempts.txt", card + " " + attempt + " " + $testInfo.workerIndex + "\\n");
  if (attempt === 1) {
    writeFileSync(card + ".ready", "");
    await expect.poll(() => existsSync((card === "Visa" ? "Amex" : "Visa") + ".ready")).toBe(true);
  }
  if (card === "Amex") {
    await test.step("Settle second card", async () => {
      expect(card).toBe("Amex");
    });
  } else if (attempt === 1) {
    await test.step("Declined", async () => {
      expect(attempt).toBe(2);
    });
  } else {
    await test.step("Retry accepted", async () => {
      expect(attempt).toBe(2);
    });
  }
}
`);
  addBenchmarkCases(root);
  const handler = path.join(root, "pay.ts");
  const change = (card: string) => fs.writeFileSync(handler,
    `import { appendFileSync } from "node:fs";
export async function pay({}, card: string) {
  appendFileSync("executed.txt", card + "\\n");
  if (card === "${card}") {throw new Error("Card declined");}
}
`);
  change("Amex");
  fs.writeFileSync(path.join(root, "unknown.ts"), "export const unmapped = false;\n");
  git("add", "features", "settlement.ts", "pay.ts", "unknown.ts", "package.json", "playwright.config.ts");
  git("commit", "-qm", "initial checkout");
  git("switch", "-qc", "SHOP-142-payments");
  change("Visa");
  fs.writeFileSync(path.join(root, "unknown.ts"), "export const unmapped = true;\n");
  git("commit", "-qm", "change the declined card", "--", "pay.ts", "unknown.ts");
  git("update-ref", "refs/pull/17/head", "HEAD");
  return { root, profile, workspace: root };
}

// Three persistent failures exercise a mapped test (Visa), a low-ranked wording match and an unrelated test.
function addBenchmarkCases(root: string): void {
  const copies = Array.from({ length: 10 }, (_, index) => "      | " + (index + 1) + " |");
  fs.writeFileSync(path.join(root, "features", "receipts.feature"), `Feature: Receipts
  Scenario Outline: Receipt copy <number>
    Given I print copy <number>

    Examples:
      | number |
${copies.join("\n")}

  @SW_CASE_cash
  Scenario: Receipt for a cancelled cash transaction
    Given I print copy 11

  Scenario: Duplicate invoice
    Given I submit an invoice twice
`);
  fs.writeFileSync(path.join(root, "features", "steps", "receipts.ts"), `import { createBdd } from "playwright-bdd";
import { expect } from "@playwright/test";
const { Given } = createBdd();
Given("I print copy {int}", async ({}, copy: number) => {
  expect(copy).toBeLessThanOrEqual(10);
});
Given("I submit an invoice twice", async () => {
  throw new Error("Duplicate invoice");
});
`);
  fs.writeFileSync(path.join(root, "defects.json"), JSON.stringify({
    version: 1, complete: true, site: "example.atlassian.net", project: "SHOP", suite: "checkout",
    capturedAt: "2026-12-03T12:00:00.000Z",
    reports: [{ id: "20001", key: "SHOP-211", title: "Refund and void requests printed a receipt",
      classification: "confirmed", caseLabels: ["sw1.checkout.cash"] }],
  }));
}

function addSettlementHistory(root: string): void {
  const transfers = Array.from({ length: 2005 }, (_, i) => "      | " + String(i + 1).padStart(4, "0") + " |");
  fs.writeFileSync(path.join(root, "features", "ledger.feature"), `Feature: Card settlement
  @REQ_SHOP-143 @AC_SHOP-143_1
  Scenario Outline: Archive transfer <reference>
    Given I archive transfer "<reference>"
    Then the receipt is available
    And the "password" field contains "fixture-private-value"
    Examples:
      | reference |
${transfers.join("\n")}
`);
  fs.writeFileSync(path.join(root, "features", "steps", "ledger.ts"), `import { createBdd } from "playwright-bdd";
import { appendFileSync } from "node:fs";
const { Given, Then } = createBdd();
Given("I archive transfer {string}", async ({}, reference: string) => {
  appendFileSync("transfers.txt", reference + "\\n");
});
const receipt = ["the receipt", "is available"].join(" ");
Then(receipt, async () => {});
Then('the "password" field contains {string}', async ({}, value: string) => { if (!value) {throw new Error("Missing field value");} });
`);
  fixtureGit(root, ["add", "--", "features/ledger.feature", "features/steps/ledger.ts"]);
  fixtureGit(root, ["commit", "-qm", "exercise a larger settlement history"]);
}

function peerCheckout(temp: string, original: { root: string; profile: string }, extension: string) {
  const root = path.join(temp, "peer");
  const profile = path.join(temp, "p2");
  fixtureGit(temp, ["clone", "-q", "--local", original.root, root]);
  fixtureGit(root, ["branch", "main", "origin/main"]);
  fs.symlinkSync(path.join(extension, "node_modules"), path.join(root, "node_modules"), "junction");
  fs.mkdirSync(path.join(profile, "User"), { recursive: true });
  fs.copyFileSync(path.join(original.profile, "User", "settings.json"), path.join(profile, "User", "settings.json"));
  fs.cpSync(path.join(original.root, ".specwright"), path.join(root, ".specwright"), { recursive: true });
  for (const file of ["rankings.json", ...exchangeFiles]) {
    fs.copyFileSync(path.join(original.root, file), path.join(root, file));
  }
  const workspace = path.join(temp, "peer.code-workspace");
  fs.mkdirSync(path.join(temp, "unrelated"), { recursive: true });
  fs.writeFileSync(workspace, JSON.stringify({ folders: [{ path: "peer" }, { path: "unrelated" }] }));
  return { root, profile, workspace };
}

// VS Code refuses modal prompts in Extension Test mode. A development host with a separate
// profile lets the acceptance test choose Run through the same confirmation as a tester.
export async function runImpactCheckout(executable: string, extension: string, port: number): Promise<void> {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "impact-payments-"));
  try {
    const checkout = createImpactCheckout(temp, extension);
    const harness = path.join(temp, "harness");
    fs.mkdirSync(harness);
    fs.writeFileSync(path.join(harness, "package.json"), JSON.stringify({
      name: "impact-acceptance", publisher: "local", version: "0.0.1", engines: { vscode: "^1.99.0" },
      main: "./main.cjs", activationEvents: ["onStartupFinished"], extensionDependencies: ["upscaled-dev.specwright"],
    }));
    const entry = path.join(__dirname, "impact-change.js");
    for (const mode of ["run", "reopen", "peer", "explore", "scale"]) {
      if (mode === "scale") {addSettlementHistory(checkout.root);}
      const { root, profile, workspace } = mode === "peer" ? peerCheckout(temp, checkout, extension) : checkout;
      const result = path.join(temp, mode + ".txt");
      fs.writeFileSync(path.join(harness, "main.cjs"), `exports.activate = () => { void require(${JSON.stringify(entry)}).activate(${JSON.stringify(root)}, ${JSON.stringify(result)}, "${mode}"); };`);
      await promisify(execFile)(executable, [
        `--user-data-dir=${profile}`, `--extensions-dir=${path.join(temp, "extensions")}`, "--skip-welcome", "--skip-release-notes",
        "--disable-workspace-trust", ...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu-sandbox"] : []),
        "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`,
        `--extensionDevelopmentPath=${extension}`, `--extensionDevelopmentPath=${harness}`, workspace,
      ], {
        timeout: 180_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, SPECWRIGHT_WORKBENCH_PORT: String(port), npm_config_offline: "true" },
      });
      const outcome = fs.readFileSync(result, "utf8");
      if (outcome !== "passed") {throw new Error(outcome);}
    }
    console.log("Impact Analysis verified navigation, exact selection, moved-ref rejection, restored traces, suite misses, team rollback, import order, capability paths, offline exports and exact runs across pages.");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
