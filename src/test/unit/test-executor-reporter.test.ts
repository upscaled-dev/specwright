import { expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { quoteExecutableArgument } from "../../utils/shell";
import { parseExecutableCommand } from "../../core/bounded-command-runner";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";
import { makeFixture, reportJson } from "./helpers/test-provider-fixture";
import type { ShellRunner } from "../../core/test-executor";

it.each([
  { reporter: "list", prior: "", useConfigReporters: false },
  { reporter: "list", prior: "--reporter=line", useConfigReporters: false },
  { reporter: "list,json", prior: "--reporter=line", useConfigReporters: false },
  { reporter: "list", prior: "--reporter=line", useConfigReporters: true },
])("keeps the target regex and configured reporters ($reporter, previous $prior, config $useConfigReporters)",
  async ({ reporter, prior, useConfigReporters }) => {
    const fixture = makeFixture();
    const title = "Approve (card) --reporter=blob";
    const grep = String.raw`Approve \(card\) --reporter=blob`;
    const configFile = path.join(fixture.root, "playwright.config.ts");
    const playwrightCommand = [
      "npx playwright test", prior, "--grep", quoteExecutableArgument(grep), "--config",
      quoteExecutableArgument(configFile),
    ].filter(Boolean).join(" ");
    const shell = vi.fn<ShellRunner>(async (_command, _workingDir, env) => {
      fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson(fixture, [
        { title, line: 6, status: "passed" },
      ]));
      return { success: true, output: "", error: "", returnCode: 0 };
    });
    const workspace = { ...vscode.workspace, workspaceFolders: [
      { name: "Payment", uri: vscode.Uri.file(fixture.root), index: 0 },
    ] };
    const config = makeConfig({ bddgenCommand: "", playwrightCommand, workingDirectory: fixture.root });
    vi.spyOn(config, "reporter", "get").mockReturnValue(reporter);
    vi.spyOn(config, "useConfigReporters", "get").mockReturnValue(useConfigReporters);
    const { executor } = makeExecutor(config, shell, { workspace });
    try {
      const result = await executor.runSuiteWithOutput();

      expect(result.scenarioDetails).toEqual([
        expect.objectContaining({ scenarioName: title, lineNumber: 4, status: "passed" }),
      ]);
      const args = parseExecutableCommand(shell.mock.calls[0]![0]).args;
      expect(args[args.indexOf("--grep") + 1]).toBe(grep);
      expect(args.filter((arg) => arg.startsWith("--reporter="))).toEqual(
        [prior, useConfigReporters ? "" : "--reporter=list,json"].filter(Boolean)
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);
