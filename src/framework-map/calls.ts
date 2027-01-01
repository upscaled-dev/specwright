import { setImmediate as yieldToHost } from "node:timers/promises";
import type { ParserOptions } from "@babel/parser";
import type * as t from "@babel/types";
import type { ParsedStepDef } from "../providers/step-definition-provider";
import type { LivePlaywrightGraph, MapGraph, MapNode } from "../webview/framework-map-protocol";
import { bodyWrites, classBindingWrites, classWrites, constructionMayInvoke, constructorBinding, fixtureNames, handlerBindings, importedClassBinding, inCurrentBody, isInvocation, newReceiver,
  type Bindings, type InlineHandler, type SourceBindings, type SourceCallable, bareTarget, moduleScope, playwrightRequestParameter } from "./bindings";
import { handlerNode, importedHandlerResolver, namedStepHandlers, referenceResolutionLimit, relativeModuleCandidates, relativeModulePath, syntax, type HandlerSpan, type NamedHandler } from "./handlers";
import type { SetupSourceMatches } from "./graph";
import { fixtureWorkBudget, scenarioConsumers } from "./fixture-resolution";
import { constructorReference, constructorWrite, fixtureConstruction, inspectConsumerWrites, stableFixtureReceivers,
  type ConstructorWrite, type FixtureWrites } from "./fixture-receiver";
import { addEdgeOnce, ensureFrameworkGraphRoom, frameworkGraphLimit, frameworkMapLabel } from "./presentation";
import { BDD_PACKAGE, HOOKS, REGISTRATIONS, bddCallName, bindBddFactories, destructuredCalls, factoryDefaultTags, hookOptions, setupRegistrations, member, registration, staticProperty,
  type RegistrationCall } from "./registrations";
import { playwrightCallAnalysis, playwrightDeclarations, playwrightProviderEffects, sourceSpan, type PlaywrightCallScope } from "./playwright-tests";
import { requestNode } from "./requests";
import type { StepRegistration } from "./matching";
import { portablePath } from "./storage";
import { PLAYWRIGHT_PACKAGE, fixtureEntry, fixtureProperties, frameworkSetup, hookSite } from "./setup";

type ModuleExports = ReturnType<typeof namedStepHandlers>["exports"];

interface ModuleSource extends SourceBindings {
  handlers: Map<number, InlineHandler | null>;
  namedHandlers: Pick<ReturnType<typeof namedStepHandlers>, "imports" | "exports">;
  localHandlers: Map<number, NamedHandler>;
  registrations: Map<number, RegistrationCall[]>;
  matchKeywords: boolean;
  configs: t.CallExpression[];
  program: t.Program;
  definitions: ReadonlyMap<t.Node, StepRegistration>;
}

const MAX_CODE_READS = 12_000;
const playwrightDeclarationBatch = 128;
const MAX_PARSED_CHARACTERS = 8 * 1024 * 1024;
// Factory modules have their own allowance so they never displace a step file or page object.
const MAX_FACTORY_CHARACTERS = 1024 * 1024;
export const narrowStepPaths = "Narrow playwrightBddRunner.stepDefinitionPaths for the selected workspace folder.";
export const sharedFactoryReadFailure = "Framework Map could not read a shared step factory.";
const codeInspectionLimit = `Framework Map exceeds the code inspection limit. ${narrowStepPaths}`;
export const parserOptions: ParserOptions = { sourceType: "unambiguous", plugins: ["typescript", "decorators-legacy"], attachComment: false };
const standardDecorators: ParserOptions = { ...parserOptions, plugins: ["typescript", "decorators", "decoratorAutoAccessors"] };

export function inspectModule(
  program: t.Program, source: string, definitions: Map<t.Node, StepRegistration>, { bindings } = moduleScope(program),
): Omit<ModuleSource, "namedHandlers" | "localHandlers"> {
  const handlers: ModuleSource["handlers"] = new Map();
  const registrations: ModuleSource["registrations"] = new Map();
  const keywordOptions: boolean[] = [];
  const configs: t.CallExpression[] = [];
  bindBddFactories(program, bindings);
  for (const node of syntax(program, (item) => item.type !== "BlockStatement" && inCurrentBody(item))) {
    if (node.type !== "CallExpression") {continue;}
    const kind = bddCallName(node, bindings);
    if (kind === "defineBddConfig") {
      const option = node.arguments[0];
      const value = option?.type === "ObjectExpression" ? staticProperty(option, "matchKeywords") : undefined;
      keywordOptions.push(value?.type === "BooleanLiteral" && value.value);
    }
    if (!registration(node, source, bindings)) {continue;}
    const line = node.callee.loc?.start.line;
    const handler = node.arguments.at(-1);
    if (line !== undefined) {
      const inline = node.arguments.length >= 2 && (handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression");
      handlers.set(line, !handlers.has(line) && inline ? handler : null);
    }
  }
  for (const node of syntax(program, () => true)) {
    if (node.type !== "CallExpression") {continue;}
    const kind = bddCallName(node, bindings);
    if (kind === "defineBddConfig" || kind === "defineBddProject") {configs.push(node);}
    const found = registration(node, source, bindings);
    const line = node.callee.loc?.start.line;
    if (!found || line === undefined) {continue;}
    const atLine = registrations.get(line);
    if (atLine) {atLine.push(found);}
    else {registrations.set(line, [found]);}
    definitions.set(node, found.definition);
  }
  return { bindings, writes: bodyWrites(program), handlers, registrations,
    matchKeywords: keywordOptions.length > 0 && keywordOptions.every(Boolean), program, definitions, configs };
}

function verifiedRegistration({ callee }: t.CallExpression, { bindings, writes }: SourceBindings): boolean {
  return callee.type === "Identifier" && (!bindings.has(callee.name) || bindings.get(callee.name)?.kind === "step")
    && !writes.hasName(callee.name);
}

function moduleNamedHandlers(
  program: t.Program, definitions: ReadonlyMap<t.Node, StepRegistration>, module: SourceBindings, setupBodies?: ReadonlyMap<t.Identifier, t.Node>,
) {
  return namedStepHandlers(program, definitions, call => verifiedRegistration(call, module), setupBodies);
}

// A pattern can run a getter. Patterns on a call or construction already count as that call.
function destructuresValue(node: t.Node): boolean {
  switch (node.type) {
    case "VariableDeclarator": return node.id.type === "ObjectPattern" && !!node.init && readsStoredValue(node.init);
    case "AssignmentExpression": return node.left.type === "ObjectPattern" && readsStoredValue(node.right);
    case "ObjectProperty": return node.value.type === "ObjectPattern";
    default: return false;
  }
}

function readsStoredValue(node: t.Node): boolean {
  return !isInvocation(node.type === "AwaitExpression" ? node.argument : node) && node.type !== "MemberExpression";
}

// Reading or writing a plain field of the same class runs no code.
function isPlainField({ object, property, computed }: t.MemberExpression | t.OptionalMemberExpression, declaration: t.ClassDeclaration) {
  return object.type === "ThisExpression" && !computed && property.type === "Identifier" && !declaration.superClass
    && !declaration.body.body.some(item => item.type === "ClassMethod" && (item.kind === "get" || item.kind === "set")
      && (item.computed || item.key.type !== "Identifier" || item.key.name === property.name));
}

const sourceOrder = (a: t.Node, b: t.Node) => (a.start ?? 0) - (b.start ?? 0);

function callSites({ body, params }: SourceCallable | t.ClassMethod) {
  const calls: (t.CallExpression | t.OptionalCallExpression)[] = [];
  const constructors = new Set<t.NewExpression>();
  let unclassifiedCalls = 0;
  let skippedBodies = 0;
  const callees = new Set<t.Node>();
  const reads: (t.MemberExpression | t.OptionalMemberExpression)[] = [];
  for (const root of [...params, body]) {
    for (const node of syntax(root, inCurrentBody)) {
      if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && !callees.has(node)) {reads.push(node);}
      if (destructuresValue(node)) {unclassifiedCalls++;}
      // Parameter expressions run before body bindings are available.
      if (isInvocation(node)) {
        callees.add(node.type === "TaggedTemplateExpression" ? node.tag : node.callee);
        if (root !== body || node.type === "TaggedTemplateExpression") {unclassifiedCalls++;}
        else if (node.type === "NewExpression") {constructors.add(node);}
        else {calls.push(node);}
      }
      if (!inCurrentBody(node)) {skippedBodies++;}
    }
  }
  calls.sort(sourceOrder);
  return { calls, constructors, reads, unclassifiedCalls, skippedBodies };
}

