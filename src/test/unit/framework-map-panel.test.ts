import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { glob } from "glob";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../../core/extension-config";
import { WorkspaceTrust } from "../../core/workspace-trust";
import * as evidence from "../../defects/defect-evidence";
import { frameworkSourceInspector } from "../../framework-map/calls";
import { FeatureIndex, parseFeatures } from "../../framework-map/feature-index";
import { discoveredScenarios, focusUnavailable } from "../../framework-map/focus";
import { matchFrameworkGraph, matchSetupSources } from "../../framework-map/graph";
import { FrameworkMapPanel } from "../../framework-map/panel";
import { SECRET_HEADER } from "../../framework-map/presentation";
import { scanFramework } from "../../framework-map/scan";
import { graphPath, maxGraphBytes } from "../../framework-map/storage";
import type { GraphJob } from "../../framework-map/worker-client";
import { analyzeImpact, bindImpactGraph, rankImpact, reviewCallers } from "../../impact-analysis/index";
import { FeatureParser } from "../../parsers/feature-parser";
import { sourceFileVersion } from "../../traceability/file-version";
import { Logger } from "../../utils/logger";
import type { LivePlaywrightGraph, MapAction, MapGraph, MapMessage, MapNode } from "../../webview/framework-map-protocol";
import { __fireFileWatcher, __resetFileWatchers, window as hostWindow, workspace as hostWorkspace } from "../__mocks__/vscode";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";
import { FakeTestController } from "./helpers/fake-test-controller";

// Use the bundled worker for the focused setup regression. Other panel tests build the graph in-process.
vi.mock(import("../../framework-map/worker-client"), async (original) => {
  const client = await original();
  return {
    ...client,
    graphInWorker: async (job: GraphJob, signal: AbortSignal) => {
      if (matchingWorker) {return client.graphInWorker(job, signal, matchingWorker);}
      signal.throwIfAborted();
      return matchFrameworkGraph(job.root, job.scenarios, job.definitions, { matchKeywords: job.matchKeywords, ...(job.hooks && { hooks: job.hooks }) });
    },
    setupSourcesInWorker: async (job: GraphJob, signal: AbortSignal) => {
      if (matchingWorker) {return client.setupSourcesInWorker(job, signal, matchingWorker);}
      signal.throwIfAborted();
      return matchSetupSources(job.root, job.scenarios, job.definitions, { matchKeywords: job.matchKeywords, ...(job.hooks && { hooks: job.hooks }) });
    },
  };
});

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
let matchingWorker: string | undefined;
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
  matchingWorker = undefined;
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

function mockSavedDocuments() {
  return vi.spyOn(vscode.workspace, "openTextDocument").mockImplementation(async (file) => {
    const resource = file as vscode.Uri;
    const text = (await fs.readFile(resource.fsPath, "utf8")).replace(/^\uFEFF/, "");
    return { uri: resource, isDirty: false, lineCount: text.split("\n").length, getText: () => text,
      positionAt(offset: number) {
        const lines = text.slice(0, offset).split("\n");
        return new vscode.Position(lines.length - 1, lines.at(-1)!.length);
      },
    } as vscode.TextDocument;
  });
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
  expect(result.graph.nodes.filter(({ type }) => type === "Fixture")).toHaveLength(512);
  expect(result.graph.nodes.filter(({ title }) => title === "auto0 (auto)")).toHaveLength(1);
  expect(result.graph.nodes.some(({ title }) => title === "POST /different")).toBe(false);
  expect(reviewAudit(result, result)).toMatchObject({ status: "complete", current: [{ caller: { title: "Card audit" } }] });
});

it.each([
  ["its auto suffix", ["auto"], "GET /tower"],
  ["its name", ["tower"], "GET /[redacted]"],
  ["too many values to check", Array.from({ length: 1025 }, (_, index) => `protected-${index}`), "[redacted]"],
])("ranks automatic fixture callers when a separate feature protects %s", async (_kind, values, route) => {
  await useMatchingWorker();
  const file = "flight.steps.ts";
  const after = [
    "import { createBdd, test as base } from 'playwright-bdd';",
    "const test = base.extend({",
    "  tower: [async ({ request }, use) => { await request.get('/tower'); await use(true); }, { auto: true }],",
    "});",
    "const { Given } = createBdd(test);",
    "Given('I board', () => {});",
    "Given('I depart', () => {});",
  ].join("\n");
  await setupFiles({
    [file]: after,
    "pay.feature": ["Feature: Flight", "  Scenario: Board", "    Given I board", "  Scenario: Depart", "    Given I depart"].join("\n"),
    "credentials.feature": ["Feature: Accounts", "  Scenario Outline: Sign in", "    Given I sign in", "    Examples:",
      "      | password |", ...values.map(value => `      | ${value} |`)].join("\n"),
  });
  const bound = await scanRevision("b");
  const { candidates, changed } = rankImpact(bound, { changes: [{ file, before: after.replace("/tower", "/old"), after }] });
  expect(candidates.map(({ node, mapped, path }) => [node.title, mapped, path?.map(site => site.id)])).toEqual([
    ["Board", true, ["scenario:pay.feature:2", `fixture:${file}:3:2`]],
    ["Depart", true, ["scenario:pay.feature:4", `fixture:${file}:3:2`]],
  ]);
  expect(changed).toMatchObject([{ type: "Fixture", title: "tower (auto)", file, line: 3 }]);
  expect(bound.graph.nodes.find(node => node.type === "API request")).toMatchObject({ title: route, file, line: 3 });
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
    status: "incomplete", reasons: ["unresolved-before-calls", "unresolved-after-calls"], current: [{ caller: { title: "Card audit" }, path: [
      "scenario:pay.feature:3", "step:pay.feature:3:4", "definition:checkout.steps.ts:5", "handler:support/pay.ts:1:13",
      expect.stringMatching(/^fixture:support\/fixtures\.ts:5:/), target.id,
    ] }],
  });
  expect(after.graph.nodes.filter(node => node.type === "Fixture").map(({ title, callGaps }) => [title, callGaps])).toEqual([
    ["cart (possible)", undefined], ["api (possible)", undefined],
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
      "Given('I pay', ({ seed, following }) => {});",
    ].join("\n"),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "const first = base.extend({ seed: async ({request}, use) => { await request.get('/first'); await use(true); } }); export const test = first.extend({ following: async ({request}, use) => { await request.get('/second'); await use(true); } });",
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
    assignment(12, "Before @checkout", unread),
    assignment(4, "ready (auto, possible)"),
    assignment(5, "42 (auto)", unread),
    assignment(6, "region (auto)", unread),
  ]);
  expect(linkedSetup(graph, "Before @checkout")).toEqual([
    assignment(3, "audit (possible)"), assignment(4, "ready (auto, possible)"),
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

function open(storageUri = vscode.Uri.file(storage), discover?: ConstructorParameters<typeof FrameworkMapPanel>[4],
  loadTests?: ConstructorParameters<typeof FrameworkMapPanel>[5], logger?: ConstructorParameters<typeof FrameworkMapPanel>[6],
  parser = FeatureParser.create(), panelConfig = config) {
  const workspaceState = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: string | undefined) => {
      if (value === undefined) {state.delete(key);}
      else {state.set(key, value);}
    },
  };
  const extensionUri = vscode.Uri.file(directory);
  const panel = new FrameworkMapPanel({ extensionUri, storageUri, workspaceState } as unknown as vscode.ExtensionContext,
    panelConfig, parser, trust, discover, loadTests, logger);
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

async function scanSavedPlaywrightTests() {
  const ui = await mount(open().host);
  await ui.click("#paths-open");
  const mode = ui.find<HTMLSelectElement>("#paths-source");
  mode.value = "playwright";
  mode.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  return ui;
}

const cartSteps = (base: string, route: string, step: string, call: string) => [
  "import { createBdd } from 'playwright-bdd';",
  `import { test as base } from '${base}';`,
  "import { Checkout } from './checkout';", "export const test = base.extend({",
  "  cart: async ({ request }, use) => {",
  `    await request.get('/${route}');`, "    await use(new Checkout(request));",
  "  },", "});", "const { When } = createBdd(test);", `When('I ${step}', async ({ cart }) => cart.${call}());`,
].join("\n");
const cartFeature = (feature: string, ...scenarios: [string, string][]) =>
  [`Feature: ${feature}`, ...scenarios.flatMap(([title, step]) => [`  Scenario: ${title}`, `    When I ${step}`])].join("\n");
const checkoutClass = [
  "export class Checkout {", "  constructor(private readonly request: any) {}",
  "  pay() { return this.request.post('/payments'); }", "  cancel() { return this.request.delete('/payments'); }", "}",
].join("\n");

async function selectMapNode(ui: Awaited<ReturnType<typeof mount>>, title: string) {
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = title;
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results button")?.textContent ?? "").toContain(title));
  await ui.click("#results button");
}

async function selectMapRow(ui: Awaited<ReturnType<typeof mount>>, section: string, title: string) {
  const row = [...ui.find(section).querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === title);
  expect(row, `Expected ${title} in ${section}`).toBeDefined();
  await ui.click(`${section} [data-node="${row!.dataset["node"]}"]`);
  expect(ui.find("#title").textContent).toBe(title);
}

async function selectMapTest(ui: Awaited<ReturnType<typeof mount>>, title: string) {
  await ui.click("#example");
  await selectMapRow(ui, "#results", title);
}

function mapSourceExpectation(ui: Awaited<ReturnType<typeof mount>>) {
  const openSource = mockSavedDocuments();
  const opened = vi.spyOn(vscode.window, "showTextDocument");
  return async (file: string, start: [number, number], end: [number, number]) => {
    await ui.click("#source");
    const expectedUri = expect.objectContaining({ fsPath: uri(file).fsPath });
    expect(openSource).toHaveBeenLastCalledWith(expectedUri);
    expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ uri: expectedUri }),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: new vscode.Range(...start, ...end) });
  };
}

it.each([
  ["independent", ["Return"]], ["derived", ["Sale", "Return"]], ["shared", ["Sale", "Combo sale", "Combo return"]],
])("shows the fixture's callers through Used by with %s feature bindings", async (layout, callers) => {
  await setupFiles({
    "playwright.config.ts": configSource("'**/*.steps.ts'"),
    "checkout.steps.ts": "",
    "refund.feature": layout === "independent" ? cartFeature("Returns", ["Return", "refund"]) : "Feature: Unused",
    "pay.feature": layout === "derived" ? cartFeature("Payments", ["Sale", "pay"], ["Return", "refund"])
      : cartFeature("Payments", ["Sale", "pay"]),
    ...(layout === "shared" && { "combo.feature": cartFeature("Combo", ["Combo sale", "pay"], ["Combo return", "refund"]) }),
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": cartSteps(layout === "independent" ? "playwright-bdd" : "./pay.steps", "refund", "refund", "cancel"),
    "checkout.ts": checkoutClass,
  });
  const paths = ["pay.feature", ...(layout === "independent" ? ["refund.feature"] : layout === "shared" ? ["combo.feature"] : [])];
  const h = open(undefined, await discovered(...paths.map(file => uri(file).fsPath)));
  const ui = await mount(h.host);
  await ui.click("#scan");
  await selectMapNode(ui, "GET /refund");
  await ui.click("#usage");
  expect(ui.find("#heading").textContent).toBe("Used by · GET /refund");
  await ui.click("#all-usage");
  const rows = [...ui.find("#results").querySelectorAll("button")];
  expect(rows.map(row => row.textContent?.replace(/Scenario · .*$/, "")).sort()).toEqual([...callers].sort());
  await ui.click("#picker-close");
  const flow = ui.find("#canvas").textContent;
  expect(flow).toContain(layout === "shared" ? "cart (possible)" : "cart");
  if (layout !== "shared") {expect(flow).not.toContain("cart (possible)");}
  if (layout === "derived") {expect(flow).not.toContain("GET /pay");}
});

