import { posix } from "node:path";
import type { ParserOptions } from "@babel/parser";
import type * as t from "@babel/types";
import type { ParsedStepDef } from "../providers/step-definition-provider";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { bind, bindDeclaration, bodyWrites, classWrites, handlerBindings, importedClassBinding, inCurrentBody, newReceiver,
  type Bindings, type InlineHandler, type SourceBindings } from "./bindings";
import { handlerNode, importedHandlerResolver, namedImport, namedStepHandlers, syntax, type HandlerSpan, type NamedHandler } from "./handlers";
import { ensureFrameworkGraphRoom, frameworkMapLabel } from "./presentation";
import type { StepRegistration } from "./matching";
import { maxPortablePathLength, portablePath } from "./storage";

interface ModuleSource extends SourceBindings {
  exports: Map<string, string>;
  handlers: Map<number, InlineHandler | null>;
  namedHandlers: Pick<ReturnType<typeof namedStepHandlers>, "imports" | "exports">;
  localHandlers: Map<number, NamedHandler>;
  registrations: Map<number, RegistrationCall[]>;
  matchKeywords: boolean;
}

interface RegistrationCall {
  rawPattern: string;
  definition: StepRegistration;
}

const SCRIPT_SUFFIXES = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const TYPESCRIPT_SUFFIX = new Map([[".js", ".ts"], [".mjs", ".mts"], [".cjs", ".cts"]]);
const REGISTRATIONS = new Set(["Given", "When", "Then", "Step"]);
const REQUEST_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const MAX_CODE_READS = 12_000;
const MAX_PARSED_CHARACTERS = 8 * 1024 * 1024;
export const parserOptions: ParserOptions = { sourceType: "unambiguous", plugins: ["typescript", "decorators-legacy"], attachComment: false };

function staticProperty(object: t.ObjectExpression, name: string): t.Node | null | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (!property || property.type === "SpreadElement" || property.computed) {return null;}
    const key = property.key.type === "Identifier" ? property.key.name
      : property.key.type === "StringLiteral" ? property.key.value : undefined;
    if (key === name) {return property.type === "ObjectProperty" ? property.value : null;}
  }
  return undefined;
}

function literalString(node: t.Node | null | undefined): string | undefined {
  if (node?.type === "StringLiteral") {return node.value;}
  if (node?.type === "TemplateLiteral" && !node.expressions.length) {return node.quasis[0]?.value.cooked ?? undefined;}
  return undefined;
}

function bddCallName(call: t.CallExpression, bindings: Bindings): string | undefined {
  const binding = call.callee.type === "Identifier" ? bindings.get(call.callee.name) : undefined;
  return binding?.kind === "import" && binding.source === "playwright-bdd" ? binding.name : undefined;
}

function bindBddFactories(program: t.Program, bindings: Bindings): void {
  const destructuring = program.body.flatMap((statement) => {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {return [];}
    return declaration.declarations.flatMap(({ id, init }) =>
      (id.type === "ObjectPattern" && init?.type === "CallExpression" ? [{ pattern: id, call: init }] : []));
  });
  for (const { pattern, call } of destructuring) {
    const [source] = call.arguments;
    if (call.callee.type !== "Identifier" || call.callee.name !== "require" || bindings.has("require")
      || call.arguments.length !== 1 || source?.type !== "StringLiteral" || source.value !== "playwright-bdd") {continue;}
    for (const property of pattern.properties) {
      if (property.type === "ObjectProperty" && !property.computed && property.key.type === "Identifier"
        && property.value.type === "Identifier") {
        bindings.set(property.value.name, { kind: "import", source: source.value, name: property.key.name });
      }
    }
  }
  for (const { pattern, call } of destructuring) {
    if (bddCallName(call, bindings) !== "createBdd") {continue;}
    const [test, options] = call.arguments;
    const tagValue = test?.type === "SpreadElement" ? null
      : options?.type === "ObjectExpression" ? staticProperty(options, "tags")
        : options === undefined || options.type === "NullLiteral" ? undefined : null;
    const defaultTags = tagValue === undefined ? undefined : literalString(tagValue) ?? null;
    for (const property of pattern.properties) {
      if (property.type === "ObjectProperty" && !property.computed && property.key.type === "Identifier"
        && REGISTRATIONS.has(property.key.name) && property.value.type === "Identifier") {
        bindings.set(property.value.name, { kind: "step", keyword: property.key.name, defaultTags });
      }
    }
  }
}

