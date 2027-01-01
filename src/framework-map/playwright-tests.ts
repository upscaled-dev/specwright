import type * as t from "@babel/types";
import type { MapNode } from "../webview/framework-map-protocol";
import { bareTarget, bindBodyDeclarations, bindDeclaration, bodyWrites, constantValue, fixtureNames, handlerBindings, inCurrentBody, moduleInitializers, visitMemberWrites,
  type InlineHandler, type SourceBindings, type SourceCallable } from "./bindings";
import { constructorWrite, fixtureUse, inspectConsumerWrites, type ConstructorWrite, type FixtureWrites } from "./fixture-receiver";
import { fixtureRegistry, lineage, type Fixture, type TestInstance } from "./fixture-resolution";
import { namedImport, relativeModuleCandidates, relativeModulePath, staticKey, syntax } from "./handlers";
import { frameworkMapLabel } from "./presentation";
import { member, memberName, requireSource, staticProperty } from "./registrations";
import { callable, inheritAutoFixtures, PLAYWRIGHT_PACKAGE } from "./setup";

const suiteDepthLimit = 32;

export function sourceSpan({ start, end, loc }: t.Node): MapNode["span"] {
  return typeof start === "number" && typeof end === "number" && loc
    ? { start, end, column: loc.start.column } : undefined;
}

type Body = { node: MapNode; handler: InlineHandler; enclosing: readonly SourceBindings[] };
type Hook = Body & { teardown: boolean };
type Declaration = Body & { test: TestInstance; hooks: readonly Hook[]; requestOverride: boolean; fixtureOverride: boolean };

const directMembers = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach", "describe", "fail", "fixme", "only",
  "setTimeout", "skip", "slow", "step"]);
const hookNames = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach"]);
const isMember = (node: t.Node): node is t.MemberExpression | t.OptionalMemberExpression =>
  node.type === "MemberExpression" || node.type === "OptionalMemberExpression";

function playwrightBindings(program: t.Program) {
  const tests = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type" || statement.source.value !== PLAYWRIGHT_PACKAGE) {continue;}
    for (const specifier of statement.specifiers) {
      const imported = specifier.type === "ImportSpecifier" && specifier.importKind !== "type" && specifier.imported.type === "StringLiteral"
        ? specifier.imported.value : namedImport(statement, specifier)?.name;
      if (imported === "test" || imported === "default" || specifier.type === "ImportDefaultSpecifier") {tests.add(specifier.local.name);}
      if (imported === "default" || specifier.type !== "ImportSpecifier") {namespaces.add(specifier.local.name);}
    }
  }
  return { tests, namespaces };
}

function testReceiver(node: t.Node, { tests, namespaces }: ReturnType<typeof playwrightBindings>): t.Identifier | undefined {
  const expression = bareTarget(node);
  if (expression.type === "Identifier" && tests.has(expression.name)) {return expression;}
  if (!isMember(expression)) {return undefined;}
  const name = memberName(expression);
  const namespace = bareTarget(expression.object);
  return (name === "test" || name === "default") && namespace.type === "Identifier" && namespaces.has(namespace.name)
    ? namespace : undefined;
}

function describeMember(callee: t.MemberExpression | t.OptionalMemberExpression) {
  let cursor = callee;
  while (memberName(cursor) !== "describe") {
    const object = bareTarget(cursor.object);
    if (!isMember(object)) {return undefined;}
    cursor = object;
  }
  return cursor;
}

function registrationWrites(program: t.Program, imports: ReturnType<typeof playwrightBindings>) {
  // Inspect inline suite callbacks even when their declarations cannot be mapped.
  const callbacks = new Set<t.Node>();
  for (const node of syntax(program, item => inCurrentBody(item) || callbacks.has(item))) {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {continue;}
    const callee = bareTarget(node.callee);
    if (!isMember(callee) || memberName(callee) === "configure") {continue;}
    const suite = describeMember(callee);
    const argument = node.arguments.at(-1);
    const callback = argument && bareTarget(argument);
    if (suite && testReceiver(suite.object, imports)
      && (callback?.type === "ArrowFunctionExpression" || callback?.type === "FunctionExpression")) {callbacks.add(callback);}
  }
  const offsets = new Map<string | undefined, number>();
  visitMemberWrites(program, callbacks, (target, shadowed) => {
    const name = memberName(target);
    const receiver = testReceiver(target.object, imports);
    if ((name === "describe" || name === undefined || hookNames.has(name)) && receiver && !shadowed.has(receiver.name)) {
      offsets.set(name, Math.min(target.start ?? Infinity, offsets.get(name) ?? Infinity));
    }
  });
  return (name: string) => Math.min(offsets.get(name) ?? Infinity, offsets.get(undefined) ?? Infinity);
}