it("follows fixture-provided methods through the bundled map and separates their consumers", async () => {
  await setupFiles({
    "playwright.config.ts": configSource("'**/*.steps.ts'"),
    "checkout.steps.ts": "", "refund.feature": "Feature: Unused",
    "pay.feature": cartFeature("Payment", ["Sale", "pay"], ["Cancellation", "cancel"]),
    "pay.steps.ts": `${cartSteps("playwright-bdd", "pay", "pay", "pay")}\nWhen('I cancel', async ({ cart: basket }) => basket.cancel());`,
    "checkout.ts": checkoutClass,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(ui.find("#canvas").textContent).toContain("Checkout.pay");
  expect(ui.find("#canvas").textContent).toContain("POST /payments");
  expect(ui.find("#canvas").textContent).not.toMatch(/Checkout.cancel|DELETE \/payments/);
  await selectMapNode(ui, "Checkout.pay");
  expect(ui.find("#source").textContent).toBe("checkout.ts:3");
  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("POST /payments");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Sale");
  expect(ui.find("#canvas").textContent).not.toContain("Cancellation");
  await selectMapNode(ui, "Checkout.cancel");
  expect(ui.find("#source").textContent).toBe("checkout.ts:4");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Cancellation");
  expect(ui.find("#canvas").textContent).not.toContain("Sale");
});

it("keeps named fixture bindings from a focused scenario's sibling without importing its scenario or step", async () => {
  await useMatchingWorker();
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"], ["Return", "refund"]),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": cartSteps("./pay.steps", "refund", "refund", "cancel"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  const flow = ui.find("#canvas").textContent;
  expect(flow).toContain("GET /refund");
  expect(flow).toContain("Checkout.pay");
  expect(flow).not.toMatch(/Return|When I refund|Checkout.cancel|GET \/pay\b/);
});

it.each([
  ["@skip", "  @skip\n  Scenario: Return\n    When I refund"],
  ["inherited @fixme", "  @fixme\n  Rule: Returns\n    Scenario: Return\n      When I refund"],
])("keeps fixture candidates in full and focused maps when a sibling has %s", async (_tag, skipped) => {
  await useMatchingWorker();
  await setupFiles({
    "pay.feature": `${cartFeature("Payments", ["Sale", "pay"])}\n${skipped}`,
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": cartSteps("./pay.steps", "refund", "refund", "cancel"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  const inspectSale = () => {
    expect(ui.find("#heading").textContent).toBe("Sale");
    expect(ui.find("#canvas").textContent).toContain("GET /pay");
    expect(ui.find("#canvas").textContent).toContain("cart (possible)");
  };
  await ui.click("#scan");
  inspectSale();
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  inspectSale();
  expect(ui.find("#canvas").textContent).not.toMatch(/Return|When I refund/);
});

it.each([["Before", "/refund", "/pay"], ["BeforeStep", "/pay", "/refund"]])(
  "shows %s while applying its effect on the feature's test instance", async (hook, active, inactive) => {
    await setupFiles({
      "pay.feature": cartFeature("Payments", ["Sale", "pay"]),
      "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
      "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
      "refund.steps.ts": cartSteps("./pay.steps", "refund", "refund", "cancel")
        .replace("{ When }", `{ ${hook} }`).replace("When('I refund', async ({ cart }) => cart.cancel());", `${hook}(async ({}) => {});`),
    });
    const h = open(undefined, await discovered(uri("pay.feature").fsPath));
    const ui = await mount(h.host);
    await ui.click("#scan");
    expect(ui.find("#setup").textContent).toContain(hook);
    expect(ui.find("#canvas").textContent).toContain(`GET ${active}`);
    expect(ui.find("#canvas").textContent).not.toContain(`GET ${inactive}`);
  },
);

it.each(["step", "hook"])("keeps fixture candidates when a configured %s has dynamic tags", async (kind) => {
  const tagged = cartSteps("./pay.steps", "refund", "pay", "cancel");
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": `const tags = '@refund';\n${kind === "step" ? tagged.replace("'I pay',", "'I pay', { tags },")
      : tagged.replace("{ When }", "{ Before }").replace("When('I pay', async ({ cart }) => cart.cancel());", "Before({ tags }, async ({}) => {});")}`,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain("GET /pay");
  expect(ui.find("#canvas").textContent).toContain("GET /refund");
  expect(ui.find("#canvas").textContent).toContain("cart (possible)");
});

it.each([
  ["a configured tagged step", true], ["a configured support file with no steps", false],
])("keeps accurate fixture evidence after Scan paths omits %s", async (_layout, hasStep) => {
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]).replace("  Scenario:", "  @refund\n  Scenario:"),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": hasStep ? cartSteps("./pay.steps", "refund", "pay", "cancel").replace("'I pay',", "'I pay', { tags: '@refund' },")
      : "export const refundSettings = { currency: 'USD' };",
  });
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "stepDefinitionPaths" ? ["pay.steps.ts", "refund.steps.ts"] : fallback);
  const find = vi.mocked(vscode.workspace.findFiles).getMockImplementation()!;
  vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (glob, ...args) => {
    if (typeof glob !== "string" && /^\w+\.steps\.ts$/.test(glob.pattern)) {return [uri(glob.pattern)];}
    return find(glob, ...args);
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain(hasStep ? "GET /refund" : "GET /pay");
  expect(ui.find("#canvas").textContent).not.toContain(hasStep ? "GET /pay" : "GET /refund");
  await ui.click("#paths-open");
  await ui.click('#step-paths input[value="refund.steps.ts"]');
  await ui.click("#paths-scan");
  expect(h.view().scope).toBe("paths");
  expect(ui.find("#canvas").textContent).toContain("GET /pay");
  if (hasStep) {
    expect(ui.find("#canvas").textContent).toContain("GET /refund");
    expect(ui.find("#canvas").textContent).toContain("cart (possible)");
  } else {
    expect(ui.find("#canvas").textContent).not.toMatch(/GET \/refund|cart \(possible\)/);
  }
});

it.each([
  ["Checkout", ""], ["ShopCheckout", ""], ["Subject", "const Subject = Checkout; "],
])("rejects a constructor prototype override through %s and keeps the sibling method", async (name, alias) => {
  const source = cartSteps("playwright-bdd", "pay", "pay", "pay")
    .replace("{ Checkout }", "{ Checkout, Checkout as ShopCheckout }")
    .replace("cart.pay()", `{ ${alias}${name}.prototype.pay = ${name}.prototype.cancel; await cart.pay(); }`);
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"], ["Return", "cancel"]),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": `${source}\nWhen('I cancel', async ({ cart }) => cart.cancel());`,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain("GET /pay");
  expect(ui.find("#canvas").textContent).not.toMatch(/Checkout.pay|POST \/payments/);
  await selectMapNode(ui, "Checkout.cancel");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Return");
  expect(ui.find("#canvas").textContent).not.toContain("Sale");
});

it.each([
  ["rejected by the matching worker", [
    "import { defineParameterType } from 'playwright-bdd';",
    "defineParameterType({ name: 'mode', regexp: /pay|cancel/, transformer: value => value });",
    "When('I {mode}', { tags: '@refund' }, async ({ cart }, mode) => cart.pay());",
  ].join("\n")],
  ["omitted before matching", "When(/* override */ 'I pay', { tags: '@refund' }, async ({ cart }) => cart.pay());"],
])("keeps a caller path unresolved when a tagged step is %s", async (_kind, registration) => {
  await useMatchingWorker();
  const refund = cartSteps("playwright-bdd", "refund", "refund", "cancel");
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]).replace("  Scenario:", "  @refund @SW_CASE_sale\n  Scenario:"),
    "refund.feature": cartFeature("Returns", ["Return", "refund"]).replace("  Scenario:", "  @SW_CASE_return\n  Scenario:"),
    "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": `${refund}\nWhen('I pay', { tags: '@refund' }, async ({ cart }) => cart.pay());`,
  });
  const before = await scanRevision("a");
  const target = before.graph.nodes.find(node => node.title === "GET /refund")!;
  const request = { source: before.source, nodeIds: [target.id] };
  expect(reviewCallers(before, before, { before: request, after: request }).current.map(row => row.caller.title)).toEqual(["Sale", "Return"]);
  await fs.writeFile(uri("refund.steps.ts").fsPath, `${refund}\n${registration}`);
  const after = await scanRevision("b");
  const afterTarget = after.graph.nodes.find(node => node.title === "GET /refund")!;
  expect(reviewCallers(before, after, { before: request, after: { source: after.source, nodeIds: [afterTarget.id] } })).toMatchObject({
    status: "incomplete", removed: [], current: [{ caller: { title: "Sale" } }, { caller: { title: "Return" } }],
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:3"]');
  expect(ui.find("#canvas").textContent).toContain("GET /refund");
  expect(ui.find("#canvas").textContent).toContain("cart (possible)");
  expect(ui.find("#setup").textContent).toContain("Fixtures not read");
});

it("protects an automatic-only caller when a tagged registration becomes unverified", async () => {
  const auto = (route: string) => [
    "import { createBdd, test as base } from 'playwright-bdd';",
    `export const test = base.extend({ audit: [async ({ request }, use) => { await request.get('/${route}'); await use(true); }, { auto: true }] });`,
    "const { When } = createBdd(test);",
  ].join("\n");
  const refund = `${auto("refund")}\nWhen('I refund', async ({}) => {});`;
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]).replace("  Scenario:", "  @refund @SW_CASE_sale\n  Scenario:"),
    "refund.feature": cartFeature("Returns", ["Return", "refund"]).replace("  Scenario:", "  @SW_CASE_return\n  Scenario:"),
    "checkout.steps.ts": "", "pay.steps.ts": `${auto("pay")}\nWhen('I pay', async ({}) => {});`,
    "refund.steps.ts": `${refund}\nWhen('I pay', { tags: '@refund' }, async ({}) => {});`,
  });
  const before = await scanRevision("a");
  const target = before.graph.nodes.find(node => node.title === "GET /refund")!;
  await fs.writeFile(uri("refund.steps.ts").fsPath, `${refund}\nconst tags = '@refund';\nWhen('I pay', { tags }, async ({}) => {});`);
  const after = await scanRevision("b");
  expect(after.graph.nodes.some(node => node.title === "audit (auto, possible)")).toBe(true);
  const result = reviewCallers(before, after, {
    before: { source: before.source, nodeIds: [target.id] }, after: { source: after.source, nodeIds: [target.id] },
  });
  expect(result).toMatchObject({ status: "incomplete", removed: [], current: [{ caller: { title: "Sale" } }, { caller: { title: "Return" } }] });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#setup").textContent).toContain("Fixtures not read");
  expect(ui.find("#canvas").textContent).toContain("GET /refund");
});

it("maps repeated fixture requests with a wide shared dependency without exhausting the setup budget", async () => {
  const options = Array.from({ length: 100 }, (_, i) => `option${i}`);
  const fixtures = Array.from({ length: 10 }, (_, i) => `part${i}`);
  const steps = Array.from({ length: 500 }, (_, i) => `flow ${i}`);
  await setupFiles({
    "pay.feature": ["Feature: Payments", "  Scenario: All flows", ...steps.map(step => `    When ${step}`)].join("\n"),
    "refund.feature": "Feature: Unused",
    "checkout.steps.ts": [
      "import { createBdd, test as base } from 'playwright-bdd';", "export const test = base.extend({",
      ...options.map(name => `  ${name}: false,`),
      `  shared: async ({ request, ${options.join(", ")} }, use) => { await request.get('/seed'); await use(true); },`,
      ...fixtures.map(name => `  ${name}: async ({ shared }, use) => use(shared),`), "});",
      "const { When } = createBdd(test);", ...steps.map(step => `When('${step}', ({ ${fixtures.join(", ")} }) => {});`),
    ].join("\n"),
  });
  const { graph } = await scanRevision("a");
  const seed = graph.nodes.find(node => node.title === "GET /seed")!;
  const shared = graph.nodes.find(node => node.title === "shared")!;
  expect(graph.edges).toContainEqual({ from: shared.id, to: seed.id });
  for (const title of ["When flow 0", "When flow 499"]) {
    const step = graph.nodes.find(node => node.type === "Step definition" && node.title === title)!;
    expect(graph.edges).toContainEqual({ from: step.id, to: shared.id });
  }
});

it.each([
  ["a hook", "Before(async ({ cart }) => { cart.pay = cart.cancel; });", ""],
  ["a step", "Given('I replace pay', async ({ cart }) => { cart.pay = cart.cancel; });", "    Given I replace pay\n"],
  ["a named handler", "function replace({ cart }) { cart.pay = cart.cancel; }\nGiven('I replace pay', replace);", "    Given I replace pay\n"],
])("withholds a fixture method replaced by %s and keeps the unaffected sibling method", async (kind, rewrite, step) => {
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"], ["Cancellation", "cancel"]).replace("    When I pay", `${step}    When I pay`),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": `${cartSteps("playwright-bdd", "pay", "pay", "pay").replace("{ When }", "{ Before, Given, When }")}
${rewrite}
When('I cancel', async ({ cart }) => cart.cancel());`,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  if (kind === "a hook") {expect(ui.find("#setup").textContent).toContain("Before");}
  expect(ui.find("#canvas").textContent).toContain("GET /pay");
  expect(ui.find("#canvas").textContent).not.toMatch(/Checkout.pay|POST \/payments/);
  if (step) {await ui.click("#steps button:last-child");}
  else {await ui.click("#gherkin");}
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
  await selectMapNode(ui, "Checkout.cancel");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Cancellation");
  expect(ui.find("#canvas").textContent).not.toContain("Sale");
});

it.each([
  ["the prototype", "Checkout.prototype.pay = Checkout.prototype.cancel;", "{}", false],
  ["an escaped fixture", "const basket = cart; basket.pay = basket.cancel;", "{ cart }", false],
  ["the request client", "request.post = replacement;", "{ request }", true],
])("withholds a BDD request changed through %s in a scoped hook", async (_kind, override, params, replacesRequest) => {
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Patched", "pay"], ["Ordinary", "buy"], ["Cancellation", "cancel"])
      .replace("  Scenario: Patched", "  @patch @SW_CASE_patched\n  Scenario: Patched")
      .replace("  Scenario: Ordinary", "  @SW_CASE_ordinary\n  Scenario: Ordinary"),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": `${cartSteps("playwright-bdd", "pay", "pay", "pay").replace("{ When }", "{ Before, When }")
      .replace("await request.get('/pay');", "await request.get('/pay'); await request.post('/seed');")}
Before({ tags: '@patch' }, async (${params}) => { ${override} });
When('I buy', async ({ cart }) => cart.pay());
When('I cancel', async ({ cart }) => cart.cancel());`,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain("GET /pay");
  expect(ui.find("#canvas").textContent?.includes("POST /seed")).toBe(!replacesRequest);
  expect(ui.find("#canvas").textContent).not.toContain("POST /payments");
  await ui.click("#gherkin");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
  await selectMapNode(ui, "POST /payments");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("Ordinary");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  await ui.click("#picker-close");
  await ui.click("#storage-open");
  await ui.click("#save");
  const saved = bindImpactGraph(JSON.parse(await fs.readFile(uri(graphPath).fsPath, "utf8")) as MapGraph, "checkout", "a".repeat(40));
  expect(saved.graph.nodes.some(node => node.title === "POST /seed")).toBe(!replacesRequest);
  const request = { source: saved.source, nodeIds: saved.graph.nodes.filter(node => node.title === "POST /payments").map(node => node.id) };
  expect(reviewCallers(saved, saved, { before: request, after: request }).current.map(({ caller }) => caller.title)).toEqual(["Ordinary"]);
  await ui.click("#storage-close");
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:3"]');
  expect(ui.find("#heading").textContent).toBe("Patched");
  expect(ui.find("#canvas").textContent).not.toContain("POST /payments");
  expect(ui.find("#canvas").textContent?.includes("POST /seed")).toBe(!replacesRequest);
  await ui.click("#gherkin");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
});

it("uses a configured base instance even when the feature includes a derived registration", async () => {
  await setupFiles({
    "playwright.config.ts": configSource("'**/*.steps.ts'").replace("steps:", "importTestFrom: './pay.steps', steps:"),
    "pay.feature": cartFeature("Payments", ["Sale", "pay"], ["Return", "refund"]),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": cartSteps("./pay.steps", "refund", "refund", "cancel"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  await selectMapNode(ui, "GET /pay");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Sale");
  expect(ui.find("#canvas").textContent).toContain("Return");
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "GET /refund";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toBe("No matches."));
});

it("does not resolve a shadowed fixture constructor through a literal override", async () => {
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"], ["Return", "refund"]),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
    "refund.steps.ts": cartSteps("./pay.steps", "refund", "refund", "cancel")
      .replace(/cart: async [\s\S]*?\n  \},/, "cart: false,"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(ui.find("#canvas").textContent).not.toMatch(/GET \/pay|Checkout.pay|POST \/payments/);
  await ui.click("#gherkin");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
});

it("keeps a former fixture-method caller unresolved when the configured binding becomes dynamic", async () => {
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]).replace("  Scenario:", "  @SW_CASE_sale\n  Scenario:"),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "pay.steps.ts": cartSteps("playwright-bdd", "pay", "pay", "pay"),
  });
  const before = await scanRevision("a");
  const request = before.graph.nodes.find(node => node.title === "POST /payments")!;
  expect(request).toMatchObject({ file: "checkout.ts", line: 3 });
  await fs.writeFile(uri("playwright.config.ts").fsPath, configSource("'**/*.steps.ts'").replace("steps:", "importTestFrom: selectTest(), steps:"));
  const after = await scanRevision("b");
  expect(after.graph.nodes.some(node => node.title === "cart (possible)")).toBe(true);
  expect(after.graph.nodes.some(node => node.title === "POST /payments")).toBe(false);
  expect(reviewCallers(before, after, {
    before: { source: before.source, nodeIds: [request.id] }, after: { source: after.source, nodeIds: [] },
  })).toMatchObject({
    status: "incomplete", removed: [], unresolved: [{ caller: { title: "Sale" }, side: "after", reason: "unresolved-path" }],
  });
});

it("keeps bindings possible on a handler used by different feature instances", async () => {
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]), "refund.feature": cartFeature("Returns", ["Return", "refund"]),
    "checkout.steps.ts": "", "checkout.ts": checkoutClass,
    "shared.ts": "export const act = async ({ cart }) => cart.pay();",
    "pay.steps.ts": `import { act } from './shared';\n${cartSteps("playwright-bdd", "pay", "pay", "pay").replace("async ({ cart }) => cart.pay()", "act")}`,
    "refund.steps.ts": `import { act } from './shared';\n${cartSteps("playwright-bdd", "refund", "refund", "pay").replace("async ({ cart }) => cart.pay()", "act")}`,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath, uri("refund.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  await selectMapNode(ui, "act");
  expect(ui.find("#source").textContent).toBe("shared.ts:1");
  expect(ui.find("#related").textContent).toMatch(/cart \(possible\).*pay\.steps\.ts:6.*cart \(possible\).*refund\.steps\.ts:6/);
  expect(ui.find("#call-gaps").textContent).toContain("1 uninspected body");
  expect(ui.find("#canvas").textContent).not.toMatch(/Checkout.pay|POST \/payments/);
});

it.each<[string, { step?: string; body?: string; params?: string }]>([
  ["a locally shadowed receiver", { step: "async ({ cart }) => { if (useFake) { const cart = fake; cart.pay(); } }" }],
  ["a mutated receiver", { step: "async ({ cart }) => { cart.pay = replace; cart.pay(); }" }],
  ["an escaped receiver", { step: "async ({ cart }) => { changeLater(cart); cart.pay(); }" }],
  ["a reassigned continuation", { body: "use = other; await use(new Checkout(request));" }],
  ["an escaped continuation", { body: "record(use); await use(new Checkout(request));" }],
  ["competing construction paths", { body: "if (useFake) { await use(new Fake(request)); } else { await use(new Checkout(request)); }" }],
  ["a fixture requesting its base value", { params: "{ request, cart }, use", body: "await use(new Checkout(request));" }],
])("keeps unverified receiver calls as gaps for %s", async (_case, { step, body, params }) => {
  const source = cartSteps("playwright-bdd", "pay", "pay", "pay")
    .replace("{ request }, use", params ?? "{ request }, use")
    .replace("await use(new Checkout(request));", body ?? "await use(new Checkout(request));")
    .replace("async ({ cart }) => cart.pay()", step ?? "async ({ cart }) => cart.pay()");
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"]), "refund.feature": "Feature: Unused",
    "checkout.steps.ts": "", "checkout.ts": checkoutClass, "pay.steps.ts": source,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain("GET /pay");
  expect(ui.find("#canvas").textContent).not.toMatch(/Checkout.pay|POST \/payments/);
  await ui.click("#gherkin");
  expect(ui.find("#call-gaps").textContent).toMatch(/unresolved call or read|unresolved calls or reads/);
});

it("follows page-backed fixture methods and withholds a shared method's unverified request path", async () => {
  const source = cartSteps("playwright-bdd", "pay", "pay", "pay")
    .replace("const { When }", [
      "const expanded = test.extend({",
      "  browser: async ({ page }, use) => use(new Screen(page)),",
      "  other: async ({ page }, use) => use(new Checkout(page)),",
      "});", "const { When }",
    ].join("\n")).replace("createBdd(test)", "createBdd(expanded)")
    .replace("{ Checkout }", "{ Checkout, Screen }");
  await setupFiles({
    "pay.feature": cartFeature("Payments", ["Sale", "pay"], ["Browser", "browse"], ["Other", "try another client"]),
    "refund.feature": "Feature: Unused", "checkout.steps.ts": "",
    "checkout.ts": `${checkoutClass}\nexport class Screen { constructor(private page: any) {} open() { return this.page.click('button'); } }`,
    "pay.steps.ts": `${source}\nWhen('I browse', ({ browser }) => browser.open());\nWhen('I try another client', ({ other }) => other.pay());`,
  });
  const snapshot = await scanRevision("a");
  const snapshotBrowser = snapshot.graph.nodes.find(node => node.title === "Screen.open");
  expect(snapshotBrowser).toMatchObject({ file: "checkout.ts", line: 6 });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#scan");
  await selectMapNode(ui, "Screen.open");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Browser");
  await selectMapNode(ui, "POST /payments");
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Sale");
  expect(ui.find("#canvas").textContent).not.toMatch(/Other|Browser/);
});

it("allows a pending host cancellation during one large Playwright file", async () => {
  const controller = new AbortController();
  const graph: LivePlaywrightGraph = { scope: "playwright", nodes: [], edges: [], requestCallers: new Map() };
  const imports = "import { test } from '@playwright/test';\n";
  const declarations = Array.from({ length: 6000 }, (_, index) => `test('Case ${index}', ({ request }) => request.get('/read'));`);
  const inspector = frameworkSourceInspector(async file => {
    if (file === "warm.spec.ts") {return `${imports}test('Warm', () => {});`;}
    setImmediate(() => controller.abort());
    return imports + declarations.join("\n");
  });
  await inspector.playwrightTests(graph, ["warm.spec.ts"], controller.signal);
  await expect(inspector.playwrightTests(graph, ["large.spec.ts"], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(graph.nodes.length).toBeLessThan(declarations.length);
});

it("follows Playwright fixture and hook calls from the bundled picker and scopes reverse usage", async () => {
  const declarations = "  check('Visa', async ({ cart }) => cart.pay()); check('Refund', async ({ cart }) => cart.cancel());";
  const spec = [
    "import { shop as account } from './index';", "const check = account;",
    "check.beforeAll(async ({ request }) => request.get('/start'));",
    "check.describe('Retail', () => {", declarations,
    "  check.beforeEach('Open cart', async ({ cart }) => cart.open());",
    "  check.afterEach(async ({ request }) => request.post('/finish'));",
    "  check.describe('Override', () => { check.use({ cart: replacement }); check('Mock', ({ cart }) => cart.pay()); });",
    "});",
    "check('Outside', async ({ request }) => new Checkout(mock).open());",
    "check.afterAll(async ({ request }) => request.get('/end'));",
    "import { Checkout } from './checkout';",
  ].join("\n");
  const fixture = ["import { test as base } from '@playwright/test';", "import { Checkout } from './checkout';",
    "export const test = base.extend({ cart: async ({ request }, use) => {",
    "  await request.get('/seed'); await use(new Checkout(request));", "} });"].join("\n");
  await setupFiles({
    "tests/checkout.spec.ts": spec, "tests/fixture.ts": fixture,
    "tests/index.ts": "export { test as shop } from './fixture';",
    "tests/checkout.ts": checkoutClass.replace("  pay()", "  open() { return this.request.get('/open'); }\n  pay()"),
    "tests/fake.spec.ts": "import { test } from './fake'; test('Lookalike', () => {});",
    "tests/fake.ts": "export const test = { call() {} };",
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(h.view()).toMatchObject({ scope: "playwright", total: 4, canStore: false });
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/fake.spec.ts");
  expect(ui.find("#scan-gaps-list").textContent).toContain("override could not be verified");

  const expectSource = mapSourceExpectation(ui);
  await selectMapTest(ui, "Retail › Refund");
  await expectSource("tests/checkout.spec.ts", [4, declarations.indexOf("check('Refund'")], [4, declarations.length - 1]);
  await selectMapTest(ui, "Retail › Visa");
  expect(ui.find("#setup").textContent).toMatch(/beforeAll.*Open cart.*afterEach.*afterAll|beforeAll.*afterAll.*Open cart.*afterEach/);
  expect(ui.find("#setup").textContent).toContain("cart");
  expect(ui.find("#setup").textContent).not.toContain("Checkout.pay");
  const canvas = () => ui.find("#canvas").textContent;
  expect(canvas()).toContain("Direct calls");
  expect(canvas()).toContain("Hooks and fixtures");
  expect(canvas()).toContain("POST /payments");
  await selectMapRow(ui, "#setup", "cart");
  await expectSource("tests/fixture.ts", [2, fixture.split("\n")[2]!.indexOf("cart")], [2, fixture.split("\n")[2]!.indexOf("cart") + 4]);
  expect(ui.find("#related").textContent).toContain("GET /seed");
  await selectMapRow(ui, "#setup", "Open cart");
  const hook = spec.split("\n")[5]!;
  await expectSource("tests/checkout.spec.ts", [5, 2], [5, hook.length - 1]);
  await selectMapRow(ui, "#related", "Checkout.open");
  await selectMapRow(ui, "#related", "GET /open");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("Retail › Visa");
  expect(ui.find("#results").textContent).toContain("Retail › Refund");
  expect(ui.find("#results").textContent).not.toMatch(/Mock|Outside/);
  await selectMapTest(ui, "Outside");
  expect(canvas()).toContain("Checkout.open");
  expect(canvas()).toContain("GET /start");
  expect(canvas()).toContain("GET /end");
  expect(canvas()).not.toMatch(/GET \/open|\/finish|\/seed|Open cart/);
  await selectMapTest(ui, "Retail › Override › Mock");
  expect(canvas()).toContain("Open cart");
  expect(canvas()).not.toMatch(/Checkout\.open|Checkout\.pay|\/payments|\/seed/);
  expect(ui.find("#setup").textContent).not.toContain("Fixtures not read");
  const mock = spec.split("\n")[7]!;
  await expectSource("tests/checkout.spec.ts", [7, mock.indexOf("check('Mock'")], [7, mock.indexOf("cart.pay());") + "cart.pay())".length]);
});

it("follows the runnable catalog preview from Scan paths to precise sources and scoped callers", async () => {
  const spec = "tests/catalog.spec.ts";
  const fixtures = "tests/catalog.fixtures.ts";
  const client = "tests/catalog-client.ts";
  const preview = path.resolve(__dirname, "../../../examples/standard-playwright");
  await setupFiles(Object.fromEntries(await Promise.all(
    [spec, fixtures, client, "tests/specwright-testing.spec.ts"].map(async file =>
      [file, await fs.readFile(path.join(preview, file), "utf8")]),
  )));
  const ui = await scanSavedPlaywrightTests();
  const expectSource = mapSourceExpectation(ui);
  const expectCallers = async (request: string, expected: string[]) => {
    await ui.click("#usage");
    expect(ui.find("#heading").textContent).toBe(`Used by · ${request}`);
    await ui.click("#all-usage");
    const callers = [...ui.find("#results").querySelectorAll("button span")].map(row => row.textContent);
    expect(callers.sort()).toEqual(expected.sort());
  };
  const product = "Catalog › reads a product";
  const availability = "Catalog › checks product availability";
  const archive = "Archived catalog › reads an archived product";

  await selectMapTest(ui, product);
  await expectSource(spec, [17, 2], [21, 4]);
  await selectMapRow(ui, "#setup", "Catalog is ready");
  await expectSource(spec, [11, 2], [15, 4]);
  await selectMapRow(ui, "#related", "GET /catalog/ready");
  await expectSource(spec, [12, 27], [12, 38]);
  await expectCallers("GET /catalog/ready", [product, availability]);
  await selectMapRow(ui, "#results", product);
  await selectMapRow(ui, "#setup", "catalog");
  await expectSource(fixtures, [36, 2], [36, 9]);
  await selectMapRow(ui, "#related", "CatalogClient");
  await expectSource(client, [2, 13], [2, 26]);
  await selectMapTest(ui, product);
  await selectMapRow(ui, "#related", "CatalogClient.product");
  await expectSource(client, [5, 2], [5, 9]);
  await selectMapRow(ui, "#related", "GET /catalog/product");
  await expectSource(client, [6, 11], [6, 27]);
  await expectCallers("GET /catalog/product", [product]);

  await selectMapTest(ui, availability);
  await expectSource(spec, [23, 2], [27, 4]);
  await selectMapRow(ui, "#related", "CatalogClient.availability");
  await expectSource(client, [9, 2], [9, 14]);
  await selectMapRow(ui, "#related", "GET /catalog/availability");
  await expectSource(client, [10, 11], [10, 27]);
  await expectCallers("GET /catalog/availability", [availability]);

  await selectMapTest(ui, archive);
  await expectSource(spec, [31, 2], [39, 4]);
  expect(ui.find("#canvas").textContent).not.toMatch(/Catalog is ready|GET \/catalog\//);
  await selectMapRow(ui, "#setup", "catalog");
  await expectSource(spec, [5, 2], [5, 9]);
  const classes = [...ui.find("#related").querySelectorAll("button")].map(row => row.querySelector("span")?.textContent);
  expect(classes).toEqual(["ArchivedCatalogClient"]);
  await selectMapRow(ui, "#related", "ArchivedCatalogClient");
  await expectSource(client, [14, 13], [14, 34]);
  await selectMapTest(ui, archive);
  await selectMapRow(ui, "#related", "ArchivedCatalogClient.product");
  await expectSource(client, [17, 2], [17, 9]);
  await selectMapRow(ui, "#related", "GET /archive/product");
  await expectSource(client, [18, 11], [18, 27]);
  await expectCallers("GET /archive/product", [archive]);
  await selectMapRow(ui, "#results", archive);
  await selectMapRow(ui, "#related", "ArchivedCatalogClient.availability");
  await expectSource(client, [21, 2], [21, 14]);
  await selectMapRow(ui, "#related", "GET /archive/availability");
  await expectSource(client, [22, 11], [22, 27]);
  await expectCallers("GET /archive/availability", [archive]);
});

it("follows a Playwright hook's class construction from the bundled map to its declaration and callers", async () => {
  const spec = [
    "import { test } from '@playwright/test';",
    "import { Checkout as Cart } from '../pages/cart.ts';",
    "test.describe('Orders', () => {",
    "  let cart: Cart;",
    "  test.beforeEach('Open checkout', async ({ page }) => { cart = new Cart(page); await cart.navigate(); });",
    "  test('Pay', async () => { await cart.menu.open(); });",
    "});",
    "test('Independent', () => {});",
  ].join("\n");
  const page = [
    "class BasePage { navigate() { return load(); } }",
    "export class Checkout extends BasePage { constructor(page: Page) { super(); init(page); } }",
  ].join("\n");
  await setupFiles({ "tests/cart.spec.ts": spec, "pages/cart.ts": page });
  const host = open();
  const ui = await mount(host.host);
  await ui.click("#paths-open");
  const mode = ui.find<HTMLSelectElement>("#paths-source");
  mode.value = "playwright";
  mode.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");

  expect(ui.find("#title").textContent).toBe("Orders › Pay");
  expect(ui.find("#related").textContent).not.toContain("Checkout");
  expect(ui.find("#call-gaps").textContent).toContain("unresolved");
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("Open checkout");
  expect(ui.find("#related").textContent).toContain("Checkout");
  expect(ui.find("#related").textContent).not.toMatch(/navigate|BasePage/);
  expect(ui.find("#call-gaps").textContent).toContain("unresolved");
  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("Checkout");
  expect(ui.find("#canvas g[data-node^='class:']").textContent).toContain("Class");
  expect(ui.find("#related").querySelectorAll("button")).toHaveLength(0);

  const openSource = mockSavedDocuments();
  const opened = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  const expectedUri = expect.objectContaining({ fsPath: uri("pages/cart.ts").fsPath });
  expect(openSource).toHaveBeenLastCalledWith(expectedUri);
  expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ uri: expectedUri }),
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: new vscode.Range(1, 13, 1, 21) });
  await ui.click("#usage");
  expect(ui.find("#heading").textContent).toBe("Used by · Checkout");
  expect(ui.find("#canvas g[data-node^='class:']").textContent).toContain("Class");
  expect(ui.find("#canvas").textContent).toContain("Open checkout");
  await ui.click("#all-usage");
  expect([...ui.find("#results").querySelectorAll("button span")].map(item => item.textContent)).toContain("Orders › Pay");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  await ui.click("#results button");
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "pages/cart.ts";
  query.dispatchEvent(new ui.window.Event("input"));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain("Checkout"));
  await ui.click("#results button");
  expect(ui.find("#title").textContent).toBe("Checkout");
  await fs.writeFile(uri("pages/cart.ts").fsPath, "\n" + page);
  opened.mockClear();
  await ui.click("#source");
  expect(opened).not.toHaveBeenCalled();
  expect(host.view().stale).toBe(true);
  expect(ui.find("#source").disabled).toBe(true);
  await ui.click("#refresh");
  await ui.click("#setup button");
  await ui.click("#related button");
  await ui.click("#source");
  expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ uri: expectedUri }),
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: new vscode.Range(2, 13, 2, 21) });
});

it("shows distinct Playwright class declarations and exact callers from test and fixture construction", async () => {
  await setupFiles({
    "tests/cart.spec.ts": [
      "import { test as base } from '@playwright/test';",
      "import { Cart as ImportedCart } from './barrel';",
      "import { test } from './fixture';",
      "class Checkout {}",
      "test('Fixture consumer', async ({ cart }) => cart.pay());",
      "base('Direct import', () => { new ImportedCart(); new ImportedCart(); });",
      "base('Local construction', () => { new Checkout(); class Receipt {} new Receipt(); });",
    ].join("\n"),
    "tests/fixture.ts": [
      "import { test as base } from '@playwright/test';",
      "import { Cart } from './barrel';",
      "export const test = base.extend({ cart: ({ request }, use) => use(new Cart(request)) });",
    ].join("\n"),
    "tests/barrel.ts": "export { Checkout as Cart } from '../pages/cart';",
    "pages/cart.ts": checkoutClass,
  });
  const host = open();
  const ui = await mount(host.host);
  await ui.click("#paths-open");
  const mode = ui.find<HTMLSelectElement>("#paths-source");
  mode.value = "playwright";
  mode.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(ui.find("#title").textContent).toBe("Fixture consumer");
  expect(ui.find("#related").textContent).toContain("Checkout.pay");
  expect(ui.find("#canvas").textContent).toContain("POST /payments");
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("cart");
  await ui.click("#related button");
  expect(host.view().diagram?.selected).toMatchObject({ type: "Class", file: "pages/cart.ts", title: "Checkout" });
  expect(ui.find("#related").querySelectorAll("button")).toHaveLength(0);
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Direct import");
  expect(ui.find("#canvas").textContent).toContain("Fixture consumer");
  expect(ui.find("#canvas g[data-node^='class:']").textContent).toContain("pages/cart.ts:1:14");
  await ui.click("#all-usage");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(2);
  expect(ui.find("#results").textContent).not.toContain("Local construction");
  const direct = [...ui.find("#results").querySelectorAll("button")].find(row => row.textContent?.includes("Direct import"))!;
  await ui.click(`#results [data-node="${direct.dataset["node"]}"]`);
  expect(ui.find("#title").textContent).toBe("Direct import");
  expect(ui.find("#related").querySelectorAll("button")).toHaveLength(1);
  expect(ui.find("#canvas g[aria-label='Direct calls']").querySelectorAll("circle")).toHaveLength(1);
  expect(ui.find("#canvas g[data-node^='class:']").textContent).toContain("Checkout");

  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "Checkout";
  query.dispatchEvent(new ui.window.Event("input"));
  const classes = () => [...ui.find("#results").querySelectorAll<HTMLButtonElement>("button[data-node^='class:']")];
  await vi.waitFor(() => expect(classes()).toHaveLength(2));
  expect(classes().map(row => row.textContent).join("\n")).toMatch(/pages\/cart.ts:1:14/);
  const local = classes().find(row => row.textContent?.includes("tests/cart.spec.ts:4:7"))!;
  await ui.click(`#results [data-node="${local.dataset["node"]}"]`);
  expect(host.view().diagram?.selected).toMatchObject({ type: "Class", file: "tests/cart.spec.ts", title: "Checkout" });
  expect(ui.find("#canvas").textContent).toContain("Receipt");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  expect(ui.find("#results").textContent).toContain("Local construction");
});

it("keeps unverified Playwright constructions out of the bundled class map", async () => {
  await setupFiles({
    "tests/cart.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { Cart } from './cart';",
      "import type { Cart as TypeOnly } from './cart';",
      "import { Cart as External } from 'external-cart';",
      "import * as namespace from './cart';",
      "declare class Ambient {}",
      "class Early {}",
      "test('Unsupported', (Cart, defaultValue = new Early()) => {",
      "  new Cart(); new TypeOnly(); new External(); new namespace.Cart(); new Ambient();",
      "  let current = Cart; new current();",
      "  new Later(); class Later {}",
      "  test.step('Nested body', () => new Early());",
      "});",
      "wrapper('Wrapped test', () => new Early());",
      "test.describe('Shadowed suite', () => {",
      "  const Cart = selectCart(); test('No known class', () => new Cart());",
      "});",
      "test.describe('Suite-local class', () => {",
      "  class SuiteCart {} test('Captured suite class', () => new SuiteCart());",
      "});",
      "test.describe('Changed constructor', () => {",
      "  test.beforeEach(() => { Cart = replacement; });",
      "  test('No stable class', () => new Cart());",
      "});",
      "test('Known class', () => new Cart());",
    ].join("\n"),
    "tests/cart.ts": "export class Cart {}",
  });
  const host = open();
  const ui = await mount(host.host);
  await ui.click("#paths-open");
  const mode = ui.find<HTMLSelectElement>("#paths-source");
  mode.value = "playwright";
  mode.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(ui.find("#title").textContent).toBe("Unsupported");
  expect(ui.find("#scan-gaps-list").textContent).toContain("A wrapper, hook, modifier or nested declaration could not be mapped.");
  expect(ui.find("#canvas").querySelectorAll("g[data-node^='class:']")).toHaveLength(0);
  expect(ui.find("#call-gaps").textContent).toMatch(/unresolved.*skipped nested bodies/);
  await ui.click("#find");
  const classes = ui.find("#results").querySelectorAll<HTMLButtonElement>("button[data-node^='class:']");
  expect(classes).toHaveLength(1);
  await ui.click(`#results [data-node="${classes[0]!.dataset["node"]}"]`);
  expect(host.view().diagram?.selected).toMatchObject({ type: "Class", title: "Cart", file: "tests/cart.ts" });
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  expect(ui.find("#results").textContent).toContain("Known class");
});

it("keeps Playwright class and method links tied to lexical bindings when a constructor can change", async () => {
  const playwright = "import { test } from '@playwright/test';";
  const classes = "class Page { go() {} } class Other {}";
  await setupFiles({
    "tests/registration.spec.ts": [
      playwright, classes, "import { Control } from './control';",
      "test.describe('Configuration', () => { Page = Other; });",
      "test.beforeEach('Registration hook', () => { new Page().go(); });",
      "test('Changed at registration', () => { new Page().go(); new Control().go(); });",
    ].join("\n"),
    "tests/block.spec.ts": [
      playwright, classes,
      "test.beforeEach(() => { { const Page = 0; } Page = Other; });",
      "test('Writes after a nested block', () => new Page().go());",
    ].join("\n"),
    "tests/shared.spec.ts": [
      playwright, classes,
      "test('Writer', () => { Page = Other; });",
      "test('Shared reader', () => new Page().go());",
    ].join("\n"),
    "tests/closure.spec.ts": [
      playwright, classes,
      "test('Immediate call', () => { (() => { Page = Other; })(); new Page().go(); });",
      "test('Local immediate call', () => { class Local { go() {} } (() => { Local = Other; })(); new Local().go(); });",
    ].join("\n"),
    "tests/shadow.spec.ts": [
      playwright, classes,
      "test.describe('Suite', () => { let Page = Other; Page = Other; test('Shadow', () => new Page()); });",
      "test.beforeEach(() => { { let Page = 0; Page = 1; } });",
      "test('Stable declaration', () => new Page().go());",
    ].join("\n"),
    "tests/control.ts": "export class Control { go() {} }",
  });
  const ui = await scanSavedPlaywrightTests();

  const selectTest = async (title: string) => {
    await ui.click("#example");
    const row = [...ui.find("#results").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === title);
    await ui.click(`#results [data-node="${row!.dataset["node"]}"]`);
    expect(ui.find("#title").textContent).toBe(title);
  };
  const targets = () => [...ui.find("#canvas").querySelectorAll("g[data-node^='class:'], g[data-node^='method:']")]
    .map(card => card.querySelector("title")?.textContent?.split(" · ")[0]).sort();
  for (const title of ["Writes after a nested block", "Shared reader", "Immediate call", "Local immediate call", "Suite › Shadow"]) {
    await selectTest(title);
    expect(targets()).toEqual([]);
    expect(ui.find("#call-gaps").textContent).toContain("unresolved");
  }
  await selectTest("Changed at registration");
  expect(targets()).toEqual(["Control", "Control.go"]);
  expect(ui.find("#call-gaps").textContent).toContain("unresolved");
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("Registration hook");
  expect(ui.find("#related").querySelectorAll("button")).toHaveLength(0);
  expect(ui.find("#call-gaps").textContent).toContain("unresolved");
  await selectTest("Stable declaration");
  expect(targets()).toEqual(["Page", "Page.go"]);
});

it("keeps Playwright request evidence tied to constructor writes in the enclosing scope", async () => {
  const cases = {
    Namespace: "namespace Settings { export function configure() { Page = Stub; } } Settings.configure();",
    Switch: "switch (Page = Stub) { case null: let Page; }",
    "Object key": "const actions = { [(Page = Stub, 'prepare')](Page: string) {} };",
    "Class key": "class Actions { [(Page = Stub, 'prepare')](Page: string) {} }",
    "Method decorator": [
      "function decorate(_page: typeof Stub) { return () => {}; }",
      "class Actions { @decorate(Page = Stub) prepare(Page: string) {} }",
    ].join("\n"),
    "Parameter decorator": [
      "function decorate(_page: typeof Stub) { return () => {}; }",
      "class Actions { prepare(@decorate(Page = Stub) Page: string) {} }",
    ].join("\n"),
    Stable: [
      "namespace Settings { export function configure() { let Page = Stub; Page = Stub; } } Settings.configure();",
      "switch (null) { case null: let Page = Stub; Page = Stub; }",
      "const actions = { ['prepare'](Page: typeof Stub) { Page = Stub; } }; actions.prepare(Stub);",
      "class Actions { ['prepare'](Page: typeof Stub) { Page = Stub; } } new Actions().prepare(Stub);",
    ].join("\n"),
  };
  await setupFiles(Object.fromEntries(Object.entries(cases).map(([name, setup], index) => [`tests/scope-${index}.spec.ts`, [
    "import { test } from '@playwright/test';",
    "class Page { constructor(public request: any) {} go() { return this.request.get('/production'); } }",
    "class Stub { constructor(public request: any) {} go() { return this.request.get('/stub'); } }",
    setup,
    `test('${name}', async ({ request }) => { await new Page(request).go(); });`,
  ].join("\n")])));
  const ui = await scanSavedPlaywrightTests();

  for (const title of Object.keys(cases)) {
    await ui.click("#example");
    const test = [...ui.find("#results").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === title);
    await ui.click(`#results [data-node="${test!.dataset["node"]}"]`);
    expect(ui.find("#title").textContent).toBe(title);
    const cards = ui.find("#canvas").querySelectorAll("g[data-node^='class:'], g[data-node^='method:'], g[data-node^='request:']");
    if (title === "Stable") {
      expect([...cards].map(card => card.querySelector("title")?.textContent?.split(" · ")[0]).sort())
        .toEqual(["GET /production", "Page", "Page.go"]);
    } else {
      expect(cards).toHaveLength(0);
      expect(ui.find("#call-gaps").textContent).toContain("unresolved");
    }
  }

  const method = [...ui.find("#related").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === "Page.go");
  await ui.click(`#related [data-node="${method!.dataset["node"]}"]`);
  expect(ui.find("#related").textContent).toContain("GET /production");
  await ui.click("#related button");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  expect(ui.find("#results").textContent).toContain("Stable");
});

it("clears only verified static Playwright constructions from the owning body's call gaps", async () => {
  await setupFiles({
    "tests/construction.spec.ts": [
      "import { test as base } from '@playwright/test';",
      "class Plain {}",
      "class WithWork { constructor() { recordEvent(); } }",
      "const test = base.extend({ ready: ({}, use) => use(new Plain()) });",
      "test.beforeEach('Plain setup', () => { new Plain(); });",
      "test('Direct', () => { new Plain(); });",
      "test('Fixture', ({ ready }) => {});",
      "test('Impure', () => { new WithWork(); });",
      "test('Unverified', () => { new Unbound(); });",
    ].join("\n"),
  });
  const ui = await scanSavedPlaywrightTests();
  expect(ui.find("#title").textContent).toBe("Direct");
  expect(ui.find("#related").textContent).toContain("Plain");
  expect(ui.find("#call-gaps").hidden).toBe(true);
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("Plain setup");
  expect(ui.find("#related").textContent).toContain("Plain");
  expect(ui.find("#call-gaps").hidden).toBe(true);

  for (const title of ["Fixture", "Impure", "Unverified"]) {
    await ui.click("#example");
    const row = [...ui.find("#results").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === title);
    await ui.click(`#results [data-node="${row!.dataset["node"]}"]`);
    expect(ui.find("#title").textContent).toBe(title);
    if (title === "Fixture") {
      const fixture = [...ui.find("#setup").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === "ready");
      await ui.click(`#setup [data-node="${fixture!.dataset["node"]}"]`);
      expect(ui.find("#related").textContent).toContain("Plain");
      expect(ui.find("#call-gaps").hidden).toBe(true);
    } else {
      expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
      expect(ui.find("#related").textContent?.includes("WithWork")).toBe(title === "Impure");
    }
  }
});

it("keeps the Playwright class link and withholds an overwritten prototype method and its request", async () => {
  const page = [
    "class Page { constructor(public request: any) {}",
    "  go() { return this.request.get('/production'); }",
    "  status() { return this.request.get('/status'); }",
    "}",
  ].join("\n");
  const stub = "class Stub { constructor(public request: any) {} go() { return this.request.get('/stub'); } }";
  const replace = "function useMock() { Page.prototype.go = Stub.prototype.go; } useMock();";
  await setupFiles({
    "pages/replaced.ts": [`export ${page}`, stub, replace].join("\n"),
    "pages/stable.ts": `export ${page}`,
    "pages/entry.ts": [
      "import { Page as ExportedPage } from './stable';",
      "function configure() { ExportedPage.prototype.go = ExportedPage.prototype.status; } configure();",
      "export { ExportedPage };",
    ].join("\n"),
    "pages/aliases.ts": [
      "import { Page as Ledger } from './stable';",
      "const Ref = Ledger;",
      "export { Ledger as Original, Ref as Alias };",
    ].join("\n"),
    "pages/public.ts": [
      "import { Alias as ImportedAlias, Original } from './aliases';",
      "export { Original };",
      "export const Ref = ImportedAlias;",
    ].join("\n"),
    "pages/static-method.ts": `${page.replace("class Page {", "export class Page { static redirect() { Page.prototype.go = Page.prototype.status; }")}\nPage.redirect();`,
    "pages/static-field.ts": page.replace("class Page {", "export class Page { static redirected = (Page.prototype.go = Page.prototype.status);"),
    "tests/alias.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { Page as Client } from '../pages/stable';",
      "import { Page as Other } from '../pages/stable';",
      "function configure() { Other.prototype.go = Other.prototype.status; } configure();",
      "test('Alias replacement', ({request}) => new Client(request).go());",
      "test('Alias other method', ({request}) => new Client(request).status());",
    ].join("\n"),
    "tests/constant.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { Page as Client } from '../pages/stable';",
      "const other = Client;",
      "function configure() { other.prototype.go = other.prototype.status; } configure();",
      "test('Constant alias replacement', ({request}) => new Client(request).go());",
    ].join("\n"),
    "tests/barrel.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { ExportedPage } from '../pages/entry';",
      "test('Re-export replacement', ({request}) => new ExportedPage(request).go());",
    ].join("\n"),
    "tests/fixture.ts": [
      "import { test as base } from '@playwright/test';",
      "import { Page } from '../pages/stable';",
      "export const test = base.extend({ cart: ({request}, use) => use(new Page(request)) });",
    ].join("\n"),
    "tests/consumer.spec.ts": [
      "import { test } from './fixture';",
      "import { Page as Client } from '../pages/stable';",
      "function configure() { Client.prototype.go = Client.prototype.status; } configure();",
      "test('Consumer replacement', ({cart}) => cart.go());",
      "test('Consumer other method', ({cart}) => cart.status());",
    ].join("\n"),
    "tests/public-fixture.ts": [
      "import { test as base } from '@playwright/test';",
      "import { Original } from '../pages/public';",
      "export const test = base.extend({ cart: ({request}, use) => use(new Original(request)) });",
    ].join("\n"),
    "tests/public-consumer.spec.ts": [
      "import { test } from './public-fixture';",
      "import { Ref as WriteRef } from '../pages/public';",
      "WriteRef.prototype.go = WriteRef.prototype.status;",
      "test('Named const re-export replacement', ({cart}) => cart.go());",
      "test('Re-export other method', ({cart}) => cart.status());",
    ].join("\n"),
    "tests/typed-const.spec.ts": [
      "import { test } from './public-fixture';",
      "import { Original } from '../pages/public';",
      "const Ref = Original as typeof Original;",
      "Ref.prototype.go = Ref.prototype.status;",
      "test('Type assertion replacement', ({cart}) => cart.go());",
    ].join("\n"),
    "tests/body-const.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { Original, Ref as ImportedAlias } from '../pages/public';",
      "test('Body replacement', ({request}) => {",
      "  const Ref = Original satisfies typeof Original;",
      "  Ref.prototype.go = Ref.prototype.status;",
      "  return new Original(request).go();",
      "});",
      "test('Body re-export replacement', ({request}) => {",
      "  const Ref = ImportedAlias;",
      "  Ref.prototype.go = Ref.prototype.status;",
      "  return new Original(request).go();",
      "});",
    ].join("\n"),
    "tests/static.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { Page as WithMethod } from '../pages/static-method';",
      "import { Page as WithField } from '../pages/static-field';",
      "test('Static method replacement', ({request}) => new WithMethod(request).go());",
      "test('Static field replacement', ({request}) => new WithField(request).go());",
      "test('Static other method', ({request}) => new WithMethod(request).status());",
    ].join("\n"),
    "tests/imported.spec.ts": [
      "import { test } from '@playwright/test';",
      "import { Page as Client } from '../pages/replaced';",
      "test('Imported replacement', ({request}) => new Client(request).go());",
      "test('Other method', ({request}) => new Client(request).status());",
      "const check = test.extend({ client: ({request}, use) => use(new Client(request)) });",
      "check('Fixture replacement', ({client}) => client.go());",
    ].join("\n"),
    "tests/local.spec.ts": [
      "import { test } from '@playwright/test';", page, stub, replace,
      "test('Local replacement', ({request}) => new Page(request).go());",
    ].join("\n"),
    "tests/shadow.spec.ts": [
      "import { test } from '@playwright/test';", page, stub,
      "function useMock(Page: typeof Stub) { Page.prototype.go = Stub.prototype.go; } useMock(Stub);",
      "const Local = class Page { static redirect() { Page.prototype.go = Stub.prototype.go; } }; Local.redirect();",
      "test('Shadowed write', ({request}) => new Page(request).go());",
    ].join("\n"),
  });
  const ui = await scanSavedPlaywrightTests();

  for (const title of ["Imported replacement", "Local replacement", "Fixture replacement", "Alias replacement",
    "Constant alias replacement", "Re-export replacement", "Consumer replacement",
    "Named const re-export replacement", "Type assertion replacement", "Body replacement", "Body re-export replacement",
    "Static method replacement", "Static field replacement",
    "Other method", "Alias other method", "Consumer other method", "Re-export other method", "Static other method", "Shadowed write"]) {
    await selectMapTest(ui, title);
    const cards = ui.find("#canvas").querySelectorAll("g[data-node^='class:'], g[data-node^='method:'], g[data-node^='request:']");
    const targets = [...cards].map(card => card.querySelector("title")?.textContent?.split(" · ")[0]).sort();
    if (title.endsWith("other method") || title === "Other method") {expect(targets).toEqual(["GET /status", "Page", "Page.status"]);}
    else if (title === "Shadowed write") {expect(targets).toEqual(["GET /production", "Page", "Page.go"]);}
    else {
      expect(targets, title).toEqual(["Page"]);
      expect(ui.find("#call-gaps").textContent, title).toMatch(/Incomplete call analysis · [1-9]\d* unresolved calls? or reads?/);
    }
  }
  await ui.click("#related [data-node^='method:']");
  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("GET /production");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  expect(ui.find("#results").textContent).toContain("Shadowed write");
});

