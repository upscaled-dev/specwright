import { expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { quoteExecutableArgument } from "../../utils/shell";
import { parseExecutableCommand } from "../../core/bounded-command-runner";
import { normalizePathKey } from "../../utils/playwright-json-parser";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";
import { makeFixture, reportJson } from "./helpers/test-provider-fixture";
import type { ShellRunner } from "../../core/test-executor";
import { fakeMemento } from "./helpers/test-provider-fixture";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import { Logger } from "../../utils/logger";

it.each([
  { reporter: "list", prior: "", useConfigReporters: false },
  { reporter: "list", prior: "--reporter=line", useConfigReporters: false },
  { reporter: "list,json", prior: "--reporter=line", useConfigReporters: false },
  { reporter: "list", prior: "--reporter=line", useConfigReporters: true },
])("keeps the target regex and records the display command ($reporter, previous $prior, config $useConfigReporters)",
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
    const contributeShard = vi.fn();
    executor.registerArtifactSink(12, { contributeShard });

    try {
      const result = await executor.runSuiteWithOutput(undefined, 12);

      expect(result.scenarioDetails).toEqual([
        expect.objectContaining({ scenarioName: title, lineNumber: 4, status: "passed" }),
      ]);
      const args = parseExecutableCommand(shell.mock.calls[0]![0]).args;
      expect(args[args.indexOf("--grep") + 1]).toBe(grep);
      expect(args.filter((arg) => arg.startsWith("--reporter="))).toEqual(
        [prior, useConfigReporters ? "" : "--reporter=list,json"].filter(Boolean)
      );
      const recorded = playwrightCommand.replace(quoteExecutableArgument(configFile), '"playwright.config.ts"');
      expect(contributeShard).toHaveBeenCalledExactlyOnceWith(12, expect.objectContaining({
        command: useConfigReporters ? recorded : `${recorded} --reporter=${reporter}`,
      }));
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
);

it.each(["suite", "feature"] as const)("redacts commands from a saved %s run without a workspace folder", async (kind) => {
  const fixture = makeFixture();
  const grep = String.raw`Pay \(card\) --reporter=blob`;
  const configFile = path.join(fixture.root, "playwright.config.ts");
  const absoluteFilter = String.raw`/(?:^/work/checkout/test\.feature\.spec\.js$|^/private/outside/third\.spec\.js$)/i`;
  const locationFilter = String.raw`/test\.feature\.spec\.js$/i:6:3`;
  const config = makeConfig({
    bddgenCommand: "",
    playwrightCommand: [
      "npx playwright test", "--grep", quoteExecutableArgument(grep), "--config", quoteExecutableArgument(configFile),
      quoteExecutableArgument(absoluteFilter), quoteExecutableArgument(locationFilter),
    ].join(" "),
    workingDirectory: fixture.root,
  });
  const shell = vi.fn<ShellRunner>(async (_command, _workingDir, env) => {
    fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson(fixture, [
      { title: "Pay (card) --reporter=blob", line: 6, status: "passed" },
    ]));
    return { success: true, output: "", error: "", returnCode: 0 };
  });
  const workspace = { ...vscode.workspace, workspaceFolders: undefined };
  const { executor } = makeExecutor(config, shell, { workspace });
  const memento = fakeMemento();
  const artifacts = new RunArtifactStore(memento, Logger.create());
  const handle = artifacts.beginBatch(kind === "suite" ? { kind } : { kind, filePath: fixture.featurePath });
  executor.registerArtifactSink(handle, artifacts);

  try {
    const result = kind === "suite"
      ? await executor.runSuiteWithOutput(undefined, handle)
      : await executor.runPathFilterWithOutput(fixture.featurePath, undefined, handle);
    artifacts.sealBatch(handle, "complete");
    const artifact = new RunArtifactStore(memento, Logger.create()).latest();

    expect(result.success).toBe(true);
    expect(artifact?.results).toMatchObject([{
      scenario: { filePath: normalizePathKey(fixture.featurePath), name: "Pay (card) --reporter=blob", line: 4 },
      outcome: "passed",
    }]);
    expect(shell.mock.calls[0]?.[1]).toBe(fixture.root);
    const executed = parseExecutableCommand(shell.mock.calls[0]![0]).args;
    expect(executed.slice(3, 9)).toEqual(["--grep", grep, "--config", configFile, absoluteFilter, locationFilter]);
    if (kind === "feature") {
      expect(executed[9]).toContain(path.basename(fixture.root));
      expect(executed[9]).toContain(String.raw`test\.feature\.spec\.js`);
    }
    const shard = artifact?.shards[0];
    expect(shard?.workingDir).toBe(normalizePathKey(fixture.root));
    const display = parseExecutableCommand(shard?.command ?? "").args;
    expect(display.slice(3)).toEqual([
      "--grep", grep, "--config", "[Path unavailable]", "[Path unavailable]", locationFilter,
      ...(kind === "feature" ? ["[Path unavailable]"] : []), "--reporter=list",
    ]);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("records a sibling feature result without saving the absolute fallback selector", async () => {
  const fixture = makeFixture();
  const workingDir = fs.realpathSync(fixture.root);
  const sibling = `${workingDir}-shared`;
  const feature = path.join(sibling, "payment.feature");
  const grep = String.raw`Pay \(card\)`;
  const shell = vi.fn<ShellRunner>(async (_command, _workingDir, env) => {
    fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson(fixture, [
      { title: "Pay (card)", line: 6, status: "passed" },
    ]));
    return { success: true, output: "", error: "", returnCode: 0 };
  });
  const config = makeConfig({
    bddgenCommand: "",
    playwrightCommand: `npx playwright test --grep ${quoteExecutableArgument(grep)}`,
    workingDirectory: workingDir,
  });
  const workspace = { ...vscode.workspace, workspaceFolders: [
    { name: "Payment", uri: vscode.Uri.file(workingDir), index: 0 },
  ] };
  const { executor } = makeExecutor(config, shell, { workspace });
  const memento = fakeMemento();
  const artifacts = new RunArtifactStore(memento, Logger.create());
  const handle = artifacts.beginBatch({ kind: "feature", filePath: feature });
  executor.registerArtifactSink(handle, artifacts);

  try {
    fs.mkdirSync(sibling);
    fs.renameSync(fixture.featurePath, feature);
    const spec = fs.readFileSync(fixture.genSpecPath, "utf8");
    fs.writeFileSync(fixture.genSpecPath, spec.replace("features/test.feature", () => feature));

    const result = await executor.runPathFilterWithOutput(feature, undefined, handle);
    artifacts.sealBatch(handle, "complete");
    const artifact = new RunArtifactStore(memento, Logger.create()).latest();

    expect(result.success).toBe(true);
    expect(artifact?.results).toMatchObject([
      { scenario: { filePath: normalizePathKey(feature), name: "Pay (card)", line: 4 }, outcome: "passed" },
    ]);
    const executed = parseExecutableCommand(shell.mock.calls[0]![0]).args;
    expect(executed[5]).toMatch(/\.\*\?\^.*-shared/);
    const display = parseExecutableCommand(artifact?.shards[0]?.command ?? "").args;
    expect(display.slice(3)).toEqual(["--grep", grep, "[Path unavailable]", "--reporter=list"]);
  } finally {
    fs.rmSync(sibling, { recursive: true, force: true });
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32").each([
  { kind: "feature", link: "unchanged" },
  { kind: "feature", link: "removed" },
  { kind: "feature", link: "retargeted" },
  { kind: "suite", link: "removed" },
  { kind: "suite", link: "retargeted" },
] as const)(
  "records the $kind result without exposing physical command paths (link $link)", async ({ kind, link }) => {
    const fixture = makeFixture();
    const physical = fs.realpathSync(fixture.root);
    const alias = `${fixture.root}-alias`;
    const replacement = `${fixture.root}-replacement`;
    fs.symlinkSync(physical, alias, "dir");
    const feature = path.join(alias, "features", "test.feature");
    const grep = String.raw`Pay \(card\)`;
    const configFile = path.join(physical, "playwright.config.cjs");
    const reporter = path.join(physical, "reporter.cjs");
    const playwrightCommand = [
      "npx playwright test", `--grep=${quoteExecutableArgument(grep)}`,
      `--tsconfig=${quoteExecutableArgument(path.join(physical, "tsconfig.json"))}`,
      `-c${quoteExecutableArgument(configFile)}`, `--config ${quoteExecutableArgument(configFile)}`,
      `--reporter=${quoteExecutableArgument(`line,${reporter}`)}`,
      "--project shop",
    ].join(" ");
    const shell = vi.fn<ShellRunner>(async (_command, _workingDir, env) => {
      fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, reportJson({ ...fixture, root: physical }, [
        { title: "Pay (card)", line: 6, status: "passed" },
      ]));
      if (link !== "unchanged") {fs.unlinkSync(alias);}
      if (link === "retargeted") {
        fs.mkdirSync(replacement);
        fs.symlinkSync(replacement, alias, "dir");
      }
      return { success: true, output: "", error: "", returnCode: 0 };
    });
    const config = makeConfig({ bddgenCommand: "", playwrightCommand, workingDirectory: alias });
    const workspace = { ...vscode.workspace, workspaceFolders: [{ name: "Payment", uri: vscode.Uri.file(alias), index: 0 }] };
    const { executor } = makeExecutor(config, shell, { workspace });
    const memento = fakeMemento();
    const artifacts = new RunArtifactStore(memento, Logger.create());
    const handle = artifacts.beginBatch(kind === "feature" ? { kind, filePath: feature } : { kind });
    executor.registerArtifactSink(handle, artifacts);

    try {
      const result = kind === "feature"
        ? await executor.runPathFilterWithOutput(feature, undefined, handle)
        : await executor.runSuiteWithOutput(undefined, handle);
      artifacts.sealBatch(handle, "complete");
      const artifact = new RunArtifactStore(memento, Logger.create()).latest();

      expect(result.success).toBe(true);
      expect(artifact?.results).toMatchObject([{ scenario: { name: "Pay (card)", line: 4 }, outcome: "passed" }]);
      const executed = parseExecutableCommand(shell.mock.calls[0]![0]).args;
      expect(executed).toContain(configFile);
      expect(executed).toContain(`--reporter=line,${reporter}`);
      expect(artifact?.shards[0]?.workingDir).toBe(alias);
      const display = artifact?.shards[0]?.command ?? "";
      expect(display).not.toContain(physical);
      expect(display).not.toContain(alias);
      if (kind === "feature" && link === "removed") {
        expect(display).toBe("[Command unavailable]");
      } else {
        const args = parseExecutableCommand(display).args;
        expect(args.slice(0, 3)).toEqual(["--no-install", "playwright", "test"]);
        const shownPath = (name: string): string => link === "unchanged" ? name : "[Path unavailable]";
        expect(args).toEqual(expect.arrayContaining([
          `--grep=${grep}`, `--tsconfig=${shownPath("tsconfig.json")}`, `-c${shownPath("playwright.config.cjs")}`,
          "--config", shownPath("playwright.config.cjs"), `--reporter=line,${shownPath("reporter.cjs")}`,
          "--project", "shop", "--reporter=list",
        ]));
        if (kind === "feature") {
          expect(args[args.indexOf("shop") + 1]).toEqual(link === "unchanged"
            ? expect.stringContaining(String.raw`test\.feature\.spec\.js`) : "[Path unavailable]");
        }
      }
    } finally {
      if (fs.existsSync(alias)) {fs.unlinkSync(alias);}
      fs.rmSync(fixture.root, { recursive: true, force: true });
      fs.rmSync(replacement, { recursive: true, force: true });
    }
  }
);
