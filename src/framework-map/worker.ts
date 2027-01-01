import { parentPort, workerData } from "node:worker_threads";
import { matchFrameworkGraph, matchSetupSources } from "./graph";
import { serializeGraph } from "./storage";
import type { GraphJob, GraphResult } from "./worker-client";

if (parentPort) {
  const { root, scenarios, definitions, matchKeywords, hooks, live, setupOnly } = workerData as GraphJob;
  let result: GraphResult;
  try {
    const options = { matchKeywords, ...(hooks && { hooks }) };
    if (setupOnly) {
      result = { setupSources: matchSetupSources(root, scenarios, definitions, options) };
    } else {
      const { graph, incomplete } = matchFrameworkGraph(root, scenarios, definitions, options);
      if (!live) {serializeGraph(graph);}
      const { edges, ...body } = graph;
      const nodes = new Map(graph.nodes.map(node => [node.id, node]));
      const endpoint = (id: string) => {
        const node = nodes.get(id);
        if (!node) {throw new Error("Invalid framework map.");}
        return node;
      };
      const links = edges.map(({ from, to }) => ({ from: endpoint(from), to: endpoint(to) }));
      result = { graph: body, links, incomplete };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    result = { error: message.startsWith("Framework Map exceeds") ? message : "Could not build the framework map." };
  }
  parentPort.postMessage(result);
}