it.each([
  ["modules", 31, "Ledger"], ["modules", 32, "Ledger"], ["modules", 33, "Ledger"],
  ["aliases", 31, "Ledger"], ["aliases", 32, "Ledger"], ["aliases", 33, "Ledger"],
  ["continued module imports", 32, "Ledger"],
  ["modules", 32, "Different"], ["aliases", 32, "Different"],
])("scopes overwritten method evidence at the limit of %s (%i) with a write to %s", async (kind, depth, target) => {
  const barrels = kind === "aliases" ? 0 : depth - 1;
  const entry = barrels ? "barrel0" : "ledger";
  const files = Object.fromEntries(Array.from({ length: barrels }, (_, index) => {
    const next = index + 1 < barrels ? `barrel${index + 1}` : "ledger";
    return [`pages/barrel${index}.ts`, `export { Original, Ref } from './${next}';`];
  }));
  const aliasSource = target === "Different" ? "Different" : "Original";
  const aliases = kind === "aliases" ? Array.from({ length: depth }, (_, index) =>
    `const Ref${index} = ${index ? `Ref${index - 1}` : aliasSource};`) : [];
  const receiver = aliases.length ? `Ref${depth - 1}` : "Ref";
  await setupFiles({
    ...files,
    "pages/ledger.ts": [
      ...(kind === "continued module imports" ? ["import { Original as Redirect } from './barrel0';"] : []),
      "export class Ledger { constructor(private request: APIRequestContext) {}",
      "  buy() { return this.request.get('/buy'); }",
      "  track() { return this.request.get('/track'); }",
      "}",
      ...(target === "Different" ? ["export class Different { buy() {} track() {} }"] : []),
      `export const Ref = ${kind === "continued module imports" ? "Redirect" : target};`,
      "export { Ledger as Original };",
    ].join("\n"),
    "tests/fixture.ts": [
      "import { test as base } from '@playwright/test';",
      `import { Original } from '../pages/${entry}';`,
      "export const test = base.extend({ orders: ({request}, use) => use(new Original(request)) });",
    ].join("\n"),
    "tests/ledger.spec.ts": [
      "import { test } from './fixture';",
      `import { ${aliases.length ? aliasSource : "Ref"} } from '../pages/${entry}';`,
      ...aliases,
      `${receiver}.prototype.buy = ${receiver}.prototype.track;`,
      "test('Buys the order', ({orders}) => orders.buy());",
      "test('Tracks the order', ({orders}) => orders.track());",
    ].join("\n"),
  });

  const ui = await scanSavedPlaywrightTests();
  const canVerifyClass = kind !== "modules" || depth <= 32;
  const keepsBuy = target === "Different";
  await selectMapTest(ui, "Buys the order");
  expect(ui.find("#related").textContent?.includes("Ledger.buy")).toBe(keepsBuy);
  expect(ui.find("#canvas").textContent?.includes("GET /buy")).toBe(keepsBuy);
  expect(ui.find("#canvas").querySelectorAll("g[data-node^='class:']")).toHaveLength(canVerifyClass ? 1 : 0);
  if (keepsBuy) {expect(ui.find("#call-gaps").hidden).toBe(true);}
  else {expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");}
  await selectMapTest(ui, "Tracks the order");
  expect(ui.find("#related").textContent?.includes("Ledger.track")).toBe(canVerifyClass);
  expect(ui.find("#canvas").textContent?.includes("GET /track")).toBe(canVerifyClass);
});

it("requires a verified runtime constructor for Playwright fixture links, methods and resolved calls", async () => {
  await setupFiles({
    "tests/fixtures.spec.ts": [
      "import { test as base } from '@playwright/test';",
      "import { Page } from './entry';",
      "import { Model } from './model.d';",
      "import { CModel } from './common.d.cts';",
      "import { MModel } from './module.d.mts';",
      "class Kept { go() {} } class Replaced { go() {} } class Other {}",
      "const test = base.extend({",
      "  cart: ({}, use) => use(new Kept()),",
      "  replaced: ({}, use) => use(new Replaced()),",
      "  temporal: ({}, use) => { use(new Future()); class Future { go() {} } },",
      "  ambient: ({}, use) => use(new Page()),",
      "});",
      "test('Live fixture', ({ cart }) => cart.go());",
      "test('Temporal fixture', ({ temporal }) => temporal.go());",
      "test('Ambient fixture', ({ ambient }) => ambient.go());",
      "test('Declaration-only imports', () => { new Model().go(); new CModel().go(); new MModel().go(); });",
      "test.describe('Changed', () => {",
      "  test.beforeEach(() => { Replaced = Other; });",
      "  test('Lazy fixture', ({ replaced }) => replaced.go());",
      "});",
    ].join("\n"),
    "tests/entry.ts": "export { Page } from './page.d';",
    "tests/page.d.ts": "export { Runtime as Page } from './runtime';",
    "tests/runtime.ts": "export class Runtime { go() {} }",
    "tests/model.d.ts": "export class Model { go() {} }",
    "tests/common.d.cts": "export class CModel { go() {} }",
    "tests/module.d.mts": "export class MModel { go() {} }",
  });
  const ui = await scanSavedPlaywrightTests();

  expect(ui.find("#title").textContent).toBe("Live fixture");
  expect(ui.find("#related").textContent).toContain("Kept.go");
  await ui.click("#setup button");
  expect(ui.find("#title").textContent).toBe("cart");
  expect(ui.find("#related").textContent).toContain("Kept");
  expect(ui.find("#call-gaps").hidden).toBe(true);
  for (const [title, fixture] of [
    ["Temporal fixture", "temporal"], ["Ambient fixture", "ambient"],
    ["Changed › Lazy fixture", "replaced"], ["Declaration-only imports", undefined],
  ] as const) {
    await ui.click("#example");
    const row = [...ui.find("#results").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === title);
    await ui.click(`#results [data-node="${row!.dataset["node"]}"]`);
    expect(ui.find("#title").textContent).toBe(title);
    expect(ui.find("#canvas").querySelectorAll("g[data-node^='class:'], g[data-node^='method:']")).toHaveLength(0);
    if (fixture) {
      const site = [...ui.find("#setup").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === fixture);
      await ui.click(`#setup [data-node="${site!.dataset["node"]}"]`);
      expect(ui.find("#title").textContent).toBe(fixture);
    }
    expect(ui.find("#call-gaps").textContent).toContain("unresolved");
  }
});

it("follows aliased and plain Playwright tests from the bundled picker to precise source and back through Used by", async () => {
  const sameLine = "check('Visa', async ({ request }) => { await request.get('/visa'); await new Checkout(request).pay(); }); "
    + "verify('Amex', async ({ request }) => { await request.get('/amex'); });";
  const sentinel = path.join(project, "loaded.marker");
  const testSource = [
    "import { test, test as check, test as verify } from '@playwright/test';",
    "import { writeFileSync } from 'node:fs';",
    "import { Checkout } from './checkout';",
    `writeFileSync(${JSON.stringify(sentinel)}, 'executed');`,
    "check.describe('Retail', () => { verify.describe('Card', () => {",
    sameLine,
    "}); });",
    "test('Other client', async () => { await new Checkout(otherClient).pay(); });",
  ].join("\n");
  const pageSource = [
    "export class Checkout {",
    "  constructor(private readonly request: APIRequestContext) {}",
    "  async pay() { await this.request.post('https://example.test/accepted?secret=confidential'); }",
    "}",
  ].join("\n");
  await setupFiles({
    "tests/checkout.spec.ts": testSource,
    "tests/checkout.ts": "\uFEFF" + pageSource,
    "tests/jest.spec.ts": "import { test } from '@jest/globals'; test('Jest lookalike', () => {});",
    "tests/dynamic.spec.ts": "import { test as check } from '@playwright/test'; for (const title of names) { check(title, () => {}); }",
  });
  await Promise.all(["pay.feature", "checkout.steps.ts", "checkout.page.ts", "playwright.config.ts"]
    .map(file => fs.unlink(uri(file).fsPath)));
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "testFilePattern" ? [] : fallback);
  const discovery = vi.fn();
  const h = open(undefined, discovery, discovery);
  const ui = await mount(h.host);
  const openSource = mockSavedDocuments();
  const opened = vi.spyOn(vscode.window, "showTextDocument");
  const expectSource = async (file: string, line: number, start: number, end: number) => {
    await ui.click("#source");
    const expectedUri = expect.objectContaining({ fsPath: uri(file).fsPath });
    expect(openSource).toHaveBeenLastCalledWith(expectedUri);
    expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ uri: expectedUri }),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: new vscode.Range(line - 1, start, line - 1, end) });
  };
  await ui.click("#paths-open");
  expect(ui.find("#paths-error").textContent).toContain("Check the feature and step definition paths");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(discovery).not.toHaveBeenCalled();
  await expect(fs.access(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  await ui.click("#scan-gaps-summary");
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/jest.spec.ts · No direct test import from @playwright/test.");
  expect(ui.find("#scan-gaps-list").textContent).toContain(
    "tests/dynamic.spec.ts · A declaration has a dynamic title or uses an unsupported callback or options.");

  const search = async (value: string, title: string) => {
    await ui.click("#example");
    const query = ui.find<HTMLInputElement>("#query");
    query.value = value;
    query.dispatchEvent(new ui.window.Event("input"));
    await vi.waitFor(() => expect(ui.find("#results button")?.textContent ?? "").toContain(title));
    await ui.click("#results button");
    expect(ui.find("#title").textContent).toBe(title);
  };
  await search("Dynamic test title", "Dynamic test title");
  await search("Amex", "Retail › Card › Amex");
  expect(h.view()).toMatchObject({ scope: "playwright", total: 4, canStore: false });
  expect(ui.find("#counts").textContent).toContain("4 Playwright test declarations");
  const amex = sameLine.indexOf("verify('Amex'");
  await expectSource("tests/checkout.spec.ts", 6, amex, sameLine.length - 1);
  await search("Visa", "Retail › Card › Visa");
  await expectSource("tests/checkout.spec.ts", 6, 0, amex - 2);
  expect(ui.find("#canvas").textContent).toContain("Direct calls");
  expect(ui.find("#canvas").textContent).not.toContain("Hooks and fixtures");
  expect(ui.find("#related").textContent).toContain("GET /visa");
  const method = [...ui.find("#related").querySelectorAll("button")].find(item => item.textContent?.includes("Checkout.pay"))!;
  await ui.click(`#related [data-node="${method.dataset["node"]}"]`);
  await expectSource("tests/checkout.ts", 3, 8, 11);
  expect(ui.find("#related").textContent).toContain("POST /accepted");
  await ui.click("#related button");
  const call = pageSource.split("\n")[2]!.indexOf("this.request.post");
  await expectSource("tests/checkout.ts", 3, call, call + "this.request.post".length);
  expect(ui.find("#snippet").hidden).toBe(true);
  expect(JSON.stringify(h.messages)).not.toContain("confidential");
  await ui.click("#usage");
  expect(ui.find("#heading").textContent).toBe("Used by · POST /accepted");
  expect(ui.find("#canvas").textContent).toContain("Retail › Card › Visa");
  expect(ui.find("#canvas").textContent).not.toContain("Other client");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("Retail › Card › Visa");
  expect(ui.find("#results").textContent).not.toContain("Amex");
  await ui.click("#results button");
  expect(ui.find("#title").textContent).toBe("Retail › Card › Visa");

  await search("Other client", "Other client");
  expect(ui.find("#canvas").textContent).not.toContain("POST /accepted");
  await ui.click("#find");
  const methodQuery = ui.find<HTMLInputElement>("#query");
  methodQuery.value = "Checkout.pay";
  methodQuery.dispatchEvent(new ui.window.Event("input"));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain("Checkout.pay"));
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  await ui.click("#results button");
  expect(ui.find("#related").textContent).not.toContain("POST /accepted");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
  await ui.click("#usage");
  expect(ui.find("#heading").textContent).toBe("Used by · Checkout.pay");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("Retail › Card › Visa");
  expect(ui.find("#results").textContent).toContain("Other client");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(2);
  await ui.click("#results button:first-child");

  const save = vi.spyOn(vscode.window, "showSaveDialog");
  for (const format of ["full", "svg", "view", "evidence"] as const) {await h.send({ type: "export", format });}
  for (const action of [{ type: "save", replace: true }, { type: "cache", enabled: true }, { type: "cache", enabled: false },
    { type: "check" }, { type: "saved" }, { type: "live" }] as const) {await h.send(action);}
  await h.send({ type: "search", query: "POST /accepted", page: 0, filter: "evidence" });
  expect(h.view().scope).toBe("playwright");
  expect(h.messages.some(message => message.type === "results" && message.filter === "evidence")).toBe(false);
  expect(save).not.toHaveBeenCalled();
  expect(state.size).toBe(0);
  await expect(fs.stat(uri(graphPath).fsPath)).rejects.toMatchObject({ code: "ENOENT" });

  await fs.writeFile(uri("tests/checkout.spec.ts").fsPath, testSource.replace("Visa", "Mastercard"));
  opened.mockClear();
  await ui.click("#source");
  expect(opened).not.toHaveBeenCalled();
  expect(h.view().stale).toBe(true);
  await ui.click("#refresh");
  expect(ui.find("#source").disabled).toBe(false);
  expect(ui.find("#heading").textContent).toContain("Retail › Card › Mastercard");
});

