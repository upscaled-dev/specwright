import { posix } from "node:path";
import type * as t from "@babel/types";
import type { ParsedStepDef } from "../providers/step-definition-provider";
import type { MapGraph, MapNode } from "../webview/framework-map-protocol";
import { ensureFrameworkGraphRoom, frameworkMapLabel } from "./graph";
import { portablePath } from "./storage";

type Handler = t.ArrowFunctionExpression | t.FunctionExpression;
type Binding =
  | { kind: "class"; declaration: t.ClassDeclaration }
  | { kind: "instance"; initializer: t.NewExpression }
  | { kind: "import"; source: string; name: string }
  | { kind: "request" }
  | null;
type Bindings = Map<string, Binding>;

interface ModuleSource {
  bindings: Bindings;
  exports: Map<string, string>;
  handlers: Map<number, Handler | null>;
  registrations: Map<number, Pick<ParsedStepDef, "keyword" | "pattern" | "isRegex">[]>;
}

const SCRIPT_SUFFIXES = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const TYPESCRIPT_SUFFIX = new Map([[".js", ".ts"], [".mjs", ".mts"], [".cjs", ".cts"]]);
const REGISTRATIONS = new Set(["Given", "When", "Then", "Step"]);
const REQUEST_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const MAX_CODE_READS = 12_000;
const MAX_PARSED_CHARACTERS = 8 * 1024 * 1024;

function syntaxNode(value: unknown): value is t.Node {
  return value !== null && typeof value === "object" && "type" in value && typeof value.type === "string";
}

function* syntax(root: t.Node, descend: (node: t.Node) => boolean): Iterable<t.Node> {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node) {break;}
    yield node;
    if (!descend(node)) {continue;}
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) {
          if (syntaxNode(child)) {pending.push(child);}
        }
      } else if (syntaxNode(value)) {
        pending.push(value);
      }
    }
  }
}

function inCurrentBody(node: t.Node): boolean {
  switch (node.type) {
    case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
    case "ClassDeclaration": case "ClassExpression": case "ObjectMethod": case "WithStatement":
      return false;
    default: return true;
  }
}

function bind(bindings: Bindings, name: string, binding: Binding): void {
  bindings.set(name, bindings.has(name) ? null : binding);
}

function blockPattern(bindings: Bindings, pattern: t.Node, fixtures = false): void {
  switch (pattern.type) {
    case "Identifier": bind(bindings, pattern.name, null); break;
    case "AssignmentPattern": blockPattern(bindings, pattern.left); break;
    case "RestElement": blockPattern(bindings, pattern.argument); break;
    case "ArrayPattern":
      for (const item of pattern.elements) {
        if (item) {blockPattern(bindings, item);}
      }
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (fixtures && prop.type === "ObjectProperty" && !prop.computed && prop.key.type === "Identifier"
          && prop.key.name === "request" && prop.value.type === "Identifier") {
          bind(bindings, prop.value.name, { kind: "request" });
        } else {
          blockPattern(bindings, prop.type === "RestElement" ? prop.argument : prop.value);
        }
      }
      break;
  }
}

function bindDeclaration(bindings: Bindings, statement: t.Node): void {
  if (statement.type === "ClassDeclaration" && statement.id) {
    bind(bindings, statement.id.name, { kind: "class", declaration: statement });
  } else if (statement.type === "FunctionDeclaration" && statement.id) {
    bind(bindings, statement.id.name, null);
  } else if (statement.type === "VariableDeclaration") {
    for (const { id, init } of statement.declarations) {
      if (statement.kind === "const" && id.type === "Identifier" && init?.type === "NewExpression") {
        bind(bindings, id.name, { kind: "instance", initializer: init });
      } else {
        blockPattern(bindings, id);
      }
    }
  }
}

function registration(call: t.CallExpression, source: string): Pick<ParsedStepDef, "keyword" | "pattern" | "isRegex"> | undefined {
  if (call.callee.type !== "Identifier" || !REGISTRATIONS.has(call.callee.name)) {return undefined;}
  const [first, second] = call.arguments;
  if (!second || second.type === "NullLiteral" || (second.type === "Identifier" && second.name === "undefined")) {return undefined;}
  const keyword = call.callee.name as ParsedStepDef["keyword"];
  if (first?.type === "RegExpLiteral") {return { keyword, pattern: first.pattern, isRegex: true };}
  if ((first?.type === "StringLiteral" || (first?.type === "TemplateLiteral" && !first.expressions.length))
    && typeof first.start === "number" && typeof first.end === "number") {
    return { keyword, pattern: source.slice(first.start + 1, first.end - 1), isRegex: false };
  }
  return undefined;
}

