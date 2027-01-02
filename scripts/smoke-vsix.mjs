#!/usr/bin/env node

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode, runVSCodeCommand } from "@vscode/test-electron";
import { argumentValue } from "./release-artifact.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

function findVsix() {
  const requested = argumentValue("--vsix");
  if (requested) {return resolve(REPO_ROOT, requested);}

  const dist = resolve(REPO_ROOT, "dist");
  const candidates = readdirSync(dist)
    .filter((name) => name.endsWith(".vsix"))
    .map((name) => resolve(dist, name));
  if (candidates.length !== 1) {
    throw new Error(`Expected one VSIX in dist, found ${candidates.length}`);
  }
  return candidates[0];
}

function smokeWorkspace(directory) {
  const preview = "examples/standard-playwright";
  const root = resolve(directory, preview);
  // Keep the preview's relative package.json lookup, without opening the repository in VS Code.
  cpSync(resolve(REPO_ROOT, "package.json"), resolve(directory, "package.json"));
  for (const file of [
    "package.json", "playwright.config.ts", "tsconfig.json",
    "tests/catalog-client.ts", "tests/catalog.fixtures.ts", "tests/catalog.spec.ts", "tests/specwright-testing.spec.ts",
  ]) {
    cpSync(resolve(REPO_ROOT, preview, file), resolve(root, file));
  }
  cpSync(resolve(REPO_ROOT, "src/test/integration/fixtures/workspace/features/sample.feature"), resolve(root, "features/sample.feature"));
  // Collection requires all three packages to resolve inside this workspace.
  for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
    cpSync(resolve(REPO_ROOT, "node_modules", name), resolve(root, "node_modules", name), { recursive: true });
  }
  return root;
}

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const vsixPath = findVsix();
  const compiled = resolve(REPO_ROOT, "out", "test", "integration");
  const smokeHarness = resolve(REPO_ROOT, "src", "test", "integration", "smoke-harness");
  if (!existsSync(resolve(compiled, "smoke/index.js"))) {throw new Error("Compile integration tests before running the VSIX smoke test");}

  // The integration build (a prerequisite of this script) already owns version and
  // executable resolution; import the compiled module instead of duplicating it here.
  const { resolveVSCodeExecutablePath, resolveVSCodeVersion } = await import(
    pathToFileURL(resolve(compiled, "vscode-executable-path.js")).href
  );
  const packageJson = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  const version = resolveVSCodeVersion(
    process.env.SPECWRIGHT_VSCODE_VERSION ?? "stable",
    packageJson.engines.vscode
  );
  const { availablePort, runWorkbench } = await import(pathToFileURL(resolve(compiled, "workbench.js")).href);
  const profileRoot = mkdtempSync(resolve(realpathSync.native(tmpdir()), "sw-vsix-"));
  const extensionsDir = resolve(profileRoot, "extensions");
  const userDataDir = resolve(profileRoot, "user-data");
  const profileArgs = [`--extensions-dir=${extensionsDir}`, `--user-data-dir=${userDataDir}`];

  try {
    const fixture = smokeWorkspace(profileRoot);
    mkdirSync(resolve(userDataDir, "User"), { recursive: true });
    writeFileSync(resolve(userDataDir, "User/settings.json"), JSON.stringify({
      "window.dialogStyle": "custom", "workbench.startupEditor": "none", "testing.openTesting": "neverOpen",
    }));
    console.log(`Installing ${basename(vsixPath)} into VS Code ${version}`);
    await runVSCodeCommand(
      ["--install-extension", vsixPath, "--force", ...profileArgs],
      { version }
    );
    const downloadedPath = await downloadAndUnzipVSCode({
      version,
      extensionDevelopmentPath: REPO_ROOT,
    });
    await runWorkbench({
      executable: resolveVSCodeExecutablePath(downloadedPath),
      port: await availablePort(),
      profile: userDataDir,
      extensionsDir,
      development: [smokeHarness],
      workspace: fixture,
      result: resolve(profileRoot, "smoke-result.txt"),
    });
    console.log("Installed VSIX discovered BDD and Playwright tests and verified source navigation in Testing and Framework Map");
  } finally {
    rmSync(profileRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
