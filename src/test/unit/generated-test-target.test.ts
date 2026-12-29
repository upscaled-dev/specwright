import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as fileIO from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withGeneratedRegistrations } from "./helpers/generated-spec";
import {
  exactGeneratedTargets,
  missingStepSkipLines,
  needsGeneratedSpecs,
  scopedGeneratedSpecFilter,
} from "../../core/generated-test-target";

vi.mock("node:fs/promises", { spy: true });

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
    fs.writeFileSync(spec, withGeneratedRegistrations([
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      `  {"pwTestLine":${pwTestLine},"pickleLine":7,"steps":[]},`,
      "]; // bdd-data-end",
    ].join("\n")));
  }

  it("rejects a stale line pointing at an ancestor suite, and accepts the current registration", () => {
    const spec = path.join(root, "cards.feature.spec.js");
    const content = [
      "// Generated from: features/a.feature",
      "",
      "test.describe('Payments', () => {",
      "  test('Visa checkout', async () => {});",
      "  test('Shared checkout', async () => {});",
      "});",
      "// == technical section ==",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":4,"pickleLine":7,"steps":[]},',
      '  {"pwTestLine":5,"pickleLine":11,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n");
    fs.writeFileSync(spec, content);
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [spec])).toEqual({targets: ["cards.feature.spec.js:4"]});
    fs.writeFileSync(spec, `// inserted\n${content}`);
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [spec])).toEqual({reason: expect.stringContaining("line 4 does not identify a generated test registration")});
  });

  it.each([
    ["test.describe(`Cards`, () => {", "  test(`Pay // == technical section == \\`card\\``, async () => {});", "});", true],
    ["test.describe(`Cards`, () => {", "  test(`Visa`, async () => {}); test(`Amex`, async () => {});", "});", false],
    ["", "test.describe(`Cards`, () => { test(`Visa`, async () => {}); });", "", false],
    ["", "test(`Pay ${card}`, async () => {});", "", false],
  ] as const)("verifies an exact generated registration for %s %s", (before, test, after, valid) => {
    const spec = path.join(root, "cards.feature.spec.js");
    fs.writeFileSync(spec, [
      "// Generated from: features/a.feature", before, test, after,
      "// == technical section ==",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":3,"pickleLine":7},',
      "]; // bdd-data-end",
    ].join("\n"));
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [spec])).toEqual(valid
      ? { targets: ["cards.feature.spec.js:3"] }
      : { reason: expect.stringContaining("does not identify a generated test registration") });
  });

  it("selects the newest spec under both physical and editor paths without matching a foreign source", async () => {
    const generated = path.join(root, ".features-gen", "cards");
    fs.mkdirSync(generated, { recursive: true });
    const old = path.join(generated, "a.feature.spec.js");
    const recent = path.join(generated, "a.feature.spec.ts");
    fs.writeFileSync(old, "// Generated from: features/a.feature\n");
    fs.writeFileSync(recent, "// Generated from: features/a.feature\n");
    fs.utimesSync(old, 1, 1);
    const foreign = path.join(root, ".features-gen", "features", "a.feature.spec.ts");
    fs.mkdirSync(path.dirname(foreign), { recursive: true });
    fs.writeFileSync(foreign, "// Generated from: archive/features/a.feature\n");
    const alias = path.join(root, "editor-link");
    fs.symlinkSync(root, alias, "junction");
    const physical = await fileIO.realpath(root);
    for (const workspace of [root, alias]) {
      const filter = await scopedGeneratedSpecFilter(workspace, ".features-gen", path.join(workspace, "features", "a.feature"));
      const regex = new RegExp(filter.slice(1, -1));
      for (const spelling of [workspace, physical]) {
        const candidates = [recent, old, foreign].map(file => path.join(spelling, path.relative(root, file)));
        expect(candidates.filter(file => regex.test(file))).toEqual([candidates[0]]);
      }
    }
  });

  it("uses the verified scope through both workspace and generated output junctions", async () => {
    const workspace = path.join(root, "workspace");
    const alias = path.join(root, "editor");
    const output = path.join(workspace, "generated");
    fs.mkdirSync(path.join(output, "cards"), { recursive: true });
    fs.mkdirSync(path.join(output, "features"), { recursive: true });
    fs.symlinkSync(workspace, alias, "junction");
    fs.symlinkSync(output, path.join(workspace, ".features-gen"), "junction");
    const selected = path.join("cards", "a.feature.spec.ts");
    const foreign = path.join("features", "a.feature.spec.ts");
    fs.writeFileSync(path.join(output, selected), "// Generated from: features/a.feature\n");
    fs.writeFileSync(path.join(output, foreign), "// Generated from: archive/features/a.feature\n");

    const pattern = await scopedGeneratedSpecFilter(alias, ".features-gen", path.join(alias, "features", "a.feature"));
    const filter = new RegExp(pattern.slice(1, -1));
    const spellings = [
      path.join(alias, ".features-gen"),
      path.join(await fileIO.realpath(workspace), ".features-gen"),
      await fileIO.realpath(output),
    ];
    expect(new Set(spellings).size).toBe(3);
    for (const directory of spellings) {
      const candidates = [selected, foreign].map(file => path.join(directory, file));
      expect(candidates.filter(file => filter.test(file))).toEqual([candidates[0]]);
    }
  });

  it("resolves the scanned output path when the config uses a parent directory beside a workspace link", async () => {
    const editor = path.join(root, "editor");
    const physical = path.join(root, "project");
    const alias = path.join(editor, "workspace");
    const spec = path.join("cards", "a.feature.spec.ts");
    const output = path.join(editor, "output");
    fs.mkdirSync(path.join(output, "cards"), { recursive: true });
    fs.mkdirSync(path.join(root, "output", "cards"), { recursive: true });
    fs.mkdirSync(physical);
    fs.symlinkSync(physical, alias, "junction");
    const selected = path.join(output, spec);
    const unrelated = path.join(root, "output", spec);
    fs.writeFileSync(selected, "// Generated from: features/a.feature\n");
    fs.writeFileSync(unrelated, "// Generated from: archive/features/a.feature\n");

    const pattern = await scopedGeneratedSpecFilter(alias, "../output", path.join(alias, "features", "a.feature"));
    const filter = new RegExp(pattern.slice(1, -1));
    const expected = [selected, await fileIO.realpath(selected)];
    expect([...expected, unrelated, await fileIO.realpath(unrelated)].filter(file => filter.test(file))).toEqual(expected);
  });

  it("reads fragmented generated headers and refuses a scope with an unidentified spec", async () => {
    const generated = path.join(root, ".features-gen");
    fs.mkdirSync(generated);
    fs.writeFileSync(path.join(generated, "a.feature.spec.ts"), "// First comment\n// Generated from: features/a.feature\n");
    const { open } = await vi.importActual<typeof fileIO>("node:fs/promises");
    vi.spyOn(fileIO, "open").mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      return new Proxy(handle, { get: (target, prop) => prop === "read"
        ? (buffer: Buffer, offset: number, length: number, position: number) => target.read(buffer, offset, Math.min(9, length), position)
        : Reflect.get(target, prop, target) });
    });
    const filter = await scopedGeneratedSpecFilter(root, ".features-gen", path.dirname(feature));
    expect(new RegExp(filter.slice(1, -1)).test(path.join(fs.realpathSync(generated), "a.feature.spec.ts"))).toBe(true);
    fs.writeFileSync(path.join(generated, "b.feature.spec.ts"), "// Source identity missing\n");
    await expect(scopedGeneratedSpecFilter(root, ".features-gen", path.dirname(feature))).rejects.toThrow(/b\.feature\.spec\.ts.*source identity/i);
  });

  it("keeps stale twins and foreign specs out of a folder run, and later specs out of a file run", async () => {
    const write = (spec: string, source: string): string => {
      const file = path.join(root, spec);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `// Generated from: ${source}\n`);
      return path.join(fs.realpathSync(root), spec);
    };
    const generated = ".features-gen/features/cards";
    const stale = write(`${generated}/a.feature.spec.js`, "features/cards/a.feature");
    fs.utimesSync(stale, 1, 1);
    const selected = [
      write(`${generated}/a.feature.spec.ts`, "features/cards/a.feature"),
      write(`${generated}/b.feature.spec.ts`, "features/cards/b.feature"),
      write(`${generated}/old.feature.spec.js`, "features/cards/old.feature"),
      "/elsewhere/admin/features/cards/a.feature.spec.ts",
    ];
    const excluded = [
      stale,
      write(`${generated}/shop/c.feature.spec.ts`, "packages/shop/c.feature"),
      write(".features-gen/features/cash/a.feature.spec.ts", "features/cash/a.feature"),
      "/elsewhere/admin/features/cards.feature.spec.ts",
      "/elsewhere/admin/features/cards/handwritten.spec.ts",
      "/elsewhere/admin/features/cards2/a.feature.spec.ts",
    ];
    const matcher = async (target: string): Promise<RegExp> =>
      new RegExp((await scopedGeneratedSpecFilter(root, ".features-gen", path.join(root, target))).slice(1, -1));
    const folder = await matcher("features/cards");
    expect(selected.filter((spec) => !folder.test(spec))).toEqual([]);
    expect(excluded.filter((spec) => folder.test(spec))).toEqual([]);
    const file = await matcher("features/cards/b.feature");
    expect(file.test(selected[1]!)).toBe(true);
    expect(file.test(path.join(path.dirname(selected[1]!), "later.feature.spec.ts"))).toBe(false);
  });

  it("reads nothing outside the configured generated directory", async () => {
    const generated = path.join(root, ".features-gen");
    fs.mkdirSync(path.join(generated, "features"), { recursive: true });
    fs.writeFileSync(path.join(generated, "features/a.feature.spec.ts"), "// Generated from: features/a.feature\n");
    fs.mkdirSync(path.join(root, "notes"));
    fs.writeFileSync(path.join(root, "notes/stray.feature.spec.ts"), "", { mode: 0o000 });
    await expect(scopedGeneratedSpecFilter(root, ".features-gen", path.dirname(feature))).resolves.toBeTypeOf("string");
    const visited = [fileIO.open, fileIO.opendir, fileIO.readdir, fileIO.readFile]
      .flatMap((read) => vi.mocked(read as typeof fileIO.opendir).mock.calls.map(([target]) => String(target)));
    expect(visited).toContain(generated);
    expect(visited.filter((target) => !target.startsWith(generated))).toEqual([]);
  });

  it("refuses a configured path it cannot scan, and a target outside the project that no spec records", async () => {
    const generated = path.join(root, ".features-gen");
    const outside = path.join(path.dirname(root), "elsewhere/a.feature");
    await expect(scopedGeneratedSpecFilter(root, ".features-gen", outside)).rejects.toThrow(/No generated specs match/);
    fs.writeFileSync(generated, "not a directory");
    await expect(scopedGeneratedSpecFilter(root, ".features-gen", feature)).rejects.toThrow(/Could not scan generated specs/);
  });

  it("checks the size of a spec before its contents", () => {
    const spec = path.join(root, "rows.feature.spec.js");
    fs.writeFileSync(spec, "// Generated from: features/a.feature\n".padEnd(8 * 1024 * 1024 + 1, " "));
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [spec])).toEqual({
      reason: expect.stringContaining("is larger than the 8 MiB limit"), tooLarge: true,
    });
  });

  it("targets a row in a spec up to 8 MiB and names the limit above it", () => {
    const spec = path.join(root, "rows.feature.spec.js");
    const limit = 8 * 1024 * 1024;
    const rows = Array.from({ length: 3000 }, (_, index) => index);
    const content = [
      "// Generated from: features/a.feature",
      ...rows.flatMap((row) => [`test('Row ${row}', async ({ Given }) => {`, `  await Given('${"a basket ".repeat(290)}');`, "});"]),
      "// == technical section ==",
      "const bddFileData = [ // bdd-data-start",
      ...rows.map((row) => `  {"pwTestLine":${row * 3 + 2},"pickleLine":${row + 7},"steps":[]},`),
      "]; // bdd-data-end",
      "",
    ].join("\n");
    const run = () => exactGeneratedTargets(root, ".features-gen", feature, 3006, [spec]);
    fs.writeFileSync(spec, content.padEnd(limit, " "));
    expect(fs.statSync(spec).size).toBe(limit);
    expect(run()).toEqual({ targets: ["rows.feature.spec.js:8999"] });
    fs.writeFileSync(spec, content.padEnd(limit + 1, " "));
    const refused = run();
    if (!("reason" in refused)) {throw new Error("expected a refusal");}
    expect(refused.reason).toContain(`${spec} is larger than the 8 MiB limit`);
    expect(refused.reason).not.toMatch(/regenerate|bddgen/i);
    const generated = path.join(root, ".features-gen/features/a.feature.spec.js");
    fs.mkdirSync(path.dirname(generated), { recursive: true });
    fs.renameSync(spec, generated);
    expect(needsGeneratedSpecs(root, ".features-gen", feature, 3006, undefined, "Row 2999", false)).toBe(false);
  });

  it("checks duplicate titles only in projects that generated the selected row", () => {
    const cards = path.join(root, "cards.feature.spec.js");
    const cash = path.join(root, "cash.feature.spec.js");
    const write = (file: string, first: number, title: string): void => fs.writeFileSync(file, [
      "// Generated from: features/a.feature",
      `test('${title}', async () => {});`,
      "test('Shared checkout', async () => {});",
      "const bddFileData = [ // bdd-data-start",
      `  {"pwTestLine":2,"pickleLine":${first},"steps":[]},`,
      '  {"pwTestLine":3,"pickleLine":11,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    write(cards, 3, "Shared checkout");
    write(cash, 7, "Cash register");
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [cards, cash])).toEqual({targets: ["cash.feature.spec.js:2"]});
    expect(exactGeneratedTargets(root, ".features-gen", feature, 11, [cards, cash])).toEqual({reason: expect.stringContaining("feature lines 3 and 11")});
  });

  it.each([
    ["test.describe.only('First', () => {", "test.describe('Second', () => {", false],
    ["test.describe.only('First', () => {", "test.describe('First', () => {", true],
    ["test.describe(() => {", "test.describe(() => {", true],
    ["test.describe(dynamic, () => {", "test.describe(dynamic, () => {", false],
    ["custom invalid code {", "test.describe('First', () => {", false],
  ] as const)("checks generated title paths in %s and %s", (first, second, duplicate) => {
    const spec = path.join(root, "payments.spec.js");
    fs.writeFileSync(spec, [
      "// Generated from: features/a.feature",
      first, "  test.skip('Pay online', async () => {});", "});",
      second, "  test('Pay online', async () => {});", "});",
      "// == technical section ==",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":3,"pickleLine":7,"steps":[]},',
      '  {"pwTestLine":6,"pickleLine":11,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n"));
    const result = exactGeneratedTargets(root, ".features-gen", feature, 7, [spec]);
    if (duplicate) {
      expect(result).toEqual({ reason: expect.stringContaining("feature lines 7 and 11") });
    } else if (first.startsWith("custom invalid")) {
      expect(result).toEqual({ reason: expect.stringContaining("does not identify a generated test registration") });
    } else {
      expect(result).toEqual({ targets: ["payments.spec.js:3"] });
    }
  });

  it("bounds expanded rule titles and rechecks the verdict after a spec changes", () => {
    const spec = path.join(root, "payments.spec.js");
    const tests = Array.from({ length: 20 }, (_, i) => `  test('Pay ${Math.min(i, 18)}', async () => {});`);
    const write = (rule: string) => fs.writeFileSync(spec, [
      "// Generated from: features/a.feature",
      `test.describe('${rule}', () => {`,
      ...tests,
      "});",
      "// == technical section ==",
      "const bddFileData = [ // bdd-data-start",
      ...tests.map((_, i) => `  {"pwTestLine":${i + 3},"pickleLine":${i + 7},"steps":[]},`),
      "]; // bdd-data-end",
    ].join("\n"));
    const target = () => exactGeneratedTargets(root, ".features-gen", feature, 7, [spec]);
    write("x".repeat(128 * 1024));
    expect(target()).toEqual({ targets: ["payments.spec.js:3"] });
    write("Payments");
    expect(target()).toEqual({ reason: expect.stringContaining("feature lines 25 and 26") });
    expect(target()).toEqual({ reason: expect.stringContaining("feature lines 25 and 26") });
    write("x".repeat(2 * 1024 * 1024));
    expect(target()).toEqual({ targets: ["payments.spec.js:3"] });
  });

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
    fs.writeFileSync(unnamed, withGeneratedRegistrations([
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":11,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n")));
    fs.writeFileSync(browser, withGeneratedRegistrations([
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":17,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n")));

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
    fs.writeFileSync(special, withGeneratedRegistrations([
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":11,"pickleLine":7,"steps":[]},',
      "]; // bdd-data-end",
    ].join("\n")));

    const result = exactGeneratedTargets(root, ".features-gen", feature, 7, [special], true);
    if ("reason" in result) {throw new Error(result.reason);}
    expect(result.targets).toEqual([expect.stringMatching(/^\/.*\/:11$/)]);
    const filter = new RegExp(result.targets[0]!.slice(1, -4));
    expect(filter.test(special)).toBe(true);
    expect(filter.test(special.replace(".features-gen", "my.features-gen"))).toBe(false);
    expect(filter.test(special.replace("Foo", "foo"))).toBe(false);
    expect(filter.test(special.replace("(v1)", "v1"))).toBe(false);
  });

  it("resolves selected rows across projects and requires a mapping for each row", () => {
    const browser = path.join(root, ".features-gen", "browser/features/a.feature.spec.js");
    const mobile = path.join(root, ".features-gen", "mobile/features/a.feature.spec.js");
    const writeRows = (spec: string, rows: ReadonlyArray<readonly [number, number]>): void => {
      fs.mkdirSync(path.dirname(spec), { recursive: true });
      fs.writeFileSync(spec, withGeneratedRegistrations([
        "// Generated from: features/a.feature",
        "const bddFileData = [ // bdd-data-start",
        ...rows.map(([pwTestLine, pickleLine]) => `  ${JSON.stringify({ pwTestLine, pickleLine, steps: [] })},`),
        "]; // bdd-data-end",
      ].join("\n")));
    };
    writeRows(browser, [[11, 7], [15, 8]]);
    writeRows(mobile, [[21, 7], [25, 8]]);
    expect(exactGeneratedTargets(root, ".features-gen", feature, [7, 8])).toEqual({
      targets: [
        ".features-gen/browser/features/a.feature.spec.js:11",
        ".features-gen/browser/features/a.feature.spec.js:15",
        ".features-gen/mobile/features/a.feature.spec.js:21",
        ".features-gen/mobile/features/a.feature.spec.js:25",
      ],
    });

    writeRows(browser, [[15, 8]]);
    writeRows(mobile, [[21, 7]]);
    expect(exactGeneratedTargets(root, ".features-gen", feature, [7, 8])).toEqual({
      targets: [
        ".features-gen/browser/features/a.feature.spec.js:15",
        ".features-gen/mobile/features/a.feature.spec.js:21",
      ],
    });
    expect(needsGeneratedSpecs(root, ".features-gen", feature, [7, 8], "Outline", undefined, false)).toBe(false);
    expect(exactGeneratedTargets(root, ".features-gen", feature, [7, 8, 9])).toEqual({
      reason: expect.stringContaining("line 9 has no bddFileData mapping in any verified generated spec"),
    });
  });

  it.each([
    '"pwTestLine":',
    'null',
    '{"pwTestLine":0,"pickleLine":7}',
    '{"pwTestLine":11,"pickleLine":"8"}',
    '{"pwTestLine":11,"pickleLine":8},{"pwTestLine":12,"pickleLine":8}',
    '{"pwTestLine":11,"pickleLine":8},{"pwTestLine":11,"pickleLine":9}',
    '{"pwTestLine":11,"pickleLine":8,"steps":{}}',
    '{"pwTestLine":11,"pickleLine":8,"steps":[null]}',
    '{"pwTestLine":11,"pickleLine":8,"skipped":true,"tags":"@skip"}',
  ])("rejects corrupt metadata %s even if another project maps the row", (entries) => {
    writeProject("browser", 17);
    writeProject("mobile", 23);
    const mobile = path.join(root, ".features-gen/mobile/features/a.feature.spec.js");
    fs.writeFileSync(mobile, [
      "// Generated from: features/a.feature",
      "const bddFileData = [ // bdd-data-start",
      entries,
      "]; // bdd-data-end",
    ].join("\n"));

    expect(exactGeneratedTargets(root, ".features-gen", feature, 7)).toEqual({
      reason: expect.stringContaining(`invalid bddFileData mapping in ${mobile}`),
    });
  });

  it("rejects an unreadable spec even if another project maps the row", () => {
    writeProject("browser", 17);
    const browser = path.join(root, ".features-gen/browser/features/a.feature.spec.js");
    const mobile = path.join(root, ".features-gen/mobile/features/a.feature.spec.js");
    expect(exactGeneratedTargets(root, ".features-gen", feature, 7, [browser, mobile])).toEqual({
      reason: expect.stringContaining(`generated spec ${mobile} could not be read`),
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