function inspectModule(program: t.Program, source: string): ModuleSource {
  const bindings: Bindings = new Map();
  const exports = new Map<string, string>();
  const handlers = new Map<number, Handler | null>();
  const registrations: ModuleSource["registrations"] = new Map();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        const imported = specifier.type === "ImportSpecifier" && specifier.importKind !== "type"
          && statement.importKind !== "type" ? specifier.imported : undefined;
        bind(bindings, specifier.local.name, imported?.type === "Identifier" ? {
          kind: "import", source: statement.source.value, name: imported.name,
        } : null);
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
  for (const node of syntax(program, (item) => item.type !== "BlockStatement" && inCurrentBody(item))) {
    if (node.type !== "CallExpression" || !registration(node, source)) {continue;}
    const line = node.callee.loc?.start.line;
    const handler = node.arguments.at(-1);
    if (line !== undefined) {
      const inline = node.arguments.length >= 2 && (handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression");
      handlers.set(line, !handlers.has(line) && inline ? handler : null);
    }
  }
  for (const node of syntax(program, () => true)) {
    if (node.type !== "CallExpression") {continue;}
    const found = registration(node, source);
    const line = node.callee.loc?.start.line;
    if (!found || line === undefined) {continue;}
    const atLine = registrations.get(line);
    if (atLine) {atLine.push(found);}
    else {registrations.set(line, [found]);}
  }
  return { bindings, exports, handlers, registrations };
}

function handlerBindings(handler: Handler): Bindings {
  const bindings: Bindings = new Map();
  for (const [index, param] of handler.params.entries()) {blockPattern(bindings, param, index === 0);}
  if (handler.type === "FunctionExpression" && handler.id) {bind(bindings, handler.id.name, null);}
  const direct = new Set<t.Node>(handler.body.type === "BlockStatement" ? handler.body.body : []);
  // Nested block bindings can shadow a direct receiver. Leave that name unresolved.
  for (const node of syntax(handler.body, inCurrentBody)) {
    if (direct.has(node)) {
      bindDeclaration(bindings, node);
    } else if (node.type === "VariableDeclaration") {
      for (const declaration of node.declarations) {blockPattern(bindings, declaration.id);}
    } else if ((node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") && node.id) {
      bind(bindings, node.id.name, null);
    } else if (node.type === "CatchClause" && node.param) {
      blockPattern(bindings, node.param);
    }
  }
  return bindings;
}

function callSites(body: t.Node): t.CallExpression[] {
  const calls: t.CallExpression[] = [];
  for (const node of syntax(body, inCurrentBody)) {
    if (node.type === "CallExpression") {calls.push(node);}
  }
  return calls.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
}

function member(call: t.CallExpression): { object: t.Expression; name: string } | undefined {
  const { callee } = call;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return { object: callee.object, name: callee.property.name };
  }
  return undefined;
}

function requestTitle(call: t.CallExpression, local: Bindings | undefined): string | undefined {
  const target = member(call);
  if (!target || !REQUEST_METHODS.has(target.name)) {return undefined;}
  const object = target.object;
  const fixture = object.type === "Identifier" && local?.get(object.name)?.kind === "request";
  const property = !local && object.type === "MemberExpression" && !object.computed && object.object.type === "ThisExpression"
    && object.property.type === "Identifier" && object.property.name === "request";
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
    return frameworkMapLabel(`${target.name.toUpperCase()} ${route}`);
  } catch {
    return undefined;
  }
}

