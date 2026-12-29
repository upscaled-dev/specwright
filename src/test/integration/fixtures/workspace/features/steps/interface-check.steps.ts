import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBdd } from "playwright-bdd";

const { Given } = createBdd();

Given("I exercise interface check row {string}", async ({ $testInfo }, row: string) => {
  const directory = process.env["SPECWRIGHT_INTERFACE_CHECK_DIR"];
  if (!directory) {throw new Error("Missing interface check fixture directory");}
  const attempt = `${row}:${$testInfo.retry}`;
  appendFileSync(join(directory, "attempts.log"), `${$testInfo.project.name}:${attempt}\n`);
  if (existsSync(join(directory, "hold"))) {
    $testInfo.setTimeout(15_000);
    await new Promise<void>(() => { /* Only cancellation or the Playwright timeout ends this step. */ });
  }
  const proof = $testInfo.outputPath("interface-proof.txt");
  writeFileSync(proof, attempt);
  await $testInfo.attach("interface-proof", { path: proof, contentType: "text/plain" });
  if (row === "selected" && $testInfo.retry === 0) {
    throw new Error("Retry the selected interface check row");
  }
});