type Overrides = { request: boolean; fixtures: boolean };
const noOverrides = { request: false, fixtures: false };
const unknownOverrides = { request: true, fixtures: true };
const relativeSideEffect = (node: t.Statement) => node.type === "ImportDeclaration" && node.importKind !== "type"
  && !node.specifiers.length && /^\.{1,2}\//.test(node.source.value);

function importedSetupReceivers(program: t.Program, names: ReadonlyMap<string, t.Node>) {
  const relativeImports = new Set<string>();
  const relativeNamespaces = new Set<string>();
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type" || !/^\.{1,2}\//.test(node.source.value)) {continue;}
    for (const specifier of node.specifiers) {
      if (namedImport(node, specifier) || specifier.type === "ImportDefaultSpecifier") {relativeImports.add(specifier.local.name);}
      if (specifier.type === "ImportNamespaceSpecifier") {relativeNamespaces.add(specifier.local.name);}
    }
  }
  return (receiver: t.Node) => {
    let value = constantValue(names, receiver);
    for (let depth = 0; value.type === "CallExpression" && depth < suiteDepthLimit; depth++) {
      const target = member(value);
      if (target?.name !== "extend") {break;}
      value = constantValue(names, target.object);
    }
    if (value.type === "Identifier") {return relativeImports.has(value.name);}
    const namespace = isMember(value) && constantValue(names, value.object);
    return namespace && namespace.type === "Identifier" && relativeNamespaces.has(namespace.name);
  };
}

function fixtureOverrides(scope: t.Program | t.BlockStatement, callbacks: ReadonlySet<t.Node>,
  imports: ReturnType<typeof playwrightBindings>, initializers: ReadonlySet<t.Node>, fixtureNames: ReadonlySet<string>,
  possibleSetup?: (receiver: t.Node) => boolean): Overrides {
  const supported = new Set(initializers);
  const references: t.Identifier[] = [];
  const overrides = { ...noOverrides };
  for (const node of syntax(scope, item => !callbacks.has(item))) {
    const key = staticKey(node);
    if (key) {supported.add(key);}
    if (node.type === "ImportSpecifier") {supported.add(node.imported);}
    if (node.type === "ImportSpecifier" || node.type === "ImportNamespaceSpecifier" || node.type === "ImportDefaultSpecifier") {
      supported.add(node.local);
    }
    if (node.type === "ExportSpecifier") {supported.add(node.local); supported.add(node.exported);}
    if (node.type === "Identifier" && (imports.tests.has(node.name) || imports.namespaces.has(node.name))) {references.push(node);}
    // Any CommonJS load can expose the same test instance to configuration.
    if (requireSource(node) === PLAYWRIGHT_PACKAGE || node.type === "TSExternalModuleReference"
      && node.expression.type === "StringLiteral" && node.expression.value === PLAYWRIGHT_PACKAGE) {return unknownOverrides;}
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {continue;}
    const callee = bareTarget(node.callee);
    const direct = testReceiver(callee, imports);
    if (direct) {supported.add(direct); continue;}
    if (!isMember(callee)) {continue;}
    const name = memberName(callee);
    const object = bareTarget(callee.object);
    const configure = name === "configure" && isMember(object) && memberName(object) === "describe";
    const receiver = testReceiver(configure ? object.object : object, imports);
    if (name === "use") {
      if (!receiver && !possibleSetup?.(object)) {continue;}
      const [fixtures] = node.arguments;
      if (fixtures?.type !== "ObjectExpression") {return unknownOverrides;}
      overrides.request ||= staticProperty(fixtures, "request") !== undefined;
      overrides.fixtures ||= [...fixtureNames].some(name => staticProperty(fixtures, name) !== undefined);
      if (receiver) {supported.add(receiver);}
    } else if (receiver && (configure || name && directMembers.has(name))) {
      supported.add(receiver);
    } else if (!receiver && name && hookNames.has(name) && possibleSetup?.(object)) {
      return unknownOverrides;
    }
  }
  // An alias, dynamic member or escaped test instance can configure these fixtures.
  return references.some(ref => !supported.has(ref)) ? unknownOverrides : overrides;
}

