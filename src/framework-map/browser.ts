import { MAP_TYPES, mapNodeLocation, type LivePlaywrightGraph, type MapAction, type MapGraph, type MapMessage, type MapNode } from "../webview/framework-map-protocol";
import { FrameworkRetrieval } from "./retrieval";
import { escapeHtml } from "../utils/webview";
import { textIndexLimits } from "./search";

type Search = Extract<MapAction, { type: "search" }>;
export const isScenario = (node: MapNode) => node.type === "Example" || node.type === "Scenario";
const isRoot = (node: MapNode) => isScenario(node) || node.type === "Playwright test";
const pageSize = 25;
const previewLimit = 3;
const diagramLimit = 100;

function setupSource(node: MapNode): string | undefined {
  const { type, file, span } = node;
  return (type === "Hook" || type === "Fixture") && span ? `${type}:${file}:${span.start}:${span.end}` : undefined;
}

function walk(start: MapNode[], adjacency: Map<string, MapNode[]>, within?: Set<MapNode>,
  follows?: (from: MapNode, to: MapNode) => boolean): Set<MapNode> {
  const seen = new Set(start);
  for (const node of seen) {
    for (const target of adjacency.get(node.id) ?? []) {
      if ((!within || within.has(target)) && (!follows || follows(node, target))) {seen.add(target);}
    }
  }
  return seen;
}

function resolvedRequests(node: MapNode, count: number): MapNode {
  const { callGaps, ...site } = node;
  if (!callGaps || !count) {return node;}
  const gaps = { ...callGaps, unclassifiedCalls: callGaps.unclassifiedCalls - count };
  return Object.values(gaps).some(Boolean) ? { ...site, callGaps: gaps } : site;
}

function stepOrder(steps: MapNode[], visible: Set<MapNode>, forward: Map<string, MapNode[]>, through?: readonly MapNode["type"][],
  follows?: (node: MapNode) => boolean): Map<string, number> {
  const order = new Map<string, number>();
  for (const [index, step] of steps.entries()) {
    const pending = new Set([step]);
    for (const node of pending) {
      if (!visible.has(node) || order.has(node.id)) {continue;}
      order.set(node.id, index + 1);
      if (through && !through.includes(node.type) || follows && !follows(node)) {continue;}
      for (const child of forward.get(node.id) ?? []) {pending.add(child);}
    }
  }
  return order;
}

export class MapBrowser {
  private readonly retrieval: FrameworkRetrieval;
  private readonly setupVariants = new Map<string, MapNode[]>();
  private readonly searchableNodes: readonly MapNode[];
  public readonly scenarios: MapNode[];
  public scenario: MapNode | undefined;
  public selected: MapNode | undefined;
  private trace: MapNode | undefined;
  private anchor: MapNode | undefined;
  private callers: MapNode[] = [];
  private usagePath: Set<MapNode> | undefined;
  private previousSearch: { key: string; rows: readonly MapNode[]; summary: string;
    evidence?: ReturnType<FrameworkRetrieval["retrieve"]> } | undefined;

  constructor(public readonly graph: MapGraph | LivePlaywrightGraph, initial?: string) {
    this.scenarios = graph.nodes.filter(isRoot);
    this.retrieval = new FrameworkRetrieval(graph, textIndexLimits.work);
    this.searchableNodes = graph.scope === "playwright" ? graph.nodes.filter(node => {
      const source = setupSource(node);
      if (!source) {return true;}
      const variants = this.setupVariants.get(source);
      if (variants) {variants.push(node); return false;}
      this.setupVariants.set(source, [node]);
      return true;
    }) : graph.nodes;
    this.scenario = this.scenarios.find((item) => item.id === initial) ?? this.scenarios[0];
    this.selected = this.scenario;
  }

  private ancestors(node: MapNode): MapNode[] {
    return [...this.usageOf(node)].filter(isRoot);
  }

  private requestPath(method: MapNode, caller: MapNode): boolean {
    return this.graph.scope !== "playwright" || method.type !== "Method" || this.graph.requestCallers.get(method.id)?.has(caller.id) === true;
  }

  private flowFrom(test: MapNode): Set<MapNode> {
    if (this.graph.scope !== "playwright") {return walk([test], this.retrieval.forward);}
    const visible = walk([test], this.retrieval.forward, undefined, from => from.type !== "Method");
    for (const method of visible) {
      if (method.type !== "Method" || !this.retrieval.back.get(method.id)?.some(caller => visible.has(caller) && this.requestPath(method, caller))) {continue;}
      for (const request of this.retrieval.forward.get(method.id) ?? []) {visible.add(request);}
    }
    return visible;
  }

