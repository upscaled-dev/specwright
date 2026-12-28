import { MAP_TYPES, type MapAction, type MapGraph, type MapMessage, type MapNode } from "../webview/framework-map-protocol";
import { FrameworkRetrieval } from "./retrieval";
import { escapeHtml } from "../utils/webview";

type Search = Extract<MapAction, { type: "search" }>;
export const isScenario = (node: MapNode) => node.type === "Example" || node.type === "Scenario";
const pageSize = 25;
const previewLimit = 3;
const diagramLimit = 100;
const location = (node: MapNode) => `${node.file}:${node.line}`;

function walk(start: MapNode[], adjacency: Map<string, MapNode[]>, within?: Set<MapNode>): Set<MapNode> {
  const seen = new Set(start);
  for (const node of seen) {
    for (const target of adjacency.get(node.id) ?? []) {
      if (!within || within.has(target)) {seen.add(target);}
    }
  }
  return seen;
}

export class MapBrowser {
  private readonly retrieval: FrameworkRetrieval;
  public readonly scenarios: MapNode[];
  public scenario: MapNode | undefined;
  public selected: MapNode | undefined;
  private anchor: MapNode | undefined;
  private callers: MapNode[] = [];
  private usagePath: Set<MapNode> | undefined;
  private previousSearch: { key: string; rows: MapNode[]; summary: string;
    evidence?: ReturnType<FrameworkRetrieval["retrieve"]> } | undefined;

  constructor(public readonly graph: MapGraph, initial?: string) {
    this.scenarios = graph.nodes.filter(isScenario);
    this.retrieval = new FrameworkRetrieval(graph);
    this.scenario = this.scenarios.find((item) => item.id === initial) ?? this.scenarios[0];
    this.selected = this.scenario;
  }

  private ancestors(node: MapNode): MapNode[] {
    return [...walk([node], this.retrieval.back)].filter(isScenario);
  }

  public select(id: string): void {
    const node = this.retrieval.nodes.get(id);
    if (!node) {return;}
    this.previousSearch = undefined;
    if (isScenario(node)) {
      this.scenario = node;
      this.anchor = undefined;
    } else if (!this.scenario || !walk([this.scenario], this.retrieval.forward).has(node)) {
      this.scenario = this.ancestors(node)[0];
      this.anchor = undefined;
    } else if (this.anchor && !this.usagePath?.has(node)) {
      this.anchor = undefined;
    }
    this.selected = node;
  }

  public mode(usage: boolean): void {
    if (!this.selected) {return;}
    if (usage && !isScenario(this.selected)) {
      this.anchor = this.selected;
      this.usagePath = walk([this.selected], this.retrieval.back);
      this.callers = [...this.usagePath].filter(isScenario);
      this.previousSearch = undefined;
    } else {
      this.anchor = undefined;
      if (this.scenario && !walk([this.scenario], this.retrieval.forward).has(this.selected)) {this.selected = this.scenario;}
    }
  }

  public get evidence() {return this.previousSearch?.evidence;}

  private scenarioItems(filter: "steps" | "setup") {
    return (this.retrieval.forward.get(this.scenario?.id ?? "") ?? []).filter((node) =>
      (filter === "steps" ? node.type === "Step" : node.type === "Hook" || node.type === "Fixture"));
  }

  private find(key: string, filter: Search["filter"], query: string) {
    const { retrieval } = this;
    if (filter === "evidence") {
      const evidence = retrieval.retrieve(query);
      const rows = evidence.results.map((hit) => {
        let reason = hit.match === "exact" ? "Exact title" : hit.match === "location" ? "Source location"
          : hit.match === "partial" ? "Partial match" : "Text match";
        if ("path" in hit) {
          const parent = retrieval.nodes.get(hit.path[hit.distance - 1] ?? "");
          reason = (hit.match === "caller" ? "Uses " : "Used by ") + (parent?.title ?? "");
        }
        const issue = evidence.unresolved.find((item) => item.id === hit.node.id);
        if (issue) {reason += issue.matchingDefinitions ? " · Ambiguous step" : " · Missing definition";}
        return { ...hit.node, reason };
      });
      const connected = evidence.results.filter((hit) => "path" in hit).length;
      const summary = [
        rows.length ? `${rows.length - connected} of ${evidence.totalMatches} direct · ${connected} connected` : "",
        evidence.truncated ? "Showing a selection of matches and paths." : "",
        evidence.ambiguous ? "Ambiguous links were skipped." : "",
        evidence.limited ? "Index limit reached. Using literal search." : "",
      ].filter(Boolean).join(" ");
      return { key, rows, evidence, summary };
    }
    const candidates = filter === "nodes" ? this.graph.nodes : filter === "usage" ? this.callers
      : filter === "steps" || filter === "setup" ? this.scenarioItems(filter)
      : filter === "related" ? retrieval.forward.get(this.selected?.id ?? "") ?? [] : this.scenarios;
    if (!query.trim()) {return { key, rows: candidates, summary: "" };}
    const rows = retrieval.titles.rank(query, candidates).map((hit) => hit.node);
    return { key, rows, summary: retrieval.titles.limited ? "Index limit reached. Using literal search." : "" };
  }

