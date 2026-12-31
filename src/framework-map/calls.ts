import type { ParserOptions } from "@babel/parser";
import type * as t from "@babel/types";
import type { ParsedStepDef } from "../providers/step-definition-provider";
import type { LivePlaywrightGraph, MapGraph, MapNode } from "../webview/framework-map-protocol";
import { bodyWrites, classWrites, constructionMayInvoke, handlerBindings, importedClassBinding, inCurrentBody, isInvocation, newReceiver,
  type Bindings, type InlineHandler, type SourceBindings, type SourceCallable, bareTarget, moduleScope, playwrightRequestParameter } from "./bindings";
import { handlerNode, importedHandlerResolver, namedStepHandlers, relativeModuleCandidates, relativeModulePath, syntax, type HandlerSpan, type NamedHandler } from "./handlers";
import { addEdgeOnce, ensureFrameworkGraphRoom, frameworkMapLabel } from "./presentation";
import { BDD_PACKAGE, HOOKS, REGISTRATIONS, bddCallName, bindBddFactories, destructuredCalls, factoryDefaultTags, hookOptions, setupRegistrations, member, registration, staticProperty,
  type RegistrationCall } from "./registrations";
import { playwrightDeclarations, sourceSpan } from "./playwright-tests";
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
        if (node.type === "NewExpression") {constructors.add(node);}
        else if (root !== body || node.type === "TaggedTemplateExpression") {unclassifiedCalls++;}
        else {calls.push(node);}
      }
      if (!inCurrentBody(node)) {skippedBodies++;}
    }
  }
  calls.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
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
  const stepFiles = new Set<string>();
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
  const exportResolver = (budget: typeof inspection, required = false) => importedHandlerResolver(async (file) => {
    if (!exportsByFile.has(file)) {
      const module = await load(file, required, budget);
      if (!module && required) {throw new Error(sharedFactoryReadFailure);}
    }
    return exportsByFile.get(file);
  }, async (source, from) => (source === BDD_PACKAGE || source === PLAYWRIGHT_PACKAGE ? source : resolveFile(source, from, required)),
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
      const calls = bodyCallInspector(graph, load, exportResolver(inspection));
      const rows: { file: string; reason: string }[] = [];
      let total = 0;
      const skip = (file: string, reason: string) => {
        total++;
        if (rows.length < 25) {rows.push({ file, reason });}
      };
      for (const file of files) {
        signal.throwIfAborted();
        const text = await sourceFor(file);
        if (typeof text !== "string") {skip(file, "Source unavailable or scan limit reached."); continue;}
        if (!reserveParse(text.length)) {skip(file, "Code inspection limit reached."); continue;}
        const program = await parseSource(text);
        signal.throwIfAborted();
        if (!program) {skip(file, "Could not parse this file."); continue;}
        const { declarations, reasons, module } = playwrightDeclarations(file, program);
        if (reasons.length) {skip(file, reasons.join(" "));}
        for (const { node, handler, enclosing, requestOverride } of declarations) {
          signal.throwIfAborted();
          ensureFrameworkGraphRoom(graph, 1, 0);
          graph.nodes.push(node);
          await calls.addBodyCalls(node, handler, module, file, { enclosing, requestOverride });
        }
      }
      return { rows, total };
    },
    async registrations(file: string, definitions: readonly ParsedStepDef[]): Promise<StepRegistration[]> {
      stepFiles.add(file);
      if (!definitions.length) {return [];}
      const module = await load(file, true);
      if (!module) {throw new Error("Framework Map could not parse a step definition file.");}
      return definitions.flatMap((def) => {
        const found = module.registrations.get(def.line + 1)?.filter(({ rawPattern, definition }) =>
          definition.keyword === def.keyword && rawPattern === def.pattern && definition.isRegex === def.isRegex);
        return found?.length === 1 && found[0] ? [found[0].definition] : [];
      });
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
          if (node.type === "Step definition") {stepFiles.add(node.file);}
        }
        await setup.read(stepFiles);
      }
      return enrichGraph(graph, load, resolveFile, loadHandler, exportResolver(inspection), setup, options);
    },
  };
}

