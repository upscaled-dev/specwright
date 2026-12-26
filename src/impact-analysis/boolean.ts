import type { MapNode } from "../webview/framework-map-protocol";
import { constraintGroups, type ImpactRequest } from "./input";
import type { PhraseMatch, phraseSearch } from "./phrases";
import type { impactGraph } from "./rank";

type ConstraintMatches = Map<MapNode, PhraseMatch>;

export const booleanLimitWarning = "Boolean constraints are unavailable. Text suggestions were withheld. Narrow the map or constraints and retry.";

export function booleanFilter(
  constraints: NonNullable<ImpactRequest["constraints"]>, search: NonNullable<ReturnType<typeof phraseSearch>>,
  callers: ReturnType<typeof impactGraph>["callers"], ranked: Set<MapNode>,
) {
  const cached = new Map<string, ConstraintMatches>();
  const groups: Record<typeof constraintGroups[number], ConstraintMatches[]> = { all: [], any: [], none: [] };
  for (const group of constraintGroups) {
    for (const literal of constraints[group] ?? []) {
      let matches = cached.get(literal);
      if (!matches) {
        const { hits, skipped } = search(literal);
        if (skipped) {return undefined;}
        matches = new Map();
        if (hits.length) {
          // Keep one shared witness per scored case and release paths before the next operand.
          for (const [node, { seed }] of callers(hits)) {
            if (ranked.has(node)) {matches.set(node, seed);}
          }
        }
        cached.set(literal, matches);
      }
      groups[group].push(matches);
    }
  }
  const { all, any, none } = groups;
  return {
    allows: (node: MapNode) => all.every((matches) => matches.has(node))
      && (!any.length || any.some((matches) => matches.has(node))) && none.every((matches) => !matches.has(node)),
    explain(node: MapNode) {
      const evidence = [];
      for (const group of ["all", "any"] as const) {
        for (const [operand, matches] of groups[group].entries()) {
          const match = matches.get(node);
          if (!match) {continue;}
          const { node: { file, line }, tokenStart } = match;
          evidence.push({ group, operand, file, line, tokenStart });
          if (group === "any") {break;}
        }
      }
      return evidence;
    },
  };
}
