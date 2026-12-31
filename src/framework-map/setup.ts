import { posix, sep } from "node:path";
import type * as t from "@babel/types";
import { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../utils/path-keys";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { stepDefinitionId } from "./graph";
import { bareTarget, constantValue, fixtureNames, moduleInitializers, type SourceBindings, type SourceCallable } from "./bindings";
import type { importedHandlerResolver, namedStepHandlers } from "./handlers";
import { frameworkGraphLimit, frameworkMapLabel } from "./presentation";
import { BDD_PACKAGE, HOOKS, literalString, member, setupImports, setupImportUses, setupRegistrations, staticProperty, type BddOrigin, type HookRegistration, type Registrar } from "./registrations";

export const PLAYWRIGHT_PACKAGE = "@playwright/test";

export type HookSite = { node: MapNode; tags?: string; defaultTags?: string; gap?: true };

export function hookSite(file: string, hook: HookRegistration): HookSite | undefined {
  const { line, column } = hook.call.callee.loc?.start ?? {};
  if (line === undefined) {return undefined;}
  return {
    node: { id: `hook:${file}:${line}:${column}`, type: "Hook", file, line, title: frameworkMapLabel(hook.title) },
    ...(hook.tags !== undefined && { tags: hook.tags }), ...(hook.defaultTags !== undefined && { defaultTags: hook.defaultTags }),
  };
}

export function setupGap(type: "Hook" | "Fixture", file: string, site?: t.Node): MapNode {
  const { line, column } = site?.loc?.start ?? { line: 1, column: 0 };
  return { id: `${type.toLowerCase()}:${file}:${line}:${column}:unread`, type, file, line,
    title: type === "Hook" ? "Hooks not read" : "Fixtures not read",
    callGaps: { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 } };
}

export function stepPatterns(option: t.Node | undefined): string[] | undefined {
  if (option?.type !== "ObjectExpression" || ["paths", "require", "import"].some(key => staticProperty(option, key) !== undefined)) {
    return undefined;
  }
  const steps = staticProperty(option, "steps");
  const elements = steps?.type === "ArrayExpression" ? steps.elements : [steps];
  if (elements.length > MAX_ONE_SHOT_GLOBS) {return undefined;}
  const patterns = elements.map(literalString);
  if (patterns.some(pattern => pattern === undefined || !pattern || pattern.length > MAX_ONE_SHOT_GLOB_LENGTH || pattern.startsWith("!") || /[?*+@!]\(/.test(pattern))) {
    return undefined;
  }
  const extensions = "{js,mjs,cjs,ts,mts,cts}";
  return (patterns as string[]).map(input => {
    const pattern = sep === "\\" ? input.replaceAll("\\", "/") : input;
    if (pattern.endsWith("**")) {return `${pattern}/*.${extensions}`;}
    if (pattern.endsWith("*")) {return `${pattern}.${extensions}`;}
    return posix.extname(pattern) ? pattern : `${pattern.replace(/\/+$/, "")}/**/*.${extensions}`;
  });
}

type BddConfig = { configs: readonly t.CallExpression[]; matchKeywords: boolean };
type SetupModule = SourceBindings & {
  program: t.Program;
  definitions: ReadonlyMap<t.Node, unknown>;
};

type FixtureProperty = {
  name: string;
  node: MapNode;
  property: t.ObjectProperty | t.ObjectMethod;
};
export function fixtureProperties(file: string, object: t.ObjectExpression): FixtureProperty[] {
  return object.properties.flatMap((property) => {
    if (property.type === "SpreadElement" || property.computed || !property.loc) {return [];}
    const name = property.key.type === "Identifier" ? property.key.name
      : property.key.type === "StringLiteral" ? property.key.value
        : property.key.type === "NumericLiteral" ? String(property.key.value) : undefined;
    if (name === undefined) {return [];}
    const { line, column } = property.loc.start;
    const node: MapNode = { id: `fixture:${file}:${line}:${column}`, type: "Fixture", title: frameworkMapLabel(name), file, line };
    return [{ name, node, property }];
  });
}

type Fixture = { node: MapNode; name?: string; auto: boolean; body?: t.Node; property?: t.Node };
type TestInstance = { bases: TestInstance[]; fixtures: Fixture[]; known: boolean };
const baseTest: TestInstance = { bases: [], fixtures: [], known: true };

function isLiteral(node: t.Node | null | undefined): boolean {
  switch (node?.type) {
    case "BooleanLiteral": case "StringLiteral": case "NumericLiteral": case "BigIntLiteral":
    case "RegExpLiteral": case "NullLiteral": return true;
    case "TemplateLiteral": return !node.expressions.length;
    case "UnaryExpression": return (node.operator === "-" || node.operator === "+") && node.argument.type === "NumericLiteral";
    case "ArrayExpression": return node.elements.every(isLiteral);
    case "ObjectExpression": return node.properties.every(item =>
      item.type === "ObjectProperty" && !item.computed && isLiteral(item.value));
    default: return false;
  }
}

function callable(node: t.Node | null | undefined): SourceCallable | undefined {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration"
    || (node?.type === "ObjectMethod" && node.kind === "method") ? node : undefined;
}

export function fixtureEntry({ name, node, property }: FixtureProperty): Fixture[] {
  const value = property.type === "ObjectMethod" ? property : bareTarget(property.value);
  if (value.type !== "ArrayExpression" && isLiteral(value)) {return [];}
  let body = value;
  let auto = false;
  if (value.type === "ArrayExpression") {
    const [entry, options] = value.elements;
    if (value.elements.length === 2 && entry && options?.type === "ObjectExpression") {
      body = bareTarget(entry);
      const autoValue = staticProperty(options, "auto");
      auto = (autoValue?.type === "BooleanLiteral" && autoValue.value)
        || (autoValue?.type === "StringLiteral" && autoValue.value === "all-hooks-included")
        || (autoValue !== undefined && !isLiteral(autoValue));
      const option = staticProperty(options, "option");
      if (isLiteral(body) && option?.type === "BooleanLiteral" && option.value) {return [];}
    }
  }
  return callable(body) || body.type === "Identifier" ? [{ node, name, auto, body, property }]
    : [{ node, name, auto: true }];
}

function configuredTest(call: t.CallExpression) {
  const options = call.arguments[0];
  if (options?.type !== "ObjectExpression") {return undefined;}
  const value = staticProperty(options, "importTestFrom");
  if (value === undefined || value?.type === "NullLiteral") {return undefined;}
  const file = literalString(value?.type === "ObjectExpression" ? staticProperty(value, "file") : value);
  const name = value?.type === "ObjectExpression" ? staticProperty(value, "varName") : undefined;
  const varName = name === undefined ? "test" : literalString(name);
  const site = value ?? options;
  return { source: file && !posix.isAbsolute(file) ? `./${file}` : undefined, name: varName, site };
}

export function frameworkSetup(
  load: (file: string) => Promise<SetupModule | undefined>,
  resolveFile: (source: string, from: string) => Promise<string | undefined>,
  resolveExport: ReturnType<typeof importedHandlerResolver>,
) {
  type Registrations = ReturnType<typeof setupRegistrations>;
  const local = new Map<string, Registrations>();
  const reads = new Map<string, Registrations>();
  const hooks = new Map<string, HookSite>();
  const hookBodies = new Map<string, HookRegistration>();
  const configTests = new Map<string, NonNullable<ReturnType<typeof configuredTest>>[]>();
  const localSetup = (file: string, module: SetupModule): Registrations => {
    let known = local.get(file);
    if (!known) {
      known = setupRegistrations(file, module.program, module.bindings);
      local.set(file, known);
    }
    return known;
  };
  function gap(file: string, site?: t.Node) {
    const node = setupGap("Hook", file, site);
    hooks.set(node.id, { node, gap: true });
  }
  async function hookImport(file: string, binding: { source: string; name: string }, site: t.Node, possible: boolean) {
    const found = await resolveExport.probe(binding, file);
    if (!found) {
      if (HOOKS.has(binding.name) || (found === null && possible)) {gap(file, site);}
      return undefined;
    }
    if (found.node.file === BDD_PACKAGE && found.node.title === "createBdd") {return { factory: true } as const;}
    const owner = await load(found.node.file);
    if (!owner) {
      if (possible) {gap(file, site);}
      return undefined;
    }

    const { declarations, results, escapes } = localSetup(found.node.file, owner);
    const declaration = declarations.get(found.span.start);
    const result = results.get(found.span.start);
    for (const escape of escapes) {
      if ((escape.type === "Identifier" && escape.name === (declaration?.local ?? result)?.name)
        || (typeof escape.start === "number" && escape.start >= found.span.start && escape.start < found.span.end)) {
        gap(found.node.file, escape);
      }
    }
    if (result) {gap(found.node.file, result);}
    return declaration ? { registrar: declaration.registrar } : undefined;
  }
  async function read(files: Iterable<string>) {
    const pending = new Map<string, { file: string; site: t.Node } | undefined>();
    for (const file of files) {pending.set(file, undefined);}
    for (const [file, from] of pending) {
      const module = await load(file);
      if (!module) {gap(from?.file ?? file, from?.site); continue;}
      const { program, bindings } = module;
      const imported = new Map<string, Registrar>();
      const uses = setupImportUses(program);
      for (const { source, name, local: alias, site } of setupImports(program, bindings)) {
        if (!/^\.{1,2}\//.test(source)) {continue;}
        if (!alias) {
          const target = await resolveFile(source, file);
          if (!target) {gap(file, site);}
          else if (!pending.has(target)) {pending.set(target, { file, site });}
          continue;
        }
        const members = uses.members.get(alias);
        if (!name) {
          for (const [member, access] of members ?? []) {
            const found = await hookImport(file, { source, name: member }, access.site, access.called);
            if (found?.registrar || found?.factory) {gap(file, access.site);}
          }
          continue;
        }
        const found = await hookImport(file, { source, name }, site,
          uses.calls.has(alias) || [...members?.keys() ?? []].some(member => HOOKS.has(member)));
        if (found?.factory) {
          bindings.set(alias, { kind: "import", source: BDD_PACKAGE, name: "createBdd" });
          local.delete(file);
        } else if (found?.registrar) {
          imported.set(alias, found.registrar);
        }
      }
      const setup = setupRegistrations(file, program, bindings, imported);
      reads.set(file, setup);
      for (const node of setup.escapes) {gap(file, node);}
      for (const hook of [...setup.hooks.values()].sort((a, b) => (a.call.start ?? 0) - (b.call.start ?? 0))) {
        const site = hookSite(file, hook);
        if (!site) {continue;}
        hooks.set(site.node.id, site);
        hookBodies.set(site.node.id, hook);
      }
    }
  }
  async function sources(
    names: readonly string[], roots: ReadonlySet<string>, configFor: (file: string) => Promise<BddConfig | undefined>,
    find: (pattern: string) => Promise<readonly string[] | undefined>,
  ) {
    const files = new Set(roots);
    let matchKeywords = false;
    let found = false;
    for (const file of names) {
      const config = await configFor(file);
      if (!config) {continue;}
      found = true;
      matchKeywords = config.matchKeywords;
      if (!config.configs.length) {gap(file);}
      const checked = new Set<string>();
      for (const call of config.configs) {
        const test = configuredTest(call);
        if (test) {
          const entries = configTests.get(file);
          if (entries) {entries.push(test);}
          else {configTests.set(file, [test]);}
          const source = test.source && await resolveFile(test.source, file);
          if (source) {files.add(source);}
        }
        const patterns = stepPatterns(call.arguments[0]);
        if (!patterns) {gap(file, call); continue;}
        for (const pattern of patterns) {
          if (checked.has(pattern)) {continue;}
          if (checked.size >= MAX_ONE_SHOT_GLOBS) {gap(file, call); break;}
          checked.add(pattern);
          const matched = await find(pattern);
          if (!matched) {gap(file, call); continue;}
          for (const source of matched) {files.add(source);}
        }
      }
      break;
    }
    if (!found && names[0]) {gap(names[0]);}
    await read(files);
    return { matchKeywords, hooks: [...hooks.values()] };
  }
  const constants = new Map<string, ReturnType<typeof moduleInitializers>>();
  function moduleConstants(file: string, module: SetupModule) {
    let known = constants.get(file);
    if (!known) {constants.set(file, known = moduleInitializers(module));}
    return known;
  }
  async function worldFixture(origin: BddOrigin) {
    const input = origin.call.arguments[1];
    if (!input) {return undefined;}
    const owner = await load(origin.file);
    if (!owner) {return input;}
    const { names } = moduleConstants(origin.file, owner);
    const options = constantValue(names, input);
    if (options.type === "NullLiteral" || (options.type === "Identifier" && options.name === "undefined"
      && !owner.bindings.has("undefined"))) {return undefined;}
    if (options.type !== "ObjectExpression") {return input;}
    const value = staticProperty(options, "worldFixture");
    if (value === undefined) {return undefined;}
    if (value === null) {return options;}
    const name = constantValue(names, value);
    if (name.type === "NullLiteral" || (name.type === "Identifier" && name.name === "undefined"
      && !owner.bindings.has("undefined"))) {return undefined;}
    return literalString(name) ?? value;
  }
  const instances = new WeakMap<t.Node, TestInstance>();
  const visiting = new Set<t.Node>();
  const unread = (file: string, at: t.Node): TestInstance => ({
    bases: [], fixtures: [{ auto: true, node: setupGap("Fixture", file, at) }], known: false,
  });
  const packageBinding = ({ source, name }: { source: string; name: string }, member: string) =>
    (source === BDD_PACKAGE || source === PLAYWRIGHT_PACKAGE) && name === member;
  async function exportedTest(source: string, name: string, file: string): Promise<TestInstance | undefined> {
    const match = await resolveExport({ source, name }, file);
    if (!match) {return undefined;}
    if (packageBinding({ source: match.node.file, name: match.node.title }, "test")) {return baseTest;}
    const module = await load(match.node.file);
    if (!module) {return undefined;}
    const expression = moduleConstants(match.node.file, module).offsets.get(match.span.start);
    return expression && instance(match.node.file, expression);
  }
  async function instance(file: string, expression: t.Node): Promise<TestInstance> {
    const node = bareTarget(expression);
    const known = instances.get(node);
    if (known) {return known;}
    if (visiting.has(node) || visiting.size >= 32) {return unread(file, node);}
    visiting.add(node);
    const found = await resolveTest(file, node) ?? unread(file, node);
    visiting.delete(node);
    instances.set(node, found);
    return found;
  }
  async function resolveTest(file: string, node: t.Node): Promise<TestInstance | undefined> {
    const module = await load(file);
    if (!module) {return undefined;}
    const { bindings, writes } = module;
    if (node.type === "NullLiteral" || (node.type === "Identifier" && node.name === "undefined" && !bindings.has("undefined"))) {
      return baseTest;
    }
    if (node.type === "Identifier") {
      if (writes.hasName(node.name)) {return undefined;}
      const binding = bindings.get(node.name);
      if (binding?.kind === "import") {
        return packageBinding(binding, "test") ? baseTest : exportedTest(binding.source, binding.name, file);
      }
      const initializer = moduleConstants(file, module).names.get(node.name);
      return initializer && instance(file, initializer);
    }
    if (node.type !== "CallExpression") {return undefined;}
    if (node.callee.type === "Identifier") {
      const binding = bindings.get(node.callee.name);
      if (binding?.kind !== "import" || writes.hasName(node.callee.name)) {return undefined;}
      const found = !packageBinding(binding, "mergeTests") && await resolveExport(binding, file);
      if (!packageBinding(binding, "mergeTests")
        && (!found || !packageBinding({ source: found.node.file, name: found.node.title }, "mergeTests"))) {return undefined;}
      const bases: TestInstance[] = [];
      for (const arg of node.arguments) {bases.push(await instance(file, arg));}
      return { bases, fixtures: [], known: bases.every(base => base.known) };
    }
    const target = member(node);
    if (target?.name !== "extend") {return undefined;}
    const base = await instance(file, target.object);
    const arg = node.arguments[0];
    const object = arg && bareTarget(arg);
    const properties = object?.type === "ObjectExpression" ? fixtureProperties(file, object) : [];
    const fixtures = properties.flatMap(fixtureEntry);
    const invalid = object?.type === "ObjectExpression"
      ? object.properties.find((property, index) => property !== properties[index]?.property) : object ?? node;
    if (invalid) {fixtures.push(...unread(file, invalid).fixtures);}
    return { bases: [base], fixtures, known: base.known };
  }
  type Names = ReturnType<typeof namedStepHandlers>["bodies"];
  async function attach(
    graph: MapGraph, append: (from: MapNode, to: MapNode) => void,
    named: (sites: ReadonlyMap<t.Identifier, t.Node>, module: SetupModule) => Names,
    inspect: (node: MapNode, file: string, body?: SourceCallable, module?: SetupModule) => Promise<void>,
    importedBody: (binding: { source: string; name: string }, file: string) => Promise<{ owner: SetupModule; body: SourceCallable; file: string } | undefined>,
    matchSiblingSources?: () => Promise<readonly string[]>,
  ) {
    const definitions = graph.nodes.filter(node => node.type === "Step definition");
    const attachedHooks = graph.nodes.filter(node => node.type === "Hook");
    const setupBySource = new Map<string, TestInstance>();
    const requested = new Map<MapNode, Set<string>>();
    const request = (node: MapNode, names: Iterable<string>) => {
      for (const name of names) {
        let current = requested.get(node);
        if (!current) {requested.set(node, current = new Set());}
        current.add(name);
      }
    };
    const sources = [...definitions, ...attachedHooks];
    const nodesById = new Map(sources.map(node => [node.id, node]));
    const allInstances = new Set<TestInstance>();
    const demand = async (id: string | undefined, origin: BddOrigin) => {
      const arg = origin.call.arguments[0];
      const resolved = arg ? await instance(origin.file, arg) : baseTest;
      allInstances.add(resolved);
      if (!id) {return;}
      const node = nodesById.get(id);
      if (!node && !matchSiblingSources) {return;}
      const world = await worldFixture(origin);
      if (node && typeof world === "string" && world) {request(node, [world]);}
      const selected = world && typeof world !== "string"
        ? { ...unread(origin.file, world), bases: [resolved] }
        : resolved;
      allInstances.add(selected);
      setupBySource.set(id, selected);
    };
    for (const [file, setup] of reads) {
      for (const [call, origin] of setup.origins) {
        if (setup.hooks.has(call)) {continue;}
        const line = call.callee.loc?.start.line;
        await demand(line === undefined ? undefined : stepDefinitionId(file, line), origin);
      }
      for (const registration of setup.hooks.values()) {
        if (!registration.origin) {continue;}
        const site = hookSite(file, registration);
        await demand(site?.node.id, registration.origin);
      }
      const owner = await load(file);
      if (!owner) {continue;}
      for (const [call] of owner.definitions) {
        if (call.type !== "CallExpression" || call.callee.type !== "Identifier" || setup.origins.has(call)) {continue;}
        const binding = owner.bindings.get(call.callee.name);
        const line = call.callee.loc?.start.line;
        if (line === undefined) {continue;}
        const id = stepDefinitionId(file, line);
        if (binding?.kind === "import" && binding.source !== "@cucumber/cucumber" && (nodesById.has(id) || matchSiblingSources)) {
          const selected = unread(file, call.callee);
          setupBySource.set(id, selected);
          if (matchSiblingSources) {allInstances.add(selected);}
        }
      }
      for (const initializer of moduleConstants(file, owner).names.values()) {
        const expression = bareTarget(initializer);
        if (expression.type !== "CallExpression" || member(expression)?.name !== "extend") {continue;}
        const found = await instance(file, expression);
        if (found.known) {allInstances.add(found);}
      }
    }
    const everyFile = new Set<TestInstance>();
    for (const [file, tests] of configTests) {
      for (const { source, name, site } of tests) {
        const found = source && name ? await exportedTest(source, name, file) : undefined;
        const selected = found ?? unread(file, site);
        allInstances.add(selected);
        everyFile.add(selected);
      }
    }
    const fixtures = new Map<string, Fixture>();
    for (const entry of allInstances) {
      for (const parent of entry.bases) {allInstances.add(parent);}
      for (const fixture of entry.fixtures) {fixtures.set(fixture.node.id, fixture);}
    }

    const sitesByFile = new Map<string, Map<t.Identifier, t.Node>>();
    const addSite = (file: string, id: t.Identifier, site: t.Node) => {
      let sites = sitesByFile.get(file);
      if (!sites) {sitesByFile.set(file, sites = new Map());}
      sites.set(id, site);
    };
    for (const [file, setup] of reads) {
      for (const { body, call } of setup.hooks.values()) {
        if (body?.type === "Identifier") {addSite(file, body, call);}
      }
    }
    for (const { node, body, property } of fixtures.values()) {
      if (body?.type === "Identifier" && property) {addSite(node.file, body, property);}
    }
    const names = new Map<string, Names>();
    for (const [file, sites] of sitesByFile) {
      const owner = await load(file);
      if (owner) {names.set(file, named(sites, owner));}
    }

    for (const hook of attachedHooks) {
      const site = hookBodies.get(hook.id);
      const owner = site && await load(hook.file);
      if (!site || !owner) {continue;}
      const { body } = site;
      const inline = callable(body);
      if (inline) {await inspect(hook, hook.file, inline, owner); continue;}
      const found = body?.type === "Identifier" ? names.get(hook.file)?.get(body) : undefined;
      if (found && "callable" in found) {await inspect(hook, hook.file, found.callable, owner); continue;}
      const match = found && await importedBody(found, hook.file);
      if (match) {await inspect(hook, match.file, match.body, match.owner); continue;}
      await inspect(hook, hook.file);
    }

    const byName = new Map<string, Fixture[]>();
    const bodies = new Map<MapNode, SourceCallable>();
    for (const fixture of fixtures.values()) {
      const { node, name, body } = fixture;
      if (name === undefined) {continue;}
      const found = body?.type === "Identifier" ? names.get(node.file)?.get(body) : undefined;
      const handler = found && "callable" in found ? found.callable : callable(body);
      if (handler) {bodies.set(node, handler); request(node, fixtureNames(handler));}
      else {fixture.auto = true; node.callGaps = { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 };}
      const entries = byName.get(name);
      if (entries) {entries.push(fixture);}
      else {byName.set(name, [fixture]);}
    }
    inheritAutoFixtures(allInstances);
    const inspectFixtures = async (nodes: readonly MapNode[]) => {
      for (const node of nodes) {
        const handler = bodies.get(node);
        const owner = handler && await load(node.file);
        if (handler && owner) {await inspect(node, node.file, handler, owner);}
      }
    };
    return {
      request,
      async finish(): Promise<boolean> {
        const attachSiblingSources = attachFixtures(graph, setupBySource, everyFile, requested, byName, append);
        // Compute bodies only for fixtures attached to a scenario or to an inspected consumer.
        await inspectFixtures(graph.nodes.filter(node => node.type === "Fixture"));
        if (!attachSiblingSources || !matchSiblingSources || ![...setupBySource.keys()].some(id => !nodesById.has(id))
          || ![...fixtures.values()].some(fixture => fixture.auto)) {return false;}
        const siblings = await matchSiblingSources();
        if (!siblings.length) {return false;}
        const nodeCount = graph.nodes.length;
        const edgeCount = graph.edges.length;
        try {
          attachSiblingSources(siblings);
          await inspectFixtures(graph.nodes.slice(nodeCount));
          return false;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== frameworkGraphLimit) {throw error;}
          // This is the last enrichment pass. Its new nodes and edges can be dropped together.
          graph.nodes.length = nodeCount;
          graph.edges.length = edgeCount;
          return true;
        }
      },
    };
  }
  return { read, sources, attach };
}

function inheritAutoFixtures(instances: ReadonlySet<TestInstance>): void {
  const automatic = new Map<TestInstance, Set<string>>();
  const names = new Set<string>();
  for (const test of instances) {
    for (const fixture of test.fixtures) {
      if (!fixture.auto || fixture.name === undefined) {continue;}
      let own = automatic.get(test);
      if (!own) {automatic.set(test, own = new Set());}
      own.add(fixture.name);
      names.add(fixture.name);
      fixture.node.title = frameworkMapLabel(`${fixture.name} (auto)`);
    }
  }
  for (const test of instances) {
    const overrides = new Map(test.fixtures.flatMap(fixture =>
      (!fixture.auto && fixture.name !== undefined && names.has(fixture.name) ? [[fixture.name, fixture] as const] : [])));
    if (!overrides.size) {continue;}
    const bases = new Set(test.bases);
    for (const base of bases) {
      const own = automatic.get(base);
      for (const [name, fixture] of overrides) {
        if (!own?.has(name)) {continue;}
        fixture.auto = true;
        fixture.node.title = frameworkMapLabel(`${name} (auto)`);
        overrides.delete(name);
      }
      if (!overrides.size) {break;}
      for (const parent of base.bases) {bases.add(parent);}
    }
  }
}

function attachFixtures(
  graph: MapGraph, setup: ReadonlyMap<string, TestInstance>, everyFile: ReadonlySet<TestInstance>,
  requested: ReadonlyMap<MapNode, Set<string>>, byName: ReadonlyMap<string, Fixture[]>,
  append: (from: MapNode, to: MapNode) => void,
) {
  if (!setup.size && !everyFile.size && !byName.size) {return;}
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const outgoing = new Map<string, MapNode[]>();
  for (const { from, to } of graph.edges) {
    const node = nodes.get(to);
    if (!node) {continue;}
    const known = outgoing.get(from);
    if (known) {known.push(node);}
    else {outgoing.set(from, [node]);}
  }
  function closure(names: Iterable<string>, initial: Iterable<Fixture> = []) {
    const fixtures = new Set(initial);
    const pending = new Set(names);
    const includeNames = (fixture: Fixture) => {
      for (const name of requested.get(fixture.node) ?? []) {pending.add(name);}
    };
    for (const fixture of fixtures) {includeNames(fixture);}
    for (const name of pending) {
      for (const fixture of byName.get(name) ?? []) {
        if (fixtures.has(fixture)) {continue;}
        fixtures.add(fixture);
        includeNames(fixture);
      }
    }
    return fixtures;
  }
  for (const [node, names] of requested) {
    if (node.type === "Fixture") {continue;}
    for (const fixture of closure(names)) {append(node, fixture.node);}
  }

  const byFile = new Map<string, { scenarios: MapNode[]; instances: Set<TestInstance> }>();
  for (const node of graph.nodes) {
    if (node.type !== "Scenario" && node.type !== "Example") {continue;}
    let feature = byFile.get(node.file);
    if (!feature) {
      feature = { scenarios: [], instances: new Set(everyFile) };
      byFile.set(node.file, feature);
    }
    feature.scenarios.push(node);
    for (const child of outgoing.get(node.id) ?? []) {
      const sources = child.type === "Step" ? outgoing.get(child.id) ?? [] : [child];
      for (const { id } of sources) {
        const test = setup.get(id);
        if (test) {feature.instances.add(test);}
      }
    }
  }
  const addAutomatic = (scenarios: readonly MapNode[], instances: Set<TestInstance>) => {
    const auto = new Set<Fixture>();
    for (const test of instances) {
      for (const base of test.bases) {instances.add(base);}
      for (const fixture of test.fixtures) {if (fixture.auto) {auto.add(fixture);}}
    }
    for (const fixture of closure([], auto)) {
      for (const node of scenarios) {append(node, fixture.node);}
    }
  };
  for (const { scenarios, instances } of byFile.values()) {addAutomatic(scenarios, instances);}
  return (siblingSources: readonly string[]) => {
    // Sibling sources belong to the focused graph's only feature.
    for (const { scenarios, instances } of byFile.values()) {
      const additional = new Set<TestInstance>();
      for (const id of siblingSources) {
        const test = setup.get(id);
        if (test && !instances.has(test)) {additional.add(test);}
      }
      addAutomatic(scenarios, additional);
    }
  };
}
