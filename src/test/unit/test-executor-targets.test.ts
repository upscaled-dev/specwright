import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import * as vscode from "vscode";
import { parseExecutableCommand } from "../../core/bounded-command-runner";
import { TestExecutor, ShellRunner } from "../../core/test-executor";
import { canReuseGeneratedSpecs } from "../../core/generated-spec-reuse";
import { normalizePathKey } from "../../utils/playwright-json-parser";
import { fileVersion } from "../../traceability/file-version";
import { withGeneratedRegistrations } from "./helpers/generated-spec";

interface ShellCall {
  command: string;
  workingDir: string;
  extraEnv?: NodeJS.ProcessEnv | undefined;
}


describe("TestExecutor working-directory inference (monorepo)", () => {
  let calls: ShellCall[];
  let recordingShell: ShellRunner;
  let tmpDir: string;

  beforeEach(() => {
    calls = [];
    recordingShell = async (command, workingDir, extraEnv) => {
      calls.push({ command, workingDir, ...(extraEnv ? { extraEnv } : {}) });
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    tmpDir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "executor-cwd-")));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeWorkspace(): typeof vscode.workspace {
    return {
      ...vscode.workspace,
      workspaceFolders: [
        { name: "ws", index: 0, uri: vscode.Uri.file(tmpDir) },
      ],
    } as unknown as typeof vscode.workspace;
  }

  function write(relPath: string, content = ""): string {
    const abs = nodePath.join(tmpDir, ...relPath.split("/"));
    fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return abs;
  }

  it("runs from the package owning the nearest playwright.config, not the workspace root", async () => {
    write("packages/e2e/playwright.config.ts", "export default {};");
    const feature = write("packages/e2e/features/login.feature", "Feature: F");
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell, {
      workspace: makeWorkspace(),
    });

    await executor.runScenarioWithOutput({ filePath: feature });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.workingDir).toBe(nodePath.join(tmpDir, "packages", "e2e"));
  });

  it("passes an exact directory selector to Playwright for a monorepo folder run", async () => {
    write("packages/e2e/playwright.config.ts", "export default {};");
    write("packages/e2e/features/login/child.feature", "Feature: Login flow");
    write("packages/e2e/features/login.feature", "Feature: Login page");
    const intended = write("packages/e2e/.features-gen/features/login/child.feature.spec.js", "// Generated from: features/login/child.feature\n");
    const sibling = write("packages/e2e/.features-gen/features/login.feature.spec.js", "// Generated from: features/login.feature\n");
    const prefixed = write("packages/e2e/.features-gen/myfeatures/login/child.feature.spec.js", "// Generated from: myfeatures/login/child.feature\n");
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell, {
      workspace: makeWorkspace(),
    });

    await executor.runPathFilterWithOutput(nodePath.join(tmpDir, "packages/e2e/features/login"));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.workingDir).toBe(nodePath.join(tmpDir, "packages/e2e"));
    const { args } = parseExecutableCommand(calls[0]!.command);
    const filter = args[args.indexOf("test") + 1]!;
    const explicit = filter.startsWith("/") && filter.endsWith("/");
    const regex = explicit ? new RegExp(filter.slice(1, -1)) : new RegExp(filter, "i");
    expect([intended, sibling, prefixed].filter((file) => regex.test(file))).toEqual([intended]);
    expect(explicit).toBe(true);
  });

  it("limits a generated path run to the intended source in each project", async () => {
    const project = "spec/e2e";
    write(`${project}/playwright.config.ts`, "export default {};");
    const generated = ".bdd+[generated]";
    const specs = new Map([
      ["spec/one.feature", [`${generated}/spec/one.feature.spec.js`]],
      ["features/login/one.feature", [`${generated}/features/login/one.feature.spec.js`, `${generated}/Chrome+CI/login/one.feature.spec.ts`]],
      ["other/features/login/two.feature", [`${generated}/other/features/login/two.feature.spec.js`]],
      ["features/pay (cash).feature", [`${generated}/features/pay (cash).feature.spec.js`, `${generated}/Chrome+CI/pay (cash).feature.spec.ts`]],
      ["archive/features/pay (cash).feature", [`${generated}/archive/features/pay (cash).feature.spec.js`]],
      ["features/other.feature", [`${generated}/features/other.feature.spec.js`]],
    ]);
    const generatedFile = (relative: string): string => nodePath.join(tmpDir, project, relative);
    for (const source of specs.keys()) {write(`${project}/${source}`, "Feature: Example\n");}
    const shell: ShellRunner = async (command, cwd, env) => {
      if (command === "npx bddgen") {
        for (const [source, files] of specs) {
          for (const file of files) {write(`${project}/${file}`, `// Generated from: ${source}\n`);}
        }
      }
      return recordingShell(command, cwd, env);
    };
    const { executor } = makeExecutor(makeConfig({ featuresGenDir: generated }), shell, { workspace: makeWorkspace() });
    const all = [...specs.values()].flat().map(generatedFile);
    for (const [target, source] of [["spec", "spec/one.feature"], ["features/login", "features/login/one.feature"],
      ["features/pay (cash).feature", "features/pay (cash).feature"], ["features/other.feature", "features/other.feature"]] as const) {
      await executor.runPathFilterWithOutput(generatedFile(target));
      const { args } = parseExecutableCommand(calls.at(-1)!.command);
      const filter = new RegExp(args[args.indexOf("test") + 1]!.slice(1, -1));
      expect(all.filter((file) => filter.test(file))).toEqual(specs.get(source)!.map(generatedFile));
    }
  });

  it.each([false, true])("selects a delegated scope by path when no configured spec records it (directory exists: %s)", async (exists) => {
    const feature = write("features/pay.feature", "Feature: Payment\n");
    if (exists) {write(".features-gen/archive/features/pay.feature.spec.js", "// Generated from: archive/features/pay.feature\n");}
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell, { workspace: makeWorkspace() });

    const result = await executor.runPathFilterWithOutput(feature);

    expect(result.infrastructureFailure ?? "").not.toContain("Run bddgen and check playwrightBddRunner.featuresGenDir");
    const { args } = parseExecutableCommand(calls[0]!.command);
    const selector = args[args.indexOf("test") + 1]!;
    expect(selector).toMatch(/^\/.*\/$/);
    const filter = new RegExp(selector.slice(1, -1));
    const otherProject = nodePath.join(tmpDir, ".other-gen", "Chrome+CI", "features");
    expect(filter.test(nodePath.join(otherProject, "pay.feature.spec.ts"))).toBe(true);
    expect(filter.test(nodePath.join(otherProject, "repay.feature.spec.ts"))).toBe(false);
    if (exists) {expect(filter.test(nodePath.join(tmpDir, ".features-gen/archive/features/pay.feature.spec.js"))).toBe(false);}
  });

  it("does not run a broader folder when verified selectors exceed the command budget", async () => {
    const source = "features/pay.feature";
    const feature = write(source, "Feature: Payment\n");
    for (let index = 0; index < 130; index++) {
      write(`.features-gen/project-${index}-${"x".repeat(180)}/${source}.spec.js`, `// Generated from: ${source}\n`);
    }
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), recordingShell, { workspace: makeWorkspace() });

    const result = await executor.runPathFilterWithOutput(feature);

    expect(result.infrastructureFailure).toContain("The scoped Playwright command exceeds the safe argument limit");
    expect(calls).toEqual([]);
  });

  it("falls back to the workspace folder root when no playwright.config exists", async () => {
    const feature = write("packages/e2e/features/login.feature", "Feature: F");
    const { executor } = makeExecutor(makeConfig(), recordingShell, {
      workspace: makeWorkspace(),
    });

    await executor.runScenarioWithOutput({ filePath: feature, scenarioName: "s" });

    expect(calls[0]!.workingDir).toBe(tmpDir);
  });

  it("an explicit workingDirectory setting always wins over inference", async () => {
    write("packages/e2e/playwright.config.ts", "export default {};");
    const feature = write("packages/e2e/features/login.feature", "Feature: F");
    const { executor } = makeExecutor(
      makeConfig({ workingDirectory: "packages/other" }),
      recordingShell,
      { workspace: makeWorkspace() }
    );

    await executor.runScenarioWithOutput({ filePath: feature, scenarioName: "s" });

    expect(calls[0]!.workingDir).toBe(nodePath.join(tmpDir, "packages", "other"));
  });

  it("resolves a relative working directory from the process when no folder is open", () => {
    const workspace = { ...vscode.workspace, workspaceFolders: undefined } as unknown as typeof vscode.workspace;
    const { executor } = makeExecutor(
      makeConfig({ workingDirectory: "packages/e2e" }), recordingShell, { workspace }
    );

    expect(executor.workingDirectoryFor("/repo/features/login.feature"))
      .toBe(nodePath.resolve(process.cwd(), "packages/e2e"));
  });

  it("stops the config walk at the workspace folder boundary", async () => {
    // A config placed in os.tmpdir() (above the workspace root) must not be picked up;
    // the walk stops at the workspace folder.
    const feature = write("features/login.feature", "Feature: F");
    const { executor } = makeExecutor(makeConfig(), recordingShell, {
      workspace: makeWorkspace(),
    });

    await executor.runScenarioWithOutput({ filePath: feature, scenarioName: "s" });

    expect(calls[0]!.workingDir).toBe(tmpDir);
  });
});