it("keeps native request usage scoped to tests and setup with an unchanged fixture", async () => {
  await setupFiles({
    "tests/checkout.ts": checkoutClass,
    "tests/shop.spec.ts": [
      "import { test as base } from '@playwright/test';",
      "import { Checkout } from './checkout';",
      "const check = base.extend({",
      "  cart: async ({ request }, use) => use(new Checkout(request)),",
      "  patch: async ({ cart }, use) => { cart.pay = cart.cancel; await use(1); },",
      "  requestPatch: async ({ request }, use) => { mutate(request); await use(1); },",
      "});",
      "check.afterEach(async ({ cart }) => cart.pay());",
      "check('ordinary', async ({ cart }) => cart.pay());",
      "check('test rewrites cart', async ({ cart }) => { cart.pay = cart.cancel; });",
      "check('test rewrites request', async ({ cart, request }) => { request.post = replacement; await cart.pay(); });",
      "check('fixture rewrites cart', async ({ cart, patch }) => { await cart.pay(); });",
      "check('fixture escapes request', async ({ cart, requestPatch }) => { await cart.pay(); });",
      "check.describe('Before hook', () => {",
      "  check.beforeEach(async ({ cart }) => cart.pay());",
      "  check('available before rewrite', async ({ cart }) => { cart.pay = cart.cancel; });",
      "});",
    ].join("\n"),
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(h.view().total).toBe(6);
  await selectMapNode(ui, "POST /payments");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("ordinary");
  expect(ui.find("#results").textContent).toContain("Before hook › available before rewrite");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(2);
  await ui.click("#example");
  const test = [...ui.find("#results").querySelectorAll("button")].find(button => button.textContent?.includes("test rewrites cart"));
  await ui.click(`#results [data-node="${test!.dataset["node"]}"]`);
  await ui.click("#setup button:last-child");
  expect(ui.find("#title").textContent).toBe("afterEach");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
  expect(ui.find("#related").textContent).not.toContain("Checkout.pay");
});

it("keeps fixture requests scoped to the verified side of use", async () => {
  await setupFiles({ "tests/lifetime.spec.ts": [
    "import { test as base } from '@playwright/test';",
    "const check = base.extend({ cart: async ({ request }, use) => {",
    "  await request.post('/seed'); await use(1); await request.post('/cleanup');",
    "} });",
    "check('Ordinary', async ({ cart }) => {});",
    "check('Patched in test', async ({ cart, request }) => { request.post = replacement; });",
    "check.describe('Before fixture', () => {",
    "  check.beforeEach(async ({ request }) => { request.post = replacement; });",
    "  check('Patched before test', async ({ cart }) => {});",
    "});",
    "check.describe('Late demand', () => {",
    "  check.afterEach(async ({ cart }) => {});",
    "  check('Patched before demand', async ({ request }) => { request.post = replacement; });",
    "});",
    "check.describe('Early demand', () => {",
    "  check.beforeEach(async ({ cart }) => {});",
    "  check('Patched after demand', async ({ request }) => { request.post = replacement; });",
    "});",
  ].join("\n") });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  const callers = async (request: string) => {
    await selectMapNode(ui, request);
    await ui.click("#usage");
    await ui.click("#all-usage");
    return [...ui.find("#results").querySelectorAll("button span")].map(row => row.textContent);
  };
  expect(await callers("POST /cleanup")).toEqual(["Ordinary"]);
  expect(await callers("POST /seed")).toEqual(["Ordinary", "Patched in test", "Early demand › Patched after demand"]);
  await ui.click("#example");
  const row = [...ui.find("#results").querySelectorAll("button")].find(button => button.textContent?.includes("Patched in test"));
  await ui.click(`#results [data-node="${row!.dataset["node"]}"]`);
  await ui.click("#setup button");
  expect(ui.find("#related").textContent).toContain("POST /seed");
  expect(ui.find("#related").textContent).not.toContain("POST /cleanup");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
});

it("finds one source declaration for Playwright setup with different request evidence", async () => {
  await setupFiles({ "tests/variants.spec.ts": [
    "import { test as base } from '@playwright/test';",
    "const check = base.extend({ seed: async ({ request }, use) => { await request.post('/init'); await use(1); } });",
    "check.afterEach(async ({ seed, request }) => { await request.post('/finish'); });",
    "check('First', async ({}) => { let n = 0; n++; });",
    "check('Second', async ({}) => { let n = 0; n++; });",
    "check('Third', async ({}) => {});",
    "check('Patched', async ({ request }) => { request.post = replacement; });",
  ].join("\n") });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  for (const title of ["seed", "afterEach"]) {
    await ui.click("#find");
    const query = ui.find<HTMLInputElement>("#query");
    query.value = title;
    query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(ui.find("#results button")?.textContent).toContain(title));
    expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
    await ui.click("#results button");
    await ui.click("#usage");
    await ui.click("#all-usage");
    expect([...ui.find("#results").querySelectorAll("button span")].map(row => row.textContent)).toEqual(["First", "Second", "Third", "Patched"]);
  }
  await selectMapNode(ui, "POST /init");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect([...ui.find("#results").querySelectorAll("button span")].map(row => row.textContent)).toEqual(["First", "Second", "Third"]);
});

it("maps the effective automatic fixture when a derived Playwright test overrides its body", async () => {
  await setupFiles({ "tests/automatic.spec.ts": [
    "import { test as base } from '@playwright/test';",
    "const first = base.extend({ init: [async ({ request }, use) => { await request.get('/base'); await use(1); }, { auto: true }] });",
    "const second = first.extend({ init: async ({ request }, use) => { await request.get('/child'); await use(2); } });",
    "second('derived', async ({}) => {});",
    "first('base', async ({}) => {});",
  ].join("\n") });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(ui.find("#setup").textContent).toContain("init (auto)");
  expect(ui.find("#canvas").textContent).toContain("GET /child");
  expect(ui.find("#canvas").textContent).not.toContain("GET /base");
  await selectMapNode(ui, "GET /child");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("derived");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
});

it("keeps native fixture writes and imported configuration out of confirmed request callers", async () => {
  const fixture = ["import { test as base } from '@playwright/test';", "import { Checkout } from './checkout';",
    "export const test = base.extend({ cart: async ({ request }, use) => use(new Checkout(request)) });"].join("\n");
  await setupFiles({
    "tests/checkout.ts": checkoutClass,
    "tests/fixtures.ts": `${fixture}\nexport { test as alternate };\nexport const alias = test;\nexport const independent = test.extend({});`,
    "tests/scoped.spec.ts": [
      "import { test as check } from './fixtures';",
      "check.describe('Masked', () => {",
      "  check('Pay', ({ cart }) => cart.pay());",
      "  check('Cancel', ({ cart }) => cart.cancel());",
      "  check.beforeEach(({ cart }) => { cart.pay = cart.cancel; });",
      "});",
      "check.describe('Request masked', () => {",
      "  check('Uses client', ({ cart }) => cart.pay());",
      "  check.beforeEach(({ request }) => { request.post = replacement; });",
      "});",
      "check('Normal', ({ cart }) => cart.pay());",
    ].join("\n"),
    "tests/configured.spec.ts": "import { test } from './bridge'; test('Configured', ({ cart }) => cart.pay());",
    "tests/bridge.ts": "import { test as check } from './fixtures'; check.use({ cart: replacement }); export { check as test };",
    "tests/barrel.spec.ts": "import { test } from './barrel'; test('Barrel alias', ({ cart }) => cart.pay());",
    "tests/barrel.ts": "import { alternate as alter } from './fixtures.js'; alter.use({ cart: replacement }); export { test } from './fixtures';",
    "tests/converging.spec.ts": "import { test } from './converging'; test('Converging barrels', ({ cart }) => cart.pay());",
    "tests/converging.ts": "import { other } from './relay'; other.use({ cart: replacement }); export { test } from './fixtures';",
    "tests/extended-alias.spec.ts": "import { test } from './extended-alias'; test('Extended alternate', ({ cart }) => cart.pay());",
    "tests/extended-alias.ts": "import { other } from './relay'; const configured = other.extend({}).extend({}); configured.use({ cart: replacement }); export { test } from './fixtures';",
    "tests/relay.ts": "export { test as other } from './fixtures'; export { Checkout as Utility } from './checkout';",
    "tests/constant-alias.spec.ts": "import { test } from './constant-alias'; test('Constant alias', ({ cart }) => cart.pay());",
    "tests/constant-alias.ts": "import { alias } from './fixtures'; alias.use({ cart: replacement }); export { test } from './fixtures';",
    "tests/namespace.spec.ts": "import { test } from './namespace'; test('Namespace import', ({ cart }) => cart.pay());",
    "tests/namespace.ts": "import * as other from './fixtures'; other.test.use({ cart: replacement }); export { test } from './fixtures';",
    "tests/spec-namespace.spec.ts": "import { test } from './fixtures'; import * as other from './fixtures'; other.test.use({ cart: replacement }); test('Namespace override in spec', ({ cart }) => cart.pay());",
    "tests/independent.spec.ts": "import { test } from './independent'; test('Independent override', ({ cart }) => cart.pay());",
    "tests/independent.ts": "import { independent } from './fixtures'; independent.use({ cart: replacement }); export { test } from './fixtures';",
    "tests/unrelated.spec.ts": "import { test } from './unrelated'; test('Unrelated import', ({ request }) => request.get('/unrelated'));",
    "tests/unrelated.ts": "import { Utility, other } from './relay'; new Utility(mock); const unused = other.extend({}); export { test } from './fixtures';",
    "tests/side-effect.spec.ts": "import { test } from './side-effect'; test('Imported hook', ({ cart }) => cart.pay());",
    "tests/side-effect.ts": "import './register'; export { test } from './fixtures';",
    "tests/register.ts": "import { test } from './fixtures'; test.beforeEach(({ cart }) => { cart.pay = cart.cancel; });",
    "tests/prototype.spec.ts": [
      "import { test } from './fixtures'; import { Checkout as Page } from './checkout';",
      "test.beforeEach(async ({}) => { Page.prototype.pay = Page.prototype.cancel; });",
      "test('Prototype patch', ({ cart }) => cart.pay());",
    ].join("\n"),
    "tests/conditional.spec.ts": [
      "import { test as base } from '@playwright/test';",
      "const test = base.extend({ seed: [async ({ request }, use) => { await request.get('/conditional'); await use(1); },",
      "  { auto: process.env.SEED === 'yes' }] });",
      "test('Conditional setup', async ({}) => {});",
    ].join("\n"),
    "tests/bdd.spec.ts": "import { test } from './bdd'; test('Wrong runner', () => {});",
    "tests/bdd.ts": fixture.replace("@playwright/test", "playwright-bdd"),
    "tests/mutated.spec.ts": ["import { test as check, test as alias } from '@playwright/test';",
      "alias.beforeEach = replacement; check.beforeEach(() => {}); check('Ordinary', () => {});"].join("\n"),
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(h.view().total).toBe(17);
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/configured.spec.ts · A fixture extension could not be verified.");
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/barrel.spec.ts · A fixture extension could not be verified.");
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/side-effect.spec.ts · A fixture extension could not be verified.");
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/conditional.spec.ts · A fixture extension could not be verified.");
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/mutated.spec.ts · A request fixture override could not be verified.");
  await selectMapNode(ui, "POST /payments");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("Normal");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  for (const file of ["converging", "constant-alias", "namespace", "independent", "extended-alias"]) {
    expect(ui.find("#scan-gaps-list").textContent).toContain(`tests/${file}.spec.ts · A fixture extension could not be verified.`);
  }
  expect(ui.find("#scan-gaps-list").textContent).toContain("tests/spec-namespace.spec.ts · A custom fixture override could not be verified.");
  expect(ui.find("#scan-gaps-list").textContent).not.toContain("tests/unrelated.spec.ts");
  await selectMapNode(ui, "GET /unrelated");
  await selectMapNode(ui, "DELETE /payments");
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toContain("Masked › Cancel");
  expect(ui.find("#results").querySelectorAll("button")).toHaveLength(1);
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "GET /conditional";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toBe("No matches."));
  await ui.click("#example");
  expect(ui.find("#results").textContent).not.toContain("Wrong runner");
  const ordinary = [...ui.find("#results").querySelectorAll("button")].find(button => button.textContent?.includes("Ordinary"));
  await ui.click(`#results [data-node="${ordinary!.dataset["node"]}"]`);
  expect(ui.find("#setup").textContent).toBe("");
});

it("reports shadowing and skipped bodies without inventing an outer caller, and explains a zero-root scan", async () => {
  const unverified = {
    "default": "import check from '@playwright/test';",
    "namespace": "import * as playwright from '@playwright/test'; const check = playwright.test;",
    "quoted-export": "import { 'test' as check } from '@playwright/test';",
    "type-import": "import type { test as check } from '@playwright/test';",
    "type-specifier": "import { type test as check } from '@playwright/test';",
    "wrong-export": "import { expect as check } from '@playwright/test';",
    "wrapper": "import { test as check } from './wrapper';",
  };
  await setupFiles({
    "tests/shadows.spec.ts": [
      "import { test as check } from '@playwright/test';",
      "class Checkout { constructor(private request: unknown) {} pay() { this.request.post('/outer'); } }",
      "check('Outer', ({ request }) => new Checkout(request).pay());",
      "check.describe('Suite', () => {",
      "  class Checkout { pay() { this.request.post('/inner'); } }",
      "  check('Inner', ({ request }) => { new Checkout(request).pay(); check.step('deferred', () => request.get('/deferred')); });",
      "});",
      "check.describe('Shadowed suite', function check() { check('Fake', () => {}); });",
      "check.describe('Reassigned suite', () => { check = wrapper; check('Reassigned', () => {}); });",
      "function it() {} it('Lookalike', () => {});",
      "wrap('Unverified', () => check('Wrapped', () => {}));",
      "check.describe('Overridden', () => {",
      "  check.use({ request: otherClient });",
      "  check('Uses override', ({ request }) => { request.get('/override'); new Checkout(request).pay(); });",
      "});",
    ].join("\n"),
    "mutation/checkout.spec.ts": [
      "import { test as check, test as other } from '@playwright/test';",
      "check.describe('Body shadow', () => { { var other = { describe: () => {} }; } other.describe = () => {}; });",
      "check.describe('Local shadow', function other() { other.describe = wrap; check('Visible', () => {}); });",
      "check.describe('Mutator', () => { other.describe = wrap; });",
      "check.describe('Shared mutation', () => { check('Invented', () => {}); });",
    ].join("\n"),
    ...Object.fromEntries(Object.entries(unverified).map(([name, statement]) =>
      [`excluded/${name}.spec.ts`, `${statement} check('Unverified ${name}', () => {});`])),
    "excluded/invalid.spec.ts": "const = ;",
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#scan");
  await h.send({ type: "save", replace: false });
  await h.send({ type: "cache", enabled: true });
  const saved = await fs.readFile(uri(graphPath).fsPath, "utf8");
  const [cacheKey, selection] = [...state][0]!;
  const cachedFile = path.join(storage, cacheKey, graphPath);
  const cachedGraph = await fs.readFile(cachedFile, "utf8");
  const scan = async (path: string) => {
    await ui.click("#paths-open");
    const source = ui.find<HTMLSelectElement>("#paths-source");
    source.value = "playwright";
    source.dispatchEvent(new ui.window.Event("change"));
    ui.find<HTMLInputElement>("#playwright-path").value = path;
    await ui.click("#paths-scan");
  };
  await scan("tests/**/*.spec.ts");
  expect(h.view().total).toBe(3);
  expect(ui.find("#scan-gaps-list").textContent).toContain("shadowed or reassigned binding");
  expect(ui.find("#scan-gaps-list").textContent).toContain("wrapper, hook, modifier or nested declaration");
  expect(ui.find("#scan-gaps-list").textContent).toContain("A request fixture override could not be verified.");
  await ui.click("#example");
  expect(ui.find("#results").textContent).toContain("Suite › Inner");
  expect(ui.find("#results").textContent).not.toMatch(/Fake|Reassigned|Lookalike|Wrapped/);
  await ui.click("#results button:last-child");
  expect(ui.find("#title").textContent).toBe("Overridden › Uses override");
  expect(ui.find("#canvas").textContent).toContain("Checkout.pay");
  expect(ui.find("#canvas").textContent).not.toMatch(/\/override|\/outer/);
  await ui.click("#example");
  await ui.click("#results button:nth-child(2)");
  expect(ui.find("#title").textContent).toBe("Suite › Inner");
  expect(ui.find("#call-gaps").textContent).toContain("1 skipped nested body");
  expect(ui.find("#canvas").textContent).not.toMatch(/Checkout\.pay|\/inner|\/outer|\/deferred/);
  await ui.click("#example");
  await ui.click("#results button:first-child");
  expect(ui.find("#title").textContent).toBe("Outer");
  expect(ui.find("#canvas").textContent).toContain("POST /outer");
  const request = [...ui.find("#canvas").querySelectorAll("g[data-node]")].find(node =>
    node.querySelector("title")?.textContent?.startsWith("POST /outer"))!;
  await h.send({ type: "select", id: request.getAttribute("data-node")! });
  await ui.click("#usage");
  expect(ui.find("#canvas").textContent).toContain("Outer");
  expect(ui.find("#canvas").textContent).not.toMatch(/Inner|Uses override/);

  await scan("mutation");
  expect(ui.find("#scan-gaps-list").textContent).toContain("A test or suite uses a shadowed or reassigned binding.");
  await ui.click("#example");
  expect(ui.find("#results").textContent).toContain("Local shadow › Visible");
  expect(ui.find("#results").textContent).not.toMatch(/Invented|Shared mutation/);
  await ui.click("#results button");
  expect(ui.find("#title").textContent).toBe("Local shadow › Visible");

  await scan("excluded");
  expect(h.view()).toMatchObject({ scope: "playwright", total: 0, skippedFiles: { total: Object.keys(unverified).length + 1 } });
  expect(ui.find("#empty-help").textContent).toContain("Review the files with incomplete analysis.");
  expect(ui.find("#scan-gaps-list").textContent).toContain("excluded/invalid.spec.ts · Could not parse this file.");
  for (const name of Object.keys(unverified)) {
    expect(ui.find("#scan-gaps-list").textContent).toContain(`excluded/${name}.spec.ts · No direct test import from @playwright/test.`);
  }
  await scan("no-matching-tests");
  expect(h.view()).toMatchObject({ scope: "playwright", total: 0, skippedFiles: { total: 0 } });
  expect(ui.find("#scan-gaps").hidden).toBe(true);
  expect(ui.find("#empty-help").textContent).toContain("Check the test folder or glob in Scan paths.");
  await h.send({ type: "cache", enabled: false });
  await h.send({ type: "save", replace: true });
  expect(state.get(cacheKey)).toBe(selection);
  expect(await fs.readFile(cachedFile, "utf8")).toBe(cachedGraph);
  expect(await fs.readFile(uri(graphPath).fsPath, "utf8")).toBe(saved);
});

it("withholds requests when a fixture escape or competing constructor assignment makes their origin uncertain", async () => {
  const overrides = [
    ["computed", "test['use']({ request: mock });"],
    ["alias", "const another = test; another.use({ request: mock });"],
    ["escape", "configure(test);"],
    ["renamed-import", "import { test as configure } from '@playwright/test'; configure.use({ request: mock });"],
    ["namespace", "import * as pw from '@playwright/test'; pw.test.use({ request: mock });"],
    ["default-import", "import pw from '@playwright/test'; pw.use({ request: mock });"],
    ["commonjs", "const { test: configure } = require('@playwright/test'); configure.use({ request: mock });"],
  ] as const;
  const playwright = "import { test } from '@playwright/test';";
  await setupFiles({
    ...Object.fromEntries(overrides.map(([name, change]) => [`tests/${name}.spec.ts`, [
      playwright, change, `test('${name}', ({ request }) => request.get('/unverified-${name}'));`,
    ].join("\n")])),
    "tests/constructor.spec.ts": [
      playwright,
      "class Basket { constructor(private request: any, alternate: any) { this.request = alternate; } pay() { this.request.post('/wrong'); } }",
      "test('Redirected', ({ request }) => new Basket(request, mock).pay());",
      "class Orders { constructor(private request: any) {} pay() { this.request.post('/order'); } }",
      "test('Mock consumer', () => new Orders(mock).pay());",
      "test('Request consumer', ({ request }) => new Orders(request).pay());",
    ].join("\n"),
    "tests/configuration.spec.ts": [
      "import { test, expect } from '@playwright/test';",
      "test.describe.configure({ mode: 'parallel' });",
      "test.setTimeout(5000);",
      "test.use({ locale: 'en-US' });",
      "test('Ordinary request', ({ request }) => { expect(true).toBe(true); request.get('/ordinary'); });",
    ].join("\n"),
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  expect(h.view().total).toBe(overrides.length + 4);
  for (const [name] of overrides) {
    expect(ui.find("#scan-gaps-list").textContent).toContain(`tests/${name}.spec.ts · A request fixture override could not be verified.`);
  }
  const choose = async (title: string) => {
    await ui.click("#example");
    const row = [...ui.find("#results").querySelectorAll("button")].find(button => button.querySelector("span")?.textContent === title);
    expect(row).toBeDefined();
    await ui.click(`#results [data-node="${row!.dataset["node"]}"]`);
    expect(ui.find("#title").textContent).toBe(title);
  };
  await choose("Ordinary request");
  expect(ui.find("#scan-gaps-list").textContent).not.toContain("tests/configuration.spec.ts");
  expect(ui.find("#canvas").textContent).toContain("GET /ordinary");
  for (const [name] of overrides) {
    await choose(name);
    expect(ui.find("#canvas").textContent).not.toContain("GET /unverified");
    expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
  }
  await choose("Redirected");
  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("Basket.pay");
  expect(ui.find("#canvas").textContent).not.toContain("POST /wrong");
  expect(ui.find("#call-gaps").textContent).toContain("1 unresolved call or read");
  await choose("Mock consumer");
  expect(ui.find("#canvas").textContent).not.toContain("POST /order");
  await choose("Request consumer");
  expect(ui.find("#canvas").textContent).toContain("POST /order");
});

it("keeps suite mutations and omitted alias calls visible in incomplete Playwright analysis", async () => {
  const playwright = "import { test as swim, test as dive } from '@playwright/test';";
  const mutations = {
    block: "swim.describe('Bridge', () => { { const dive = 1; } dive.describe = () => {}; });",
    expression: "swim.describe('Bridge', () => dive.describe = () => {});",
    satisfies: "swim.describe('Bridge', (() => { dive.describe = () => {}; }) satisfies () => void);",
    parameter: "swim.describe('Bridge', (set = (dive.describe = () => {})) => { var dive; });",
    dynamic: "const name = 'Bridge'; swim.describe(name, () => { dive.describe = () => {}; });",
    default: "import other from '@playwright/test'; other.describe = () => {};",
    quoted: "import { 'test' as other } from '@playwright/test'; other.describe = () => {};",
    namespace: "import * as pw from '@playwright/test'; pw.test.describe = () => {};",
  };
  const skipped = {
    optional: "dive?.('Coral', () => {});",
    computed: "const name = 'Coral'; dive['only'](name, () => {});",
  };
  await setupFiles({
    ...Object.fromEntries(Object.entries(mutations).map(([name, change]) => [`tests/${name}.spec.ts`, [playwright, change,
      `swim.describe('Deep', () => { dive('Diver ${name}', ({ request }) => request.post('/diver')); });`,
      `dive('Ordinary ${name}', () => {});`,
    ].join("\n")])),
    ...Object.fromEntries(Object.entries(skipped).map(([name, change]) => [`tests/${name}.spec.ts`, [playwright, change,
      `swim('Basic ${name}', ({ request }) => request.get('/basic-${name}'));`,
    ].join("\n")])),
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  const source = ui.find<HTMLSelectElement>("#paths-source");
  source.value = "playwright";
  source.dispatchEvent(new ui.window.Event("change"));
  ui.find<HTMLInputElement>("#playwright-path").value = "tests";
  await ui.click("#paths-scan");
  await ui.click("#example");
  const titles = ui.find("#results").textContent;
  const gapRows = [...ui.find("#scan-gaps-list").querySelectorAll("li")];
  const gapFor = (name: string) => gapRows.find(row => row.textContent?.startsWith(`tests/${name}.spec.ts ·`))?.textContent ?? "";
  for (const name of Object.keys(mutations)) {
    expect.soft(titles).toContain(`Ordinary ${name}`);
    expect.soft(titles).not.toContain(`Deep › Diver ${name}`);
    expect.soft(gapFor(name)).toContain("A test or suite uses a shadowed or reassigned binding.");
  }
  for (const name of Object.keys(skipped)) {
    expect.soft(titles).toContain(`Basic ${name}`);
    expect.soft(gapFor(name)).toContain("A wrapper, hook, modifier or nested declaration could not be mapped.");
  }
  expect(titles).not.toContain("Coral");
  const row = [...ui.find("#results").querySelectorAll("button")].find(button => button.textContent?.includes("Basic optional"))!;
  await ui.click(`#results [data-node="${row.dataset["node"]}"]`);
  expect(ui.find("#canvas").textContent).toContain("GET /basic-optional");
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "GET /basic-optional";
  query.dispatchEvent(new ui.window.Event("input"));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain("GET /basic-optional"));
  query.value = "POST /diver";
  query.dispatchEvent(new ui.window.Event("input"));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toBe("No matches."));
});

async function discovered(...files: string[]) {
  const controller = new FakeTestController();
  const parser = FeatureParser.create();
  const features = await Promise.all(files.map(async (filePath) => {
    const text = await fs.readFile(filePath, "utf8");
    return parser.parseFeatureContent(text)!.scenarios.map((item) => ({ ...item, filePath }));
  }));
  const versions = new Map(files.map((file) => [file, sourceFileVersion(file)]));
  const testIdToScenarioMap = new Map(features.flat().map((item) => {
    const id = `${item.filePath}:${item.lineNumber}`;
    const leaf = controller.createTestItem(id, item.name, vscode.Uri.file(item.filePath));
    leaf.range = new vscode.Range(item.lineNumber - 1, 0, item.lineNumber - 1, 0);
    controller.items.add(leaf);
    return [id, item];
  }));
  return (root: vscode.WorkspaceFolder) => discoveredScenarios(root, controller as unknown as vscode.TestController, {
    hasCurrentDiscovery: true, testIdToScenarioMap, sourceVersionFor: (item) => versions.get(item.uri!.fsPath),
  });
}

async function useMatchingWorker() {
  matchingWorker = path.join(directory, "framework-map-worker.cjs");
  await build({ entryPoints: [path.resolve(__dirname, "../../framework-map/worker.ts")],
    outfile: matchingWorker, bundle: true, platform: "node" });
}

it("masks protected request values before shortening labels in the diagram, search and export", async () => {
  await useMatchingWorker();
  const value = "TESTCODE742";
  const fixturePrefix = "/x".repeat(142);
  const methodPrefix = "/y".repeat(142);
  const fixtureTitle = `GET ${fixturePrefix}/[redacted]…`;
  const methodTitle = `GET ${methodPrefix}/[redacted]…`;
  await setupFiles({
    "pay.feature": ["Feature: Flight", "  Scenario: Board", "    When I board", "  Scenario Outline: Depart",
      "    When I depart", "    Examples:", "      | api_key |", `      | ${value} |`].join("\n"),
    "checkout.steps.ts": ["import { createBdd, test as base } from 'playwright-bdd';", "import { Flight } from './flight';",
      "export const test = base.extend({});", "const { When } = createBdd(test);", "When('I board', () => new Flight().board());"].join("\n"),
    "flight.ts": `export class Flight { async board() { await this.request.get('${methodPrefix}/${value}/end'); } }`,
    "depart.steps.ts": ["import { createBdd } from 'playwright-bdd';", "import { test as base } from './checkout.steps';",
      "const test = base.extend({",
      `  tower: [async ({ request }, use) => { await request.get('/check/${value}'); await request.get('${fixturePrefix}/${value}/end'); await use(true); }, { auto: true }],`,
      "});", "const { When } = createBdd(test);", "When('I depart', () => {});"].join("\n"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Board");
  expect(ui.find("#canvas").textContent).toContain("GET /check/[redacted]");
  expect(ui.find("#canvas").textContent).toContain(fixtureTitle);
  expect(ui.find("#canvas").textContent).toContain(methodTitle);
  expect(ui.find("#canvas").textContent).not.toContain("TESTCODE74");
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "/x/x/";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain(fixtureTitle));
  expect(ui.find("#results").textContent).not.toContain("TESTCODE74");
  await ui.click("#picker-close");

  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain(fixtureTitle);
  expect(ui.find("#canvas").textContent).toContain(methodTitle);
  const destination = path.join(directory, "flight.json");
  vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValueOnce(vscode.Uri.file(destination));
  await ui.click("#export");
  ui.find<HTMLInputElement>('input[value="full"]').checked = true;
  await ui.click("#export-save");
  const json = await fs.readFile(destination, "utf8");
  expect(json).not.toContain("TESTCODE74");
  const { nodes } = JSON.parse(json) as MapGraph;
  expect(nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "API request", title: fixtureTitle, file: "depart.steps.ts", line: 4 }),
    expect.objectContaining({ type: "API request", title: methodTitle, file: "flight.ts", line: 1 }),
    expect.objectContaining({ type: "Fixture", title: "tower (auto)", file: "depart.steps.ts", line: 4 }),
  ]));
  const strict = await scanFramework(folder(project, 0), config, FeatureParser.create(), new AbortController().signal);
  expect(JSON.parse(strict.json)).toEqual(JSON.parse(json));
});

it.each([
  ["a filtered segment", "DemoQ728W9/Xa12=", "DemoQ728W9/Xa12="],
  ["an encoded segment", "DemoQ728W9/Xa12=", "DemoQ728W9/Xa12%3D"],
  ["a query delimiter", "DemoQ728W9?Xa12=", "DemoQ728W9?Xa12="],
  ["an encoded query value", "DemoQ728W9?Xa12=", "DemoQ728W9?Xa12%3D"],
  ["a fragment delimiter", "DemoQ728W9#Xa12=", "DemoQ728W9#Xa12="],
])("masks a protected path prefix when request projection loses %s", async (_kind, value, literal) => {
  await useMatchingWorker();
  await setupFiles({
    "pay.feature": ["Feature: Flight", "  Scenario: Board", "    When I board", "  Scenario Outline: Depart", "    When I depart",
      "    Examples:", "      | password |", `      | ${value} |`].join("\n"),
    "checkout.steps.ts": ["import { createBdd, test as base } from 'playwright-bdd';", "const test = base.extend({",
      "  tower: [async ({ request }, use) => {",
      `    await request.get('/checkout/${literal}/final');`,
      `    await request.get('${"/p".repeat(142)}/${literal}/extra');`,
      `    await request.get('/orders?sample=${encodeURIComponent(value)}');`,
      `    await request.get('ftp://host.test/${literal}');`,
      "    await use(true);", "  }, { auto: true }],", "});", "const { When } = createBdd(test);", "When('I board', () => {});"].join("\n"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Board");
  expect(ui.find("#canvas").textContent).toContain("GET /orders");
  expect(ui.find("#canvas").textContent).not.toContain("DemoQ728");
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "redacted";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain("[redacted]"));
  expect(ui.find("#results").textContent).not.toContain("DemoQ728");
  await ui.click("#picker-close");
  await ui.click("#scan");
  expect(ui.find("#canvas").textContent).toContain("GET /orders");
  expect(ui.find("#canvas").textContent).not.toContain("DemoQ728");

  const { json, graph } = await scanFramework(folder(project, 0), config, FeatureParser.create(), new AbortController().signal);
  expect(json).not.toContain("DemoQ728");
  expect(graph.nodes.filter(node => node.type === "API request").map(({ line, title }) => [line, title])).toEqual([
    [4, "[redacted]"], [5, "[redacted]"], [6, "GET /orders"],
  ]);
});

it("masks shortened code labels in focus when the feature has protected values", async () => {
  await useMatchingWorker();
  const name = "setup".padEnd(289, "x") + "TESTCODE742";
  await setupFiles({
    "pay.feature": ["Feature: Flight", "  Scenario: Board", "    When I board", "  Scenario Outline: Depart", "    When I depart",
      "    Examples:", "      | api_key |", "      | TESTCODE742 |"].join("\n"),
    "checkout.steps.ts": ["import { createBdd, test as base } from 'playwright-bdd';", "const test = base.extend({",
      `  ${name}: [async ({}, use) => use(true), { auto: true }],`,
      "});", "const { When } = createBdd(test);", "When('I board', () => {});"].join("\n"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Board");
  expect(ui.find("#setup").textContent).toContain("[redacted]checkout.steps.ts:3");
  expect(ui.find("#canvas").textContent).not.toContain("TESTCODE74");
});

it("keeps a sibling test instance's automatic fixture in the focused map", async () => {
  await useMatchingWorker();
  const combo = [
    "Feature: Combo payments", "  Scenario: Combo sale", "    When I pay",
    "  @returns", "  Rule: Returns", "    Background:", "      When I prepare a return",
    "    Scenario Outline: Combo return <api_key>", '      And I refund "<api_key>"',
    "      Examples:", "        | api_key |", "        | BOARDKEY345 |",
    ...Array.from({ length: 40 }, (_, index) => `        | private-example-${index} |`),
  ].join("\n");
  const refund = [
    "import { createBdd } from 'playwright-bdd';", "import { test as pay } from './checkout.steps';", "",
    "const test = pay.extend({",
    "  audit: [async ({ request }, use) => { await request.get('/audit'); await request.get('/check/BOARDKEY345'); await use(true); }, { auto: true }],",
    "  refundReceipt: async ({ request }, use) => { await request.get('/receipt'); await use(true); },",
    "});",
    "const { When } = createBdd(test, { tags: '@returns' });",
    "const { Before } = createBdd(pay, { tags: '@returns' });",
    "Before({ name: 'Return preparation' }, async ({ request }) => { await request.get('/prepare'); });",
    "async function refund({ request, refundReceipt }) { await request.get('/refund'); }",
    'When(/^I refund "BOARDKEY345"$/, refund);',
  ].join("\n");
  await setupFiles({
    "pay.feature": "Feature: Payments\n  Scenario: Sale\n    When I pay",
    "refund.feature": "Feature: Four eyes\n  Scenario: Review a return\n    When I review a return",
    "combo.feature": combo,
    "playwright.config.ts": configSource("'**/*.steps.ts', matchKeywords: true"),
    "checkout.steps.ts": ["import { createBdd, test as base } from 'playwright-bdd';",
      "export const test = base.extend({});", "const { When } = createBdd(test);",
      "When('I pay', async ({ request }) => { await request.get('/pay'); });",
      "When('I review a return', () => {});"].join("\n"),
    "refund.steps.ts": refund,
  });
  const file = uri("combo.feature").fsPath;
  const sale = uri("pay.feature").fsPath;
  let choices = await discovered(file, sale);
  const h = open(undefined, root => choices(root));
  const ui = await mount(h.host);
  const focus = async (id: string) => {
    await ui.click("#focus");
    const row = `#results [data-node="${id}"]`;
    if (!ui.find(row)) {await ui.click("#next");}
    await ui.click(row);
  };
  const cards = () => ui.find("#canvas").textContent;
  const assertComboSetup = () => {
    expect(ui.find("#heading").textContent, ui.find("#notice").textContent ?? undefined).toBe("Combo sale");
    expect(ui.find("#setup").textContent).toContain("audit (auto)refund.steps.ts:5");
    expect(cards()).toContain("GET /audit");
    expect(cards()).toContain("GET /check/[redacted]");
    expect(cards()).not.toMatch(/Combo return|I refund|I prepare|GET \/refund|refundReceipt|GET \/receipt|Return preparation|GET \/prepare/);
  };
  const read = vi.spyOn(evidence, "readDefectFile");
  await focus("scenario:combo.feature:2");
  assertComboSetup();
  expect(ui.find("#counts").textContent).toContain("1 scenario ·");
  expect(read.mock.calls.map(([ref]) => ref.file).filter(file => file.endsWith(".feature"))).toEqual([file]);
  expect(JSON.stringify(h.messages)).not.toContain("BOARDKEY345");
  await ui.click("#find");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "/check/";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(ui.find("#results").textContent).toContain("GET /check/[redacted]"));
  expect(ui.find("#results").textContent).not.toContain("BOARDKEY345");
  await ui.click("#picker-close");
  await ui.click("#setup button");
  expect(ui.find("#source").textContent).toBe("refund.steps.ts:5");
  expect(ui.find("#snippet").hidden).toBe(true);
  expect(ui.find("#related").textContent).toContain("GET /audit");
  const range = new vscode.Range(4, 0, 4, refund.split("\n")[4]!.length);
  const document = { uri: uri("refund.steps.ts"), isDirty: false, lineCount: refund.split("\n").length, lineAt: vi.fn(() => ({ range })) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: uri("refund.steps.ts").fsPath }));
  expect(document.lineAt).toHaveBeenCalledExactlyOnceWith(4);
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });

  await ui.click("#scan");
  assertComboSetup();
  await focus("scenario:combo.feature:2");
  assertComboSetup();
  await focus("scenario:pay.feature:2");
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(cards()).toContain("GET /pay");
  expect(cards()).not.toContain("GET /audit");

  await fs.writeFile(file, combo.replace("  @returns", "  @other"));
  choices = await discovered(file, sale);
  await focus("scenario:combo.feature:2");
  expect(ui.find("#heading").textContent).toBe("Combo sale");
  expect(cards()).not.toContain("GET /audit");
  await fs.writeFile(file, combo);
  choices = await discovered(file, sale);
  await focus("scenario:combo.feature:2");
  assertComboSetup();

  const hookOnly = refund.replace("{ When } = createBdd(test", "{ When } = createBdd(pay")
    .replace("{ Before } = createBdd(pay", "{ Before } = createBdd(test");
  await fs.writeFile(uri("refund.steps.ts").fsPath, hookOnly);
  await ui.click("#refresh");
  assertComboSetup();

  await fs.writeFile(uri("refund.steps.ts").fsPath, hookOnly.replace("{ auto: true }", "{ auto: false }"));
  await ui.click("#refresh");
  expect(ui.find("#heading").textContent).toBe("Combo sale");
  expect(cards()).not.toContain("GET /audit");
});

it("keeps focus usable and reports incomplete setup when matching siblings hits a limit", async () => {
  await useMatchingWorker();
  await setupFiles({
    "pay.feature": ["Feature: Payments", "  Scenario: Sale", "    When I pay", "  Scenario: Return", "    When I return",
      "  Scenario: Large return", `    When ${"x".repeat(4097)}`].join("\n"),
    "refund.steps.ts": ["import { createBdd, test as base } from 'playwright-bdd';",
      "const test = base.extend({ audit: [async ({ request }, use) => { await request.get('/audit'); await use(true); }, { auto: true }] });",
      "const { When } = createBdd(test);", "When('I return', () => {});"].join("\n"),
  });
  const file = uri("pay.feature").fsPath;
  let choices = await discovered(file);
  const h = open(undefined, root => choices(root));
  const ui = await mount(h.host);
  const focusSale = async () => {
    await ui.click("#focus");
    await ui.click('#results [data-node="scenario:pay.feature:2"]');
  };
  await focusSale();
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(ui.find("#notice").textContent).toContain("Automatic fixture setup is incomplete.");
  expect(ui.find("#steps").textContent).toContain("When I paycheckout.steps.ts:2");
  expect(ui.find("#canvas").textContent).not.toContain("GET /audit");
  await ui.click("#gherkin");
  expect(ui.find("#source").textContent).toBe("checkout.steps.ts:2");
  expect(ui.find("#source").disabled).toBe(false);
  expect(ui.find("#notice").textContent).toContain("Automatic fixture setup is incomplete.");

  const text = await fs.readFile(file, "utf8");
  await fs.writeFile(file, text.split("\n").slice(0, 5).join("\n"));
  choices = await discovered(file);
  await focusSale();
  expect(ui.find("#notice").textContent).toBe("");
  expect(ui.find("#canvas").textContent).toContain("GET /audit");
});

it.each([
  ["nodes", 49_996, ["When('I pay', async ({ request }) => { await request.get('/pay'); });"], { nodes: 49_999, edges: 99_993 }],
  ["edges", 1000, Array.from({ length: 99 }, () => "When('I pay', () => {});"), { nodes: 1100, edges: 100_000 }],
])("keeps focus usable when sibling fixtures would exceed the graph limit for %s", async (_limit, steps, registrations, graphSize) => {
  await useMatchingWorker();
  await setupFiles({
    "pay.feature": "Feature: Payments\n  Scenario: Sale\n" + "    When I pay\n".repeat(steps) + "  Scenario: Return\n    When I return",
    "checkout.steps.ts": ["import { createBdd } from 'playwright-bdd';", "const { When } = createBdd();", ...registrations].join("\n"),
    "refund.steps.ts": ["import { createBdd, test as base } from 'playwright-bdd';",
      "const test = base.extend({ audit: [async ({ request }, use) => { await request.get('/audit'); await use(true); }, { auto: true }] });",
      "const { When } = createBdd(test);", "When('I return', () => {});"].join("\n"),
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(ui.find("#notice").textContent).toContain("Automatic fixture setup is incomplete.");
  expect(ui.find("#steps").textContent).toContain("When I pay");
  expect(ui.find("#setup").textContent).not.toContain("audit (auto)");
  expect(ui.find("#canvas").textContent).not.toContain("GET /audit");
  expect(ui.find("#source").disabled).toBe(false);
  expect(h.view()).toMatchObject(graphSize);
}, 15_000);

it.each([
  ["an indirect import", "import { When } from '@acme/airport';", 2],
  ["a dynamic world fixture", ["import { createBdd, test } from 'playwright-bdd';",
    "const { When } = createBdd(test, { worldFixture: getWorldName() });"].join("\n"), 2],
])("keeps the fixture setup gap from a sibling using %s", async (_kind, registration, line) => {
  await useMatchingWorker();
  await setupFiles({
    "pay.feature": "Feature: Payments\n  Scenario: Sale\n    When I pay\n  Scenario: Return\n    When I return",
    "refund.steps.ts": `${registration}\nWhen('I return', () => {});`,
  });
  const h = open(undefined, await discovered(uri("pay.feature").fsPath));
  const ui = await mount(h.host);
  const marker = `Fixtures not readrefund.steps.ts:${line}`;
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(ui.find("#setup").textContent).toContain(marker);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Sale");
  expect(ui.find("#setup").textContent).toContain(marker);
  expect(ui.find("#canvas").textContent).not.toContain("I return");
});

it("scans chosen app paths with shared steps, refreshes that scope and restores the full folder", async () => {
  await setupFiles({ "shop/pay.feature": scenario("Shop"), "returns/refund.feature": scenario("Returns"),
    "returns/refund.steps.ts": "Then('a receipt appears', async () => {});" });
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  const apps = ["returns/**/*.feature", "shop/**/*.feature"];
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "testFilePattern" ? apps
    : key === "stepDefinitionPaths" ? ["returns/**/*.ts", "checkout.steps.ts"] : fallback);
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  await ui.click("#feature-paths input");
  await ui.click("#step-paths input");
  await ui.click("#paths-scan");
  expect(h.view()).toMatchObject({ scope: "paths", total: 1, canStore: false, diagram: { scenario: { title: "Shop" } } });
  expect(ui.find("#banner").textContent).toContain("Selected paths");
  expect(ui.find("#steps").textContent).toContain("Missing definition");
  await ui.click("#steps button");
  expect(h.view().diagram?.selected).toMatchObject({ file: "checkout.steps.ts", line: 2 });
  await ui.click("#refresh");
  expect(h.view()).toMatchObject({ scope: "paths", total: 1 });
  await ui.click("#paths-open");
  expect(ui.find<HTMLInputElement>("#feature-paths input").checked).toBe(false);
  await ui.click("#paths-close");
  await ui.click("#scan");
  expect(h.view()).toMatchObject({ scope: "full", total: 2, canStore: true });
  expect(ui.find("#steps").textContent).toContain("returns/refund.steps.ts");
});

it("narrows the default glob to literal folders without changing the full snapshot or cache", async () => {
  await setupFiles({ "apps/shop/pay.feature": scenario("Shop"), "apps/other/pay.feature": scenario("Other") });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#scan");
  await ui.click("#storage-open");
  await ui.click("#save");
  await ui.click("#cache");
  await ui.click("#storage-close");
  const prior = new Map(state);
  const [key] = state.keys();
  const cache = path.join(storage, key!, graphPath);
  const saved = path.join(project, graphPath);
  const full = await fs.readFile(saved, "utf8");
  expect(await fs.readFile(cache, "utf8")).toBe(full);
  await ui.click("#paths-open");
  await ui.click("#step-paths input");
  await ui.click("#paths-scan");
  expect(ui.find("#paths-error").textContent).toContain("Select a feature path");
  await ui.click("#step-paths input");
  const folders = ui.find<HTMLTextAreaElement>("#feature-folders");
  folders.value = "../outside";
  await ui.click("#paths-scan");
  expect(ui.find("#paths-error").textContent).toContain("relative folders");
  folders.value = "apps/shop\napps/shop\n";
  await ui.click("#paths-scan");
  expect(h.view()).toMatchObject({ scope: "paths", cached: true, total: 1, diagram: { scenario: { title: "Shop" } } });
  expect(ui.find("#storage-open").disabled).toBe(true);
  expect(ui.find("#export").disabled).toBe(true);
  await h.send({ type: "cache", enabled: false });
  await h.send({ type: "cache", enabled: true });
  await h.send({ type: "save", replace: true });
  await h.send({ type: "export", format: "full" });
  expect(state).toEqual(prior);
  expect(await fs.readFile(cache, "utf8")).toBe(full);
  expect(await fs.readFile(saved, "utf8")).toBe(full);
  await ui.click("#paths-open");
  expect(folders.value).toBe("apps/shop");
  await ui.click("#paths-close");
  await h.send({ type: "root", index: 1 });
  await ui.click("#paths-open");
  expect(folders.value).toBe("");
});

it("lets the user replace a folder filter after the default feature pattern is removed", async () => {
  await setupFiles({ "shop/pay.feature": scenario("Shop"), "returns/pay.feature": scenario("Returns") });
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  let patterns = [featurePattern];
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "testFilePattern" ? patterns : fallback);
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#paths-open");
  ui.find<HTMLTextAreaElement>("#feature-folders").value = "shop";
  await ui.click("#paths-scan");
  expect(h.view().diagram?.scenario.title).toBe("Shop");
  patterns = ["returns/**/*.feature", "shop/**/*.feature"];
  await ui.click("#refresh");
  expect(h.view().notice).toContain("Scan paths changed");
  await ui.click("#paths-open");
  expect(ui.find("#folder-options").hidden).toBe(true);
  await ui.click("#feature-paths input");
  await ui.click("#paths-scan");
  expect(h.view().diagram?.scenario.title).toBe("Returns");
});

it("checks path requests against the current folder and rejects paths withdrawn before refresh", async () => {
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  let patterns = [featurePattern];
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "testFilePattern" ? patterns : fallback);
  const h = open();
  const ui = await mount(h.host);
  const paths = { features: patterns, steps: [stepPattern], folders: [] };
  await h.send({ type: "scan-paths", index: 1, paths });
  for (const change of [{ features: ["other/**"] }, { steps: ["outside/*.ts"] }, { steps: [] }]) {
    await h.send({ type: "scan-paths", index: 0, paths: { ...paths, ...change } });
    expect(h.view().notice).toContain("Scan paths changed");
  }
  expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  await h.send({ type: "scan-paths", index: 0, paths });
  patterns = ["other/*.feature"];
  await ui.click("#refresh");
  expect(h.view()).toMatchObject({ stale: true, notice: expect.stringContaining("Scan paths changed") });
  await h.send({ type: "scan-paths", index: 0, paths: { ...paths, features: patterns, folders: ["apps"] } });
  expect(h.view().notice).toContain("Scan paths changed");
  patterns = [];
  await ui.click("#paths-open");
  expect(h.view().notice).toContain("testFilePattern");
  await ui.click("#scan");
  expect(h.view().notice).toContain("testFilePattern");
});

it("rechecks dirty Testing discovery on focused refresh and still refuses a replaced target", async () => {
  const payment = uri("pay.feature").fsPath;
  const original = await discovered(payment);
  let dirty = false;
  let current = original;
  const load = vi.fn(async () => {current = await discovered(payment); dirty = false;});
  const h = open(undefined, root => dirty ? undefined : current(root), load);
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click("#results button");
  dirty = true;
  await fs.unlink(uri("refund.feature").fsPath);
  await ui.click("#refresh");
  expect(h.view()).toMatchObject({ stale: false, scope: "focus", diagram: { scenario: { title: "Pay by card" } } });
  expect(load).toHaveBeenCalledOnce();
  dirty = true;
  await fs.writeFile(payment, scenario("Replace order"));
  await ui.click("#refresh");
  expect(load).toHaveBeenCalledTimes(2);
  expect(h.view()).toMatchObject({ stale: true, notice: focusUnavailable });
  expect(ui.find("#source").disabled).toBe(true);
});

it("refreshes dirty Testing discovery when Focus opens and keeps the matching source line", async () => {
  const discover = await discovered(uri("refund.feature").fsPath);
  let dirty = true;
  const load = vi.fn(async () => {dirty = false;});
  const h = open(undefined, root => dirty ? undefined : discover(root), load);
  const ui = await mount(h.host);
  expect(load).not.toHaveBeenCalled();
  await ui.click("#focus");
  await ui.settle();
  expect(load).toHaveBeenCalledOnce();
  expect(ui.find("#results").textContent).toContain("Refund a payment");
  await ui.click("#results button");
  expect(h.view().diagram?.scenario).toMatchObject({ file: "refund.feature", line: 2 });
});

it("distinguishes combined source bytes from one oversized source and omits paths from the log", async () => {
  const max = 2 * 1024 * 1024;
  const source = (scenario("Payment") + "#").padEnd(max, "x");
  await setupFiles(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`private/${i}.feature`, source])));
  const logger = { info: vi.fn(), warn: vi.fn(), showOutput: vi.fn() };
  const h = open(undefined, undefined, undefined, logger);
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(h.view().notice).toMatch(/Adding private\/\d+\.feature .*32 MiB combined source limit/);
  expect(logger.warn.mock.calls[0]?.[1].reason).toMatch(/Source size limit exceeded\. \d+ bytes, limit 33554432 bytes/);
  await fs.truncate(path.join(project, "pay.feature"), max + 1);
  await ui.click("#scan");
  expect(h.view().notice).toContain("pay.feature is 2,097,153 bytes, above the 2 MiB per-file limit.");
  expect(logger.warn.mock.calls[1]?.[1].reason).toContain("2097153 bytes, limit 2097152 bytes");
  expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/private|pay\.feature/);
});

