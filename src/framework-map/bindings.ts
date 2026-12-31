import type * as t from "@babel/types";
import { namedImport, syntax, type namedStepHandlers } from "./handlers";

export type InlineHandler = t.ArrowFunctionExpression | t.FunctionExpression;
export type SourceCallable = InlineHandler | t.FunctionDeclaration | t.ObjectMethod;
type Binding =
  | { kind: "class"; declaration: t.ClassDeclaration }
  | { kind: "instance"; initializer: t.NewExpression }
  | { kind: "import"; source: string; name: string }
  | { kind: "step"; keyword: string; defaultTags: string | null | undefined }
  | { kind: "request" | "fixture use" }
  | null;
export type Bindings = Map<string, Binding>;
export type SourceBindings = { bindings: Bindings; writes: BodyWrites };
type ReceiverScope = {
  bindings: Pick<Bindings, "has" | "get">;
  writes: Pick<BodyWrites, "hasMember" | "hasConstructorWrite">;
};

export function inCurrentBody(node: t.Node): boolean {
  switch (node.type) {
    case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
    case "ClassDeclaration": case "ClassExpression": case "ObjectMethod": case "TSModuleDeclaration": case "WithStatement":
      return false;
    default: return true;
  }
}

export function isInvocation(node: t.Node) {
  return node.type === "CallExpression" || node.type === "OptionalCallExpression"
    || node.type === "NewExpression" || node.type === "TaggedTemplateExpression";
}

export function constructionMayInvoke(declaration: t.ClassDeclaration) {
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

export function bind(bindings: Bindings, name: string, binding: Binding): void {
  bindings.set(name, bindings.has(name) ? null : binding);
}

export function bareTarget(node: t.Node): t.Node {
  switch (node.type) {
    case "ParenthesizedExpression": case "TSAsExpression": case "TSNonNullExpression": case "TSSatisfiesExpression": case "TSTypeAssertion":
      return bareTarget(node.expression);
    default: return node;
  }
}

function* patternTargets(input: t.Node): Iterable<t.Identifier | t.MemberExpression> {
  const pattern = bareTarget(input);
  switch (pattern.type) {
    case "Identifier": case "MemberExpression": yield pattern; break;
    case "AssignmentPattern": yield* patternTargets(pattern.left); break;
    case "RestElement": yield* patternTargets(pattern.argument); break;
    case "ArrayPattern":
      for (const item of pattern.elements) {
        if (item) {yield* patternTargets(item);}
      }
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        yield* patternTargets(prop);
      }
      break;
    case "ObjectProperty": yield* patternTargets(pattern.value); break;
  }
}

function blockPattern(bindings: Bindings, pattern: t.Node, fixtures = false): string[] {
  const names: string[] = [];
  const input = pattern.type === "AssignmentPattern" ? pattern.left : pattern;
  let requests: Set<t.Identifier> | undefined;
  if (fixtures && input.type === "ObjectPattern") {
    for (const prop of input.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) {continue;}
      const name = prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "StringLiteral" ? prop.key.value : undefined;
      if (name !== undefined) {names.push(name);}
      if (pattern === input && name === "request" && prop.key.type === "Identifier" && prop.value.type === "Identifier") {
        (requests ??= new Set()).add(prop.value);
      }
    }
  }
  for (const target of patternTargets(pattern)) {
    if (target.type === "Identifier") {bind(bindings, target.name, requests?.has(target) ? { kind: "request" } : null);}
  }
  return names;
}