function registration(call: t.CallExpression, source: string, bindings: Bindings): RegistrationCall | undefined {
  if (call.callee.type !== "Identifier" || !REGISTRATIONS.has(call.callee.name)) {return undefined;}
  const [first, second, third] = call.arguments;
  const line = call.callee.loc?.start.line;
  const handler = third ?? second;
  if (line === undefined || call.arguments.length > 3 || !handler || handler.type === "SpreadElement"
    || handler.type === "NullLiteral" || (handler.type === "Identifier" && handler.name === "undefined")) {return undefined;}
  const keyword = call.callee.name as StepRegistration["keyword"];
  const binding = bindings.get(keyword);
  if (binding?.kind === "step" && binding.keyword !== keyword) {return undefined;}
  const defaultTags = binding?.kind === "step" ? binding.defaultTags : undefined;
  if (defaultTags === null) {return undefined;}
  const option = third ? (second?.type === "ObjectExpression" ? staticProperty(second, "tags") : null) : undefined;
  const tags = literalString(option);
  if (option !== undefined && tags === undefined) {return undefined;}
  const fields = { keyword, line: line - 1, ...(tags === undefined ? {} : { tags }), ...(defaultTags ? { defaultTags } : {}) };
  if (first?.type === "RegExpLiteral") {
    return { rawPattern: first.pattern, definition: { ...fields, pattern: first.pattern, isRegex: true, flags: first.flags } };
  }
  const pattern = literalString(first);
  if (pattern !== undefined && typeof first?.start === "number" && typeof first.end === "number") {
    return { rawPattern: source.slice(first.start + 1, first.end - 1), definition: { ...fields, pattern, isRegex: false } };
  }
  return undefined;
}

export function inspectModule(program: t.Program, source: string, definitions: Map<t.Node, StepRegistration>): Omit<ModuleSource, "namedHandlers" | "localHandlers"> {
  const bindings: Bindings = new Map();
  const exports = new Map<string, string>();
  const handlers: ModuleSource["handlers"] = new Map();
  const registrations: ModuleSource["registrations"] = new Map();
  const keywordOptions: boolean[] = [];
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        const imported = namedImport(statement, specifier);
        bind(bindings, specifier.local.name, imported ? { kind: "import", ...imported } : null);
      }
    } else if (statement.type === "ExportNamedDeclaration" && !statement.source && statement.exportKind !== "type") {
      const declaration = statement.declaration;
      if (declaration) {bindDeclaration(bindings, declaration);}
      if (declaration?.type === "ClassDeclaration" && declaration.id) {
        exports.set(declaration.id.name, declaration.id.name);
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ExportSpecifier" && specifier.exportKind !== "type" && specifier.exported.type === "Identifier") {
          exports.set(specifier.exported.name, specifier.local.name);
        }
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      bindDeclaration(bindings, statement.declaration);
    } else {
      bindDeclaration(bindings, statement);
    }
  }
  bindBddFactories(program, bindings);
  for (const node of syntax(program, (item) => item.type !== "BlockStatement" && inCurrentBody(item))) {
    if (node.type !== "CallExpression") {continue;}
    if (bddCallName(node, bindings) === "defineBddConfig") {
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
    const found = registration(node, source, bindings);
    const line = node.callee.loc?.start.line;
    if (!found || line === undefined) {continue;}
    const atLine = registrations.get(line);
    if (atLine) {atLine.push(found);}
    else {registrations.set(line, [found]);}
    definitions.set(node, found.definition);
  }
  return { bindings, writes: bodyWrites(program), exports, handlers, registrations,
    matchKeywords: keywordOptions.length > 0 && keywordOptions.every(Boolean) };
}

function verifiedRegistration({ callee }: t.CallExpression, { bindings, writes }: SourceBindings): boolean {
  return callee.type === "Identifier" && (!bindings.has(callee.name) || bindings.get(callee.name)?.kind === "step")
    && !writes.hasName(callee.name);
}

function moduleNamedHandlers(program: t.Program, definitions: ReadonlyMap<t.Node, StepRegistration>, module: SourceBindings) {
  return namedStepHandlers(program, definitions, call => verifiedRegistration(call, module));
}

function isInvocation(node: t.Node) {
  return node.type === "CallExpression" || node.type === "OptionalCallExpression"
    || node.type === "NewExpression" || node.type === "TaggedTemplateExpression";
}