it("opens a discovered case on demand and carries the selection into the full folder map", async () => {
  let discover = await discovered();
  const h = open(undefined, (root) => discover(root));
  const find = vi.mocked(vscode.workspace.findFiles);
  const ui = await mount(h.host);
  expect(find).not.toHaveBeenCalled();
  expect(ui.find("#board").hidden).toBe(true);
  await ui.click("#focus");
  expect(ui.find("#results").textContent).toContain("Testing has no discovered scenarios");
  await ui.click("#picker-close");

  discover = await discovered(uri("pay.feature").fsPath, uri("refund.feature").fsPath, path.join(sibling, "return.feature"));
  await ui.click("#focus");
  const refund = '#results [data-node="scenario:refund.feature:2"]';
  expect(ui.find(refund).textContent).toBe("Refund a paymentScenario · refund.feature:2");
  expect(ui.find("#results").textContent).not.toContain("Return an order");
  await ui.click(refund);
  expect(find.mock.calls.some(([include]) => typeof include !== "string" && include.pattern === featurePattern)).toBe(false);
  expect(ui.find("#heading").textContent).toBe("Refund a payment");
  expect(ui.find("#banner").textContent).toContain("Focused scenario or example");
  expect(ui.find("#counts").textContent).toContain("1 scenario ·");
  await ui.click("#gherkin");
  expect(ui.find("#source").textContent).toBe("checkout.steps.ts:2");
  const range = new vscode.Range(1, 0, 1, registration.split("\n")[1]!.length);
  const document = { uri: uri("checkout.steps.ts"), isDirty: false, lineCount: 2, lineAt: vi.fn(() => ({ range })) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: uri("checkout.steps.ts").fsPath }));
  expect(document.lineAt).toHaveBeenCalledExactlyOnceWith(1);
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });

  expect(ui.find("#usage").hidden).toBe(true);
  expect(ui.find("#export").disabled).toBe(true);
  await ui.click("#find");
  expect(ui.find("#evidence-options").hidden).toBe(true);
  await ui.click("#picker-close");
  await ui.click("#storage-open");
  expect(ui.find("#save").disabled).toBe(true);
  expect(ui.find("#cache").disabled).toBe(true);
  await ui.click("#storage-close");
  const exportDialog = vi.spyOn(vscode.window, "showSaveDialog");
  const messages = h.messages.length;
  await h.send({ type: "usage" });
  await h.send({ type: "search", filter: "evidence", query: "/payments", page: 0 });
  await h.send({ type: "search", filter: "usage", query: "", page: 0 });
  await h.send({ type: "save", replace: false });
  await h.send({ type: "export", format: "full" });
  await h.send({ type: "cache", enabled: true });
  expect(h.messages).toHaveLength(messages);
  expect(exportDialog).not.toHaveBeenCalled();
  expect(state.size).toBe(0);
  await expect(fs.stat(path.join(project, graphPath))).rejects.toMatchObject({ code: "ENOENT" });

  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:2"]');
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#banner").textContent).toBe("");
  expect(ui.find("#counts").textContent).toContain("2 scenarios and examples");
  expect(ui.find("#export").disabled).toBe(false);
  await ui.click("#storage-open");
  await ui.click("#cache");
  await ui.click("#storage-close");
  const [key] = state.keys();
  const cachePath = path.join(storage, key!, graphPath);
  const previousCache = await fs.readFile(cachePath, "utf8");
  await ui.click("#focus");
  await ui.click(refund);
  expect(ui.find("#heading").textContent).toBe("Refund a payment");
  expect(await fs.readFile(cachePath, "utf8")).toBe(previousCache);
  expect(state.get(key!)).toBe("scenario:pay.feature:2");
});