export function bindDeclaration(bindings: Bindings, statement: t.Node): void {
  if (statement.type === "ClassDeclaration" && statement.id) {
    bind(bindings, statement.id.name, { kind: "class", declaration: statement });
  } else if ((statement.type === "FunctionDeclaration" || statement.type === "TSImportEqualsDeclaration"
    || statement.type === "TSEnumDeclaration" || statement.type === "TSModuleDeclaration" || statement.type === "TSDeclareFunction")
    && statement.id?.type === "Identifier") {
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

export function fixtureNames({ params }: SourceCallable) {
  const first = params[0];
  return first ? blockPattern(new Map(), first, true) : [];
}

function constantDeclarations(statement: t.Statement) {
  const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const" ? declaration.declarations : [];
}

export function moduleInitializers({ program, writes }: { program: t.Program; writes: BodyWrites }) {
  const names = new Map<string, t.Node>();
  const offsets = new Map<number, t.Node>();
  for (const statement of program.body) {
    for (const { id, init } of constantDeclarations(statement)) {
      if (id.type !== "Identifier" || !init || writes.hasName(id.name)) {continue;}
      names.set(id.name, init);
      if (typeof init.start === "number") {offsets.set(init.start, init);}
    }
  }
  return { names, offsets };
}

export function constantValue(names: ReadonlyMap<string, t.Node>, value: t.Node): t.Node {
  let node = bareTarget(value);
  const seen = new Set<string>();
  while (node.type === "Identifier" && seen.size < 32 && !seen.has(node.name)) {
    const initializer = names.get(node.name);
    if (!initializer) {break;}
    seen.add(node.name);
    node = bareTarget(initializer);
  }
  return node;
}

type ModuleExports = ReturnType<typeof namedStepHandlers>["exports"];

export function moduleScope(program: t.Program): { bindings: Bindings; exports: ModuleExports } {
  const bindings: Bindings = new Map();
  const exports: ModuleExports = new Map();
  const localExports = new Map<string, string>();
  const constants = new Map<string, t.Node>();
  for (const statement of program.body) {
    for (const { id, init } of constantDeclarations(statement)) {
      const entries = id.type === "Identifier" && init ? [[id, init] as const]
        : id.type === "ObjectPattern" ? id.properties.flatMap(item =>
          (item.type === "ObjectProperty" && item.value.type === "Identifier" ? [[item.value, item.value] as const] : [])) : [];
      for (const [local, site] of entries) {
        constants.set(local.name, site);
        if (statement.type === "ExportNamedDeclaration") {localExports.set(local.name, local.name);}
      }
    }
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        const imported = namedImport(statement, specifier);
        bind(bindings, specifier.local.name, imported ? { kind: "import", ...imported } : null);
      }
    } else if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type") {
      const declaration = statement.declaration;
      if (declaration) {bindDeclaration(bindings, declaration);}
      if (declaration?.type === "ClassDeclaration" && declaration.id) {
        localExports.set(declaration.id.name, declaration.id.name);
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ExportSpecifier" && specifier.exportKind !== "type" && specifier.exported.type === "Identifier") {
          const { exported, local } = specifier;
          if (statement.source) {exports.set(exported.name, { source: statement.source.value, name: local.name });}
          else {localExports.set(exported.name, local.name);}
        }
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      bindDeclaration(bindings, statement.declaration);
    } else {
      bindDeclaration(bindings, statement);
    }
  }
  for (const [name, local] of localExports) {
    const binding = bindings.get(local);
    if (binding?.kind === "import") {exports.set(name, binding);}
    const declaration = binding?.kind === "class" ? binding.declaration : constants.get(local);
    if (!declaration) {continue;}
    const { start, end, loc } = declaration;
    if (typeof start !== "number" || typeof end !== "number" || !loc) {continue;}
    const { line, column } = loc.start;
    exports.set(name, { name: local, line, column, span: { start, end, line, column } });
  }
  return { bindings, exports };
}

export function handlerBindings(handler: SourceCallable, fixture = false) {
  const bindings: Bindings = new Map();
  const fixtures = handler.params.flatMap((param, index) => {
    if (fixture && index === 1 && param.type === "Identifier") {bind(bindings, param.name, { kind: "fixture use" }); return [];}
    return blockPattern(bindings, param, index === 0);
  });
  if (handler.type === "FunctionExpression" && handler.id) {bind(bindings, handler.id.name, null);}
  const direct = new Set<t.Node>(handler.body.type === "BlockStatement" ? handler.body.body : []);
  // Nested block bindings can shadow a direct receiver. Leave that name unresolved.
  for (const node of syntax(handler.body, inCurrentBody)) {
    if (direct.has(node)) {
      bindDeclaration(bindings, node);
    } else if (node.type === "VariableDeclaration") {
      for (const declaration of node.declarations) {blockPattern(bindings, declaration.id);}
    } else if (node.type === "ClassDeclaration" && node.id) {
      bind(bindings, node.id.name, null);
    } else if (node.type === "CatchClause" && node.param) {
      blockPattern(bindings, node.param);
    } else {
      bindDeclaration(bindings, node);
    }
  }
  return { bindings, fixtures };
}

