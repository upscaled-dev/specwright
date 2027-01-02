import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROOF_LIMITS, requireCommonJsTypeScript } from "../../core/standard-playwright/evidence";
import { admitConfig, admitSpec, proofTestDirectory } from "../../core/standard-playwright/source-policy";

const typedConfig = (options: string) => `import { defineConfig } from '@playwright/test';\nexport default defineConfig(${options});`;
const typedSpec = (declarations: string) => `import { test } from '@playwright/test';\n${declarations}`;
const commonSpec = (declarations: string) => `const { test } = require('@playwright/test');\n${declarations}`;

describe("Playwright proof source admission", () => {
  it.each([
    ["module.exports = {};", false],
    [typedConfig("{}"), true],
  ] as const)("uses one worker and default identity settings for %s", (source, typescript) => {
    expect(admitConfig(Buffer.from(source), typescript)).toEqual({ testDir: ".", projects: [""], repeats: 1, retries: 0 });
  });

  it("preserves explicit project order and bounded settings from quoted keys", () => {
    const source = "module.exports = {'testDir':'specs','workers':1,'projects':[{name:'checkout'},{'name':'refund'}],repeatEach:3,retries:2};";
    expect(admitConfig(Buffer.from(source), false)).toEqual({ testDir: "specs", projects: ["checkout", "refund"], repeats: 3, retries: 2 });
  });

  it.each([
    ["shebang", "#!/usr/bin/env node\nmodule.exports = {};", false, /interpreter directive/u],
    ["computed export", "module['exports'] = {};", false, /export one literal object/u],
    ["multiple statements", "module.exports = {}; exports.extra = true;", false, /export one literal object/u],
    ["alternate assignment operator", "module.exports ||= {};", false, /export one literal object/u],
    ["alternate export owner", "exports.exports = {};", false, /export one literal object/u],
    ["non-literal config", "module.exports = buildConfig();", false, /options must be a literal object/u],
    ["computed option", typedConfig("{ ['workers']: 1 }"), true, /literal properties/u],
    ["shorthand option", typedConfig("{ workers }"), true, /literal properties/u],
    ["spread option", typedConfig("{ ...defaults }"), true, /literal properties/u],
    ["duplicate option", typedConfig("{ workers: 1, 'workers': 1 }"), true, /unsupported or repeated/u],
    ["non-numeric option", typedConfig("{ repeatEach: '2' }"), true, /integer from 1 to 3/u],
    ["fractional option", typedConfig("{ repeatEach: 1.5 }"), true, /integer from 1 to 3/u],
    ["retry budget", typedConfig("{ retries: 3 }"), true, /integer from 0 to 2/u],
    ["non-literal directory", typedConfig("{ testDir: options.dir }"), true, /relative directory literal/u],
    ["empty project array", typedConfig("{ projects: [] }"), true, /bounded nonempty literal array/u],
    ["sparse project array", typedConfig("{ projects: [, {name: 'checkout'}] }"), true, /options must be a literal object/u],
    ["non-array projects", typedConfig("{ projects: { name: 'checkout' } }"), true, /bounded nonempty literal array/u],
    ["duplicate projects", typedConfig("{ projects: [{name: 'checkout'}, {name: 'checkout'}] }"), true, /names must be distinct/u],
    ["type-only defineConfig", "import type { defineConfig } from '@playwright/test'; export default defineConfig({});", true, /default-export/u],
    ["incorrect callee", "import { defineConfig } from '@playwright/test'; export default other({});", true, /default-export/u],
    ["non-default export", "import { defineConfig } from '@playwright/test'; export const config = defineConfig({});", true, /default-export/u],
    ["missing options", "import { defineConfig } from '@playwright/test'; export default defineConfig();", true, /default-export/u],
  ] as const)("rejects %s in config source", (_description, source, typescript, diagnostic) => {
    expect(() => admitConfig(Buffer.from(source), typescript)).toThrow(diagnostic);
  });

  it("preserves exact declaration coordinates and never runs inline bodies to collect them", () => {
    const common = commonSpec("test.describe('checkout', function () {\n  test('refund', function ({}, info) { throw new Error(info.title); });\n});");
    const typed = ["import { test, expect } from '@playwright/test';", "import type { TestInfo } from '@playwright/test';",
      "test.describe('checkout', () => {", "  test('refund', async ({ request, browserName }, info: TestInfo) => {});", "});",
    ].join("\n");
    expect(admitSpec(Buffer.from(common), false)).toEqual([{ titlePath: ["checkout", "refund"], line: 3, column: 3 }]);
    expect(admitSpec(Buffer.from(typed), true)).toEqual([{ titlePath: ["checkout", "refund"], line: 4, column: 7 }]);
  });

  it.each([
    ["no registrations", typedSpec(""), true, /declares no supported tests/u],
    ["type-only test", "import type { test } from '@playwright/test'; test('refund', () => {});", true, /must import test/u],
    ["runtime TestInfo", "import { test, TestInfo } from '@playwright/test'; test('refund', () => {});", true, /may also import/u],
    ["side-effect import", "import '@playwright/test'; test('refund', () => {});", true, /only named imports/u],
    ["namespace import", "import * as pw from '@playwright/test'; pw.test('refund', () => {});", true, /unaliased names/u],
    ["non-declaration binding", "require('@playwright/test').test('refund', () => {});", false, /spec must begin/u],
    ["non-const declaration", "let { test } = require('@playwright/test'); test('refund', () => {});", false, /spec must begin/u],
    ["multiple bindings", "const { test, expect } = require('@playwright/test'); test('refund', () => {});", false, /spec must begin/u],
    ["aliased binding", "const { test: run } = require('@playwright/test'); run('refund', () => {});", false, /spec must begin/u],
    ["different dependency", "const { test } = require('unrelated'); test('refund', () => {});", false, /spec must begin/u],
    ["statement as registration", typedSpec("const value = 1; test('refund', () => {});"), true, /only direct test and test.describe/u],
    ["too many registration arguments", typedSpec("test('refund', {}, () => {});"), true, /only direct test and test.describe/u],
    ["generator callback", typedSpec("test('refund', function* () {});"), true, /direct inline function/u],
    ["indirect callback", typedSpec("test('refund', refund);"), true, /direct inline function/u],
    ["async suite", typedSpec("test.describe('checkout', async () => { test('refund', () => {}); });"), true, /synchronous zero-parameter block/u],
    ["suite taking parameters", typedSpec("test.describe('checkout', (options) => { test('refund', () => {}); });"), true, /synchronous zero-parameter block/u],
    ["suite without a block", typedSpec("test.describe('checkout', () => test('refund', () => {}));"), true, /synchronous zero-parameter block/u],
    ["test member registration", typedSpec("test.only('refund', () => {});"), true, /only direct tests/u],
    ["too many test arguments", typedSpec("test('refund', ({}, info, third) => {});"), true, /optional test info/u],
    ["destructured test info", typedSpec("test('refund', ({}, { title }) => {});"), true, /optional test info/u],
    ["CommonJS user fixture", commonSpec("test('refund', ({ page }) => {});"), false, /empty fixture pattern/u],
    ["empty title", typedSpec("test('', () => {});"), true, /bounded nonempty string/u],
    ["oversized Unicode title", typedSpec(`test('${"é".repeat(257)}', () => {});`), true, /bounded nonempty string/u],
    ["unmapped source directive", typedSpec("test('refund', () => {});\n//# sourceURL=other.ts"), true, /source URL overrides/u],
  ] as const)("rejects %s in spec source", (_description, source, typescript, diagnostic) => {
    expect(() => admitSpec(Buffer.from(source), typescript)).toThrow(diagnostic);
  });

  it("bounds total declarations and nested titles", () => {
    const test = (index: number) => `test('payment ${index}', () => {});`;
    const nest = (depth: number) => "test.describe('checkout', () => {".repeat(depth) + test(0) + "});".repeat(depth);
    expect(admitSpec(Buffer.from(typedSpec(nest(PROOF_LIMITS.nesting))), true)).toHaveLength(1);
    expect(() => admitSpec(Buffer.from(typedSpec(nest(PROOF_LIMITS.nesting + 1))), true)).toThrow(/nesting limit/u);
    const atLimit = Array.from({ length: PROOF_LIMITS.cases }, (_, index) => test(index));
    expect(admitSpec(Buffer.from(typedSpec(atLimit.join("\n"))), true)).toHaveLength(PROOF_LIMITS.cases);
    expect(() => admitSpec(Buffer.from(typedSpec([...atLimit, test(PROOF_LIMITS.cases)].join("\n"))), true)).toThrow(/declaration limit/u);
  });
});