export async function addFrameworkCalls(graph: MapGraph, read: ReadSource): Promise<void> {
  await frameworkSourceInspector(read).addCalls(graph);
}

function recordCallGaps(node: MapNode, unclassifiedCalls: number, skippedBodies: number, uninspectedBodies = 0): void {
  if (unclassifiedCalls || skippedBodies || uninspectedBodies) {
    node.callGaps = { unclassifiedCalls, skippedBodies, uninspectedBodies };
  }
}

type EnrichmentOptions = {
  matchSiblingSources?: (() => Promise<readonly string[]>) | undefined;
  redactRequest?: ((text: string) => string) | undefined;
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

function bodyCallInspector(
  graph: MapGraph | LivePlaywrightGraph,
  load: (file: string) => Promise<ModuleSource | undefined>,
  resolveExport: ReturnType<typeof importedHandlerResolver>,
  redactRequest?: (text: string) => string,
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
  const append = (from: MapNode, node: MapNode): void => {
    if (!addEdgeOnce(links, from.id, node.id)) {return;}
    const fresh = !ids.has(node.id);
    ensureFrameworkGraphRoom(graph, fresh ? 1 : 0, 1);
    if (fresh) {graph.nodes.push(node); ids.add(node.id);}
    graph.edges.push({ from: from.id, to: node.id });
  };
  async function localClass(binding: ReturnType<typeof importedClassBinding>, file: string, name: string) {
    if (binding?.kind !== "import") {return { binding, file };}
    const imported = await resolveExport(binding, file);
    if (!imported) {return { binding: null, file };}
    ({ file } = imported.node);
    const owner = await load(file);
    // A class is the only declaration at its offset in the imported module.
    const local = [...owner?.bindings ?? []].find(([, item]) =>
      item?.kind === "class" && item.declaration.start === imported.span.start)?.[0];
    return { binding: owner && local !== undefined ? importedClassBinding(owner, local, name) : null, file };
  }
  const fixtureRequests = new Map<MapNode, string[]>();
  const addBodyCalls = async (from: MapNode, handler: SourceCallable, module: SourceBindings, bodyFile = from.file,
    plain?: { enclosing: readonly SourceBindings[]; requestOverride: boolean }): Promise<void> => {
    const { bindings, fixtures } = handlerBindings(handler, from.type === "Fixture");
    const local = { bindings, writes: bodyWrites(handler.body) };
    if (!playwright && fixtures.length && from.type !== "Fixture") {fixtureRequests.set(from, fixtures);}
    const { calls, constructors, reads, unclassifiedCalls, skippedBodies } = callSites(handler);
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
        hasConstructorWrite: (name: string, method: string) => module.writes.hasConstructorWrite(name, method)
          || plain.enclosing.some(scope => scope.writes.hasConstructorWrite(name, method)),
      },
    } : module;
    const requestSite = (request: MapNode, call: t.CallExpression) => {
      const span = playwright && sourceSpan(call.callee);
      return span ? { ...request, span } : request;
    };
    let resolved = 0;
    for (const call of calls) {
      if (call.type !== "CallExpression") {continue;}
      if (call.callee.type === "Identifier" && bindings.get(call.callee.name)?.kind === "fixture use"
        && !local.writes.hasName(call.callee.name)) {
        resolved++;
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
      const request = !plain?.requestOverride && requestNode(bodyFile, call, target, local, undefined, redactRequest);
      if (request) {append(from, requestSite(request, call)); resolved++; continue;}
      const receiver = newReceiver(target.object, target.name, local, receiverScope, call);
      if (!receiver) {continue;}
      const { binding, file } = await localClass(receiver.binding, bodyFile, target.name);
      if (binding?.kind !== "class") {continue;}
      const { declaration } = binding;
      let info = classes.get(declaration);
      if (!info) {
        const mayInvoke = constructionMayInvoke(declaration);
        info = { methods: indexMethods(declaration), writes: classWrites(declaration), constructionMayInvoke: mayInvoke,
          staticConstruction: !playwright || !mayInvoke && staticPlaywrightConstruction(declaration),
          requestParameter: playwright ? playwrightRequestParameter(declaration) : -1 };
        classes.set(declaration, info);
      }
      if (!info.staticConstruction || info.writes.hasMember("this", target.name)) {continue;}
      const method = info.methods.get(target.name);
      const node = method && methodNode(file, declaration.id?.name, target.name, method);
      if (!method || !node) {continue;}
      const requestArg = receiver.initializer.arguments[info.requestParameter];
      const hasRequest = !plain?.requestOverride && requestArg?.type === "Identifier" && bindings.get(requestArg.name)?.kind === "request"
        && !local.writes.hasWrites(requestArg.name)
        && !receiver.initializer.arguments.slice(0, info.requestParameter).some(arg => arg.type === "SpreadElement")
        && (target.object.type !== "Identifier" || !local.writes.hasMember(target.object.name, "request")
          && !local.writes.hasWrites(`${target.object.name}.request`));
      if (playwright) {
        const span = sourceSpan(method.key);
        if (span) {node.span = span;}
      }
      append(from, node);
      if (info.constructionMayInvoke) {constructors.add(receiver.initializer);}
      else {constructors.delete(receiver.initializer);}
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
      const sites = callSites(method);
      let requests = 0;
      if (!playwright || firstProof) {
        for (const call of sites.calls) {
          if (call.type !== "CallExpression") {continue;}
          const target = member(call);
          const request = target && requestNode(node.file, call, target, undefined, info.writes, redactRequest);
          if (request) {append(node, requestSite(request, call)); requests++;}
        }
      }
      if (!firstInspection) {continue;}
      const reads = sites.reads.filter((read) => !isPlainField(read, declaration)).length;
      // Count live requests as gaps until a selected test supplies the request fixture.
      recordCallGaps(node, sites.unclassifiedCalls + reads + sites.constructors.size + sites.calls.length - (playwright ? 0 : requests),
        sites.skippedBodies);
    }
    recordCallGaps(from, unclassifiedCalls + reads.length + constructors.size + calls.length - resolved, skippedBodies);
  };

  return { append, addBodyCalls, fixtureRequests };
}

