import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { captureFileVersions } from "../../traceability/run-artifact-store";
import { describe, it, expect, vi } from "vitest";
import { FeatureParser } from "../../parsers/feature-parser";
import { makeFeatureStepResolver } from "../../xray/feature-step-resolver";
import type { StepResolver } from "../../xray/execution-importers";
import type { ScenarioRef } from "../../traceability/scenario-ref";

function resolverFor(content: string): StepResolver {
  const parser = FeatureParser.create();
  const parsed = parser.parseFeatureContent(content);
  if (parsed === null) {
    throw new Error("fixture failed to parse");
  }
  vi.spyOn(parser, "parseFeatureFile").mockReturnValue(parsed);
  return makeFeatureStepResolver(parser);
}

const resolveScenario = resolverFor(
  "Feature: Calculator\n\n@TEST_CALC-1\nScenario: Add two numbers\n  Given a calculator\n  When I add 2 and 3\n  Then I see 5\n"
);

const resolveOutline = resolverFor(
  "Feature: Calculator\n\n@TEST_CALC-2\nScenario Outline: Multiply\n  When I multiply <a> by <b>\n  Then the result is <r>\n  Examples:\n    | a | b | r |\n    | 2 | 3 | 6 |\n    | 4 | 5 | 20 |\n"
);

function ref(name: string, kind: ScenarioRef["kind"], outlineName?: string): ScenarioRef {
  return { filePath: "/ws/calc.feature", line: 4, name, kind, ...(outlineName !== undefined ? { outlineName } : {}) };
}

describe("makeFeatureStepResolver", () => {
  it("resolves a plain scenario by title, returning the feature name and current step text", () => {
    expect(resolveScenario(ref("Add two numbers", "scenario"))).toEqual({
      featureName: "Calculator",
      steps: ["Given a calculator", "When I add 2 and 3", "Then I see 5"],
    });
  });

  it("returns undefined when the scenario no longer exists (renamed/deleted since the run)", () => {
    expect(resolveScenario(ref("Subtract two numbers", "scenario"))).toBeUndefined();
  });

  it("resolves an outline by its outline name (rows share one template)", () => {
    const resolution = resolveOutline(ref("Multiply", "outline", "Multiply"));
    expect(resolution?.featureName).toBe("Calculator");
    expect(resolution?.steps).toEqual(["When I multiply <a> by <b>", "Then the result is <r>"]);
  });

  it("returns undefined for an outline whose name changed", () => {
    expect(resolveOutline(ref("Divide", "outline", "Divide"))).toBeUndefined();
  });
});

describe("source identity during publication", () => {
  it("matches duplicate titles by line and rejects ambiguous legacy references", () => {
    const resolve = resolverFor("Feature: F\nScenario: A\n Given first\nScenario: A\n Given second\n");
    const scenario = ref("A", "scenario");
    expect(resolve(scenario)?.steps).toEqual(["Given second"]);
    expect(resolve({ ...scenario, line: 0 })).toBeUndefined();
  });

  it("rejects an ambiguous outline title but resolves the correct declaration and row", () => {
    const resolve = resolverFor([
      "Feature: F", "Scenario Outline: Same", " Given first <n>", " Examples:", " | n |", " | 1 |",
      "Scenario Outline: Same", " Given second <n>", " Examples:", " | n |", " | 2 |",
    ].join("\n"));
    const outline = ref("Same", "outline", "Same");
    expect(resolve({ ...outline, line: 0 })).toBeUndefined();
    expect(resolve({ ...outline, line: 2 })?.steps).toEqual(["Given first <n>"]);
    expect(resolve({ ...outline, line: 11 })?.steps).toEqual(["Given second <n>"]);
  });

  it("matches a named Examples block only at its captured location", () => {
    const resolve = resolverFor("Feature: F\nScenario Outline: S\n Given <n>\n Examples: Numbers\n | n |\n | 1 |\n");
    const block = { ...ref("S", "examplesBlock", "S"), examplesBlockName: "Numbers" };
    expect(resolve(block)?.steps).toEqual(["Given <n>"]);
    expect(resolve({ ...block, examplesBlockName: "Other" })).toBeUndefined();
  });

  it("parses once per pass and rejects edits preserving both line and title on confirmation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-source-"));
    try {
      const filePath = path.join(dir, "a.feature");
      fs.writeFileSync(filePath, "Feature: F\nScenario: A\n Given first\nScenario: B\n Given second\n");
      const parser = FeatureParser.create();
      const parseFile = vi.spyOn(parser, "parseFeatureFile");
      const detail = { scenarioName: "B", status: "passed" as const, featurePath: filePath, lineNumber: 4 };
      const versions = await captureFileVersions([detail, detail], dir);
      const missing = await captureFileVersions([{ ...detail, attachmentPaths: [dir, path.join(dir, "missing.png")] }], dir);
      expect([...missing.values()]).toContain("missing");
      const [version] = versions.values();
      expect(version).toBeTruthy();
      const resolve = makeFeatureStepResolver(parser);
      const scenario = { ...ref("B", "scenario"), filePath };
      expect(resolve(scenario, version)?.steps).toEqual(["Given second"]);
      expect(resolve({ ...scenario, name: "A", line: 2 }, version)?.steps).toEqual(["Given first"]);
      expect(parseFile).toHaveBeenCalledOnce();
      fs.writeFileSync(filePath, "Feature: F\nScenario: A\n Given first\nScenario: B\n Given replaced\n");
      expect(makeFeatureStepResolver(parser)(scenario, version)).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
