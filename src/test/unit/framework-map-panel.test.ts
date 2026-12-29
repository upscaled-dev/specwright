import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { glob } from "glob";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../../core/extension-config";
import { WorkspaceTrust } from "../../core/workspace-trust";
import * as evidence from "../../defects/defect-evidence";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { FrameworkMapPanel } from "../../framework-map/panel";
import { scanFramework } from "../../framework-map/scan";
import { graphPath } from "../../framework-map/storage";
import type { GraphJob } from "../../framework-map/worker-client";
import { analyzeImpact, bindImpactGraph, reviewCallers } from "../../impact-analysis/index";
import { FeatureParser } from "../../parsers/feature-parser";
import type { MapAction, MapGraph, MapMessage, MapNode } from "../../webview/framework-map-protocol";
import { __fireFileWatcher, __resetFileWatchers, window as hostWindow, workspace as hostWorkspace } from "../__mocks__/vscode";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

// Test the production scanner and graph in-process. The worker tests cover the same job over IPC.
vi.mock(import("../../framework-map/worker-client"), async (original) => ({
  ...await original(),
  graphInWorker: async (job: GraphJob, signal: AbortSignal) => {
    signal.throwIfAborted();
    return buildFrameworkGraph(job.root, job.scenarios, job.definitions, { matchKeywords: job.matchKeywords, ...(job.hooks && { hooks: job.hooks }) });
  },
}));

const featurePattern = "**/*.feature";
const stepPattern = "**/*.steps.ts";
const sourceFileLimit = 30_000;
const config = { testFilePattern: featurePattern, stepDefinitionPaths: [stepPattern] } as ExtensionConfig;
const scenario = (title: string) => [
  "Feature: Checkout", `  Scenario: ${title}`, "    When I pay", "    Then a receipt appears", "",
].join("\n");
const registration = [
  "import { Checkout } from './checkout.page';",
  "When('I pay', async () => new Checkout().submit());",
].join("\n");
const page = [
  "export class Checkout {",
  "  async submit() { await this.request.post('/payments'); }",
  "}",
].join("\n");
let directory: string;
let project: string;
let sibling: string;
let storage: string;
let trusted: boolean;
let state: Map<string, string>;
let trust: WorkspaceTrust;
let panels: FrameworkMapPanel[];
let dom: JSDOM | undefined;
let settings: vscode.EventEmitter<vscode.ConfigurationChangeEvent>;
let roots: vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>;
const folder = (location: string, index: number) => ({ uri: vscode.Uri.file(location), name: path.basename(location), index });
const uri = (file: string) => vscode.Uri.file(path.join(project, file));

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "specwright-map-panel-"));
  project = path.join(directory, "shop");
  sibling = path.join(directory, "returns");
  storage = path.join(directory, "storage");
  await Promise.all([fs.mkdir(project), fs.mkdir(sibling), fs.mkdir(storage)]);
  await Promise.all([
    fs.writeFile(path.join(project, "pay.feature"), scenario("Pay by card")),
    fs.writeFile(path.join(project, "refund.feature"), scenario("Refund a payment")),
    fs.writeFile(path.join(project, "checkout.steps.ts"), registration),
    fs.writeFile(path.join(project, "playwright.config.ts"), configSource("'**/*.steps.ts'")),
    fs.writeFile(path.join(project, "checkout.page.ts"), page),
    fs.writeFile(path.join(sibling, "return.feature"), scenario("Return an order")),
  ]);
  hostWorkspace.workspaceFolders = [
    folder(project, 0), folder(sibling, 1), { uri: vscode.Uri.parse("remote:/shared"), name: "remote", index: 2 },
  ];
  vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation((file) =>
    vscode.workspace.workspaceFolders?.find(({ uri: root }) => file.fsPath.startsWith(root.fsPath + path.sep)));
  vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (glob) => {
    if (typeof glob === "string") {throw new Error("Expected a workspace-relative glob.");}
    const root = glob.baseUri.fsPath;
    const suffix = glob.pattern === featurePattern ? ".feature" : ".steps.ts";
    return (await fs.readdir(root)).filter(file => file.endsWith(suffix)).sort().map(file => vscode.Uri.file(path.join(root, file)));
  });
  trusted = true;
  state = new Map();
  trust = new WorkspaceTrust(() => trusted);
  panels = [];
  settings = new vscode.EventEmitter();
  roots = new vscode.EventEmitter();
  vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation(settings.event);
  vi.spyOn(vscode.workspace, "onDidChangeWorkspaceFolders").mockImplementation(roots.event);
});

it("resolves a missing JavaScript candidate to TypeScript and skips the link when the JavaScript candidate is unavailable", async () => {
  const js = path.join(project, "payment.js");
  const ts = path.join(project, "payment.ts");
  const stepPath = path.join(project, "checkout.steps.ts");
  await fs.writeFile(stepPath, "import { pay } from './payment.js';\nWhen('I pay', pay);");
  await fs.writeFile(ts, "export const pay = () => {};");
  const scan = () => scanFramework(folder(project, 0), config, FeatureParser.create(), new AbortController().signal);
  expect((await scan()).graph.nodes.filter(({ type }) => type === "Handler")).toMatchObject([
    { title: "pay", file: "payment.ts", line: 1 },
  ]);

  await fs.writeFile(js, "// Too large for the map to inspect.");
  await fs.truncate(js, 2 * 1024 * 1024 + 1);
  const oversized = await scan();
  expect(oversized.graph.nodes.filter(({ type }) => type === "Handler")).toEqual([]);
  expect(oversized.graph.nodes.some(({ title, type }) => title === "When I pay" && type === "Step definition")).toBe(true);

  await fs.unlink(js);
  await fs.symlink(sibling, js, "junction");
  const unsafe = await scan();
  expect(unsafe.graph.nodes.filter(({ type }) => type === "Handler")).toEqual([]);
});

it("treats candidate probes below a regular file as absent", async () => {
  await fs.writeFile(path.join(project, "payment"), "Folder candidate is a regular file.");
  await fs.writeFile(path.join(project, "payment.ts"), "export function pay() {}");
  await fs.writeFile(path.join(project, "checkout.steps.ts"), "import { pay } from './payment';\nWhen('I pay', pay);");
  const { graph } = await scanFramework(folder(project, 0), config, FeatureParser.create(), new AbortController().signal);
  expect(graph.nodes.filter(({ type }) => type === "Handler")).toMatchObject([
    { title: "pay", file: "payment.ts", line: 1 },
  ]);
});

const configSource = (steps = "['checkout.steps.ts', 'support']") =>
  `import { defineBddConfig } from 'playwright-bdd';
defineBddConfig({ features: '*.feature', steps: ${steps} });`;
const tracked = `Feature: Audit
  @SW_CASE_pay @checkout
  Scenario: Card audit
    Given I pay
`;
const auditCall = "async ({ request }) => { await request.post('/audit'); }";

async function setupFiles(files: Record<string, string>) {
  vi.mocked(vscode.workspace.findFiles).mockImplementation(async (glob) => {
    if (typeof glob === "string") {throw new Error("Expected a workspace-relative glob.");}
    const found: vscode.Uri[] = [];
    for await (const file of fs.glob(glob.pattern, { cwd: glob.baseUri.fsPath })) {
      found.push(vscode.Uri.file(path.join(glob.baseUri.fsPath, file)));
    }
    return found;
  });
  await fs.rm(path.join(project, "refund.feature"));
  for (const [name, source] of Object.entries({ "pay.feature": tracked, ...files })) {
    const file = path.join(project, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, source);
  }
}

async function scanRevision(revision: string) {
  const { json } = await scanFramework(folder(project, 0), config, FeatureParser.create(), new AbortController().signal);
  return bindImpactGraph(JSON.parse(json) as MapGraph, "checkout", revision.repeat(40));
}

function reviewAudit(before: Awaited<ReturnType<typeof scanRevision>>, after: Awaited<ReturnType<typeof scanRevision>>) {
  const reviewed = ({ source, graph }: typeof before) => ({
    source, nodeIds: graph.nodes.flatMap(node => node.type === "API request" && node.title === "POST /audit" ? [node.id] : []),
  });
  return reviewCallers(before, after, { before: reviewed(before), after: reviewed(after) });
}

it.each([
  ["aliased factory and result member", "import { createBdd as make } from 'playwright-bdd';\nconst bdd = make();", "bdd.Before"],
  ["relative registrar alias", "import { Before as Setup } from './registrars';", "Setup"],
  ["CommonJS factory", "const { createBdd: make } = require('playwright-bdd');\nconst { Before: Setup } = make();", "Setup"],
  ["CommonJS registrar", "const { Before: Setup } = require('./registrars');", "Setup"],
  ["locally re-exported factory", "import { make } from './factory';\nconst { Before: Setup } = make();", "Setup"],
])("keeps callers reached by a config-listed hook using %s", async (_name, preamble, registrar) => {
  const hook = `${preamble}
${registrar}({ tags: '@checkout', name: 'Audit' }, ${auditCall});`;
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": `Given('I pay', ${auditCall});\nGiven('I other', () => {});`,
    "other.feature": tracked.replaceAll("pay", "other").replace("@checkout", "@other").replace("Card audit", "Other audit"),
    "support/hooks.ts": hook,
    "support/registrars.ts": "import { createBdd } from 'playwright-bdd';\nexport const { Before } = createBdd();",
    "support/factory.ts": "export { createBdd as make } from 'playwright-bdd';",
  });
  const before = await scanRevision("a");
  await fs.writeFile(path.join(project, "checkout.steps.ts"), "Given('I pay', () => {});\nGiven('I other', () => {});");
  const after = await scanRevision("b");
  expect(reviewAudit(before, after)).toMatchObject({
    status: "complete", reasons: [], unresolved: [], removed: [],
    current: [{ caller: { title: "Card audit" }, path: [
      "scenario:pay.feature:3", `hook:support/hooks.ts:${preamble.split("\n").length + 1}:0`,
      `request:support/hooks.ts:${preamble.split("\n").length + 1}:${hook.split("\n").at(-1)?.indexOf("request.post")}`,
    ] }],
  });
});