  public search({ query, page, filter }: Search): Extract<MapMessage, { type: "results" }> {
    const key = `${filter}:${query}`;
    if (this.previousSearch?.key !== key) {this.previousSearch = this.find(key, filter, query);}
    const { rows, summary } = this.previousSearch;
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    page = Math.min(page, pages - 1);
    return { type: "results", query, filter, page, pages, summary,
      rows: rows.slice(page * pageSize, (page + 1) * pageSize), total: rows.length };
  }

  public slice() {
    const { scenario, selected, anchor } = this;
    if (!scenario || !selected) {return undefined;}
    const roots = anchor ? this.callers.slice(0, previewLimit) : [scenario];
    if (anchor && this.callers.includes(scenario) && !roots.includes(scenario)) {roots[roots.length - 1] = scenario;}
    const visible = walk(roots, this.retrieval.forward, anchor ? this.usagePath : undefined);
    // Keep a route to a search hit even when a single scenario exceeds the diagram budget.
    const priority = new Set(roots);
    const includePath = (node: MapNode) => {
      if (priority.has(node)) {return;}
      const parent = this.retrieval.back.get(node.id)?.find((candidate) => visible.has(candidate));
      if (parent) {includePath(parent);}
      priority.add(node);
    };
    if (visible.size > diagramLimit) {
      if (anchor) {includePath(anchor);}
      includePath(selected);
    }
    const nodes = [...new Set([...priority, ...visible])].slice(0, diagramLimit);
    const included = new Set(nodes);
    const edges = nodes.flatMap((node) => (this.retrieval.forward.get(node.id) ?? [])
      .filter((child) => included.has(child)).map((child) => ({ from: node.id, to: child.id })));
    const partial = visible.size > diagramLimit;
    const view = {
      schemaVersion: 1, scope: anchor ? "usage-preview" : "scenario-flow",
      ...(anchor ? { anchorId: anchor.id, totalScenarios: this.callers.length } : {}),
      ...(partial ? { truncated: true } : {}), nodes, edges,
    };
    const heading = anchor ? `Used by · ${anchor.title}` : scenario.title;
    const usage = anchor ? `Showing ${roots.length} of ${this.callers.length.toLocaleString("en-US")} scenarios · ` : "";
    const summary = `${usage}${nodes.length}${partial ? ` of ${visible.size}` : ""} nodes · ${edges.length} edges`;
    const scenarioSteps = this.scenarioItems("steps");
    const scenarioSetup = this.scenarioItems("setup");
    const steps = scenarioSteps.slice(0, pageSize).map((step) => {
      const matches = this.retrieval.forward.get(step.id) ?? [];
      return { step, count: matches.length, ...(matches.length === 1 && matches[0] ? { target: matches[0] } : {}) };
    });
    const related = isScenario(selected) ? [] : this.retrieval.forward.get(selected.id) ?? [];
    const matchCounts = new Map(nodes.filter((node) => node.type === "Step")
      .map((node) => [node, this.retrieval.forward.get(node.id)?.length ?? 0]));
    return { view, matchCounts, heading, summary, scenario, selected, steps, stepCount: scenarioSteps.length,
      setup: scenarioSetup.slice(0, pageSize), setupCount: scenarioSetup.length,
      related: related.slice(0, pageSize), relatedCount: related.length, usage: !!anchor };
  }
}