async function enrichGraph(
  graph: MapGraph,
  load: (file: string) => Promise<ModuleSource | undefined>,
  resolveFile: (source: string, from: string) => Promise<string | undefined>,
  loadHandler: (file: string, span: HandlerSpan) => Promise<InlineHandler | undefined>,
  resolveExport: ReturnType<typeof importedHandlerResolver>,
  setup: ReturnType<typeof frameworkSetup>,
  { matchSiblingSources, redactRequest }: EnrichmentOptions = {},
): Promise<boolean> {
  const definitions = graph.nodes.filter((node) => node.type === "Step definition");
  const resolveHandler = importedHandlerResolver(async (file) => (await load(file))?.namedHandlers.exports, resolveFile);
  const { append, addBodyCalls, fixtureRequests } = bodyCallInspector(graph, load, resolveExport, redactRequest);
  const inspectedHandlers = new Set<string>();
  const setupCalls = await setup.attach(graph, append, (site, module) => namedStepHandlers(
    module.program, module.definitions, call => verifiedRegistration(call, module), site).bodies, async (node, file, body, owner) => {
    if (body && owner) {await addBodyCalls(node, body, owner, file);}
    else {recordCallGaps(node, 0, 0, 1);}
  }, async (binding, from) => {
    const imported = await resolveHandler(binding, from);
    const owner = imported && await load(imported.node.file);
    const body = owner && await loadHandler(imported.node.file, imported.span);
    return owner && body ? { owner, body, file: imported.node.file } : undefined;
  }, matchSiblingSources);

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
        await addBodyCalls(node, local.callable, module);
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
        if (owner && handler) {await addBodyCalls(node, handler, owner);}
        else {recordCallGaps(node, 0, 0, 1);}
      }
      continue;
    }
    const handler = module.handlers.get(definition.line);
    if (handler) {await addBodyCalls(definition, handler, module);}
    else {recordCallGaps(definition, 0, 0, 1);}
  }
  for (const [node, names] of fixtureRequests) {setupCalls.request(node, names);}
  return setupCalls.finish();
}