it("rejects a picker row replaced on disk since the picker opened", async () => {
  const file = uri("pay.feature").fsPath;
  let discover = await discovered(file);
  const h = open(undefined, (root) => discover(root));
  const ui = await mount(h.host);
  await ui.click("#focus");
  expect(ui.find("#results button").textContent).toContain("Pay by card");
  await fs.writeFile(file, scenario("Pay by bank transfer"));
  discover = await discovered(file);
  await ui.click("#results button");
  expect(ui.find("#notice").textContent).toBe(focusUnavailable);
  expect(ui.find("#board").hidden).toBe(true);
  expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  await ui.click("#focus");
  await ui.click("#results button");
  expect(ui.find("#heading").textContent).toBe("Pay by bank transfer");
});

it("omits sensitive feature and code previews from the focused and full maps", async () => {
  const outline = [
    "Feature: Checkout",
    "  Scenario Outline: Pay with <method>",
    '    When I pay with "<method>" and key "<api_key>"',
    "    Examples:",
    "      | method | api_key |",
    "      | Cash | EXAMPLEPRIVATEVALUE |",
  ].join("\n");
  const feature = uri("pay.feature").fsPath;
  await fs.writeFile(feature, outline);
  await fs.writeFile(uri("checkout.steps.ts").fsPath, [
    "import { Checkout } from './checkout.page';",
    "When(/^I pay with .+ and key .+$/, async () => new Checkout().submit());",
    "When('I pay', async () => new Checkout().submit());",
  ].join("\n"));
  await fs.writeFile(uri("checkout.page.ts").fsPath, [
    "export class Checkout {",
    "  async submit() {",
    '    const api_key = "CODEPRIVATEVALUE";',
    "    await this.request.post('/payments');",
    "  }",
    "}",
  ].join("\n"));
  const discover = await discovered(feature);
  const h = open(undefined, discover);
  const ui = await mount(h.host);
  await ui.click("#focus");
  expect(ui.find("#results button").textContent).toContain("pay.feature:6");
  await ui.click("#results button");
  expect(ui.find("#heading").textContent).toBe("Pay with Cash");
  expect(ui.find("#counts").textContent).toContain("1 example ·");
  expect(ui.find("#source").textContent).toBe("pay.feature:6");
  expect(ui.find("#snippet").hidden).toBe(true);
  const range = new vscode.Range(5, 0, 5, outline.split("\n")[5]!.length);
  const document = { uri: uri("pay.feature"), isDirty: false, lineCount: 6, lineAt: vi.fn(() => ({ range })) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: feature }));
  expect(document.lineAt).toHaveBeenCalledExactlyOnceWith(5);
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });

  await ui.click("#gherkin");
  expect(ui.find("#title").textContent).toBe("When step definition");
  expect(ui.find("#snippet").hidden).toBe(true);
  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("Checkout.submit");
  expect(ui.find("#source").textContent).toBe("checkout.page.ts:2");
  expect(ui.find("#snippet").hidden).toBe(true);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Pay with Cash");
  expect(ui.find("#snippet").hidden).toBe(true);
  expect(JSON.stringify(h.messages)).not.toMatch(/EXAMPLEPRIVATEVALUE|CODEPRIVATEVALUE|I pay with \.\+ and key \.\+/);
  expect(ui.window.document.documentElement.textContent).not.toMatch(/EXAMPLEPRIVATEVALUE|CODEPRIVATEVALUE/);
});

it("hides copied protected values in code previews for focused siblings and shared usage", async () => {
  const feature = uri("pay.feature").fsPath;
  await fs.writeFile(feature, [
    "Feature: Sign in",
    "  Scenario Outline: Sign in",
    "    When I log in using <api_key>",
    "    Examples:",
    "      | api_key |",
    "      | PRIVATEEXAMPLEVALUE |",
    "  Scenario: Guest",
    "    When I log in using guest",
  ].join("\n"));
  const registration = "When('I log in using {word}', async ({}, key) => { expect(key).toBe('PRIVATEEXAMPLEVALUE'); });";
  await fs.writeFile(uri("checkout.steps.ts").fsPath, registration);
  const h = open(undefined, await discovered(feature));
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:7"]');
  expect(ui.find("#heading").textContent).toBe("Guest");
  await ui.click("#gherkin");
  expect(ui.find("#title").textContent).toBe("When I log in using {word}");
  expect(ui.find("#snippet").hidden).toBe(true);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Guest");
  await ui.click("#gherkin");
  await ui.click("#usage");
  expect(ui.find("#summary").textContent).toContain("2 of 2");
  expect(ui.find("#snippet").hidden).toBe(true);
  await ui.click("#focus");
  await ui.click('#results [data-node="scenario:pay.feature:6"]');
  expect(ui.find("#source").textContent).toBe("pay.feature:6");
  await ui.click("#gherkin");
  expect(ui.find("#title").textContent).toBe("When I log in using {word}");
  expect(ui.find("#source").textContent).toBe("checkout.steps.ts:1");
  expect(ui.find("#snippet").hidden).toBe(true);
  expect(JSON.stringify(h.messages)).not.toContain("PRIVATEEXAMPLEVALUE");
  expect(ui.window.document.documentElement.textContent).not.toContain("PRIVATEEXAMPLEVALUE");

  const range = new vscode.Range(0, 0, 0, registration.length);
  const document = { uri: uri("checkout.steps.ts"), isDirty: false, lineCount: 1,
    lineAt: vi.fn(() => ({ range })) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: uri("checkout.steps.ts").fsPath }));
  expect(document.lineAt).toHaveBeenCalledExactlyOnceWith(0);
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });
});

it("keeps a focused map stale while Testing rechecks membership after the feature pattern changes", async () => {
  const file = uri("pay.feature").fsPath;
  let discover = await discovered(file);
  let finish!: () => void;
  const loaded = new Promise<void>((resolve) => {finish = resolve;});
  const load = vi.fn(async () => {
    await loaded;
    discover = await discovered(uri("refund.feature").fsPath);
  });
  const h = open(undefined, (root) => discover(root), load);
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click("#results button");
  expect(ui.find("#source").disabled).toBe(false);
  expect(load).not.toHaveBeenCalled();
  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockClear();
  settings.fire({ affectsConfiguration: (key) => key === "playwrightBddRunner.testFilePattern" });
  ui.find("#refresh").click();
  expect(load).toHaveBeenCalledOnce();
  expect(ui.find("#source").disabled).toBe(true);
  finish();
  await ui.settle();
  expect(find).not.toHaveBeenCalled();
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#notice").textContent).toBe(focusUnavailable);
  expect(ui.find("#source").disabled).toBe(true);
  await ui.click("#focus");
  expect(ui.find("#results").textContent).toBe("Refund a paymentScenario · refund.feature:2");
  expect(ui.find("#page").textContent).toBe("1 match · Page 1 of 1");
});

it("loads Testing only from the empty picker and applies the current search after loading", async () => {
  const results = await discovered(uri("pay.feature").fsPath, uri("refund.feature").fsPath);
  let discover = await discovered();
  let finish!: () => void;
  const loaded = new Promise<void>((resolve) => {finish = resolve;});
  const load = vi.fn(async () => {
    await loaded;
    discover = results;
  }).mockRejectedValueOnce(new Error("Testing discovery failed."));
  const h = open(undefined, (root) => discover(root), load);
  const ui = await mount(h.host);
  await ui.click("#focus");
  expect(load).not.toHaveBeenCalled();
  expect(ui.find("#test-discovery-controls").hidden).toBe(false);
  await ui.click("#load-tests");
  expect(ui.find("#test-discovery-status").textContent).toContain("Could not load tests");
  ui.find("#load-tests").click();
  expect(ui.find("#load-tests").disabled).toBe(true);
  expect(ui.find("#test-discovery-status").textContent).toBe("Loading tests from Testing…");
  const query = ui.find<HTMLInputElement>("#query");
  query.value = "Refund";
  query.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  finish();
  await ui.settle();
  expect(query.value).toBe("Refund");
  expect(ui.find("#results").textContent).toBe("Refund a paymentScenario · refund.feature:2");
  expect(ui.find("#test-discovery-controls").hidden).toBe(true);
  expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  await ui.click("#results button");
  expect(ui.find("#heading").textContent).toBe("Refund a payment");
});

