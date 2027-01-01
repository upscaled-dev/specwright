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
  | { kind: "fixture"; name: string }
  | { kind: "alias"; name: string }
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

function blockPattern(bindings: Bindings, pattern: t.Node, fixtures = false, receivers = false): string[] {
  const names: string[] = [];
  const input = pattern.type === "AssignmentPattern" ? pattern.left : pattern;
  const parameters = new Map<t.Identifier, Binding>();
  if (fixtures && input.type === "ObjectPattern") {
    for (const prop of input.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) {continue;}
      const name = prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "StringLiteral" ? prop.key.value : undefined;
      if (name !== undefined) {names.push(name);}
      if (pattern === input && name !== undefined && prop.value.type === "Identifier") {
        if (name === "request" && prop.key.type === "Identifier") {parameters.set(prop.value, { kind: "request" });}
        else if (receivers) {parameters.set(prop.value, { kind: "fixture", name });}
      }
    }
  }
  for (const target of patternTargets(pattern)) {
    if (target.type === "Identifier") {bind(bindings, target.name, parameters.get(target) ?? null);}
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
      if (statement.kind !== "const" || id.type !== "Identifier") {
        blockPattern(bindings, id);
      } else if (init?.type === "NewExpression") {
        bind(bindings, id.name, { kind: "instance", initializer: init });
      } else {
        const target = init && bareTarget(init);
        bind(bindings, id.name, target?.type === "Identifier" ? { kind: "alias", name: target.name } : null);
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

export function handlerBindings(handler: SourceCallable, role?: "fixture" | "bdd consumer") {
  const bindings: Bindings = new Map();
  const fixtures = handler.params.flatMap((param, index) => {
    if (role === "fixture" && index === 1 && param.type === "Identifier") {bind(bindings, param.name, { kind: "fixture use" }); return [];}
    return blockPattern(bindings, param, index === 0, role === "bdd consumer");
  });
  if (handler.type === "FunctionExpression" && handler.id) {bind(bindings, handler.id.name, null);}
  bindBodyDeclarations(bindings, handler.body);
  return { bindings, fixtures };
}

export function bindBodyDeclarations(bindings: Bindings, body: SourceCallable["body"]): void {
  const direct = new Set<t.Node>(body.type === "BlockStatement" ? body.body : []);
  // Nested block bindings can shadow a direct receiver. Leave that name unresolved.
  for (const node of syntax(body, inCurrentBody)) {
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

export function constructorBinding(name: string, method: string | undefined, local: SourceBindings, module: ReceiverScope, useLocal = true): Binding {
  const localName = local.bindings.has(name);
  const fromLocal = useLocal && localName;
  if ((!localName || fromLocal) && local.writes.hasConstructorWrite(name, method)) {return null;}
  return fromLocal ? local.bindings.get(name) ?? null : importedClassBinding(module, name, method);
}

export function importedClassBinding(module: ReceiverScope, name: string, method?: string): Binding {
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

  constructor(private readonly classBindings?: Bindings) {}

  private tracks(name: string, shadowed: ReadonlySet<string>, member = false): boolean {
    if (shadowed.has(name)) {return false;}
    if (!this.classBindings) {return true;}
    const binding = this.classBindings.get(name);
    return binding?.kind === "class" || member && (binding?.kind === "import" || binding?.kind === "alias");
  }

  public add(target: t.Identifier | t.MemberExpression, shadowed: ReadonlySet<string>): void {
    if (target.type === "Identifier") {
      if (this.tracks(target.name, shadowed)) {this.names.add(target.name);}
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
    if (!root || !this.tracks(root, shadowed, true)) {return;}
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

  public hasConstructorWrite(name: string, method?: string): boolean {
    return method === undefined ? this.hasName(name) : this.hasMember(name, "prototype") || this.hasMember(`${name}.prototype`, method);
  }

  public *constructorWrites(method?: string): Iterable<string> {
    yield* this.names;
    for (const receiver of this.members.keys()) {
      const prototype = receiver.endsWith(".prototype");
      if (prototype ? method === undefined || this.hasMember(receiver, method) : this.hasMember(receiver, "prototype")) {
        yield prototype ? receiver.slice(0, -".prototype".length) : receiver;
      }
    }
  }
}

function introducesScope(node: t.Node): boolean {
  return node.type === "BlockStatement" || node.type === "CatchClause" || node.type === "SwitchStatement"
    || node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement";
}

// These expressions run before entering the scope of a method, class or switch body.
function expressionsOutsideScope(node: t.Node): ReadonlySet<t.Node> | undefined {
  if (node.type === "SwitchStatement") {return new Set([node.discriminant]);}
  const key = "computed" in node && node.computed && "key" in node ? node.key : undefined;
  const decorators = "decorators" in node ? node.decorators : undefined;
  let expressions = decorators?.length ? new Set<t.Node>(decorators) : undefined;
  if (key) {(expressions ??= new Set()).add(key);}
  if ("params" in node) {
    for (const parameter of node.params) {
      const decorators = "decorators" in parameter ? parameter.decorators : undefined;
      for (const decorator of decorators ?? []) {(expressions ??= new Set()).add(decorator);}
    }
  }
  return expressions;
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
  let parameterReassigned = false;
  visitBodyWrites(root, (target, shadowed, source) => {
    if (source === injection?.assignment) {return;}
    if (target.type === "Identifier" && target.name === injection?.parameter && !shadowed.has(target.name)) {
      parameterReassigned = true;
    }
    writes.add(target, shadowed);
  });
  if (injection && parameterReassigned) {writes.add(injection.member, new Set());}
  return writes;
}

type WriteVisitor = (target: t.Identifier | t.MemberExpression, shadowed: ReadonlySet<string>, source: t.Node) => void;

export function visitMemberWrites(program: t.Program, callbacks: ReadonlySet<t.Node>,
  visit: (target: t.MemberExpression, shadowed: ReadonlySet<string>) => void): void {
  visitBodyWrites(program, (target, shadowed) => {
    if (target.type === "MemberExpression") {visit(target, shadowed);}
  }, node => callbacks.has(node));
}

export function classBindingWrites(root: t.Node, bindings: Bindings): BodyWrites {
  const writes = new BodyWrites(bindings);
  if (![...bindings.values()].some(binding => binding?.kind === "class" || binding?.kind === "import" || binding?.kind === "alias")) {return writes;}
  visitBodyWrites(root, (target, shadowed) => writes.add(target, shadowed), node => {
    switch (node.type) {
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression": case "ObjectMethod":
      case "ClassDeclaration": case "ClassExpression": case "ClassMethod": case "ClassPrivateMethod": case "StaticBlock":
      case "TSModuleBlock": case "WithStatement":
        return true;
      case "TSModuleDeclaration": return node.id.type === "Identifier" && !node.declare && !node.global;
      default: return false;
    }
  }, bindings);
  return writes;
}

function visitBodyWrites(root: t.Node, write: WriteVisitor, entersBody?: (node: t.Node) => boolean, classBindings?: Bindings): void {
  const shadowed = new Set<string>();
  const isBoundary = (node: t.Node) => introducesScope(node) || entersBody?.(node);
  function* scopeNodes(scope: t.Node, children: Map<t.Node, ReadonlySet<t.Node> | undefined>, outside?: ReadonlySet<t.Node>) {
    const roots = [scope];
    const descend = (node: t.Node) => !outside?.has(node) && (node === scope || inCurrentBody(node) && !isBoundary(node));
    for (const branch of roots) {
      for (const node of syntax(branch, descend)) {
        if (outside?.has(node)) {continue;}
        if (node !== scope && isBoundary(node)) {
          const expressions = expressionsOutsideScope(node);
          for (const expression of expressions ?? []) {roots.push(expression);}
          children.set(node, expressions);
        }
        yield node;
      }
    }
  }
  function visit(scope: t.Node, callbackBody = false, outside?: ReadonlySet<t.Node>): void {
    const children = new Map<t.Node, ReadonlySet<t.Node> | undefined>();
    const declarations: Bindings = new Map();
    const writesHere: [pattern: t.Node, source: t.Node][] = [];
    const callback = "params" in scope && "body" in scope ? scope : undefined;
    const binding = scope.type === "ClassDeclaration" && scope.id && classBindings?.get(scope.id.name);
    // The name inside a tracked class declaration still refers to that class.
    const trackedClass = binding && binding.kind === "class" && binding.declaration === scope;
    if ((scope.type === "FunctionDeclaration" || scope.type === "FunctionExpression" || scope.type === "TSModuleDeclaration"
      || scope.type === "ClassDeclaration" || scope.type === "ClassExpression") && scope.id?.type === "Identifier") {
      if (!trackedClass) {bind(declarations, scope.id.name, null);}
    }
    if (callback) {
      for (const param of callback.params) {blockPattern(declarations, param);}
    }
    if (callbackBody || scope.type === "StaticBlock" || scope.type === "TSModuleBlock") {
      for (const node of syntax(scope, node => inCurrentBody(node) || node.type === "WithStatement")) {
        if (node.type === "VariableDeclaration" && node.kind === "var") {bindDeclaration(declarations, node);}
      }
    }
    for (const node of scopeNodes(scope, children, outside)) {
      if (children.has(node)) {
        if (scope !== root) {bindDeclaration(declarations, node);}
        continue;
      }
      if (node.type === "AssignmentExpression" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
        writesHere.push([node.left, node]);
      } else if (node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete")) {
        writesHere.push([node.argument, node]);
      }
      if (node.type === "VariableDeclaration" && node.kind === "var") {
        if (root.type === "Program") {
          for (const { id } of node.declarations) {writesHere.push([id, node]);}
        }
      } else if (scope !== root && (node !== scope || !trackedClass)) {
        if (node.type === "CatchClause" && node.param) {blockPattern(declarations, node.param);}
        else {bindDeclaration(declarations, node);}
      }
    }
    const added = [...declarations.keys()].filter((name) => !shadowed.has(name));
    for (const name of added) {shadowed.add(name);}
    for (const [pattern, source] of writesHere) {
      for (const target of patternTargets(pattern)) {
        write(target, shadowed, source);
      }
    }
    for (const [child, expressions] of children) {visit(child, child === callback?.body, expressions);}
    for (const name of added) {shadowed.delete(name);}
  }
  visit(root);
}
