import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  captureGeneratedSpecFreshness,
  captureGenerationInputs,
  sameFingerprints,
  sameGeneratedSpecFreshness,
} from "../../core/generated-spec-freshness";
import type { ShellRunner } from "../../core/test-executor";
import { withGeneratedRegistrations } from "./helpers/generated-spec";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";

describe("generated spec freshness", () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "generated-freshness-")));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relative: string, content = ""): string {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  function writeProject(): string {
    write("features/a.feature", "Feature: Freshness");
    write("steps/a.ts", "export const step = true;");
    write("playwright.config.ts", "export default {};");
    write("package.json", "{}");
    write("package-lock.json", "{}");
    write("npm-shrinkwrap.json", "{}");
    write("yarn.lock", "");
    write("pnpm-lock.yaml", "");
    write("bun.lockb", "");
    write(".env.test", "TOKEN=local");
    write("data/example.yaml", "answer: 42");
    write("reports/large.json", "not an input");
    write(".features-gen/README.txt", "not a spec");
    return write(".features-gen/features/a.feature.spec.js", "generated");
  }

  it("captures relevant inputs and generated specs while excluding reports and its own output", async () => {
    const spec = writeProject();

    const snapshot = await captureGeneratedSpecFreshness(root, ".features-gen");

    expect(snapshot?.inputs.join("\n")).toContain("features/a.feature:");
    expect(snapshot?.inputs.join("\n")).toContain("steps/a.ts:");
    expect(snapshot?.inputs.join("\n")).toContain(".env.test:");
    expect(snapshot?.inputs.join("\n")).not.toContain("reports/large.json:");
    expect(snapshot?.inputs.join("\n")).not.toContain(".features-gen/");
    expect(snapshot?.generatedSpecs.join("\n")).toContain(path.basename(spec));
  });

  it("detects source and generated-spec changes, additions, and deletions", async () => {
    const spec = writeProject();
    const before = await captureGeneratedSpecFreshness(root, ".features-gen");
    fs.appendFileSync(path.join(root, "steps/a.ts"), "\nchanged");
    const sourceChanged = await captureGeneratedSpecFreshness(root, ".features-gen");
    fs.appendFileSync(spec, "\nmanual edit");
    const outputChanged = await captureGeneratedSpecFreshness(root, ".features-gen");
    fs.unlinkSync(spec);
    const deleted = await captureGeneratedSpecFreshness(root, ".features-gen");

    expect(before).toBeDefined();
    expect(sourceChanged).toBeDefined();
    expect(outputChanged).toBeDefined();
    expect(deleted).toBeDefined();
    if (!before || !sourceChanged || !outputChanged || !deleted) {throw new Error("Expected freshness snapshots");}
    expect(sameGeneratedSpecFreshness(before, sourceChanged)).toBe(false);
    expect(sameFingerprints(sourceChanged.generatedSpecs, outputChanged.generatedSpecs)).toBe(false);
    expect(deleted.generatedSpecs).toEqual([]);
  });

  it("fails closed for cancellation, output outside the project, and linked source trees", async () => {
    writeProject();
    const cancelled = new AbortController();
    cancelled.abort();
    const outside = path.join(os.tmpdir(), "outside-generated-specs");
    const linkedSource = path.join(root, "steps", "linked.ts");
    fs.symlinkSync(path.join(root, "steps", "a.ts"), linkedSource);

    await expect(captureGenerationInputs(root, ".features-gen", cancelled.signal)).resolves.toBeUndefined();
    await expect(captureGeneratedSpecFreshness(root, outside)).resolves.toBeUndefined();
    await expect(captureGenerationInputs(root, ".features-gen")).resolves.toBeUndefined();
  });

  it("fails closed when the generated output root is a file", async () => {
    write("features/a.feature", "Feature: Freshness");
    write(".features-gen", "not a directory");

    await expect(captureGeneratedSpecFreshness(root, ".features-gen")).resolves.toBeUndefined();
  });

  it("fails closed when the generated directory vanishes", async () => {
    write("features/a.feature", "Feature: Freshness");

    await expect(captureGeneratedSpecFreshness(root, ".features-gen")).resolves.toBeUndefined();
  });

  it("fails closed on a deeply nested source layout", async () => {
    let nested = "nested";
    for (let index = 0; index <= 32; index += 1) {nested = path.join(nested, "next");}
    write(path.join(nested, "a.feature"), "Feature: Too deep");

    await expect(captureGenerationInputs(root, ".features-gen")).resolves.toBeUndefined();
  });

  function recordingExecutor() {
    const calls: string[] = [];
    const shell: ShellRunner = async (command) => {
      calls.push(command);
      return { success: true, output: "{}", error: "", returnCode: 0 };
    };
    const { executor } = makeExecutor(makeConfig({ workingDirectory: root }), shell);
    return { executor, calls };
  }

  it.each([
    ["features/reports/steps.ts", 2],
    ["src/coverage/steps.ts", 2],
    ["steps/.cache/steps.ts", 2],
    ["packages/ui/test-results/steps.ts", 2],
    ["features/reports/b.feature", 2],
    ["reports/summary.json", 1],
    ["artifacts/test-results/.last-run.json", 1],
    ["e2e/allure-results/abc-result.json", 1],
    ["packages/ui/node_modules/dep/index.js", 1],
  ])("regenerates before a repeated run only when %s is a source input", async (edited, generations) => {
    write("playwright.config.ts", "export default {};");
    write(".features-gen/features/a.feature.spec.js", withGeneratedRegistrations([
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":7,"pickleLine":3,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n")));
    const target = { filePath: write("features/a.feature", "Feature: F"), lineNumber: 3, scenarioName: "S" };
    const file = write(edited, "before");
    const { executor, calls } = recordingExecutor();

    await executor.runScenarioWithOutput(target);
    fs.appendFileSync(file, " after");
    await executor.runScenarioWithOutput(target);

    expect(calls.filter((command) => command === "npx bddgen")).toHaveLength(generations);
    expect(calls.filter((command) => command.includes("playwright test"))).toHaveLength(2);
  });

  function writeFeatureRun(): string {
    write("playwright.config.ts", "export default {};");
    write(".features-gen/features/a.feature.spec.js", "// Generated from: features/a.feature\n");
    return write("features/a.feature", "Feature: F");
  }

  it("runs a feature beside generated-directory links without following them", async () => {
    const feature = writeFeatureRun();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "generated-outside-"));
    try {
      const linked = path.join(outside, "linked.feature.spec.js");
      fs.writeFileSync(linked, "// Generated from: features/a.feature\n");
      fs.symlinkSync(outside, path.join(root, ".features-gen", "linked-directory"), "junction");
      fs.symlinkSync(linked, path.join(root, ".features-gen", "linked.feature.spec.js"));
      const { executor, calls } = recordingExecutor();

      const result = await executor.runPathFilterWithOutput(feature);

      expect(result.infrastructureFailure).toBeUndefined();
      expect(calls.at(-1)).toMatch(/features.+a\\+\.feature\\+\.spec\\+\.js/u);
      expect(calls.at(-1)).not.toContain("linked");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each([
    ["more than 12,000 entries", () => {
      for (let index = 0; index < 12_000; index += 1) {fs.writeFileSync(path.join(root, ".features-gen", `${index}.txt`), "");}
    }],
    ["directories nested more than 32 levels deep", () => {
      fs.mkdirSync(path.join(root, ".features-gen", ...Array.from({ length: 33 }, () => "d")), { recursive: true });
    }],
  ])("names the scan limit when the generated directory has %s", async (limit, exceed) => {
    const feature = writeFeatureRun();
    exceed();
    const { executor, calls } = recordingExecutor();

    const result = await executor.runPathFilterWithOutput(feature);

    expect(result.infrastructureFailure).toContain(limit);
    expect(calls.some((command) => command.includes("playwright test"))).toBe(false);
  }, 60_000);
});