function indexMethods(declaration: t.ClassDeclaration): Map<string, t.ClassMethod | undefined> {
  const methods = new Map<string, t.ClassMethod | undefined>();
  for (const item of declaration.body.body) {
    if (item.type === "TSDeclareMethod" || !("key" in item) || item.static) {continue;}
    if ("computed" in item && item.computed) {return new Map();}
    const name = item.key.type === "Identifier" ? item.key.name : item.key.type === "StringLiteral" ? item.key.value : undefined;
    if (name !== undefined) {
      methods.set(name, !methods.has(name) && item.type === "ClassMethod" && item.kind === "method" ? item : undefined);
    }
  }
  return methods;
}

function methodNode(file: string, className: string | undefined, name: string, method: t.ClassMethod): MapNode | undefined {
  const loc = method.key.loc?.start;
  if (!loc) {return undefined;}
  const title = frameworkMapLabel(`${className}.${name}`);
  return { type: "Method", id: `method:${file}:${loc.line}:${loc.column}`, file, title, line: loc.line };
}

function classNode(file: string, { id }: t.ClassDeclaration): MapNode | undefined {
  const span = id && sourceSpan(id);
  if (!id?.loc || !span) {return undefined;}
  return { type: "Class", id: `class:${file}:${span.start}`, file, title: frameworkMapLabel(id.name), line: id.loc.start.line, span };
}

export function parseProgram(text: string, parse: typeof import("@babel/parser").parse): t.Program {
  try {return parse(text, parserOptions).program;}
  catch {return parse(text, standardDecorators).program;}
}

export function frameworkSourceRegions(
  file: string,
  text: string,
  parse: typeof import("@babel/parser").parse,
  exportedHandlerFilter?: ((site: MapNode) => boolean) | ReadonlySet<string>,
  hookFilter?: ((id: string) => MapNode | undefined) | ReadonlySet<string>,
) {
  const program = parseProgram(text, parse);
  const definitions = new Map<t.Node, StepRegistration>();
  const module = inspectModule(program, text, definitions);
  const { hooks: recognized } = setupRegistrations(file, program, module.bindings);
  const hooks = [];
  const setupBodies = new Map<t.Identifier, t.Node>();
  const fixtures = [];
  for (const node of syntax(program, () => true)) {
    if (node.type !== "CallExpression" || !node.callee.loc) {continue;}
    const target = member(node);
    const argument = target?.name === "extend" && node.arguments[0] ? bareTarget(node.arguments[0]) : undefined;
    if (argument?.type === "ObjectExpression") {
      for (const fixture of fixtureProperties(file, argument)) {
        const body = fixtureEntry(fixture)[0]?.body;
        if (body?.type === "Identifier") {setupBodies.set(body, fixture.property);}
        fixtures.push({ ...fixture, body });
      }
    }
    const callee = node.callee.type === "Identifier" ? node.callee.name
      : target?.object.type === "Identifier" ? `${target.object.name}.${target.name}` : undefined;
    if (!callee) {continue;}
    const { line, column } = node.callee.loc.start;
    const id = `hook:${file}:${line}:${column}`;
    const hook = recognized.get(node);
    const mapped = typeof hookFilter === "function" ? hookFilter(id) : undefined;
    const site = mapped ?? (hook && hookSite(file, hook)?.node)
      ?? (typeof hookFilter !== "function" && hookFilter?.has(callee) ? { id, file, line, type: "Hook" as const, title: callee } : undefined);
    if (!site) {continue;}
    const { body, tags } = hook ?? hookOptions(node);
    if (body?.type === "Identifier") {setupBodies.set(body, node);}
    hooks.push({ node, site, callee, body, tags, defaultTags: hook?.defaultTags });
  }
  hooks.sort((a, b) => (a.node.start ?? 0) - (b.node.start ?? 0));
  fixtures.sort((a, b) => (a.property.start ?? 0) - (b.property.start ?? 0));
  const { declarations, uses, exportedDeclarations, bodies } = moduleNamedHandlers(program, definitions, module, setupBodies);
  const methods = sourceMethods(file, module.bindings);
  // Nested registrations are part of the enclosing region's syntax.
  const methodNodes = new Set<t.Node>(methods.map(({ method }) => method));
  const handlerNodes = new Set<t.Node>();
  for (const handler of uses.values()) {handlerNodes.add(handler.declaration);}
  const exportedHandlers = [];
  if (exportedHandlerFilter) {
    const current = typeof exportedHandlerFilter === "function";
    const candidates = current ? exportedDeclarations : Array.from(exportedHandlerFilter, (name) => declarations.get(name));
    for (const handler of candidates) {
      if (!handler) {continue;}
      const site = handlerNode(file, handler);
      if (current && !exportedHandlerFilter(site)) {continue;}
      const methods = sourceMethods(file, handlerBindings(handler.callable).bindings);
      exportedHandlers.push({ handler, site, methods });
      handlerNodes.add(handler.declaration);
    }
  }
  const steps = [];
  for (const node of syntax(program, (item) => !methodNodes.has(item) && !handlerNodes.has(item) && !definitions.has(item))) {
    if (node.type !== "CallExpression") {continue;}
    const definition = definitions.get(node);
    const handler = node.arguments.at(-1);
    const namedHandler = uses.get(node);
    if (definition && (namedHandler || handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression")) {
      steps.push({ call: node, definition, namedHandler, uniqueAtLine: module.registrations.get(definition.line + 1)?.length === 1 });
    }
  }
  function withHandler<T extends { body: t.Node | undefined }>({ body, ...region }: T) {
    const found = body?.type === "Identifier" ? bodies.get(body) : undefined;
    return { ...region, namedHandler: found && "callable" in found ? found : undefined };
  }
  return { program, methods, steps, declarations, exportedHandlers, fixtures: fixtures.map(withHandler), hooks: hooks.map(withHandler) };
}

function sourceMethods(file: string, bindings: Bindings) {
  const methods = [];
  for (const binding of bindings.values()) {
    if (binding?.kind !== "class" || !binding.declaration.id) {continue;}
    const className = binding.declaration.id.name;
    for (const [name, method] of indexMethods(binding.declaration)) {
      if (!method) {continue;}
      const site = methodNode(file, className, name, method);
      if (site) {methods.push({ name, className, declaration: binding.declaration, method, site });}
    }
  }
  return methods;
}

// Undefined marks an absent candidate. Null marks a candidate that cannot be inspected safely.
type ReadSource = (file: string, required?: "source" | "config") => Promise<string | null | undefined>;

function registeredNames(program: t.Program, text: string, bindings: Bindings): Set<string> {
  const names = new Set<string>();
  for (const node of syntax(program, () => true)) {
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && registration(node, text, bindings)) {
      names.add(node.callee.name);
    }
  }
  return names;
}