function registrationSite(statement: t.Statement, tests: ReadonlyMap<string, TestInstance>) {
  if (statement.type !== "ExpressionStatement" || statement.expression.type !== "CallExpression") {return undefined;}
  const call = statement.expression;
  const target = member(call);
  const kind = target && call.callee.type === "MemberExpression" && !call.callee.computed
    && (target.name === "describe" || hookNames.has(target.name)) ? target.name : "test";
  const receiver = kind === "test" ? call.callee : target?.object;
  if (receiver?.type !== "Identifier") {return undefined;}
  const test = tests.get(receiver.name);
  if (!test) {return undefined;}
  const title = call.arguments.length === 2 ? call.arguments[0] : undefined;
  const handler = call.arguments.at(-1);
  const inline = (handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression") ? handler : undefined;
  return { call, kind, title, inline, receiver: receiver.name, test };
}

function registrationReferences(program: t.Program, names: ReadonlyMap<string, t.Node>, tests: ReadonlySet<string>) {
  const initializers = new Set<t.Node>();
  for (const [local, initializer] of names) {
    if (!tests.has(local)) {continue;}
    const value = bareTarget(initializer);
    if (value.type === "Identifier") {initializers.add(value);}
    const base = value.type === "CallExpression" ? member(value) : undefined;
    if (base?.name === "extend") {initializers.add(base.object);}
  }
  for (const node of program.body) {
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declaration?.type !== "VariableDeclaration") {continue;}
    for (const { id } of declaration.declarations) {if (id.type === "Identifier" && tests.has(id.name)) {initializers.add(id);}}
  }
  return initializers;
}

export async function playwrightProviderEffects(module: SourceBindings & { program: t.Program }, provider: { file: string; name: string },
  fixtures: ReadonlySet<string>, next: { file: string; name: string } | undefined,
  sameExport: (binding: { source: string; name: string }) => Promise<boolean>) {
  const { program } = module;
  const imports = playwrightBindings(program);
  const { names } = moduleInitializers(module);
  const exportedLocals = new Set([provider.name]);
  for (const node of program.body) {
    if (relativeSideEffect(node)) {return true;}
    if (node.type === "ImportDeclaration" && node.importKind !== "type") {
      const base = relativeModulePath(node.source.value, provider.file);
      const sameModule = next && (next.file === node.source.value || base !== undefined && relativeModuleCandidates(base).includes(next.file));
      for (const specifier of node.specifiers) {
        const binding = namedImport(node, specifier);
        if (sameModule && binding && (binding.name === next.name || await sameExport(binding))) {exportedLocals.add(specifier.local.name);}
      }
    }
    if (node.type !== "ExportNamedDeclaration" || node.source) {continue;}
    for (const prop of node.specifiers) {
      if (prop.type === "ExportSpecifier" && prop.exported.type === "Identifier" && prop.exported.name === provider.name) {
        exportedLocals.add(prop.local.name);
      }
    }
  }
  for (const name of exportedLocals) {
    if (!module.bindings.has(name)) {continue;}
    imports.tests.add(name);
    const initializer = names.get(name);
    const value = initializer && bareTarget(initializer);
    const base = value?.type === "CallExpression" ? member(value)?.object : value;
    if (base?.type === "Identifier") {exportedLocals.add(base.name);}
  }
  for (const [name, initializer] of names) {
    const value = bareTarget(initializer);
    const target = value.type === "CallExpression" ? member(value) : undefined;
    if (testReceiver(value, imports) || target?.name === "extend" && testReceiver(target.object, imports)) {imports.tests.add(name);}
  }
  const allowed = registrationReferences(program, names, imports.tests);
  // Suite configuration applies even when it comes from a different TestType in this module.
  const possibleSetup = importedSetupReceivers(program, names);
  const override = fixtureOverrides(program, new Set(), imports, allowed, fixtures, possibleSetup);
  if (override.request || override.fixtures) {return true;}
  for (const node of syntax(program, inCurrentBody)) {
    if (node.type !== "CallExpression") {continue;}
    const target = member(node);
    if (target && hookNames.has(target.name) && (testReceiver(target.object, imports) || possibleSetup(target.object))) {return true;}
  }
  return false;
}

