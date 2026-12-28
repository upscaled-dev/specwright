import { maxGraphBytes } from "../framework-map/storage";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { exact, record } from "../webview/protocol-validation";
import { readReviewedNodes } from "./input";
import { impactGraph } from "./rank";
import { namedNode, reviewCases, reviewIdentity } from "./review-identity";
import { resolveImpactGraph, type ImpactGraph } from "./snapshot";

function callerPaths(graph: MapGraph, ids: string[]) {
  const { index, scenarios, callers, unresolved, callGaps } = impactGraph(graph);
  const targets = ids.map(id => {
    const node = index.nodes.get(id);
    if (!node) {throw new Error("Unknown reviewed target ID in the impact graph.");}
    return { node, score: 1, terms: [] };
  });
  const codeTargets = targets.some(({ node }) => node.type === "Handler" || node.type === "Method" || node.type === "API request"
    || node.type === "Hook" || node.type === "Fixture");
  const routes = callers(targets);
  const hasUnresolvedStep = (node: MapNode) => (index.forward.get(node.id) ?? [])
    .some(step => step.type === "Step" && index.forward.get(step.id)?.length !== 1);
  const callsWithGaps = () => callGaps && callers(callGaps.nodes.map(node => ({ node, score: 1, terms: [] })));
  return { scenarios, routes, unresolved, hasUnresolvedStep, codeTargets, callGaps: callGaps?.counts, callsWithGaps,
    // Version 2 records available call gaps.
    callsRecorded: graph.schemaVersion !== 1 };
}

interface CallerPath {
  caller: ReturnType<typeof namedNode>;
  path: string[];
}

type UnresolvedCaller = CallerPath & {
  side: "before" | "after";
  reason: "missing-identity" | "duplicate-case-owner" | "duplicate-example-id" | "identity-not-found" | "unresolved-path";
};

function callerPath(node: MapNode, path: MapNode[]): CallerPath {
  return { caller: namedNode(node), path: path.map(item => item.id) };
}

// A former caller counts as removed only when it reaches none of the after targets.
// Dropping one target while keeping another is not reported. Review each target separately to see that.
export function reviewCallers(before: ImpactGraph | undefined, after: ImpactGraph, request: unknown) {
  if (!record(request) || !exact(request, ["before", "after"])) {
    throw new Error("Expected a caller review request with before and after.");
  }
  const { before: beforeReview, after: afterReview } = request;
  const original = beforeReview === null ? undefined : readReviewedNodes(beforeReview);
  const replacement = readReviewedNodes(afterReview, true);
  if (before !== undefined && !original) {throw new Error("Supply the source proof and target IDs for the before graph.");}
  if (original && original.source.repositoryId !== replacement.source.repositoryId) {
    throw new Error("Caller review requires both graphs to use the same repository ID.");
  }
  const previous = before !== undefined && original
    ? callerPaths(resolveImpactGraph(before, original.source, true).graph, original.nodeIds) : undefined;
  const next = callerPaths(resolveImpactGraph(after, replacement.source, true).graph, replacement.nodeIds);
  const current: CallerPath[] = [];
  const removed: CallerPath[] = [];
  const unresolved: UnresolvedCaller[] = [];
  const reasons: string[] = [];
  if (!previous) {reasons.push("missing-before");}
  if (previous && (previous.unresolved.missing || previous.unresolved.ambiguous)) {reasons.push("unresolved-before-steps");}
  if (next.unresolved.missing || next.unresolved.ambiguous) {reasons.push("unresolved-after-steps");}
  const beforeCallGaps = previous?.codeTargets ? previous.callGaps : undefined;
  const afterCallGaps = previous?.codeTargets || next.codeTargets ? next.callGaps : undefined;
  const unknownBeforeCalls = previous?.codeTargets && !previous.callsRecorded;
  const unknownAfterCalls = [previous, next].some(side => side?.codeTargets) && !next.callsRecorded;
  const pathsWithGaps = previous && afterCallGaps ? next.callsWithGaps() : undefined;
  if (beforeCallGaps) {reasons.push("unresolved-before-calls");}
  if (afterCallGaps) {reasons.push("unresolved-after-calls");}
  if (unknownBeforeCalls) {reasons.push("unknown-before-calls");}
  if (unknownAfterCalls) {reasons.push("unknown-after-calls");}
  const beforeSource = previous && original?.source;
  const header = { schemaVersion: 1, scope: "caller-review", ...(beforeSource && { beforeSource }), source: replacement.source } as const;

  let bytes = 0;
  function countBytes(size: number) {
    bytes += size;
    if (bytes > maxGraphBytes) {throw new Error("Caller review exceeds the snapshot size limit.");}
  }
  // Count repeated IDs as we collect rows. Each line gains four spaces, plus
  // either the array's opening and closing whitespace or a comma and newline.
  function add<T extends CallerPath>(rows: T[], row: T) {
    const json = JSON.stringify(row, null, 2);
    countBytes(Buffer.byteLength(json) + json.split("\n").length * 4 + (rows.length ? 2 : 4));
    rows.push(row);
  }

  for (const node of next.scenarios) {
    const route = next.routes.get(node);
    if (route) {add(current, callerPath(node, route.path));}
  }
  if (previous) {
    const previousCases = reviewCases(previous.scenarios);
    const currentCases = reviewCases(next.scenarios);
    const currentTypes = new Map(next.scenarios.flatMap(({ type, caseIdentity }) => (caseIdentity ? [[caseIdentity.id, type]] : [])));
    const hasTrackingGaps = next.scenarios.some(node => {
      const identity = reviewIdentity(node);
      return !identity || currentCases.resolve(identity).status !== "found";
    });
    for (const node of previous.scenarios) {
      const route = previous.routes.get(node);
      if (!route) {continue;}
      const row = callerPath(node, route.path);
      const identity = reviewIdentity(node);
      if (!identity) {
        add(unresolved, { ...row, side: "before", reason: "missing-identity" });
        continue;
      }
      const old = previousCases.resolve(identity);
      if (old.status !== "found") {
        add(unresolved, { ...row, side: "before", reason: old.status });
        continue;
      }
      const match = currentCases.resolve(identity);
      if (match.status === "found") {
        if (next.routes.has(match.value)) {continue;}
        if (unknownAfterCalls || next.hasUnresolvedStep(match.value) || pathsWithGaps?.has(match.value)) {
          add(unresolved, { ...row, side: "after", reason: "unresolved-path" });
          continue;
        }
      } else if (match.status !== "identity-not-found" || hasTrackingGaps
        || (currentTypes.get(identity.id) ?? node.type) !== node.type) {
        add(unresolved, { ...row, side: "after", reason: match.status });
        continue;
      }
      add(removed, row);
    }
  }
  if (unresolved.length) {reasons.push("unresolved-callers");}
  const summary = { ...header, status: reasons.length ? "incomplete" : "complete", reasons,
    ...(beforeCallGaps || afterCallGaps ? { unresolvedCalls: {
      ...(beforeCallGaps && { before: beforeCallGaps }), ...(afterCallGaps && { after: afterCallGaps }),
    } } : {}),
  } as const;
  const emptyReport = { ...summary, current: [], removed: [], unresolved: [] };
  countBytes(Buffer.byteLength(JSON.stringify(emptyReport, null, 2)) + 1);
  return { ...summary, current, removed, unresolved };
}