export { relativeModuleCandidates, relativeModulePath } from "./handlers";

export function frameworkSourceInspector(read: ReadSource) {
  let parser: Promise<typeof import("@babel/parser")> | undefined;
  const modules = new Map<string, ModuleSource | undefined>();
  const requiredModules = new Set<string>();
  const packageExports = (names: string[]): ModuleExports => new Map(names.map(name => [
    name, { name, line: 1, column: 0, span: { start: 0, end: 0, line: 1, column: 0 } },
  ]));
  const exportsByFile = new Map<string, ModuleExports>([
    [BDD_PACKAGE, packageExports(["createBdd", "test", "mergeTests"])],
    [PLAYWRIGHT_PACKAGE, packageExports(["test", "mergeTests"])],
  ]);
  const starExports = new Set<string>();
  const sources = new Map<string, string | null | undefined>();
  const resolutions = new Map<string, string | undefined>();
  const stepFiles = new Map<string, Set<StepRegistration>>();
  const inspection = { remaining: MAX_PARSED_CHARACTERS };
  const factories = { remaining: MAX_FACTORY_CHARACTERS };
  const reserveParse = (length: number, budget = inspection): boolean => {
    if (length > budget.remaining) {return false;}
    budget.remaining -= length;
    return true;
  };

  const parseSource = async (text: string): Promise<t.Program | undefined> => {
    const { parse } = await (parser ??= import("@babel/parser"));
    try {return parseProgram(text, parse);}
    catch {return undefined;}
  };
  const sourceFor: ReadSource = async (file, required) => {
    if (!portablePath(file)) {return null;}
    if (sources.has(file)) {
      const cached = sources.get(file);
      if (!required || cached !== null) {return cached;}
    } else if (sources.size >= MAX_CODE_READS) {
      if (required) {throw new Error(codeInspectionLimit);}
      return null;
    }
    const text = await read(file, required);
    sources.set(file, text);
    return text;
  };
  const load = async (file: string, required = false, budget = inspection): Promise<ModuleSource | undefined> => {
    const cached = modules.get(file);
    if (required ? requiredModules.has(file) : modules.has(file)) {return cached;}
    const text = await sourceFor(file, required ? "source" : undefined);
    let result: ModuleSource | undefined;
    if (typeof text === "string") {
      let program = cached?.program;
      if (!program) {
        if (!reserveParse(text.length, budget)) {
          if (required) {throw new Error(codeInspectionLimit);}
          return undefined;
        }
        program = await parseSource(text);
      }
      if (program) {
        const scope = moduleScope(program);
        // Exports are published before following imports, which can lead back to this file.
        exportsByFile.set(file, scope.exports);
        if (program.body.some(statement => statement.type === "ExportAllDeclaration" && statement.exportKind !== "type")) {
          starExports.add(file);
        }
        await bindSharedFactories(program, text, scope.bindings, file, required);
        const definitions = new Map<t.Node, StepRegistration>();
        const module = inspectModule(program, text, definitions, scope);
        const { imports, exports, uses } = moduleNamedHandlers(program, definitions, module);
        const localHandlers = new Map<number, NamedHandler>();
        for (const [call, handler] of uses) {
          const line = call.callee.loc?.start.line;
          if (line !== undefined && handler.verified && verifiedRegistration(call, module)) {localHandlers.set(line, handler);}
        }
        result = { ...module, namedHandlers: { imports, exports }, localHandlers };
      }
    }
    if (required) {requiredModules.add(file);}
    modules.set(file, result);
    return result;
  };
  const loadHandler = async (file: string, { start, end, line, column }: HandlerSpan): Promise<InlineHandler | undefined> => {
    const text = sources.get(file);
    if (typeof text !== "string" || !reserveParse(end - start)) {return undefined;}
    const { parseExpression } = await (parser ??= import("@babel/parser"));
    try {
      const handler = parseExpression(text.slice(start, end), {
        ...parserOptions, sourceType: "module", startIndex: start, startLine: line, startColumn: column,
      });
      if (handler.type === "FunctionExpression" || handler.type === "ArrowFunctionExpression") {return handler;}
    } catch {
      // The declaration is still mapped when its call sites cannot be inspected on their own.
    }
    return undefined;
  };
  const resolveFile = async (source: string, from: string, required = false): Promise<string | undefined> => {
    const base = relativeModulePath(source, from);
    if (base === undefined) {return undefined;}
    if (resolutions.has(base)) {return resolutions.get(base);}
    const possible = relativeModuleCandidates(base);
    if (sources.size + possible.filter((file) => !sources.has(file)).length > MAX_CODE_READS) {
      if (required) {throw new Error(codeInspectionLimit);}
      return undefined;
    }
    let resolved: string | undefined;
    for (const file of possible) {
      const text = await sourceFor(file, required ? "source" : undefined);
      if (text === undefined) {continue;}
      if (text === null) {
        if (required) {throw new Error(sharedFactoryReadFailure);}
        return undefined;
      }
      if (resolved) {resolved = undefined; break;}
      resolved = file;
    }
    resolutions.set(base, resolved);
    return resolved;
  };
  const exportResolver = (budget: typeof inspection, required = false, within?: ReadonlySet<string>) => importedHandlerResolver(async (file) => {
    if (within) {return within.has(file) ? exportsByFile.get(file) : undefined;}
    if (!exportsByFile.has(file)) {
      const module = await load(file, required, budget);
      if (!module && required) {throw new Error(sharedFactoryReadFailure);}
    }
    return exportsByFile.get(file);
  }, async (source, from) => {
    if (within) {
      const base = relativeModulePath(source, from);
      if (base === undefined || !relativeModuleCandidates(base).some(file => within.has(file))) {return undefined;}
      const resolved = await resolveFile(source, from);
      return resolved && within.has(resolved) ? resolved : undefined;
    }
    return source === BDD_PACKAGE || source === PLAYWRIGHT_PACKAGE ? source : resolveFile(source, from, required);
  },
  file => starExports.has(file));
  const resolveFactory = exportResolver(factories);
  const resolveRequiredFactory = exportResolver(factories, true);
  const bindSharedFactories = async (program: t.Program, text: string, bindings: Bindings, file: string, required: boolean): Promise<void> => {
    let names: Set<string> | undefined;
    for (const { pattern, call } of destructuredCalls(program)) {
      const { callee } = call;
      const binding = callee.type === "Identifier" ? bindings.get(callee.name) : undefined;
      if (callee.type !== "Identifier" || binding?.kind !== "import") {continue;}
      const properties = pattern.properties.flatMap((property) => (property.type === "ObjectProperty" && property.key.type === "Identifier"
        ? [{ name: property.key.name, local: !property.computed && property.value.type === "Identifier" ? property.value.name : undefined }] : []));
      if (!properties.some(({ name }) => REGISTRATIONS.has(name) || HOOKS.has(name))) {continue;}
      const tags = factoryDefaultTags(call);
      const canSetTags = tags !== undefined && tags !== "";
      const requiredFactory = required && properties.some(({ name, local }) => REGISTRATIONS.has(name) && local !== undefined
        && (canSetTags || name !== local) && (names ??= registeredNames(program, text, bindings)).has(local));
      const resolve = requiredFactory ? resolveRequiredFactory : resolveFactory;
      const found = await resolve(binding, file);
      if (found?.node.file === BDD_PACKAGE && found.node.title === "createBdd") {bindings.set(callee.name, { kind: "import", source: BDD_PACKAGE, name: "createBdd" });}
    }
  };
  const setup = frameworkSetup((file) => load(file, false, factories), resolveFile, resolveFactory);
  let configured = false;
  return {
    async playwrightTests(graph: LivePlaywrightGraph, files: readonly string[], signal: AbortSignal) {
      const resolveExport = exportResolver(inspection);
      const providerBudget = { remaining: MAX_PARSED_CHARACTERS };
      const native = frameworkSetup(load, resolveFile, resolveExport, async (module, provider, fixtures, next, sameExport) => {
        signal.throwIfAborted();
        return !reserveParse(module.program.end ?? 0, providerBudget) || playwrightProviderEffects(module, provider, fixtures, next, sameExport);
      });
      const charge = fixtureWorkBudget();
      const importsIn = (files: ReadonlySet<string>) => exportResolver(inspection, false, files);
      const examine = playwrightCallAnalysis(bodyCallInspector(graph, load, resolveExport, undefined, importsIn), load, charge);
      const rows: { file: string; reason: string }[] = [];
      let total = 0;
      let processed = 0;
      const skip = (file: string, reason: string) => {
        total++;
        if (rows.length < 25) {rows.push({ file, reason });}
      };
      for (const file of files) {
        signal.throwIfAborted();
        const text = await sourceFor(file);
        if (typeof text !== "string") {skip(file, "Source unavailable or scan limit reached."); continue;}
        if (text.length > inspection.remaining && !modules.has(file)) {skip(file, "Code inspection limit reached."); continue;}
        const module = await load(file);
        signal.throwIfAborted();
        if (!module) {skip(file, "Could not parse this file."); continue;}
        const { declarations, reasons } = await playwrightDeclarations(file, module.program, module, native.playwrightTest, signal, charge);
        for (const declaration of declarations) {
          if (processed && processed % playwrightDeclarationBatch === 0) {await yieldToHost();}
          signal.throwIfAborted();
          ensureFrameworkGraphRoom(graph, 1, 0);
          graph.nodes.push(declaration.node);
          await examine(declaration, module, reasons, signal);
          processed++;
        }
        if (reasons.size) {skip(file, [...reasons].join(" "));}
      }
      return { rows, total };
    },
    async registrations(file: string, definitions: readonly ParsedStepDef[]): Promise<StepRegistration[]> {
      const accepted = new Set<StepRegistration>();
      stepFiles.set(file, accepted);
      if (!definitions.length) {return [];}
      const module = await load(file, true);
      if (!module) {throw new Error("Framework Map could not parse a step definition file.");}
      for (const def of definitions) {
        const found = module.registrations.get(def.line + 1)?.filter(({ rawPattern, definition }) =>
          definition.keyword === def.keyword && rawPattern === def.pattern && definition.isRegex === def.isRegex);
        if (found?.length === 1 && found[0]) {accepted.add(found[0].definition);}
      }
      return [...accepted];
    },
    async setupSources(files: readonly string[], find: (pattern: string) => Promise<readonly string[] | undefined>) {
      configured = true;
      return setup.sources(files, stepFiles, async (file) => {
        if (await sourceFor(file, "config") === undefined) {return undefined;}
        const config = await load(file, true);
        if (!config) {throw new Error("Framework Map could not read the root Playwright config.");}
        return config;
      }, find);
    },
    async addCalls(graph: MapGraph, options?: EnrichmentOptions): Promise<boolean> {
      if (!configured) {
        for (const node of graph.nodes) {
          if (node.type === "Step definition" && !stepFiles.has(node.file)) {stepFiles.set(node.file, new Set());}
        }
        await setup.read(stepFiles.keys());
      }
      const resolveExport = exportResolver(inspection);
      const enrich = (target: MapGraph, siblings?: SetupSourceMatches) =>
        enrichGraph(target, load, resolveFile, loadHandler, resolveExport, setup, siblings, options);
      const siblings = await options?.matchSiblingSources?.();
      if (siblings?.ids.length) {
        const focused = { ...graph, nodes: graph.nodes.map(node => ({ ...node })), edges: [...graph.edges] };
        try {
          await enrich(focused, siblings);
          graph.nodes = focused.nodes;
          graph.edges = focused.edges;
          return false;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== frameworkGraphLimit) {throw error;}
          await enrich(graph, { ids: [], incomplete: true });
          return true;
        }
      }
      await enrich(graph, siblings);
      return false;
    },
  };
}