function constructionMayInvoke(declaration: t.ClassDeclaration) {
  if (declaration.superClass) {return true;}
  function mayInvoke(root: t.Node): boolean {
    for (const node of syntax(root, inCurrentBody)) {
      if (isInvocation(node) || node.type === "ClassDeclaration" || node.type === "ClassExpression"
        || node.type === "WithStatement" || node.type === "TSModuleDeclaration") {return true;}
    }
    return false;
  }
  return declaration.body.body.some(item => {
    if (item.type === "ClassMethod" && item.kind === "constructor") {
      return item.params.some(mayInvoke) || mayInvoke(item.body);
    }
    return (item.type === "ClassProperty" || item.type === "ClassPrivateProperty" || item.type === "ClassAccessorProperty")
      && !item.static && !!item.value && mayInvoke(item.value);
  });
}

function callSites({ body, params }: NamedHandler["callable"] | t.ClassMethod) {
  const calls: (t.CallExpression | t.OptionalCallExpression)[] = [];
  const constructors = new Set<t.NewExpression>();
  let unclassifiedCalls = 0;
  let skippedBodies = 0;
  for (const root of [...params, body]) {
    for (const node of syntax(root, inCurrentBody)) {
      // Parameter expressions run before body bindings are available.
      if (isInvocation(node)) {
        if (node.type === "NewExpression") {constructors.add(node);}
        else if (root !== body || node.type === "TaggedTemplateExpression") {unclassifiedCalls++;}
        else {calls.push(node);}
      }
      if (!inCurrentBody(node)) {skippedBodies++;}
    }
  }
  calls.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  return { calls, constructors, unclassifiedCalls, skippedBodies };
}

function member(call: t.CallExpression): { object: t.Expression; name: string } | undefined {
  const { callee } = call;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return { object: callee.object, name: callee.property.name };
  }
  return undefined;
}

function requestNode(file: string, call: t.CallExpression, local?: SourceBindings, classScope?: SourceBindings["writes"]): MapNode | undefined {
  const target = member(call);
  const loc = call.loc?.start;
  if (!loc || !target || !REQUEST_METHODS.has(target.name)) {return undefined;}
  const object = target.object;
  const fixture = object.type === "Identifier" && local?.bindings.get(object.name)?.kind === "request"
    && !local.writes.hasMember(object.name, target.name);
  const property = !local && object.type === "MemberExpression" && !object.computed && object.object.type === "ThisExpression"
    && object.property.type === "Identifier" && object.property.name === "request"
    && !classScope?.hasMember("this", "request") && !classScope?.hasMember("this.request", target.name);
  if (!fixture && !property) {return undefined;}
  const argument = call.arguments[0];
  const input = argument?.type === "StringLiteral" ? argument.value
    : argument?.type === "TemplateLiteral" && argument.expressions.length === 0 ? argument.quasis[0]?.value.cooked : undefined;
  if (!input || input.length > 2048) {return undefined;}
  try {
    const url = new URL(input, "https://specwright.invalid");
    if (url.protocol !== "http:" && url.protocol !== "https:") {return undefined;}
    const parts = url.pathname.split("/").map(decodeURIComponent);
    const route = parts.map((part, index) => {
      const previous = parts[index - 1] ?? "";
      if (/^(?:(?:access|refresh)[-_]?)?token$|^(?:(?:client[-_]?)?secret|password|api[-_]?key)$/i.test(previous)
        || /^[A-Za-z\d_~.-]{24,}$/.test(part)) {
        return "[redacted]";
      }
      return /^[A-Za-z\d_.~-]*$/.test(part) ? part : "[redacted]";
    }).join("/");
    const title = frameworkMapLabel(`${target.name.toUpperCase()} ${route}`);
    return { type: "API request", id: `request:${file}:${loc.line}:${loc.column}`, file, title, line: loc.line };
  } catch {
    return undefined;
  }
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
  return parse(text, parserOptions).program;
}

export function frameworkSourceRegions(
  file: string,
  text: string,
  parse: typeof import("@babel/parser").parse,
  exportedHandlerFilter?: ((site: MapNode) => boolean) | ReadonlySet<string>,
) {
  const program = parseProgram(text, parse);
  const definitions = new Map<t.Node, StepRegistration>();
  const module = inspectModule(program, text, definitions);
  const { declarations, uses, exportedDeclarations } = moduleNamedHandlers(program, definitions, module);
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
      const methods = sourceMethods(file, handlerBindings(handler.callable));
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
  return { program, methods, steps, declarations, exportedHandlers };
}

function sourceMethods(file: string, bindings: Bindings) {
  const methods = [];
  for (const binding of bindings.values()) {
    if (binding?.kind !== "class" || !binding.declaration.id) {continue;}
    const className = binding.declaration.id.name;
    for (const [name, method] of indexMethods(binding.declaration)) {
      if (!method) {continue;}
      const site = methodNode(file, className, name, method);
      if (site) {methods.push({ name, className, method, site });}
    }
  }
  return methods;
}

