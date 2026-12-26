import { readReviewedNodes } from "./input";
import { namedNode, reviewCases } from "./review-identity";
import { resolveImpactGraph, type ImpactGraph } from "./snapshot";

export function reviewExampleMoves(before: ImpactGraph, after: ImpactGraph, request: unknown) {
  const { source: proof, nodeIds } = readReviewedNodes(request);
  const original = resolveImpactGraph(before, proof, true);
  const replacement = resolveImpactGraph(after, undefined, false);
  if (!original.source || !replacement.source) {
    throw new Error("Example move review requires two bound impact graphs. Use --bind-graph.");
  }
  if (original.source.repositoryId !== replacement.source.repositoryId) {
    throw new Error("Example move review requires both graphs to use the same repository ID.");
  }
  const previousNodes = new Map(original.graph.nodes.map((node) => [node.id, node]));
  const previousCases = reviewCases(original.graph.nodes);
  const currentCases = reviewCases(replacement.graph.nodes);
  const results = nodeIds.map((id) => {
    const node = previousNodes.get(id);
    if (!node) {return { status: "unresolved", before: { id }, side: "before", reason: "unknown-node" } as const;}
    const before = namedNode(node);
    const unresolved = (
      reason: "not-example" | "missing-identity" | "duplicate-case-owner" | "duplicate-example-id" | "identity-not-found",
      side: "before" | "after" = "before",
    ) => ({ status: "unresolved", before, side, reason } as const);
    if (node.type !== "Example") {return unresolved("not-example");}
    const identity = node.caseIdentity;
    if (!identity?.example) {return unresolved("missing-identity");}
    const previous = previousCases.resolve(identity);
    if (previous.status !== "found") {return unresolved(previous.status);}
    const current = currentCases.resolve(identity);
    if (current.status !== "found") {return unresolved(current.status, "after");}
    return { status: "resolved", before, after: namedNode(current.value) } as const;
  });
  return {
    schemaVersion: 1, scope: "example-moves", beforeSource: original.source, source: replacement.source, results,
  } as const;
}