export async function addFrameworkCalls(graph: MapGraph, read: ReadSource): Promise<void> {
  await frameworkSourceInspector(read).addCalls(graph);
}

function recordCallGaps(node: MapNode, unclassifiedCalls: number, skippedBodies: number, uninspectedBodies = 0): void {
  uninspectedBodies += node.callGaps?.uninspectedBodies ?? 0;
  if (unclassifiedCalls || skippedBodies || uninspectedBodies) {
    node.callGaps = { unclassifiedCalls, skippedBodies, uninspectedBodies };
  }
}

type EnrichmentOptions = {
  matchSiblingSources?: (() => Promise<SetupSourceMatches>) | undefined;
  redactRequest?: ((text: string) => string) | undefined;
  skippedFeatures?: ReadonlySet<string>;
  incompleteMatching?: boolean;
};

function staticPlaywrightConstruction(declaration: t.ClassDeclaration): boolean {
  if (declaration.decorators?.length) {return false;}
  return declaration.body.body.every(item => {
    if (item.type === "StaticBlock" || "decorators" in item && item.decorators?.length) {return false;}
    if (item.type !== "ClassMethod" || item.kind !== "constructor") {return true;}
    for (const node of syntax(item.body, inCurrentBody)) {
      if (node.type === "ReturnStatement" && node.argument) {return false;}
    }
    return true;
  });
}