export function newReceiver(
  object: t.Expression, method: string, local: SourceBindings, module: ReceiverScope, call: t.CallExpression,
) {
  if (object.type === "NewExpression" && object.callee.type === "Identifier") {
    return { initializer: object, binding: constructorBinding(object.callee.name, method, local, module) };
  }
  if (object.type !== "Identifier") {return undefined;}
  const fromLocal = local.bindings.has(object.name);
  const binding = (fromLocal ? local : module).bindings.get(object.name);
  if (binding?.kind !== "instance" || binding.initializer.callee.type !== "Identifier"
    || local.writes.hasMember(object.name, method) || (!fromLocal && module.writes.hasMember(object.name, method))
    || (fromLocal && (binding.initializer.start ?? 0) > (call.start ?? 0))) {return undefined;}
  return { initializer: binding.initializer, binding: constructorBinding(binding.initializer.callee.name, method, local, module, fromLocal) };
}

function constructorBinding(name: string, method: string, local: SourceBindings, module: ReceiverScope, useLocal = true): Binding {
  const localName = local.bindings.has(name);
  const fromLocal = useLocal && localName;
  if ((!localName || fromLocal) && local.writes.hasConstructorWrite(name, method)) {return null;}
  return fromLocal ? local.bindings.get(name) ?? null : importedClassBinding(module, name, method);
}

export function importedClassBinding(module: ReceiverScope, name: string, method: string): Binding {
  return module.writes.hasConstructorWrite(name, method) ? null : module.bindings.get(name) ?? null;
}

function propertyName(node: t.MemberExpression): string | undefined {
  if (!node.computed && node.property.type === "Identifier") {return node.property.name;}
  return node.property.type === "StringLiteral" ? node.property.value : undefined;
}

function receiverName(node: t.Node): string | undefined {
  const receiver = bareTarget(node);
  return receiver.type === "Identifier" ? receiver.name : receiver.type === "ThisExpression" ? "this" : undefined;
}

class BodyWrites {
  private readonly names = new Set<string>();
  private readonly members = new Map<string, Set<string | undefined>>();

  public add(target: t.Identifier | t.MemberExpression, shadowed: ReadonlySet<string>): void {
    if (target.type === "Identifier") {
      if (!shadowed.has(target.name)) {this.names.add(target.name);}
      return;
    }
    const object = bareTarget(target.object);
    let root = receiverName(object);
    let path: string | undefined;
    if (object.type === "MemberExpression") {
      root = receiverName(object.object);
      const key = propertyName(object);
      const relevant = root === "this" || key === "request" ? "request" : "prototype";
      if (key !== undefined && key !== relevant) {return;}
      path = relevant;
    }
    if (!root || shadowed.has(root)) {return;}
    const key = path ? `${root}.${path}` : root;
    let names = this.members.get(key);
    if (!names) {this.members.set(key, names = new Set());}
    names.add(propertyName(target));
  }

  public hasName(name: string): boolean {return this.names.has(name);}

  public hasWrites(name: string): boolean {return this.hasName(name) || this.members.has(name);}

  public hasMember(object: string, member: string): boolean {
    const names = this.members.get(object);
    return this.hasName(object) || names?.has(undefined) === true || names?.has(member) === true;
  }

  public hasConstructorWrite(name: string, method: string): boolean {
    return this.hasMember(name, "prototype") || this.hasMember(`${name}.prototype`, method);
  }
}

function introducesScope(node: t.Node): boolean {
  return node.type === "BlockStatement" || node.type === "CatchClause" || node.type === "SwitchStatement"
    || node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement";
}

type RequestInjection = { assignment: t.AssignmentExpression; member: t.MemberExpression; parameter: string };

