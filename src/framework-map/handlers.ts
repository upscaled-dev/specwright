import { posix } from "node:path";
import type * as t from "@babel/types";
import type { MapNode } from "../webview/framework-map-protocol";
import { frameworkMapLabel } from "./presentation";
import { maxPortablePathLength, portablePath } from "./storage";

const SCRIPT_SUFFIXES = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const TYPESCRIPT_SUFFIX = new Map([[".js", ".ts"], [".mjs", ".mts"], [".cjs", ".cts"]]);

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

type NamedImport = { source: string; name: string };
type HandlerSite = { name: string; line: number; column: number };

export interface NamedHandler extends HandlerSite {
  declaration: t.FunctionDeclaration | t.VariableDeclarator;
  callable: t.FunctionDeclaration | t.FunctionExpression | t.ArrowFunctionExpression;
  verified: boolean;
}

type ImportedHandler = NamedImport & { verified: boolean };
export type HandlerSpan = { start: number; end: number; line: number; column: number };
type ExportTarget = (HandlerSite & { span: HandlerSpan }) | NamedImport;

function syntaxNode(value: unknown): value is t.Node {
  return value !== null && typeof value === "object" && "type" in value && typeof value.type === "string";
}

export function* syntax(root: t.Node, descend: (node: t.Node) => boolean): Iterable<t.Node> {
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

export function staticKey(node: t.Node): t.Node | undefined {
  if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && !node.computed) {
    return node.property;
  }
  if ("key" in node && "computed" in node && !node.computed && !(node.type === "ObjectProperty" && node.shorthand)) {
    return node.key;
  }
  return undefined;
}

export function namedImport(statement: t.ImportDeclaration, specifier: t.ImportDeclaration["specifiers"][number]): NamedImport | undefined {
  if (specifier.type === "ImportSpecifier" && statement.importKind !== "type" && specifier.importKind !== "type"
    && specifier.imported.type === "Identifier") {
    return { source: statement.source.value, name: specifier.imported.name };
  }
  return undefined;
}

export function namedStepHandlers(
  program: t.Program,
  registrations: ReadonlyMap<t.Node, unknown>,
  importedRegistration: (call: t.CallExpression) => boolean,
  setupBodies: ReadonlyMap<t.Identifier, t.Node> = new Map(),
) {
  const declarations = new Map<string, NamedHandler>();
  const imported = new Map<string, ImportedHandler>();
  const references = new Set<t.Identifier>();
  const exportNames = new Map<string, string | NamedImport | undefined>();
  const addExport = (name: string, target: string | NamedImport): void => {
    if (name !== "default") {exportNames.set(name, exportNames.has(name) ? undefined : target);}
  };
  const addDeclaration = (
    id: t.Identifier, declaration: NamedHandler["declaration"], callable: NamedHandler["callable"], exported: boolean,
  ): void => {
    const loc = id.loc?.start;
    if (!loc) {return;}
    declarations.set(id.name, { name: id.name, declaration, callable, line: loc.line, column: loc.column, verified: !declarations.has(id.name) });
    references.add(id);
    if (exported) {addExport(id.name, id.name);}
  };
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        const binding = namedImport(statement, specifier);
        if (specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier") {references.add(specifier.imported);}
        if (binding && binding.name !== "default") {
          imported.set(specifier.local.name, { ...binding, verified: !imported.has(specifier.local.name) });
          references.add(specifier.local);
        }
      }
    }
    if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type") {
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ExportSpecifier" || specifier.exportKind === "type" || specifier.exported.type !== "Identifier") {continue;}
        const { local, exported } = specifier;
        references.add(local);
        references.add(exported);
        if (!statement.source || local.name !== "default") {
          addExport(exported.name, statement.source ? { source: statement.source.value, name: local.name } : local.name);
        }
      }
    }
    const exported = statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type";
    const declaration = exported ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      addDeclaration(declaration.id, declaration, declaration, exported);
    }
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {continue;}
    for (const declarator of declaration.declarations) {
      const { id, init } = declarator;
      if (id.type !== "Identifier" || (init?.type !== "ArrowFunctionExpression" && init?.type !== "FunctionExpression")) {continue;}
      addDeclaration(id, declarator, init, exported);
      if (init.type === "FunctionExpression" && init.id) {references.add(init.id);}
    }
  }

  const uses = new Map<t.CallExpression, NamedHandler>();
  const importUses = new Map<number, ImportedHandler>();
  for (const [name, binding] of imported) {
    const declaration = declarations.get(name);
    if (declaration) {declaration.verified = false; binding.verified = false;}
  }
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || statement.expression.type !== "CallExpression") {continue;}
    const call = statement.expression;
    const argument = call.arguments.at(-1);
    if (!registrations.has(call) || argument?.type !== "Identifier") {continue;}
    const handler = declarations.get(argument.name);
    if (handler) {
      if (handler.declaration.type === "VariableDeclarator" && (handler.declaration.end ?? Infinity) > (call.start ?? 0)) {
        handler.verified = false;
      }
      uses.set(call, handler);
      references.add(argument);
    }
    const binding = imported.get(argument.name);
    const line = call.callee.loc?.start.line;
    if (binding && line !== undefined && importedRegistration(call)) {
      importUses.set(line, binding);
      references.add(argument);
    }
  }

  for (const argument of setupBodies.keys()) {references.add(argument);}
  if (uses.size || importUses.size || exportNames.size || setupBodies.size) {
    verifyReferences(program, declarations, imported, references);
  }
  const exports = new Map<string, ExportTarget>();
  const exportedDeclarations = new Set<NamedHandler>();
  for (const [name, target] of exportNames) {
    if (typeof target === "string") {
      const binding = declarations.get(target) ?? imported.get(target);
      if (!binding?.verified) {continue;}
      if ("declaration" in binding) {
        const { name: local, line, column, callable } = binding;
        if (typeof callable.start !== "number" || typeof callable.end !== "number" || !callable.loc) {continue;}
        const span = { start: callable.start, end: callable.end, line: callable.loc.start.line, column: callable.loc.start.column };
        exports.set(name, { name: local, line, column, span });
        exportedDeclarations.add(binding);
      } else {
        exports.set(name, binding);
      }
    } else if (target) {
      exports.set(name, target);
    }
  }
  const imports = new Map([...importUses].filter(([, binding]) => binding.verified));
  const bodies = new Map<t.Identifier, NamedHandler | NamedImport>();
  for (const [argument, site] of setupBodies) {
    const handler = declarations.get(argument.name);
    const binding = imported.get(argument.name);
    if (handler?.verified && (handler.declaration.type !== "VariableDeclarator" || (handler.declaration.end ?? Infinity) < (site.start ?? 0))) {
      bodies.set(argument, handler);
    } else if (binding?.verified) {
      bodies.set(argument, binding);
    }
  }
  return { declarations, uses, imports, exports, exportedDeclarations, bodies };
}