const declarationFile = (file: string) => /\.d\.[cm]?ts$/.test(file);

function bodyCallInspector(
  graph: MapGraph | LivePlaywrightGraph,
  load: (file: string) => Promise<ModuleSource | undefined>,
  resolveExport: ReturnType<typeof importedHandlerResolver>,
  redactRequest?: (text: string) => string,
  importsIn?: (files: ReadonlySet<string>) => ReturnType<typeof importedHandlerResolver>,
) {
  const playwright = graph.scope === "playwright";
  const classes = new WeakMap<t.ClassDeclaration, {
    methods: ReturnType<typeof indexMethods>; writes: ReturnType<typeof classWrites>; constructionMayInvoke: boolean;
    staticConstruction: boolean; requestParameter: number;
  }>();
  const ids = new Set(graph.nodes.map((node) => node.id));
  const links = new Map<string, Set<string>>();
  for (const edge of graph.edges) {addEdgeOnce(links, edge.from, edge.to);}
  const inspectedMethods = new Set<string>();
  const methodBodies = new WeakMap<t.ClassMethod, { sites: ReturnType<typeof callSites>; requests: { node: MapNode; call: t.CallExpression }[] }>();
  const append = (from: MapNode, node: MapNode): void => {
    if (!addEdgeOnce(links, from.id, node.id)) {return;}
    const fresh = !ids.has(node.id);
    ensureFrameworkGraphRoom(graph, fresh ? 1 : 0, 1);
    if (fresh) {graph.nodes.push(node); ids.add(node.id);}
    graph.edges.push({ from: from.id, to: node.id });
  };
  type ClassWriteScope = {
    files: ReadonlySet<string>;
    charge: () => void;
    resolve?: ReturnType<typeof importedHandlerResolver> | undefined;
  };
  async function localClass(binding: ReturnType<typeof importedClassBinding>, file: string, method?: string,
    resolve = resolveExport, writeScope?: ClassWriteScope,
  ) {
    let remaining = 32;
    while (binding?.kind === "import") {
      if (remaining === 0) {return { binding: referenceResolutionLimit, file };}
      const imported = writeScope ? await resolve.bounded(binding, file) : await resolve(binding, file);
      if (imported && "kind" in imported) {return { binding: imported, file };}
      if (!imported || imported.node.file === PLAYWRIGHT_PACKAGE || imported.node.file === BDD_PACKAGE) {return { binding: null, file };}
      const { route } = imported;
      remaining -= route.length;
      if (remaining < 0) {return { binding: referenceResolutionLimit, file };}
      if (playwright && route.some(site => declarationFile(site.file))) {return { binding: null, file };}
      ({ file } = imported.node);
      const owner = await load(file);
      const local = owner && importedClassBinding(owner, imported.name, method);
      if (local?.kind === "class" && local.declaration.start === imported.span.start) {return { binding: local, file, route };}
      if (!writeScope || !owner || local?.kind !== "alias" || !route.every(site => writeScope.files.has(site.file))) {
        return { binding: null, file };
      }
      // Alias exports can identify a write within the verified construction chain.
      const within = writeScope.resolve ??= chainResolver(writeScope.files);
      if (!within) {return { binding: null, file };}
      writeScope.charge();
      const reference = constructorReference(imported.name, owner, owner);
      if (reference?.kind === "limit") {return { binding: reference, file };}
      binding = reference;
      resolve = within;
      method = undefined;
    }
    return { binding, file };
  }
  async function constructorWrittenByConsumer(declaration: t.ClassDeclaration, method: string,
    file: string, local: SourceBindings, module: SourceBindings, writeScope?: ClassWriteScope,
  ): Promise<boolean> {
    for (const scope of [local, module]) {
      for (const name of scope.writes.constructorWrites(method)) {
        const reference = constructorReference(name, scope, module);
        if (reference?.kind === "limit" && writeScope) {return true;}
        if (reference?.kind !== "class" && reference?.kind !== "import") {continue;}
        const { binding } = await localClass(reference, file, method, resolveExport, writeScope);
        if (binding?.kind === "limit" || binding?.kind === "class" && binding.declaration === declaration) {return true;}
      }
    }
    return false;
  }
  const writesByConsumer = new WeakMap<ConstructorWrite, Set<t.ClassDeclaration>>();
  async function consumerClassWrites(writer: ConstructorWrite, charge: () => void): Promise<Set<t.ClassDeclaration>> {
    let declarations = writesByConsumer.get(writer);
    if (declarations) {return declarations;}
    declarations = new Set();
    const { local, owner, enclosing, file } = writer;
    for (const name of local.writes.constructorWrites()) {
      charge();
      const declaredHere = local.bindings.has(name);
      if (!local.writes.hasName(name) || !declaredHere && enclosing.some(scope => scope.bindings.has(name))) {continue;}
      const reference = (declaredHere ? local : owner).bindings.get(name);
      if (!reference) {continue;}
      const { binding } = await localClass(reference, file);
      if (binding?.kind === "class") {declarations.add(binding.declaration);}
    }
    writesByConsumer.set(writer, declarations);
    return declarations;
  }
  type SourceScope = { program: t.Node; bindings: Bindings };
  type ConstructorProof = { declaration: t.ClassDeclaration; file: string; files: readonly string[]; local?: SourceScope };
  const writesByBody = new WeakMap<t.Node, ReturnType<typeof classBindingWrites>>();
  function constructorWritesIn(body: t.Node, bindings: Bindings) {
    let writes = writesByBody.get(body);
    if (!writes) {writesByBody.set(body, writes = classBindingWrites(body, bindings));}
    return writes;
  }
  const resolversByChain = new Map<string, ReturnType<typeof importedHandlerResolver>>();
  function chainResolver(files: ReadonlySet<string>) {
    const chain = [...files].sort().join("\0");
    const resolve = resolversByChain.get(chain) ?? importsIn?.(files);
    if (resolve) {resolversByChain.set(chain, resolve);}
    return resolve;
  }
  async function methodWrittenInChain(proof: ConstructorProof, method: string, writeScope: ClassWriteScope): Promise<boolean> {
    const { files, charge } = writeScope;

    async function writesMethod(file: string, source: SourceScope): Promise<boolean> {
      const writes = constructorWritesIn(source.program, source.bindings);
      const scope = { bindings: source.bindings, writes };
      for (const name of writes.constructorWrites()) {
        charge();
        if (!writes.hasConstructorWrite(name, method)) {continue;}
        const reference = constructorReference(name, scope, scope);
        if (reference?.kind === "limit") {return true;}
        if (reference?.kind !== "class" && reference?.kind !== "import") {continue;}
        if (reference.kind === "import" && !(writeScope.resolve ??= chainResolver(files))) {continue;}
        const { binding } = await localClass(reference, file, undefined, writeScope.resolve, writeScope);
        if (binding?.kind === "limit" || binding?.kind === "class" && binding.declaration === proof.declaration) {return true;}
      }
      return false;
    }

    if (proof.local && await writesMethod(proof.file, proof.local)) {return true;}
    for (const file of files) {
      charge();
      const source = await load(file);
      if (source && await writesMethod(file, source)) {return true;}
    }
    return false;
  }
  function classInfo(declaration: t.ClassDeclaration) {
    let info = classes.get(declaration);
    if (!info) {
      const mayInvoke = constructionMayInvoke(declaration);
      info = { methods: indexMethods(declaration), writes: classWrites(declaration), constructionMayInvoke: mayInvoke,
        staticConstruction: !mayInvoke && staticPlaywrightConstruction(declaration),
        requestParameter: playwrightRequestParameter(declaration) };
      classes.set(declaration, info);
    }
    return info;
  }
  function methodBody(file: string, method: t.ClassMethod, writes: ReturnType<typeof classWrites>) {
    let body = methodBodies.get(method);
    if (!body) {
      const sites = callSites(method);
      const requests = sites.calls.flatMap(call => {
        if (call.type !== "CallExpression") {return [];}
        const target = member(call);
        const node = target && requestNode(file, call, target, undefined, writes, redactRequest);
        return node ? [{ node, call }] : [];
      });
      methodBodies.set(method, body = { sites, requests });
    }
    return body;
  }
  const constructed = new Map<MapNode, NonNullable<ReturnType<typeof fixtureConstruction>> & {
    local: SourceBindings; module: SourceBindings; file: string; verified?: ConstructorProof;
  }>();
  const prepareFixture = (node: MapNode, handler: SourceCallable, module: SourceBindings, file: string) => {
    const local = { bindings: handlerBindings(handler, "fixture").bindings, writes: bodyWrites(handler.body) };
    const construction = fixtureConstruction(handler, local);
    if (construction) {constructed.set(node, { ...construction, local, module, file });}
  };
  const addBodyCalls = async (from: MapNode, handler: SourceCallable, module: SourceBindings, bodyFile = from.file,
    plain?: PlaywrightCallScope,
    fixtureBindings?: ReadonlyMap<string, MapNode>,
    consumerWrites?: FixtureWrites, constructorWrites?: readonly ConstructorWrite[],
  ): Promise<void> => {
    const construction = constructed.get(from);
    const local = construction?.local ?? {
      bindings: handlerBindings(handler, from.type === "Fixture" ? "fixture" : fixtureBindings ? "bdd consumer" : undefined).bindings,
      writes: bodyWrites(handler.body),
    };
    const { bindings } = local;
    const { calls, constructors, reads, unclassifiedCalls, skippedBodies } = callSites(handler);
    const receivers = fixtureBindings && stableFixtureReceivers(handler, local, calls);
    const requestAffected = (method: string) => consumerWrites?.get("request")?.some(change =>
      change.escaped || change.writes.hasMember(change.alias, method));
    const receiverScope = plain ? {
      bindings: {
        has: (name: string) => module.bindings.has(name),
        get: (name: string) => {
          const binding = module.bindings.get(name);
          // An outer const instance resolves its constructor where it was created, outside this test.
          return binding?.kind === "instance" || plain.enclosing.some(scope => scope.bindings.has(name)) ? null : binding;
        },
      },
      writes: {
        hasMember: (name: string, member: string) => module.writes.hasMember(name, member)
          || plain.enclosing.some(scope => scope.writes.hasMember(name, member)),
        hasConstructorWrite: (name: string, method?: string) => module.writes.hasConstructorWrite(name, method)
          || plain.enclosing.some(scope => scope.writes.hasConstructorWrite(name, method)),
      },
    } : module;
    const requestSite = (request: MapNode, call: t.CallExpression) => {
      const span = playwright && sourceSpan(call.callee);
      return span ? { ...request, span } : request;
    };
    const invocationScope = (call: t.Node) => (
      plain?.teardown && (call.start ?? Infinity) >= plain.teardown.from ? plain.teardown : plain
    );
    async function verifyConstruction(initializer: t.NewExpression): Promise<ConstructorProof | undefined> {
      if (!plain || initializer.callee.type !== "Identifier") {return undefined;}
      plain.charge();
      const name = initializer.callee.name;
      const reference = constructorBinding(name, undefined, local, receiverScope);
      const { binding, file, route } = await localClass(reference, bodyFile);
      if (binding?.kind !== "class" || declarationFile(file)) {return undefined;}
      const { declaration } = binding;
      if (!declaration.id || declaration.declare || declaration.decorators?.length) {return undefined;}
      const localClassBinding = local.bindings.get(name) === binding;
      if (localClassBinding && sourceOrder(declaration, initializer) > 0) {return undefined;}
      const owner = localClassBinding ? { program: handler.body, bindings: local.bindings } : await load(file);
      if (!owner) {return undefined;}
      const declaredName = declaration.id.name;
      const writes = constructorWritesIn(owner.program, owner.bindings);
      if (writes.hasConstructorWrite(declaredName)) {return undefined;}
      for (const writer of invocationScope(initializer)?.constructorWrites ?? []) {
        plain.charge();
        if ((await consumerClassWrites(writer, plain.charge)).has(declaration)) {return undefined;}
      }
      const proof = { declaration, file, files: [bodyFile, ...(route?.map(site => site.file) ?? [])],
        ...(localClassBinding && { local: owner }) };
      if (construction?.initializer === initializer) {construction.verified = proof;}
      return proof;
    }
    const proofs = new Map<t.NewExpression, ReturnType<typeof verifyConstruction>>();
    function provenConstruction(initializer: t.NewExpression) {
      const proof = proofs.get(initializer) ?? verifyConstruction(initializer);
      proofs.set(initializer, proof);
      return proof;
    }
    let resolved = 0;
    const invocations = plain && constructors.size ? [...calls, ...constructors].sort(sourceOrder) : calls;
    for (const call of invocations) {
      if (call.type === "NewExpression") {
        const source = await provenConstruction(call);
        if (!source) {continue;}
        if (classInfo(source.declaration).staticConstruction) {constructors.delete(call);}
        const node = classNode(source.file, source.declaration);
        if (node) {append(from, node);}
        continue;
      }
      if (call.type !== "CallExpression") {continue;}
      if (call.callee.type === "Identifier" && bindings.get(call.callee.name)?.kind === "fixture use"
        && !local.writes.hasName(call.callee.name)) {
        resolved++;
        if (plain) {continue;}
        for (const arg of call.arguments) {
          if (arg.type !== "NewExpression" || arg.callee.type !== "Identifier") {continue;}
          const name = arg.callee.name;
          const owner = bindings.has(name) ? local : module;
          const { binding } = await localClass(importedClassBinding(owner, name, "constructor"), bodyFile, "constructor");
          if (binding?.kind === "class" && !constructionMayInvoke(binding.declaration)) {constructors.delete(arg);}
        }
        continue;
      }
      const target = member(call);
      if (!target) {continue;}
      const scope = invocationScope(call);
      const request = !scope?.requestOverride && !requestAffected(target.name) && requestNode(bodyFile, call, target, local, undefined, redactRequest);
      if (request) {append(from, requestSite(request, call)); resolved++; continue;}
      const alias = target.object.type === "Identifier" && receivers?.has(target.object.name) ? bindings.get(target.object.name) : undefined;
      const fixture = alias?.kind === "fixture" && fixtureBindings?.get(alias.name);
      const provided = fixture && constructed.get(fixture);
      if (provided && alias?.kind === "fixture" && consumerWrites?.get(alias.name)?.some(change =>
        (!change.fixture || change.fixture === fixture) && (change.escaped || change.writes.hasMember(change.alias, target.name)
          || change.writes.hasMember(change.alias, "request") || change.writes.hasWrites(`${change.alias}.request`)))) {continue;}
      const receiver = provided ? {
        initializer: provided.initializer, binding: constructorBinding(provided.constructor, target.name, provided.local, provided.module),
      } : newReceiver(target.object, target.name, local, receiverScope, call);
      if (!receiver) {continue;}
      let writeScope: ClassWriteScope | undefined;
      if (plain) {
        const proof = provided ? provided.verified : await provenConstruction(receiver.initializer);
        if (!proof) {continue;}
        writeScope = { files: new Set([...proof.files, bodyFile]), charge: plain.charge };
        if (await methodWrittenInChain(proof, target.name, writeScope)) {continue;}
      }
      const { binding, file } = await localClass(receiver.binding, provided ? provided.file : bodyFile, target.name);
      if (binding?.kind !== "class") {continue;}
      const { declaration } = binding;
      if (provided && await constructorWrittenByConsumer(declaration, target.name, bodyFile, local, module, writeScope)) {continue;}
      let replaced = false;
      for (const writer of scope?.constructorWrites ?? constructorWrites ?? []) {
        if (await constructorWrittenByConsumer(declaration, target.name, writer.file, writer.local, writer.owner, writeScope)) {replaced = true; break;}
      }
      if (replaced) {continue;}
      const info = classInfo(declaration);
      if (((playwright || provided) && !info.staticConstruction) || info.writes.hasMember("this", target.name)) {continue;}
      const method = info.methods.get(target.name);
      const node = method && methodNode(file, declaration.id?.name, target.name, method);
      if (!method || !node) {continue;}
      const requestArg = receiver.initializer.arguments[info.requestParameter];
      const suppliedBy = provided ? provided.local : local;
      const hasRequest = !scope?.requestOverride && requestArg?.type === "Identifier" && suppliedBy.bindings.get(requestArg.name)?.kind === "request"
        && !suppliedBy.writes.hasWrites(requestArg.name)
        && !receiver.initializer.arguments.slice(0, info.requestParameter).some(arg => arg.type === "SpreadElement")
        && (target.object.type !== "Identifier" || !local.writes.hasMember(target.object.name, "request")
          && !local.writes.hasWrites(`${target.object.name}.request`));
      // BDD method edges share their requests across callers. Prove the argument before joining that path.
      if (!playwright && (provided && !hasRequest || consumerWrites?.has("request"))) {
        const { requests } = methodBody(file, method, info.writes);
        if (provided && !hasRequest && requests.length || requests.some(({ call }) => requestAffected(member(call)?.name ?? ""))) {continue;}
      }
      if (playwright) {
        const span = sourceSpan(method.key);
        if (span) {node.span = span;}
      }
      append(from, node);
      if (!playwright) {
        if (info.constructionMayInvoke) {constructors.add(receiver.initializer);}
        else {constructors.delete(receiver.initializer);}
      }
      resolved++;
      let firstProof = false;
      if (graph.scope === "playwright" && hasRequest) {
        const callers = graph.requestCallers.get(node.id);
        if (callers) {callers.add(from.id);}
        else {
          graph.requestCallers.set(node.id, new Set([from.id]));
          firstProof = true;
        }
      }
      const firstInspection = !inspectedMethods.has(node.id);
      if (!firstInspection && !firstProof) {continue;}
      inspectedMethods.add(node.id);
      const { sites, requests } = methodBody(file, method, info.writes);
      if (!playwright || firstProof) {
        for (const { node: request, call } of requests) {append(node, requestSite(request, call));}
      }
      if (!firstInspection) {continue;}
      const reads = sites.reads.filter((read) => !isPlainField(read, declaration)).length;
      // Count live requests as gaps until a selected test supplies the request fixture.
      recordCallGaps(node, sites.unclassifiedCalls + reads + sites.constructors.size + sites.calls.length - (playwright ? 0 : requests.length),
        sites.skippedBodies);
    }
    recordCallGaps(from, unclassifiedCalls + reads.length + constructors.size + calls.length - resolved, skippedBodies);
  };

  return { append, addBodyCalls, prepareFixture };
}

