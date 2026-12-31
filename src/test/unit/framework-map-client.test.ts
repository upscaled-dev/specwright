import * as path from "node:path";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import * as vscode from "vscode";
import { FeatureParser } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import { MapBrowser, diagramSvg } from "../../framework-map/browser";
import { frameworkSourceInspector } from "../../framework-map/calls";
import { buildFrameworkGraph } from "../../framework-map/graph";
import { mapDocument } from "../../framework-map/document";
import { serializeGraph } from "../../framework-map/storage";
import { mapAction, type MapAction, type MapGraph, type MapMessage, type MapNode } from "../../webview/framework-map-protocol";
import { browserClientCode } from "./helpers/browser-client-bundle.mjs";

async function checkout() {
  const root = path.resolve("checkout");
  const parsed = FeatureParser.create().parseFeatureContent([
    "Feature: Checkout", "  Scenario Outline: Pay with <card>", '    When I pay with "<card>"',
    "    Examples:", "      | card |", "      | Visa |", "      | <img src=x> |",
    ...Array.from({ length: 4998 }, (_, i) => `      | Test ${i + 3} |`),
  ].join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!;
  const source = "When('I pay with {string}', async ({request}) => { await request.post('/payments?token=private'); });";
  const code = frameworkSourceInspector(async () => source);
  const definitions = await code.registrations("pay.steps.ts", extractStepDefsFromSource(source));
  const graph = buildFrameworkGraph(root,
    parsed.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "pay.feature") })),
    definitions.map((def) => ({ ...def, filePath: path.join(root, "pay.steps.ts") })));
  await code.addCalls(graph);
  return { graph, browser: new MapBrowser(graph) };
}

it("renders real checkout rows in the built client, scopes the reverse preview and never executes labels", async () => {
  const { graph, browser } = await checkout();
  const json = serializeGraph(graph);
  expect(json).not.toContain("private");
  expect(browser.scenarios).toHaveLength(5000);
  const last = browser.search({ type: "search", query: "", page: 199, filter: "scenarios" });
  expect(last.rows).toHaveLength(25);
  expect(last.rows.at(-1)).toMatchObject({ title: "Pay with Test 5000", line: 5005 });
  const root = vscode.Uri.file("/extension");
  const html = mapDocument({ asWebviewUri: (value) => value } as vscode.Webview, root);
  const dom = new JSDOM(html, { runScripts: "outside-only" });
  const { document } = dom.window;
  expect(document.querySelector("script")?.getAttribute("src")).toBe(vscode.Uri.joinPath(root, "dist", "framework-map.js").toString());
  const actions: MapAction[] = [];
  let hidden: Extract<MapAction, { type: "diagram-filters" }>["hidden"] = [];
  const send = (data: MapMessage) => dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data }));
  const show = () => {
    const slice = browser.slice(hidden)!;
    const { traceStepId, ...diagram } = slice;
    send({ type: "view", roots: ["checkout"], index: 0, notice: "", cached: false, saved: false, stale: false,
      scope: "full", canFocus: false, hidden, canStore: true,
      snapshot: "different", nodes: browser.graph.nodes.length, edges: browser.graph.edges.length, total: 5000,
      diagram: { ...diagram, ...(traceStepId && { traceStepId }), svg: diagramSvg(slice, true), snippet: "handler" } });
  };
  const postMessage = (action: MapAction) => {
    expect(mapAction(action)).toBe(true);
    actions.push(action);
    if (action.type === "select") {browser.select(action.id, action.stepId); show();}
    if (action.type === "diagram-filters") {hidden = action.hidden; show();}
    if (action.type === "usage") {browser.mode(true); show();}
    if (action.type === "search") {send(browser.search(action));}
    if (action.type === "ready") {show();}
  };
  Object.assign(dom.window, {
    acquireVsCodeApi: () => ({ postMessage }),
    ResizeObserver: class { observe() {} },
  });
  dom.window.Element.prototype.scrollIntoView = () => {};
  dom.window.HTMLDialogElement.prototype.showModal = function () {this.open = true;};
  dom.window.HTMLDialogElement.prototype.close = function () {this.open = false;};
  dom.window.eval(await browserClientCode("framework-map"));
  const control = (id: string) => document.getElementById(id) as HTMLButtonElement;
  expect(control("heading").textContent).toBe("Pay with Visa");
  control("gherkin").click();
  expect(actions.at(-1)).toMatchObject({ type: "select", stepId: "step:pay.feature:6:3" });
  expect(control("source").textContent).toBe("pay.steps.ts:1");
  expect(control("related").textContent).toContain("POST /payments");
  control("usage").click();
  expect(control("summary").textContent).toContain("3 of 5,000");
  const preview = browser.slice()!;
  expect(preview.view.scope).toBe("usage-preview");
  expect(preview.view.totalScenarios).toBe(5000);
  expect(preview.view.nodes).toHaveLength(7);
  const svg = diagramSvg(preview, false);
  expect(svg).toContain("&lt;img src=x&gt;");
  expect(svg).not.toMatch(/<img|<script|data-node=|foreignObject|href=/);
  expect(control("canvas").querySelector("img")).toBeNull();
  expect(control("canvas").querySelectorAll("g[marker-end] path")).toHaveLength(6);
  control("all-usage").click();
  control("last").click();
  expect(control("page").textContent).toContain("Page 200 of 200");
  control("results").querySelectorAll("button")[24]!.click();
  expect(control("heading").textContent).toBe("Pay with Test 5000");
  control("source").click();
  expect(actions.at(-1)).toEqual({ type: "source" });
  expect(browser.selected?.line).toBe(5005);
  control("storage-open").click();
  expect(control("save").disabled).toBe(true);
  control("replace").click();
  control("save").click();
  expect(actions.at(-1)).toEqual({ type: "save", replace: true });
  control("storage-close").click();
  control("export").click();
  document.querySelector<HTMLInputElement>("input[value=full]")!.click();
  control("export-save").click();
  expect(actions.at(-1)).toEqual({ type: "export", format: "full" });
  control("find").click();
  const query = document.querySelector<HTMLInputElement>("#query")!;
  query.value = "POST /payments";
  control("evidence").click();
  expect(control("results").querySelector("span")?.textContent).toBe("POST /payments");
  expect(control("results").textContent).toContain("Uses POST /payments");
  expect(control("results").textContent).toContain("Pay with Visa");
  expect(control("search-summary").textContent).toContain("selection");
  expect(control("results").querySelector("img")).toBeNull();
  expect(control("export-evidence").disabled).toBe(false);
  control("export-evidence").click();
  expect(actions.at(-1)).toEqual({ type: "export", format: "evidence" });
  expect(browser.evidence?.results.find((result) => result.node.title === "Pay with Visa")?.node.line).toBe(6);
  control("example").click();
  query.value = "Pay with Test 4999";
  const previous = browser.search({ type: "search", query: query.value, filter: "scenarios", page: 0 });
  query.value = "Pay with Test 5000";
  send(browser.search({ type: "search", query: query.value, filter: "scenarios", page: 0 }));
  send(previous);
  expect(control("results").querySelector("span")?.textContent).toBe("Pay with Test 5000");
  const enter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  query.dispatchEvent(enter);
  expect(enter.defaultPrevented).toBe(true);
  expect(document.querySelector<HTMLDialogElement>("#picker")?.open).toBe(false);
  expect(browser.selected?.line).toBe(5005);
  expect(serializeGraph(graph) === json).toBe(true);
  dom.window.close();
});