function verifyReferences(
  program: t.Program,
  declarations: ReadonlyMap<string, NamedHandler>,
  imports: ReadonlyMap<string, ImportedHandler>,
  references: Set<t.Identifier>,
): void {
  // An extra occurrence can be a reassignment, a shadow, or a use outside the mapped calls.
  for (const node of syntax(program, () => true)) {
    if (node.type === "WithStatement" || (node.type === "CallExpression" && node.callee.type === "Identifier"
      && node.callee.name === "eval")) {
      for (const binding of declarations.values()) {binding.verified = false;}
      for (const binding of imports.values()) {binding.verified = false;}
      break;
    }
    const key = staticKey(node);
    if (key?.type === "Identifier") {references.add(key);}
    if (node.type !== "Identifier" || references.has(node)) {continue;}
    const binding = declarations.get(node.name) ?? imports.get(node.name);
    if (binding) {binding.verified = false;}
  }
}

export function handlerNode(file: string, { name, line, column }: HandlerSite): MapNode {
  return { type: "Handler", id: `handler:${file}:${line}:${column}`, file, title: frameworkMapLabel(name), line };
}

export const referenceResolutionLimit = { kind: "limit" } as const;

export function importedHandlerResolver(
  loadExports: (file: string) => Promise<ReadonlyMap<string, ExportTarget> | undefined>,
  resolveFile: (source: string, from: string) => Promise<string | undefined>,
  hasStarExports?: (file: string) => boolean,
) {
  type Match = { node: MapNode; name: string; span: HandlerSpan; route: readonly { file: string; name: string }[] };
  // null marks an unread part of a relative import chain; undefined is a readable miss.
  type Lookup = Match | typeof referenceResolutionLimit | null | undefined;
  const bindings = new WeakMap<NamedImport, Lookup>();
  const modules = new Map<string, Map<string, Lookup>>();
  const resolve = async (origin: string, name: string): Promise<Lookup> => {
    const seen = new Set<NamedImport>();
    const route: { file: string; name: string }[] = [];
    let file = origin;
    for (let depth = 0; depth < 32; depth++) {
      const exports = await loadExports(file);
      if (!exports) {return null;}
      const target = exports.get(name);
      if (!target) {return hasStarExports?.(file) ? null : undefined;}
      route.push({ file, name });
      if ("span" in target) {return { node: handlerNode(file, target), name: target.name, span: target.span, route };}
      if (seen.has(target)) {return null;}
      seen.add(target);
      const next = await resolveFile(target.source, file);
      if (!next) {return /^\.{1,2}\//.test(target.source) ? null : undefined;}
      file = next;
      name = target.name;
    }
    return referenceResolutionLimit;
  };
  const resolveBinding = async (binding: NamedImport, from: string): Promise<Lookup> => {
    const file = await resolveFile(binding.source, from);
    if (!file) {return /^\.{1,2}\//.test(binding.source) ? null : undefined;}
    const names = modules.get(file) ?? new Map<string, Lookup>();
    modules.set(file, names);
    if (!names.has(binding.name)) {names.set(binding.name, await resolve(file, binding.name));}
    return names.get(binding.name);
  };
  const bounded = async (binding: NamedImport, from: string): Promise<Lookup> => {
    if (!bindings.has(binding)) {bindings.set(binding, await resolveBinding(binding, from));}
    return bindings.get(binding);
  };
  const probe = async (binding: NamedImport, from: string): Promise<Match | null | undefined> => {
    const result = await bounded(binding, from);
    return result && "kind" in result ? null : result;
  };
  const match = async (binding: NamedImport, from: string): Promise<Match | undefined> => (await probe(binding, from)) ?? undefined;
  return Object.assign(match, { probe, bounded });
}