// Undefined marks an absent candidate. Null marks a candidate that cannot be inspected safely.
type ReadSource = (file: string) => Promise<string | null | undefined>;

export function relativeModulePath(source: string, from: string): string | undefined {
  if (source.length > maxPortablePathLength || !/^\.{1,2}\//.test(source) || /[?#]/.test(source)) {return undefined;}
  const base = posix.join(posix.dirname(from), source).replace(/\/$/, "");
  return base === "." || portablePath(base) ? base : undefined;
}

export function relativeModuleCandidates(base: string, directoryOnly = false): string[] {
  const index = base === "." ? "index" : `${base}/index`;
  if (directoryOnly || base === ".") {return SCRIPT_SUFFIXES.map((ext) => `${index}${ext}`);}
  const suffix = posix.extname(base);
  const typescript = TYPESCRIPT_SUFFIX.get(suffix);
  if (typescript) {return [base, `${base.slice(0, -suffix.length)}${typescript}`];}
  if (SCRIPT_SUFFIXES.includes(suffix)) {return [base];}
  return SCRIPT_SUFFIXES.flatMap((ext) => [`${base}${ext}`, `${index}${ext}`]);
}

export function frameworkSourceInspector(read: ReadSource) {
  let parser: Promise<typeof import("@babel/parser")> | undefined;
  const modules = new Map<string, ModuleSource | undefined>();
  const sources = new Map<string, string | null | undefined>();
  const resolutions = new Map<string, string | undefined>();
  let parsedCharacters = 0;
  const reserveParse = (length: number): boolean => {
    if (parsedCharacters + length > MAX_PARSED_CHARACTERS) {return false;}
    parsedCharacters += length;
    return true;
  };

  const sourceFor = async (file: string): ReturnType<ReadSource> => {
    if (!portablePath(file)) {return null;}
    if (sources.has(file)) {return sources.get(file);}
    if (sources.size >= MAX_CODE_READS) {return null;}
    const text = await read(file);
    sources.set(file, text);
    return text;
  };
  const load = async (file: string, required = false): Promise<ModuleSource | undefined> => {
    if (modules.has(file)) {return modules.get(file);}
    const text = await sourceFor(file);
    let result: ModuleSource | undefined;
    if (typeof text === "string") {
      if (!reserveParse(text.length)) {
        if (required) {throw new Error("Framework Map exceeds the code inspection limit.");}
        return undefined;
      }
      const { parse } = await (parser ??= import("@babel/parser"));
      try {
        const program = parseProgram(text, parse);
        const definitions = new Map<t.Node, StepRegistration>();
        const module = inspectModule(program, text, definitions);
        const { imports, exports, uses } = moduleNamedHandlers(program, definitions, module);
        const localHandlers = new Map<number, NamedHandler>();
        for (const [call, handler] of uses) {
          const line = call.callee.loc?.start.line;
          if (line !== undefined && handler.verified && verifiedRegistration(call, module)) {localHandlers.set(line, handler);}
        }
        result = { ...module, namedHandlers: { imports, exports }, localHandlers };
      } catch {
        // An unparseable module supplies no verified registrations or call sites.
      }
    }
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
  const resolveFile = async (source: string, from: string): Promise<string | undefined> => {
    const base = relativeModulePath(source, from);
    if (base === undefined) {return undefined;}
    if (resolutions.has(base)) {return resolutions.get(base);}
    const possible = relativeModuleCandidates(base);
    if (sources.size + possible.filter((file) => !sources.has(file)).length > MAX_CODE_READS) {return undefined;}
    let resolved: string | undefined;
    for (const file of possible) {
      const text = await sourceFor(file);
      if (text === undefined) {continue;}
      if (text === null || resolved) {resolved = undefined; break;}
      resolved = file;
    }
    resolutions.set(base, resolved);
    return resolved;
  };
  return {
    async registrations(file: string, definitions: readonly ParsedStepDef[]): Promise<StepRegistration[]> {
      if (!definitions.length) {return [];}
      const module = await load(file, true);
      if (!module) {throw new Error("Framework Map could not parse a step definition file.");}
      return definitions.flatMap((def) => {
        const found = module.registrations.get(def.line + 1)?.filter(({ rawPattern, definition }) =>
          definition.keyword === def.keyword && rawPattern === def.pattern && definition.isRegex === def.isRegex);
        return found?.length === 1 && found[0] ? [found[0].definition] : [];
      });
    },
    async matchKeywords(files: readonly string[]): Promise<boolean> {
      for (const file of files) {
        if (await sourceFor(file) === undefined) {continue;}
        const config = await load(file, true);
        if (!config) {throw new Error("Framework Map could not read the root Playwright config.");}
        return config.matchKeywords;
      }
      return false;
    },
    addCalls: (graph: MapGraph) => enrichGraph(graph, load, resolveFile, loadHandler),
  };
}

export function addFrameworkCalls(graph: MapGraph, read: ReadSource): Promise<void> {
  return frameworkSourceInspector(read).addCalls(graph);
}

function recordCallGaps(node: MapNode, unclassifiedCalls: number, skippedBodies: number, uninspectedBodies = 0): void {
  if (unclassifiedCalls || skippedBodies || uninspectedBodies) {
    node.callGaps = { unclassifiedCalls, skippedBodies, uninspectedBodies };
  }
}

async function enrichGraph(
  graph: MapGraph,
  load: (file: string) => Promise<ModuleSource | undefined>,
  resolveFile: (source: string, from: string) => Promise<string | undefined>,
  loadHandler: (file: string, span: HandlerSpan) => Promise<InlineHandler | undefined>,
): Promise<void> {
  const definitions = graph.nodes.filter((node) => node.type === "Step definition");
  if (!definitions.length) {return;}
  const resolveHandler = importedHandlerResolver(async (file) => (await load(file))?.namedHandlers.exports, resolveFile);
  const classes = new WeakMap<t.ClassDeclaration, {
    methods: ReturnType<typeof indexMethods>; writes: ReturnType<typeof classWrites>; constructionMayInvoke: boolean;
  }>();
  const ids = new Set(graph.nodes.map((node) => node.id));
  const links = new Set(graph.edges.map((link) => `${link.from}\0${link.to}`));
  const inspectedHandlers = new Set<string>();
  const inspectedMethods = new Set<string>();
  const append = (from: MapNode, node: MapNode): void => {
    const link = `${from.id}\0${node.id}`;
    if (links.has(link)) {return;}
    const fresh = !ids.has(node.id);
    ensureFrameworkGraphRoom(graph, fresh ? 1 : 0, 1);
    if (fresh) {graph.nodes.push(node); ids.add(node.id);}
    links.add(link);
    graph.edges.push({ from: from.id, to: node.id });
  };
  const addBodyCalls = async (from: MapNode, handler: NamedHandler["callable"], module: SourceBindings): Promise<void> => {
    const local = { bindings: handlerBindings(handler), writes: bodyWrites(handler.body) };
    const { calls, constructors, unclassifiedCalls, skippedBodies } = callSites(handler);
    let resolved = 0;
    for (const call of calls) {
      if (call.type !== "CallExpression") {continue;}
      const request = requestNode(from.file, call, local);
      if (request) {append(from, request); resolved++; continue;}
      const target = member(call);
      if (!target) {continue;}
      const receiver = newReceiver(target.object, target.name, local, module, call);
      if (!receiver) {continue;}
      let { binding } = receiver;
      let file = from.file;
      if (binding?.kind === "import") {
        const importedFile = await resolveFile(binding.source, file);
        if (!importedFile) {continue;}
        const imported = await load(importedFile);
        const name = imported?.exports.get(binding.name);
        binding = imported && name ? importedClassBinding(imported, name, target.name) : null;
        file = importedFile;
      }
      if (binding?.kind !== "class") {continue;}
      const { declaration } = binding;
      let info = classes.get(declaration);
      if (!info) {
        info = { methods: indexMethods(declaration), writes: classWrites(declaration), constructionMayInvoke: constructionMayInvoke(declaration) };
        classes.set(declaration, info);
      }
      if (info.writes.hasMember("this", target.name)) {continue;}
      const method = info.methods.get(target.name);
      const node = method && methodNode(file, declaration.id?.name, target.name, method);
      if (!method || !node) {continue;}
      append(from, node);
      if (info.constructionMayInvoke) {constructors.add(receiver.initializer);}
      else {constructors.delete(receiver.initializer);}
      resolved++;
      if (inspectedMethods.has(node.id)) {continue;}
      inspectedMethods.add(node.id);
      const sites = callSites(method);
      let requests = 0;
      for (const call of sites.calls) {
        if (call.type !== "CallExpression") {continue;}
        const request = requestNode(node.file, call, undefined, info.writes);
        if (request) {append(node, request); requests++;}
      }
      recordCallGaps(node, sites.unclassifiedCalls + sites.constructors.size + sites.calls.length - requests, sites.skippedBodies);
    }
    recordCallGaps(from, unclassifiedCalls + constructors.size + calls.length - resolved, skippedBodies);
  };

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
}
