import { parentPort, workerData } from "node:worker_threads";
import { buildFrameworkGraph } from "./graph";
import { serializeGraph } from "./storage";
import type { GraphJob, GraphResult } from "./worker-client";

if (parentPort) {
  const { root, scenarios, definitions, matchKeywords, hooks } = workerData as GraphJob;
  let result: GraphResult;
  try {
    const graph = buildFrameworkGraph(root, scenarios, definitions, { matchKeywords, ...(hooks && { hooks }) });
    serializeGraph(graph);
    result = { graph };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    result = { error: message.startsWith("Framework Map exceeds") ? message : "Could not build the framework map." };
  }
  parentPort.postMessage(result);
}