export async function playwrightDeclarations(file: string, program: t.Program, module: SourceBindings,
  resolve: (file: string, receiver: t.Identifier) => Promise<TestInstance | undefined>, signal: AbortSignal, charge: () => void): Promise<{
  declarations: Declaration[];
  reasons: Set<string>;
}> {
  const tests = new Map<string, TestInstance>();
  const importedTests = playwrightBindings(program);
  const { names } = moduleInitializers({ program, writes: module.writes });
  const possibleSetup = importedSetupReceivers(program, names);
  for (const [local, binding] of module.bindings) {
    signal.throwIfAborted();
    const initializer = names.get(local);
    const value = initializer && bareTarget(initializer);
    if (binding?.kind !== "import" && value?.type !== "Identifier"
      && !(value?.type === "CallExpression" && member(value)?.name === "extend")) {continue;}
    const test = await resolve(file, { type: "Identifier", name: local });
    if (test || binding?.kind === "import" && binding.source === PLAYWRIGHT_PACKAGE && binding.name === "test") {
      tests.set(local, test ?? { bases: [], fixtures: [], known: false });
      importedTests.tests.add(local);
    }
  }
  const declarations: Declaration[] = [];
  const reasons = new Set<string>();
  if (!tests.size) {
    return { declarations, reasons: new Set(["No direct test import from @playwright/test. No relative test binding could be verified."]) };
  }
  const initializers = registrationReferences(program, names, new Set(tests.keys()));
  const firstWrite = registrationWrites(program, importedTests);
  const customFixtures = new Set<string>();
  for (const test of new Set(tests.values())) {
    for (const name of fixtureRegistry(lineage(test) ?? [], charge).keys()) {if (name !== "request") {customFixtures.add(name);}}
  }

  const supported = new Set<t.Node>();
  const testBodies = new Set<t.Node>();
  function visit(body: t.Program | t.BlockStatement, suites: readonly string[], scopes: readonly SourceBindings[],
    inheritedHooks: readonly Hook[], inherited = noOverrides, loop = false): void {
    const sites = new Map(body.body.flatMap(statement => {
      const site = registrationSite(statement, tests);
      return site ? [[statement, site] as const] : [];
    }));
    const callbacks = new Set<t.Node>();
    for (const { inline } of sites.values()) {if (inline) {callbacks.add(inline);}}
    const own = fixtureOverrides(body, callbacks, importedTests, initializers, customFixtures, possibleSetup);
    const overrides = { request: inherited.request || own.request, fixtures: inherited.fixtures || own.fixtures };
    if (overrides.request) {reasons.add("A request fixture override could not be verified.");}
    if (overrides.fixtures && customFixtures.size) {reasons.add("A custom fixture override could not be verified.");}
    const localHooks: Hook[] = [];
    const valid = new Map<t.Statement, NonNullable<ReturnType<typeof registrationSite>> & { inline: InlineHandler }>();
    for (const [statement, site] of sites) {
      const { call, kind, inline, title, receiver } = site;
      supported.add(call);
      if (module.writes.hasName(receiver) || scopes.some(scope => scope.bindings.has(receiver) || scope.writes.hasName(receiver))
        || (names.get(receiver)?.end ?? 0) > (call.start ?? 0)
        || kind !== "test" && (call.start ?? 0) >= firstWrite(kind)) {
        reasons.add("A test or suite uses a shadowed or reassigned binding.");
        continue;
      }
      if (loop && kind !== "test") {
        reasons.add("A wrapper, hook, modifier or nested declaration could not be mapped.");
        continue;
      }
      const validTitle = title?.type === "StringLiteral" || hookNames.has(kind) && call.arguments.length === 1;
      if (!inline || !validTitle && !(loop && call.arguments.length === 2)) {
        reasons.add("A declaration has a dynamic title or uses an unsupported callback or options.");
        continue;
      }
      if (!validTitle) {reasons.add("A declaration has a dynamic title or uses an unsupported callback or options.");}
      if (hookNames.has(kind)) {
        const span = sourceSpan(call);
        if (!span || !call.loc) {continue;}
        const name = title?.type === "StringLiteral" ? frameworkMapLabel(title.value) : kind;
        testBodies.add(inline);
        localHooks.push({ node: { type: "Hook", id: `hook:${file}:${span.start}:${span.end}`, title: name,
          file, line: call.loc.start.line, span }, handler: inline, enclosing: scopes, teardown: kind.startsWith("after") });
      } else {valid.set(statement, { ...site, inline });}
    }
    const hooks = localHooks.length ? [...inheritedHooks, ...localHooks] : inheritedHooks;
    for (const statement of body.body) {
      if (statement.type === "ForOfStatement" && !loop && !statement.await && statement.left.type === "VariableDeclaration"
        && statement.left.kind === "const" && statement.body.type === "BlockStatement") {
        const bindings: SourceBindings["bindings"] = new Map();
        bindDeclaration(bindings, statement.left);
        bindBodyDeclarations(bindings, statement.body);
        visit(statement.body, suites, [...scopes, { bindings, writes: bodyWrites(statement.body) }], hooks, overrides, true);
        continue;
      }
      const site = valid.get(statement);
      if (!site) {continue;}
      const { call, kind, title, inline: handler, test } = site;
      const name = title?.type === "StringLiteral" ? frameworkMapLabel(title.value) : "Dynamic test title";
      if (kind === "describe") {
        if (suites.length >= suiteDepthLimit || handler.body.type !== "BlockStatement" || handler.async || handler.params.length) {
          reasons.add("A suite uses an unsupported callback or exceeds the nesting limit.");
          continue;
        }
        const scope = { bindings: handlerBindings(handler).bindings, writes: bodyWrites(handler.body) };
        visit(handler.body, [...suites, name], [...scopes, scope], hooks, overrides);
        continue;
      }
      const span = sourceSpan(call);
      if (!span || !call.loc) {continue;}
      testBodies.add(handler);
      declarations.push({
        node: { type: "Playwright test", id: `playwright:${file}:${span.start}:${span.end}`,
          title: suites.length ? `${frameworkMapLabel(suites.join(" › "))} › ${name}` : name,
          file, line: call.loc.start.line, span },
        handler, enclosing: scopes, requestOverride: overrides.request, fixtureOverride: overrides.fixtures, test, hooks,
      });
    }
  }
  const importedSetup = program.body.some(relativeSideEffect);
  if (importedSetup) {reasons.add("An imported setup module could not be verified.");}
  visit(program, [], [], [], importedSetup ? unknownOverrides : noOverrides);
  for (const call of syntax(program, node => !testBodies.has(node))) {
    if ((call.type !== "CallExpression" && call.type !== "OptionalCallExpression") || supported.has(call)) {continue;}
    const callee = bareTarget(call.callee);
    const memberCallee = isMember(callee) ? callee : undefined;
    const suite = memberCallee && describeMember(memberCallee);
    const target = memberCallee ? bareTarget((suite ?? memberCallee).object) : callee;
    const lookalike = !!testReceiver(target, importedTests)
      || target.type === "Identifier" && (memberCallee ? target.name === "test" : /^(?:test|it|describe)$/.test(target.name));
    const name = memberCallee && memberName(memberCallee);
    if (lookalike && (name === "setTimeout" || name === "use" || name === "extend" || suite && name === "configure")) {continue;}
    const wrapper = call.arguments.some(arg => arg.type === "StringLiteral")
      && call.arguments.some(arg => arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression");
    if (lookalike || wrapper) {reasons.add("A wrapper, hook, modifier or nested declaration could not be mapped.");}
  }
  if (!declarations.length && !reasons.size) {reasons.add("No supported literal test declarations.");}
  return { declarations, reasons };
}

type Calls = {
  append: (from: MapNode, to: MapNode) => void;
  prepareFixture: (node: MapNode, handler: SourceCallable, module: SourceBindings, file: string) => void;
  addBodyCalls: (from: MapNode, handler: SourceCallable, module: SourceBindings, file: string,
    context: PlaywrightCallScope,
    fixtures?: ReadonlyMap<string, MapNode>, writes?: FixtureWrites) => Promise<void>;
};

type InvocationScope = { requestOverride: boolean; constructorWrites: readonly ConstructorWrite[] };
export type PlaywrightCallScope = InvocationScope & {
  enclosing: readonly SourceBindings[];
  charge: () => void;
  teardown?: InvocationScope & { from: number };
};
type Effects = { id: number; writes: FixtureWrites; constructorWrite?: ConstructorWrite };
type FixtureBody = { handler: SourceCallable; owner: SourceBindings; names: string[]; effects: Effects; useEnd: number | undefined };

function combinedEffects(effects: readonly Effects[], charge: () => void) {
  const writes: FixtureWrites = new Map();
  const constructorWrites: ConstructorWrite[] = [];
  const keys: number[] = [];
  const constructorKeys: number[] = [];
  for (const effect of effects) {
    charge();
    if (!effect.writes.size && !effect.constructorWrite) {continue;}
    keys.push(effect.id);
    if (effect.constructorWrite) {constructorWrites.push(effect.constructorWrite); constructorKeys.push(effect.id);}
    for (const [name, changes] of effect.writes) {
      let existing = writes.get(name);
      if (!existing) {existing = []; writes.set(name, existing);}
      for (const change of changes) {charge(); existing.push(change);}
    }
  }
  return { writes, constructorWrites, key: keys.join("."), constructorKey: constructorKeys.join(".") };
}

export function playwrightCallAnalysis(calls: Calls, load: (file: string) => Promise<SourceBindings | undefined>, charge: () => void) {
  const registries = new WeakMap<TestInstance, ReturnType<typeof fixtureRegistry>>();
  const bodies = new WeakMap<Fixture, FixtureBody | undefined>();
  const effects = new WeakMap<SourceCallable, Effects>();
  const setup = new WeakMap<TestInstance, WeakMap<MapNode, Map<string, MapNode>>>();
  let variant = 0;
  let effectId = 0;
  const gap = (node: MapNode) => {node.callGaps = { unclassifiedCalls: 0, skippedBodies: 0, uninspectedBodies: 1 };};

  function inspect(handler: SourceCallable, owner: SourceBindings, file: string, enclosing?: readonly SourceBindings[]) {
    let known = effects.get(handler);
    if (!known) {
      const writes: FixtureWrites = new Map();
      const local = inspectConsumerWrites(writes, handler, undefined, true);
      const constructor = constructorWrite(local, owner, file, enclosing);
      known = { id: ++effectId, writes, ...(constructor && { constructorWrite: constructor }) };
      effects.set(handler, known);
    }
    return known;
  }

  async function fixtureBody(fixture: Fixture) {
    if (!bodies.has(fixture)) {
      const handler = callable(fixture.body);
      const owner = handler && await load(fixture.node.file);
      const names = handler ? fixtureNames(handler) : [];
      const body = handler && owner && !names.includes(fixture.name ?? "")
        ? { handler, owner, names, effects: inspect(handler, owner, fixture.node.file),
          useEnd: fixtureUse(handler, handlerBindings(handler, "fixture").bindings)?.end ?? undefined } : undefined;
      bodies.set(fixture, body);
    }
    return bodies.get(fixture);
  }

  return async ({ node, test, handler, hooks, enclosing, requestOverride, fixtureOverride }: Declaration, owner: SourceBindings, reasons: Set<string>,
    signal: AbortSignal) => {
    let registry = registries.get(test);
    if (!registry) {
      const chain = lineage(test) ?? [];
      inheritAutoFixtures(new Set(chain));
      registry = fixtureRegistry(chain, charge);
      registries.set(test, registry);
    }
    const overridesFixtures = requestOverride || fixtureOverride || !test.known;
    if (!test.known) {reasons.add("A fixture extension could not be verified.");}
    if (registry.has("request")) {reasons.add("A request fixture override could not be verified.");}
    let cache = setup.get(test);
    if (!cache) {cache = new WeakMap(); setup.set(test, cache);}
    function attach(cache: WeakMap<MapNode, Map<string, MapNode>>, original: MapNode, key: string, span = original.span) {
      let variants = cache.get(original);
      if (!variants) {variants = new Map(); cache.set(original, variants);}
      const previous = variants.get(key);
      const site = previous ?? { ...original, id: `${original.id}:view:${++variant}`, ...(span && { span }) };
      calls.append(node, site);
      if (!previous) {variants.set(key, site);}
      return { site, fresh: !previous };
    }
    const early = new Set(fixtureNames(handler));
    const late = new Set<string>();
    for (const hook of hooks) {for (const name of fixtureNames(hook.handler)) {(hook.teardown ? late : early).add(name);}}
    for (const [name, fixture] of registry) {charge(); if (fixture.auto) {early.add(name);}}
    const needed = new Map<string, { fixture: Fixture; body: FixtureBody | undefined; late: boolean }>();
    const fixtureEffects: Effects[] = [];
    let unreadFixture = false;
    if (!overridesFixtures) {
      for (const names of [early, late]) {
        for (const name of names) {
          signal.throwIfAborted();
          charge();
          const fixture = registry.get(name);
          if (!fixture || fixture.value || needed.has(name)) {continue;}
          const body = await fixtureBody(fixture);
          needed.set(name, { fixture, body, late: names === late });
          if (!body) {unreadFixture = true; continue;}
          for (const dependency of body.names) {names.add(dependency);}
          fixtureEffects.push(body.effects);
        }
      }
    }
    const requestUnknown = requestOverride || !test.known || registry.has("request") || unreadFixture;
    const forBody = ({ writes, constructorWrites }: ReturnType<typeof combinedEffects>, enclosing: readonly SourceBindings[] = []) =>
      ({ enclosing, charge, requestOverride: requestUnknown || writes.has("request"), constructorWrites });
    const before = [...fixtureEffects];
    const after: Effects[] = [];
    for (const hook of hooks) {(hook.teardown ? after : before).push(inspect(hook.handler, owner, node.file, hook.enclosing));}
    const beforeScope = combinedEffects(before, charge);
    const testEffects = [...before, inspect(handler, owner, node.file, enclosing)];
    const testScope = combinedEffects(testEffects, charge);
    const afterScope = combinedEffects([...testEffects, ...after], charge);
    const fixtureTeardown = forBody(afterScope);
    const active = new Map<string, MapNode>();
    for (const [name, { fixture, body, late }] of needed) {
      signal.throwIfAborted();
      const setupScope = late ? afterScope : beforeScope;
      const fixtureSetup = forBody(setupScope);
      const fixtureKey = `${fixtureSetup.requestOverride}:${setupScope.constructorKey}/${fixtureTeardown.requestOverride}:${afterScope.constructorKey}`;
      const span = fixture.property && (fixture.property.type === "ObjectProperty" || fixture.property.type === "ObjectMethod")
        ? sourceSpan(fixture.property.key) : undefined;
      const { site, fresh } = attach(cache, fixture.node, fixtureKey, span);
      if (body && !unreadFixture) {active.set(name, site);}
      if (!body) {gap(site); reasons.add("A fixture body could not be verified.");}
      else if (fresh) {
        calls.prepareFixture(site, body.handler, body.owner, site.file);
        // A lazy fixture can start after a before hook. Its continuation can run after the case and after hooks.
        const context = body.useEnd === undefined ? fixtureTeardown
          : { ...fixtureSetup, teardown: { ...fixtureTeardown, from: body.useEnd } };
        await calls.addBodyCalls(site, body.handler, body.owner, site.file, context);
      }
    }
    for (const hook of hooks) {
      signal.throwIfAborted();
      const scope = hook.teardown ? afterScope : beforeScope;
      const key = `${overridesFixtures}:${requestUnknown}:${scope.key}`;
      const { site, fresh } = attach(cache, hook.node, key);
      if (fresh) {await calls.addBodyCalls(site, hook.handler, owner, node.file, forBody(scope, hook.enclosing), active, scope.writes);}
    }
    await calls.addBodyCalls(node, handler, owner, node.file, forBody(testScope, enclosing), active, testScope.writes);
  };
}