it.each([
  ["a separately exported registrar", "import { Before as Setup } from '../lib/registrars';", "Setup",
    "const { Before } = createBdd();\nexport { Before };", "lib/registrars.ts", 3, true],
  ["an exported createBdd result", "import { bdd } from '../lib/registrars';", "bdd.Before",
    "export const bdd = createBdd();", "lib/registrars.ts", 2, false],
  ["a namespace registrar", "import * as fixtures from '../lib/registrars';", "fixtures.Before",
    "export const { Before } = createBdd();", "support/hooks.ts", 2, false],
  ["an unread registrar alias", "import { Setup } from '../lib/registrars';", "Setup",
    "export const { Before: Setup } = createBdd();" + " ".repeat(1024 * 1024), "support/hooks.ts", 1, false],
  ["a known registrar through a wildcard export", "import { Before as Setup } from '../lib/registrars';", "Setup",
    "export * from './origin';", "support/hooks.ts", 1, false],
  ["a namespace alias through a wildcard export", "import * as fixtures from '../lib/registrars';", "fixtures.Setup",
    "export * from './origin';", "support/hooks.ts", 2, false],
  ["an alias re-exported from a wildcard barrel", "import { Setup } from '../lib/registrars';", "Setup",
    "export { Setup } from './barrel';", "support/hooks.ts", 1, false],
  ["a CommonJS namespace registrar", "const fixtures = require('../lib/registrars');", "fixtures.Before",
    "export const { Before } = createBdd();", "support/hooks.ts", 2, false],
  ["a factory called on a CommonJS namespace", "const bdd = require('playwright-bdd');\nconst { Before } = bdd.createBdd();", "Before",
    "", "support/hooks.ts", 2, false],
  ["a factory read from a CommonJS namespace", "const make = require('playwright-bdd').createBdd;\nconst { Before } = make();", "Before",
    "", "support/hooks.ts", 1, false],
  ["a factory required through a static template", "const { Before } = require(`playwright-bdd`).createBdd();", "Before",
    "", "support/hooks.ts", 1, false],
  ["a zero-argument factory through a wildcard export", "import { createBdd } from '../lib/registrars';\nconst { Before } = createBdd();", "Before",
    "export * from 'playwright-bdd';", "support/hooks.ts", 1, false],
  ["an aliased factory with a hook result member", "import { createBdd as make } from '../lib/registrars';\nconst bdd = make();", "bdd.Before",
    "export * from 'playwright-bdd';", "support/hooks.ts", 1, false],
  ["a namespace factory with a direct hook result member", "import * as bdd from '../lib/registrars';", "bdd.createBdd().Before",
    "export * from 'playwright-bdd';", "support/hooks.ts", 2, false],
])("protects a surviving caller through %s", async (_name, preamble, registrar, owner, file, line, mapped) => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": `Given('I pay', ${auditCall});`,
    "support/hooks.ts": "",
    "lib/registrars.ts": "import { createBdd } from 'playwright-bdd';\n" + owner,
    "lib/barrel.ts": "export * from './origin';",
    "lib/origin.ts": "import { createBdd } from 'playwright-bdd';\nexport const { Before, BeforeScenario: Setup } = createBdd();",
  });
  const before = await scanRevision("a");
  await Promise.all([
    fs.writeFile(path.join(project, "checkout.steps.ts"), "Given('I pay', () => {});"),
    fs.writeFile(path.join(project, "support/hooks.ts"), `${preamble}\n${registrar}(${auditCall});`),
  ]);
  const after = await scanRevision("b");
  expect(after.graph.nodes).toContainEqual(expect.objectContaining({
    type: "Hook", title: "Hooks not read", file, line,
  }));
  const report = reviewAudit(before, after);
  expect(report).toMatchObject({ status: "incomplete", removed: [] });
  expect(mapped ? report.current : report.unresolved).toMatchObject([{ caller: { title: "Card audit" } }]);
});

it.each([
  ["a nested BDD project", [
    "import { defineBddProject } from 'playwright-bdd';",
    "const smoke = defineBddProject({ name: 'smoke', features: '*.feature', steps: 'checkout.steps.ts' });",
    "const cards = () => defineBddProject({ name: 'cards', features: '*.feature', steps: 'support' });",
    "export default { projects: [smoke, cards()] };",
  ].join("\n"), "support/hooks.ts", ""],
  ["importTestFrom", configSource("'checkout.steps.ts'").replace("steps:", "importTestFrom: './lib/fixtures', steps:"),
    "lib/fixtures.ts", ""],
  ["a CommonJS side-effect import", configSource("'support/load.ts'"), "lib/fixtures.ts", "require('../lib/fixtures');"],
])("reads hooks loaded through %s", async (_name, config, hookFile, loader) => {
  await setupFiles({
    "playwright.config.ts": config,
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/load.ts": loader,
    [hookFile]: [
      "import { createBdd, test as base } from 'playwright-bdd';",
      "export const test = base.extend({});",
      "const { Before } = createBdd(test);",
      `Before(${auditCall});`,
    ].join("\n"),
  });
  const after = await scanRevision("b");
  expect(reviewAudit(after, after)).toMatchObject({
    status: "complete", reasons: [], current: [{ caller: { title: "Card audit" }, path: [
      "scenario:pay.feature:3", `hook:${hookFile}:4:0`, `request:${hookFile}:4:38`,
    ] }],
  });
});

it("warns when a hook is restricted to fewer scenarios", async () => {
  const header = "import { createBdd } from 'playwright-bdd';\nconst { Before } = createBdd();\n";
  const before = `${header}Before(${auditCall});`;
  const after = `${header}Before('@checkout', ${auditCall});`;
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/hooks.ts": after,
    "other.feature": tracked.replace("@checkout", "@other").replace("Card audit", "Other audit").replace("@SW_CASE_pay", "@SW_CASE_other"),
  });
  expect(analyzeImpact(await scanRevision("b"), { changes: [{ file: "support/hooks.ts", before, after }] })).toMatchObject({
    mapped: 1, results: [{ scenario: { title: "Card audit" } }],
    warnings: ["Registration tags changed in support/hooks.ts. The after graph may omit former callers."],
  });
});

it("reports a real removal alongside one mapped hook and a thousand definitions", async () => {
  const steps = (handler: string) => [
    `Given('I pay', ${handler});`,
    ...Array.from({ length: 999 }, (_, index) => `Given('Other step ${index}', () => {});`),
  ].join("\n");
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": steps(auditCall),
    "support/hooks.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { decorate } from '../lib/widgets';",
      "const { Before } = createBdd();",
      "Before(async ({ request }) => { await request.post('/seed'); });",
      "decorate(() => {});",
    ].join("\n"),
    "lib/widgets.ts": "export function decorate(callback) { return callback(); }",
  });
  const before = await scanRevision("a");
  await fs.writeFile(path.join(project, "checkout.steps.ts"), steps("() => {}"));
  const after = await scanRevision("b");
  expect(after.graph.nodes.filter(({ type }) => type === "Hook")).toMatchObject([{ title: "Before", file: "support/hooks.ts", line: 4 }]);
  expect(reviewAudit(before, after)).toMatchObject({
    status: "complete", reasons: [], current: [], unresolved: [], removed: [{ caller: { title: "Card audit" } }],
  });
});

it("maps a change in the named body of an imported hook registrar", async () => {
  const source = [
    "import { Before as Setup } from './registrars';",
    "async function seed({ request }) { await request.post('/audit'); }",
    "Setup(seed);",
  ].join("\n");
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/registrars.ts": "import { createBdd } from 'playwright-bdd';\nexport const { Before } = createBdd();",
    "support/hooks.ts": source,
  });
  const after = await scanRevision("b");
  expect(reviewAudit(after, after).current).toMatchObject([{ caller: { title: "Card audit" } }]);
  expect(analyzeImpact(after, { changes: [{
    file: "support/hooks.ts", before: source.replace("/audit", "/seed"), after: source,
  }] })).toMatchObject({ mapped: 1, warnings: [], results: [{ scenario: { title: "Card audit" } }] });
});

it("follows side-effect imports, default and path tags, and maps changed hook bodies to callers", async () => {
  const header = "import { createBdd } from 'playwright-bdd';\nconst { Before } = createBdd(undefined, { tags: '@checkout' });";
  const hook = `${header}
Before(
  async ({ request }) => {
    await request.post('/audit');
  },
);`;
  await setupFiles({
    "playwright.config.ts": configSource("'support/load.ts'"),
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/load.ts": "import '../@mobile/hook';",
    "@mobile/hook.ts": hook,
    "other.feature": tracked.replace("@checkout", "@mobile").replace("@SW_CASE_pay", "@SW_CASE_other").replace("Card audit", "Other audit"),
    "browser.feature": tracked.replace("@SW_CASE_pay", "@SW_CASE_browser").replace("Card audit", "Browser audit"),
    "@mobile/pay.feature": tracked,
  });
  const after = await scanRevision("b");
  expect(reviewAudit(after, after).current.map(({ caller }) => caller.file)).toEqual(["@mobile/pay.feature"]);
  expect(analyzeImpact(after, { changes: [{ file: "@mobile/hook.ts", before: hook.replace("/audit", "/seed"), after: hook }] })).toMatchObject({
    mapped: 1, results: [{ scenario: { file: "@mobile/pay.feature", line: 3 } }], warnings: [],
  });
});

it.each([
  ["a registrar escape", configSource(), "import { createBdd } from 'playwright-bdd';\nconst { Before } = createBdd();\nconsume(Before);", "support/hooks.ts", 3],
  ["dynamic steps", configSource("process.env.STEPS"), "", "playwright.config.ts", 2],
  ["an unparseable setup file", configSource(), "const broken = ;", "support/hooks.ts", 1],
])("records an actionable gap for %s", async (_name, bddConfig, source, file, line) => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": `Given('I pay', ${auditCall});`,
    "support/hooks.ts": "",
  });
  const before = await scanRevision("a");
  await Promise.all([
    fs.writeFile(path.join(project, "playwright.config.ts"), bddConfig),
    fs.writeFile(path.join(project, "checkout.steps.ts"), "Given('I pay', () => {});"),
    fs.writeFile(path.join(project, "support/hooks.ts"), source),
  ]);
  const after = await scanRevision("b");
  expect(after.graph.nodes.find(({ type }) => type === "Hook")).toMatchObject({
    title: "Hooks not read", file, line, callGaps: { uninspectedBodies: 1 },
  });
  expect(reviewAudit(before, after)).toMatchObject({
    status: "incomplete", current: [], removed: [], unresolved: [{ caller: { title: "Card audit" }, reason: "unresolved-path" }],
    unresolvedCalls: { after: { uninspectedBodies: 1 } },
  });
});

it("keeps an auto fixture caller only in the feature using its extended instance", async () => {
  const steps = (handler: string) => [
    "import { createBdd } from 'playwright-bdd';",
    "import { test } from './support/fixtures';",
    "const { Given } = createBdd(test);",
    `Given('I pay', ${handler});`,
  ].join("\n");
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": steps(auditCall),
    "base.steps.ts": [
      "import { createBdd, test } from 'playwright-bdd';",
      "const { Given } = createBdd(test);",
      `Given('I use the base', ${auditCall});`,
    ].join("\n"),
    "base.feature": tracked.replace("Card audit", "Base audit").replace("@SW_CASE_pay", "@SW_CASE_base").replace("I pay", "I use the base"),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "const shared = base.extend({ audit: [async ({}, use) => { await use(true); }, { auto: true }] });",
      "export const test = shared.extend({",
      "  audit: async ({request}, use) => { await request.post('/audit'); await use(true); },",
      "});",
    ].join("\n"),
  });
  const before = await scanRevision("a");
  await Promise.all([
    fs.writeFile(path.join(project, "checkout.steps.ts"), steps("() => {}")),
    fs.writeFile(path.join(project, "base.steps.ts"), "Given('I use the base', () => {});"),
  ]);
  const after = await scanRevision("b");
  expect(reviewAudit(before, after)).toMatchObject({
    status: "complete", reasons: [], unresolved: [], removed: [{ caller: { title: "Base audit" } }],
    current: [{ caller: { title: "Card audit" }, path: [
      "scenario:pay.feature:3", "fixture:support/fixtures.ts:4:2", "request:support/fixtures.ts:4:43",
    ] }],
  });
});