type Body = { body: SourceCallable; owner: SourceBindings; file: string };
type WriteEffect = { writes: FixtureWrites; constructorWrite?: ConstructorWrite };

function bddWriteScopes(graph: MapGraph, consumers: ReadonlyMap<MapNode, Body>, verified: ReadonlyMap<MapNode, ReadonlyMap<string, MapNode>>,
  fixtureLinks: readonly { from: MapNode; to: MapNode }[]) {
  const effects = new Map<MapNode, WriteEffect>();
  for (const [node, { body, owner, file }] of consumers) {
    const writes: FixtureWrites = new Map();
    const local = inspectConsumerWrites(writes, body, verified.get(node), true);
    const constructor = constructorWrite(local, owner, file);
    if (writes.size || constructor) {effects.set(node, { writes, ...(constructor && { constructorWrite: constructor }) });}
  }
  const contexts = new Map<MapNode, Set<WriteEffect>>();
  const charge = fixtureWorkBudget();
  if (effects.size) {
    for (const sources of scenarioConsumers(graph, charge, fixtureLinks)) {
      const writers = [...sources].flatMap(source => effects.get(source) ?? []);
      if (!writers.length) {continue;}
      for (const source of sources) {
        if (source.type !== "Fixture" && !consumers.has(source)) {continue;}
        let writersForSource = contexts.get(source);
        if (!writersForSource) {writersForSource = new Set(); contexts.set(source, writersForSource);}
        for (const writer of writers) {charge(); writersForSource.add(writer);}
      }
    }
  }
  return (node: MapNode) => {
    const writes: FixtureWrites = new Map();
    const constructors: ConstructorWrite[] = [];
    for (const effect of contexts.get(node) ?? []) {
      if (effect.constructorWrite) {constructors.push(effect.constructorWrite);}
      for (const [name, changes] of effect.writes) {
        let entries = writes.get(name);
        if (!entries) {entries = []; writes.set(name, entries);}
        for (const change of changes) {charge(); entries.push(change);}
      }
    }
    return { writes, constructors };
  };
}