function newReceiver(object: t.Expression, local: Bindings, module: Bindings, call: t.CallExpression): Binding {
  if (object.type === "NewExpression" && object.callee.type === "Identifier") {
    return (local.has(object.callee.name) ? local : module).get(object.callee.name) ?? null;
  }
  if (object.type !== "Identifier") {return null;}
  const fromLocal = local.has(object.name);
  const binding = (fromLocal ? local : module).get(object.name);
  if (binding?.kind !== "instance" || binding.initializer.callee.type !== "Identifier"
    || (fromLocal && (binding.initializer.start ?? 0) > (call.start ?? 0))) {return null;}
  const name = binding.initializer.callee.name;
  return (fromLocal && local.has(name) ? local : module).get(name) ?? null;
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

export function frameworkSourceInspector(read: (file: string) => Promise<string | undefined>) {
  let parser: Promise<typeof import("@babel/parser")> | undefined;
  const modules = new Map<string, ModuleSource | undefined>();
  const sources = new Map<string, string | undefined>();
  const resolutions = new Map<string, string | undefined>();
  let parsedCharacters = 0;

  const sourceFor = async (file: string): Promise<string | undefined> => {
    if (!portablePath(file)) {return undefined;}
    if (sources.has(file)) {return sources.get(file);}
    if (sources.size >= MAX_CODE_READS) {return undefined;}
    const text = await read(file);
    sources.set(file, text);
    return text;
  };
  const load = async (file: string, required = false): Promise<ModuleSource | undefined> => {
    if (modules.has(file)) {return modules.get(file);}
    const text = await sourceFor(file);
    let result: ModuleSource | undefined;
    if (text !== undefined) {
      if (parsedCharacters + text.length > MAX_PARSED_CHARACTERS) {
        if (required) {throw new Error("Framework Map exceeds the code inspection limit.");}
        return undefined;
      }
      parsedCharacters += text.length;
      const { parse } = await (parser ??= import("@babel/parser"));
      try {
        const { program } = parse(text, { sourceType: "unambiguous", plugins: ["typescript", "decorators-legacy"], attachComment: false });
        result = inspectModule(program, text);
      } catch {
        // An unparseable module supplies no verified registrations or call sites.
      }
    }
    modules.set(file, result);
    return result;
  };
  const resolveFile = async (source: string, from: string): Promise<string | undefined> => {
    if (!/^\.{1,2}\//.test(source) || /[?#]/.test(source)) {return undefined;}
    const base = posix.join(posix.dirname(from), source).replace(/\/$/, "");
    if (base !== "." && !portablePath(base)) {return undefined;}
    if (resolutions.has(base)) {return resolutions.get(base);}
    const suffix = posix.extname(base);
    const typescript = TYPESCRIPT_SUFFIX.get(suffix);
    const possible = typescript ? [base, `${base.slice(0, -suffix.length)}${typescript}`] : SCRIPT_SUFFIXES.includes(suffix) ? [base]
      : SCRIPT_SUFFIXES.flatMap((ext) => (base === "." ? [`index${ext}`] : [`${base}${ext}`, posix.join(base, `index${ext}`)]));
    if (sources.size + possible.filter((file) => !sources.has(file)).length > MAX_CODE_READS) {return undefined;}
    let resolved: string | undefined;
    for (const file of possible) {
      if (await sourceFor(file) === undefined) {continue;}
      if (resolved) {resolved = undefined; break;}
      resolved = file;
    }
    resolutions.set(base, resolved);
    return resolved;
  };
  return {
    async registrations(file: string, definitions: readonly ParsedStepDef[]): Promise<ParsedStepDef[]> {
      if (!definitions.length) {return [];}
      const module = await load(file, true);
      if (!module) {throw new Error("Framework Map could not parse a step definition file.");}
      return definitions.filter((def) => module.registrations.get(def.line + 1)?.some((found) =>
        found.keyword === def.keyword && found.pattern === def.pattern && found.isRegex === def.isRegex));
    },
    addCalls: (graph: MapGraph) => enrichGraph(graph, load, resolveFile),
  };
}

export function addFrameworkCalls(graph: MapGraph, read: (file: string) => Promise<string | undefined>): Promise<void> {
  return frameworkSourceInspector(read).addCalls(graph);
}

async function enrichGraph(
  graph: MapGraph,
  load: (file: string) => Promise<ModuleSource | undefined>,
  resolveFile: (source: string, from: string) => Promise<string | undefined>,
): Promise<void> {
  const definitions = graph.nodes.filter((node) => node.type === "Step definition");
  if (!definitions.length) {return;}
  const methodIndexes = new WeakMap<t.ClassDeclaration, Map<string, t.ClassMethod | undefined>>();
  const ids = new Set(graph.nodes.map((node) => node.id));
  const links = new Set(graph.edges.map((link) => `${link.from}\0${link.to}`));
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
  const addRequest = (from: MapNode, call: t.CallExpression, local?: Bindings): void => {
    const title = requestTitle(call, local);
    const loc = call.loc?.start;
    if (!title || !loc) {return;}
    append(from, { type: "API request", id: `request:${from.file}:${loc.line}:${loc.column}`, file: from.file, title, line: loc.line });
  };

  for (const definition of definitions) {
    const module = await load(definition.file);
    const handler = module?.handlers.get(definition.line);
    if (!module || !handler || module.registrations.get(definition.line)?.length !== 1) {continue;}
    const local = handlerBindings(handler);
    for (const call of callSites(handler.body)) {
      addRequest(definition, call, local);
      const target = member(call);
      if (!target) {continue;}
      let binding = newReceiver(target.object, local, module.bindings, call);
      let file = definition.file;
      if (binding?.kind === "import") {
        const importedFile = await resolveFile(binding.source, file);
        if (!importedFile) {continue;}
        const imported = await load(importedFile);
        const name = imported?.exports.get(binding.name);
        binding = name ? imported?.bindings.get(name) ?? null : null;
        file = importedFile;
      }
      if (binding?.kind !== "class") {continue;}
      const { declaration } = binding;
      let methods = methodIndexes.get(declaration);
      if (!methods) {
        methods = indexMethods(declaration);
        methodIndexes.set(declaration, methods);
      }
      const method = methods.get(target.name);
      const loc = method?.key.loc?.start;
      if (!method || !loc) {continue;}
      const title = frameworkMapLabel(`${declaration.id?.name}.${target.name}`);
      const node: MapNode = { type: "Method", id: `method:${file}:${loc.line}:${loc.column}`, file, title, line: loc.line };
      append(definition, node);
      if (!inspectedMethods.has(node.id)) {
        inspectedMethods.add(node.id);
        for (const request of callSites(method.body)) {addRequest(node, request);}
      }
    }
  }
}
