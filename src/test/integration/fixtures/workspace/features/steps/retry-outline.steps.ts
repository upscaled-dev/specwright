import { existsSync, writeFileSync } from "node:fs";
import { createBdd } from "playwright-bdd";

const { Given } = createBdd();

Given("native retry row {string} completes", async ({ $testInfo }, row: string) => {
  if (row === "first" && existsSync(".debug-stop")) {
    writeFileSync(".debug-stop/worker", String(process.pid));
    await new Promise<void>(() => undefined);
  }
  if (row !== "first" && $testInfo.retry === 0) {
    $testInfo.setTimeout(2_000);
    await new Promise<void>(() => undefined);
  }
});
