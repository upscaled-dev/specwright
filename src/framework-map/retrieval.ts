import { type MapGraph, type MapNode } from "../webview/framework-map-protocol";
import { TitleSearch, type SearchHit } from "./search";

function append(index: Map<string, MapNode[]>, id: string, node: MapNode): void {
  const list = index.get(id);
  if (list) {list.push(node);} else {index.set(id, [node]);}
}

type Connection = {
  node: MapNode;
  match: "caller" | "dependency";
  path: string[];
  distance: number;
  score: number;
};

const maxMatches = 8;
const perDirection = 5;
export const maxEvidenceDepth = 6;

/** One local graph, shared by the diagram, scoped pickers and evidence export. */
export class FrameworkRetrieval {
  public readonly nodes = new Map<string, MapNode>();
  public readonly forward = new Map<string, MapNode[]>();
  public readonly back = new Map<string, MapNode[]>();
  private search?: TitleSearch;

  constructor(public readonly graph: Pick<MapGraph, "nodes" | "edges">, private readonly maxTitleWork?: number) {
    for (const node of graph.nodes) {this.nodes.set(node.id, node);}
    for (const { from, to } of graph.edges) {
      const parent = this.nodes.get(from);
      const child = this.nodes.get(to);
      if (parent && child) {
        append(this.forward, from, child);
        append(this.back, to, parent);
      }
    }
  }

  public get titles(): TitleSearch {
    return this.search ??= new TitleSearch(this.graph.nodes, this.maxTitleWork);
  }

  /** Return the definition count only when a step cannot be resolved. */
  public unresolvedStep(node: MapNode): number | undefined {
    if (node.type !== "Step") {return undefined;}
    const count = this.forward.get(node.id)?.length ?? 0;
    return count === 1 ? undefined : count;
  }

  public dependencies(node: MapNode): readonly MapNode[] {
    return this.unresolvedStep(node) === undefined ? this.forward.get(node.id) ?? [] : [];
  }

  public retrieve(query: string, depth = maxEvidenceDepth) {
    if (!Number.isInteger(depth) || depth < 0 || depth > maxEvidenceDepth) {throw new RangeError("Invalid evidence depth.");}
    const hits = this.titles.rank(query, this.graph.nodes, true);
    // An exact title anchors the entire search. A weaker text hit must not introduce unrelated paths.
    const eligible = hits[0]?.match === "exact" ? hits.filter((hit) => hit.match === "exact") : hits;
    const direct = eligible.slice(0, maxMatches);
    const context = new Map<MapNode, Connection>();
    let truncated = eligible.length > direct.length;
    let ambiguous = false;
    // Follow each direction independently. Reversing mid-path would pull in sibling scenarios.
    for (const match of ["dependency", "caller"] as const) {
      const seen = new Set(direct.map((hit) => hit.node));
      const adjacency = match === "dependency" ? this.forward : this.back;
      let frontier: (SearchHit | Connection)[] = direct;
      for (let distance = 1; distance <= depth && frontier.length; distance++) {
        const next: Connection[] = [];
        for (const parent of frontier) {
          for (const node of adjacency.get(parent.node.id) ?? []) {
            const step = match === "dependency" ? parent.node : node;
            if (this.unresolvedStep(step) !== undefined) {
              ambiguous = true;
              continue;
            }
            if (seen.has(node)) {continue;}
            if (next.length === perDirection) {truncated = true; break;}
            seen.add(node);
            // A shared node can have a shorter explanation from another seed in the opposite direction.
            const path = "path" in parent ? [...parent.path, node.id] : [parent.node.id, node.id];
            next.push({ node, match, path, distance, score: parent.score / 2 });
          }
        }
        for (const hit of next) {
          const known = context.get(hit.node);
          if (!known || hit.distance < known.distance || (hit.distance === known.distance && hit.score > known.score)) {
            context.set(hit.node, hit);
          }
        }
        frontier = next;
      }
    }
    const related = [...context.values()].sort((a, b) => b.score - a.score || a.distance - b.distance);
    const results = [...direct, ...related];
    const included = new Set(results.map((hit) => hit.node));
    const edges = results.flatMap(({ node }) => this.dependencies(node)
      .filter((target) => included.has(target)).map((target) => ({ from: node.id, to: target.id })));
    const unresolved = results.flatMap(({ node }) => {
      const matchingDefinitions = this.unresolvedStep(node);
      return matchingDefinitions === undefined ? [] : [{ id: node.id, matchingDefinitions }];
    });
    return { schemaVersion: 1, scope: "evidence", depth, totalMatches: eligible.length, truncated, ambiguous,
      limited: this.titles.limited, unresolved, results, edges };
  }
}
