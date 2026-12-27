import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scopedGeneratedSpecFilter } from "../../core/generated-test-target";

// Separate from generated-test-target.test.ts because its file system spies slow every header read here.
describe("scoped runs through the real bddgen and Playwright", () => {
  const binaries = path.join(process.cwd(), "node_modules");
  const FEATURES = 400;
  let sandbox: string;
  let project: string;
  let collected: Array<{ project: string; file: string }>;

  /** Every test Playwright lists, with the absolute path its filters are matched against. */
  function list(...filters: string[]): typeof collected {
    const report = JSON.parse(execFileSync(process.execPath, [
      path.join(binaries, "@playwright/test/cli.js"), "test", "--list", "--reporter=json", ...filters,
    ], { cwd: project, encoding: "utf8", stdio: "pipe", maxBuffer: 64 * 1024 * 1024 })) as {
      config: { rootDir: string };
      suites: Array<{ file: string; specs: Array<{ tests: Array<{ projectName: string }> }>; suites?: unknown[] }>;
    };
    const tests = (suite: typeof report.suites[number]): Array<{ projectName: string }> =>
      [...suite.specs.flatMap((spec) => spec.tests), ...((suite.suites ?? []) as typeof report.suites).flatMap(tests)];
    return report.suites.flatMap((suite) => tests(suite).map(({ projectName }) => (
      { project: projectName, file: path.resolve(report.config.rootDir, suite.file) })));
  }

  const scoped = (target: string): Promise<string> => scopedGeneratedSpecFilter(project, ".features-gen", path.join(project, target));
  const describeTests = (tests: typeof collected): string[] => tests
    .map(({ project: name, file }) => `${name} ${/(?:features|spec)[/\\].*(?=\.spec\.)/u.exec(file.slice(sandbox.length))?.[0].replace(/^features-gen[/\\](?:desktop|mobile)[/\\]/u, "").replaceAll("\\", "/")}`)
    .sort();

  beforeAll(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scoped-run-")));
    project = path.join(sandbox, "app");
    const write = (file: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      fs.writeFileSync(path.join(project, file), content);
    };
    const feature = (file: string): void => write(file, `Feature: ${path.basename(file)}\n  Scenario: Pay\n    Given a basket\n`);
    for (let index = 0; index < FEATURES; index++) {
      feature(`features/bulk/pay-with-saved-card-${String(index).padStart(4, "0")}.feature`);
    }
    ["features/bulk.feature", "features/pay (card)+[1]/$a.feature", "features/spec/nested.feature", "spec/top.feature", "features/admin/panel.feature"].forEach(feature);
    write("packages/shop/playwright.config.ts", "export default {};\n");
    feature("packages/shop/features/bulk.feature");
    fs.symlinkSync(binaries, path.join(sandbox, "node_modules"), "junction");
    fs.mkdirSync(path.join(sandbox, "linked-target"));
    fs.symlinkSync(path.join(sandbox, "linked-target"), path.join(project, ".gen-linked"), "junction");
    write("steps.ts", 'import { createBdd } from "playwright-bdd";\nconst { Given } = createBdd();\nGiven("a basket", async () => {});\n');
    write("playwright.config.ts", `import { defineConfig } from "@playwright/test";
import { defineBddProject } from "playwright-bdd";
const steps = "steps.ts";
const small = { steps, features: ["features/*.feature", "features/pay*/*.feature", "features/spec/*.feature", "spec/*.feature"] };
export default defineConfig({ projects: [
  defineBddProject({ name: "desktop", steps, features: [...small.features, "features/bulk/*.feature"] }),
  defineBddProject({ name: "mobile", ...small }),
  defineBddProject({ name: "admin", steps, features: [...small.features, "features/admin/*.feature"], outputDir: ".gen-admin" }),
  defineBddProject({ name: "nested", ...small, outputDir: "packages/shop/.gen" }),
  defineBddProject({ name: "outside", ...small, outputDir: "../outside-gen" }),
  defineBddProject({ name: "linked", ...small, outputDir: ".gen-linked" }),
] });
`);
    execFileSync(process.execPath, [path.join(binaries, "playwright-bdd/dist/cli/index.js")], { cwd: project, stdio: "pipe" });
    collected = list();
  }, 120_000);

  afterAll(() => {fs.rmSync(sandbox, { recursive: true, force: true });});

  const inEveryProject = (source: string): string[] =>
    ["admin", "desktop", "linked", "mobile", "nested", "outside"].map((name) => `${name} ${source}`);

  it("runs a large folder without its sibling file, and a file in every project wherever it generates", async () => {
    const [folder, file] = await Promise.all([scoped("features/bulk"), scoped("features/bulk.feature")]);
    expect(Buffer.byteLength(folder)).toBeLessThan(1024);
    const bulk = list(folder);
    expect(bulk).toHaveLength(FEATURES);
    expect(describeTests(bulk).filter((test) => !test.startsWith("desktop features/bulk/"))).toEqual([]);
    expect(describeTests(list(file))).toEqual(inEveryProject("features/bulk.feature"));
  }, 120_000);

  // Playwright's own regex test over its own collected paths, without starting it once per target.
  it.each([
    ["features/pay (card)+[1]", ["features/pay (card)+[1]/$a.feature"]],
    ["features/pay (card)+[1]/$a.feature", ["features/pay (card)+[1]/$a.feature"]],
    ["features/spec", ["features/spec/nested.feature"]],
    ["spec/top.feature", ["spec/top.feature"]],
  ])("selects %s in every project and nothing else", async (target, sources) => {
    const filter = new RegExp((await scoped(target)).slice(1, -1));
    expect(describeTests(collected.filter(({ file }) => filter.test(file)))).toEqual(sources.flatMap(inEveryProject));
  });

  it.each(["features/admin", "features/admin/panel.feature"])("selects %s when only a project with another outputDir generates it", async (target) => {
    expect(describeTests(list(await scoped(target)))).toEqual(["admin features/admin/panel.feature"]);
  }, 120_000);

  it.each(["features/bulk.feature", "features/bulk"])("selects %s by path when the configured directory does not exist", async (target) => {
    const filter = new RegExp((await scopedGeneratedSpecFilter(project, "not-generated", path.join(project, target))).slice(1, -1));
    const selected = describeTests(collected.filter(({ file }) => filter.test(file)));
    expect(selected).toEqual(target.endsWith(".feature")
      ? inEveryProject(target)
      : describeTests(collected).filter((test) => test.startsWith("desktop features/bulk/")));
  });

  it("selects everything for the project directory", async () => {
    const filter = new RegExp((await scoped(".")).slice(1, -1));
    expect(collected.filter(({ file }) => !filter.test(file))).toEqual([]);
  });

  it("is exact for a root folder in the configured directory and also takes a deeper match elsewhere", async () => {
    const filter = new RegExp((await scoped("spec")).slice(1, -1));
    const extra = ["admin", "linked", "nested", "outside"].map((name) => `${name} features/spec/nested.feature`);
    expect(describeTests(collected.filter(({ file }) => filter.test(file)))).toEqual([...inEveryProject("spec/top.feature"), ...extra].sort());
  });
});