it("attaches inherited auto fixtures only along the feature's active instance ancestry", async () => {
  const vars = Array.from({ length: 512 }, (_, index) => `  auto${index}: [async ({}, use) => use(true), { auto: true }],`);
  const siblings = Array.from({ length: 512 }, (_, index) => `export const unused${index} = shared.extend({});`);
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { used } from './support/deep';",
      "const { Given } = createBdd(used);",
      "Given('I pay', () => {});",
    ].join("\n"),
    "base.steps.ts": "Given('I browse', () => {});",
    "base.feature": tracked.replace("Card audit", "Base audit").replace("@SW_CASE_pay", "@SW_CASE_base").replace("I pay", "I browse"),
    "support/deep.ts": [
      "import { test as base } from 'playwright-bdd';",
      "const shared = base.extend({",
      ...vars,
      "});",
      ...siblings,
      "const middle = shared.extend({});",
      "export const used = middle.extend({",
      "  auto0: async ({ request }, use) => { await request.post('/audit'); await use(true); },",
      "});",
      "export const sibling = shared.extend({",
      "  auto0: async ({ request }, use) => { await request.post('/different'); await use(true); },",
      "});",
    ].join("\n"),
  });
  const result = await scanRevision("b");
  expect(result.graph.nodes.filter(({ type }) => type === "Fixture")).toHaveLength(513);
  expect(result.graph.nodes.some(({ title }) => title === "POST /different")).toBe(false);
  expect(reviewAudit(result, result)).toMatchObject({ status: "complete", current: [{ caller: { title: "Card audit" } }] });
});

it("links a named step handler to each requested fixture and maps changes to the fixture property", async () => {
  const fixtures = [
    "import { test as base } from 'playwright-bdd';",
    "import { mergeTests } from '@playwright/test';",
    "import { Cart } from './cart';",
    "const loadSession = async ({ request }, use) => { await request.get('/session'); await use(true); };",
    "const defaults = base.extend({ api: loadSession } as any);",
    "const populate = async ({ api }, next) => { await next(new Cart(api)); };",
    "export const test = mergeTests(base, defaults).extend({ cart: populate });",
  ].join("\n");
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test } from './support/export';",
      "import { pay } from './support/pay';",
      "const { Given } = createBdd(test);",
      "Given('I pay', pay);",
    ].join("\n"),
    "support/export.ts": "export { test } from './fixtures';",
    "support/fixtures.ts": fixtures,
    "support/cart.ts": "export class Cart { constructor(api: unknown) { this.api = api; } }",
    "support/pay.ts": "export const pay = ({ cart }) => {};",
  });
  const after = await scanRevision("b");
  const target = after.graph.nodes.find(node => node.title === "GET /session")!;
  const request = { source: after.source, nodeIds: [target.id] };
  expect(reviewCallers(after, after, { before: request, after: request })).toMatchObject({
    status: "complete", reasons: [], current: [{ caller: { title: "Card audit" }, path: [
      "scenario:pay.feature:3", "step:pay.feature:3:4", "definition:checkout.steps.ts:5", "handler:support/pay.ts:1:13",
      expect.stringMatching(/^fixture:support\/fixtures\.ts:5:/), target.id,
    ] }],
  });
  expect(after.graph.nodes.filter(node => node.type === "Fixture").map(({ title, callGaps }) => [title, callGaps])).toEqual([
    ["cart", undefined], ["api", undefined],
  ]);
  expect(analyzeImpact(after, { changes: [{
    file: "support/fixtures.ts", before: fixtures.replace("/session", "/login"), after: fixtures,
  }] })).toMatchObject({ mapped: 1, warnings: [], results: [{ scenario: { title: "Card audit" } }] });
});

it("keeps same-line fixture bodies distinct and excludes fixture names from IDs", async () => {
  const secret = "password=exampleOnly";
  const oversized = "x".repeat(4097);
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test } from './support/fixtures';",
      "const { Given } = createBdd(test);",
      "Given('I pay', ({ seed }) => {});",
    ].join("\n"),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "const first = base.extend({ seed: async ({request}, use) => { await request.get('/first'); await use(true); } }); export const test = first.extend({ seed: async ({request}, use) => { await request.get('/second'); await use(true); } });",
      `export const extras = test.extend({ '${secret}': [async ({}, use) => use(true), { auto: 'all-hooks-included' }], '${oversized}': [async ({}, use) => use(true), { auto: true }] });`,
    ].join("\n"),
  });
  const configFile = path.join(project, "playwright.config.ts");
  await fs.writeFile(configFile, configSource().replace("steps:", "importTestFrom: { file: './support/fixtures', varName: 'extras' }, steps:"));
  const after = await scanRevision("b");
  const defined = after.graph.nodes.filter(node => node.type === "Fixture");
  expect(defined).toHaveLength(4);
  expect(defined.every(node => /^fixture:support\/fixtures\.ts:\d+:\d+$/.test(node.id))).toBe(true);
  expect(JSON.stringify(after.graph)).not.toContain("exampleOnly");
  for (const title of ["GET /first", "GET /second"]) {
    const target = after.graph.nodes.find(node => node.title === title)!;
    const request = { source: after.source, nodeIds: [target.id] };
    expect(reviewCallers(after, after, { before: request, after: request }).current.map(({ caller }) => caller.title)).toEqual(["Card audit"]);
  }
});

it.each(["'world' as const", "worldName"])("includes world fixture %s and reports a reassigned continuation", async world => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test } from './support/fixtures';",
      "const worldName = 'world';",
      `const { Given } = createBdd(test, { worldFixture: ${world} });`,
      "Given('I pay', function () {});",
    ].join("\n"),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "export const test = base.extend({",
      "  world: async ({ request }, next) => { await request.post('/audit'); next = () => {}; await next(true); },",
      "});",
    ].join("\n"),
  });
  const after = await scanRevision("b");
  expect(after.graph.nodes.find(node => node.type === "Fixture")).toMatchObject({
    title: "world", callGaps: { unclassifiedCalls: 1, skippedBodies: 1, uninspectedBodies: 0 },
  });
  expect(reviewAudit(after, after)).toMatchObject({
    status: "incomplete", current: [{ caller: { title: "Card audit" }, path: [
      "scenario:pay.feature:3", "step:pay.feature:3:4", "definition:checkout.steps.ts:5", "fixture:support/fixtures.ts:3:2",
      expect.stringMatching(/^request:support\/fixtures\.ts:3:/),
    ] }],
  });
});

it.each([
  ["a spread", "export const test = base.extend({ ...dynamic });", "", "support/fixtures.ts", 2],
  ["an unresolvable importTestFrom", "export const test = base;", "importTestFrom: './missing', ", "playwright.config.ts", 2],
  ["a fixture module over the read budget", "export { test } from '../fixture-modules/oversized';", "", "checkout.steps.ts", 3],
  ["a dynamic world fixture", "export const test = base;", "", "checkout.steps.ts", 3, ", { worldFixture: fromEnvironment }"],
])("records an actionable fixture gap for %s", async (_name, fixtures, extraConfig, file, line, options = "") => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": `Given('I pay', ${auditCall});`,
    "support/fixtures.ts": "import { test as base } from 'playwright-bdd';\n" + fixtures,
    "fixture-modules/oversized.ts": "export const test = {};" + " ".repeat(1024 * 1024),
  });
  const steps = [
    "import { createBdd } from 'playwright-bdd';",
    "import { test } from './support/fixtures';",
    `const { Given } = createBdd(test${options});`,
    "Given('I pay', () => {});",
  ].join("\n");
  const before = await scanRevision("a");
  await Promise.all([
    fs.writeFile(path.join(project, "playwright.config.ts"), configSource().replace("steps:", extraConfig + "steps:")),
    fs.writeFile(path.join(project, "checkout.steps.ts"), steps),
  ]);
  const after = await scanRevision("b");
  expect(after.graph.nodes.find(({ type }) => type === "Fixture")).toMatchObject({
    title: "Fixtures not read", file, line, callGaps: { uninspectedBodies: 1 },
  });
  expect(reviewAudit(before, after)).toMatchObject({
    status: "incomplete", current: [], removed: [], unresolved: [{ caller: { title: "Card audit" }, reason: "unresolved-path" }],
    unresolvedCalls: { after: { uninspectedBodies: 1 } },
  });
});

function linkedSetup(graph: MapGraph, title: string) {
  const source = graph.nodes.find(node => node.title === title);
  expect(source).toBeDefined();
  const targets = new Set(graph.edges.filter(edge => edge.from === source!.id).map(edge => edge.to));
  return graph.nodes.filter(node => targets.has(node.id) && ["Fixture", "Hook"].includes(node.type))
    .map(({ file, line, title, callGaps }) => ({ file, line, title, callGaps }));
}

it("connects a hook to its fixture method and reports unread fixture bodies as automatic gaps", async () => {
  const fixtures = "support/fixtures.ts";
  await setupFiles({
    "playwright.config.ts": configSource("'support/**'"),
    "checkout.steps.ts": "Given('I pay', () => {});",
    [fixtures]: [
      "import { createBdd, test as base } from 'playwright-bdd';",
      "const test = base.extend({",
      "  async audit({request, ready}, use) { await request.post('/audit'); await use(ready); },",
      "  ready: [async ({}, use) => use(true), { auto: enabled }],",
      "  42: [unknownFixture, { auto: false }],",
      "  get region() { return readRegion(); },",
      "  endpoint: ['https://checkout.test', { option: true }],",
      "  retries: 3, flags: { secure: true }, offset: -1,",
      "  quota: 1n, pattern: /account/, override: null, status: `ready`,",
      "});",
      "const { Before } = createBdd(test, { tags: '@checkout' });",
      "Before('@checkout', async ({ audit, ready, endpoint }) => {});",
    ].join("\n"),
    "unrelated.feature": tracked.replace("@checkout", "@other").replace("Card audit", "Outside audit"),
  });
  const snapshot = await scanRevision("a");
  const { graph } = snapshot;
  const assignment = (line: number, title: string, callGaps?: MapNode["callGaps"]) =>
    ({ file: fixtures, line, title, callGaps });
  const unread = { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 };
  expect(linkedSetup(graph, "Card audit")).toEqual([
    assignment(12, "Before @checkout"),
    assignment(4, "ready (auto)"),
    assignment(5, "42 (auto)", unread),
    assignment(6, "region (auto)", unread),
  ]);
  expect(linkedSetup(graph, "Before @checkout")).toEqual([
    assignment(3, "audit"), assignment(4, "ready (auto)"),
  ]);
  expect(linkedSetup(graph, "Outside audit")).toEqual([]);
  expect(reviewAudit(snapshot, snapshot).current).toMatchObject([{
    caller: { title: "Card audit" },
    path: ["scenario:pay.feature:3", "hook:support/fixtures.ts:12:0", "fixture:support/fixtures.ts:3:2",
      expect.stringMatching(/^request:support\/fixtures\.ts:3:/)],
  }]);
});

