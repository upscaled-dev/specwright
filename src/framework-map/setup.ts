import { posix, sep } from "node:path";
import type * as t from "@babel/types";
import { parse as parseTags } from "@cucumber/tag-expressions";
import { MAX_ONE_SHOT_GLOBS, MAX_ONE_SHOT_GLOB_LENGTH } from "../utils/path-keys";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { stepDefinitionId, type SetupSourceMatches } from "./graph";
import { bareTarget, constantValue, fixtureNames, inCurrentBody, moduleInitializers, type SourceBindings, type SourceCallable } from "./bindings";
import { syntax, type importedHandlerResolver, type namedStepHandlers } from "./handlers";
import type { StepRegistration } from "./matching";
import { fixtureRegistry, lineage, resolveFixtureBindings, type Fixture, type TestInstance } from "./fixture-resolution";
import { addEdgeOnce, ensureFrameworkGraphRoom, fixtureLabel, frameworkMapLabel } from "./presentation";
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

function literalPatterns(value: t.Node | null | undefined): string[] | undefined {
  const elements = value?.type === "ArrayExpression" ? value.elements : [value];
  if (elements.length > MAX_ONE_SHOT_GLOBS) {return undefined;}
  const patterns = elements.map(literalString);
  if (patterns.some(pattern => pattern === undefined || !pattern || pattern.length > MAX_ONE_SHOT_GLOB_LENGTH || pattern.startsWith("!") || /[?*+@!]\(/.test(pattern))) {
    return undefined;
  }
  return patterns as string[];
}

export function stepPatterns(option: t.Node | undefined): string[] | undefined {
  if (option?.type !== "ObjectExpression" || ["paths", "require", "import"].some(key => staticProperty(option, key) !== undefined)) {
    return undefined;
  }
  const extensions = "{js,mjs,cjs,ts,mts,cts}";
  return literalPatterns(staticProperty(option, "steps"))?.map(input => {
    const pattern = sep === "\\" ? input.replaceAll("\\", "/") : input;
    if (pattern.endsWith("**")) {return `${pattern}/*.${extensions}`;}
    if (pattern.endsWith("*")) {return `${pattern}.${extensions}`;}
    return posix.extname(pattern) ? pattern : `${pattern.replace(/\/+$/, "")}/**/*.${extensions}`;
  });
}

type BddConfig = SourceBindings & { program: t.Program; configs: readonly t.CallExpression[]; matchKeywords: boolean };

function configuredFeatures(config: BddConfig): string[] | undefined {
  const call = config.configs.length === 1 ? config.configs[0] : undefined;
  const options = call?.arguments[0];
  if (call?.callee.type !== "Identifier" || config.writes.hasName(call.callee.name) || options?.type !== "ObjectExpression"
    || ["tags", "featuresRoot", "skip", "statefulPoms", "language", "missingSteps"].some(key => staticProperty(options, key) !== undefined)) {
    return undefined;
  }
  const matchKeywords = staticProperty(options, "matchKeywords");
  if (matchKeywords !== undefined && matchKeywords?.type !== "BooleanLiteral") {return undefined;}
  const patterns = literalPatterns(staticProperty(options, "features"));
  if (!patterns || patterns.some(pattern => /[{}\\]/.test(pattern) || posix.isAbsolute(pattern))) {return undefined;}
  for (const node of syntax(config.program, node => inCurrentBody(node) && node.type !== "BlockStatement"
    && node.type !== "ConditionalExpression" && node.type !== "LogicalExpression" && node.type !== "IfStatement")) {
    if (node === call) {return patterns.map(pattern => pattern.replace(/^\.\//, ""));}
  }
  return undefined;
}
type SetupModule = SourceBindings & {
  program: t.Program;
  definitions: ReadonlyMap<t.Node, StepRegistration>;
};

function readableTags({ tags, defaultTags }: { tags?: string | undefined; defaultTags?: string | undefined }): boolean {
  try {
    if (tags) {parseTags(tags);}
    if (defaultTags) {parseTags(defaultTags);}
    return true;
  } catch {return false;}
}

type FixtureProperty = {
  name: string;
  node: MapNode;
  property: t.ObjectProperty | t.ObjectMethod;
};

function dynamicAuto({ property }: FixtureProperty): boolean {
  if (property.type !== "ObjectProperty") {return false;}
  const value = bareTarget(property.value);
  const options = value.type === "ArrayExpression" ? value.elements[1] : undefined;
  if (options?.type !== "ObjectExpression") {return false;}
  const auto = staticProperty(options, "auto");
  return auto !== undefined && auto?.type !== "BooleanLiteral" && !(auto?.type === "StringLiteral" && auto.value === "all-hooks-included");
}
export function fixtureProperties(file: string, object: t.ObjectExpression): FixtureProperty[] {
  return object.properties.flatMap((property) => {
    if (property.type === "SpreadElement" || property.computed || !property.loc) {return [];}
    const name = property.key.type === "Identifier" ? property.key.name
      : property.key.type === "StringLiteral" ? property.key.value
        : property.key.type === "NumericLiteral" ? String(property.key.value) : undefined;
    if (name === undefined) {return [];}
    const { line, column } = property.loc.start;
    const node: MapNode = { id: `fixture:${file}:${line}:${column}`, type: "Fixture", title: fixtureLabel(name), file, line };
    return [{ name, node, property }];
  });
}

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

export function callable(node: t.Node | null | undefined): SourceCallable | undefined {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration"
    || (node?.type === "ObjectMethod" && node.kind === "method") ? node : undefined;
}

export function fixtureEntry({ name, node, property }: FixtureProperty): Fixture[] {
  const value = property.type === "ObjectMethod" ? property : bareTarget(property.value);
  if (value.type !== "ArrayExpression" && isLiteral(value)) {return [{ node, name, auto: false, value: true }];}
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
      if (isLiteral(body) && option?.type === "BooleanLiteral" && option.value) {return [{ node, name, auto, value: true }];}
    }
  }
  return callable(body) || body.type === "Identifier" ? [{ node, name, auto, body, property }]
    : [{ node, name, auto: true, property }];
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
  playwright?: (module: SetupModule, provider: { file: string; name: string }, fixtures: ReadonlySet<string>,
    next: { file: string; name: string } | undefined, sameExport: (binding: { source: string; name: string }) => Promise<boolean>) => Promise<boolean>,
) {
  type Registrations = ReturnType<typeof setupRegistrations>;
  const local = new Map<string, Registrations>();
  const reads = new Map<string, Registrations>();
  const hooks = new Map<string, HookSite>();
  const hookBodies = new Map<string, HookRegistration>();
  const configTests = new Map<string, NonNullable<ReturnType<typeof configuredTest>>[]>();
  const configuredSources = new Set<string>();
  const sideEffects = new Map<string, Set<string>>();
  let featurePatterns: string[] | undefined;
  let configFile: string | undefined;
  let lostRegistration: MapNode | undefined;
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
    for (const file of [...files].sort()) {pending.set(file, undefined);}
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
          else {
            let imports = sideEffects.get(file);
            if (!imports) {sideEffects.set(file, imports = new Set());}
            imports.add(target);
            if (!pending.has(target)) {pending.set(target, { file, site });}
          }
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
    names: readonly string[], roots: ReadonlyMap<string, ReadonlySet<StepRegistration>>, configFor: (file: string) => Promise<BddConfig | undefined>,
    find: (pattern: string) => Promise<readonly string[] | undefined>,
  ) {
    const files = new Set(roots.keys());
    let matchKeywords = false;
    let found = false;
    for (const file of names) {
      const config = await configFor(file);
      if (!config) {continue;}
      found = true;
      configFile = file;
      matchKeywords = config.matchKeywords;
      if (!config.configs.length) {gap(file);}
      featurePatterns = configuredFeatures(config);
      const checked = new Set<string>();
      for (const call of config.configs) {
        const test = configuredTest(call);
        if (test) {
          const entries = configTests.get(file);
          if (entries) {entries.push(test);}
          else {configTests.set(file, [test]);}
          const source = test.source && await resolveFile(test.source, file);
          if (source) {files.add(source); configuredSources.add(source);}
        }
        const patterns = stepPatterns(call.arguments[0]);
        if (!patterns) {gap(file, call); continue;}
        for (const pattern of patterns) {
          if (checked.has(pattern)) {continue;}
          if (checked.size >= MAX_ONE_SHOT_GLOBS) {gap(file, call); break;}
          checked.add(pattern);
          const matched = await find(pattern);
          if (!matched) {gap(file, call); continue;}
          for (const source of matched) {files.add(source); configuredSources.add(source);}
        }
      }
      break;
    }
    if (!found && names[0]) {gap(names[0]);}
    await read(files);
    if ([...hooks.values()].some(hook => hook.gap)) {featurePatterns = undefined;}
    for (const source of configuredSources) {
      for (const dependency of sideEffects.get(source) ?? []) {configuredSources.add(dependency);}
      const module = await load(source);
      const setup = reads.get(source);
      const definitions = module?.definitions;
      const accepted = roots.get(source);
      const missing = [...definitions ?? []].find(([, definition]) => !accepted?.has(definition))?.[0]
        ?? [...setup?.origins.keys() ?? []].find(call => !setup?.hooks.has(call) && !definitions?.has(call));
      if (missing) {lostRegistration ??= setupGap("Fixture", source, missing);}
      if (!definitions || !setup || missing
        || [...setup.hooks.values()].some(hook => hook.unverifiedTags || !readableTags(hook))) {
        featurePatterns = undefined;
      }
    }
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
  const nativeExports = new WeakMap<object, TestInstance>();
  const visiting = new Set<t.Node>();
  const unread = (file: string, at: t.Node): TestInstance => ({
    bases: [], fixtures: [{ auto: true, node: setupGap("Fixture", file, at) }], known: false,
  });
  const packageBinding = ({ source, name }: { source: string; name: string }, member: string) =>
    (source === PLAYWRIGHT_PACKAGE || !playwright && source === BDD_PACKAGE) && name === member;
  async function exportedTest(source: string, name: string, file: string): Promise<TestInstance | undefined> {
    const match = await resolveExport({ source, name }, file);
    if (!match) {return undefined;}
    const known = playwright && nativeExports.get(match);
    if (known) {return known;}
    let test = baseTest;
    if (!packageBinding({ source: match.node.file, name: match.node.title }, "test")) {
      const module = await load(match.node.file);
      const expression = module && moduleConstants(match.node.file, module).offsets.get(match.span.start);
      if (!expression) {return undefined;}
      test = await instance(match.node.file, expression);
    }
    if (playwright && test.known) {
      const fixtures = new Set(fixtureRegistry(lineage(test) ?? []).keys());
      for (const [index, provider] of match.route.entries()) {
        if (provider.file === PLAYWRIGHT_PACKAGE) {continue;}
        const module = await load(provider.file);
        const sameExport = async (binding: { source: string; name: string }) => {
          const alternate = await resolveExport(binding, provider.file);
          return alternate?.node.file === match.node.file && alternate.node.title === match.node.title && alternate.span.start === match.span.start;
        };
        if (!module || await playwright(module, provider, fixtures, match.route[index + 1], sameExport)) {
          test = { bases: [test], fixtures: [], known: false };
          break;
        }
      }
    }
    if (playwright) {nativeExports.set(match, test);}
    return test;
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
      return playwright ? undefined : baseTest;
    }
    if (node.type === "Identifier") {
      if (writes.hasName(node.name)) {return undefined;}
      const binding = bindings.get(node.name);
      if (binding?.kind === "import") {
        return packageBinding(binding, "test") ? baseTest : exportedTest(binding.source, binding.name, file);
      }
      const initializer = moduleConstants(file, module).names.get(node.name);
      if (playwright && (initializer?.end ?? 0) > (node.start ?? Infinity)) {return undefined;}
      return initializer && instance(file, initializer);
    }
    if (node.type !== "CallExpression") {return undefined;}
    if (node.callee.type === "Identifier") {
      if (playwright) {return undefined;}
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
    if (playwright && (node.callee.type !== "MemberExpression" || node.callee.computed || node.arguments.length !== 1
      || target.object.type !== "Identifier" || writes.hasMember(target.object.name, "extend"))) {return undefined;}
    const base = await instance(file, target.object);
    const arg = node.arguments[0];
    const object = arg && bareTarget(arg);
    const properties = object?.type === "ObjectExpression" ? fixtureProperties(file, object) : [];
    const fixtures = properties.flatMap(fixtureEntry);
    const invalid = object?.type === "ObjectExpression"
      ? object.properties.find((property, index) => property !== properties[index]?.property) : object ?? node;
    if (invalid) {fixtures.push(...unread(file, invalid).fixtures);}
    const unique = new Set(properties.map(property => property.name)).size === properties.length;
    return { bases: [base], fixtures, known: base.known && !invalid && unique && (!playwright || !properties.some(dynamicAuto)) };
  }
  type Names = ReturnType<typeof namedStepHandlers>["bodies"];
  async function attach(
    graph: MapGraph, append: (from: MapNode, to: MapNode) => void,
    named: (sites: ReadonlyMap<t.Identifier, t.Node>, module: SetupModule) => Names,
    inspect: (node: MapNode, file: string, body?: SourceCallable, module?: SetupModule) => void,
    importedBody: (binding: { source: string; name: string }, file: string) => Promise<{ owner: SetupModule; body: SourceCallable; file: string } | undefined>,
    { siblings, skippedFeatures, incompleteMatching }: {
      siblings?: SetupSourceMatches | undefined; skippedFeatures?: ReadonlySet<string> | undefined; incompleteMatching?: boolean | undefined;
    } = {},
  ) {
    const definitions = graph.nodes.filter(node => node.type === "Step definition");
    const attachedHooks = graph.nodes.filter(node => node.type === "Hook");
    const setupBySource = new Map<string, TestInstance>();
    const stepHooks = new Set<string>();
    const sourceFiles = new Map<string, string>();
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
    const demand = async (id: string | undefined, origin: BddOrigin, file: string) => {
      const arg = origin.call.arguments[0];
      const resolved = arg ? await instance(origin.file, arg) : baseTest;
      allInstances.add(resolved);
      if (!id) {return;}
      const node = nodesById.get(id);
      if (!node && !siblings) {return;}
      const world = await worldFixture(origin);
      if (node && typeof world === "string" && world) {request(node, [world]);}
      const selected = world && typeof world !== "string"
        ? { ...unread(origin.file, world), bases: [resolved] }
        : resolved;
      allInstances.add(selected);
      const previous = setupBySource.get(id);
      setupBySource.set(id, previous ? { ...unread(origin.file, origin.call), bases: [previous, selected] } : selected);
      sourceFiles.set(id, file);
    };
    for (const [file, setup] of reads) {
      for (const [call, origin] of setup.origins) {
        if (setup.hooks.has(call)) {continue;}
        const line = call.callee.loc?.start.line;
        await demand(line === undefined ? undefined : stepDefinitionId(file, line), origin, file);
      }
      for (const registration of setup.hooks.values()) {
        if (!registration.origin) {continue;}
        const site = hookSite(file, registration);
        if (site && (registration.name === "BeforeStep" || registration.name === "AfterStep")) {stepHooks.add(site.node.id);}
        await demand(site?.node.id, registration.origin, file);
      }
      const owner = await load(file);
      if (!owner) {continue;}
      for (const [call] of owner.definitions) {
        if (call.type !== "CallExpression" || call.callee.type !== "Identifier" || setup.origins.has(call)) {continue;}
        const binding = owner.bindings.get(call.callee.name);
        const line = call.callee.loc?.start.line;
        if (line === undefined) {continue;}
        const id = stepDefinitionId(file, line);
        if (binding?.kind === "import" && binding.source !== "@cucumber/cucumber" && (nodesById.has(id) || siblings)) {
          const selected = unread(file, call.callee);
          setupBySource.set(id, selected);
          if (siblings) {allInstances.add(selected);}
        }
      }
      for (const initializer of moduleConstants(file, owner).names.values()) {
        const expression = bareTarget(initializer);
        if (expression.type !== "CallExpression" || member(expression)?.name !== "extend") {continue;}
        const found = await instance(file, expression);
        if (found.known || found.fixtures.some(fixture => fixture.name !== undefined)) {allInstances.add(found);}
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
      if (inline) {inspect(hook, hook.file, inline, owner); continue;}
      const found = body?.type === "Identifier" ? names.get(hook.file)?.get(body) : undefined;
      if (found && "callable" in found) {inspect(hook, hook.file, found.callable, owner); continue;}
      const match = found && await importedBody(found, hook.file);
      if (match) {inspect(hook, match.file, match.body, match.owner); continue;}
      inspect(hook, hook.file);
    }

    const byName = new Map<string, Fixture[]>();
    const bodies = new Map<MapNode, SourceCallable>();
    for (const fixture of fixtures.values()) {
      const { node, name, body } = fixture;
      if (name === undefined) {continue;}
      const entries = byName.get(name);
      if (entries) {entries.push(fixture);}
      else {byName.set(name, [fixture]);}
      if (fixture.value) {continue;}
      node.title = fixtureLabel(name);
      delete node.callGaps;
      const found = body?.type === "Identifier" ? names.get(node.file)?.get(body) : undefined;
      const handler = found && "callable" in found ? found.callable : callable(body);
      if (handler) {bodies.set(node, handler); request(node, fixtureNames(handler));}
      else {fixture.auto = true; node.callGaps = { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 };}
    }
    inheritAutoFixtures(allInstances);
    return {
      request,
      async resolve() {
        const attached = new Set<MapNode>();
        const seen = new Map<string, Set<string>>();
        const links: { from: MapNode; to: MapNode }[] = [];
        const gap = lostRegistration ?? (incompleteMatching && configFile ? setupGap("Fixture", configFile) : undefined);
        const verified = resolveFixtureBindings(graph, setupBySource, everyFile, requested, byName, {
          feature: file => !gap && !skippedFeatures?.has(file) && (featurePatterns?.some(pattern => posix.matchesGlob(file, pattern)) ?? false),
          source: id => configuredSources.has(sourceFiles.get(id) ?? ""),
          selectsTest: id => !stepHooks.has(id),
          gap,
        }, (from, to) => {
          if (!addEdgeOnce(seen, from.id, to.id)) {return;}
          attached.add(to);
          ensureFrameworkGraphRoom(graph, attached.size, links.length + 1);
          links.push({ from, to });
        }, siblings);
        for (const node of attached) {
          const handler = bodies.get(node);
          const owner = handler && await load(node.file);
          if (handler && owner) {inspect(node, node.file, handler, owner);}
        }
        return { verified, links, attach() {for (const { from, to } of links) {append(from, to);}} };
      },
    };
  }
  async function playwrightTest(file: string, receiver: t.Identifier) {
    const test = await instance(file, receiver);
    for (let entry: TestInstance | undefined = test; entry; entry = entry.bases[0]) {
      if (entry === baseTest) {return test;}
    }
    return undefined;
  }
  return { read, sources, attach, playwrightTest };
}

export function inheritAutoFixtures(instances: ReadonlySet<TestInstance>): void {
  const automatic = new Map<TestInstance, Set<string>>();
  const names = new Set<string>();
  for (const test of instances) {
    for (const fixture of test.fixtures) {
      if (!fixture.auto || fixture.name === undefined) {continue;}
      let own = automatic.get(test);
      if (!own) {automatic.set(test, own = new Set());}
      own.add(fixture.name);
      names.add(fixture.name);
      fixture.node.title = fixtureLabel(fixture.name, true);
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
        fixture.node.title = fixtureLabel(name, true);
        overrides.delete(name);
      }
      if (!overrides.size) {break;}
      for (const parent of base.bases) {bases.add(parent);}
    }
  }
}