it("only admits bounded path lists and literal relative feature folders", () => {
  const paths = { features: ["**/*.feature"], steps: [], folders: ["apps/shop"] };
  const request = { type: "scan-paths", index: 0, paths };
  expect(mapAction(request)).toBe(true);
  for (const folder of ["/outside", "../folder", "a/../b", "a//b", ".", "*", "x?", "foo[0]", "{a,b}", "a\\b", "C:/x", "a\nb", "a".repeat(2048)]) {
    expect(mapAction({ ...request, paths: { ...paths, folders: [folder] } }), folder).toBe(false);
  }
  for (const change of [{ features: [] }, { steps: ["a", "a"] }, { steps: Array(1) }, { steps: [false] },
    { features: Array.from({ length: 65 }, (_, i) => String(i)) }, { extra: true }]) {
    expect(mapAction({ ...request, paths: { ...paths, ...change } })).toBe(false);
  }
});

it("admits only the editable diagram filters and exact optional step IDs", () => {
  expect(mapAction({ type: "diagram-filters", hidden: ["Step", "Step definition", "Hook", "Fixture"] })).toBe(true);
  expect(mapAction({ type: "diagram-filters", hidden: [] })).toBe(true);
  expect(mapAction({ type: "diagram-filters", hidden: ["Scenario"] })).toBe(false);
  expect(mapAction({ type: "diagram-filters", hidden: ["Step", "Step"] })).toBe(false);
  expect(mapAction({ type: "diagram-filters", hidden: Array(1) })).toBe(false);
  expect(mapAction({ type: "select", id: "definition", stepId: "step" })).toBe(true);
  expect(mapAction({ type: "select", id: "definition", stepId: "" })).toBe(false);
  expect(mapAction({ type: "select", id: "definition", stepId: "s".repeat(4097) })).toBe(false);
  expect(mapAction({ type: "focus", id: "definition", stepId: "step" })).toBe(false);
});

