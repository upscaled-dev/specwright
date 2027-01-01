import type * as t from "@babel/types";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import type { SetupSourceMatches } from "./graph";
import { fixtureLabel, frameworkGraphLimit, MAX_EDGES } from "./presentation";

export type Fixture = { node: MapNode; name?: string; auto: boolean; body?: t.Node; property?: t.Node; value?: true };
export type TestInstance = { bases: TestInstance[]; fixtures: Fixture[]; known: boolean };

type FeatureSetup = { scenarios: MapNode[]; sources: Set<string>; incomplete: boolean };

function sourceAdjacency(graph: MapGraph) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const outgoing = new Map<string, MapNode[]>();
  for (const { from, to } of graph.edges) {
    const node = nodes.get(to);
    if (!node) {continue;}
    const entries = outgoing.get(from);
    if (entries) {entries.push(node);}
    else {outgoing.set(from, [node]);}
  }
  return { nodes, outgoing };
}

function scenarioSources(node: MapNode, outgoing: ReadonlyMap<string, MapNode[]>, charge?: () => void) {
  const sources = new Set<MapNode>();
  let incomplete = false;
  for (const child of outgoing.get(node.id) ?? []) {
    charge?.();
    if (child.type === "Hook") {sources.add(child); continue;}
    if (child.type !== "Step") {continue;}
    const matches = outgoing.get(child.id) ?? [];
    if (matches.length !== 1) {incomplete = true;}
    for (const match of matches) {charge?.(); sources.add(match);}
  }
  return { sources, incomplete };
}

export function* scenarioConsumers(graph: MapGraph, charge: () => void,
  fixtureLinks: readonly { from: MapNode; to: MapNode }[]): Iterable<ReadonlySet<MapNode>> {
  const { outgoing } = sourceAdjacency(graph);
  for (const { from, to } of fixtureLinks) {
    charge();
    const targets = outgoing.get(from.id);
    if (targets) {targets.push(to);}
    else {outgoing.set(from.id, [to]);}
  }
  for (const root of graph.nodes) {
    if (root.type !== "Scenario" && root.type !== "Example") {continue;}
    const { sources } = scenarioSources(root, outgoing, charge);
    for (const child of outgoing.get(root.id) ?? []) {charge(); if (child.type === "Fixture") {sources.add(child);}}
    for (const source of sources) {
      for (const child of outgoing.get(source.id) ?? []) {
        charge();
        if (child.type === "Handler" || child.type === "Fixture") {sources.add(child);}
      }
    }
    yield sources;
  }
}

function featureSetups(graph: MapGraph, siblings?: SetupSourceMatches) {
  const { nodes, outgoing } = sourceAdjacency(graph);
  const features = new Map<string, FeatureSetup>();
  for (const node of graph.nodes) {
    if (node.type !== "Scenario" && node.type !== "Example") {continue;}
    let feature = features.get(node.file);
    if (!feature) {
      feature = { scenarios: [], sources: new Set(siblings?.ids), incomplete: siblings?.incomplete ?? false };
      features.set(node.file, feature);
    }
    feature.scenarios.push(node);
    const { sources, incomplete } = scenarioSources(node, outgoing);
    feature.incomplete ||= incomplete;
    for (const source of sources) {feature.sources.add(source.id);}
  }
  return { features, nodes, outgoing };
}

export function lineage(instance: TestInstance): TestInstance[] | undefined {
  const chain = [];
  const pending = new Set([instance]);
  for (const entry of pending) {
    if (!entry.known || entry.bases.length > 1) {return undefined;}
    chain.push(entry);
    for (const parent of entry.bases) {pending.add(parent);}
  }
  return chain;
}

export function fixtureRegistry(chain: readonly TestInstance[], charge = () => {}): Map<string, Fixture> {
  const fixtures = new Map<string, Fixture>();
  for (const entry of chain) {
    for (const fixture of entry.fixtures) {
      charge();
      if (fixture.name !== undefined && !fixtures.has(fixture.name)) {fixtures.set(fixture.name, fixture);}
    }
  }
  return fixtures;
}