describe("Playwright proof source paths", () => {
  let root: string;
  beforeEach(() => {root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sw-pw-policy-")));});
  afterEach(() => {fs.rmSync(root, { recursive: true, force: true });});

  it("admits a canonical relative directory containing a spec and rejects a sibling or junction", () => {
    const config = path.join(root, "workspace", "playwright.config.ts");
    const spec = path.join(path.dirname(config), "tests", "checkout.spec.ts");
    const alias = path.join(path.dirname(config), "linked");
    fs.mkdirSync(path.dirname(spec), { recursive: true });
    fs.symlinkSync(path.dirname(spec), alias, "junction");
    expect(proofTestDirectory(config, spec, ".")).toBe(path.dirname(config));
    expect(proofTestDirectory(config, spec, "tests")).toBe(path.dirname(spec));
    for (const [file, dir] of [[spec, ""], [spec, root], [spec, ".."], [path.join(root, "other.spec.ts"), "tests"],
      [path.join(alias, "checkout.spec.ts"), "linked"],
    ] as const) {
      expect(() => proofTestDirectory(config, file, dir)).toThrow(/testDir must be in the config directory/u);
    }
  });

  it("honors the nearest valid CommonJS scope and rejects an ESM override or malformed package data", () => {
    const manifest = path.join(root, "package.json");
    const spec = path.join(root, "tests", "checkout.spec.ts");
    fs.mkdirSync(path.dirname(spec));
    fs.writeFileSync(manifest, '{}\n');
    expect(() => requireCommonJsTypeScript(spec)).not.toThrow();
    const localManifest = path.join(path.dirname(spec), "package.json");
    for (const data of ['{"type":"module"}', '[]']) {
      fs.writeFileSync(localManifest, data);
      expect(() => requireCommonJsTypeScript(spec)).toThrow(/CommonJS package scope/u);
    }
    fs.writeFileSync(manifest, '{"type":"module"}\n');
    fs.writeFileSync(localManifest, '{"type":"commonjs"}\n');
    expect(() => requireCommonJsTypeScript(spec)).not.toThrow();
  });
});