it("drops a pending Testing load when the selected folder changes", async () => {
  let rootDiscovery = await discovered();
  const results = await discovered(uri("pay.feature").fsPath, path.join(sibling, "return.feature"));
  let finish!: () => void;
  const loaded = new Promise<void>((resolve) => {finish = resolve;});
  const h = open(undefined, (root) => rootDiscovery(root), async () => {
    await loaded;
    rootDiscovery = results;
  });
  const ui = await mount(h.host);
  await ui.click("#focus");
  ui.find("#load-tests").click();
  await h.send({ type: "root", index: 1 });
  expect(ui.find<HTMLDialogElement>("#picker").open).toBe(false);
  const messageCount = h.messages.length;
  finish();
  await ui.settle();
  expect(h.messages).toHaveLength(messageCount);
  await ui.click("#focus");
  expect(ui.find("#results").textContent).toBe("Return an orderScenario · return.feature:2");
});

it("cancels a folder scan from the visible progress and retries it without a partial graph", async () => {
  const logger = { info: vi.fn(), warn: vi.fn(), showOutput: vi.fn() };
  const h = open(undefined, undefined, undefined, logger);
  const ui = await mount(h.host);
  const canceled = vi.fn();
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {entered = resolve;});
  vi.mocked(vscode.workspace.findFiles).mockImplementationOnce(async (_include, _exclude, _limit, token) => {
    await new Promise<void>((resolve) => {
      token?.onCancellationRequested(() => {canceled(); resolve();});
      entered();
    });
    return [uri("pay.feature")];
  });
  ui.find("#scan").click();
  await ready;
  expect(ui.find("#scan-status").hidden).toBe(false);
  expect(ui.find("#scan-progress").textContent).toBe("Scanning folder…");
  await ui.click("#cancel");
  expect(canceled).toHaveBeenCalledOnce();
  expect(ui.find("#scan-status").hidden).toBe(true);
  expect(ui.find("#notice").textContent).toBe("Scan canceled.");
  expect(logger.info.mock.calls).toContainEqual(["Framework Map scan canceled.", { scope: "folder", durationMs: expect.any(Number) }]);
  expect(logger.warn).not.toHaveBeenCalled();
  expect(ui.find("#board").hidden).toBe(true);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Pay by card");
  expect(ui.find("#counts").textContent).toContain("2 scenarios and examples");
});

it("distinguishes direct automatic setup from a hidden step path to the same fixture", async () => {
  await setupFiles({
    "pay.feature": "Feature: Cart\n  Scenario: Audit\n    Given a warehouse",
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test } from './support/fixtures';",
      "const { Given } = createBdd(test);",
      "Given('a warehouse', async ({ audit }) => {});",
    ].join("\n"),
    "playwright.config.ts": configSource(),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "export const test = base.extend({ audit: [async ({}, run) => run(true), { auto: true }] });",
    ].join("\n"),
  });
  const ui = await mount(open().host);
  await ui.click("#scan");
  await ui.click("#filters");
  await ui.click("#hide-steps");
  await ui.click("#hide-step-definitions");
  const canvas = ui.find("#canvas");
  expect(canvas.querySelector('path[stroke-dasharray]')).toBeNull();
  await ui.click("#steps button");
  expect(ui.find("#setup button").textContent).toContain("audit");
  expect(canvas.querySelectorAll('path[data-traced="true"][stroke-dasharray]')).toHaveLength(1);
});

it("keeps untraced bridges from hidden setup and steps attached to their own origins", async () => {
  await setupFiles({
    "pay.feature": "Feature: Shipping\n  Scenario: Ship an order\n    When I print a label\n    Then I ship the order",
    "checkout.steps.ts": [
      "import { createBdd } from 'playwright-bdd';",
      "import { test } from './support/fixtures';",
      "const { When, Then, Before } = createBdd(test);",
      "Before({ name: 'Auth' }, async ({ request }) => { await request.post('/sign-in'); });",
      "When('I print a label', async ({ labelPrinter }) => {});",
      "Then('I ship the order', async ({ request }) => { await request.post('/ship'); });",
    ].join("\n"),
    "playwright.config.ts": configSource(),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "export const test = base.extend({",
      "  labelPrinter: async ({ request }, use) => { await request.get('/printer'); await use(true); },",
      "});",
    ].join("\n"),
  });
  const ui = await mount(open().host);
  const canvas = ui.find("#canvas");
  const dashed = () => [...canvas.querySelectorAll("path[stroke-dasharray]")];
  const bridge = (title: string) => {
    const card = [...canvas.querySelectorAll("g[data-node]")].find(node => node.querySelector("title")?.textContent?.startsWith(title))!;
    const [x, y] = card.getAttribute("transform")!.match(/\d+/g)!.map(Number);
    return dashed().find(path => path.getAttribute("d")?.endsWith(`V${y! + 48} H${x}`))!;
  };
  const stepOrigin = (number: number) => Number(canvas.querySelector(`[data-step-number="${number}"]`)?.getAttribute("y")) - 4;
  const setupOrigin = () => {
    const anchor = canvas.querySelector('[aria-label="Hooks and fixtures"] circle')!;
    return `M${anchor.getAttribute("cx")} ${anchor.getAttribute("cy")}`;
  };
  await ui.click("#scan");
  await ui.click("#filters");
  await ui.click("#hide-hooks");
  expect(dashed()).toHaveLength(1);
  expect(bridge("POST /sign-in").getAttribute("d")).toMatch(new RegExp(`^${setupOrigin()} V`));
  expect(bridge("POST /sign-in").hasAttribute("data-traced")).toBe(false);

  await ui.click("#hide-hooks");
  await ui.click("#hide-steps");
  await ui.click("#hide-step-definitions");
  expect(dashed()).toHaveLength(2);
  expect(bridge("labelPrinter").getAttribute("d")).toMatch(new RegExp(`^M\\d+ ${stepOrigin(1)} `));
  const ship = dashed().find(path => new RegExp(`^M\\d+ ${stepOrigin(2)} `).test(path.getAttribute("d") ?? ""));
  expect(ship).toBeDefined();

  await ui.click("#hide-hooks");
  await ui.click("#hide-fixtures");
  expect(dashed()).toHaveLength(3);
  expect(bridge("POST /sign-in").getAttribute("d")).toMatch(new RegExp(`^${setupOrigin()} V`));
  expect(dashed().some(path => new RegExp(`^M\\d+ ${stepOrigin(1)} `).test(path.getAttribute("d") ?? ""))).toBe(true);
  expect(dashed().some(path => new RegExp(`^M\\d+ ${stepOrigin(2)} `).test(path.getAttribute("d") ?? ""))).toBe(true);
  expect([...canvas.querySelectorAll("[data-step-number]")].map(node => node.textContent)).toEqual(["1", "2"]);
});

it("reveals the late step occurrence instead of its shared or hidden definition", async () => {
  const checks = Array.from({ length: 12 }, (_, index) => `record check ${index + 1}`);
  await setupFiles({
    "pay.feature": [
      "Feature: Checkout", "  Background:", "    Given I open the cart", "", "  Scenario: Return to the cart",
      ...checks.map(name => `    When I ${name}`), "    Then I open the cart",
    ].join("\n"),
    "checkout.steps.ts": [
      "import { Checkout } from './checkout.page';",
      "Given('I open the cart', async () => new Checkout().submit());",
      ...checks.map(name => `When('I ${name}', async () => {});`),
    ].join("\n"),
  });
  const ui = await mount(open().host);
  const canvas = ui.find("#canvas");
  const sharedStep = "step:pay.feature:5:18";
  const uniqueStep = "step:pay.feature:5:17";
  const step = (id: string) => `#steps [data-step="${id}"]`;
  const selected = () => canvas.querySelector('[aria-pressed="true"]');
  await ui.click("#scan");
  const scroll = vi.spyOn(ui.window.Element.prototype, "scrollIntoView");
  await ui.click(step(sharedStep));
  expect(ui.find("#source").textContent).toBe("checkout.steps.ts:2");
  expect(selected()?.getAttribute("data-node")).toBe("definition:checkout.steps.ts:2");
  expect(scroll.mock.contexts.at(-1)).toBe(canvas.querySelector(`[data-node="${sharedStep}"]`));
  await ui.click("#fit");
  await ui.click("#fit");
  expect(scroll.mock.contexts.at(-1)).toBe(canvas.querySelector(`[data-node="${sharedStep}"]`));

  await ui.click("#related button");
  expect(ui.find("#title").textContent).toBe("Checkout.submit");
  expect(scroll.mock.contexts.at(-1)).toBe(selected());
  await ui.click("#filters");
  await ui.click("#hide-step-definitions");
  await ui.click(step(uniqueStep));
  expect(selected()).toBeNull();
  expect(scroll.mock.contexts.at(-1)).toBe(canvas.querySelector(`[data-node="${uniqueStep}"]`));
  await ui.click(step(sharedStep));
  await ui.click("#hide-steps");
  expect(canvas.querySelector("[data-trace-origin]")?.textContent).toBe("14");
  expect(scroll.mock.contexts.at(-1)).toBe(canvas.querySelector("[data-trace-origin]"));
});

it("keeps a long outline title accessible without letting it consume the drawing area", async () => {
  const title = "A parcel delivery spanning several distinct locations in a complex order ".repeat(5).slice(0, 300).trim();
  await fs.writeFile(uri("pay.feature").fsPath, [
    "Feature: Checkout", `  Scenario Outline: ${title}`, "    When I pay", "    Examples:", "      | method |", "      | card |",
  ].join("\n"));
  const ui = await mount(open().host);
  await ui.click("#scan");
  const heading = ui.find("#heading");
  const canvas = ui.find("#canvas");
  const styles = ui.window.getComputedStyle.bind(ui.window);
  expect(heading.textContent).toBe(title);
  expect(ui.find("#inspector #title").textContent).toBe(title);
  expect(heading.tabIndex).toBe(0);
  expect(styles(heading).maxHeight).toBe("49.3px");
  expect(styles(heading).overflow).toBe("auto");
  expect(styles(ui.find("#map header")).maxHeight).toBe("150px");
  expect(styles(canvas).minHeight).toBe("180px");
  expect(canvas.querySelector("svg")).not.toBeNull();
});

it("renders a 12-step example in Gherkin order with aligned definitions and separate unordered setup", async () => {
  const stepNames = ["sign in as a buyer", "open the catalogue", "pick a blue shirt", "add it to the cart", "enter my address",
    "choose express post", "apply a discount", "choose card", "confirm the total", "place the order", "see my order number", "receive a receipt"];
  const hooks = ["Seed inventory", "Reset buyer", "Start capture", "Save receipt", "Clear orders"];
  const fixtures = ["buyerSession", "productStock", "deliveryRates", "cardGateway", "mailbox"];
  const definitions = [
    "import { createBdd } from 'playwright-bdd';", "import { test } from './support/fixtures';",
    "const { When, Before, After } = createBdd(test);",
    ...hooks.map((name, index) => `${index < 3 ? "Before" : "After"}({ name: '${name}' }, async () => {});`),
    ...[...stepNames].reverse().map((name) => `When('I ${name}', async () => {});`),
  ];
  await setupFiles({
    "pay.feature": [
      "Feature: Checkout", "  Scenario Outline: Order by <payment>",
      ...stepNames.map((name, index) => `    ${index ? "And" : "When"} I ${index === 7 ? "choose <payment>" : name}`),
      "    Examples:", "      | payment |", "      | card |",
    ].join("\n"),
    "checkout.steps.ts": definitions.join("\n"),
    "playwright.config.ts": configSource(),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';", "export const test = base.extend({",
      ...fixtures.map(name => `  ${name}: [async ({}, use) => use(true), { auto: true }],`),
      "});",
    ].join("\n"),
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Order by card");
  const canvas = ui.find("#canvas");
  const numbers = () => [...canvas.querySelectorAll("[data-step-number]")].map(node => Number(node.textContent));
  const card = (id: string) => canvas.querySelector(`[data-node="${id}"]`)!;
  const position = (node: Element) => node.getAttribute("transform")!.match(/\d+/g)!.map(Number);
  const stepIds = stepNames.map((_, index) => `step:pay.feature:17:${index + 3}`);
  const expectedNumbers = stepNames.map((_, index) => index + 1);
  expect(numbers()).toEqual(expectedNumbers);
  const rows = stepIds.map(id => position(card(id))[1]!);
  expect(rows.every((y, index) => index === 0 || y > rows[index - 1]!)).toBe(true);
  for (const [index, name] of stepNames.entries()) {
    const line = definitions.findIndex(source => source.startsWith(`When('I ${name}'`)) + 1;
    expect(position(card(`definition:checkout.steps.ts:${line}`))[1]).toBe(rows[index]);
  }
  expect(canvas.querySelector('[aria-label="Hooks and fixtures"]')).not.toBeNull();
  const [rootX, rootY] = position(card("scenario:pay.feature:17"));
  const rootWidth = Number(card("scenario:pay.feature:17").querySelector("rect")?.getAttribute("width"));
  const rootHeight = Number(card("scenario:pay.feature:17").querySelector("rect")?.getAttribute("height"));
  const rootCenter = `M${rootX! + rootWidth} ${rootY! + rootHeight / 2}`;
  expect([...canvas.querySelectorAll("g[marker-end] path")].filter(path => (path.getAttribute("d") ?? "").startsWith(rootCenter))).toHaveLength(0);
  expect(ui.find("#setup").querySelectorAll("button")).toHaveLength(10);
  Object.defineProperties(canvas, { clientWidth: { value: 620 }, clientHeight: { value: 500, configurable: true } });
  const svg = canvas.querySelector("svg")!;
  expect(Number.parseInt(svg.style.height, 10)).toBeGreaterThan(canvas.clientHeight);
  await ui.click("#fit");
  expect(ui.find("#fit").getAttribute("aria-pressed")).toBe("true");
  expect(Number.parseInt(svg.style.height, 10)).toBeLessThanOrEqual(canvas.clientHeight);
  expect(Number.parseInt(svg.style.width, 10)).toBeLessThanOrEqual(canvas.clientWidth);
  await ui.click("#fit");
  expect(Number.parseInt(svg.style.height, 10)).toBeGreaterThan(canvas.clientHeight);
  Object.defineProperty(canvas, "clientHeight", { value: 150 });
  await ui.click("#fit");
  const fitted = Number.parseInt(svg.style.height, 10);
  await ui.click("#out");
  expect(Number.parseInt(svg.style.height, 10)).toBeLessThan(fitted);

  const lastRow = `#steps [data-step="${stepIds.at(-1)}"]`;
  const stepList = ui.find("#steps");
  const inspector = ui.find("#inspector");
  Object.defineProperty(stepList, "clientHeight", { value: 110 });
  Object.defineProperty(inspector, "clientHeight", { value: 200 });
  const Rect = ui.window["DOMRect"];
  const originalBounds = ui.window.HTMLElement.prototype.getBoundingClientRect;
  const bounds = vi.spyOn(ui.window.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === inspector) {return new Rect(0, 0, 200, 200);}
    if (this === stepList) {return new Rect(0, 150 - inspector.scrollTop, 200, 110);}
    if (this.dataset["step"] === stepIds.at(-1)) {
      return new Rect(0, 330 - stepList.scrollTop - inspector.scrollTop, 200, 24);
    }
    return originalBounds.call(this);
  });
  ui.find(lastRow).focus();
  await ui.click(lastRow);
  expect(stepList.scrollTop).toBeGreaterThan(0);
  expect(inspector.scrollTop).toBeGreaterThan(0);
  expect(ui.find(lastRow).getBoundingClientRect().bottom).toBeLessThanOrEqual(inspector.clientHeight);
  expect(ui.window.document.activeElement).toBe(ui.find(lastRow));
  bounds.mockRestore();
  const scroll = vi.spyOn(ui.window.Element.prototype, "scrollIntoView");
  await ui.click("#fit");
  await ui.click("#fit");
  expect(scroll.mock.contexts.at(-1)).toBe(canvas.querySelector(`[data-node="${stepIds.at(-1)}"]`));
  expect(scroll).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
  expect(numbers()).toEqual(expectedNumbers);
  expect(card(stepIds.at(-1)!).getAttribute("data-traced")).toBe("true");
  await ui.click("#filters");
  await ui.click("#hide-step-definitions");
  expect(numbers()).toEqual(expectedNumbers);
  expect(stepIds.map(id => position(card(id))[1])).toEqual(rows);
  await ui.click("#reset-filters");
  const jsonPath = path.join(directory, "ordered-flow.json");
  const svgPath = path.join(directory, "ordered-flow.svg");
  vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValueOnce(vscode.Uri.file(jsonPath)).mockResolvedValueOnce(vscode.Uri.file(svgPath));
  await ui.click("#export");
  ui.find<HTMLInputElement>('input[value="view"]').checked = true;
  await ui.click("#export-save");
  const graph = JSON.parse(await fs.readFile(jsonPath, "utf8")) as MapGraph;
  expect(graph.edges.filter(({ from }) => from === "scenario:pay.feature:17")).toHaveLength(22);
  expect(graph.edges.filter(({ from, to }) => stepIds.includes(from) && stepIds.includes(to))).toHaveLength(0);
  await ui.click("#export");
  await ui.click("#export-save");
  const exported = new JSDOM(await fs.readFile(svgPath, "utf8"));
  expect([...exported.window.document.querySelectorAll("[data-step-number]")].map(node => Number(node.textContent))).toEqual(expectedNumbers);
  exported.window.close();
});

it("traces one repeated step through hidden nodes while preserving source, setup and exports", async () => {
  const steps = [
    "import { createBdd } from 'playwright-bdd';",
    "import { test } from './support/fixtures';",
    "import { Checkout } from './checkout.page';",
    "const { When, Then, Before } = createBdd(test);",
    "Before({ name: 'Cart audit' }, async ({ request }) => { await request.post('/audit'); });",
    "When('I pay for {word}', async ({ audit }) => new Checkout().submit());",
    "Then('I review', async ({ request }) => { await request.get('/orders'); });",
  ];
  await setupFiles({
    "pay.feature": [
      "Feature: Cart", "  Scenario: Pay twice", "    When I pay for card", "    And I pay for voucher", "    Then I review",
    ].join("\n"),
    "checkout.steps.ts": steps.join("\n"),
    "playwright.config.ts": configSource(),
    "support/fixtures.ts": [
      "import { test as base } from 'playwright-bdd';",
      "export const test = base.extend({ audit: [async ({}, run) => run(true), { auto: true }] });",
    ].join("\n"),
  });
  const h = open();
  const ui = await mount(h.host);
  const canvas = ui.find("#canvas");
  const card = (id: string) => canvas.querySelector(`[data-node="${id}"]`);
  const titles = () => [...canvas.querySelectorAll("g[data-node] > title")].map((node) => node.textContent).join("\n");
  const first = "step:pay.feature:2:3";
  const second = "step:pay.feature:2:4";
  const definition = "definition:checkout.steps.ts:6";
  const row = (id: string) => `#steps button[data-step="${id}"]`;
  const counts = () => ui.find("#counts").textContent;
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Pay twice");
  const total = counts();
  expect(titles()).toContain("Before Cart audit");
  expect(titles()).toContain("audit (auto)");
  expect(card(first)).not.toBeNull();
  expect(card(definition)).not.toBeNull();

  await ui.click("#filters");
  expect(ui.find("#filters").getAttribute("aria-expanded")).toBe("true");
  expect(ui.find("#diagram-filters").hidden).toBe(false);
  await ui.click("#hide-hooks");
  expect(titles()).not.toContain("Before Cart audit");
  expect(titles()).toContain("audit (auto)");
  await ui.click("#hide-fixtures");
  expect(titles()).not.toContain("audit (auto)");
  await ui.click("#hide-step-definitions");
  expect(card(definition)).toBeNull();
  expect(card(second)).not.toBeNull();

  ui.find(row(second)).focus();
  await ui.click(row(second));
  expect(ui.window.document.activeElement).toBe(ui.find(row(second)));
  expect(ui.find(row(first)).getAttribute("aria-pressed")).toBe("false");
  expect(ui.find(row(first)).classList.contains("trace-unrelated")).toBe(true);
  expect(ui.find(row(second)).getAttribute("aria-pressed")).toBe("true");
  expect(ui.find(row(second)).classList.contains("trace-unrelated")).toBe(false);
  expect(card(first)?.getAttribute("opacity")).toBe("0.32");
  expect(card(second)?.getAttribute("data-traced")).toBe("true");
  expect(canvas.querySelector('path[data-traced="true"][stroke-dasharray]')).not.toBeNull();
  expect(ui.find("#setup").querySelectorAll("button.trace-unrelated")).toHaveLength(1);
  expect(ui.find("#related button").textContent).toContain("Checkout.submit");
  expect(ui.find("#related button").classList.contains("trace-unrelated")).toBe(false);

  await ui.click("#usage");
  expect(ui.find("#heading").textContent).toContain("Used by");
  await ui.click(row(second));
  expect(ui.find("#flow").getAttribute("aria-pressed")).toBe("true");
  expect(canvas.querySelector('g[data-traced="true"][data-node^="method:"]')).not.toBeNull();

  await ui.click("#hide-steps");
  expect(card(first)).toBeNull();
  expect(card(second)).toBeNull();
  expect(card(definition)).toBeNull();
  expect(canvas.querySelector('path[data-traced="true"][stroke-dasharray]')).not.toBeNull();
  expect(ui.find(row(second)).getAttribute("aria-pressed")).toBe("true");
  await ui.click("#hide-fixtures");
  const fixture = [...canvas.querySelectorAll("g[data-node]")].find(node => node.querySelector("title")?.textContent?.startsWith("audit (auto)"))!;
  expect(fixture.getAttribute("data-traced")).toBe("true");
  const fixtureX = fixture.getAttribute("transform")!.match(/\d+/g)![0]!;
  expect([...canvas.querySelectorAll('path[data-traced="true"][stroke-dasharray]')]
    .some(path => path.getAttribute("d")?.endsWith(`H${fixtureX}`))).toBe(true);
  expect(counts()).toBe(total);
  const range = new vscode.Range(5, 0, 5, steps[5]!.length);
  const document = { uri: uri("checkout.steps.ts"), isDirty: false, lineCount: steps.length,
    lineAt: vi.fn(() => ({ range })) } as unknown as vscode.TextDocument;
  const openText = vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(document);
  const showText = vi.spyOn(vscode.window, "showTextDocument");
  expect(ui.find("#source").textContent).toBe("checkout.steps.ts:6");
  await ui.click("#source");
  expect(openText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: uri("checkout.steps.ts").fsPath }));
  expect(document.lineAt).toHaveBeenCalledExactlyOnceWith(5);
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });

  const exportPath = path.join(directory, "trace-view.json");
  vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValue(vscode.Uri.file(exportPath));
  await ui.click("#export");
  ui.find<HTMLInputElement>('input[value="view"]').checked = true;
  await ui.click("#export-save");
  const exported = JSON.parse(await fs.readFile(exportPath, "utf8"));
  expect(exported).toMatchObject({ edges: expect.arrayContaining([
    { from: "scenario:pay.feature:2", to: first }, { from: first, to: definition }, { from: second, to: definition },
  ]) });

  ui.find("#reset-filters").focus();
  await ui.click("#reset-filters");
  expect(ui.window.document.activeElement?.id).toBe("hide-steps");
  expect(ui.find<HTMLInputElement>("#hide-hooks").checked).toBe(false);
  expect(titles()).toContain("audit (auto)");
  expect(card(definition)?.getAttribute("data-traced")).toBe("true");
  const pressEnter = async (id: string) => {
    card(id)?.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await ui.settle();
  };
  await pressEnter(first);
  expect(card(first)?.getAttribute("data-traced")).toBe("true");
  expect(ui.find(row(first)).getAttribute("aria-pressed")).toBe("true");
  await pressEnter("scenario:pay.feature:2");
  expect(canvas.querySelector("[data-traced=true]")).toBeNull();
  expect(ui.find("#inspector").querySelector(".trace-unrelated")).toBeNull();
});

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
  await ui.click("#scan");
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
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });
  await ui.click("#usage");
  await ui.click("#all-usage");
  expect(ui.find("#results").textContent).toBe("Card auditScenario · pay.feature:3");
});

