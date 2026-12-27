import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import * as path from "node:path";
import { ExtensionConfig } from "../../core/extension-config";
import { TestExecutor, type ShellRunner } from "../../core/test-executor";
import { CommandBuilder } from "../../core/command-builder";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { parseExecutableCommand } from "../../core/bounded-command-runner";
import { PlaywrightBddExtensionContext } from "../../types";
import { Logger } from "../../utils/logger";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { quoteExecutableArgument } from "../../utils/shell";

function config(values: Partial<Record<"bddgenCommand" | "playwrightCommand" | "preRunCommand" | "workingDirectory", string>>): ExtensionConfig {
  return ExtensionConfig.create({
    get: <T>(key: string, defaultValue?: T): T | undefined =>
      key === "bddgenCommand" ? (values.bddgenCommand ?? "") as T
        : values[key as keyof typeof values] as T | undefined ?? defaultValue,
    update: (): Promise<void> => Promise.resolve(),
  } as unknown as vscode.WorkspaceConfiguration, false);
}

function executor(extensionConfig: ExtensionConfig, shell?: ShellRunner): TestExecutor {
  const logger = Logger.create();
  const parser = PlaywrightJsonParser.create(logger);
  const value = TestExecutor.create(
    vscode.workspace,
    vscode.window,
    vscode.debug,
    extensionConfig,
    logger,
    parser,
    shell,
    undefined,
    parseExecutableCommand
  );
  value.setContext({
    logger,
    config: extensionConfig,
    testExecutor: value,
    executionGateway: { execute: vi.fn() },
    discoveryManager: {},
    organizationManager: {},
    featureParser: {},
    playwrightJsonParser: parser,
    commandBuilder: CommandBuilder.create(extensionConfig, logger),
    workspaceTrust: new WorkspaceTrust(() => true),
    traceabilityAdapter: {},
  } as unknown as PlaywrightBddExtensionContext);
  return value;
}

describe("TestExecutor missing-binary hint", () => {
  const missing = "specwright-missing-executable-9834";

  it("appends an actionable hint when the runner cannot spawn Playwright", async () => {
    const result = await executor(config({ playwrightCommand: missing })).runSuiteWithOutput();
    expect(result.error).toContain(`The command "${missing}" was not found`);
    expect(result.error).toContain("playwrightBddRunner.playwrightCommand");
    expect(result.error).toContain("ENOENT");
  });

  it("names the attempted binary from the bddgen step and surfaces it through the bddgen failure", async () => {
    const result = await executor(config({ bddgenCommand: missing })).runScenarioWithOutput({ filePath: "/abs/x.feature" });
    expect(result.error).toContain("bddgen failed");
    expect(result.error).toContain(`The command "${missing}" was not found`);
  });

  it("keeps a real shell missing-command diagnostic actionable for a pre-run hook", async () => {
    const result = await executor(config({ preRunCommand: missing })).runSuiteWithOutput();
    expect(result.error).toContain(`The command "${missing}" was not found`);
  });

  it("does not mistake a missing storageState file for a missing executable", async () => {
    const command = [process.execPath, "-e", "require('node:fs').readFileSync('missing-payment-storage.json')"]
      .map(quoteExecutableArgument).join(" ");
    const result = await executor(config({ bddgenCommand: command })).runSuiteWithOutput();
    expect(result.error).toContain("missing-payment-storage.json");
    expect(result.error).not.toContain("was not found");
  });

  it("does not blame an installed executable when its working directory is missing", async () => {
    const result = await executor(config({
      playwrightCommand: quoteExecutableArgument(process.execPath),
      workingDirectory: path.join(process.cwd(), missing),
    })).runSuiteWithOutput();
    expect(result.error).toContain("ENOENT");
    expect(result.error).not.toContain("was not found");
  });

  it("does not interpret a started Playwright process's diagnostics as a spawn error", async () => {
    const playwrightCommand = [
      process.execPath, "-e", "process.stderr.write('test helper: command not found'); process.exit(127)", "--",
    ].map(quoteExecutableArgument).join(" ");
    const result = await executor(config({ playwrightCommand })).runSuiteWithOutput();
    expect(result.error).toContain("test helper: command not found");
    expect(result.error).not.toContain("was not found");
  });

  it("does not append the hint to an ordinary test failure", async () => {
    const shell: ShellRunner = async () => ({
      success: false,
      output: JSON.stringify({ suites: [{ specs: [{ title: "s", file: "/abs/x.feature", tests: [{ results: [{ status: "failed" }] }] }] }] }),
      error: "1 failed",
      returnCode: 1,
    });
    const result = await executor(config({ bddgenCommand: "" }), shell).runScenarioWithOutput({ filePath: "/abs/x.feature" });
    expect(result.error).not.toContain("was not found");
  });
});