describe("TestExecutor exact-target generation", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "executor-retry-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeWorkspace(): typeof vscode.workspace {
    return {
      ...vscode.workspace,
      workspaceFolders: [{ name: "ws", index: 0, uri: vscode.Uri.file(tmpDir) }],
    } as unknown as typeof vscode.workspace;
  }

  function write(relPath: string, content = ""): string {
    const abs = nodePath.join(tmpDir, ...relPath.split("/"));
    fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, withGeneratedRegistrations(content));
    return abs;
  }

  function writeSpec(): void {
    write("playwright.config.ts", "export default {};");
    write(
      ".features-gen/features/a.feature.spec.js",
      `// Generated from: features/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":7,"pickleLine":3,"steps":[]},
]; // bdd-data-end`
    );
  }

  function sourceSnapshot(filePath: string) {
    return { filePath, version: fileVersion(fs.statSync(filePath, { bigint: true })) };
  }

  it("stops a stale selected source before generation", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F\nScenario: before");
    const snapshot = sourceSnapshot(feature);
    write("features/a.feature", "Feature: F\nScenario: after");
    const calls: string[] = [];
    const { executor } = makeExecutor(makeConfig(), async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    }, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "before",
      sourceSnapshots: [snapshot],
    });

    expect(calls).toEqual([]);
    expect(result.infrastructureFailure).toContain("selected source changed after discovery");
  });

  it("stops before Playwright when generation changes a selected source", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F\nScenario: before");
    const snapshot = sourceSnapshot(feature);
    const calls: string[] = [];
    const { executor } = makeExecutor(makeConfig(), async (command) => {
      calls.push(command);
      if (command === "npx bddgen") {write("features/a.feature", "Feature: F\nScenario: after");}
      return { success: true, output: "{}", error: "", returnCode: 0 };
    }, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "before",
      sourceSnapshots: [snapshot],
    });

    expect(calls).toEqual(["npx bddgen"]);
    expect(result.infrastructureFailure).toContain("selected source changed after discovery");
  });

  it("does not publish an older Playwright result after the selected source changes", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F\nScenario: before");
    const snapshot = sourceSnapshot(feature);
    const calls: string[] = [];
    const { executor } = makeExecutor(makeConfig(), async (command) => {
      calls.push(command);
      if (command !== "npx bddgen") {write("features/a.feature", "Feature: F\nScenario: after");}
      return { success: true, output: "{}", error: "", returnCode: 0 };
    }, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "before",
      sourceSnapshots: [snapshot],
    });

    expect(calls).toHaveLength(2);
    expect(result.infrastructureFailure).toContain("selected source changed after discovery");
    expect(result.scenarioDetails).toBeUndefined();
  });

  it("does not retain live details when cancellation follows a selected-source change", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F\nScenario: before");
    const snapshot = sourceSnapshot(feature);
    const abort = new AbortController();
    const { executor } = makeExecutor(makeConfig(), async (command) => {
      if (command === "npx bddgen") {
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      write("features/a.feature", "Feature: F\nScenario: after");
      abort.abort();
      return { success: false, output: "partial", error: "Cancelled", returnCode: 130 };
    }, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "before",
      sourceSnapshots: [snapshot],
      signal: abort.signal,
    });

    expect(result.error).toBe("Cancelled");
    expect(result.scenarioDetails).toBeUndefined();
  });

  it("fails closed when no generator is configured and an exact target has no generated spec", async () => {
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toEqual([]);
    expect(result.infrastructureFailure).toContain("bddgenCommand");
    expect(result.infrastructureFailure).toContain("preRunCommand");
  });

  it("reuses one verified default generation for unchanged exact scenario runs", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(1);
    expect(calls).toHaveLength(3);
  });

  it("reuses a verified generation for another exact row in the same project", async () => {
    write("playwright.config.ts", "export default {};");
    write(".features-gen/features/a.feature.spec.js", `// Generated from: features/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":7,"pickleLine":3,"steps":[]},
  {"pwTestLine":11,"pickleLine":4,"steps":[]},
]; // bdd-data-end`);
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    await executor.runScenarioWithOutput({ filePath: feature, lineNumber: 3, scenarioName: "First" });
    await executor.runScenarioWithOutput({ filePath: feature, lineNumber: 4, scenarioName: "Second" });

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(1);
    expect(calls.at(-1)).toContain(":11");
  });

  it.each([
    { command: "npx playwright test", args: [], generationCount: 1 },
    { command: "npx playwright test --project=shop", args: ["--project=shop"], generationCount: 2 },
    { command: "npx playwright test --project shop", args: ["--project=shop"], generationCount: 2 },
  ])("runs selected feature rows in one exact command with $command", async ({ command, args, generationCount }) => {
    write("playwright.config.ts", "export default {};");
    const first = write("features/a.feature", "Feature: A");
    const second = write("features/b.feature", "Feature: B");
    write(".features-gen/features/a.feature.spec.js", `// Generated from: features/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":7,"pickleLine":3,"steps":[]},
]; // bdd-data-end`);
    write(".features-gen/features/b.feature.spec.js", `// Generated from: features/b.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":11,"pickleLine":5,"steps":[]},
]; // bdd-data-end`);
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ playwrightCommand: command }), shell, { workspace: makeWorkspace() });
    const target = {
      filePath: first,
      sourceTargets: [
        { filePath: first, lines: [3] },
        { filePath: second, lines: [5] },
      ],
    };

    expect(executor.canBatchSelectedTests()).toBe(true);
    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(generationCount);
    expect(calls.filter((command) => command.includes("playwright test"))).toHaveLength(2);
    const parsed = parseExecutableCommand(calls[1]!);
    expect(parsed.args.filter((arg) => arg.startsWith("--project"))).toEqual(args);
    expect(parsed.args).not.toContain("shop");
    expect(calls[1]).toContain(":7");
    expect(calls[1]).toContain(":11");
    expect(calls[1]).not.toContain("--grep");
  });

  it.each([
    "pnpm exec playwright test --project=shop", "npx playwright test --project=*", "npx playwright test --project=",
    "npx playwright test --project --other", "npx playwright test --project=shop --project=admin",
    "npx playwright test --project shop admin", "npx playwright test --project=shop --grep=checkout",
    "npx playwright test --project=shop && echo done", 'npx playwright test --project="shop',
  ])("does not batch the configured command %j", (playwrightCommand) => {
    const shell: ShellRunner = async () => {throw new Error("Eligibility must not start Playwright");};
    const { executor } = makeExecutor(makeConfig({ playwrightCommand }), shell, { workspace: makeWorkspace() });
    expect(executor.canBatchSelectedTests()).toBe(false);
  });

  it("batches only the default no-hook command shape and refuses an irreducibly oversized exact command", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    expect(makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() }).executor.canBatchSelectedTests()).toBe(true);
    expect(makeExecutor(makeConfig({ preRunCommand: "prepare" }), shell, { workspace: makeWorkspace() }).executor.canBatchSelectedTests()).toBe(false);
    expect(makeExecutor(makeConfig({ tags: "@smoke" }), shell, { workspace: makeWorkspace() }).executor.canBatchSelectedTests()).toBe(false);
    expect(makeExecutor(makeConfig({ bddgenCommand: "pnpm bddgen" }), shell, { workspace: makeWorkspace() }).executor.canBatchSelectedTests()).toBe(false);

    const { executor } = makeExecutor(makeConfig({
      playwrightCommand: `npx playwright test ${"x".repeat(24 * 1024)}`,
    }), shell, { workspace: makeWorkspace() });
    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      sourceTargets: [{ filePath: feature, lines: [3] }],
    });

    expect(result.infrastructureFailure).toContain("safe cross-platform argument limit");
    expect(calls).toEqual(["npx bddgen"]);
  });

  it("fails closed for empty or unmapped selected source groups", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    const empty = await executor.runScenarioWithOutput({ filePath: feature, sourceTargets: [] });
    const unmapped = await executor.runScenarioWithOutput({
      filePath: feature,
      sourceTargets: [{ filePath: feature, lines: [99] }],
    });

    expect(empty.infrastructureFailure).toContain("No exact selected-test targets");
    expect(unmapped.infrastructureFailure).toContain("line 99 has no bddFileData mapping");
    expect(calls.every((command) => command === "npx bddgen")).toBe(true);
  });

  it("records one artifact shard for an exact selected batch without inventing one invocation owner", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const shell: ShellRunner = async () => ({ success: true, output: "{}", error: "", returnCode: 0 });
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const contributeShard = vi.fn();
    const sink = executor.registerArtifactSink(41, { contributeShard });
    const target = { scenario: { filePath: feature, line: 3, name: "S", kind: "scenario" as const }, resultLines: [3] };
    try {
      await executor.runScenarioWithOutput({
        filePath: feature,
        sourceTargets: [{ filePath: feature, lines: [3] }],
        artifactBatch: 41,
      }, [target]);
      expect(contributeShard).toHaveBeenCalledWith(41, expect.objectContaining({ details: [] }));
      expect(contributeShard.mock.calls[0]![1]?.invocation).toBeUndefined();
    } finally {
      sink.dispose();
    }
  });

  it("does not split an oversized selector discovered only while refreshing a stale batch", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    let generations = 0;
    const writeLongProjects = (): void => {
      for (let index = 0; index < 130; index++) {
        write(`.features-gen/${"project-" + String(index).padStart(3, "0") + "-" + "x".repeat(180)}/features/a.feature.spec.js`, `// Generated from: features/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":7,"pickleLine":3,"steps":[]},
]; // bdd-data-end`);
      }
    };
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "npx bddgen" && ++generations === 2) {writeLongProjects();}
      if (command.startsWith("npx playwright test")) {
        return { success: false, output: "No tests found", error: "", returnCode: 1 };
      }
      return { success: true, output: "", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      sourceTargets: [{ filePath: feature, lines: [3] }],
    });

    expect(result.infrastructureFailure).toContain("safe cross-platform argument limit");
    expect(result.selectedBatchTooLarge).toBeUndefined();
    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
    expect(calls.filter((command) => command.startsWith("npx playwright test"))).toHaveLength(1);
  });

  it("regenerates an exact scenario when its feature changes", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    fs.appendFileSync(feature, "\n# changed");
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
  });

  it("regenerates when a generated spec is edited after a successful generation", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const spec = nodePath.join(tmpDir, ".features-gen/features/a.feature.spec.js");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    fs.appendFileSync(spec, "\n// manual edit");
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
  });

  it("honors the reuseGeneratedSpecs off switch", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ reuseGeneratedSpecs: false }), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
  });

  it("does not scan or reuse a workspace without a local Playwright project", async () => {
    write(
      ".features-gen/features/a.feature.spec.js",
      `// Generated from: features/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":7,"pickleLine":3,"steps":[]},
]; // bdd-data-end`
    );
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
  });

  it("rejects a missing feature and a feature under generated output", () => {
    write("playwright.config.ts", "export default {};");
    const generatedFeature = write(".features-gen/features/a.feature", "Feature: Generated");
    const options = { lineNumber: 3, scenarioName: "S" };

    expect(canReuseGeneratedSpecs(makeConfig(), {
      ...options,
      filePath: nodePath.join(tmpDir, "features/missing.feature"),
    }, tmpDir, "npx bddgen")).toBe(false);
    expect(canReuseGeneratedSpecs(makeConfig(), {
      ...options,
      filePath: generatedFeature,
    }, tmpDir, "npx bddgen")).toBe(false);
  });

  it("invalidates a reusable generation after an intervening broad run", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput({ filePath: feature });
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(3);
  });

  it("does not seed reuse when a source changes during bddgen", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    let generations = 0;
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "npx bddgen" && ++generations === 2) {
        fs.appendFileSync(feature, "\n# changed while generating");
      }
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    fs.appendFileSync(feature, "\n# changed before generating");
    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(3);
  });

  it("clears a cached generation when cancellation arrives before lookup", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const controller = new AbortController();
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return command === "npx bddgen" && controller.signal.aborted
        ? { success: false, output: "interrupted", error: "", returnCode: 1 }
        : { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    controller.abort();
    await executor.runScenarioWithOutput({ ...target, signal: controller.signal });
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(3);
  });

  it("clears a cache hit when Playwright is cancelled", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const controller = new AbortController();
    let playwrightRuns = 0;
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command.includes("playwright")) {
        playwrightRuns += 1;
        const cancelled = playwrightRuns === 2;
        if (cancelled) {controller.abort();}
        return { success: !cancelled, output: "{}", error: "", returnCode: cancelled ? 1 : 0 };
      }
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput({ ...target, signal: controller.signal });
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
    expect(calls[1]).toContain("playwright");
    expect(calls[2]).toContain("playwright");
    expect(calls[3]).toBe("npx bddgen");
  });

  it("clears a cached generation after bddgen fails", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    let generations = 0;
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "npx bddgen" && ++generations === 2) {
        return { success: false, output: "generator failed", error: "", returnCode: 2 };
      }
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    fs.appendFileSync(feature, "\n# change requires generation");
    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(3);
  });

  it("runs exact targets without reuse when source scanning is too deep from the first run", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    let nested = "d";
    for (let index = 0; index <= 32; index += 1) {nested = nodePath.join(nested, "d");}
    write(nodePath.join(nested, "input.ts"), "export {}; ");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(2);
    expect(calls.filter((command) => command.includes("playwright"))).toHaveLength(2);
  });

  it("invalidates a warm cache when source scanning becomes too deep", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });
    const target = { filePath: feature, lineNumber: 3, scenarioName: "S" };

    await executor.runScenarioWithOutput(target);
    let nested = "d";
    for (let index = 0; index <= 32; index += 1) {nested = nodePath.join(nested, "d");}
    write(nodePath.join(nested, "input.ts"), "export {}; ");
    await executor.runScenarioWithOutput(target);
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(3);
  });

  it("does not cross-target a same-basename spec owned by another feature", async () => {
    const feature = write("features/a.feature", "Feature: F");
    write(
      ".features-gen/a.feature.spec.js",
      `// Generated from: other/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":7,"pickleLine":3,"steps":[]},
]; // bdd-data-end`
    );
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toEqual([]);
    expect(result.infrastructureFailure).toContain(`belongs to ${nodePath.join(tmpDir, "other/a.feature")}`);
    expect(result.infrastructureFailure).toContain("No broader target was executed");
  });

  it("uses generated specs prepared by the pre-run command", async () => {
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "prepare specs") {writeSpec();}
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "", preRunCommand: "prepare specs" }), shell, {
      workspace: makeWorkspace(),
    });

    await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe("prepare specs");
    expect(calls[1]).toContain(":7");
    expect(calls[1]).not.toContain("--grep");
  });

  it("runs the exact source line in every generated BDD project", async () => {
    const feature = write("features/a.feature", "Feature: F");
    const data = (line: number): string => [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      `  {"pwTestLine":${line},"pickleLine":3,"steps":[]},`,
      "]; // bdd-data-end",
    ].join("\n");
    write(".features-gen/features/a.feature.spec.js", data(9));
    write(".features-gen/browser/a.feature.spec.js", data(13));
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(":9");
    expect(calls[0]).toContain(":13");
  });

  it("runs selected outline rows in one command across tag-filtered projects", async () => {
    const feature = write("features/a.feature", [
      "Feature: Payments",
      "  Scenario Outline: Pay by <method>",
      "    Given a cart",
      "    @browser",
      "    Examples:",
      "      | method |",
      "      | card   |",
      "    @mobile",
      "    Examples:",
      "      | method |",
      "      | wallet |",
      "      | debit  |",
    ].join("\n"));
    const projects = [
      ["browser", [[7, "card"]]],
      ["mobile", [[11, "wallet"], [12, "debit"]]],
    ] as const;
    for (const [project, rows] of projects) {
      write(`.features-gen/${project}/a.feature.spec.js`, [
        "// Generated from: features/a.feature",
        ...rows.map(([, method]) => `test('Pay by ${method}', async () => {});`),
        "const bddFileData = [ // bdd-data-start",
        ...rows.map(([line], i) => `  {"pwTestLine":${i + 2},"pickleLine":${line},"steps":[]},`),
        "]; // bdd-data-end",
      ].join("\n"));
    }
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      outlineName: "Pay by <method>",
      sourceLineTargets: [7, 11],
    });

    expect(result.infrastructureFailure).toBeUndefined();
    expect(calls).toHaveLength(1);
    const { args } = parseExecutableCommand(calls[0]!);
    const targets = args.filter((arg) => arg.includes("a\\.feature"));
    expect(targets).toHaveLength(projects.length);
    const candidates = projects.map(([project]) => nodePath.join(tmpDir, `.features-gen/${project}/a.feature.spec.js`));
    for (const [index, target] of targets.entries()) {
      expect(target).toMatch(/^\/.*\/:2$/);
      const filter = new RegExp(target.slice(1, -3));
      expect(candidates.filter((candidate) => filter.test(candidate))).toEqual([candidates[index]]);
    }
    expect(args).not.toContain("--grep");
  });

  it("rejects a duplicate generated title before launching Playwright and names both source rows", async () => {
    const feature = write("features/a.feature", "Feature: Checkout");
    write(".features-gen/features/a.feature.spec.js", [
      "// Generated from: features/a.feature",
      "test.describe('Checkout', () => {",
      "  test.describe('Pay <method>', () => {",
      "    test('Pay online', async () => {});",
      "    test('Pay online', async () => {});",
      "  });",
      "});",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":4,"pickleLine":8,"steps":[]},',
      '  {"pwTestLine":5,"pickleLine":9,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    const calls: string[] = [];
    const { executor } = makeExecutor(makeConfig(), async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    }, { workspace: makeWorkspace() });
    const result = await executor.runScenarioWithOutput({
      filePath: feature, outlineName: "Pay <method>", sourceLineTargets: [9],
    });
    expect(result.infrastructureFailure).toContain("lines 8 and 9");
    expect(result.infrastructureFailure).toContain("unique");
    expect(calls).toEqual(["npx bddgen"]);
  });

  it("does not launch Playwright when a selected outline row lacks a generated mapping", async () => {
    const feature = write("features/a.feature", "Feature: F");
    write(".features-gen/features/a.feature.spec.js", [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":9,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      outlineName: "Outline",
      sourceLineTargets: [7, 8],
    });

    expect(calls).toEqual(["npx bddgen"]);
    expect(result.infrastructureFailure).toContain("line 8 has no bddFileData mapping");
    expect(result.infrastructureFailure).toContain("No broader target was executed");
  });

  it("re-resolves every outline row together after a stale no-tests result", async () => {
    const feature = write("features/a.feature", "Feature: F");
    const spec = ".features-gen/features/a.feature.spec.js";
    const writeRows = (first: number, second?: number): void => {
      write(spec, [
        "// Generated from: features/a.feature",
        "const bddFileData = [ // bdd-data-start",
        `  {"pwTestLine":${first},"pickleLine":7,"steps":[]},`,
        ...(second === undefined ? [] : [`  {"pwTestLine":${second},"pickleLine":8,"steps":[]},`]),
        "]; // bdd-data-end",
      ].join("\n"));
    };
    writeRows(9, 13);
    const calls: string[] = [];
    let generations = 0;
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "npx bddgen") {
        generations += 1;
        if (generations === 2) {writeRows(11, 15);}
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      return command.includes(":9")
        ? { success: false, output: "Error: no tests found", error: "", returnCode: 1 }
        : { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    await executor.runScenarioWithOutput({ filePath: feature, outlineName: "Outline", sourceLineTargets: [7, 8] });

    expect(calls).toHaveLength(4);
    expect(calls[1]).toContain(":9");
    expect(calls[1]).toContain(":13");
    expect(calls[3]).toContain(":11");
    expect(calls[3]).toContain(":15");
    expect(calls.filter((command) => command.includes("--grep"))).toEqual([]);
  });

  it.each(["", "generator diagnostic"])("stops an exact run when regeneration fails with stderr %j after Playwright finds no tests", async (stderr) => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (calls.length === 3) {
        return { success: false, output: "generator diagnostic", error: stderr, returnCode: 2 };
      }
      return command === "npx bddgen"
        ? { success: true, output: "", error: "", returnCode: 0 }
        : { success: false, output: "Error: no tests found", error: "", returnCode: 1 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe("npx bddgen");
    expect(calls[1]).toContain(":7");
    expect(calls[2]).toBe("npx bddgen");
    expect(result.infrastructureFailure).toContain("bddgen failed while refreshing the exact target");
    expect(result.infrastructureFailure).toContain("generator diagnostic");
    expect(calls.filter((command) => command.includes("--grep"))).toEqual([]);
  });

  it("returns cancellation when an exact-target refresh is stopped", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const controller = new AbortController();
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (calls.length === 3) {
        controller.abort();
        return { success: false, output: "refresh interrupted", error: "", returnCode: 1 };
      }
      return command === "npx bddgen"
        ? { success: true, output: "", error: "", returnCode: 0 }
        : { success: false, output: "Error: no tests found", error: "", returnCode: 1 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
      signal: controller.signal,
    });

    expect(calls).toHaveLength(3);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Cancelled");
    expect(result.infrastructureFailure).toBeUndefined();
  });

  it("fails closed if refresh loses one row from an outline batch", async () => {
    const feature = write("features/a.feature", "Feature: F");
    const spec = ".features-gen/features/a.feature.spec.js";
    write(spec, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":9,"pickleLine":7,"steps":[]},',
      '  {"pwTestLine":13,"pickleLine":8,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    const calls: string[] = [];
    let generations = 0;
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "npx bddgen") {
        generations += 1;
        if (generations === 2) {
          write(spec, [
            "// Generated from: features/a.feature",
            "const bddFileData = [ // bdd-data-start",
            '  {"pwTestLine":11,"pickleLine":7,"steps":[]},',
            "]; // bdd-data-end",
          ].join("\n"));
        }
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      return { success: false, output: "Error: no tests found", error: "", returnCode: 1 };
    };
    const { executor } = makeExecutor(makeConfig(), shell, { workspace: makeWorkspace() });

    const result = await executor.runScenarioWithOutput({
      filePath: feature, outlineName: "Outline", sourceLineTargets: [7, 8],
    });

    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain(":9");
    expect(calls[1]).toContain(":13");
    expect(result.infrastructureFailure).toContain("line 8 has no bddFileData mapping");
    expect(calls.filter((command) => command.includes("--grep"))).toEqual([]);
  });

  it("regenerates and re-resolves a drifted generated line without grepping sibling rows", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const retryReport = JSON.stringify({
      suites: [{
        specs: [
          {
            title: "S",
            tests: [{ annotations: [{ type: `${feature}:3` }], results: [{ status: "passed" }] }],
          },
          {
            title: "S",
            tests: [{
              annotations: [{ type: `${nodePath.join(tmpDir, "features/other.feature")}:3` }],
              results: [{ status: "passed" }],
            }],
          },
        ],
      }],
    });
    const calls: string[] = [];
    let generations = 0;
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      if (command === "npx bddgen") {
        generations += 1;
        if (generations === 2) {
          write(
            ".features-gen/features/a.feature.spec.js",
            `// Generated from: features/a.feature
const bddFileData = [ // bdd-data-start
  {"pwTestLine":11,"pickleLine":3,"steps":[]},
]; // bdd-data-end`
          );
        }
        return { success: true, output: "", error: "", returnCode: 0 };
      }
      if (command.includes(":7")) {
        return { success: false, output: "Error: no tests found", error: "", returnCode: 1 };
      }
      return { success: true, output: retryReport, error: "", returnCode: 0 };
    };
    const contributeShard = vi.fn();
    const runArtifactStore: Parameters<TestExecutor["registerArtifactSink"]>[1] = { contributeShard };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "npx bddgen" }), shell, {
      workspace: makeWorkspace(),
    });
    const sink = executor.registerArtifactSink(9, runArtifactStore);
    const scenario = { filePath: feature, line: 3, name: "S", kind: "scenario" as const };

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
      artifactBatch: 9,
    }, { scenario, resultLines: [3] });
    sink.dispose();

    expect(calls).toHaveLength(4);
    // The target must use forward slashes; Playwright treats CLI file filters as regexes, so
    // Windows separators (`\b`, `\f`, ...) silently match nothing. Meaningful on win32 CI, where
    // path.relative would otherwise produce backslashes.
    expect(calls[0]).toBe("npx bddgen");
    expect(calls[1]).toContain(":7");
    expect(calls[2]).toBe("npx bddgen");
    expect(calls[3]).toContain(":11");
    expect(calls.filter((command) => command.includes("--grep"))).toEqual([]);
    expect(result.success).toBe(true);
    expect(contributeShard).toHaveBeenCalledOnce();
    expect(contributeShard).toHaveBeenCalledWith(9, expect.objectContaining({
      success: true,
      exitCode: 0,
      invocation: scenario,
    }));
    const capture = contributeShard.mock.calls[0]?.[1] as {
      command: string;
      details: Array<{ featurePath: string; lineNumber?: number }>;
    };
    expect(capture.command).toContain(":11");
    expect(capture.details).toMatchObject([{
      featurePath: normalizePathKey(feature),
      lineNumber: 3,
    }]);
  });

  it("does not retry when the targeted run failed for a different reason", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: false, output: "1 failed", error: "", returnCode: 1 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toHaveLength(1);
    expect(result.success).toBe(false);
  });

  it("does not invent a generation command when an exact target goes stale", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: false, output: "Error: no tests found", error: "", returnCode: 1 };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("--list");
    expect(result.infrastructureFailure).toContain("bddgenCommand");
  });

  it("does not refresh an exact target after an unsafe no-tests result", async () => {
    writeSpec();
    const feature = write("features/a.feature", "Feature: F");
    const failure = "target process remained alive";
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return {
        success: false,
        output: "Error: no tests found",
        error: failure,
        returnCode: 1,
        terminationFailure: failure,
        terminationLease: {
          kind: "posix-group",
          pgid: 81,
          failure,
        },
      };
    };
    const { executor } = makeExecutor(makeConfig({ bddgenCommand: "" }), shell, {
      workspace: makeWorkspace(),
    });

    const result = await executor.runScenarioWithOutput({
      filePath: feature,
      lineNumber: 3,
      scenarioName: "S",
    });

    expect(calls).toHaveLength(1);
    expect(result.admissionUnsafe).toBe(true);
  });

});