it("reads overlapping setup globs once and includes each configured test instance", async () => {
  await setupFiles({
    "playwright.config.ts": [
      "import { defineBddConfig } from 'playwright-bdd';",
      "defineBddConfig({ steps: ['support/*', 'support/**', 'support/*'], importTestFrom: 'support/fixtures.ts' });",
      "defineBddConfig({ steps: 'support/hooks.ts', importTestFrom: { file: 'support/fixtures.ts', varName: 'other' } });",
      "defineBddConfig({ steps: 'support/hooks.ts', importTestFrom: null });",
    ].join("\n"),
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/hooks.ts": [
      "import './setup';",
      "import { Before } from '@cucumber/cucumber';",
      "import * as unused from './unused';",
      "const unknown = () => loadHook();",
      "Before(unknown());",
    ].join("\n"),
    "support/setup.ts": "import './hooks';",
    "support/unused.ts": "export const title = 'unused';",
    "support/fixtures.ts": [
      "import { test as base } from '@playwright/test';",
      "const register = async ({ request }, use) => { await request.post('/audit'); await use(true); };",
      "export const test = base.extend({ audit: [register, { auto: true }] });",
      "export const other = base.extend({ catalog: [async ({ audit }, use) => use(audit), { auto: true }] });",
    ].join("\n"),
  });
  const snapshot = await scanRevision("b");
  expect(vi.mocked(vscode.workspace.findFiles).mock.calls.map(([glob]) => typeof glob === "string" ? glob : glob.pattern)
    .filter(pattern => pattern.startsWith("support/")).sort()).toEqual([
    "support/**/*.{js,mjs,cjs,ts,mts,cts}", "support/*.{js,mjs,cjs,ts,mts,cts}", "support/hooks.ts",
  ]);
  expect(linkedSetup(snapshot.graph, "Card audit")).toEqual([
    { file: "support/hooks.ts", line: 5, title: "Before", callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 } },
    { file: "support/fixtures.ts", line: 4, title: "catalog (auto)" },
    { file: "support/fixtures.ts", line: 3, title: "audit (auto)" },
  ]);
  expect(reviewAudit(snapshot, snapshot).current).toMatchObject([{
    caller: { title: "Card audit" }, path: ["scenario:pay.feature:3", "fixture:support/fixtures.ts:3:34",
      expect.stringMatching(/^request:support\/fixtures\.ts:2:/)],
  }]);
});

it.each([
  ["null options", "null", false],
  ["undefined options", "undefined", false],
  ["null world", "{ worldFixture: null }", false],
  ["undefined world", "{ worldFixture: undefined }", false],
  ["empty world name", "{ worldFixture: '' }", false],
  ["opaque options", "assembleOptions()", true],
  ["spread options", "{ ...extra }", true],
])("keeps the hook with %s and represents uncertainty in its fixture links", async (_name, options, gap) => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/hooks.ts": [
      "import { createBdd, test as base } from 'playwright-bdd';",
      "const test = base.extend({ audit: [async ({ request }, use) => { await request.post('/audit'); await use(true); }, { auto: true }] });",
      `const { Before } = createBdd(test, ${options});`,
      "Before(() => {});",
    ].join("\n"),
  });
  const snapshot = await scanRevision("b");
  expect(linkedSetup(snapshot.graph, "Card audit")).toEqual([
    { file: "support/hooks.ts", line: 4, title: "Before" },
    ...(gap ? [{
      file: "support/hooks.ts", line: 3, title: "Fixtures not read",
      callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 },
    }] : []),
    { file: "support/hooks.ts", line: 2, title: "audit (auto)" },
  ]);
  expect(reviewAudit(snapshot, snapshot).current.map(({ caller }) => caller.title)).toEqual(["Card audit"]);
});

it.each([
  ["a reassigned binding", "let selected = base; selected = external;", "selected", 3],
  ["a circular alias", "const selected = alias; const alias = selected;", "selected", 2],
  ["a conditional test instance", "const selected = flag ? base : other;", "selected", 2],
  ["a local factory call", "function factory() { return base; }", "factory()", 3],
  ["a non-extend method", "", "base.configure({})", 3],
  ["a nonliteral fixture set", "const fixtures = getFixtures();", "base.extend(fixtures)", 3],
  ["a missing fixture set", "", "base.extend()", 3],
])("reports an actionable gap for %s", async (_name, binding, argument, line) => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd, test as base } from 'playwright-bdd';",
      binding,
      `const { Given } = createBdd(${argument});`,
      "Given('I pay', async ({ request }) => { await request.post('/audit'); });",
    ].join("\n"),
  });
  const snapshot = await scanRevision("b");
  expect(linkedSetup(snapshot.graph, "Card audit")).toEqual([{
    file: "checkout.steps.ts", line, title: "Fixtures not read",
    callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 },
  }]);
  expect(reviewAudit(snapshot, snapshot).current.map(({ caller }) => caller.title)).toEqual(["Card audit"]);
});

it("follows re-exported Playwright test and mergeTests without attaching fixtures from the wrong instance", async () => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test as base, combine } from './support/barrel';",
      "const first = base.extend({ audit: [async ({ request }, use) => { await request.post('/audit'); await use(true); }, { auto: true }] });",
      "const other = base.extend({ audit: [async ({ request }, use) => { await request.post('/outside'); await use(true); }, { auto: true }] });",
      "const selected = combine(undefined, null, first);",
      "const { Given } = createBdd(selected);",
      "Given('I pay', () => {});",
    ].join("\n"),
    "support/barrel.ts": "export { test, mergeTests as combine } from '@playwright/test';",
  });
  const snapshot = await scanRevision("b");
  expect(linkedSetup(snapshot.graph, "Card audit")).toEqual([
    { file: "checkout.steps.ts", line: 3, title: "audit (auto)" },
  ]);
  expect(reviewAudit(snapshot, snapshot).current.map(({ caller }) => caller.title)).toEqual(["Card audit"]);
  expect(snapshot.graph.nodes.some(({ title }) => title === "POST /outside")).toBe(false);
});

it("keeps discovered hooks when another setup glob cannot be read", async () => {
  await setupFiles({
    "playwright.config.ts": configSource("['../outside', 'support/hooks.ts']"),
    "checkout.steps.ts": "Given('I pay', () => {});",
    "support/hooks.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "const { Before } = createBdd();",
      `Before(${auditCall});`,
    ].join("\n"),
  });
  const snapshot = await scanRevision("b");
  expect(linkedSetup(snapshot.graph, "Card audit")).toEqual([
    { file: "playwright.config.ts", line: 2, title: "Hooks not read",
      callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 } },
    { file: "support/hooks.ts", line: 3, title: "Before" },
  ]);
  expect(reviewAudit(snapshot, snapshot)).toMatchObject({
    status: "incomplete", current: [{ caller: { title: "Card audit" } }],
  });
});

it("accepts only a relative file and a static export name for the configured test", async () => {
  await setupFiles({
    "playwright.config.ts": [
      "import { defineBddConfig } from 'playwright-bdd';",
      "defineBddConfig({ steps: [], importTestFrom: '/outside/fixtures.ts' });",
      "defineBddConfig({ steps: [], importTestFrom: { file: './support/fixtures.ts', varName: testExport } });",
    ].join("\n"),
    "checkout.steps.ts": "Given('I pay', async ({ request }) => { await request.post('/audit'); });",
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "export const test = base.extend({ unsafe: [async ({}, use) => use(true), { auto: true }] });",
    ].join("\n"),
  });
  const snapshot = await scanRevision("b");
  const callGaps = { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 };
  expect(linkedSetup(snapshot.graph, "Card audit").sort((a, b) => a.line - b.line)).toEqual([
    { file: "playwright.config.ts", line: 2, title: "Fixtures not read", callGaps },
    { file: "playwright.config.ts", line: 3, title: "Fixtures not read", callGaps },
  ]);
  expect(reviewAudit(snapshot, snapshot).current.map(({ caller }) => caller.title)).toEqual(["Card audit"]);
});

it("leaves setup unread for an indirect imported step but keeps a Cucumber step independent", async () => {
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { Given } from './support/custom';",
      "Given('I pay', () => {});",
      "Given('an unreferenced step', () => {});",
    ].join("\n"),
    "support/custom.ts": "export { Given } from '@cucumber/cucumber';",
    "cucumber.steps.ts": [
      "import { Given } from '@cucumber/cucumber';",
      `Given('I reconcile', ${auditCall});`,
    ].join("\n"),
    "reconcile.feature": tracked.replace("I pay", "I reconcile").replace("Card audit", "Reconcile audit")
      .replace("@SW_CASE_pay", "@SW_CASE_reconcile"),
  });
  const snapshot = await scanRevision("b");
  expect(linkedSetup(snapshot.graph, "Card audit")).toEqual([{
    file: "checkout.steps.ts", line: 2, title: "Fixtures not read",
    callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 },
  }]);
  expect(linkedSetup(snapshot.graph, "Reconcile audit")).toEqual([]);
  expect(reviewAudit(snapshot, snapshot).current.map(({ caller }) => caller.title)).toEqual(["Reconcile audit"]);
});

afterEach(async () => {
  for (const panel of panels) {panel.dispose();}
  await trust.dispose();
  dom?.window.close();
  dom = undefined;
  settings.dispose();
  roots.dispose();
  hostWindow.__resetWebviewPanels();
  hostWorkspace.workspaceFolders = undefined;
  __resetFileWatchers();
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

function open(storageUri = vscode.Uri.file(storage)) {
  const workspaceState = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: string | undefined) => {
      if (value === undefined) {state.delete(key);}
      else {state.set(key, value);}
    },
  };
  const extensionUri = vscode.Uri.file(directory);
  const panel = new FrameworkMapPanel({ extensionUri, storageUri, workspaceState } as unknown as vscode.ExtensionContext,
    config, FeatureParser.create(), trust);
  panels.push(panel);
  panel.open();
  const host = hostWindow.__webviewPanels.at(-1)!;
  const messages = host.webview.__posted as MapMessage[];
  return {
    panel, host, messages,
    send: (action: MapAction) => host.__receive(action),
    view: () => messages.filter(message => message.type === "view").at(-1)!,
  };
}

