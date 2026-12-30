import * as path from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { runImpactCheckout } from "./impact-checkout";
import { resolveVSCodeExecutablePath, resolveVSCodeVersion } from "./vscode-executable-path";

async function availablePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate the workbench inspection port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function createFeaturePathWorkspace(temp: string): string {
  const root = path.join(temp, "workspace");
  mkdirSync(path.join(root, ".vscode"), { recursive: true });
  writeFileSync(path.join(root, ".vscode", "settings.json"), JSON.stringify({
    "playwrightBddRunner.testFilePattern": "{ui,checkout}/**/*.feature",
  }));
  for (const [directory, feature, scenario] of [
    ["ui", "Storefront payments", "Submit a storefront payment"],
    ["api", "API payments", "Process an API payment"],
    ["archive", "Archived payments", "Replay an archived payment"],
  ] as const) {
    mkdirSync(path.join(root, directory));
    writeFileSync(path.join(root, directory, "payments.feature"),
      `Feature: ${feature}\n\n  Scenario: ${scenario}\n    Given a payment\n`);
  }
  return root;
}

function createInsightsWorkspace(temp: string, extension: string): string {
  const root = path.join(temp, "workspace");
  mkdirSync(path.join(root, "features"), { recursive: true });
  mkdirSync(path.join(root, "external"));
  mkdirSync(path.join(root, ".vscode"));
  symlinkSync(path.join(extension, "node_modules"), path.join(root, "node_modules"), "junction");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "insights-fixture", private: true }));
  writeFileSync(path.join(root, ".vscode", "settings.json"), JSON.stringify({ "files.exclude": { "**/test-results": true } }));
  writeFileSync(path.join(root, "playwright.config.ts"), `import { defineConfig } from "@playwright/test";
import { defineBddConfig } from "playwright-bdd";
export default defineConfig({ workers: 1, testDir: defineBddConfig({ features: "features/*.feature", steps: "features/steps.ts" }) });
`);
  writeFileSync(path.join(root, "features", "payments.feature"), `Feature: Native payments
  Scenario: Reject a native payment
    Given the payment ledger rejects the transaction
`);
  writeFileSync(path.join(root, "features", "steps.ts"), `import { createBdd } from "playwright-bdd";
const { Given } = createBdd();
Given("the payment ledger rejects the transaction", () => {throw new Error("Fixture payment declined");});
`);
  writeFileSync(path.join(root, "external", "playwright.config.cjs"),
    'module.exports = { testDir: ".", outputDir: "../.external-results", workers: 1 };\n');
  writeFileSync(path.join(root, "external", "receipts.spec.ts"), `import { expect, test } from "@playwright/test";
test("Print a terminal receipt", () => {expect("receipt printed").toContain("printed");});
`);
  return root;
}

async function main(): Promise<void> {
  // If this env var is set in the host shell (e.g. when running inside another Electron app), the test runner's Electron will behave as Node and fail to launch. Strip it.
  delete process.env["ELECTRON_RUN_AS_NODE"];

  const extensionDevelopmentPath = path.resolve(__dirname, "..", "..", "..");
  const extensionTestsPath = path.resolve(__dirname, "suite", "index.js");
  const fixtureWorkspacePath = path.resolve(
    extensionDevelopmentPath,
    "src",
    "test",
    "integration",
    "fixtures",
    "workspace"
  );
  const packageJson = JSON.parse(readFileSync(path.resolve(extensionDevelopmentPath, "package.json"), "utf8")) as {
    engines: { vscode: string };
  };
  const requestedVersion = process.env["SPECWRIGHT_VSCODE_VERSION"] ?? "stable";
  const version = resolveVSCodeVersion(requestedVersion, packageJson.engines.vscode);
  console.log(`Testing with VS Code ${version}`);
  const downloadedExecutablePath = await downloadAndUnzipVSCode({ extensionDevelopmentPath, version });
  const inspectionPort = process.env["SPECWRIGHT_PROGRESS_UI"] === "1"
    ? await availablePort()
    : undefined;

  const selected = process.env["SPECWRIGHT_INTEGRATION_TEST"];
  const executable = resolveVSCodeExecutablePath(downloadedExecutablePath);
  if (selected === "impact-change.js" && !inspectionPort) {throw new Error("Impact acceptance requires SPECWRIGHT_PROGRESS_UI=1.");}
  if (inspectionPort && (!selected || selected === "**/*.test.js" || selected === "impact-change.js")) {
    await runImpactCheckout(executable, extensionDevelopmentPath, inspectionPort);
    if (selected === "impact-change.js") {return;}
  }
  const featurePathSettings = selected === "feature-path-settings.test.js";
  const insightsReports = selected === "test-insights-report-discovery.test.js";
  if (featurePathSettings && !inspectionPort) {throw new Error("Feature path settings acceptance requires SPECWRIGHT_PROGRESS_UI=1.");}
  if (insightsReports && !inspectionPort) {throw new Error("Test Insights acceptance requires SPECWRIGHT_PROGRESS_UI=1.");}
  const temp = insightsReports ? mkdtempSync(path.join(realpathSync(tmpdir()), "sw-ui-"))
    : featurePathSettings ? mkdtempSync(path.join(tmpdir(), "specwright-feature-paths-")) : undefined;
  try {
    const workspace = temp ? (insightsReports ? createInsightsWorkspace(temp, extensionDevelopmentPath) : createFeaturePathWorkspace(temp)) : fixtureWorkspacePath;
    await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath,
      extensionTestsPath,
      ...(inspectionPort === undefined ? {} : {
        extensionTestsEnv: { SPECWRIGHT_WORKBENCH_PORT: String(inspectionPort),
          ...(insightsReports ? { SPECWRIGHT_INSIGHTS_NODE: process.execPath } : {}) },
      }),
      launchArgs: [
        `--folder-uri=${pathToFileURL(workspace).toString()}`,
        "--disable-extensions",
        ...(temp ? [`--user-data-dir=${path.join(temp, "profile")}`, "--disable-workspace-trust"] : []),
        ...(inspectionPort === undefined ? [] : [
          "--remote-debugging-address=127.0.0.1",
          `--remote-debugging-port=${inspectionPort}`,
        ]),
      ],
    });
  } finally {
    if (temp) {rmSync(temp, { force: true, recursive: true });}
  }
}

main().catch((err) => {
  console.error("Integration tests failed:", err);
  process.exit(1);
});
