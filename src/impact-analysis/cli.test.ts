import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";
import { frameworkSourceInspector } from "../framework-map/calls";
import { buildFrameworkGraph } from "../framework-map/graph";
import { maxGraphBytes, serializeGraph } from "../framework-map/storage";
import { graphInWorker } from "../framework-map/worker-client";
import { FeatureParser } from "../parsers/feature-parser";
import { extractStepDefsFromSource } from "../providers/step-definition-provider";
import type { MapGraph } from "../webview/framework-map-protocol";
import { bindImpactGraph, type analyzeImpact } from "./index";
import { run as runImpact } from "./cli";
import request from "./example/request.json";
import sample from "./example/graph.json";
import review from "./example/labels.json";
import warningObservations from "./example/warning-observations.json";
import warningRequest from "./example/warning-request.json";

function buildCli(cwd: string) {
  const cli = path.join(cwd, "impact.cjs");
  buildSync({ entryPoints: [path.join(__dirname, "cli.ts")], outfile: cli, platform: "node", bundle: true });
  return cli;
}

it("links the parsed case from its bound export and rejects a new case at the same file and line", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-source-"));
  try {
    const cli = buildCli(cwd);
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 10000 });
    const feature = "customer.feature";
    const exportMap = (name: string, title: string, step: string) => {
      const { scenarios } = FeatureParser.create().parseFeatureContent(
        `Feature: Customers\n  Scenario: ${title}\n    When ${step}`, { captureStepLocations: true },
      )!;
      const graph = buildFrameworkGraph(cwd, scenarios.map(scenario => ({ ...scenario, filePath: path.join(cwd, feature) })), []);
      const full = path.join(cwd, `${name}.json`);
      const bound = path.join(cwd, `${name}-bound.json`);
      writeFileSync(full, serializeGraph(graph));
      const binding = run("--bind-graph", full, "customer-portal", "a".repeat(40));
      expect(binding).toMatchObject({ status: 0, stderr: "" });
      writeFileSync(bound, binding.stdout);
      return { bound, node: graph.nodes[0]!, source: JSON.parse(binding.stdout).source };
    };
    const before = exportMap("before", "Authorise Visa payment", "I approve the card");
    const after = exportMap("after", "Delete the customer account", "I confirm deletion");
    expect(before.node.id).toBe(after.node.id);
    const input = path.join(cwd, "request.json");
    writeFileSync(input, JSON.stringify({
      source: before.source, requirements: [{ id: "PAY-1", text: "Visa", linked: [before.node.id] }],
    }));
    const valid = run(before.bound, input);
    expect(valid).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(valid.stdout)).toMatchObject({
      source: { repositoryId: "customer-portal", revision: "a".repeat(40), graphFingerprint: before.source.graphFingerprint },
      mapped: 1, total: 1, results: [{
        scenario: { id: before.node.id, title: "Authorise Visa payment", file: feature, line: 2 },
        linked: ["PAY-1"], mapped: true,
      }],
    });
    expect(valid.stdout).not.toContain(cwd);
    const reused = run(after.bound, input);
    expect(reused).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("request source does not match") });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("binds a full map whose formatted wrapper would exceed the snapshot limit", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-large-binding-"));
  try {
    const graph: MapGraph = {
      schemaVersion: 1, scope: "full", edges: [],
      nodes: Array.from({ length: 4096 }, (_, i) => ({
        id: `checkout-${i}`, type: "Scenario", title: "", file: "checkout.feature", line: i + 1,
      })),
    };
    const titleLength = Math.floor((maxGraphBytes - Buffer.byteLength(serializeGraph(graph))) / graph.nodes.length);
    for (const node of graph.nodes) {node.title = "x".repeat(titleLength);}
    const revision = "a".repeat(40);
    const bound = bindImpactGraph(graph, "checkout", revision);
    expect(Buffer.byteLength(JSON.stringify(bound, null, 2))).toBeGreaterThan(maxGraphBytes);
    const input = path.join(cwd, "graph.json");
    writeFileSync(input, serializeGraph(graph));

    const result = runImpact(["--bind-graph", input, "checkout", revision]);
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(maxGraphBytes);
    const decoded = JSON.parse(result);
    expect(decoded.source).toEqual(bound.source);
    expect(decoded.graph.nodes).toHaveLength(graph.nodes.length);
    expect(decoded.graph.nodes.at(-1)).toEqual(graph.nodes.at(-1));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("reconnects the reviewed Visa row through a full Framework Map export after it swaps with Amex", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-moves-"));
  try {
    const cli = buildCli(cwd);
    const worker = path.join(cwd, "framework-map-worker.cjs");
    buildSync({ entryPoints: [path.join(__dirname, "../framework-map/worker.ts")], outfile: worker, platform: "node", bundle: true });
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 10000 });
    const jsonFile = (name: string, content: string) => {
      const file = path.join(cwd, name + ".json");
      writeFileSync(file, content);
      return file;
    };
    const exportMap = async (revision: string, file: string, rows: string[], outlineTitle = "Authorise <card>") => {
      const parsed = FeatureParser.create().parseFeatureContent([
        "Feature: Checkout", "  @SW_CASE_pay-card", `  Scenario Outline: ${outlineTitle}`,
        "    Given a <card> payment", "    Examples:", "      | card | sw_example_id | pin |",
        ...rows,
      ].join("\n"), {
        captureStepLocations: true, deferExampleSubstitution: true, playwrightBddTags: true,
        expansionBudget: { remaining: maxGraphBytes },
      })!;
      const scenarios = parsed.scenarios.map(scenario => ({ ...scenario, filePath: path.join(cwd, file) }));
      const { graph } = await graphInWorker({ root: cwd, scenarios, definitions: [] }, new AbortController().signal, worker);
      const json = serializeGraph(graph);
      expect(json).not.toContain("private-marker");
      const binding = run("--bind-graph", jsonFile(revision, json), "checkout", revision.repeat(40));
      expect(binding).toMatchObject({ status: 0, stderr: "" });
      return { bound: jsonFile(revision + "-bound", binding.stdout), source: JSON.parse(binding.stdout).source };
    };
    const visa = "      | Visa | visa | private-marker-visa |";
    const amex = "      | Amex | amex | private-marker-amex |";
    const beforeFile = "checkout.feature";
    const before = await exportMap("a", beforeFile, [visa, amex]);
    const swapped = await exportMap("b", beforeFile, [amex, visa]);
    const movedFile = "features/cards.feature";
    const moved = await exportMap("c", movedFile, [amex, visa]);
    const oldVisa = { id: "scenario:checkout.feature:7", title: "Authorise Visa", file: beforeFile, line: 7 };
    const request = jsonFile("review", JSON.stringify({ source: before.source, nodeIds: [oldVisa.id] }));
    for (const invalid of [
      { source: { ...before.source, revision: "HEAD" }, nodeIds: [oldVisa.id] },
      { source: before.source, nodeIds: [oldVisa.id, oldVisa.id] },
    ]) {
      const bad = jsonFile("invalid", JSON.stringify(invalid));
      expect(() => runImpact(["--review-moves", before.bound, swapped.bound, bad])).toThrow(/source proof|unique reviewed node IDs/);
    }
    const oldLink = jsonFile("original-impact", JSON.stringify({
      source: before.source, requirements: [{ id: "PAY-1", text: "authorise card", linked: [oldVisa.id] }],
    }));
    expect(run(swapped.bound, oldLink)).toMatchObject({
      status: 1, stdout: "", stderr: expect.stringContaining("request source does not match"),
    });
    for (const [after, file] of [[swapped, beforeFile], [moved, movedFile]] as const) {
      const afterVisa = { id: `scenario:${file}:8`, title: "Authorise Visa", file, line: 8 };
      const review = run("--review-moves", before.bound, after.bound, request);
      expect(review).toMatchObject({ status: 0, stderr: "" });
      const report = JSON.parse(review.stdout);
      expect(report).toEqual({
        schemaVersion: 1, scope: "example-moves", beforeSource: before.source, source: after.source,
        results: [{ status: "resolved", before: oldVisa, after: afterVisa }],
      });
      expect(runImpact(["--review-moves", before.bound, after.bound, request])).toBe(review.stdout);
      const impactRequest = jsonFile("new-impact", JSON.stringify({
        source: report.source,
        requirements: [{ id: "PAY-1", text: "authorise card", linked: [report.results[0].after.id] }],
      }));
      const impact = run(after.bound, impactRequest);
      expect(impact).toMatchObject({ status: 0, stderr: "" });
      expect(JSON.parse(impact.stdout)).toMatchObject({ mapped: 1, results: [
        { scenario: afterVisa, linked: ["PAY-1"], mapped: true },
        { scenario: { id: `scenario:${file}:7`, title: "Authorise Amex", file, line: 7 }, linked: [], mapped: false },
      ] });
    }
    expect(run("--review-moves", moved.bound, swapped.bound, request)).toMatchObject({
      status: 1, stdout: "", stderr: expect.stringContaining("request source does not match"),
    });
    expect(run("--review-moves", before.bound, swapped.bound)).toMatchObject({
      status: 1, stdout: "", stderr: expect.stringContaining("Usage:"),
    });
    const titleWithoutPlaceholders = await exportMap("d", movedFile, [amex, visa], "Authorise");
    const projected = run("--review-moves", before.bound, titleWithoutPlaceholders.bound, request);
    expect(projected).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(projected.stdout).results).toEqual([{
      status: "resolved", before: oldVisa, after: { id: `scenario:${movedFile}:8`, title: "Authorise", file: movedFile, line: 8 },
    }]);
    expect(projected.stdout).not.toContain("private-marker");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("reports a deleted caller separately from surviving and new callers in two full exports", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-callers-"));
  try {
    const cli = buildCli(cwd);
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 10000 });
    const file = "checkout.feature";
    const stepFile = "steps.ts";
    const source = "Given('a card payment', () => {});";
    const inspector = frameworkSourceInspector(async name => name === stepFile ? source : undefined);
    const definitions = (await inspector.registrations(stepFile, extractStepDefsFromSource(source)))
      .map(definition => ({ ...definition, filePath: path.join(cwd, stepFile) }));
    const jsonFile = (name: string, value: string) => {
      const destination = path.join(cwd, name + ".json");
      writeFileSync(destination, value);
      return destination;
    };
    const exportMap = (revision: string, rows: readonly (readonly [string, string])[]) => {
      const feature = ["Feature: Checkout", ...rows.flatMap(([id, name]) => [
        `  @SW_CASE_${id}`, `  Scenario: ${name}`, "    Given a card payment",
      ])].join("\n");
      const { scenarios } = FeatureParser.create().parseFeatureContent(feature, { captureStepLocations: true })!;
      const graph = buildFrameworkGraph(cwd, scenarios.map(scenario => ({ ...scenario, filePath: path.join(cwd, file) })), definitions);
      const binding = run("--bind-graph", jsonFile(revision, serializeGraph(graph)), "checkout", revision.repeat(40));
      expect(binding).toMatchObject({ status: 0, stderr: "" });
      const { source } = JSON.parse(binding.stdout);
      const nodeIds = graph.nodes.filter(node => node.type === "Step definition").map(node => node.id);
      expect(nodeIds).toHaveLength(1);
      return { file: jsonFile(revision + "-bound", binding.stdout), reviewed: { source, nodeIds } };
    };
    const before = exportMap("a", [["visa", "Pay by Visa"], ["amex", "Pay by Amex"]]);
    const after = exportMap("b", [["maestro", "Pay by Maestro"], ["amex", "Pay by Amex"]]);
    const input = jsonFile("review", JSON.stringify({ before: before.reviewed, after: after.reviewed }));
    const result = run("--review-callers", before.file, after.file, input);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      status: "complete", beforeSource: before.reviewed.source, source: after.reviewed.source, unresolved: [],
      current: [
        { caller: { title: "Pay by Maestro", file, line: 3 }, path: ["scenario:checkout.feature:3", "step:checkout.feature:3:4", ...after.reviewed.nodeIds] },
        { caller: { title: "Pay by Amex", file, line: 6 }, path: ["scenario:checkout.feature:6", "step:checkout.feature:6:7", ...after.reviewed.nodeIds] },
      ],
      removed: [
        { caller: { title: "Pay by Visa", file, line: 3 }, path: ["scenario:checkout.feature:3", "step:checkout.feature:3:4", ...before.reviewed.nodeIds] },
      ],
    });
    expect(run("--review-callers", before.file, after.file, input).stdout).toBe(result.stdout);

    const missing = jsonFile("missing", JSON.stringify({ before: null, after: after.reviewed }));
    const afterOnly = run("--review-callers", "-", after.file, missing);
    expect(afterOnly).toMatchObject({ status: 0, stderr: "" });
    expect(runImpact(["--review-callers", "-", after.file, missing])).toBe(afterOnly.stdout);
    expect(JSON.parse(afterOnly.stdout)).toMatchObject({
      status: "incomplete", reasons: ["missing-before"], current: report.current, removed: [], unresolved: [],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("keeps a real removal separate from unresolved calls and explains the gap in labelled replay", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-caller-gaps-"));
  try {
    const file = "checkout.feature";
    const stepFile = "steps.ts";
    const methodFile = "checkout.ts";
    const feature = ["Feature: Checkout", ...["Visa", "Amex", "Cash"].flatMap(card => [
      `  @SW_CASE_${card.toLowerCase()}`, `  Scenario: Pay by ${card}`, `    Given I select ${card}`,
    ])].join("\n");
    const { scenarios } = FeatureParser.create().parseFeatureContent(feature, { captureStepLocations: true })!;
    const save = (name: string, content: string) => {
      const filename = path.join(cwd, `${name}.json`);
      writeFileSync(filename, content);
      return filename;
    };
    const direct = "() => new Checkout().submit()";
    const empty = "() => {}";
    const exportMap = async (name: string, revision: string, visa: string, cash: string) => {
      const steps = ["import { Checkout, Derived, WithField } from './checkout';", `Given('I select Visa', ${visa});`,
        `Given('I select Amex', ${direct});`, `Given('I select Cash', ${cash});`].join("\n");
      const methods = "export class Checkout { constructor(settle = false) { if (settle) this.submit(); } "
        + "submit() {} receipt() {} viaParam(value = this.submit()) { return value; } }\n"
        + "export class Derived extends Checkout { receipt() {} }\n"
        + "export class WithField { paid = new Checkout().submit(); receipt() {} }";
      const inspector = frameworkSourceInspector(async name => name === stepFile ? steps : name === methodFile ? methods : undefined);
      const definitions = (await inspector.registrations(stepFile, extractStepDefsFromSource(steps)))
        .map(definition => ({ ...definition, filePath: path.join(cwd, stepFile) }));
      const graph = buildFrameworkGraph(cwd, scenarios.map(scenario => ({ ...scenario, filePath: path.join(cwd, file) })), definitions);
      await inspector.addCalls(graph);
      const { source, graph: bound } = bindImpactGraph(graph, "checkout", revision.repeat(40));
      const nodeIds = [bound.nodes.find(node => node.title === "Checkout.submit")!.id];
      return { file: save(name, JSON.stringify({ source, graph: bound })), review: { source, nodeIds }, graph: bound };
    };
    const before = await exportMap("before", "a", direct, direct);
    for (const [i, visa] of ["() => new Checkout().viaParam()", "({ value = new Checkout().submit() } = {}) => {}",
      "() => new Checkout(true)", "(value = new Checkout(true)) => {}",
      "() => new Checkout(true).receipt()", "() => { const payment = new Checkout(true); payment.receipt(); }",
      "() => new Derived(true).receipt()", "() => new WithField().receipt()",
      "() => new Checkout().submit`card`"].entries()) {
      const after = await exportMap(`after-${i}`, "b", visa, empty);
      const reviewFile = save("review", JSON.stringify({ before: before.review, after: after.review }));
      const report = JSON.parse(runImpact(["--review-callers", before.file, after.file, reviewFile]));
      expect(report).toMatchObject({
        status: "incomplete", current: [{ caller: { title: "Pay by Amex", file, line: 6 } }],
        removed: [{ caller: { title: "Pay by Cash", file, line: 9 } }],
        unresolved: [{ caller: { title: "Pay by Visa", file, line: 3 } }],
      });
      const input = save("request", JSON.stringify({ source: after.review.source, changedNodeIds: after.review.nodeIds }));
      const impact = JSON.parse(runImpact([after.file, input]));
      expect(impact).toMatchObject({ mapped: 1, unresolvedCalls: { unclassifiedCalls: expect.any(Number) } });
      expect(impact.unresolvedCalls.unclassifiedCalls).toBeGreaterThan(0);
      if (visa.includes(".receipt()")) {
        const receipt = after.graph.nodes.find(node => node.title.endsWith(".receipt"))!;
        const receiptInput = save("receipt", JSON.stringify({ source: after.review.source, changedNodeIds: [receipt.id] }));
        expect(JSON.parse(runImpact([after.file, receiptInput]))).toMatchObject({ mapped: 1, results: [{
          scenario: { title: "Pay by Visa", file, line: 3 }, changePath: expect.arrayContaining([receipt]),
        }] });
      }
      const args = [after.file, input, "--replay"];
      const labels = save("labels", JSON.stringify({ ...JSON.parse(runImpact(args)),
        relevant: ["scenario:checkout.feature:3", "scenario:checkout.feature:6"] }));
      expect(JSON.parse(runImpact([...args, labels]))).toMatchObject({
        unresolvedCalls: impact.unresolvedCalls, shortlist: { recall: 0.5 },
      });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([
  "export function fulfil() { return 1; }",
  "export const fulfil = () => { return 1; };",
])("traces the imported handler in %s to exactly its 24 callers", async (declaration) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-"));
  const before = `${declaration}\nexport { paused } from './operations';`;
  const after = `// Fulfilment\n${before.replace("return 1", "return 2")}`;
  const stepFile = "steps.ts";
  const helperFile = "helper.ts";
  const steps = [
    "import { fulfil as dispatch } from './helper.js';",
    "import { pay } from './operations';",
    "When('I dispatch the parcel', dispatch);",
    "When('I pay for the parcel', pay);",
    "When('I view the parcel', () => {});",
  ].join("\n");
  const operations = "export { fulfil as pay } from './helper';\nexport const paused = true;";
  try {
    const sources = new Map([[stepFile, steps], [helperFile, after], ["operations.ts", operations]]);
    const inspector = frameworkSourceInspector(async (file) => sources.get(file));
    const definitions = (await inspector.registrations(stepFile, extractStepDefsFromSource(steps)))
      .map((def) => ({ ...def, filePath: path.join(cwd, stepFile) }));
    const routes = Array.from({ length: 24 }, (_, i) => ({
      title: `Route ${i + 1}`, step: i < 12 ? "dispatch" : "pay for", line: 2 + i * 2, registration: i < 12 ? 3 : 4,
    }));
    const feature = ["Feature: Fulfilment", ...routes.flatMap(({ title, step }) => [
      `  Scenario: ${title}`, `    When I ${step} the parcel`,
    ]), "  Scenario: Check status", "    When I view the parcel"].join("\n");
    const parsed = FeatureParser.create().parseFeatureContent(feature, { captureStepLocations: true })!;
    const graph = buildFrameworkGraph(cwd, parsed.scenarios.map((scenario) => ({
      ...scenario, filePath: path.join(cwd, "fulfilment.feature"),
    })), definitions);
    await inspector.addCalls(graph);
    const mapFile = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    writeFileSync(mapFile, serializeGraph(graph));
    writeFileSync(input, JSON.stringify({ changes: [{ file: helperFile, before, after }] }));
    const report = JSON.parse(runImpact([mapFile, input])) as ReturnType<typeof analyzeImpact>;

    expect(report.mapped).toBe(24);
    expect(report.warnings).toEqual([]);
    expect(report.changed).toEqual([expect.objectContaining({ type: "Handler", title: "fulfil", file: helperFile, line: 2 })]);
    expect(report.results.map(({ scenario, changePath }) => [scenario.title, changePath?.map(({ title, file, line }) => [title, file, line])]))
      .toEqual(routes.map(({ title, step, line, registration }) => [title, [
        [title, "fulfilment.feature", line],
        [`When I ${step} the parcel`, "fulfilment.feature", line + 1],
        [`When I ${step} the parcel`, stepFile, registration],
        ["fulfil", helperFile, 2],
      ]]));

    writeFileSync(input, JSON.stringify({ changes: [
      { file: helperFile, before: declaration, after },
      { file: "operations.ts", before: operations, after: operations },
    ] }));
    const cli = buildCli(cwd);
    const review = spawnSync(process.execPath, [cli, mapFile, input, "--review-imports"], { cwd, encoding: "utf8", timeout: 10000 });
    expect(review).toMatchObject({ status: 0, stderr: "" });
    const { importReview, ...primary } = JSON.parse(review.stdout);
    expect(primary).toEqual(JSON.parse(runImpact([mapFile, input])));
    expect(primary.results).toEqual(report.results);
    expect(importReview).toEqual({
      before: { scope: "supplied-source-pairs", components: [], unresolved: [], skipped: [] },
      after: { scope: "supplied-source-pairs", components: [{ files: [helperFile, "operations.ts"], edges: [
        { from: 0, to: 1, line: 3 }, { from: 1, to: 0, line: 1 },
      ] }], unresolved: [], skipped: [] },
    });
    writeFileSync(input, JSON.stringify({ changes: [{ file: helperFile, before, after }] }));
    for (const node of graph.nodes) {
      if (node.type === "Handler") {node.type = "Method";}
    }
    writeFileSync(mapFile, serializeGraph(graph));
    const legacy = JSON.parse(runImpact([mapFile, input])) as typeof report;
    expect(legacy).toMatchObject({ mapped: 24, warnings: [], changed: [{ type: "Method", title: "fulfil", file: helperFile, line: 2 }] });
    expect(legacy.results.map(({ changePath }) => changePath?.map(({ id }) => id)))
      .toEqual(report.results.map(({ changePath }) => changePath?.map(({ id }) => id)));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([
  ["function", "export async function dispatch({ request }) {"],
  ["const", "export const dispatch = async ({ request }) => {"],
])("traces a method-only change through an imported %s handler", async (_form, declaration) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-dispatch-"));
  const featureFile = "features/dispatch.feature";
  const stepFile = "features/steps/dispatch.ts";
  const handlerFile = "features/actions/dispatch.ts";
  const serviceFile = "features/services/delivery.ts";
  const steps = [
    "import { send as run } from '../routes';",
    "When('I dispatch express', run);",
    "When('I dispatch standard', run);",
    "When('I collect in store', () => {});",
  ].join("\n");
  const service = [
    "export class Delivery {",
    "  async submit() {",
    "    await this.request.post('/shipments?token=secret');",
    "  }",
    "}",
  ].join("\n");
  const sources = new Map([
    [stepFile, steps],
    ["features/routes.ts", "export { dispatch as send } from './actions/dispatch';"],
    [handlerFile, [
      "import { Delivery as Client } from '../services/delivery';",
      declaration,
      "  const delivery = new Client(request);",
      "  await delivery.submit();",
      "  await request.get('/status?token=secret');",
      "}",
    ].join("\n")],
    [serviceFile, service],
  ]);
  try {
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Dispatch",
      "  Scenario: Express shipping", "    When I dispatch express",
      "  Scenario: Standard shipping", "    When I dispatch standard",
      "  Scenario: Store pickup", "    When I collect in store",
    ].join("\n"), { captureStepLocations: true })!;
    const inspector = frameworkSourceInspector(async (file) => sources.get(file));
    const definitions = (await inspector.registrations(stepFile, extractStepDefsFromSource(steps)))
      .map((definition) => ({ ...definition, filePath: path.join(cwd, stepFile) }));
    const graph = buildFrameworkGraph(cwd, feature.scenarios.map((scenario) => ({
      ...scenario, filePath: path.join(cwd, featureFile),
    })), definitions);
    await inspector.addCalls(graph);
    const map = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    const exported = serializeGraph(graph);
    writeFileSync(map, exported);
    const analyze = (value: unknown) => {
      writeFileSync(input, JSON.stringify(value));
      return JSON.parse(runImpact([map, input])) as ReturnType<typeof analyzeImpact>;
    };
    const report = analyze({ changes: [{ file: serviceFile, before: service.replace("shipments", "parcels"), after: service }] });
    const method = ["Method", "Delivery.submit", serviceFile, 2];
    const paths = [
      [["Scenario", "Express shipping", featureFile, 2], ["Step", "When I dispatch express", featureFile, 3],
        ["Step definition", "When I dispatch express", stepFile, 2]],
      [["Scenario", "Standard shipping", featureFile, 4], ["Step", "When I dispatch standard", featureFile, 5],
        ["Step definition", "When I dispatch standard", stepFile, 3]],
    ].map((prefix) => [...prefix, ["Handler", "dispatch", handlerFile, 2], method]);
    const observed = (value: typeof report) => value.results.map(({ changePath }) =>
      changePath?.map(({ type, title, file, line }) => [type, title, file, line]));
    expect(report).toMatchObject({ mapped: 2, warnings: [], changed: [{ type: "Method", title: "Delivery.submit" }] });
    expect(observed(report)).toEqual(paths);

    const requestNode = graph.nodes.find(({ title }) => title === "POST /shipments")!;
    const bound = bindImpactGraph(graph, "dispatch", "a".repeat(40));
    writeFileSync(map, JSON.stringify(bound));
    const seeded = analyze({ source: bound.source, changedNodeIds: [requestNode.id] });
    expect(seeded.mapped).toBe(2);
    expect(observed(seeded)).toEqual(paths.map((route) => [...route, ["API request", "POST /shipments", serviceFile, 3]]));
    expect(graph.edges).toContainEqual({ from: graph.nodes.find(({ type }) => type === "Handler")!.id,
      to: graph.nodes.find(({ title }) => title === "GET /status")!.id });
    expect(exported).not.toContain("token=secret");
    expect(analyze({ changes: [{ file: serviceFile, before: `// formatting\n${service}`, after: service }] }))
      .toMatchObject({ mapped: 0, warnings: [], changed: [] });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each(["sha1", "sha256"])("compares full %s commit IDs and prints no report on error", (format) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-"));
  // Never let a parent Git hook redirect this fixture to the developer's repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (args: string[], input = "", timestamp = "2026-12-01T12:00:00Z") => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", ...args,
  ], { cwd, env: { ...env, GIT_AUTHOR_DATE: "2026-12-01T11:00:00Z", GIT_COMMITTER_DATE: timestamp }, input, encoding: "utf8" }).trim();
  const commit = (source: string, timestamp?: string) => {
    const blob = git(["hash-object", "-w", "--stdin"], source);
    const context = git(["hash-object", "-w", "--stdin"], "import './checkout';");
    const tree = git(["mktree"], `100644 blob ${blob}\tcheckout.ts\n100644 blob ${context}\tcontext.ts\n`);
    return git(["commit-tree", tree, "-m", "fixture"], "", timestamp);
  };
  try {
    const cli = buildCli(cwd);
    git(["init", "--bare", "--quiet", `--object-format=${format}`]);
    const { before, after } = request.changes[0]!;
    const base = commit(before);
    const head = commit(after, "2026-12-01T12:00:01Z");
    const firstLine = "\uFEFFexport class Checkout { submit() { return 1; } }";
    const withBom = commit(firstLine);
    const input = path.join(cwd, "input.json");
    const map = path.join(cwd, "graph.json");
    writeFileSync(map, JSON.stringify(sample));
    const run = (...args: string[]) => spawnSync(process.execPath,
      [cli, map, input, ...args], { cwd, env, encoding: "utf8", timeout: 10000 });
    writeFileSync(input, "{}");
    if (format === "sha256") {
      const abbreviated = run("--git", base.slice(0, 40), head.slice(0, 40));
      expect(abbreviated).toMatchObject({ status: 1, stdout: "" });
      expect(abbreviated.stderr).toContain("full commit IDs");
    }
    const report = run("--git", base, head);
    expect(report.stderr).toBe("");
    expect(report.status).toBe(0);
    const result = JSON.parse(report.stdout);
    expect(result.revision).toEqual({ base, head });
    expect(result.results.map((row: { scenario: { title: string } }) => row.scenario.title))
      .toEqual(["Order with Visa", "Order with Amex"]);
    expect(report.stdout).not.toContain("/old");
    const compared = run("--git", base, head, "--compare-suggestions");
    expect(compared).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(compared.stdout)).toEqual({
      ...result, suggestionComparison: { status: "available", lambda: 0.75, limit: 10, total: 0, omitted: 0, baseline: [], mmr: [] },
    });
    const withImport = commit(`import './context';\n${after}`);
    const review = run("--git", base, withImport, "--review-imports");
    expect(review).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(review.stdout).importReview).toEqual({
      before: { scope: "supplied-source-pairs", components: [], unresolved: [], skipped: [] },
      after: { scope: "supplied-source-pairs", components: [], skipped: [], unresolved: [{ file: "checkout.ts", counts: { missing: 1 } }] },
    });
    const visa = "scenario:checkout.feature:7";
    const amex = "scenario:checkout.feature:8";
    const refund = "scenario:checkout.feature:9";
    const labels = path.join(cwd, "labels.json");
    const codeTemplate = JSON.parse(run("--git", base, head, "--replay").stdout);
    writeFileSync(labels, JSON.stringify({ ...codeTemplate, relevant: [visa, amex], irrelevant: [refund] }));
    const codeReplay = run("--git", base, head, "--replay", labels);
    expect(codeReplay).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(codeReplay.stdout)).toMatchObject({
      warnings: [],
      mapped: { found: 2 },
      comparison: {
        changedPaths: {
          results: [{ id: visa, outcome: "relevant" }, { id: amex, outcome: "relevant" }], missed: 0,
        },
        combined: { results: [], missed: 2, additional: { results: [] } },
      },
    });
    const codeBenchmark = run("--git", base, head, "--benchmark", labels);
    expect(codeBenchmark).toMatchObject({ status: 0, stderr: "" });
    const { benchmark, ...replayed } = JSON.parse(codeBenchmark.stdout);
    expect(replayed).toEqual(JSON.parse(codeReplay.stdout));
    expect(benchmark).toMatchObject({ cases: 3, unresolvedChangedFiles: 0 });
    const cutoff = "2026-12-01T12:00:01.000Z";
    const datedArgs = ["--git", base, head, "--as-of", cutoff];
    for (const options of [["--replay"], ["--benchmark", labels], ["--pilot"]]) {
      expect(run(...datedArgs, ...options)).toMatchObject({
        status: 1, stdout: "", stderr: expect.stringContaining("Use --bind-graph"),
      });
    }
    const binding = spawnSync(process.execPath, [cli, "--bind-graph", map, "checkout", head], {
      cwd, env, encoding: "utf8", timeout: 10000,
    });
    expect(binding).toMatchObject({ status: 0, stderr: "" });
    const { source } = JSON.parse(binding.stdout);
    writeFileSync(map, binding.stdout);
    const dated = run(...datedArgs, "--replay");
    expect(dated).toMatchObject({ status: 0, stderr: "" });
    const datedTemplate = JSON.parse(dated.stdout);
    expect(datedTemplate).toMatchObject({ source: { ...source, revision: head }, asOf: cutoff, laterDefects: [] });
    writeFileSync(labels, JSON.stringify({
      ...datedTemplate,
      laterDefects: [{ id: "SHOP-320", reportedAt: "2026-12-01T12:00:01.001Z", reproducers: [visa] }],
    }));
    const observations = path.join(cwd, "observations.json");
    writeFileSync(observations, JSON.stringify({
      snapshot: datedTemplate.snapshot,
      warningReview: { judgments: [{ rule: "unmapped-source", file: "checkout.ts", actionable: true }] },
    }));
    const graded = run(...datedArgs, "--benchmark", labels, observations);
    expect(graded).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(graded.stdout)).toMatchObject({
      source, asOf: cutoff, revision: { base, head }, benchmark: {
        cases: 3,
        warningQuality: {
          notifications: "disabled",
          rules: expect.arrayContaining([expect.objectContaining({
            rule: "unmapped-source", missed: 1, actionableFraction: null, emitted: [], missedFiles: ["checkout.ts"],
          })]),
        },
      },
      laterDefects: { total: 1, mapped: 1, results: [{ id: "SHOP-320", status: "mapped" }] },
      shortlist: { precision: null, recall: null, unreviewed: 2 },
    });
    const blinded = run(...datedArgs, "--pilot");
    expect(blinded).toMatchObject({ status: 0, stderr: "" });
    const pilot = JSON.parse(blinded.stdout);
    expect(pilot).toMatchObject({
      source, asOf: cutoff, revision: { base, head }, changedFiles: ["checkout.ts"], laterDefects: [],
      cases: expect.arrayContaining([{ id: visa, title: "Order with Visa", type: "Example", file: "checkout.feature", line: 7, relevant: null }]),
    });
    expect(pilot).not.toHaveProperty("missingTests");
    expect(pilot).not.toHaveProperty("warnings");
    const pilotFile = path.join(cwd, "pilot.json");
    writeFileSync(pilotFile, JSON.stringify({
      ...pilot, cases: pilot.cases.map((row: { id: string }) => ({ ...row, relevant: row.id === visa ? true : null })),
      laterDefects: [{ id: "SHOP-320", reportedAt: "2026-12-01T12:00:01.001Z", reproducers: [visa] }],
    }));
    const pilotResult = run(...datedArgs, "--pilot", pilotFile);
    expect(pilotResult).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(pilotResult.stdout)).toMatchObject({
      asOf: cutoff, revision: { base, head },
      laterDefects: { mapped: 1, results: [{ id: "SHOP-320", status: "mapped" }] },
      shortlist: { found: 1, unreviewed: 1, missed: 0 }, benchmark: { cases: 3, warningQuality: { notifications: "disabled" } },
    });
    for (const [first, second] of [[base, head], [head, base]] as const) {
      const future = run("--git", first, second, "--as-of", "2026-12-01T12:00:00.000Z", "--replay");
      expect(future).toMatchObject({ status: 1, stdout: "" });
      expect(future.stderr).toContain("Git commits must be recorded by the replay cutoff.");
    }
    const unrelated = "scenario:checkout.feature:13";
    const checkout = sample as MapGraph;
    const bound = bindImpactGraph({
      ...checkout,
      nodes: [...checkout.nodes, { id: unrelated, type: "Scenario", title: "Sign in", file: "checkout.feature", line: 13 }],
    }, "checkout", head);
    writeFileSync(map, JSON.stringify(bound));
    writeFileSync(input, JSON.stringify({
      source: bound.source,
      requirements: [{ id: "AC-PAY", text: "Reimbursement", linked: [amex] }],
      synonyms: request.synonyms,
      pageSize: 1,
    }));
    const template = JSON.parse(run("--git", base, head, "--replay").stdout);
    writeFileSync(labels, JSON.stringify({ ...template, relevant: [unrelated, refund, amex, visa] }));
    const scored = run("--git", base, head, "--replay", labels);
    expect(scored).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(scored.stdout)).toMatchObject({
      source: bound.source, revision: { base, head },
      links: { found: 1, missed: 3, missedIds: [unrelated, refund, visa] },
      mapped: { found: 2, missed: 2, missedIds: [unrelated, refund] },
      suggestions: { found: 1, missed: 3, missedIds: [unrelated, amex, visa] },
      shortlist: { found: 3, missed: 1, missedIds: [unrelated] },
      missedIds: [unrelated],
      comparison: {
        links: { results: [{ id: amex, outcome: "relevant" }] },
        changedPaths: { results: [{ id: visa, outcome: "relevant" }, { id: amex, outcome: "relevant" }] },
        glossary: { additional: { results: [{ id: refund, outcome: "relevant" }] } },
      },
    });
    expect(run("--git", head, base, "--replay", labels)).toMatchObject({
      status: 1, stdout: "", stderr: expect.stringContaining("must match the Git head"),
    });
    writeFileSync(input, "{}");
    const bom = structuredClone(sample);
    const method = bom.nodes.find((n) => n.title === "Checkout.submit")!;
    const id = "method:checkout.ts:1:25";
    for (const edge of bom.edges) {
      if (edge.from === method.id) {edge.from = id;}
      if (edge.to === method.id) {edge.to = id;}
    }
    method.id = id;
    method.line = 1;
    writeFileSync(map, JSON.stringify(bom));
    const edited = run("--git", head, withBom);
    expect(edited.status).toBe(0);
    expect(JSON.parse(edited.stdout)).toMatchObject({ mapped: 2, changed: [{ id }] });
    writeFileSync(map, JSON.stringify(sample));
    const unchanged = run("--git", head, head);
    expect(unchanged.status).toBe(0);
    expect(JSON.parse(unchanged.stdout)).toMatchObject({ total: 0, results: [], warnings: [] });
    const commitTree = (entry: string) => git(["commit-tree", git(["mktree"], entry), "-m", "fixture"]);
    const commitFeature = (text: string) =>
      commitTree(`100644 blob ${git(["hash-object", "-w", "--stdin"], text)}\tcheckout.feature\n`);
    const feature = run("--git", commitFeature("Feature: Old"), commitFeature("Feature: Checkout"));
    expect(feature).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(feature.stdout)).toMatchObject({
      warnings: [], mapped: 3, changed: [{ id: visa }, { id: amex }, { id: refund }],
    });
    const nest = (commitId: string) => commitTree(`040000 tree ${git(["rev-parse", `${commitId}^{tree}`])}\te2e\n`);
    const nested = run("--git", nest(base), nest(head));
    expect(nested).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(nested.stdout).warnings).toContain(
      "No changed path matches the map, but e2e/checkout.ts overlaps a mapped path. Use paths relative to the same folder.",
    );
    expect(run("--git", "--help", head)).toMatchObject({ status: 1, stdout: "" });
    writeFileSync(input, JSON.stringify(request));
    expect(run("--git", base, head)).toMatchObject({ status: 1, stdout: "" });
    writeFileSync(input, "{private text");
    const failure = run();
    expect(failure).toMatchObject({ status: 1, stdout: "" });
    expect(failure.stderr).not.toContain("private");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("lists the entire blind case set before grading a populated pilot through the bundled command", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-pilot-"));
  try {
    const cli = buildCli(cwd);
    const map = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    const formFile = path.join(cwd, "form.json");
    const labels = path.join(cwd, "labels.json");
    const observations = path.join(cwd, "observations.json");
    const missed = "scenario:account.feature:2:a";
    const other = "scenario:account.feature:2:b";
    const late = "scenario:account.feature:10";
    const [visa, amex] = review.relevant;
    const [refund] = review.irrelevant;
    writeFileSync(map, JSON.stringify({
      ...sample, nodes: [...sample.nodes,
        { id: other, type: "Scenario", title: "Read profile", file: "account.feature", line: 2 },
        { id: late, type: "Scenario", title: "Inspect account", file: "account.feature", line: 10 },
        { id: missed, type: "Scenario", title: "Close account", file: "account.feature", line: 2 },
      ],
    }));
    const silent = "checkout.ts";
    writeFileSync(input, JSON.stringify({
      ...request, changes: [...request.changes, { file: "settings.json", before: "{}", after: "[1]" }],
    }));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, map, input, ...args], { cwd, encoding: "utf8", timeout: 10000 });
    const blind = run("--pilot");
    expect(blind).toMatchObject({ status: 0, stderr: "" });
    const form = JSON.parse(blind.stdout);
    expect(Object.keys(form)).toEqual([
      "snapshot", "predictionFingerprint", "cases", "changedFiles", "warningRules", "reviewDurationMs", "warningJudgments", "missingTests",
    ]);
    expect(form).toMatchObject({
      cases: [{ id: missed, type: "Scenario", title: "Close account", file: "account.feature", line: 2, relevant: null },
        { id: other, relevant: null }, { id: late, relevant: null }, { id: visa, type: "Example", relevant: null },
        { id: amex, type: "Example", relevant: null }, { id: refund, relevant: null }],
      changedFiles: [silent, "settings.json"], warningRules: expect.arrayContaining(["unsupported-file", "unmapped-source"]),
      reviewDurationMs: null, warningJudgments: [], missingTests: [],
    });
    expect(form.cases.map((item: object) => Object.keys(item))).toEqual(
      Array(6).fill(["id", "type", "title", "file", "line", "relevant"]));
    expect(form.predictionFingerprint).toMatch(/^[a-f0-9]{64}$/);

    const warningJudgments = [
      { rule: "unsupported-file", file: "settings.json", actionable: false },
      { rule: "unmapped-source", file: silent, actionable: true },
    ];
    writeFileSync(formFile, JSON.stringify({
      ...form, cases: form.cases.map((row: { id: string }) => ({
        ...row, relevant: row.id === visa || row.id === missed ? true : row.id === refund ? false : null,
      })),
      reviewDurationMs: 1500, warningJudgments, missingTests: ["SHOP-320"],
    }));
    const scored = run("--pilot", formFile);
    expect(scored).toMatchObject({ status: 0, stderr: "" });
    const graded = JSON.parse(scored.stdout);
    expect(graded).toMatchObject({
      snapshot: form.snapshot, missingTests: 1, missedIds: [missed],
      shortlist: { total: 3, found: 1, irrelevant: 1, unreviewed: 1, precision: 0.5, recall: 0.5 },
      benchmark: { reviewDurationMs: 1500, warningQuality: {
        notifications: "disabled",
        rules: expect.arrayContaining([
          expect.objectContaining({ rule: "unsupported-file", falseWarnings: 1, actionableFraction: 0 }),
          expect.objectContaining({ rule: "unmapped-source", missed: 1, missedFiles: [silent] }),
        ]),
      } },
    });
    writeFileSync(labels, JSON.stringify({
      snapshot: form.snapshot, relevant: [missed, visa], irrelevant: [refund], missingTests: ["SHOP-320"],
    }));
    writeFileSync(observations, JSON.stringify({
      snapshot: form.snapshot, warningReview: { judgments: warningJudgments }, reviewDurationMs: 1500,
    }));
    const benchmark = JSON.parse(runImpact([map, input, "--benchmark", labels, observations]));
    expect(graded).toEqual({
      ...benchmark, benchmark: { ...benchmark.benchmark, replayMs: graded.benchmark.replayMs, peakRssKiB: graded.benchmark.peakRssKiB },
    });

    writeFileSync(formFile, JSON.stringify({ ...form, predictionFingerprint: "stale" }));
    const stale = run("--pilot", formFile);
    expect(stale).toMatchObject({ status: 1, stdout: "" });
    expect(stale.stderr).toContain("same graph, change and predictions");
    writeFileSync(formFile, JSON.stringify({
      ...form, warningJudgments: [{ rule: "unsupported-file", file: "x".repeat(4 * 1024 * 1024), actionable: false }],
    }));
    expect(() => runImpact([map, input, "--pilot", formFile])).toThrow(/Pilot observations exceed the benchmark input size limit/);
    writeFileSync(formFile, Buffer.alloc(16 * 1024 * 1024 + 1, " "));
    expect(() => runImpact([map, input, "--pilot", formFile])).toThrow(/file size limit/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("rejects oversized blank and scored pilot output without writing a partial report", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-pilot-limit-"));
  try {
    const cli = buildCli(cwd);
    const map = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    const formFile = path.join(cwd, "form.json");
    const suffix = "x".repeat(1024);
    const nodes = Array.from({ length: 4096 }, (_, i) => ({
      id: `pilot-${i}-${suffix}`, type: "Example", title: "", file: "pilot.feature", line: i + 1,
    }));
    const graph = { ...sample, nodes, edges: [] };
    const plain = JSON.stringify(graph, null, 2);
    const titleLength = Math.floor((maxGraphBytes - Buffer.byteLength(plain) - 16 * 1024) / nodes.length);
    const title = "x".repeat(titleLength);
    const dense = JSON.stringify({ ...graph, nodes: nodes.map(node => ({ ...node, title })) }, null, 2);
    expect(Buffer.byteLength(dense)).toBeGreaterThan(maxGraphBytes - 32 * 1024);
    expect(Buffer.byteLength(dense)).toBeLessThan(maxGraphBytes);
    writeFileSync(map, dense);
    writeFileSync(input, JSON.stringify({ changes: [] }));
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, map, input, ...args], {
      cwd, encoding: "utf8", timeout: 10000, maxBuffer: maxGraphBytes,
    });
    const replay = run("--replay");
    expect(replay).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(replay.stdout).snapshot).toMatch(/^[a-f0-9]{64}$/);

    const blankOverflow = run("--pilot");
    expect(blankOverflow).toMatchObject({ status: 1, stdout: "" });
    expect(blankOverflow.stderr).toMatch(/^Report exceeds the \d+ byte report size limit/);

    writeFileSync(map, plain);
    const blank = run("--pilot");
    expect(blank.status).toBe(0);
    expect(blank.stderr).toBe("");
    const form = JSON.parse(blank.stdout);
    expect(form.cases).toHaveLength(nodes.length);
    writeFileSync(formFile, JSON.stringify({
      ...form, cases: form.cases.map((row: object) => ({ ...row, relevant: true })),
    }));
    const scoredOverflow = run("--pilot", formFile);
    expect(scoredOverflow).toMatchObject({ status: 1, stdout: "" });
    expect(scoredOverflow.stderr).toMatch(/^Report exceeds the \d+ byte report size limit/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("keeps valid labelled reports at the size limit with or without optional comparisons", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-bm25f-limit-"));
  try {
    const map = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    const labels = path.join(cwd, "labels.json");
    const formFile = path.join(cwd, "form.json");
    const run = (...args: string[]) => runImpact([map, input, ...args]);
    const requirements = Array.from({ length: 8 }, (_, i) => ({ id: `case${i}`, before: "refund", after: "refund" }));
    writeFileSync(input, JSON.stringify({ requirements }));
    function populate(count: number, finalIdLength = 1024, pathPrefix = "", idLength = 1024) {
      const nodes = Array.from({ length: count }, (_, i) => ({
        id: `id${String(i).padStart((i === count - 1 ? finalIdLength : idLength) - 2, "0")}`, type: "Scenario",
        title: "refund", file: (i < 10 ? pathPrefix : "") + "checkout.feature", line: i + 1,
      }));
      writeFileSync(map, JSON.stringify({ ...sample, nodes, edges: [] }));
      writeFileSync(labels, JSON.stringify({ ...JSON.parse(run("--replay")), relevant: nodes.map(({ id }) => id) }));
      return nodes;
    }
    const nodes = populate(3194);
    const form = JSON.parse(run("--pilot"));
    expect(form.comparison).toBeUndefined();
    writeFileSync(formFile, JSON.stringify({ ...form, cases: form.cases.map((row: object) => ({ ...row, relevant: true })) }));
    for (const args of [["--replay", labels], ["--benchmark", labels], ["--pilot", formFile]]) {
      const output = run(...args);
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(maxGraphBytes);
      const report = JSON.parse(output);
      expect(report.warnings).toEqual(["BM25F comparison exceeds the report size limit."]);
      expect(report.comparison.bm25f).toEqual({ status: "unavailable" });
      expect(report.comparison.bm25.results.map(({ id }: { id: string }) => id)).toEqual(nodes.slice(0, 10).map(({ id }) => id));
      expect(report.shortlist).toMatchObject({ found: 10, missed: 3184 });
    }
    for (const [prefix, warning] of [
      ["", "BM25F comparison exceeds the report size limit."],
      ["aaa" + "倉".repeat(1899), "BM25F comparison limit reached. Narrow the map or requirements and retry."],
    ] as const) {
      populate(3198, 2631, prefix);
      const output = run("--replay", labels);
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(maxGraphBytes);
      const report = JSON.parse(output);
      expect(report.warnings).toEqual([warning]);
      expect(report.comparison.bm25f).toEqual({ status: "unavailable" });
      expect(report.shortlist).toMatchObject({ found: 10, missed: 3188 });
      expect(report.labels).toEqual({ cases: 3198, relevant: 3198, irrelevant: 0, unreviewed: 0 });
      expect(report.comparison.bm25.tie).toEqual({ size: 3198, taken: 10 });
      expect(output.startsWith('{"snapshot"')).toBe(true);
    }
    populate(3300);
    expect(() => run("--replay", labels)).toThrow(/^Report exceeds the \d+ byte report size limit/);

    writeFileSync(input, JSON.stringify({ requirements, constraints: { all: ["refund"] } }));
    const constrained = populate(3198, 2631);
    const compact = run("--replay", labels);
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(maxGraphBytes);
    expect(JSON.parse(compact)).toMatchObject({
      shortlist: { found: 10, missed: 3188 },
      comparison: {
        bm25f: { status: "available" },
        boolean: { status: "available", found: 10,
          results: constrained.slice(0, 10).map(({ id }) => ({ id, outcome: "relevant" })) },
      },
    });
    populate(3198, 2631, "a" + "x".repeat(999) + "/");
    const reduced = run("--replay", labels);
    expect(Buffer.byteLength(reduced)).toBeLessThanOrEqual(maxGraphBytes);
    expect(JSON.parse(reduced)).toMatchObject({
      warnings: ["BM25F comparison exceeds the report size limit."],
      shortlist: { found: 10, missed: 3188 },
      comparison: { bm25f: { status: "unavailable" }, boolean: { status: "available", found: 10 } },
    });
    populate(3200);
    expect(() => run("--replay", labels)).toThrow(/^Report exceeds the \d+ byte report size limit/);

    for (const [count, versioned] of [[1043, true], [1056, false]] as const) {
      writeFileSync(input, JSON.stringify({
        requirements: versioned ? requirements : requirements.map(({ id }) => ({ id, text: "refund" })),
        constraints: { all: ["refund"] },
      }));
      populate(count, 3072, "", 3072);
      const output = run("--replay", labels);
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(maxGraphBytes);
      const report = JSON.parse(output);
      expect(report.warnings).toEqual([
        ...(versioned ? ["BM25F comparison exceeds the report size limit."] : []),
        "Boolean comparison exceeds the report size limit.",
      ]);
      expect(report.comparison.boolean).toEqual({ status: "unavailable" });
      expect(report.comparison.bm25f).toEqual(versioned ? { status: "unavailable" } : undefined);
      expect(report.shortlist).toMatchObject({ found: 10, missed: count - 10 });
    }

    writeFileSync(input, JSON.stringify({ requirements: [{ id: "title", text: "refund" }] }));
    const plain = populate(3212, 1225);
    const output = run("--replay", labels);
    expect(output.startsWith('{"snapshot"')).toBe(true);
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(maxGraphBytes);
    const report = JSON.parse(output);
    expect(report).toMatchObject({
      labels: { cases: 3212, relevant: 3212, irrelevant: 0, unreviewed: 0 }, shortlist: { found: 10, missed: 3202 },
      comparison: { bm25: { tie: { size: 3212, taken: 10 },
        results: plain.slice(0, 10).map(({ id }) => ({ id, outcome: "relevant" })) } },
    });
    populate(3300);
    expect(() => run("--replay", labels)).toThrow(/^Report exceeds the \d+ byte report size limit/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("filters the bound checkout through the CLI and compares it on the same labels", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-boolean-"));
  try {
    const graphFile = path.join(__dirname, "example/graph.json");
    const map = path.join(cwd, "bound.json");
    const input = path.join(cwd, "request.json");
    const labels = path.join(cwd, "labels.json");
    const run = (...args: string[]) => runImpact([map, input, ...args]);
    const revision = "a".repeat(40);
    for (const args of [[], [graphFile], [graphFile, "checkout"], [graphFile, "checkout", revision, "extra"]]) {
      expect(() => runImpact(["--bind-graph", ...args])).toThrow(/Usage/);
    }
    const binding = runImpact(["--bind-graph", graphFile, "checkout", revision]);
    writeFileSync(map, binding);
    writeFileSync(input, "null");
    expect(() => run()).toThrow(/Expected a JSON request object/);
    const visa = "scenario:checkout.feature:7";
    const amex = "scenario:checkout.feature:8";
    const refund = "scenario:checkout.feature:9";
    writeFileSync(input, JSON.stringify({
      source: JSON.parse(binding).source,
      requirements: [{ id: "AC1", before: "refund", after: "receipt", linked: [refund] }],
      constraints: { all: ["see a receipt", "pay with visa"] },
    }));
    expect(JSON.parse(run())).toMatchObject({
      boolean: { status: "available", excluded: 1 },
      results: [
        { scenario: { id: refund }, mapped: true },
        { scenario: { id: visa }, mapped: false, constraintEvidence: [
          { group: "all", operand: 0, file: "checkout.feature", line: 4, tokenStart: 2 },
          { group: "all", operand: 1, file: "checkout.feature", line: 3, tokenStart: 2 },
        ] },
      ],
    });
    writeFileSync(labels, JSON.stringify({ ...JSON.parse(run("--replay")), relevant: [refund, visa], irrelevant: [amex] }));
    const added = { results: [{ id: visa, outcome: "relevant" }] };
    expect(JSON.parse(run("--replay", labels))).toMatchObject({
      shortlist: { found: 2, missed: 0 },
      comparison: {
        combined: { total: 3 },
        boolean: { status: "available", total: 1, ...added, additional: added },
      },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("groups two checkout examples on adjacent pages without changing their source paths", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-wording-"));
  try {
    const cli = buildCli(cwd);
    const graphFile = path.join(cwd, "graph.json");
    const boundFile = path.join(cwd, "bound.json");
    const requestFile = path.join(cwd, "request.json");
    const feature = "checkout.feature";
    const steps = "steps.ts";
    const featureText = [
      "Feature: Checkout", "Scenario Outline: Send a checkout receipt after payment with <card>",
      '  When I pay with "<card>"', "  Examples:", "    | card |", "    | Visa |", "    | Amex |",
    ].join("\n");
    const stepText = "When('I pay with {string}', () => {});";
    writeFileSync(path.join(cwd, feature), featureText);
    writeFileSync(path.join(cwd, steps), stepText);
    const { scenarios } = FeatureParser.create().parseFeatureContent(featureText, {
      captureStepLocations: true, deferExampleSubstitution: true,
    })!;
    const inspector = frameworkSourceInspector(async (file) => file === steps ? stepText : undefined);
    const definitions = await inspector.registrations(steps, extractStepDefsFromSource(stepText));
    const graph = buildFrameworkGraph(cwd,
      scenarios.map((scenario) => ({ ...scenario, filePath: path.join(cwd, feature) })),
      definitions.map((definition) => ({ ...definition, filePath: path.join(cwd, steps) })));
    writeFileSync(graphFile, serializeGraph(graph));
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 10000 });
    const binding = run("--bind-graph", graphFile, "checkout", "a".repeat(40));
    expect(binding).toMatchObject({ status: 0, stderr: "" });
    writeFileSync(boundFile, binding.stdout);
    const source = JSON.parse(binding.stdout).source;
    const changedNodeIds = graph.nodes.filter((node) => node.type === "Step definition").map(({ id }) => id);
    expect(changedNodeIds).toHaveLength(1);

    for (const [page, card, line, similarity] of [[1, "Visa", 6, 1], [2, "Amex", 7, 0.75]] as const) {
      writeFileSync(requestFile, JSON.stringify({
        source, changedNodeIds, page, pageSize: 1, requirements: [{ id: "AC1", text: "checkout receipt" }],
      }));
      const baseline = run(boundFile, requestFile);
      const grouped = run(boundFile, requestFile, "--group-wording");
      expect(baseline).toMatchObject({ status: 0, stderr: "" });
      expect(grouped).toMatchObject({ status: 0, stderr: "" });
      const primary = JSON.parse(baseline.stdout);
      expect(primary).toMatchObject({ total: 2, mapped: 2, page, pages: 2, results: [{
        scenario: { title: `Send a checkout receipt after payment with ${card}`, type: "Example", file: feature, line },
        changePath: [{ file: feature, line }, { file: feature, line: 3 }, { file: steps, line: 1 }],
      }] });
      expect(primary.results[0].score).toBeGreaterThan(0);
      expect(JSON.parse(grouped.stdout)).toEqual({
        ...primary, wordingGroups: { status: "available", groups: 1, comparisons: 1, skipped: { empty: 0, overlong: 0 } },
        results: [{ ...primary.results[0], wordingGroup: { leaderRank: 1, size: 2, similarity } }],
      });
    }

    writeFileSync(requestFile, JSON.stringify({
      source, requirements: [{ id: "AC1", text: "checkout receipt" }], constraints: { all: ["pay with visa"] },
    }));
    const baseline = run(boundFile, requestFile);
    const filtered = run(boundFile, requestFile, "--group-wording");
    expect(baseline).toMatchObject({ status: 0, stderr: "" });
    expect(filtered).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(baseline.stdout)).toMatchObject({
      boolean: { status: "available", excluded: 1 }, results: [
        { scenario: { title: "Send a checkout receipt after payment with Visa", file: feature, line: 6 } },
      ],
    });
    expect(JSON.parse(filtered.stdout)).toEqual({
      ...JSON.parse(baseline.stdout), wordingGroups: { status: "available", groups: 0, comparisons: 0, skipped: { empty: 0, overlong: 0 } },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("compares optional suggestions across pages of a populated impact report", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-suggestions-"));
  try {
    const cli = buildCli(cwd);
    const map = path.join(cwd, "bound.json");
    const input = path.join(cwd, "request.json");
    const feature = "refunds.feature";
    const titles = [
      "Refund card payment today", "Refund bank transfer today",
      "Refund card payment today", "Refund card payment today",
      "Refund bank transfer today", "Refund cash withdrawal today",
    ];
    const script = "When('I refund the order', () => {});\nWhen('I refund the changed order', () => {});";
    const featureText = ["Feature: Refunds", ...titles.flatMap((title, i) => [
      `Scenario: ${title}`, i === 0 ? "  When I refund the changed order" : "  When I refund the order",
    ])].join("\n");
    writeFileSync(path.join(cwd, feature), featureText);
    writeFileSync(path.join(cwd, "steps.ts"), script);
    const { scenarios } = FeatureParser.create().parseFeatureContent(featureText, { captureStepLocations: true })!;
    const inspector = frameworkSourceInspector(async (file) => file === "steps.ts" ? script : undefined);
    const definitions = await inspector.registrations("steps.ts", extractStepDefsFromSource(script));
    const graph = buildFrameworkGraph(cwd,
      scenarios.map((scenario) => ({ ...scenario, filePath: path.join(cwd, feature) })),
      definitions.map((definition) => ({ ...definition, filePath: path.join(cwd, "steps.ts") })));
    const bound = bindImpactGraph(graph, "refunds", "a".repeat(40));
    writeFileSync(map, JSON.stringify(bound));
    const id = (line: number) => `scenario:${feature}:${line}`;
    const run = (...flags: string[]) => spawnSync(process.execPath, [cli, map, input, ...flags], { cwd, encoding: "utf8", timeout: 10000 });
    const expected = {
      status: "available", lambda: 0.75, limit: 10, total: 3, omitted: 0, baseline: [id(6), id(8), id(10)],
      mmr: [
        { id: id(6), baselineRank: 1, relevance: 1, maxSimilarity: 0 },
        { id: id(10), baselineRank: 3, relevance: 1, maxSimilarity: 0 },
        { id: id(8), baselineRank: 2, relevance: 1, maxSimilarity: 1 },
      ],
    };
    for (const page of [1, 2, 3, 4, 5]) {
      writeFileSync(input, JSON.stringify({
        source: bound.source,
        changedNodeIds: ["definition:steps.ts:2"],
        requirements: [{ id: "AC1", text: "refund", linked: [id(4)] }],
        constraints: { none: ["cash withdrawal"] },
        page, pageSize: 1,
      }));
      const baseline = run();
      const compared = run("--compare-suggestions");
      expect(baseline).toMatchObject({ status: 0, stderr: "" });
      expect(compared).toMatchObject({ status: 0, stderr: "" });
      const primary = JSON.parse(baseline.stdout);
      expect(primary).toMatchObject({
        total: 5, mapped: 2, boolean: { status: "available", excluded: 1 }, pages: 5, page,
        results: [{ scenario: { id: id(page * 2), file: feature, line: page * 2, title: titles[page - 1] }, mapped: page <= 2 }],
      });
      if (page === 1) {
        expect(primary.results[0].changePath).toMatchObject([
          { file: feature, line: 2 }, { file: feature, line: 3 }, { file: "steps.ts", line: 2 },
        ]);
      }
      if (page === 2) {expect(primary.results[0].linked).toEqual(["AC1"]);}
      expect(JSON.parse(compared.stdout)).toEqual({ ...primary, suggestionComparison: expected });
      expect(runImpact([map, input, "--compare-suggestions"])).toBe(compared.stdout);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each(["--review-moves", "--review-callers"])("requires both revisions and a review file for %s", mode => {
  for (const files of [[], ["before"], ["before", "after"], ["before", "after", "request", "extra"]]) {
    expect(() => runImpact([mode, ...files])).toThrow(`Usage: node impact.cjs ${mode}`);
  }
});

it("accepts optional modes only on the normal impact report", () => {
  for (const args of [
    ["--replay", "--group-wording"], ["--group-wording", "--replay", "labels.json"],
    ["--pilot", "form.json", "--group-wording"], ["--pilot", "--group-wording"],
    ["--benchmark", "--group-wording"], ["--benchmark", "labels.json", "--group-wording"],
    ["--as-of", "2026-12-01T12:00:00.000Z", "--group-wording"], ["--group-wording", "--group-wording"],
  ]) {
    expect(() => runImpact(["graph.json", "request.json", ...args])).toThrow(/Usage:.*--group-wording/);
  }
  for (const args of [
    ["--review-imports", "--replay"], ["--replay", "--review-imports"],
    ["--pilot", "--review-imports"], ["--benchmark", "labels.json", "--review-imports"],
    ["--as-of", "2026-12-01T12:00:00.000Z", "--review-imports"],
    ["--group-wording", "--review-imports"], ["--review-imports", "--review-imports"],
  ]) {
    expect(() => runImpact(["graph.json", "request.json", ...args])).toThrow(/Usage:.*--review-imports/);
  }
  for (const args of [
    ["--compare-suggestions", "--replay"], ["--replay", "--compare-suggestions"],
    ["--pilot", "form.json", "--compare-suggestions"], ["--benchmark", "labels.json", "--compare-suggestions"],
    ["--as-of", "2026-12-01T12:00:00.000Z", "--compare-suggestions"],
    ["--compare-suggestions", "--group-wording"], ["--review-imports", "--compare-suggestions"],
    ["--compare-suggestions", "--compare-suggestions"],
  ]) {
    expect(() => runImpact(["graph.json", "request.json", ...args])).toThrow(/Usage:.*--compare-suggestions/);
  }
});

it("keeps the primary page when common shingles exhaust the wording comparison budget", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-wording-budget-"));
  try {
    const map = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    const titles = ["refund", "refund", ...Array.from({ length: 180 * 180 }, (_, i) =>
      `refund the original card order site${Math.floor(i / 180)} from merchant${i % 180} today`)];
    const nodes = titles.map((title, i) => ({ id: `row${i}`, type: "Scenario", title, file: "orders.feature", line: i + 1 }));
    writeFileSync(map, JSON.stringify({ ...sample, nodes, edges: [] }));
    writeFileSync(input, JSON.stringify({ pageSize: 2, requirements: [{ id: "AC1", text: "refund" }] }));
    const baseline = JSON.parse(runImpact([map, input]));
    expect(baseline).toMatchObject({ total: titles.length, results: [{ scenario: { id: "row0" } }, { scenario: { id: "row1" } }] });
    expect(JSON.parse(runImpact([map, input, "--group-wording"]))).toEqual({
      ...baseline, wordingGroups: { status: "unavailable" },
      warnings: ["Wording grouping limit reached. Narrow the map or request and retry."],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("uses the report size limit without discarding primary rows for optional modes", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-wording-size-"));
  try {
    const cli = buildCli(cwd);
    const map = path.join(cwd, "graph.json");
    const input = path.join(cwd, "request.json");
    const title = "refund invoice" + " ".repeat(1350);
    const requirements = Array.from({ length: 8 }, (_, i) => ({ id: `AC${i}`, before: "refund", after: "refund" }));
    const request = { pageSize: 100, requirements, constraints: { all: ["refund"] } };
    writeFileSync(input, JSON.stringify(request));
    function populate(padding: number) {
      const nodes = Array.from({ length: 100 }, (_, i) => ({
        id: `row${i}` + "x".repeat(Math.floor(padding / 100) + Number(i < padding % 100)),
        type: "Scenario", title, file: "orders.feature", line: i + 1,
      }));
      writeFileSync(map, JSON.stringify({ ...sample, nodes, edges: [] }));
    }
    // The embedded command and the bundled CLI must agree on both the retained rows and where the warning goes.
    const run = (flag = "--group-wording") => {
      const args = [map, input, flag];
      const bundled = spawnSync(process.execPath, [cli, ...args], {
        cwd, encoding: "utf8", maxBuffer: maxGraphBytes + 1024, timeout: 10000,
      });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        expect(runImpact(args)).toBe(bundled.stdout);
        expect(stderr.mock.calls.map(([text]) => text).join("")).toBe(bundled.stderr);
      } finally {
        stderr.mockRestore();
      }
      return bundled;
    };
    populate(0);
    const compact = `${JSON.stringify(JSON.parse(runImpact([map, input])))}\n`;
    const appearances = compact.split('"row0"').length - 1;
    const padding = Math.floor((maxGraphBytes - Buffer.byteLength(compact)) / appearances);

    populate(padding - 300);
    const available = run();
    expect(available).toMatchObject({ status: 0, stderr: "" });
    expect(available.stdout.startsWith('{"schemaVersion"')).toBe(true);
    expect(Buffer.byteLength(available.stdout)).toBeLessThanOrEqual(maxGraphBytes);
    const primary = JSON.parse(runImpact([map, input]));
    expect(JSON.parse(available.stdout)).toEqual({
      ...primary, wordingGroups: { status: "available", groups: 1, comparisons: 0, skipped: { empty: 0, overlong: 0 } },
      results: primary.results.map((row: object) => ({ ...row, wordingGroup: { leaderRank: 1, size: 100, similarity: 1 } })),
    });

    const warning = "Wording grouping exceeds the report size limit.";
    populate(padding - 50);
    const fallback = run();
    expect(fallback).toMatchObject({ status: 0, stderr: "" });
    expect(Buffer.byteLength(fallback.stdout)).toBeLessThanOrEqual(maxGraphBytes);
    expect(JSON.parse(fallback.stdout)).toEqual({
      ...JSON.parse(runImpact([map, input])), wordingGroups: { status: "unavailable" }, warnings: [warning],
    });
    const comparisonWarning = "Suggestion comparison exceeds the report size limit.";
    const comparison = run("--compare-suggestions");
    expect(comparison).toMatchObject({ status: 0, stderr: "" });
    expect(Buffer.byteLength(comparison.stdout)).toBeLessThanOrEqual(maxGraphBytes);
    expect(JSON.parse(comparison.stdout)).toEqual({
      ...JSON.parse(runImpact([map, input])), suggestionComparison: { status: "unavailable", reason: "size" },
      warnings: [comparisonWarning],
    });

    populate(padding);
    const full = run();
    expect(full).toMatchObject({ status: 0, stderr: `${warning}\n` });
    expect(full.stdout).toBe(runImpact([map, input]));
    expect(run("--compare-suggestions")).toMatchObject({
      status: 0, stderr: `${comparisonWarning}\n`, stdout: full.stdout,
    });

    const file = `${"x".repeat(100)}/`.repeat(20) + "context.ts";
    const text = "import './context';";
    writeFileSync(input, JSON.stringify({ ...request, changes: [{ file, before: text, after: text }] }));
    const importWarning = "Import review exceeds the report size limit.";
    populate(padding - 50);
    const imports = run("--review-imports");
    expect(imports).toMatchObject({ status: 0, stderr: "" });
    expect(Buffer.byteLength(imports.stdout)).toBeLessThanOrEqual(maxGraphBytes);
    expect(JSON.parse(imports.stdout)).toEqual({ ...JSON.parse(runImpact([map, input])), warnings: [importWarning] });

    populate(padding);
    const importsFull = run("--review-imports");
    expect(importsFull).toMatchObject({ status: 0, stderr: `${importWarning}\n`, stdout: runImpact([map, input]) });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("reviews emitted and silent warnings by rule and keeps notifications disabled", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-warning-quality-"));
  try {
    const cli = buildCli(cwd);
    const example = (name: string) => path.join(__dirname, "example", name + ".json");
    const input = [example("graph"), example("warning-request")];
    const benchmark = [...input, "--benchmark", example("warning-labels")];
    const invoke = (...args: string[]) => runImpact([...benchmark, ...args]);
    const documented = [...benchmark, example("warning-observations")];
    const captured = spawnSync(process.execPath, [cli, ...documented], { cwd, encoding: "utf8", timeout: 10000 });
    expect(captured).toMatchObject({ status: 0, stderr: "" });
    const labels = JSON.parse(runImpact([...input, "--replay", example("warning-labels")]));
    const { benchmark: metrics, ...reviewed } = JSON.parse(captured.stdout);
    expect(reviewed).toEqual(labels);
    expect(metrics.falseChangeWarningCount).toBeNull();
    expect(metrics.warningQuality.notifications).toBe("disabled");
    const rule = (id: string) => metrics.warningQuality.rules.find((row: { rule: string }) => row.rule === id);
    expect(rule("unsupported-file")).toMatchObject({
      actionable: 1, falseWarnings: 1, unknown: 0, unreviewed: 0, missed: 0, actionableFraction: 0.5,
      thresholds: { minActionableFraction: 0.75, maxMissed: 0 }, meetsObservedThresholds: false,
      emitted: [{ file: "other-settings.json", outcome: "false" }, { file: "settings.json", outcome: "actionable" }],
    });
    expect(rule("parse-before")).toMatchObject({
      actionable: 1, actionableFraction: 1, meetsObservedThresholds: true, emitted: [{ file: "broken.ts", outcome: "actionable" }],
    });
    expect(rule("parse-after")).toMatchObject({
      unknown: 1, actionableFraction: null, thresholds: null,
      emitted: [{ file: "broken.ts", outcome: "unknown" }], unknownFiles: ["broken.ts", "checkout.ts"],
    });
    expect(rule("file-removed")).toMatchObject({
      unreviewed: 1, actionableFraction: null, thresholds: null, emitted: [{ file: "deleted.ts", outcome: "unreviewed" }],
    });
    expect(rule("unmapped-source")).toMatchObject({
      missed: 1, missedFiles: ["checkout.ts"], emitted: [], actionableFraction: null, meetsObservedThresholds: false,
    });
    const blankQuality = JSON.parse(invoke()).benchmark.warningQuality;
    expect(blankQuality.notifications).toBe("disabled");
    expect(blankQuality.rules).toHaveLength(11);
    for (const row of blankQuality.rules) {
      expect(row).toMatchObject({
        thresholds: null, actionable: 0, falseWarnings: 0, unknown: 0, missed: 0, actionableFraction: null,
        meetsObservedThresholds: null,
      });
      expect(row.unreviewed).toBe(row.emitted.length);
    }

    const observationPath = path.join(cwd, "observations.json");
    const snapshot = warningObservations.snapshot;
    const judgment = warningObservations.warningReview.judgments[0]!;
    const threshold = warningObservations.warningReview.thresholds[0]!;
    const writeObservation = (value: object) => writeFileSync(observationPath, JSON.stringify({ snapshot, ...value }));
    const readReview = (warningReview: unknown) => {
      writeObservation({ warningReview });
      return JSON.parse(invoke(observationPath)).benchmark.warningQuality;
    };
    expect(readReview({
      judgments: [...warningObservations.warningReview.judgments].reverse(),
      thresholds: [...warningObservations.warningReview.thresholds].reverse(),
    })).toEqual(metrics.warningQuality);
    const thresholdsOnly = readReview({ thresholds: [{ ...threshold, minActionableFraction: 0, maxMissed: 0 }] });
    expect(thresholdsOnly.rules.find((row: { rule: string }) => row.rule === threshold.rule)).toMatchObject({
      thresholds: { minActionableFraction: 0, maxMissed: 0 }, actionableFraction: null, meetsObservedThresholds: null,
      unreviewed: 2,
    });
    const zero = readReview({ judgments: [{ ...judgment, actionable: false }] });
    expect(zero.rules.find((row: { rule: string }) => row.rule === judgment.rule)).toMatchObject({
      actionable: 0, falseWarnings: 1, unreviewed: 1, actionableFraction: 0,
    });

    const expandedRequest = path.join(cwd, "expanded-request.json");
    const expandedLabels = path.join(cwd, "expanded-labels.json");
    const expandedInput = [example("graph"), expandedRequest];
    const additionalFiles = ["unknown-settings.json", "unreviewed-settings.json"];
    writeFileSync(expandedRequest, JSON.stringify({
      changes: [...warningRequest.changes, ...additionalFiles.map(file => ({ file, before: "{}", after: "[1]" }))],
    }));
    const expandedForm = JSON.parse(runImpact([...expandedInput, "--replay"]));
    writeFileSync(expandedLabels, JSON.stringify(expandedForm));
    writeObservation({
      snapshot: expandedForm.snapshot,
      warningReview: {
        judgments: [...warningObservations.warningReview.judgments,
          { rule: "unsupported-file", file: "unknown-settings.json", actionable: null }],
      },
    });
    const expandedReport = JSON.parse(runImpact([...expandedInput, "--benchmark", expandedLabels, observationPath]));
    expect(expandedReport.benchmark.warningQuality.rules).toEqual(expect.arrayContaining([expect.objectContaining({
      rule: "unsupported-file", actionable: 1, falseWarnings: 1, unknown: 1, unreviewed: 1, actionableFraction: 0.5,
      emitted: [
        { file: "other-settings.json", outcome: "false" }, { file: "settings.json", outcome: "actionable" },
        { file: "unknown-settings.json", outcome: "unknown" }, { file: "unreviewed-settings.json", outcome: "unreviewed" },
      ],
    })]));

    for (const invalid of [null, {}, { thresholds: [], unknown: true }]) {
      expect(() => readReview(invalid)).toThrow(/warning review judgments or thresholds/);
    }
    for (const judgments of [null, Array(56).fill(judgment)]) {
      expect(() => readReview({ judgments })).toThrow(/judgments within the changed source scope/);
    }
    for (const invalid of [null, { ...judgment, description: "too much text" }]) {
      expect(() => readReview({ judgments: [invalid] })).toThrow(/warning judgment with rule, file and actionable/);
    }
    for (const invalid of [
      { ...judgment, rule: "graph-missing" }, { ...judgment, rule: 1 }, { ...judgment, file: "steps.ts" },
      { ...judgment, file: 5 }, { ...judgment, actionable: "yes" },
    ]) {
      expect(() => readReview({ judgments: [invalid] })).toThrow(/unique warning judgment for a known rule/);
    }
    expect(() => readReview({ judgments: [judgment, judgment] })).toThrow(/unique warning judgment/);
    expect(() => readReview({ judgments: [judgment, { ...judgment, actionable: false }] })).toThrow(/unique warning judgment/);
    for (const thresholds of [null, Array(12).fill(threshold)]) {
      expect(() => readReview({ thresholds })).toThrow(/thresholds within the source warning rule set/);
    }
    for (const invalid of [null, { ...threshold, private: true }]) {
      expect(() => readReview({ thresholds: [invalid] })).toThrow(/warning thresholds with rule/);
    }
    for (const invalid of [
      { ...threshold, rule: 1 }, { ...threshold, rule: "graph-missing" }, { ...threshold, minActionableFraction: "1" },
      { ...threshold, minActionableFraction: -1 }, { ...threshold, minActionableFraction: 1.1 },
      { ...threshold, maxMissed: "0" }, { ...threshold, maxMissed: 0.5 }, { ...threshold, maxMissed: -1 },
    ]) {
      expect(() => readReview({ thresholds: [invalid] })).toThrow(/unique thresholds for a known source warning rule/);
    }
    expect(() => readReview({ thresholds: [threshold, threshold] })).toThrow(/unique thresholds/);
    const nonFinite = JSON.stringify({ snapshot, warningReview: { thresholds: [{ ...threshold, minActionableFraction: null }] } });
    writeFileSync(observationPath, nonFinite.replace('"minActionableFraction":null', '"minActionableFraction":1e309'));
    expect(() => invoke(observationPath)).toThrow(/unique thresholds/);
    writeObservation({ falseChangeWarnings: [], warningReview: { judgments: [] } });
    expect(() => invoke(observationPath)).toThrow(/either legacy false change warnings or a per-rule warning review/);
    writeObservation({ snapshot: "stale", warningReview: warningObservations.warningReview });
    const stale = spawnSync(process.execPath, [cli, ...benchmark, observationPath], { cwd, encoding: "utf8", timeout: 10000 });
    expect(stale).toMatchObject({ status: 1, stdout: "" });
    expect(stale.stderr).toContain("same snapshot");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("measures a fresh labelled replay and validates optional observations against its source warnings", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-benchmark-"));
  try {
    const cli = buildCli(cwd);
    const map = path.join(cwd, "map.json");
    const input = path.join(cwd, "input.json");
    const labels = path.join(cwd, "labels.json");
    const observations = path.join(cwd, "observations.json");
    const missingStep = { id: "step:unresolved", type: "Step", title: "Then I see an alert", file: "checkout.feature", line: 4 };
    writeFileSync(map, JSON.stringify({
      ...sample,
      nodes: [...sample.nodes, missingStep],
      edges: [...sample.edges, { from: review.relevant[0], to: missingStep.id }],
    }));
    writeFileSync(input, JSON.stringify({
      ...request,
      changes: [...request.changes,
        { file: "other.ts", before: "{", after: "[" },
        { file: "settings.json", before: "{}", after: "{\"private\": true}" },
      ],
    }));
    const spawnCli = (...args: string[]) =>
      spawnSync(process.execPath, [cli, map, input, ...args], { cwd, encoding: "utf8", timeout: 10000 });
    const invoke = (...args: string[]) => runImpact([map, input, ...args]);
    const { snapshot } = JSON.parse(invoke("--replay"));
    writeFileSync(labels, JSON.stringify({ ...review, snapshot }));
    const unobserved = spawnCli("--benchmark", labels);
    expect(unobserved).toMatchObject({ status: 0, stderr: "" });
    const { benchmark, ...report } = JSON.parse(unobserved.stdout);
    expect(report).toEqual(JSON.parse(invoke("--replay", labels)));
    expect(report).not.toHaveProperty("metrics");
    const falseWarning = "Could not parse the after source for other.ts.";
    const stepWarning = "Steps with missing definitions have incomplete paths.";
    expect(report).toMatchObject({
      snapshot, mapped: { found: 2 }, suggestions: { irrelevant: 1 }, unresolved: { missing: 1, ambiguous: 0 },
      warnings: [falseWarning, "Could not parse the before source for other.ts.",
        "Source changes in settings.json use an unsupported file type.", stepWarning],
    });
    expect(benchmark).toMatchObject({
      nodes: sample.nodes.length + 1, edges: sample.edges.length + 1, cases: 3, unresolvedChangedFiles: 2,
      nodeVersion: process.version, platform: process.platform, arch: process.arch,
      reviewDurationMs: null, falseChangeWarningCount: null,
    });
    expect(Number.isFinite(benchmark.replayMs)).toBe(true);
    expect(benchmark.replayMs).toBeGreaterThanOrEqual(0);
    expect(Number.isSafeInteger(benchmark.peakRssKiB)).toBe(true);
    expect(benchmark.peakRssKiB).toBeGreaterThan(0);

    expect(JSON.parse(invoke("--benchmark", labels)).benchmark).toMatchObject({
      reviewDurationMs: null, falseChangeWarningCount: null,
    });
    function observe(values: object) {
      writeFileSync(observations, JSON.stringify({ snapshot, ...values }));
      return JSON.parse(invoke("--benchmark", labels, observations)).benchmark;
    }
    expect(observe({ reviewDurationMs: 0, falseChangeWarnings: [] }))
      .toMatchObject({ reviewDurationMs: 0, falseChangeWarningCount: 0 });
    expect(observe({ falseChangeWarnings: [falseWarning] }))
      .toMatchObject({ reviewDurationMs: null, falseChangeWarningCount: 1 });
    expect(observe({ reviewDurationMs: 1.25 })).toMatchObject({ reviewDurationMs: 1.25, falseChangeWarningCount: null });

    expect(() => observe({})).toThrow(/at least one benchmark observation/);
    expect(() => observe({ snapshot: "stale", reviewDurationMs: 1 })).toThrow(/same snapshot/);
    expect(() => observe({ privateField: 42, reviewDurationMs: 1 })).toThrow(/known fields/);
    for (const reviewDurationMs of [-1, "1"]) {
      expect(() => observe({ reviewDurationMs })).toThrow(/finite nonnegative review duration/);
    }
    for (const falseChangeWarnings of [
      null, [falseWarning, falseWarning], Array(4).fill(falseWarning), [42], ["Invented source warning"], [stepWarning],
    ]) {
      expect(() => observe({ falseChangeWarnings })).toThrow(/unique false change warnings/);
    }
    writeFileSync(observations, "null");
    expect(() => invoke("--benchmark", labels, observations)).toThrow(/benchmark observations/);
    writeFileSync(observations, `{"snapshot": "${snapshot}", "reviewDurationMs": 1e309}`);
    expect(() => invoke("--benchmark", labels, observations)).toThrow(/finite nonnegative review duration/);
    writeFileSync(observations, Buffer.alloc(4 * 1024 * 1024 + 1, " "));
    expect(() => invoke("--benchmark", labels, observations)).toThrow(/file size limit/);
    for (const invalid of [
      ["--benchmark"], ["--benchmark", ""], ["--benchmark", labels, ""],
      ["--benchmark", labels, observations, "extra"], ["--git"], ["--git", "base"],
    ]) {
      expect(() => invoke(...invalid)).toThrow(/Usage/);
    }
    expect(() => invoke("--git", "base", "head", "--benchmark", labels)).toThrow(/Choose either source pairs or Git revisions/);
    writeFileSync(labels, JSON.stringify({ ...review, snapshot: "stale" }));
    expect(() => invoke("--benchmark", labels)).toThrow(/review labels for the same graph and change/);
    expect(spawnCli("--benchmark", labels)).toMatchObject({ status: 1, stdout: "" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("finds a named Jira criterion in a fresh process and rejects an incomplete project without partial results", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "project-search-"));
  try {
    const cli = buildCli(dir);
    const search = (file: string) => spawnSync(process.execPath, [cli, "--search", file, "SHOP-142 AC1"], { cwd: dir, encoding: "utf8" });
    const report = search(path.join(__dirname, "example", "project.json"));
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({
      scope: { issues: 3, criteria: 4, complete: true }, total: 1,
      results: [{ issue: { key: "SHOP-142" }, exact: { issueKey: true, criterionId: true },
        criterion: { id: "AC-1", text: "AC1- The bank must review payouts above USD 5,000." } }],
    });
    const file = path.join(dir, "partial.json");
    writeFileSync(file, JSON.stringify({ version: 1, site: "example.atlassian.net", project: "SHOP",
      capturedAt: "2026-12-01T12:00:00.000Z", complete: true, pages: [{ isLast: false, issues: [], nextPageToken: "private" }] }));
    const partial = search(file);
    expect(partial).toMatchObject({ status: 1, stdout: "" });
    expect(partial.stderr).toContain("Incomplete Jira download");
    expect(partial.stderr).not.toContain("private");
  } finally {rmSync(dir, { recursive: true, force: true });}
});

it("keeps the rule changes and asks for confirmation when a Jira exemption could change applicability", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "project-comparison-"));
  try {
    const cli = buildCli(dir);
    const writeProject = (name: string, capturedAt: string, summary: string, description: string) => {
      const file = path.join(dir, `${name}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, site: "example.atlassian.net", project: "SHOP", capturedAt, complete: true,
        issues: [{ id: "10001", key: "SHOP-142", summary, description }],
      }));
      return file;
    };
    const report = (...args: string[]) => {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", timeout: 10000 });
      expect(result).toMatchObject({ status: 0, stderr: "" });
      return JSON.parse(result.stdout);
    };
    const required = "The bank must review refunds above USD 100.";
    const advised = "The bank should not review refunds above USD 100.";
    const firstCapture = "2026-12-01T12:00:00.000Z";
    const checked = report("--check", writeProject("checked", firstCapture, "Refunds of USD 100.01 are exempt.",
      `AC1- ${required}\nAC2- ${advised}`), "SHOP-142", "AC1", "AC2");
    expect(checked).toMatchObject({ status: "confirmation-required", mode: "same-snapshot",
      question: "Does the surrounding restriction or exemption apply to this rule?",
      comparison: {
        changes: [{ field: "obligation", before: { text: "must" }, after: { text: "should" } },
          { field: "polarity", before: null, after: { text: "not" } }],
        questions: [{ kind: "ambiguity", prompt: 'The passages say "must" and "should not". Is that difference intended?',
          before: { text: "must" }, after: { text: "should not" } }],
      },
    });
    expect(checked.comparison.evidence).toEqual({ overlap: "unknown" });

    const exemption = "This policy exempts refunds.";
    const before = writeProject("before", firstCapture, exemption, `AC1- ${required}`);
    const after = writeProject("after", "2026-12-02T12:00:00.000Z", exemption, `AC1- ${required.replace("above", "at least")}`);
    const compared = report("--compare", before, after, "SHOP-142", "AC1");
    expect(compared).toMatchObject({ status: "confirmation-required", mode: "revisions",
      before: { qualification: exemption }, after: { qualification: exemption },
      comparison: {
        changes: [{ field: "boundary", before: { text: "above USD 100" }, after: { text: "at least USD 100" } }],
        spans: { before: { boundary: { start: required.indexOf("above"), end: required.length - 1, text: "above USD 100" } } },
      },
    });
    expect(compared.comparison.evidence).toEqual({ overlap: "unknown" });
  } finally {rmSync(dir, { recursive: true, force: true });}
});

it("keeps the original Visa failure and its verification together without linking Amex through wording", () => {
  const file = path.join(__dirname, "example", "history.json");
  const history = (...args: string[]) => JSON.parse(runImpact(["--history", file, ...args]));
  const visa = history("retry", "visa");
  expect(visa.confirmed).toHaveLength(1);
  const [issue] = visa.confirmed;
  expect(issue).toMatchObject({ key: "SHOP-211", cases: [{ id: "retry", example: "visa" }] });
  expect(issue.members).toHaveLength(2);
  expect(issue.reopened).toHaveLength(1);
  expect(issue.evidence).toContainEqual(expect.objectContaining({
    resolution: "Unresolved",
    runs: [expect.objectContaining({ kind: "original", outcome: "failed", attempt: 1, project: "chromium", environment: "staging" }),
      expect.objectContaining({ kind: "original", outcome: "failed", attempt: 2, runId: "run-1" }),
      expect.objectContaining({ kind: "verification", outcome: "passed", revision: "6aeec42" })],
  }));
  const amex = history("retry", "amex", "--query", "Visa payment");
  expect(amex.confirmed).toEqual([]);
  expect(amex.wordingClues.length).toBeGreaterThan(0);
  expect(history("retry").confirmed).toEqual([]);
  const all = history();
  expect(all.confirmed).toHaveLength(2);
  expect(all.infrastructure).toHaveLength(1);
  expect(all.missingReproducers).toHaveLength(1);
  expect(JSON.stringify(all.missingReproducers)).toContain("SHOP-213");
  for (const args of [["--query"], ["--query", ""], ["--query", "text", "extra"], ["case", "example", "extra"]]) {
    expect(() => history(...args)).toThrow(/Usage/);
  }
  expect(() => runImpact(["--history"])).toThrow(/Usage/);
});

it("names the unreadable or oversized input file", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-inputs-"));
  try {
    const map = path.join(__dirname, "example/graph.json");
    const input = path.join(__dirname, "example/request.json");
    const labels = path.join(__dirname, "example/labels.json");
    const bad = path.join(cwd, "broken.json");
    writeFileSync(bad, "{private text");
    for (const args of [[bad, input], [map, bad], [map, input, "--benchmark", bad], [map, input, "--benchmark", labels, bad]]) {
      expect(() => runImpact(args)).toThrow(new Error(`Expected a readable, size-limited UTF-8 JSON file: ${bad}`));
    }
    const large = path.join(cwd, "large.json");
    writeFileSync(large, " ".repeat(8 * 1024 * 1024 + 1));
    expect(() => runImpact([map, large])).toThrow(new Error(`Input exceeds the 8388608 byte file size limit: ${large}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("ends quietly when the reader closes the report early", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-pipe-"));
  try {
    const cli = buildCli(cwd);
    const map = path.join(cwd, "graph.json");
    const nodes = Array.from({ length: 20_000 }, (_, i) => ({ id: `s${i}`, type: "Scenario", title: "Pay by card", file: "pay.feature", line: i + 1 }));
    writeFileSync(map, JSON.stringify({ ...sample, nodes, edges: [] }));
    const child = spawn(process.execPath, [cli, "--bind-graph", map, "checkout", "a".repeat(40)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {errors += text;});
    child.stdout.once("data", () => {child.stdout.destroy();});
    const [code] = await once(child, "close");
    expect({ code, errors }).toEqual({ code: 0, errors: "" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("warns when a credential was left out of matching, without repeating it", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "impact-credential-"));
  try {
    const map = path.join(__dirname, "example/graph.json");
    const input = path.join(cwd, "request.json");
    const labels = path.join(cwd, "labels.json");
    writeFileSync(input, JSON.stringify({ requirements: [
      { id: "A", text: "Refund with Authorization: Bearer hunter" }, { id: "B", before: "Basic checkout", after: "Refund with password=hunter" },
    ] }));
    const omitted = ["A", "B (after)"].map(id => `Part of ${id} looks like a credential and was left out of term matching.`);
    const report = runImpact([map, input]);
    expect(JSON.parse(report).warnings).toEqual(omitted);
    expect(report).not.toContain("hunter");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    writeFileSync(labels, runImpact([map, input, "--replay"]));
    expect(stderr.mock.calls.map(([text]) => text)).toEqual(omitted.map(warning => `${warning}\n`));
    expect(JSON.parse(runImpact([map, input, "--replay", labels])).warnings).toEqual(omitted);
  } finally {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  }
});