async function mount(host: ReturnType<typeof open>["host"]) {
  const browser = new JSDOM(host.webview.html, { runScripts: "outside-only" });
  dom = browser;
  const pending: Promise<void>[] = [];
  const originalPost = host.webview.postMessage;
  host.webview.postMessage = (data) => {
    browser.window.dispatchEvent(new browser.window.MessageEvent("message", { data }));
    return originalPost(data);
  };
  Object.assign(browser.window, {
    acquireVsCodeApi: () => ({ postMessage: (data: MapAction) => pending.push(host.__receive(data)) }),
    ResizeObserver: class { observe() {} },
  });
  browser.window.Element.prototype.scrollIntoView = () => {};
  browser.window.HTMLDialogElement.prototype.showModal = function () {this.open = true;};
  browser.window.HTMLDialogElement.prototype.close = function () {this.open = false;};
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) => browser.window.document.querySelector<T>(selector)!;
  const settle = async () => {await Promise.all(pending.splice(0));};
  const click = async (selector: string) => {find(selector).click(); await settle();};
  browser.window.eval(await browserClientCode("framework-map"));
  await settle();
  return { click, find, settle, window: browser.window };
}

it("lists mapped setup separately, pages it, and opens a hook at its source line", async () => {
  const hooks = [
    "import { createBdd } from 'playwright-bdd';",
    "const { Before } = createBdd();",
    `Before({ name: 'Audit', tags: '@checkout' }, ${auditCall});`,
    ...Array.from({ length: 25 }, (_, index) => `Before({ name: 'Check ${index + 1}', tags: '@checkout' }, () => {});`),
  ].join("\n");
  await setupFiles({
    "playwright.config.ts": configSource(),
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test } from './support/fixtures';",
      "const { Given } = createBdd(test);",
      "Given('I pay', () => {});",
      "Given('I browse', () => {});",
    ].join("\n"),
    "support/hooks.ts": hooks,
    "other.feature": tracked.replace("Card audit", "Browsing").replace("@checkout", "@other")
      .replace("@SW_CASE_pay", "@SW_CASE_browse").replace("I pay", "I browse"),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "export const test = base.extend({ audit: [async ({}, run) => run(true), { auto: true }] });",
    ].join("\n"),
  });
  const host = open();
  const ui = await mount(host.host);
  await host.send({ type: "select", id: "scenario:pay.feature:3" });
  expect(ui.find("#steps").textContent).toBe("Given I paycheckout.steps.ts:4");
  expect(ui.find("#scenario-setup h3").textContent).toBe("Hooks and fixtures");
  expect(ui.find("#setup button").textContent).toBe("Before Auditsupport/hooks.ts:3");
  expect(ui.window.document.querySelectorAll("#setup button")).toHaveLength(25);
  await ui.click("#all-setup");
  await ui.click("#next");
  expect(ui.find("#results").textContent).toContain("Check 25");
  expect(ui.find("#page").textContent).toBe("27 matches · Page 2 of 2");
  await ui.click("#picker-close");
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("Before Audit");
  expect(ui.find("#related").textContent).toBe("POST /auditsupport/hooks.ts:3");
  const range = new vscode.Range(2, 0, 2, hooks.split("\n")[2]!.length);
  const document = { uri: uri("support/hooks.ts"), isDirty: false, lineCount: 28, lineAt: () => ({ range }) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: path.join(project, "support/hooks.ts") }));
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, selection: range });
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toBe("Card auditScenario · pay.feature:3");
});

it("disables navigation for an absent gap file and keeps the live map usable", async () => {
  await fs.rm(path.join(project, "playwright.config.ts"));
  const host = open();
  const ui = await mount(host.host);
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("Hooks not read");
  expect(ui.find("#source").disabled).toBe(true);
  expect(ui.find("#source-unavailable").textContent).toBe("Source was unavailable during the scan.");
  await host.send({ type: "source" });
  expect(host.view()).toMatchObject({ stale: false });
  expect(ui.find("#export").disabled).toBe(false);

  await fs.writeFile(path.join(project, "playwright.config.ts"), configSource("dynamic"));
  await ui.click("#refresh");
  await ui.click("#setup button");
  expect(ui.find("#source").disabled).toBe(false);
  expect(ui.find("#source").textContent).toBe("playwright.config.ts:2");
  expect(ui.find("#snippet").textContent).toContain("steps: dynamic");
});

it("opens mapped source at the exact line, saves the live graph, and browses the verified snapshot read-only", async () => {
  const capabilities = path.join(project, ".specwright", "capabilities.json");
  await fs.mkdir(path.dirname(capabilities));
  await fs.writeFile(capabilities, '{"approved":true}');
  const h = open();
  const ui = await mount(h.host);
  h.panel.open();
  expect(hostWindow.__webviewPanels).toHaveLength(1);
  expect(h.host.__revealCount).toBe(1);
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#counts").textContent).toBe("2 scenarios and examples · 9 nodes · 8 edges");
  expect(Array.from(ui.find<HTMLSelectElement>("#root").options, option => option.text)).toEqual(["shop", "returns"]);

  await ui.click("#gherkin");
  expect(ui.find("#title").textContent).toBe("When I pay");
  expect(ui.find("#snippet").textContent).toContain("new Checkout().submit()");
  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("Checkout.submit");
  expect(ui.find("#source").textContent).toBe("checkout.page.ts:2");
  const range = new vscode.Range(1, 0, 1, page.split("\n")[1]!.length);
  const document = { uri: uri("checkout.page.ts"), isDirty: false, lineCount: 3,
    lineAt: vi.fn((index: number) => ({ range: index === 1 ? range : undefined })) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: path.join(project, "checkout.page.ts") }));
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, selection: range });

  await ui.click("#usage");
  expect(ui.find("#summary").textContent).toContain("2 of 2");
  await ui.click("#flow");
  await ui.click("#storage-open");
  expect(ui.find("#destination").textContent).toBe("shop/.specwright/graph.json");
  await ui.click("#save");
  expect(ui.find("#status").textContent).toContain("Saved graph matches this workspace.");
  const saved = JSON.parse(await fs.readFile(path.join(project, graphPath), "utf8"));
  expect(saved).toMatchObject({ scope: "full", nodes: expect.arrayContaining([
    expect.objectContaining({ title: "POST /payments", file: "checkout.page.ts", line: 2 }),
  ]) });
  expect(await fs.readFile(capabilities, "utf8")).toBe('{"approved":true}');
  await ui.click("#browse");
  expect(ui.find("#banner").textContent).toContain("Read-only");
  expect(ui.find("#snippet").hidden).toBe(true);
  expect(ui.find("#source").disabled).toBe(true);
  await ui.click("#storage-open");
  await ui.click("#browse");
  expect(ui.find("#source").disabled).toBe(false);
});