async function enrichGraph(
  graph: MapGraph,
  load: (file: string) => Promise<ModuleSource | undefined>,
  resolveFile: (source: string, from: string) => Promise<string | undefined>,
  loadHandler: (file: string, span: HandlerSpan) => Promise<InlineHandler | undefined>,
  resolveExport: ReturnType<typeof importedHandlerResolver>,
  setup: ReturnType<typeof frameworkSetup>,
  siblings?: SetupSourceMatches,
  { redactRequest, skippedFeatures, incompleteMatching }: EnrichmentOptions = {},
): Promise<void> {
  const definitions = graph.nodes.filter((node) => node.type === "Step definition");
  const resolveHandler = importedHandlerResolver(async (file) => (await load(file))?.namedHandlers.exports, resolveFile);
  const { append, addBodyCalls, prepareFixture } = bodyCallInspector(graph, load, resolveExport, redactRequest);
  const inspectedHandlers = new Set<string>();
  const consumers = new Map<MapNode, Body>();
  const fixtures = new Map<MapNode, Body>();
  const schedule = (node: MapNode, file: string, body: SourceCallable, owner: SourceBindings) => {
    consumers.set(node, { body, owner, file });
  };
  const setupCalls = await setup.attach(graph, append, (site, module) => namedStepHandlers(
    module.program, module.definitions, call => verifiedRegistration(call, module), site).bodies, (node, file, body, owner) => {
    if (body && owner && node.type === "Fixture") {
      prepareFixture(node, body, owner, file);
      fixtures.set(node, { body, owner, file });
    }
    else if (body && owner) {schedule(node, file, body, owner);}
    else {recordCallGaps(node, 0, 0, 1);}
  }, async (binding, from) => {
    const imported = await resolveHandler(binding, from);
    const owner = imported && await load(imported.node.file);
    const body = owner && await loadHandler(imported.node.file, imported.span);
    return owner && body ? { owner, body, file: imported.node.file } : undefined;
  }, { siblings, skippedFeatures, incompleteMatching });

  for (const definition of definitions) {
    const module = await load(definition.file);
    if (module?.registrations.get(definition.line)?.length !== 1) {
      recordCallGaps(definition, 0, 0, 1);
      continue;
    }
    const local = module.localHandlers.get(definition.line);
    if (local) {
      const node = handlerNode(definition.file, local);
      append(definition, node);
      if (!inspectedHandlers.has(node.id)) {
        inspectedHandlers.add(node.id);
        schedule(node, node.file, local.callable, module);
      }
      continue;
    }
    const imported = module.namedHandlers.imports.get(definition.line);
    if (imported) {
      const found = await resolveHandler(imported, definition.file);
      if (!found) {
        recordCallGaps(definition, 0, 0, 1);
        continue;
      }
      const { node, span } = found;
      append(definition, node);
      if (!inspectedHandlers.has(node.id)) {
        inspectedHandlers.add(node.id);
        const owner = await load(node.file);
        const handler = owner && await loadHandler(node.file, span);
        if (owner && handler) {schedule(node, node.file, handler, owner);}
        else {recordCallGaps(node, 0, 0, 1);}
      }
      continue;
    }
    const handler = module.handlers.get(definition.line);
    if (handler) {schedule(definition, definition.file, handler, module);}
    else {recordCallGaps(definition, 0, 0, 1);}
  }
  for (const [node, { body }] of consumers) {setupCalls.request(node, fixtureNames(body));}
  const { verified, links, attach } = await setupCalls.resolve();
  const writeScope = bddWriteScopes(graph, consumers, verified, links);
  for (const [node, { body, owner, file }] of consumers) {
    const { writes, constructors } = writeScope(node);
    await addBodyCalls(node, body, owner, file, undefined, verified.get(node), writes, constructors);
  }
  attach();
  for (const [node, { body, owner, file }] of fixtures) {
    const { writes, constructors } = writeScope(node);
    await addBodyCalls(node, body, owner, file, undefined, undefined, writes, constructors);
  }
}
