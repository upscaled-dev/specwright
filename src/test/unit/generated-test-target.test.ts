import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  exactGeneratedTargets,
  missingStepSkipLines,
  needsGeneratedSpecs,
} from "../../core/generated-test-target";

describe("generated test targets", () => {
  let root: string;
  let feature: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "generated-target-"));
    feature = path.join(root, "features/a.feature");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeProject(project: string, pwTestLine: number): void {
    const spec = path.join(root, ".features-gen", project, "features/a.feature.spec.js");
    fs.mkdirSync(path.dirname(spec), { recursive: true });
    fs.writeFileSync(spec, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      `  {"pwTestLine":${pwTestLine},"pickleLine":7,"steps":[]},`,
      "]; // bdd-data-end",
    ].join("\n"));
  }

  it("matches a differently cased source identity on Windows", () => {
    writeProject("browser", 17);
    const spec = path.join(root, ".features-gen/browser/features/a.feature.spec.js");
    fs.writeFileSync(spec, fs.readFileSync(spec, "utf8").replace("features/a.feature", "FEATURES/A.feature"));
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7)).toEqual({
      targets: [".features-gen/browser/features/a.feature.spec.js:17"],
    });
  });

  it("keeps an explicit generated spec outside the working directory as an absolute target", () => {
    writeProject("browser", 17);
    const spec = path.join(root, ".features-gen/browser/features/a.feature.spec.js");
    fs.writeFileSync(spec, fs.readFileSync(spec, "utf8").replace("features/a.feature", feature));
    expect(exactGeneratedTargets(path.join(root, "nested"), ".features-gen", feature, 7, [spec])).toEqual({
      targets: [`${spec.split(path.sep).join("/")}:17`],
    });
  });

  it("does not infer missing-step skips from a spec with no trustworthy source identity", () => {
    writeProject("browser", 17);
    const spec = path.join(root, ".features-gen/browser/features/a.feature.spec.js");
    fs.writeFileSync(spec, fs.readFileSync(spec, "utf8").replace(/^.*\n/u, ""));
    expect([...missingStepSkipLines(root, ".features-gen", feature)]).toEqual([]);
  });

  it("resolves an exact target for every generated BDD project", () => {
    const unnamed = path.join(root, ".features-gen", "features/a.feature.spec.js");
    const browser = path.join(root, ".features-gen", "browser/a.feature.spec.js");
    fs.mkdirSync(path.dirname(unnamed), { recursive: true });
    fs.mkdirSync(path.dirname(browser), { recursive: true });
    fs.writeFileSync(unnamed, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":11,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    fs.writeFileSync(browser, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":17,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));

    expect(exactGeneratedTargets(root, ".features-gen", feature, 7)).toEqual({
      targets: [
        ".features-gen/features/a.feature.spec.js:11",
        ".features-gen/browser/a.feature.spec.js:17",
      ],
    });
  });

  it("uses a case-sensitive anchored selector for batched paths with regex characters", () => {
    const special = path.join(root, ".features-gen/features/Foo (v1).feature.spec.js");
    fs.mkdirSync(path.dirname(special), { recursive: true });
    fs.writeFileSync(special, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":11,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));

    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [special], true)).toEqual({
      targets: ["/\\.features-gen/features/Foo \\(v1\\)\\.feature\\.spec\\.js$/:11"],
    });
  });

  it("resolves every outline row in every project and rejects one missing mapping", () => {
    const browser = path.join(root, ".features-gen", "browser/features/a.feature.spec.js");
    const mobile = path.join(root, ".features-gen", "mobile/features/a.feature.spec.js");
    for (const [spec, first, second] of [[browser, 11, 15], [mobile, 21, 25]] as const) {
      fs.mkdirSync(path.dirname(spec), { recursive: true });
      fs.writeFileSync(spec, [
        "// Generated from: features/a.feature",
        "const bddFileData = [ // bdd-data-start",
        `  {"pwTestLine":${first},"pickleLine":7,"steps":[]},`,
        `  {"pwTestLine":${second},"pickleLine":8,"steps":[]},`,
        "]; // bdd-data-end",
      ].join("\n"));
    }
    expect(exactGeneratedTargets(root, ".features-gen", feature, [7, 8])).toEqual({
      targets: [
        ".features-gen/browser/features/a.feature.spec.js:11",
        ".features-gen/browser/features/a.feature.spec.js:15",
        ".features-gen/mobile/features/a.feature.spec.js:21",
        ".features-gen/mobile/features/a.feature.spec.js:25",
      ],
    });

    fs.writeFileSync(mobile, fs.readFileSync(mobile, "utf8").replace(/.*"pickleLine":8.*\n/u, ""));
    expect(exactGeneratedTargets(root, ".features-gen", feature, [7, 8])).toEqual({
      reason: expect.stringContaining(`line 8 has no bddFileData mapping in ${mobile}`),
    });
  });

  it("requires current generated specs for a missing or stale exact map", () => {
    expect(needsGeneratedSpecs(
      root,
      ".features-gen",
      feature,
      7,
      undefined,
      "A",
      false
    )).toBe(true);
    writeProject("browser", 17);
    expect(needsGeneratedSpecs(
      root,
      ".features-gen",
      feature,
      8,
      undefined,
      "A",
      false
    )).toBe(true);
  });

  it("never turns a line-less plain scenario into a generated-spec requirement and name grep", () => {
    expect(needsGeneratedSpecs(
      root,
      ".features-gen",
      feature,
      0,
      undefined,
      "A",
      false
    )).toBe(false);
  });

  it("rejects a same-basename spec that declares a different source feature", () => {
    const spec = path.join(root, ".features-gen/a.feature.spec.js");
    fs.mkdirSync(path.dirname(spec), { recursive: true });
    fs.writeFileSync(spec, [
      "// Generated from: other/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":11,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));

    expect(exactGeneratedTargets(root, ".features-gen", feature, 7)).toEqual({
      reason: expect.stringContaining(`no generated spec belongs to ${feature}`),
    });
  });

  it("pins every matching project and ignores a foreign same-basename candidate", () => {
    const foreign = path.join(root, ".features-gen/a.feature.spec.js");
    fs.mkdirSync(path.dirname(foreign), { recursive: true });
    fs.writeFileSync(foreign, [
      "// Generated from: other/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":5,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    writeProject("browser", 17);
    writeProject("mobile", 23);

    expect(exactGeneratedTargets(root, ".features-gen", feature, 7)).toEqual({
      targets: [
        ".features-gen/browser/features/a.feature.spec.js:17",
        ".features-gen/mobile/features/a.feature.spec.js:23",
      ],
    });
  });

  it("rejects a generated spec with no source identity", () => {
    writeProject("browser", 17);
    const spec = path.join(root, ".features-gen/browser/features/a.feature.spec.js");
    fs.writeFileSync(spec, fs.readFileSync(spec, "utf8").replace(/^.*\n/, ""));
    writeProject("mobile", 23);

    expect(exactGeneratedTargets(root, ".features-gen", feature, 7)).toEqual({
      reason: expect.stringContaining('has no "Generated from" source identity'),
    });
  });

  it("unions missing-step skip lines across projects and ignores foreign specs", () => {
    const browser = path.join(root, ".features-gen/browser/features/a.feature.spec.js");
    fs.mkdirSync(path.dirname(browser), { recursive: true });
    fs.writeFileSync(browser, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":6,"pickleLine":4,"skipped":true},',
      '  {"pwTestLine":12,"pickleLine":9,"skipped":true,"tags":["@skip"]},',
      "]; // bdd-data-end",
    ].join("\n"));
    const foreign = path.join(root, ".features-gen/a.feature.spec.js");
    fs.writeFileSync(foreign, [
      "// Generated from: other/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":5,"pickleLine":20,"skipped":true},',
      "]; // bdd-data-end",
    ].join("\n"));

    expect([...missingStepSkipLines(root, ".features-gen", feature)]).toEqual([4]);
  });

  it("returns no missing-step skip lines when the feature has no generated spec", () => {
    expect(missingStepSkipLines(root, ".features-gen", feature).size).toBe(0);
  });
});
