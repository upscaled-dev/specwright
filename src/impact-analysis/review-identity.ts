import { ExecutionCaseIndex } from "../defects/execution-case";
import type { MapNode } from "../webview/framework-map-protocol";

export function reviewIdentity(node: MapNode) {
  const { caseIdentity } = node;
  return node.type === "Scenario" || caseIdentity?.example ? caseIdentity : undefined;
}

export function reviewCases(nodes: readonly MapNode[]) {
  const cases = new ExecutionCaseIndex<MapNode>();
  for (const node of nodes) {
    const identity = node.caseIdentity;
    if (!identity) {continue;}
    cases.addOwner(identity.id, node.file, identity.outlineLine ?? node.line);
    const key = reviewIdentity(node);
    if (key) {cases.addCase(key, node);}
  }
  return cases;
}

export function namedNode({ id, type, title, file, line, caseIdentity }: MapNode) {
  return { id, title: type === "Example" && !caseIdentity ? type : title, file, line };
}
