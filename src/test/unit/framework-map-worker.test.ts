import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { serialize } from "node:v8";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sourceSnippet } from "../../framework-map/scan";
import { graphInWorker, matchingInput } from "../../framework-map/worker-client";
import { FeatureParser } from "../../parsers/feature-parser";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";

let temporary: string;
let worker: string;
let waitingWorker: string;

beforeAll(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), "framework-map-worker-test-"));
  worker = path.join(temporary, "framework-map-worker.cjs");
  waitingWorker = path.join(temporary, "waiting-worker.cjs");
  await Promise.all([
    build({ entryPoints: [path.resolve(__dirname, "../../framework-map/worker.ts")], outfile: worker, bundle: true, platform: "node" }),
    fs.writeFile(waitingWorker, 'require("node:worker_threads").parentPort.on("message", () => {});'),
  ]);
});

afterAll(async () => {await fs.rm(temporary, { recursive: true, force: true });});

describe("framework-map matching worker", () => {
  it("links the parsed scenario through a real definition in the bundled worker", async () => {
    const root = temporary;
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Checkout", "Scenario: Pay", "  Given I have 2 items",
    ].join("\n"), { captureStepLocations: true })!;
    const scenarios = feature.scenarios.map((scenario) => ({ ...scenario, filePath: path.join(root, "checkout.feature") }));
    const definitions = extractStepDefsFromSource("Given('I have {int} items', handler);")
      .map((definition) => ({ ...definition, filePath: path.join(root, "checkout.steps.ts") }));
    const graph = await graphInWorker({ root, scenarios, definitions }, new AbortController().signal, worker);
    expect(graph.nodes.map(({ type, title, file, line }) => [type, title, file, line])).toEqual([
      ["Scenario", "Pay", "checkout.feature", 2],
      ["Step", "Given I have 2 items", "checkout.feature", 3],
      ["Step definition", "Given I have {int} items", "checkout.steps.ts", 1],
    ]);
    expect(graph.edges).toEqual([
      { from: graph.nodes[0]!.id, to: graph.nodes[1]!.id },
      { from: graph.nodes[1]!.id, to: graph.nodes[2]!.id },
    ]);
  });

  it("keeps a 5,000-row outline linear across the worker boundary", () => {
    const feature = FeatureParser.create().parseFeatureContent([
      "Feature: Large", "  Scenario Outline: Row <card>", '    When I pay with "<card>"', "    Examples:", "      | card |",
      ...Array.from({ length: 5000 }, (_, index) => "      | Value " + (index + 1) + " |"),
    ].join("\n"), { captureStepLocations: true, deferExampleSubstitution: true })!;
    const job = matchingInput({ root: temporary, scenarios: feature.scenarios, definitions: [] });
    expect(job.scenarios).toHaveLength(5000);
    expect(job.scenarios[0]).not.toHaveProperty("gherkin");
    expect(serialize(job).byteLength).toBeLessThan(3_000_000);
  });

  it("terminates the worker on timeout or cancellation", async () => {
    const job = { root: temporary, scenarios: [], definitions: [] };
    const active = new AbortController();
    await expect(graphInWorker(job, active.signal, waitingWorker, 10)).rejects.toThrow("matching time limit");

    const controller = new AbortController();
    const pending = graphInWorker(job, controller.signal, waitingWorker);
    const reason = new Error("map closed");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});

it("reads a bounded snippet late in a large source", () => {
  const text = `${"\n".repeat(200_000)}${"a".repeat(350)}\r\nsecond\nthird`;
  expect(sourceSnippet(text, 200_001, 5)).toBe(`${"a".repeat(300)}\nsecond\nthird`);
  expect(sourceSnippet(text, 200_004, 5)).toBe("");
});