it.each([true, false])("routes a direct request clear of the method card when interactive is %s", (interactive) => {
  const nodes: MapNode[] = [
    { id: "scenario", type: "Scenario", title: "Ship a parcel", file: "orders.feature", line: 2 },
    { id: "step", type: "Step", title: "When I ship", file: "orders.feature", line: 3 },
    { id: "definition", type: "Step definition", title: "When I ship", file: "steps.ts", line: 2 },
    { id: "handler", type: "Handler", title: "ship", file: "actions.ts", line: 1 },
    { id: "method", type: "Method", title: "Delivery.submit", file: "delivery.ts", line: 2 },
    { id: "request", type: "API request", title: "POST /shipments", file: "delivery.ts", line: 3 },
    { id: "status", type: "API request", title: "GET /status", file: "actions.ts", line: 4 },
  ];
  const edges = [["scenario", "step"], ["step", "definition"], ["definition", "handler"],
    ["handler", "method"], ["method", "request"], ["handler", "status"]].map(([from, to]) => ({ from: from!, to: to! }));
  const browser = new MapBrowser({ schemaVersion: 1, scope: "full", nodes, edges });
  const dom = new JSDOM(diagramSvg(browser.slice()!, interactive));
  const document = dom.window.document;
  const method = [...document.querySelectorAll("g > title")].find(({ textContent }) => textContent?.startsWith("Delivery.submit"))!.parentElement!;
  const [left, top] = method.getAttribute("transform")!.match(/\d+/g)!.map(Number);
  const card = method.querySelector("rect")!;
  const paths = [...document.querySelectorAll("g[marker-end] > path")].map((path) => path.getAttribute("d")!);
  const skips = paths.filter((path) => path.includes(" H"));
  expect(paths).toHaveLength(6);
  expect(skips).toHaveLength(1);
  const [, laneStart, laneY, laneEnd] = skips[0]!.match(/(\d+) (\d+) H(\d+) C/)!.map(Number);
  expect(laneStart).toBeLessThan(left!);
  expect(laneEnd).toBeGreaterThan(left! + Number(card.getAttribute("width")));
  expect(laneY! < top! || laneY! > top! + Number(card.getAttribute("height"))).toBe(true);
  dom.window.close();
});

it("keeps ambiguous fan-out paged and the selected path visible beyond both preview limits", () => {
  const nodes = (type: MapNode["type"], count: number): MapNode[] => Array.from({ length: count }, (_, index) => ({
    id: type + index, type, title: type + index, file: "checkout.feature", line: index + 1,
  }));
  const scenarios = nodes("Scenario", 2);
  const steps = nodes("Step", 101);
  const defs = nodes("Step definition", 900);
  const graph: MapGraph = {
    schemaVersion: 1, scope: "full", nodes: [...scenarios, ...steps, ...defs],
    edges: [
      { from: scenarios[0]!.id, to: steps[0]!.id },
      ...steps.map((step) => ({ from: scenarios[1]!.id, to: step.id })),
      ...steps.flatMap((step) => defs.map((def) => ({ from: step.id, to: def.id }))),
    ],
  };
  expect(serializeGraph(graph).length).toBeGreaterThan(1_000_000);
  const browser = new MapBrowser(graph, scenarios[1]!.id);
  browser.select(steps[100]!.id);
  const slice = browser.slice()!;
  expect(slice.steps).toHaveLength(25);
  expect(slice.steps[0]).toEqual({ step: steps[0], count: 900 });
  expect(slice.related).toHaveLength(25);
  expect(slice.relatedCount).toBe(900);
  expect(slice.view.nodes).toContain(steps[100]);
  expect(diagramSvg(slice, false).match(/Step · Ambiguous/g)).toHaveLength(1);
  expect(slice.view.nodes.slice(2)).toEqual(defs.slice(0, 98));
  expect(slice.highlighted.size).toBe(99);
  const hidden = browser.slice(["Step"])!;
  expect(hidden.view.nodes.slice(1)).toEqual(defs.slice(0, 99));
  expect(hidden.bridged.size).toBe(99);
  expect(browser.search({ type: "search", filter: "steps", page: 4, query: "" }).rows).toEqual([steps[100]]);
  expect(browser.search({ type: "search", filter: "related", page: 35, query: "" }).rows.at(-1)).toBe(defs[899]);
  browser.select(defs[899]!.id);
  expect(browser.slice()?.scenario).toBe(scenarios[1]);
  expect(browser.slice()?.view.nodes.slice(0, 3)).toEqual([scenarios[1], steps[100], defs[899]]);
  browser.mode(true);
  const usage = browser.slice()!;
  expect(usage.view.nodes).toContain(defs[899]);
  expect(usage.view.anchorId).toBe(defs[899]!.id);
  expect(usage.view.edges.some((edge) => edge.to === usage.view.anchorId)).toBe(true);
});

it("separates a password from an escaped backslash in the preceding Examples cell", async () => {
  const root = path.resolve("checkout");
  const feature = FeatureParser.create().parseFeatureContent([
    "Feature: Checkout", "Scenario Outline: Name <path>", "  Given x <path>", "Examples:",
    "|path|password|", "|A\\\\|fake-private-value|",
  ].join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!;
  const source = "Given(/^x .+$/, () => {});";
  const code = frameworkSourceInspector(async () => source);
  const definitions = await code.registrations("pay.ts", extractStepDefsFromSource(source));
  const graph = buildFrameworkGraph(root,
    feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "pay.feature") })),
    definitions.map((def) => ({ ...def, filePath: path.join(root, "pay.ts") })));
  expect(graph.nodes.map((node) => node.title)).toEqual(["Name A\\", "Given x A\\", "Given step definition"]);
  expect(serializeGraph(graph)).not.toContain("fake-private-value");
});