it("disables navigation for an absent gap file and keeps the live map usable", async () => {
  await fs.rm(path.join(project, "playwright.config.ts"));
  const host = open();
  const ui = await mount(host.host);
  await ui.click("#scan");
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
  await ui.click("#scan");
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
  expect(showText).toHaveBeenCalledExactlyOnceWith(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, selection: range });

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

it("opens the opted-in cache with the last selection before any scan, keeps it read-only, and can clear it", async () => {
  const live = open();
  await live.send({ type: "scan" });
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
  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockClear();
  const restored = open();
  const ui = await mount(restored.host);
  expect(find).not.toHaveBeenCalled();
  expect(ui.find("#heading").textContent).toBe("Refund a payment");
  expect(ui.find("#banner").textContent).toContain("Local cache · Read-only");
  expect(ui.find("#snippet").hidden).toBe(true);
  expect(ui.find("#source").disabled).toBe(true);
  expect(ui.find("#export").disabled).toBe(true);
  await ui.click("#refresh");
  expect(ui.find("#notice").textContent).toBe("Scan failed. Showing the last local cache read-only. Refresh to retry.");
  expect(ui.find("#heading").textContent).toBe("Refund a payment");
  await ui.click("#storage-open");
  expect(ui.find("#save").disabled).toBe(true);
  await ui.click("#cache");
  await ui.click("#storage-close");
  expect(ui.find("#board").hidden).toBe(true);
  expect(restored.view()).not.toHaveProperty("diagram");
  expect(restored.view().cached).toBe(false);
  await expect(fs.stat(cached)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.stat(path.join(project, graphPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("saves and reopens a large discovered graph and still exports the full portable JSON", async () => {
  const nested = "customer-accounts/".repeat(15) + "checkout.feature";
  const rows = 16_000;
  await setupFiles({
    [nested]: "Feature: Checkout\nScenario: Large audit\n" + "  Given a receipt\n".repeat(rows),
    "pay.feature": scenario("Pay by card"),
  });
  const initial = open();
  const ui = await mount(initial.host);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Large audit");
  expect(initial.view().compactStorage?.bytes).toBeGreaterThan(maxGraphBytes);
  expect(ui.find("#snapshot-storage").textContent).toBe("");
  await ui.click("#storage-open");
  expect(ui.find("#status").textContent).toMatch(/Compact snapshot [\d.]+ MiB · Full JSON [\d.]+ MiB/);
  expect(ui.find("#save").disabled).toBe(false);
  await ui.click("#save");
  expect(ui.find("#status").textContent).toContain("Saved graph matches this workspace.");
  await ui.click("#cache");
  await ui.click("#storage-close");

  const repositoryGraph = path.join(project, graphPath);
  const snapshot = JSON.parse(await fs.readFile(repositoryGraph, "utf8"));
  expect(snapshot).toMatchObject({ schemaVersion: 3, graphVersion: 2, scope: "full" });
  expect(snapshot.files).toContain(nested);
  expect(snapshot.edges[0]).toEqual([0, 1]);
  expect(snapshot.edges.filter(([from]: [number, number]) => from === 0)).toHaveLength(rows);
  const [key] = state.keys();
  expect((await fs.stat(path.join(storage, key!, graphPath))).size).toBe((await fs.stat(repositoryGraph)).size);
  expect((await fs.stat(repositoryGraph)).size).toBe(initial.view().compactStorage?.storedBytes);

  const full = path.join(directory, "full.json");
  vi.spyOn(vscode.window, "showSaveDialog").mockResolvedValueOnce(vscode.Uri.file(full));
  await ui.click("#export");
  ui.find<HTMLInputElement>('input[value="full"]').checked = true;
  await ui.click("#export-save");
  expect((await fs.stat(full)).size).toBe(initial.view().compactStorage?.bytes);
  const portable = JSON.parse(await fs.readFile(full, "utf8")) as MapGraph;
  expect(portable.schemaVersion).toBe(2);
  expect(portable.nodes[0]).toMatchObject({ title: "Large audit", file: nested, line: 2 });
  expect(portable.edges.filter(({ from }) => from === `scenario:${nested}:2`).at(-1)).toEqual({
    from: `scenario:${nested}:2`, to: `step:${nested}:2:${rows + 2}`,
  });

  initial.panel.dispose();
  ui.window.close();
  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockClear();
  const reopened = open();
  const cached = await mount(reopened.host);
  expect(find).not.toHaveBeenCalled();
  expect(cached.find("#banner").textContent).toContain("Local cache · Read-only");
  expect(cached.find("#heading").textContent).toBe("Large audit");
  expect(cached.find("#steps").textContent).toContain("Given a receipt");
  await cached.click("#storage-open");
  await cached.click("#cache");
  expect(reopened.view().cached).toBe(false);
  expect((await fs.stat(repositoryGraph)).size).toBeGreaterThan(0);
}, 15_000);

it.skipIf(process.platform === "win32")("allows view exports but protects full JSON when a workspace path cannot be serialized", async () => {
  await setupFiles({
    "playwright.config.ts": configSource("'setup/**/*.js'"),
    "setup/pay:weekly.js": "import { createBdd } from 'playwright-bdd';\nconst { Before } = createBdd();\nBefore(() => {});",
  });
  const h = open();
  const ui = await mount(h.host);
  await ui.click("#scan");
  expect(ui.find("#heading").textContent).toBe("Card audit");
  expect(ui.find("#setup").textContent).toContain("Hooks not read");
  expect(h.view().canStore).toBe(false);
  const picker = vi.spyOn(vscode.window, "showSaveDialog");
  await h.send({ type: "export", format: "full" });
  expect(picker).not.toHaveBeenCalled();
  await ui.click("#export");
  expect(ui.find<HTMLInputElement>('input[value="full"]').disabled).toBe(true);
  expect(ui.find<HTMLInputElement>('input[value="svg"]').disabled).toBe(false);
  const destination = path.join(directory, "view.svg");
  picker.mockResolvedValueOnce(vscode.Uri.file(destination));
  await ui.click("#export-save");
  expect(await fs.readFile(destination, "utf8")).toContain("Card audit");
});

it("opens Framework Map logs and records safe outcomes and exact snapshot bytes", async () => {
  const logger = { info: vi.fn(), warn: vi.fn(), showOutput: vi.fn() };
  const h = open(undefined, undefined, undefined, logger);
  const ui = await mount(h.host);
  await ui.click("#show-logs");
  expect(logger.showOutput).toHaveBeenCalledOnce();
  await ui.click("#scan");
  await ui.click("#storage-open");
  await ui.click("#cache");
  await ui.click("#storage-close");
  const [key] = state.keys();
  const cached = await fs.readFile(path.join(storage, key!, graphPath));
  expect(logger.info.mock.calls).toContainEqual(["Framework Map opened."]);
  expect(logger.info.mock.calls).toContainEqual(["Framework Map scan started.", { scope: "folder" }]);
  expect(logger.info.mock.calls).toContainEqual(["Framework Map scan completed.", {
    scope: "folder", durationMs: expect.any(Number), snapshotBytes: cached.byteLength, storedBytes: cached.byteLength,
    sourceFiles: 5, featureFiles: 2, scenarios: 2, nodes: 9, edges: 8,
  }]);
  h.panel.dispose();
  const reopened = open(undefined, undefined, undefined, logger);
  await reopened.send({ type: "ready" });
  expect(logger.info.mock.calls).toContainEqual(["Framework Map opened the local cache."]);
  vi.mocked(vscode.workspace.findFiles).mockRejectedValueOnce(new Error(`Private path: ${project}`));
  await reopened.send({ type: "refresh" });
  expect(logger.warn.mock.calls).toContainEqual(["Framework Map scan failed.", {
    scope: "folder", durationMs: expect.any(Number), reason: "Scan failed.",
  }]);
  vi.mocked(vscode.workspace.findFiles).mockRejectedValueOnce(new Error(`Framework Map exceeds the step matching limit. ${project}`));
  await reopened.send({ type: "refresh" });
  expect(logger.warn.mock.calls).toContainEqual(["Framework Map scan failed.", {
    scope: "folder", durationMs: expect.any(Number), reason: "Scan exceeded the step matching limit.",
  }]);
  const logged = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
  expect(logged).not.toContain(project);
  expect(logged).not.toContain("Pay by card");
});

it("opens logs for a real parser warning without exposing the outline title", async () => {
  const privateTitle = "api_key=PRIVATEOUTLINETITLE";
  await fs.writeFile(uri("pay.feature").fsPath, [
    "Feature: Checkout",
    "  Scenario: Pay by card",
    "    When I pay",
    `  Scenario Outline: ${privateTitle}`,
    "    When I pay with <card>",
    "    Examples:",
    "      | card |",
  ].join("\n"));
  const lines: string[] = [];
  const show = vi.fn();
  const channel = { appendLine: (line: string) => lines.push(line), show, dispose: () => {} } as unknown as vscode.OutputChannel;
  const logger = Logger.create(channel);
  try {
    const h = open(undefined, undefined, undefined, logger, FeatureParser.create(logger));
    const ui = await mount(h.host);
    await ui.click("#scan");
    expect(ui.find("#heading").textContent).toBe("Pay by card");
    await ui.click("#show-logs");
    expect(show).toHaveBeenCalledOnce();
    const output = lines.join("\n");
    expect(output).toContain("Scenario Outline at line 4 needs an Examples row");
    expect(output).toContain("Framework Map scan completed.");
    expect(output).not.toContain("PRIVATEOUTLINETITLE");
  } finally {
    logger.dispose();
  }
});

it("shows file limit guidance on requested scans with a read-only cache", async () => {
  const live = open();
  await live.send({ type: "scan" });
  await live.send({ type: "cache", enabled: true });
  live.panel.dispose();

  const find = vi.mocked(vscode.workspace.findFiles);
  find.mockResolvedValueOnce(Array.from({ length: sourceFileLimit + 1 }, (_, index) => uri(`file-${index}.feature`)));
  const restored = open();
  const ui = await mount(restored.host);
  const notice = () => ui.find("#notice").textContent;
  const cacheNotice = "Showing the last local cache read-only. Refresh to retry.";
  expect(notice()).toBe("");
  await ui.click("#refresh");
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

  await fs.writeFile(uri("pay.feature").fsPath, scenario("Pay after refresh"));
  await ui.click("#refresh");
  expect(ui.find("#heading").textContent).toBe("Pay after refresh");
  expect(ui.find("#banner").textContent).toBe("");
  expect(ui.find("#source").disabled).toBe(false);
  const [key] = state.keys();
  expect(await fs.readFile(path.join(storage, key!, graphPath), "utf8")).toContain("Pay after refresh");
});

it("refreshes changed source before saving, preserves an external replacement, and switches roots without leaking scenarios", async () => {
  const h = open();
  await h.send({ type: "scan" });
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
  expect(h.view()).toMatchObject({ total: 0, scope: "empty", index: 1 });
  await h.send({ type: "scan" });
  expect(h.view()).toMatchObject({ total: 1, index: 1, diagram: { heading: "Return an order" } });
  roots.fire({ added: [], removed: [folder(sibling, 1)] });
  expect(h.host.__disposed).toBe(true);
});

it("redraws the held map when its tab is shown again, keeping the selection and any missed change", async () => {
  const h = open();
  await h.send({ type: "scan" });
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
  await h.send({ type: "scan" });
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
  await h.send({ type: "scan" });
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
  await h.send({ type: "scan" });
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
  await ui.click("#scan");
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
  await h.send({ type: "scan" });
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
  await h.send({ type: "scan" });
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
  await unavailable.send({ type: "scan" });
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
  await h.send({ type: "scan" });
  expect(h.view()).toMatchObject({ total: 0, notice: expect.stringContaining("pay.feature is 2,097,153 bytes, above the 2 MiB per-file limit.") });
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
  await h.send({ type: "scan" });
  const find = vi.mocked(vscode.workspace.findFiles);
  let complete!: (files: vscode.Uri[]) => void;
  const discovery = new Promise<vscode.Uri[]>(resolve => {complete = resolve;});
  find.mockReturnValueOnce(discovery);
  const refresh = h.send({ type: "refresh" });
  expect(h.messages.at(-1)).toEqual({ type: "busy", busy: true, scan: "folder" });
  await h.send({ type: "ready" });
  expect(h.messages.at(-1)).toEqual({ type: "busy", busy: true, scan: "folder" });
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
  await ui.click("#scan");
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
  await ui.click("#scan");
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
  await h.send({ type: "scan" });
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
  await ui.click("#scan");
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
  await ui.click("#scan");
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
  await ui.click("#scan");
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
    [2 * 1024 * 1024 + 1, "2 MiB per-file limit."],
    [5 * 1024 * 1024 + 1, "2 MiB per-file limit."],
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
  await ui.click("#scan");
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
  await ui.click("#scan");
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
  await h.send({ type: "scan" });
  await __fireFileWatcher("change", vscode.Uri.file(path.join(nested, "test-results", "copy.feature")));
  expect(h.view().stale).toBe(false);
  await __fireFileWatcher("change", vscode.Uri.file(path.join(nested, "pay.feature")));
  expect(h.view().stale).toBe(true);
});

it("cancels a pending export if files change while destination selection is open", async () => {
  const h = open();
  await h.send({ type: "scan" });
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
  await original.send({ type: "scan" });
  await original.send({ type: "cache", enabled: true });
  original.panel.dispose();
  const [key] = state.keys();
  await fs.unlink(path.join(storage, key!, graphPath));
  await fs.writeFile(path.join(project, "pay.feature"), "invalid feature");
  const recreated = open();
  await recreated.send({ type: "ready" });
  expect(recreated.view()).toMatchObject({ cached: true, total: 0, scope: "empty" });
  await recreated.send({ type: "scan" });
  expect(recreated.view()).toMatchObject({ cached: true, total: 0, notice: expect.stringContaining("Could not finish") });
  expect(recreated.view()).not.toHaveProperty("diagram");
});

it("reuses only unchanged features while rebuilding the step matches and removing deleted scenarios", async () => {
  const features = new FeatureIndex();
  const parser = FeatureParser.create();
  const parse = vi.spyOn(parser, "parseFeatureContent");
  const read = vi.spyOn(evidence, "readDefectFile");
  const readFeatures = () => read.mock.calls.map(([ref]) => ref.file).filter(file => file.endsWith(".feature"));
  const root = folder(project, 0);
  const scan = () => scanFramework(root, config, parser, new AbortController().signal, { features });
  const pay = uri("pay.feature").fsPath;
  const refund = uri("refund.feature").fsPath;
  const first = await scan();
  expect(parse).toHaveBeenCalledTimes(2);
  expect(readFeatures().sort()).toEqual([pay, refund]);
  read.mockClear();
  expect((await scan()).json).toBe(first.json);
  expect(readFeatures()).toEqual([]);
  expect(parse).toHaveBeenCalledTimes(2);

  await fs.writeFile(refund, scenario("Partial refund"));
  await fs.writeFile(uri("duplicate.steps.ts").fsPath, "When('I pay', async () => {});");
  const next = await scan();
  expect(readFeatures()).toEqual([refund]);
  expect(parse).toHaveBeenCalledTimes(3);
  expect(next.json).toContain("Partial refund");
  expect(next.json).not.toContain("Refund a payment");
  const definitions = (graph: MapGraph) => graph.edges.filter(edge => edge.from === "step:pay.feature:2:3").map(edge => edge.to);
  expect(definitions(next.graph)).toHaveLength(2);
  const [focus] = (await discovered(pay))(root);
  const focused = await scanFramework(root, config, parser, new AbortController().signal, { features, focus: focus! });
  expect(definitions(focused.graph)).toEqual(definitions(next.graph));
  expect(focused.sources.has("refund.feature")).toBe(false);
  expect(focused.json).not.toContain("Partial refund");
  await fs.unlink(refund);
  expect((await scan()).json).toBe(focused.json);
  expect(features.lookup(next.sources.get("refund.feature")!.ref)).toBeUndefined();
  features.clear();
  expect(features.lookup(next.sources.get("pay.feature")!.ref)).toBeUndefined();
});

it("focuses one outline row without showing secret cells in the picker or accepting a stale file version", async () => {
  const file = uri("pay.feature").fsPath;
  const text = [
    "Feature: Pay", "  Scenario Outline: Pay as <password>", "    When I pay",
    "    Examples:", "      | password |", "      | first-secret |", "      | second-secret |",
  ].join("\n");
  await fs.writeFile(file, text);
  const root = folder(project, 0);
  const targets = (await discovered(file))(root);
  expect(targets.map(({ node }) => node.line)).toEqual([6, 7]);
  expect(JSON.stringify(targets)).not.toContain("-secret");
  const focus = targets[1]!;
  const scan = () => scanFramework(root, config, FeatureParser.create(), new AbortController().signal, { focus });
  const selected = await scan();
  expect(selected.graph.nodes.filter(node => node.type === "Example").map(node => node.line)).toEqual([7]);
  expect(selected.json).not.toContain("-secret");
  await fs.writeFile(file, text.replace("second-secret", "other-secret"));
  await expect(scan()).rejects.toThrow(focusUnavailable);
});

it("stops scheduling feature reads on cancellation and never parses a partial batch", async () => {
  const paths = Array.from({ length: 12 }, (_, n) => n + ".feature");
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  const read = vi.fn(async (file: string) => {
    await gate;
    return { ref: { file, id: file, version: "v1", size: 1 }, text: scenario("Pay") };
  });
  const parser = FeatureParser.create();
  const parse = vi.spyOn(parser, "parseFeatureContent");
  const pending = parseFeatures(paths, read, parser, controller.signal, new FeatureIndex());
  expect(read).toHaveBeenCalledTimes(4);
  controller.abort();
  release();
  await expect(pending).rejects.toBe(controller.signal.reason);
  expect(read).toHaveBeenCalledTimes(4);
  expect(parse).not.toHaveBeenCalled();
});

it("removes a missing optional factory from the unavailable list after a successful required retry", async () => {
  await setupFiles({
    "checkout.steps.ts": [
      "import { scoped } from './factory.ts';",
      "const { Before } = scoped();",
      "Before(() => {});",
      "const { Given } = scoped(undefined, { tags: '@checkout' });",
      "Given('I pay', () => {});",
    ].join("\n"),
    "factory.ts": "export { createBdd as scoped } from 'playwright-bdd';",
  });
  const original = evidence.readDefectFile;
  let attempts = 0;
  vi.spyOn(evidence, "readDefectFile").mockImplementation(async (...args) => {
    if (args[0].file === uri("factory.ts").fsPath && ++attempts === 1) {throw new Error("Read interrupted");}
    return original(...args);
  });
  const result = await scanFramework(folder(project, 0), config, FeatureParser.create(), new AbortController().signal,
    { captureUnavailable: true });
  expect(attempts).toBe(2);
  expect(result.sources.has("factory.ts")).toBe(true);
  expect(result.unavailable.has("factory.ts")).toBe(false);
  expect(result.graph.nodes.map(node => node.id)).toContain("definition:checkout.steps.ts:5");
});

it("charges cached outline rows against the same expansion budget as a fresh parse", async () => {
  // Each file expands to over 8 MiB of titles. Neither file exceeds the limit on its own.
  const text = [
    "Feature: Orders", "  Scenario Outline: " + "x".repeat(3000) + " <id>", "    Given I pay",
    "    Examples:", "      | id |", "      | 1 |\n".repeat(1500),
  ].join("\n");
  const parser = FeatureParser.create();
  const signal = new AbortController().signal;
  const features = new FeatureIndex();
  const read = async (file: string) => ({ ref: { file, id: file, version: "1", size: text.length }, text });
  const first = await parseFeatures(["a.feature"], read, parser, signal, features);
  expect(first.scenarios).toHaveLength(1500);
  features.replace(first.entries);
  const files = ["b.feature", "a.feature"];
  await expect(parseFeatures(files, read, parser, signal, features)).rejects.toThrow("feature expansion limit");
  await expect(parseFeatures(files, read, parser, signal)).rejects.toThrow("feature expansion limit");
});

it("opens a current Testing selection without listing every match of its folder override", async () => {
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "testFilePattern" ? ["pay*.feature"] : fallback);
  const h = open(undefined, await discovered(uri("pay.feature").fsPath), undefined, undefined, undefined,
    { ...config, testFilePattern: [] } as unknown as ExtensionConfig);
  const ui = await mount(h.host);
  await ui.click("#focus");
  await ui.click("#results button");
  expect(h.view().diagram?.scenario).toMatchObject({ title: "Pay by card", file: "pay.feature", line: 2 });
  expect(vi.mocked(vscode.workspace.findFiles).mock.calls.some(([glob]) =>
    typeof glob !== "string" && glob.pattern === "pay*.feature")).toBe(false);
});

it("checks a focused test against a different folder pattern before reading its source", async () => {
  const root = folder(project, 0);
  const pay = uri("pay.feature");
  const refund = uri("refund.feature");
  const [focus] = (await discovered(pay.fsPath))(root);
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  vi.spyOn(settings, "get").mockImplementation((key, fallback) => key === "testFilePattern" ? "r*.feature" : fallback);
  const read = vi.spyOn(evidence, "readDefectFile");
  const scan = () => scanFramework(root, config, FeatureParser.create(), new AbortController().signal, { focus: focus! });
  vi.mocked(vscode.workspace.findFiles).mockResolvedValueOnce([refund]);
  await expect(scan()).rejects.toThrow(focusUnavailable);
  expect(read).not.toHaveBeenCalled();
  vi.mocked(settings.get).mockImplementation((key, fallback) => key === "testFilePattern" ? "*.feature" : fallback);
  vi.mocked(vscode.workspace.findFiles).mockResolvedValueOnce([pay, refund]);
  const result = await scan();
  expect(result.json).toContain("Pay by card");
  expect(result.sources.has("refund.feature")).toBe(false);
});

it("checks a shared Examples header once across short rows and reuses the result on refresh", async () => {
  const text = [
    "Feature: Orders", "  Scenario Outline: Audit", "    Given I pay",
    "    Examples:", "      |" + " |".repeat(2000), "      | 1 |\n".repeat(250),
  ].join("\n");
  const check = vi.spyOn(SECRET_HEADER, "test");
  const parser = FeatureParser.create();
  const features = new FeatureIndex();
  const read = async (file: string) => ({ ref: { file, id: file, version: "1", size: text.length }, text });
  const load = () => parseFeatures(["order.feature"], read, parser, new AbortController().signal, features);
  const result = await load();
  expect(result.scenarios).toHaveLength(250);
  expect(result.hasProtectedExamples).toBe(false);
  expect(check).toHaveBeenCalledTimes(2000);
  features.replace(result.entries);
  await load();
  expect(check).toHaveBeenCalledTimes(2000);
});