type Slice = NonNullable<ReturnType<MapBrowser["slice"]>>;
const colors: Record<MapNode["type"], string> = {
  Scenario: "#63dfbd", Example: "#63dfbd", Step: "#c3a1ff", "Step definition": "#86bcff",
  Hook: "#f5acbf", Handler: "#d1a9f2", Fixture: "#b4de8a", Method: "#82dbea", "API request": "#f8c473",
};

export function diagramSvg(slice: Slice, interactive: boolean): string {
  const { view, selected, heading, summary } = slice;
  const columns = MAP_TYPES.slice(1).map((type) => view.nodes.filter((node) => node.type === type
    || (type === "Example" && node.type === "Scenario"))).filter((column) => column.length);
  const columnWidth = 278;
  const cardWidth = 238;
  const height = Math.max(1, ...columns.map((column) => column.length)) * 120 + 24;
  const width = columns.length * columnWidth;
  const positions = new Map<string, { x: number; y: number }>();
  const text = (label: string, max: number) => escapeHtml(label.length > max ? `${label.slice(0, max - 1)}…` : label);
  const cards = columns.flatMap((column, i) => column.map((node, j) => {
    const x = 18 + columnWidth * i;
    const y = (height - column.length * 120) / 2 + j * 120 + 12;
    positions.set(node.id, { x, y: y + 48 });
    const color = colors[node.type];
    const focus = interactive && selected === node;
    const action = interactive ? ` role="button" tabindex="0" data-node="${escapeHtml(node.id)}" aria-pressed="${focus}"` : "";
    const status = node.type === "Step" ? slice.matchCounts.get(node) : undefined;
    const kind = status === 0 ? "Step · Missing" : status && status > 1 ? "Step · Ambiguous" : node.type;
    const source = location(node);
    return `<g transform="translate(${x} ${y})"${action}><title>${escapeHtml(node.title)} · ${escapeHtml(source)}</title>
      <rect width="${cardWidth}" height="96" rx="10" fill="${focus ? "#213652" : "#202632"}" stroke="${focus ? "#87bdff" : "#404a59"}" stroke-width="${focus ? 2 : 1}"/>
      <text x="14" y="23" font-size="12" fill="${color}">${kind}</text>
      <text clip-path="url(#label)" x="14" y="51" font-size="14" font-weight="600" fill="#f2f5fa">${text(node.title, 26)}</text>
      <text x="14" y="76" font-size="11" font-family="monospace" fill="#bfcbdc">${escapeHtml(source.length > 30 ? `…${source.slice(-29)}` : source)}</text></g>`;
  }));
  const paths = view.edges.map(({ from, to }) => {
    const a = positions.get(from);
    const b = positions.get(to);
    if (!a || !b) {return "";}
    const x = a.x + cardWidth;
    const lane = a.y + b.y < height ? 12 : height - 12;
    const route = b.x - a.x > columnWidth
      ? `C${x + 14} ${a.y} ${x + 14} ${lane} ${x + 28} ${lane} H${b.x - 28} C${b.x - 14} ${lane} ${b.x - 14} ${b.y} ${b.x} ${b.y}`
      : `C${x + 22} ${a.y} ${b.x - 22} ${b.y} ${b.x} ${b.y}`;
    return `<path d="M${x} ${a.y} ${route}" stroke="${selected.id === from || selected.id === to ? "#85baff" : "#8091aa"}"/>`;
  });
  const top = interactive ? 0 : 80;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height + top}" width="${width}" height="${height + top}" font-family="system-ui,sans-serif">
  <defs><clipPath id="label"><rect x="14" y="29" width="211" height="32"/></clipPath><marker id="arrow" orient="auto" markerWidth="7" markerHeight="7" refX="6" refY="3"><path d="M0 0L6 3L0 6Z" fill="#87a9cc"/></marker></defs>
  <rect width="100%" height="100%" fill="#131923"/>
  ${interactive ? "" : `<text x="18" y="30" fill="#fff" font-size="18">${text(heading, Math.floor(width / 12))}</text><text x="18" y="56" fill="#bfcbdc" font-size="12">${escapeHtml(summary)}</text>`}
  <g transform="translate(0 ${top})"><g fill="none" stroke-width="1.6" marker-end="url(#arrow)">${paths.join("")}</g>${cards.join("")}</g></svg>`;
}