  private usageOf(node: MapNode, includeSetupVariants = false): Set<MapNode> {
    const source = includeSetupVariants ? setupSource(node) : undefined;
    const variants = source ? this.setupVariants.get(source) : undefined;
    return walk(variants ?? [node], this.retrieval.back, undefined, (child, parent) =>
      node.type !== "API request" || this.requestPath(child, parent));
  }

  private connections(node: MapNode): MapNode[] {
    const children = this.retrieval.forward.get(node.id) ?? [];
    if (this.graph.scope !== "playwright") {return children;}
    if (node.type === "Playwright test") {return children.filter(child => child.type !== "Hook" && child.type !== "Fixture");}
    if (node.type !== "Method" || !this.scenario || !children.length) {return children;}
    const visible = walk([this.scenario], this.retrieval.forward, undefined, from => from.type !== "Method");
    return this.retrieval.back.get(node.id)?.some(caller => visible.has(caller) && this.requestPath(node, caller)) ? children : [];
  }

  public select(id: string, stepId?: string): void {
    const node = this.retrieval.nodes.get(id);
    if (!node) {return;}
    this.previousSearch = undefined;
    if (isRoot(node)) {
      this.scenario = node;
      this.anchor = undefined;
    } else if (!this.scenario || !this.flowFrom(this.scenario).has(node)) {
      this.scenario = this.ancestors(node)[0];
      this.anchor = undefined;
    } else if (this.anchor && !this.usagePath?.has(node)) {
      this.anchor = undefined;
    }
    // An inspector row can open a shared definition. Keep the exact originating step.
    const step = stepId ? this.retrieval.nodes.get(stepId) : undefined;
    const origin = node.type === "Step" ? node : step?.type === "Step" && this.scenarioItems("steps").includes(step)
      && this.retrieval.forward.get(step.id)?.includes(node) ? step : undefined;
    if (origin) {
      this.trace = origin;
      this.anchor = undefined;
    } else if (this.trace && !walk([this.trace], this.retrieval.forward).has(node)) {this.trace = undefined;}
    this.selected = node;
  }

  public mode(usage: boolean): void {
    if (!this.selected) {return;}
    if (usage && !isRoot(this.selected)) {
      this.anchor = this.selected;
      this.usagePath = this.usageOf(this.selected, true);
      this.callers = [...this.usagePath].filter(isRoot);
      this.previousSearch = undefined;
    } else {
      this.anchor = undefined;
      if (this.scenario && !this.flowFrom(this.scenario).has(this.selected)) {this.selected = this.scenario;}
    }
  }

  public get evidence() {return this.previousSearch?.evidence;}

  private scenarioItems(filter: "steps" | "setup") {
    return (this.retrieval.forward.get(this.scenario?.id ?? "") ?? []).filter((node) =>
      (filter === "steps" ? node.type === "Step" : node.type === "Hook" || node.type === "Fixture"));
  }