export function fixtureWorkBudget() {
  let work = 0;
  return () => {
    if (++work > MAX_EDGES * 10) {throw new Error(frameworkGraphLimit);}
  };
}

function uncertain(node: MapNode): void {
  if (!node.callGaps?.uninspectedBodies) {
    node.callGaps = { unclassifiedCalls: 0, skippedBodies: 0, ...node.callGaps, uninspectedBodies: 1 };
  }
}

export function resolveFixtureBindings(
  graph: MapGraph, sources: ReadonlyMap<string, TestInstance>, configured: ReadonlySet<TestInstance>,
  requested: ReadonlyMap<MapNode, Set<string>>, byName: ReadonlyMap<string, Fixture[]>,
  covered: { feature: (file: string) => boolean; source: (id: string) => boolean; selectsTest: (id: string) => boolean; gap?: MapNode | undefined },
  append: (from: MapNode, to: MapNode) => void,
  siblings?: SetupSourceMatches,
) {
  const verified = new Map<MapNode, Map<string, MapNode>>();
  if (!sources.size && !configured.size && !byName.size && !covered.gap) {return verified;}
  const { features, nodes, outgoing } = featureSetups(graph, siblings);
  const consumers = new Map<MapNode, Set<TestInstance | undefined>>();
  const automaticSetups: { scenarios: MapNode[]; instances: Set<TestInstance>; effective: TestInstance | undefined }[] = [];
  const chains = new Map<TestInstance, TestInstance[] | undefined>();
  const registries = new Map<TestInstance, Map<string, Fixture>>();
  const charge = fixtureWorkBudget();
  const chain = (test: TestInstance) => {
    if (!chains.has(test)) {chains.set(test, lineage(test));}
    return chains.get(test);
  };
  const registry = (test: TestInstance) => {
    let fixtures = registries.get(test);
    if (!fixtures) {
      fixtures = fixtureRegistry(chain(test) ?? [], charge);
      registries.set(test, fixtures);
    }
    return fixtures;
  };
  const pooled = (name: string) => byName.get(name) ?? [];
  const nearest = (test: TestInstance, name: string) => {
    const fixture = registry(test).get(name);
    return fixture ? [fixture] : [];
  };
  const possible = (fixture: Fixture) => {
    if (!fixture.value && fixture.name !== undefined) {
      fixture.node.title = fixtureLabel(fixture.name, fixture.auto, true);
    }
  };
  function closure(names: Iterable<string>, lookup: (name: string) => readonly Fixture[], initial: Iterable<Fixture> = []) {
    const fixtures = new Set(initial);
    const pending = new Set(names);
    let incomplete = false;
    const includeNames = (fixture: Fixture) => {
      if (fixture.name !== undefined && !fixture.value && (!fixture.body || fixture.node.callGaps?.uninspectedBodies)) {incomplete = true;}
      for (const name of requested.get(fixture.node) ?? []) {
        if (name === fixture.name) {incomplete = true;}
        pending.add(name);
      }
    };
    for (const fixture of fixtures) {includeNames(fixture);}
    for (const name of pending) {
      charge();
      for (const fixture of lookup(name)) {
        charge();
        if (fixtures.has(fixture)) {continue;}
        fixtures.add(fixture);
        includeNames(fixture);
      }
    }
    return { fixtures, incomplete };
  }
  const closures = new Map<TestInstance | undefined, Map<string, ReturnType<typeof closure>>>();
  let cached = 0;
  function dependencyClosure(name: string, test?: TestInstance) {
    const byFixture = closures.get(test);
    const previous = byFixture?.get(name);
    if (previous) {return previous;}
    const found = closure([name], test ? key => nearest(test, key) : pooled);
    const size = found.fixtures.size + 1;
    if (cached + size <= MAX_EDGES) {
      const entries = byFixture ?? new Map();
      if (!byFixture) {closures.set(test, entries);}
      entries.set(name, found);
      cached += size;
    }
    return found;
  }
  const connect = (node: MapNode, fixtures: Iterable<Fixture>, maybe = false) => {
    for (const fixture of fixtures) {
      if (fixture.value) {continue;}
      if (maybe) {possible(fixture);}
      append(node, fixture.node);
    }
  };
  for (const [file, feature] of features) {
    const instances = new Set(configured);
    let complete = !feature.incomplete && covered.feature(file);
    for (const id of feature.sources) {
      if (!covered.selectsTest(id)) {continue;}
      const test = sources.get(id);
      if (test) {instances.add(test);}
      if (!test || !chain(test) || !covered.source(id)) {complete = false;}
    }
    const explicit = configured.values().next().value;
    let selected = explicit;
    if (complete && !explicit) {
      for (const instance of instances) {
        if (!chain(instance)) {complete = false; break;}
        if (!selected || chain(instance)?.includes(selected)) {selected = instance; continue;}
        if (!chain(selected)?.includes(instance)) {complete = false; break;}
      }
    }
    const effective = complete && selected && chain(selected) ? selected : undefined;
    const record = (node: MapNode) => {
      if (!requested.has(node)) {return;}
      let contexts = consumers.get(node);
      if (!contexts) {consumers.set(node, contexts = new Set());}
      contexts.add(effective);
    };
    for (const id of feature.sources) {
      const source = nodes.get(id);
      if (!source) {continue;}
      record(source);
      for (const child of outgoing.get(id) ?? []) {
        if (child.type === "Handler") {record(child);}
      }
    }

    automaticSetups.push({ scenarios: feature.scenarios, instances, effective });
  }

  for (const [node, names] of requested) {
    if (node.type === "Fixture") {continue;}
    const contexts = consumers.get(node);
    for (const name of names) {
      // Plain built-ins such as request need no fixture node unless the project declares one.
      if (!byName.has(name)) {continue;}
      let exact: ReturnType<typeof closure> | undefined;
      const candidates = new Set<Fixture>();
      let unknown = !contexts?.size;
      let disagree = false;
      for (const test of unknown ? [] : contexts ?? []) {
        charge();
        if (!test) {unknown = true; break;}
        const bound = dependencyClosure(name, test);
        if (bound.incomplete) {unknown = true; break;}
        if (exact && exact !== bound && (exact.fixtures.size !== bound.fixtures.size || [...bound.fixtures].some(fixture => !exact?.fixtures.has(fixture)))) {
          disagree = true;
        }
        exact = bound;
        for (const fixture of bound.fixtures) {candidates.add(fixture);}
      }
      if (unknown || disagree) {
        uncertain(node);
        connect(node, unknown ? dependencyClosure(name).fixtures : candidates, true);
        continue;
      }
      if (!exact) {continue;}
      connect(node, exact.fixtures);
      const fixture = [...exact.fixtures].find(fixture => fixture.name === name && !fixture.value);
      if (!fixture) {continue;}
      let bindings = verified.get(node);
      if (!bindings) {verified.set(node, bindings = new Map());}
      bindings.set(name, fixture.node);
    }
  }
  for (const { effective, instances, scenarios } of automaticSetups) {
    const auto = new Set<Fixture>();
    for (const test of effective ? chain(effective) ?? [] : instances) {
      if (!effective) {for (const base of test.bases) {instances.add(base);}}
      for (const fixture of test.fixtures) {if (fixture.auto) {auto.add(fixture);}}
    }
    let automatic = effective
      ? closure([], name => nearest(effective, name), [...auto].filter(fixture => fixture.name && registry(effective).get(fixture.name) === fixture))
      : closure(covered.gap ? [...auto].flatMap(fixture => (fixture.name === undefined ? [] : [fixture.name])) : [], pooled, auto);
    if (effective && automatic.incomplete) {automatic = closure([], pooled, auto);}
    const automaticCounts = new Map<string, number>();
    for (const fixture of automatic.fixtures) {
      if (fixture.name !== undefined) {automaticCounts.set(fixture.name, (automaticCounts.get(fixture.name) ?? 0) + 1);}
    }
    for (const fixture of automatic.fixtures) {
      if (fixture.name !== undefined && (automaticCounts.get(fixture.name) ?? 0) > 1) {
        possible(fixture);
        uncertain(fixture.node);
      }
    }
    for (const node of scenarios) {
      connect(node, automatic.fixtures);
      if (covered.gap) {append(node, covered.gap);}
    }
  }
  return verified;
}
