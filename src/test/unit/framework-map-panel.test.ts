import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../../core/extension-config";
import { WorkspaceTrust } from "../../core/workspace-trust";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { FrameworkMapPanel } from "../../framework-map/panel";
import { scanFramework } from "../../framework-map/scan";
import { graphPath } from "../../framework-map/storage";
import type { GraphJob } from "../../framework-map/worker-client";
import { FeatureParser } from "../../parsers/feature-parser";
import type { MapAction, MapMessage } from "../../webview/framework-map-protocol";
import { __fireFileWatcher, __resetFileWatchers, window as hostWindow, workspace as hostWorkspace } from "../__mocks__/vscode";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

// Test the production scanner and graph in-process. The worker tests cover the same job over IPC.
vi.mock(import("../../framework-map/worker-client"), async (original) => ({
  ...await original(),
  graphInWorker: async (job: GraphJob, signal: AbortSignal) => {
    signal.throwIfAborted();
    return buildFrameworkGraph(job.root, job.scenarios, job.definitions, { matchKeywords: job.matchKeywords });
  },
}));

const featurePattern = "**/*.feature";
const stepPattern = "**/*.steps.ts";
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
  expect(h.view().notice).toContain(lock);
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
  find.mockResolvedValueOnce(Array.from({ length: 3001 }, (_, index) => uri(`file-${index}.feature`)));
  await h.send({ type: "refresh" });
  expect(h.view().notice).toBe("Framework Map exceeds the source file limit.");
  find.mockResolvedValueOnce([uri("pay.feature")])
    .mockResolvedValueOnce(Array.from({ length: 3000 }, (_, index) => uri(`file-${index}.steps.ts`)));
  await h.send({ type: "refresh" });
  expect(h.view()).toMatchObject({ total: 1, stale: true, notice: "Framework Map exceeds the source file or step glob limit." });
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