  private searchableInContext() {
    if (!this.setupVariants.size) {return this.searchableNodes;}
    const local = new Map(this.scenarioItems("setup").map(node => [setupSource(node), node]));
    return this.searchableNodes.map(node => {
      const source = setupSource(node);
      return (source ? local.get(source) : undefined) ?? node;
    });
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
    const candidates = filter === "nodes" ? this.searchableInContext() : filter === "usage" ? this.callers
      : filter === "steps" || filter === "setup" ? this.scenarioItems(filter)
      : filter === "related" ? this.selected ? this.connections(this.selected) : [] : this.scenarios;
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

  public slice(hidden: readonly MapNode["type"][] = []) {
    const { scenario, selected, anchor } = this;
    if (!scenario || !selected) {return undefined;}
    const roots = anchor ? this.callers.slice(0, previewLimit) : [scenario];
    if (anchor && this.callers.includes(scenario) && !roots.includes(scenario)) {roots[roots.length - 1] = scenario;}
    const visible = anchor ? walk(roots, this.retrieval.forward, this.usagePath) : this.flowFrom(scenario);
    const display = [...visible].filter(node => !hidden.includes(node.type));
    const step = this.trace && visible.has(this.trace) ? this.trace : undefined;
    const trace = step && walk([step], this.retrieval.forward, visible);
    const traced = new Set(trace ? [scenario.id, ...Array.from(trace, node => node.id)] : []);
    // Keep a route to a search hit even when a single scenario exceeds the diagram budget.
    const priority = new Set(roots);
    const includePath = (node: MapNode) => {
      if (priority.has(node)) {return;}
      const route = trace?.has(node) && node !== step ? trace : visible;
      const parent = this.retrieval.back.get(node.id)?.find((candidate) => route.has(candidate));
      if (parent) {includePath(parent);}
      priority.add(node);
    };
    if (display.length > diagramLimit) {
      if (step) {includePath(step);}
      if (anchor) {includePath(anchor);}
      includePath(selected);
      if (trace) {for (const node of trace) {priority.add(node);}}
    }
    const nodes = [...new Set([...priority, ...display])].filter(node => !hidden.includes(node.type)).slice(0, diagramLimit);
    const forward = this.graph.scope === "playwright" ? (node: MapNode) => {
      const children = this.retrieval.forward.get(node.id) ?? [];
      if (!anchor && node.type === "Method") {return this.connections(node);}
      return anchor?.type === "API request" ? children.filter(child => this.requestPath(child, node)) : children;
    } : (node: MapNode) => this.retrieval.forward.get(node.id) ?? [];
    const { edges, highlighted, bridged } = diagramEdges(nodes, visible, hidden, forward, step, traced);
    const partial = display.length > diagramLimit;
    const view = {
      schemaVersion: 1, scope: anchor ? "usage-preview" : "scenario-flow",
      ...(anchor ? { anchorId: anchor.id, totalScenarios: this.callers.length } : {}),
      ...(partial ? { truncated: true } : {}), nodes, edges,
    };
    const heading = anchor ? `Used by · ${anchor.title}` : scenario.title;
    const playwright = scenario.type === "Playwright test";
    const usage = anchor ? `Showing ${roots.length} of ${this.callers.length.toLocaleString("en-US")} ${playwright ? "test declarations" : "scenarios"} · ` : "";
    const summary = `${usage}${nodes.length}${partial ? ` of ${display.length}` : ""} nodes · ${edges.length} edges`;
    const scenarioSteps = this.scenarioItems("steps");
    const scenarioSetup = this.scenarioItems("setup");
    const steps = scenarioSteps.slice(0, pageSize).map((step) => {
      const [target] = this.retrieval.dependencies(step);
      return { step, count: this.retrieval.unresolvedStep(step) ?? 1, ...(target && { target }) };
    });
    const related = isScenario(selected) ? [] : this.connections(selected);
    const inspection = playwright && selected.type === "Method" ? resolvedRequests(selected, related.length) : selected;
    const matchCounts = new Map(nodes.filter((node) => node.type === "Step")
      .map((node) => [node, this.retrieval.forward.get(node.id)?.length ?? 0]));
    const flow = playwright ? this.connections(scenario) : scenarioSteps;
    const order = anchor ? new Map<string, number>() : stepOrder(flow, visible, this.retrieval.forward, undefined,
      node => this.requestPath(node, scenario));
    const bridgeOrder = !anchor && hidden.includes("Step")
      ? stepOrder(scenarioSteps, visible, this.retrieval.forward, hidden) : new Map<string, number>();
    return { view, matchCounts, traced, highlighted, bridged, traceStepId: step?.id, order, bridgeOrder,
      heading, summary, scenario, selected: inspection, steps, stepCount: scenarioSteps.length,
      setup: scenarioSetup.slice(0, pageSize), setupCount: scenarioSetup.length,
      related: related.slice(0, pageSize), relatedCount: related.length, usage: !!anchor };
  }
}

// Follow only hidden nodes. Stop at the next visible card, even if the preview omitted it.
function diagramEdges(nodes: MapNode[], visible: Set<MapNode>, hidden: readonly MapNode["type"][],
  forward: (node: MapNode) => readonly MapNode[], step: MapNode | undefined, traced: Set<string>) {
  const included = new Set(nodes);
  const edges: MapGraph["edges"] = [];
  const highlighted = new Set<MapGraph["edges"][number]>();
  const bridged = new Set<MapGraph["edges"][number]>();
  const targets = (start: readonly MapNode[]) => {
    const queue = new Set(start);
    const found = new Set<MapNode>();
    for (const child of queue) {
      if (!visible.has(child)) {continue;}
      if (included.has(child)) {found.add(child);}
      else if (hidden.includes(child.type)) {
        for (const next of forward(child)) {queue.add(next);}
      }
    }
    return found;
  };
  const first = step && targets([step]);
  for (const node of nodes) {
    const direct = forward(node);
    const immediate = new Set(direct);
    for (const child of targets(direct)) {
      const edge = { from: node.id, to: child.id };
      edges.push(edge);
      const onPath = traced.has(node.id) && (isRoot(node) ? first?.has(child) : traced.has(child.id));
      if (onPath) {highlighted.add(edge);}
      // An automatic fixture can also be reached through the hidden step.
      if (onPath && isRoot(node) ? child !== step : !immediate.has(child)) {bridged.add(edge);}
    }
  }
  return { edges, highlighted, bridged };
}

type Slice = NonNullable<ReturnType<MapBrowser["slice"]>>;
const colors: Record<MapNode["type"], string> = {
  "Playwright test": "#63dfbd", Scenario: "#63dfbd", Example: "#63dfbd", Step: "#c3a1ff", "Step definition": "#86bcff",
  Hook: "#f5acbf", Handler: "#d1a9f2", Fixture: "#b4de8a", Class: "#9ebaff", Method: "#82dbea", "API request": "#f8c473",
};

const columnWidth = 278;
const cardWidth = 238;
const cardHeight = 96;
const rowPitch = 120;
const railX = 26;
const flowX = 50;
const flowTop = 152;
const flowTypes: MapNode["type"][] = ["Step", "Step definition", "Handler", "Class", "Method", "API request"];
const setupTypes: MapNode["type"][] = ["Hook", "Fixture", ...flowTypes.slice(1)];

interface Card { node: MapNode; x: number; y: number; }
interface Sequence { rows: Map<number, number>; setupTop?: number; setupBridge: boolean; }
interface DiagramLayout { cards: Card[]; width: number; height: number; sequence?: Sequence; }

function usageLayout(nodes: MapNode[]): DiagramLayout {
  const columns = [...MAP_TYPES.slice(1), "Class"].map((type) => nodes.filter((node) => node.type === type
    || (type === "Example" && isRoot(node)))).filter((column) => column.length);
  const height = Math.max(1, ...columns.map((column) => column.length)) * rowPitch + 24;
  const cards = columns.flatMap((column, i) => column.map((node, j) => ({
    node, x: 18 + columnWidth * i, y: (height - column.length * rowPitch) / 2 + j * rowPitch + 12,
  })));
  return { cards, width: columns.length * columnWidth, height };
}

function flowLayout({ view, order, bridgeOrder, bridged, highlighted, scenario, traceStepId }: Slice): DiagramLayout {
  const groups = new Map<number, MapNode[]>();
  const setup: MapNode[] = [];
  for (const node of view.nodes) {
    if (node === scenario) {continue;}
    const row = order.get(node.id);
    if (row !== undefined && node.type !== "Hook" && node.type !== "Fixture") {
      const group = groups.get(row) ?? [];
      group.push(node);
      groups.set(row, group);
    } else {setup.push(node);}
  }
  let setupBridge = false;
  for (const edge of bridged) {
    if (edge.from !== scenario.id) {continue;}
    const row = highlighted.has(edge) ? order.get(traceStepId ?? "") : bridgeOrder.get(edge.to);
    if (row === undefined) {setupBridge = true;}
    else if (!groups.has(row)) {groups.set(row, []);}
  }
  const lanes = flowTypes.filter((type) => view.nodes.some((node) => node.type === type && order.has(node.id)));
  const cards: Card[] = [{ node: scenario, x: flowX, y: 12 }];
  const rows = new Map<number, number>();
  let top = flowTop;
  const place = (nodes: MapNode[], types: MapNode["type"][], x: number) => {
    let height = 1;
    for (const [column, type] of types.entries()) {
      const stack = nodes.filter((node) => node.type === type);
      height = Math.max(height, stack.length);
      for (const [row, node] of stack.entries()) {cards.push({ node, x: x + column * columnWidth, y: top + row * rowPitch });}
    }
    top += height * rowPitch;
  };
  for (const [number, nodes] of [...groups].sort(([a], [b]) => a - b)) {
    rows.set(number, top + cardHeight / 2);
    place(nodes, lanes, flowX);
  }
  const setupTop = setup.length || setupBridge ? (rows.size ? top + 10 : 124) : undefined;
  if (setupTop !== undefined) {
    top = setupTop + 34;
    if (setup.length) {place(setup, setupTypes.filter((type) => setup.some((node) => node.type === type)), flowX);}
    else {top += 12;}
  }
  const width = Math.max(...cards.map((card) => card.x)) + cardWidth + 40;
  const height = Math.max(top - (rows.size || setupTop !== undefined ? 0 : 34), ...cards.map((card) => card.y + cardHeight + 18));
  return { cards, width, height, sequence: { rows, setupBridge, ...(setupTop !== undefined && { setupTop }) } };
}

function sequenceRail(sequence: Sequence, width: number, height: number, active: number | undefined, playwright: boolean): string {
  const { rows, setupTop, setupBridge } = sequence;
  const entries = [...rows];
  const first = entries[0];
  const last = entries.at(-1);
  const rail = first && last ? `<g aria-label="${playwright ? "Direct calls" : "Gherkin step order"}">
    <text x="${flowX}" y="${flowTop - 14}" font-size="13" fill="#bfcbdc">${playwright ? "Direct calls" : "Gherkin steps"}</text>
    <path d="M${railX} ${first[1]}V${last[1]}" stroke="#53647c"/>
    ${entries.map(([number, y]) => {
      const color = number === active ? "#63dfbd" : "#92a5bf";
      if (playwright) {return `<circle cx="${railX}" cy="${y}" r="3" fill="${color}"/>`;}
      return `<circle cx="${railX}" cy="${y}" r="13" fill="#202632" stroke="${color}"/>
        <text data-step-number="${number}"${number === active ? ' data-trace-origin="true"' : ""} x="${railX}" y="${y + 4}" text-anchor="middle" font-size="12" fill="${color}">${number}</text>`;
    }).join("")}</g>` : "";
  const setup = setupTop === undefined ? "" : `<g aria-label="Hooks and fixtures">
    <rect x="18" y="${setupTop}" width="${width - 36}" height="${height - setupTop - 8}" rx="12" fill="#171e29" stroke="#36445a"/>
    ${setupBridge ? `<circle cx="${railX + 6}" cy="${setupTop + 18}" r="3" fill="#92a5bf"/>` : ""}
    <text x="${flowX}" y="${setupTop + 22}" font-size="13" fill="#bfcbdc">Hooks and fixtures · Applies to the scenario</text></g>`;
  return rail + setup;
}

export function diagramSvg(slice: Slice, interactive: boolean): string {
  const { view, selected, heading, summary } = slice;
  const tracing = interactive && !!slice.traceStepId;
  const emphasis = (onPath: boolean) => (!tracing ? "" : onPath ? ' data-traced="true"' : ' opacity="0.32"');
  const layout = slice.usage ? usageLayout(view.nodes) : flowLayout(slice);
  const { height, width, sequence } = layout;
  const traceRow = slice.order.get(slice.traceStepId ?? "");
  const positions = new Map<string, { x: number; y: number }>();
  const text = (label: string, max: number) => escapeHtml(label.length > max ? `${label.slice(0, max - 1)}…` : label);
  const cards = layout.cards.map(({ node, x, y }) => {
    positions.set(node.id, { x, y: y + cardHeight / 2 });
    const color = colors[node.type];
    const focus = interactive && selected === node;
    const active = tracing && slice.traced.has(node.id);
    const action = interactive ? ` role="button" tabindex="0" data-node="${escapeHtml(node.id)}" aria-pressed="${focus}"` : "";
    const status = node.type === "Step" ? slice.matchCounts.get(node) : undefined;
    const kind = status === 0 ? "Step · Missing" : status && status > 1 ? "Step · Ambiguous" : node.type;
    const source = mapNodeLocation(node);
    return `<g transform="translate(${x} ${y})"${action}${emphasis(active)}><title>${escapeHtml(node.title)} · ${escapeHtml(source)}</title>
      <rect width="${cardWidth}" height="${cardHeight}" rx="10" fill="${focus ? "#213652" : "#202632"}" stroke="${active ? "#63dfbd" : focus ? "#87bdff" : "#404a59"}" stroke-width="${active ? 3 : focus ? 2 : 1}"/>
      <text x="14" y="23" font-size="12" fill="${color}">${kind}</text>
      <text clip-path="url(#label)" x="14" y="51" font-size="14" font-weight="600" fill="#f2f5fa">${text(node.title, 26)}</text>
      <text x="14" y="76" font-size="11" font-family="monospace" fill="#bfcbdc">${escapeHtml(source.length > 30 ? `…${source.slice(-29)}` : source)}</text></g>`;
  });
  const paths = view.edges.map((edge) => {
    const { from, to } = edge;
    const a = positions.get(from);
    const b = positions.get(to);
    if (!a || !b) {return "";}
    const active = tracing && slice.highlighted.has(edge);
    const bridge = slice.bridged.has(edge);
    const row = active ? traceRow : bridge ? slice.bridgeOrder.get(to) : slice.order.get(to);
    const d = sequence && from === slice.scenario.id
      ? railRoute(sequence, b, row, bridge) : cardRoute(a, b, layout);
    if (!d) {return "";}
    const stroke = active ? "#63dfbd" : selected.id === from || selected.id === to ? "#85baff" : "#8091aa";
    const dash = bridge ? ' stroke-dasharray="6 4"' : "";
    return `<path d="${d}" stroke="${stroke}"${active ? ' stroke-width="3"' : ""}${dash}${emphasis(active)}/>`;
  });
  const top = interactive ? 0 : 80;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height + top}" width="${width}" height="${height + top}" font-family="system-ui,sans-serif"${sequence ? ' data-layout="sequence"' : ""}>
  <defs><clipPath id="label"><rect x="14" y="29" width="211" height="32"/></clipPath><marker id="arrow" orient="auto" markerWidth="7" markerHeight="7" refX="6" refY="3"><path d="M0 0L6 3L0 6Z" fill="#87a9cc"/></marker></defs>
  <rect width="100%" height="100%" fill="#131923"/>
  ${interactive ? "" : `<text x="18" y="30" fill="#fff" font-size="18">${text(heading, Math.floor(width / 12))}</text><text x="18" y="56" fill="#bfcbdc" font-size="12">${escapeHtml(summary)}</text>`}
  <g transform="translate(0 ${top})">${sequence ? sequenceRail(sequence, width, height, tracing ? traceRow : undefined, slice.scenario.type === "Playwright test") : ""}<g fill="none" stroke-width="1.6" marker-end="url(#arrow)">${paths.join("")}</g>${cards.join("")}</g></svg>`;
}

function railRoute(sequence: Sequence, target: { x: number; y: number }, row: number | undefined, bridge: boolean): string {
  const y = row === undefined ? undefined : sequence.rows.get(row);
  const setup = sequence.setupTop !== undefined && target.y > sequence.setupTop;
  const lane = target.y - cardHeight / 2 - 8;
  if (y === undefined) {
    if (!bridge || sequence.setupTop === undefined) {return "";}
    return `M${railX + 6} ${sequence.setupTop + 18} V${lane} H${target.x - 8} V${target.y} H${target.x}`;
  }
  if (setup && !bridge) {return "";}
  const start = railX + 13;
  if (target.x === flowX && !setup) {return `M${start} ${y} C${start + 4} ${y} ${target.x - 4} ${target.y} ${target.x} ${target.y}`;}
  return `M${start} ${y} H${flowX - 6} V${lane} H${target.x - 8} V${target.y} H${target.x}`;
}

function cardRoute(a: { x: number; y: number }, b: { x: number; y: number }, layout: DiagramLayout): string {
  const x = a.x + cardWidth;
  const start = `M${x} ${a.y}`;
  if (layout.sequence && b.x <= a.x) {
    const end = b.x + cardWidth;
    const gutter = layout.width - 10;
    return `${start} H${x + 8} V${a.y + cardHeight / 2 + 9} H${gutter} V${b.y - cardHeight / 2 - 8} H${end + 8} V${b.y} H${end}`;
  }
  if (b.x - a.x <= columnWidth) {return `${start} C${x + 22} ${a.y} ${b.x - 22} ${b.y} ${b.x} ${b.y}`;}
  const lane = layout.sequence ? Math.min(a.y, b.y) - cardHeight / 2 - 8 : a.y + b.y < layout.height ? 12 : layout.height - 12;
  return `${start} C${x + 14} ${a.y} ${x + 14} ${lane} ${x + 28} ${lane} H${b.x - 28} C${b.x - 14} ${lane} ${b.x - 14} ${b.y} ${b.x} ${b.y}`;
}
