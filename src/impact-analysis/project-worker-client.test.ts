import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readProject } from "./project-input";
import { buildProjectIndex } from "./project-worker-client";
import project from "./example/project.json";

let directory: string;
let file: string;
const { issues } = readProject(project);

beforeAll(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "project-worker-"));
  file = path.join(directory, "search.cjs");
  await build({ entryPoints: [path.join(__dirname, "project-search-worker.ts")], platform: "node", bundle: true, outfile: file });
});

afterAll(async () => {await fs.rm(directory, { force: true, recursive: true });});

it("runs exact and ranked searches in a separate worker and recovers after an invalid query", async () => {
  const index = await buildProjectIndex(issues, new AbortController().signal, file);
  try {
    const pending = index.search("SHOP-142 AC1-", 1);
    await expect(index.search("receipt", 1)).rejects.toThrow(/unavailable/);
    expect((await pending).results[0]).toMatchObject({
      issue: { key: "SHOP-142" }, exact: { issueKey: true, criterionId: true },
      criterion: { text: "AC1- The bank must review payouts above USD 5,000." },
    });
    await expect(index.search("x".repeat(2049), 1)).rejects.toThrow(/Narrow/);
    expect((await index.search("receipt", 1)).total).toBe(2);
    const late = index.search("receipt", 1);
    index.dispose();
    await expect(late).rejects.toThrow(/unavailable/);
    await expect(index.search("receipt", 1)).rejects.toThrow(/unavailable/);
    expect(index.signal.aborted).toBe(true);
  } finally {index.dispose();}
});

it("stops on cancellation, a failed build, a worker exit or a missing ready message", async () => {
  const controller = new AbortController();
  const build = buildProjectIndex(issues, controller.signal, file);
  controller.abort();
  await expect(build).rejects.toThrow(/unavailable/);
  await expect(buildProjectIndex(issues, controller.signal, file)).rejects.toThrow();
  const signal = new AbortController().signal;
  await expect(buildProjectIndex([...issues, ...issues], signal, file)).rejects.toThrow(/unavailable/);
  const broken = path.join(directory, "broken.cjs");
  await fs.writeFile(broken, "process.exit(0)");
  await expect(buildProjectIndex(issues, signal, broken)).rejects.toThrow(/unavailable/);
  await fs.writeFile(broken, 'require("node:worker_threads").parentPort.postMessage({type:"wrong"})');
  await expect(buildProjectIndex(issues, signal, broken)).rejects.toThrow(/interrupted/);
  await fs.writeFile(broken, 'require("node:worker_threads").parentPort.on("message", () => {})');
  await expect(buildProjectIndex(issues, signal, broken, 30)).rejects.toThrow(/unavailable/);
});

it("releases the worker input after indexing and returns no query text or exception on rejection", async () => {
  const { port1, port2 } = new MessageChannel();
  const workerData = structuredClone(issues);
  vi.doMock("node:worker_threads", () => ({ parentPort: port1, workerData }));
  try {
    const ready = once(port2, "message");
    await import("./project-search-worker");
    expect(await ready).toEqual([{ type: "ready" }]);
    expect(workerData).toHaveLength(0);
    port2.postMessage({ query: "private".repeat(500), page: 1 });
    expect(await once(port2, "message")).toEqual([{ type: "rejected" }]);
    port2.postMessage({ query: "SHOP-143 AC2", page: 1 });
    expect(await once(port2, "message")).toMatchObject([{ type: "result",
      data: { results: [{ criterion: { text: "AC2- The shop must send the original receipt." } }] } }]);
  } finally {
    vi.doUnmock("node:worker_threads");
    port1.close();
    port2.close();
  }
});

it("reports a post-ready worker exit while idle", async () => {
  const exiting = path.join(directory, "exit.cjs");
  await fs.writeFile(exiting, 'require("node:worker_threads").parentPort.postMessage({type: "ready"})');
  const index = await buildProjectIndex(issues, new AbortController().signal, exiting);
  await once(index.signal, "abort");
  await expect(index.search("SHOP-142", 1)).rejects.toThrow(/unavailable/);
});