function requestInjection(constructor: t.ClassMethod): RequestInjection | undefined {
  if (constructor.kind !== "constructor") {return undefined;}
  const parameters = new Set(constructor.params.flatMap((param) => (param.type === "Identifier" ? [param.name] : [])));
  for (const statement of constructor.body.body) {
    if (statement.type !== "ExpressionStatement" || statement.expression.type !== "AssignmentExpression") {continue;}
    const assignment = statement.expression;
    const { left, right } = assignment;
    if (assignment.operator === "=" && left.type === "MemberExpression" && left.object.type === "ThisExpression"
      && propertyName(left) === "request" && right.type === "Identifier" && parameters.has(right.name)) {
      return { assignment, member: left, parameter: right.name };
    }
  }
  return undefined;
}

export function playwrightRequestParameter(declaration: t.ClassDeclaration): number {
  // Accessors and competing declarations can redirect this.request.
  const fields = declaration.body.body;
  if (fields.some(item => "key" in item && !item.static && ("computed" in item && item.computed
    || !(item.type === "ClassProperty" && !item.value) && (item.key.type === "Identifier" && item.key.name === "request"
      || item.key.type === "StringLiteral" && item.key.value === "request")))) {return -1;}
  const constructor = fields.find(item => item.type === "ClassMethod" && item.kind === "constructor");
  if (constructor?.type !== "ClassMethod") {return -1;}
  const injection = requestInjection(constructor);
  const property = constructor.params.findIndex(param => {
    if (param.type !== "TSParameterProperty") {return false;}
    const name = param.parameter.type === "AssignmentPattern" ? param.parameter.left : param.parameter;
    return name.type === "Identifier" && name.name === "request";
  });
  if (property >= 0) {return injection ? -1 : property;}
  return constructor.params.findIndex(param => param.type === "Identifier" && param.name === injection?.parameter);
}

export function classWrites(declaration: t.ClassDeclaration): BodyWrites {
  const writes = new BodyWrites();
  for (const item of declaration.body.body) {
    if (!("static" in item) || item.static) {continue;}
    if (item.type === "ClassMethod" || item.type === "ClassPrivateMethod") {
      bodyWrites(item.body, writes, item.type === "ClassMethod" ? requestInjection(item) : undefined);
    } else if ("value" in item && item.value) {
      bodyWrites(item.value, writes);
    }
  }
  return writes;
}

export function bodyWrites(root: t.Node, writes = new BodyWrites(), injection?: RequestInjection): BodyWrites {
  const shadowed = new Set<string>();
  let parameterReassigned = false;
  function visit(scope: t.Node): void {
    const children: t.Node[] = [];
    const declarations: Bindings = new Map();
    const writesHere: t.Node[] = [];
    for (const node of syntax(scope, (node) => node === scope || (inCurrentBody(node) && !introducesScope(node)))) {
      if (node !== scope && introducesScope(node)) {children.push(node); continue;}
      if (node !== injection?.assignment && (node.type === "AssignmentExpression" || node.type === "ForInStatement" || node.type === "ForOfStatement")) {
        writesHere.push(node.left);
      } else if (node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete")) {
        writesHere.push(node.argument);
      }
      if (node.type === "VariableDeclaration" && node.kind === "var") {
        if (root.type === "Program") {writesHere.push(...node.declarations.map(({ id }) => id));}
      } else if (scope !== root) {
        if (node.type === "CatchClause" && node.param) {blockPattern(declarations, node.param);}
        else {bindDeclaration(declarations, node);}
      }
    }
    const added = [...declarations.keys()].filter((name) => !shadowed.has(name));
    for (const name of added) {shadowed.add(name);}
    for (const pattern of writesHere) {
      for (const target of patternTargets(pattern)) {
        if (target.type === "Identifier" && target.name === injection?.parameter && !shadowed.has(target.name)) {
          parameterReassigned = true;
        }
        writes.add(target, shadowed);
      }
    }
    for (const child of children) {visit(child);}
    for (const name of added) {shadowed.delete(name);}
  }
  visit(root);
  if (injection && parameterReassigned) {writes.add(injection.member, shadowed);}
  return writes;
}