it("separates the optional local cache, restores the selected scenario, and shows it read-only after a failed scan", async () => {
  const live = open();
  await live.send({ type: "ready" });
  await live.send({ type: "cache", enabled: true });
  const [key] = state.keys();
  const cached = path.join(storage, key!, graphPath);
  expect(await fs.readFile(cached, "utf8")).toContain("Pay by card");
  const search = { type: "search", filter: "scenarios", page: 0, query: "Refund" } as const;
  await live.send(search);
  const result = live.messages.filter(message => message.type === "results").at(-1)!;
  await live.send({ type: "select", id: result.rows[0]!.id });
  expect(state.get(key!)).toBe(result.rows[0]!.id);
  live.panel.dispose();
  await fs.writeFile(path.join(project, "pay.feature"), "not Gherkin");
  const restored = open();
  await restored.send({ type: "ready" });
  expect(restored.view()).toMatchObject({ stale: true, cached: true, diagram: { heading: "Refund a payment", snippet: "" },
    notice: "Scan failed. Showing the last local cache read-only. Refresh to retry." });
  await restored.send({ type: "cache", enabled: false });
  expect(restored.view()).not.toHaveProperty("diagram");
  expect(restored.view().cached).toBe(false);
  await expect(fs.stat(cached)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.stat(path.join(project, graphPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("shows file limit guidance on initial and repeated scans with a read-only cache", async () => {
  const live = open();
  await live.send({ type: "ready" });
  await live.send({ type: "cache", enabled: true });
  live.panel.dispose();

  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockResolvedValueOnce(Array.from({ length: sourceFileLimit + 1 }, (_, index) => uri(`file-${index}.feature`)));
  const restored = open();
  const ui = await mount(restored.host);
  const notice = () => ui.find("#notice").textContent;
  const cacheNotice = "Showing the last local cache read-only. Refresh to retry.";
  expect(notice()).toBe(`Framework Map exceeds the limit of 30,000 source files. Narrow playwrightBddRunner.testFilePattern in Workspace settings. ${cacheNotice}`);
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#source").disabled).toBe(true);

  find.mockResolvedValueOnce([uri("pay.feature")])
    .mockResolvedValueOnce(Array.from({ length: sourceFileLimit }, (_, index) => uri(`file-${index}.steps.ts`)));
  await ui.click("#refresh");
  expect(notice()).toContain("Narrow playwrightBddRunner.testFilePattern in Workspace settings.");
  expect(notice()).toContain(`Narrow playwrightBddRunner.stepDefinitionPaths for the selected workspace folder. ${cacheNotice}`);
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#source").disabled).toBe(true);

  find.mockRejectedValueOnce(new Error(`Search failed inside ${project}`));
  await ui.click("#refresh");
  expect(notice()).toBe(`Scan failed. ${cacheNotice}`);
});

it("refreshes changed source before saving, preserves an external replacement, and switches roots without leaking scenarios", async () => {
  const h = open();
  await h.send({ type: "ready" });
  await __fireFileWatcher("change", uri("node_modules/dependency.ts"));
  await __fireFileWatcher("change", vscode.Uri.file(path.join(sibling, "return.feature")));
  settings.fire({ affectsConfiguration: (key) => key === "editor.tabSize" });
  expect(h.view().stale).toBe(false);
  settings.fire({ affectsConfiguration: (key) => key === "playwrightBddRunner.stepDefinitionPaths" });
  expect(h.view()).toMatchObject({ stale: true, notice: expect.stringContaining("Project files changed") });
  await h.send({ type: "save", replace: false });
  expect(h.view().notice).toContain("refresh first");
  await h.send({ type: "refresh" });
  await fs.writeFile(path.join(project, "pay.feature"), scenario("Pay with cash"));
  await h.send({ type: "save", replace: false });
  expect(h.view().notice).toContain("review the latest graph");
  await h.send({ type: "refresh" });
  await h.send({ type: "save", replace: false });
  const saved = path.join(project, graphPath);
  expect(await fs.readFile(saved, "utf8")).toContain("Pay with cash");
  await fs.writeFile(saved, "replacement from another window");
  await h.send({ type: "save", replace: true });
  expect(h.view()).toMatchObject({ snapshot: "protected", notice: expect.stringContaining("Save could not be verified") });
  expect(await fs.readFile(saved, "utf8")).toBe("replacement from another window");

  await h.send({ type: "root", index: 2 });
  expect(h.view().diagram?.heading).toBe("Pay with cash");
  await h.send({ type: "root", index: 1 });
  expect(h.view()).toMatchObject({ total: 1, index: 1, diagram: { heading: "Return an order" } });
  roots.fire({ added: [], removed: [folder(sibling, 1)] });
  expect(h.host.__disposed).toBe(true);
});

it("redraws the held map when its tab is shown again, keeping the selection and any missed change", async () => {
  const h = open();
  await h.send({ type: "ready" });
  await h.send({ type: "select", id: "step:pay.feature:2:3" });
  const shown = h.view();
  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockClear();
  await h.send({ type: "ready" });
  expect(find).not.toHaveBeenCalled();
  expect(h.view()).toEqual(shown);
  expect(h.view().diagram?.selected?.title).toBe("When I pay");
  await __fireFileWatcher("change", uri("pay.feature"));
  await h.send({ type: "ready" });
  expect(find).not.toHaveBeenCalled();
  expect(h.view()).toMatchObject({ stale: true, diagram: { snippet: "" } });
  await h.send({ type: "refresh" });
  expect(find).toHaveBeenCalled();
  expect(h.view().stale).toBe(false);
});

it("names a held save lock, then saves once the lock is old enough to be a crash leftover", async () => {
  const h = open();
  await h.send({ type: "ready" });
  const lock = path.join(project, ".specwright", ".graph.lock");
  await fs.mkdir(path.dirname(lock));
  await fs.writeFile(lock, "another window");
  await h.send({ type: "save", replace: false });
  expect(h.view().notice).toContain(await fs.realpath(lock));
  expect(await fs.readFile(lock, "utf8")).toBe("another window");
  const crashed = new Date(Date.now() - 10 * 60_000);
  await fs.utimes(lock, crashed, crashed);
  await h.send({ type: "save", replace: false });
  expect(h.view()).toMatchObject({ snapshot: "current", notice: "Saved and verified .specwright/graph.json." });
  expect(await fs.readdir(path.dirname(lock))).toEqual(["graph.json"]);
});

it("refuses to save when the linked workspace folder now leads somewhere else", async () => {
  const alias = path.join(directory, "alias");
  await fs.symlink(project, alias, "junction");
  hostWorkspace.workspaceFolders = [folder(alias, 0)];
  const h = open();
  await h.send({ type: "ready" });
  const copy = path.join(directory, "copy");
  await fs.cp(project, copy, { recursive: true });
  await fs.unlink(alias);
  await fs.symlink(copy, alias, "junction");
  await h.send({ type: "save", replace: false });
  expect(h.view()).toMatchObject({ stale: true, notice: expect.stringContaining("Refresh") });
  for (const root of [project, copy]) {expect(await fs.readdir(root)).not.toContain(".specwright");}
  await h.send({ type: "refresh" });
  await h.send({ type: "save", replace: false });
  expect(h.view().snapshot).toBe("current");
  expect(await fs.readdir(copy)).toContain(".specwright");
  expect(await fs.readdir(project)).not.toContain(".specwright");
});

it("saves in a workspace opened through a link but never through a linked .specwright directory", async () => {
  const alias = path.join(directory, "alias");
  await fs.symlink(project, alias, "junction");
  hostWorkspace.workspaceFolders = [folder(alias, 0)];
  const h = open();
  await h.send({ type: "ready" });
  expect(h.view()).toMatchObject({ snapshot: "absent", diagram: { heading: "Pay by card" } });
  await h.send({ type: "save", replace: false });
  expect(h.view().snapshot).toBe("current");
  await h.send({ type: "check" });
  expect(h.view().snapshot).toBe("current");
  expect(await fs.readFile(path.join(project, graphPath), "utf8")).toContain("Pay by card");

  await fs.rm(path.join(project, ".specwright"), { recursive: true });
  await h.send({ type: "check" });
  expect(h.view().snapshot).toBe("absent");
  await fs.symlink(sibling, path.join(project, ".specwright"), "junction");
  await h.send({ type: "save", replace: false });
  expect(h.view()).toMatchObject({ snapshot: "protected", notice: expect.stringContaining("Save could not be verified") });
  expect(await fs.readdir(sibling)).toEqual(["return.feature"]);
});

it("exports populated views and evidence, and preserves existing and reserved destinations", async () => {
  const h = open();
  const ui = await mount(h.host);
  const destination = (name: string) => path.join(directory, name);
  const picker = vi.spyOn(vscode.window, "showSaveDialog");
  await h.send({ type: "export", format: "evidence" });
  expect(picker).not.toHaveBeenCalled();

  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  expect(ui.find("#results").textContent).toContain("Checkout.submit");
  await ui.click("#evidence");
  expect(ui.find("#results").textContent).toBe("Enter a search to find evidence.");
  query.value = "/payments";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  // The production search input debounces; wait for its visible result before using that row.
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain("POST /payments"));
  picker.mockResolvedValueOnce(vscode.Uri.file(destination("evidence.json")));
  await ui.click("#export-evidence");
  const evidence = JSON.parse(await fs.readFile(destination("evidence.json"), "utf8"));
  expect(evidence.results).toEqual(expect.arrayContaining([
    expect.objectContaining({ node: expect.objectContaining({ title: "POST /payments", file: "checkout.page.ts", line: 2 }) }),
  ]));

  picker.mockResolvedValueOnce(vscode.Uri.file(destination("view.svg")));
  await ui.click("#export");
  await ui.click("#export-save");
  const svg = await fs.readFile(destination("view.svg"), "utf8");
  expect(svg).toContain("Pay by card");
  expect(svg).not.toContain("data-node");
  picker.mockResolvedValueOnce(vscode.Uri.file(destination("view.json")));
  await ui.click("#export");
  ui.find<HTMLInputElement>('input[value="view"]').checked = true;
  await ui.click("#export-save");
  const view = JSON.parse(await fs.readFile(destination("view.json"), "utf8"));
  expect(view).toMatchObject({ scope: "scenario-flow", nodes: expect.arrayContaining([
    expect.objectContaining({ title: "Pay by card" }),
  ]) });
  expect(view.nodes).not.toEqual(expect.arrayContaining([expect.objectContaining({ title: "Refund a payment" })]));

  picker.mockResolvedValueOnce(undefined);
  await h.send({ type: "export", format: "full" });
  expect(await fs.readdir(project)).not.toContain("framework-map-full.json");
  for (const unsafe of [vscode.Uri.parse("remote:/view.json"), uri("view.txt"), uri(".specwright/copy.json")]) {
    picker.mockResolvedValueOnce(unsafe);
    await h.send({ type: "export", format: "full" });
    expect(h.view().notice).toContain("outside .specwright");
  }
  picker.mockResolvedValueOnce(vscode.Uri.file(destination("view.json")));
  await h.send({ type: "export", format: "full" });
  expect(h.view().notice).toContain("Existing files are preserved.");
  expect(JSON.parse(await fs.readFile(destination("view.json"), "utf8"))).toEqual(view);

  picker.mockResolvedValueOnce(vscode.Uri.file(destination("full.json")));
  await h.send({ type: "export", format: "full" });
  const full = JSON.parse(await fs.readFile(destination("full.json"), "utf8"));
  expect(full).toMatchObject({ scope: "full", nodes: expect.arrayContaining([
    expect.objectContaining({ title: "Pay by card" }), expect.objectContaining({ title: "Refund a payment" }),
  ]) });
});

it("defers source navigation until the saved file and editor still match the map", async () => {
  const h = open();
  await h.send({ type: "ready" });
  const makeDocument = (isDirty: boolean, lineCount: number) => ({ isDirty, lineCount }) as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument")
    .mockResolvedValueOnce(makeDocument(true, 4)).mockResolvedValueOnce(makeDocument(false, 1));
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  for (const _reason of ["unsaved changes", "shortened document"]) {
    await h.send({ type: "source" });
    expect(h.view().notice).toContain("Source changed");
  }
  await fs.unlink(path.join(project, "pay.feature"));
  await h.send({ type: "source" });
  expect(h.view()).toMatchObject({ stale: true, diagram: { snippet: "" } });
  expect(openText).toHaveBeenCalledTimes(2);
  expect(showText).not.toHaveBeenCalled();
});

it("keeps scanning read-only when cache writes fail and lets the user clear the private copy", async () => {
  const h = open();
  await h.send({ type: "ready" });
  await h.send({ type: "cache", enabled: true });
  const [key] = state.keys();
  const cacheDir = path.dirname(path.join(storage, key!, graphPath));
  const lock = path.join(cacheDir, ".graph.lock");
  await fs.writeFile(lock, "cache is in use");
  await fs.writeFile(path.join(project, "pay.feature"), scenario("Pay after refresh"));
  await h.send({ type: "refresh" });
  expect(h.view()).toMatchObject({ stale: false, notice: "Map refreshed. Could not update the local cache.",
    diagram: { heading: "Pay after refresh" } });
  await h.send({ type: "cache", enabled: false });
  expect(h.view().notice).toContain(".graph.lock");
  expect(await fs.readFile(lock, "utf8")).toBe("cache is in use");
  await fs.unlink(lock);
  await h.send({ type: "cache", enabled: false });
  expect(h.view()).toMatchObject({ cached: false, notice: "Local cache cleared.", diagram: { heading: "Pay after refresh" } });
  expect(await fs.readdir(cacheDir)).toEqual([]);

  const unavailable = open(vscode.Uri.parse("remote:/storage"));
  await unavailable.send({ type: "ready" });
  await unavailable.send({ type: "cache", enabled: true });
  expect(unavailable.view()).toMatchObject({ cached: false, diagram: { heading: "Pay after refresh" },
    notice: expect.stringContaining("Could not update the local cache") });
});

it("requires a trusted local folder and keeps initial failures from exposing a partial map", async () => {
  const h = open();
  trusted = false;
  await h.send({ type: "ready" });
  expect(h.view()).toMatchObject({ notice: expect.stringContaining("trusted local workspace"), total: 0 });
  trusted = true;
  await h.send({ type: "search", filter: "nodes", page: 0, query: "checkout" });
  expect(h.messages.some(message => message.type === "results")).toBe(false);
  await h.send({ type: "saved" });
  await h.send({ type: "source" });
  expect(h.view().total).toBe(0);
  const feature = path.join(project, "pay.feature");
  await fs.writeFile(feature, Buffer.alloc(2 * 1024 * 1024 + 1, 88));
  await h.send({ type: "ready" });
  expect(h.view()).toMatchObject({ total: 0, notice: "Framework Map exceeds the source file or size limit." });
  await fs.writeFile(feature, scenario("Pay by card"));
  const configPath = path.join(project, "playwright.config.ts");
  await fs.rm(configPath);
  await fs.mkdir(configPath);
  await h.send({ type: "refresh" });
  expect(h.view()).toMatchObject({ total: 0, notice: "Framework Map could not read the root Playwright config." });
  await fs.rmdir(configPath);
  await fs.writeFile(path.join(project, "checkout.steps.ts"), "When('I pay', () => {}); const broken = ;");
  await h.send({ type: "refresh" });
  expect(h.view()).toMatchObject({ total: 0, notice: "Framework Map could not parse a step definition file." });
  hostWorkspace.workspaceFolders = undefined;
  const withoutRoot = open();
  await withoutRoot.host.__receive({ type: "export", format: "full", path: "untrusted.json" });
  expect(withoutRoot.messages).toEqual([]);
  await withoutRoot.send({ type: "ready" });
  expect(withoutRoot.view()).toMatchObject({ roots: [], index: -1, notice: expect.stringContaining("trusted local workspace") });
});

it("keeps a scan stale if discovery changes mid-flight and cancels when the panel closes", async () => {
  const h = open();
  await h.send({ type: "ready" });
  const find = vi.mocked(vscode.workspace.findFiles);
  let complete!: (files: vscode.Uri[]) => void;
  const discovery = new Promise<vscode.Uri[]>(resolve => {complete = resolve;});
  find.mockReturnValueOnce(discovery);
  const refresh = h.send({ type: "refresh" });
  expect(h.messages.at(-1)).toEqual({ type: "busy", busy: true });
  await h.send({ type: "ready" });
  expect(h.messages.at(-1)).toEqual({ type: "busy", busy: true });
  await h.send({ type: "root", index: 1 });
  await __fireFileWatcher("change", uri("pay.feature"));
  complete([uri("pay.feature")]);
  await refresh;
  expect(h.view()).toMatchObject({ stale: true, index: 0, diagram: { heading: "Pay by card", snippet: "" } });
  expect(h.messages.at(-1)).toEqual({ type: "busy", busy: false });

  let canceled!: () => void;
  const cancellation = new Promise<void>(resolve => {canceled = resolve;});
  const cancellationObserved = vi.fn(() => canceled());
  find.mockImplementationOnce(async (_include, _exclude, _limit, token) => {
    token?.onCancellationRequested(cancellationObserved);
    await cancellation;
    return [];
  });
  const interrupted = h.send({ type: "refresh" });
  const messageCount = h.messages.length;
  expect(cancellationObserved).not.toHaveBeenCalled();
  h.panel.dispose();
  expect(cancellationObserved).toHaveBeenCalledOnce();
  await interrupted;
  expect(h.messages.length).toBe(messageCount);
});

it("navigates the rendered map and paged suggestions by key, distinguishing missing and ambiguous steps", async () => {
  await fs.writeFile(path.join(project, "pay.feature"), [
    "Feature: Checkout", "Scenario: Pay by card", "  When I pay", "  Then a receipt appears",
    "  And review the payment",
    ...Array.from({ length: 25 }, (_, index) => `  And check item ${index + 1}`),
  ].join("\n"));
  await fs.writeFile(path.join(project, "review.steps.ts"),
    Array.from({ length: 27 }, () => "Then('review the payment', () => {});").join("\n"));
  const h = open();
  const ui = await mount(h.host);
  const focused = () => ui.window.document.activeElement;
  const key = async (selector: string, value: string) => {
    const target = ui.find(selector);
    target.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
    await ui.settle();
  };
  await ui.click("#toggle");
  expect(ui.find("#board").classList.contains("collapsed")).toBe(true);
  await ui.click("#in");
  expect(ui.find("#fit").textContent).toMatch(/^\d+%$/);
  await ui.click("#out");
  await ui.click("#fit");
  expect(ui.find("#fit").textContent).toBe("Fit");

  const missing = '#canvas [data-node="step:pay.feature:2:4"]';
  ui.find(missing).focus();
  await key(missing, " ");
  expect(ui.find("#related h3").textContent).toBe("Missing definition");
  expect(ui.find("#board").classList.contains("collapsed")).toBe(false);
  expect(focused()?.getAttribute("data-node")).toBe("step:pay.feature:2:4");
  await key('#canvas [data-node="step:pay.feature:2:3"]', "Enter");
  expect(ui.find("#related h3").textContent).toBe("Step definition");
  await key('#canvas [data-node="step:pay.feature:2:5"]', "Enter");
  expect(ui.find("#related h3").textContent).toBe("Ambiguous · matching definitions");
  expect(ui.find("#all-related").hidden).toBe(false);
  await ui.click("#all-related");
  expect(ui.find("#picker-title").textContent).toBe("Connections");
  expect(ui.find("#page").textContent).toBe("27 matches · Page 1 of 2");
  await ui.click("#next");
  expect(ui.find("#page").textContent).toBe("27 matches · Page 2 of 2");
  await ui.click("#prev");
  ui.find("#query").focus();
  await key("#query", "ArrowUp");
  expect(focused()?.id).toBe("query");
  await key("#query", "ArrowDown");
  expect(focused()?.textContent).toContain("review.steps.ts:1");
  await key("#results button:first-child", "ArrowDown");
  expect(focused()?.textContent).toContain("review.steps.ts:2");
  await key("#results button:nth-child(2)", "ArrowUp");
  await key("#results button:first-child", "ArrowUp");
  expect(focused()?.id).toBe("query");
  ui.find("#picker-close").focus();
  await key("#picker-close", "ArrowDown");
  expect(focused()?.id).toBe("picker-close");
  await ui.click("#picker-close");

  await ui.click("#all-steps");
  expect(ui.find("#picker-title").textContent).toBe("Scenario steps");
  await ui.click("#last");
  expect(ui.find("#results").textContent).toContain("check item 25");
  await ui.click("#first");
  expect(ui.find("#results").textContent).toContain("When I pay");
  await ui.click("#picker-close");

  await ui.click("#find");
  await ui.click("#evidence");
  const search = ui.find<HTMLInputElement>("#query");
  search.value = "review the payment";
  search.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#search-summary").textContent).toContain("Ambiguous links were skipped."));
  expect(ui.find("#results").textContent).toContain("Ambiguous step");
  search.value = "reconciling currencies invoice";
  search.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toBe("No matches."));
  await key("#query", "Enter");
  expect(ui.find<HTMLDialogElement>("#picker").open).toBe(true);
  await ui.click("#picker-close");
  await __fireFileWatcher("change", uri("pay.feature"));
  expect(ui.find("#banner").textContent).toContain("Map out of date");
  expect(ui.find("#source").disabled).toBe(true);
});

it("renders the discovered scenarios and setup with over-limit scratch copies", async () => {
  const scratch = path.join(project, ".vscode-test");
  const worktrees = path.join(project, "packages", ".claude", "worktrees");
  const authoring = path.dirname(worktrees);
  const generated = path.join(project, ".features-gen");
  await Promise.all([scratch, worktrees, generated].map(dir => fs.mkdir(dir, { recursive: true })));
  const hook = "import { createBdd } from 'playwright-bdd';\nconst { Before } = createBdd();\nBefore({ name: 'Checkout audit' }, () => {});";
  await Promise.all([
    fs.writeFile(path.join(project, "playwright.config.ts"), configSource("['**/*.steps.ts', '**/*.setup.ts']")),
    fs.writeFile(path.join(authoring, "archive.feature"), scenario("Archive a payment")),
    fs.writeFile(path.join(authoring, "checkout.setup.ts"), hook),
    fs.writeFile(path.join(generated, "checkout.setup.ts"), hook),
    ...[scratch, worktrees].flatMap(dir => [
      fs.writeFile(path.join(dir, "shadow.feature"), scenario("Shadow checkout")),
      fs.writeFile(path.join(dir, "shadow.steps.ts"), hook),
    ]),
  ]);
  vi.mocked(vscode.workspace.findFiles).mockImplementation(async (include, exclude, maxResults) => {
    if (typeof include === "string" || (exclude && typeof exclude !== "string")) {
      throw new Error("Expected a workspace-relative include and a string exclude.");
    }
    const cwd = include.baseUri.fsPath;
    const files = await glob(include.pattern, { cwd, dot: true, nodir: true, ...(exclude && { ignore: exclude }) });
    // Expand each matching shadow file before applying the search cap.
    const hits = files.flatMap(file => path.basename(file).startsWith("shadow.")
      ? Array.from({ length: sourceFileLimit + 1 }, (_, index) => path.join(cwd, path.dirname(file), `${index}-${path.basename(file)}`))
      : [path.join(cwd, file)]);
    return hits.sort().slice(0, maxResults).map(file => vscode.Uri.file(file));
  });

  const h = open();
  const ui = await mount(h.host);
  expect(ui.find("#counts").textContent).toContain("3 scenarios and examples");
  await ui.click("#example");
  expect(ui.find("#results").textContent).toContain("Archive a paymentScenario · packages/.claude/archive.feature:2");
  expect(ui.find("#results").textContent).toContain("Refund a paymentScenario · refund.feature:2");
  await ui.click('#results button[data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#steps").textContent).toContain("When I paycheckout.steps.ts:2");
  expect(ui.find("#setup").textContent).toContain("Before Checkout auditpackages/.claude/checkout.setup.ts:3");
  expect(ui.find("#setup").textContent).toContain("Hooks not read.features-gen/checkout.setup.ts:1");
  expect(ui.find("#setup").textContent).not.toMatch(/\.vscode-test|\.claude\/worktrees/);

  await fs.rename(scratch, path.join(project, "source-features"));
  await ui.click("#refresh");
  expect(ui.find("#notice").textContent).toBe("Framework Map exceeds the limit of 30,000 source files. Narrow playwrightBddRunner.testFilePattern in Workspace settings.");
  expect(ui.find("#banner").textContent).toContain("Map out of date");
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#source").disabled).toBe(true);
});

it("drops files outside the chosen root and rejects incomplete discovery at the file limit", async () => {
  const h = open();
  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockResolvedValueOnce([vscode.Uri.parse("remote:/pay.feature"),
    vscode.Uri.file(path.join(sibling, "return.feature")), uri("checkout.page.ts"), uri("pay.feature")]);
  await h.send({ type: "ready" });
  expect(h.view()).toMatchObject({ total: 1, diagram: { heading: "Pay by card" } });
  await fs.symlink(sibling, path.join(project, "alias"), "junction");
  find.mockResolvedValueOnce([uri("pay.feature"), uri("alias/return.feature")]);
  await h.send({ type: "refresh" });
  expect(h.view()).toMatchObject({ total: 1, stale: true, notice: expect.stringContaining("Could not finish") });
  expect(h.view().diagram?.heading).toBe("Pay by card");
  find.mockResolvedValueOnce(Array.from({ length: sourceFileLimit + 1 }, (_, index) => uri(`file-${index}.feature`)));
  await h.send({ type: "refresh" });
  expect(h.view().notice).toContain("limit of 30,000 source files");
  find.mockResolvedValueOnce([uri("pay.feature")])
    .mockResolvedValueOnce(Array.from({ length: sourceFileLimit }, (_, index) => uri(`file-${index}.steps.ts`)));
  await h.send({ type: "refresh" });
  expect(h.view()).toMatchObject({ total: 1, stale: true, notice: expect.stringContaining("playwrightBddRunner.stepDefinitionPaths") });
});

it("shows how to fix over-limit step exclusions and refresh the map", async () => {
  await fs.rm(path.join(project, "refund.feature"));
  const excludes = Array.from({ length: 64 }, (_, index) => `**/reports-${index}/**`);
  const workspaceConfig = vscode.workspace.getConfiguration("playwrightBddRunner");
  vi.spyOn(workspaceConfig, "get").mockImplementation((key, fallback) =>
    key === "stepDefinitionExcludePaths" ? excludes : fallback);

  const h = open();
  const ui = await mount(h.host);
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#steps").textContent).toContain("When I paycheckout.steps.ts:2");

  excludes.push("**/more-reports/**");
  await ui.click("#refresh");
  const { textContent: notice } = ui.find("#notice");
  expect(notice).toContain("playwrightBddRunner.stepDefinitionPaths");
  expect(notice).toContain("playwrightBddRunner.stepDefinitionExcludePaths");
  expect(notice).toContain("Use up to 64 globs per setting and 2,048 characters per glob.");
  expect(notice).not.toContain("testFilePattern");
  expect(ui.find("#source").disabled).toBe(true);

  excludes.pop();
  await ui.click("#refresh");
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#steps").textContent).toContain("When I paycheckout.steps.ts:2");
  expect(ui.find("#source").disabled).toBe(false);
});

function featurePadding(maxCount: number) {
  const padding = Array.from({ length: maxCount }, (_, index) => uri(`padding-${index}.feature`));
  const paddingPaths = new Set(padding.map(({ fsPath }) => fsPath));
  const paddingFeature = "Feature: File limit padding\n";
  const text = Buffer.from(paddingFeature);
  const parsedPadding = FeatureParser.create().parseFeatureContent(paddingFeature);
  const { parseFeatureContent } = FeatureParser.prototype;
  vi.spyOn(FeatureParser.prototype, "parseFeatureContent").mockImplementation(function (this: FeatureParser, content, options) {
    return content === paddingFeature ? parsedPadding : parseFeatureContent.call(this, content, options);
  });
  const { captureDefectFile, readDefectFile } = evidence;
  vi.spyOn(evidence, "captureDefectFile").mockImplementation(async (...args) => {
    const [file, root] = args;
    return paddingPaths.has(file) ? { id: file, file, root, version: "padding", size: text.length } : captureDefectFile(...args);
  });
  vi.spyOn(evidence, "readDefectFile").mockImplementation(async (...args) =>
    paddingPaths.has(args[0].file) ? text : readDefectFile(...args));
  return (count: number) => [...padding.slice(0, count), uri("pay.feature")];
}

it("counts a present Playwright config at the file limit and keeps optional setup as a gap", async () => {
  const configFile = path.join(project, "playwright.config.ts");
  await fs.writeFile(configFile, `${configSource("['checkout.steps.ts', 'checkout.setup.ts']")}
export { createBdd as createCheckoutBdd } from 'playwright-bdd';`);
  await fs.writeFile(path.join(project, "checkout.steps.ts"), [
    "import { createCheckoutBdd } from './playwright.config';",
    "const { When } = createCheckoutBdd();",
    "When('I pay', () => {});",
  ].join("\n"));
  await fs.writeFile(path.join(project, "checkout.setup.ts"),
    "import { createBdd } from 'playwright-bdd';\nconst { Before } = createBdd();\nBefore(() => {});");

  const paddedFeatures = featurePadding(sourceFileLimit - 2);
  let paddingCount = sourceFileLimit - 3;
  const find = vi.mocked(vscode.workspace.findFiles);
  const defaultFind = find.getMockImplementation()!;
  find.mockImplementation(async (include, ...args) => {
    if (typeof include !== "string" && include.pattern === featurePattern) {return paddedFeatures(paddingCount);}
    if (typeof include !== "string" && include.pattern === "checkout.setup.ts") {return [uri("checkout.setup.ts")];}
    return defaultFind(include, ...args);
  });

  const h = open();
  const ui = await mount(h.host);
  expect(ui.find("#heading").textContent, ui.find("#notice").textContent ?? undefined).toBe("Pay by card");
  expect(ui.find("#steps").textContent).toContain("When I paycheckout.steps.ts:3");
  expect(ui.find("#setup").textContent).toContain("Hooks not readcheckout.setup.ts:1");
  expect(ui.find("#source").disabled).toBe(false);

  paddingCount++;
  await ui.click("#refresh");
  expect(ui.find("#notice").textContent).toContain("Framework Map exceeds the limit of 30,000 source files.");
  expect(ui.find("#source").disabled).toBe(true);

  await fs.rm(configFile);
  await ui.click("#refresh");
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#setup").textContent).toContain("Hooks not readplaywright.config.ts:1");
  expect(ui.find("#source").disabled).toBe(false);
});

it("stops the scan when a required shared factory exceeds a file or size limit", async () => {
  const factoryFile = path.join(project, "member.ts");
  await Promise.all([
    fs.rm(path.join(project, "playwright.config.ts")),
    fs.writeFile(factoryFile, "export { createBdd as memberBdd } from 'playwright-bdd';"),
    fs.writeFile(path.join(project, "pay.feature"), [
      "Feature: Checkout",
      "  @gold", "  Scenario: Pay with Gold", "    When I pay",
      "  @silver", "  Scenario: Pay with Silver", "    When I pay",
    ].join("\n")),
    fs.writeFile(path.join(project, "checkout.steps.ts"), [
      "import { memberBdd } from './member';",
      "const { When } = memberBdd(undefined, { tags: '@gold' });",
      "When('I pay', () => {});",
    ].join("\n")),
  ]);
  const paddedFeatures = featurePadding(sourceFileLimit - 2);
  let paddingCount = sourceFileLimit - 3;
  const find = vi.mocked(vscode.workspace.findFiles);
  const defaultFind = find.getMockImplementation()!;
  find.mockImplementation(async (include, ...args) => typeof include !== "string" && include.pattern === featurePattern
    ? paddedFeatures(paddingCount) : defaultFind(include, ...args));

  const h = open();
  const ui = await mount(h.host);
  expect(ui.find("#heading").textContent).toBe("Pay with Gold");
  expect(ui.find("#steps").textContent).toContain("When I paycheckout.steps.ts:3");
  await ui.click("#example");
  await ui.click('#results button[data-node="scenario:pay.feature:6"]');
  expect(ui.find("#heading").textContent).toBe("Pay with Silver");
  expect(ui.find("#steps").textContent).toContain("When I payMissing definition");

  paddingCount++;
  await ui.click("#refresh");
  expect(ui.find("#notice").textContent).toContain("Framework Map exceeds the limit of 30,000 source files.");
  expect(ui.find("#steps").textContent).toContain("When I payMissing definition");
  expect(ui.find("#source").disabled).toBe(true);

  paddingCount = 0;
  for (const [size, reason] of [
    [1024 * 1024 + 1, "Framework Map exceeds the code inspection limit."],
    [2 * 1024 * 1024 + 1, "Framework Map exceeds the source file or size limit."],
    [5 * 1024 * 1024 + 1, "Framework Map could not read a shared step factory."],
  ] as const) {
    await fs.truncate(factoryFile, size);
    await ui.click("#refresh");
    expect(ui.find("#notice").textContent).toContain(reason);
    expect(ui.find("#source").disabled).toBe(true);
  }
});

it("keeps unrelated steps mapped when an optional hook factory exceeds the inspection budget", async () => {
  await setupFiles({
    "checkout.steps.ts": [
      "import { scoped } from './hook-wrapper.ts';",
      "const { Before } = scoped();",
      "Before(() => {});",
      "Given('I pay', () => {});",
    ].join("\n"),
    "hook-wrapper.ts": "export { createBdd as scoped } from 'playwright-bdd';".padEnd(1024 * 1024 + 1),
  });

  const h = open();
  const ui = await mount(h.host);
  expect(ui.find("#heading").textContent, ui.find("#notice").textContent ?? undefined).toBe("Card audit");
  expect(ui.find("#steps").textContent).toContain("Given I paycheckout.steps.ts:4");
  expect(ui.find("#setup").textContent).toContain("Hooks not read");
  expect(ui.find("#source").disabled).toBe(false);
});

it("renders an empty local project with storage controls unable to publish an empty graph", async () => {
  const h = open();
  await fs.unlink(path.join(project, "pay.feature"));
  await fs.unlink(path.join(project, "refund.feature"));
  const ui = await mount(h.host);
  expect(ui.find("#empty").hidden).toBe(false);
  expect(ui.find("#board").hidden).toBe(true);
  await ui.click("#storage-open");
  expect(ui.find("#save").disabled).toBe(true);
  await h.send({ type: "save", replace: false });
  await expect(fs.stat(path.join(project, graphPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("marks the map stale when the workspace itself sits under an excluded directory name", async () => {
  const nested = path.join(directory, "test-results", "shop");
  await fs.mkdir(path.dirname(nested));
  await fs.rename(project, nested);
  hostWorkspace.workspaceFolders = [folder(nested, 0)];
  const h = open();
  await h.send({ type: "ready" });
  await __fireFileWatcher("change", vscode.Uri.file(path.join(nested, "test-results", "copy.feature")));
  expect(h.view().stale).toBe(false);
  await __fireFileWatcher("change", vscode.Uri.file(path.join(nested, "pay.feature")));
  expect(h.view().stale).toBe(true);
});

it("cancels a pending export if files change while destination selection is open", async () => {
  const h = open();
  await h.send({ type: "ready" });
  let choose!: (uri: vscode.Uri) => void;
  const destination = new Promise<vscode.Uri>(resolve => {choose = resolve;});
  vi.spyOn(vscode.window, "showSaveDialog").mockReturnValue(destination);
  const pending = h.send({ type: "export", format: "full" });
  await __fireFileWatcher("change", uri("pay.feature"));
  const path = vscode.Uri.joinPath(uri(""), "export.json");
  choose(path);
  await pending;
  expect(h.view()).toMatchObject({ stale: true, notice: expect.stringContaining("choose a new export file") });
  await expect(fs.stat(path.fsPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves the last local map unavailable when the retained copy was removed and refresh fails", async () => {
  const original = open();
  await original.send({ type: "ready" });
  await original.send({ type: "cache", enabled: true });
  original.panel.dispose();
  const [key] = state.keys();
  await fs.unlink(path.join(storage, key!, graphPath));
  await fs.writeFile(path.join(project, "pay.feature"), "invalid feature");
  const recreated = open();
  await recreated.send({ type: "ready" });
  expect(recreated.view()).toMatchObject({ cached: true, total: 0, notice: expect.stringContaining("Could not finish") });
  expect(recreated.view()).not.toHaveProperty("diagram");
});
