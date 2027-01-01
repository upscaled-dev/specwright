import type * as t from "@babel/types";
import { bareTarget, type Bindings } from "./bindings";
import { namedImport, staticKey, syntax } from "./handlers";
import type { StepRegistration } from "./matching";

export interface RegistrationCall {
  rawPattern: string;
  definition: StepRegistration;
}

export const REGISTRATIONS = new Set(["Given", "When", "Then", "Step"]);
export const HOOKS = new Set(["Before", "After", "BeforeAll", "AfterAll", "BeforeStep", "AfterStep",
  "BeforeScenario", "AfterScenario", "BeforeWorker", "AfterWorker"]);
const CUCUMBER = "@cucumber/cucumber";
export const BDD_PACKAGE = "playwright-bdd";

export function staticProperty(object: t.ObjectExpression, name: string): t.Node | null | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (!property || property.type === "SpreadElement" || property.computed) {return null;}
    const key = property.key.type === "Identifier" ? property.key.name
      : property.key.type === "StringLiteral" ? property.key.value : undefined;
    if (key === name) {return property.type === "ObjectProperty" ? property.value : null;}
  }
  return undefined;
}

export function literalString(node: t.Node | null | undefined): string | undefined {
  if (node?.type === "StringLiteral") {return node.value;}
  if (node?.type === "TemplateLiteral" && !node.expressions.length) {return node.quasis[0]?.value.cooked ?? undefined;}
  return undefined;
}

export function bddCallName(call: t.CallExpression, bindings: Bindings): string | undefined {
  const binding = call.callee.type === "Identifier" ? bindings.get(call.callee.name) : undefined;
  return binding?.kind === "import" && binding.source === BDD_PACKAGE ? binding.name : undefined;
}

function constantCalls(program: t.Program) {
  return program.body.flatMap((statement) => {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {return [];}
    return declaration.declarations.flatMap(({ id, init }) => (init?.type === "CallExpression" ? [{ id, call: init }] : []));
  });
}

export function destructuredCalls(program: t.Program) {
  return constantCalls(program).flatMap(({ id, call }) => (id.type === "ObjectPattern" ? [{ pattern: id, call }] : []));
}

export function requireSource(node: t.Node | null | undefined, bindings?: Bindings): string | undefined {
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier" || node.callee.name !== "require"
    || bindings?.has("require") || node.arguments.length !== 1) {return undefined;}
  return literalString(node.arguments[0]);
}

export function factoryDefaultTags(call: t.CallExpression): string | null | undefined {
  const [test, options] = call.arguments;
  const tags = test?.type === "SpreadElement" ? null
    : options?.type === "ObjectExpression" ? staticProperty(options, "tags")
      : options === undefined || options.type === "NullLiteral" ? undefined : null;
  return tags === undefined ? undefined : literalString(tags) ?? null;
}

export function bindBddFactories(program: t.Program, bindings: Bindings): void {
  const destructuring = destructuredCalls(program);
  for (const { pattern, call } of destructuring) {
    if (requireSource(call, bindings) !== BDD_PACKAGE) {continue;}
    for (const property of pattern.properties) {
      if (property.type === "ObjectProperty" && !property.computed && property.key.type === "Identifier"
        && property.value.type === "Identifier") {
        bindings.set(property.value.name, { kind: "import", source: BDD_PACKAGE, name: property.key.name });
      }
    }
  }
  for (const { pattern, call } of destructuring) {
    if (bddCallName(call, bindings) !== "createBdd") {continue;}
    const defaultTags = factoryDefaultTags(call);
    for (const property of pattern.properties) {
      if (property.type === "ObjectProperty" && !property.computed && property.key.type === "Identifier"
        && REGISTRATIONS.has(property.key.name) && property.value.type === "Identifier") {
        bindings.set(property.value.name, { kind: "step", keyword: property.key.name, defaultTags });
      }
    }
  }
}

export function registration(call: t.CallExpression, source: string, bindings: Bindings): RegistrationCall | undefined {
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

export function member(call: t.CallExpression): { object: t.Expression; name: string } | undefined {
  const { callee } = call;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return { object: callee.object, name: callee.property.name };
  }
  return undefined;
}

export interface BddOrigin {
  file: string;
  call: t.CallExpression;
}

export type Registrar = { name: string; origin?: BddOrigin };
export type HookRegistration = Registrar & {
  call: t.CallExpression;
  body: t.Node | undefined;
  tags: string | undefined;
  defaultTags: string | undefined;
  unverifiedTags: boolean;
  title: string;
};

export function hookOptions(call: t.CallExpression) {
  const [first, second] = call.arguments;
  const options = second && first?.type === "ObjectExpression" ? first : undefined;
  const tagOption = options ? staticProperty(options, "tags") : second ? first : undefined;
  const tags = literalString(tagOption);
  return { body: second ?? first, tags, unverifiedTags: tagOption !== undefined && tags === undefined,
    name: options && literalString(staticProperty(options, "name")) };
}

export function setupRegistrations(
  file: string, program: t.Program, bindings: Bindings, imported: ReadonlyMap<string, Registrar> = new Map(),
) {
  const safe = new Set<t.Node>();
  const factories = new Set<string>();
  const namespaces = new Set<string>();
  const registrars = new Map(imported);
  const bddObjects = new Map<string, BddOrigin>();
  const declarations = new Map<number, { registrar: Registrar; local: t.Identifier }>();
  const results = new Map<number, t.Identifier>();
  const origins = new Map<t.CallExpression, BddOrigin>();
  const invalid: t.Node[] = [];
  for (const [local, binding] of bindings) {
    if (binding?.kind !== "import") {continue;}
    if (binding.source === BDD_PACKAGE && binding.name === "createBdd") {factories.add(local);}
    if (binding.source === CUCUMBER && HOOKS.has(binding.name)) {registrars.set(local, { name: binding.name });}
  }
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration" || statement.type === "ExportNamedDeclaration") {
      for (const specifier of statement.specifiers) {
        if (statement.type === "ImportDeclaration" && statement.importKind !== "type"
          && statement.source.value === BDD_PACKAGE && specifier.type === "ImportNamespaceSpecifier") {
          namespaces.add(specifier.local.name);
        }
        if (specifier.type === "ImportSpecifier") {safe.add(specifier.imported);}
        if (specifier.type === "ImportSpecifier" || specifier.type === "ImportDefaultSpecifier" || specifier.type === "ImportNamespaceSpecifier") {
          safe.add(specifier.local);
        }
        if (specifier.type === "ExportSpecifier") {
          safe.add(specifier.exported);
          if (statement.type === "ExportNamedDeclaration" && (statement.source || factories.has(specifier.local.name))) {
            safe.add(specifier.local);
          }
        }
      }
    }
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {continue;}
    for (const { id, init } of declaration.declarations) {
      const source = requireSource(init, bindings);
      if (source) {
        if (source === BDD_PACKAGE && id.type === "Identifier") {namespaces.add(id.name);}
        if (id.type === "ObjectPattern") {
          for (const item of id.properties) {
            if (item.type === "ObjectProperty") {safe.add(item.key); safe.add(item.value);}
          }
        }
      }
      if (init?.type !== "CallExpression" || bddCallName(init, bindings) !== "createBdd") {continue;}
      const origin = { file, call: init };
      if (id.type === "Identifier") {
        bddObjects.set(id.name, origin);
        if (typeof init.start === "number") {results.set(init.start, id);}
        if (statement.type !== "ExportNamedDeclaration") {safe.add(id);}
      } else if (id.type === "ObjectPattern") {
        for (const item of id.properties) {
          if (item.type !== "ObjectProperty" || item.computed || item.key.type !== "Identifier"
            || item.value.type !== "Identifier" || (!HOOKS.has(item.key.name) && !REGISTRATIONS.has(item.key.name))) {
            invalid.push(item);
            continue;
          }
          const registrar = { name: item.key.name, origin };
          registrars.set(item.value.name, registrar);
          safe.add(item.key);
          safe.add(item.value);
          if (typeof item.value.start === "number") {declarations.set(item.value.start, { registrar, local: item.value });}
        }
      } else {continue;}
      safe.add(init.callee);
    }
  }
  const hooks = new Map<t.CallExpression, HookRegistration>();
  const nodes = [...syntax(program, () => true)];
  for (const node of nodes) {
    if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && memberName(node) === "createBdd") {
      const receiver = bareTarget(node.object);
      if ((receiver.type === "Identifier" && namespaces.has(receiver.name)) || requireSource(receiver, bindings) === BDD_PACKAGE) {
        invalid.push(node);
      }
    }
    if (node.type !== "CallExpression") {continue;}
    const target = member(node);
    const origin = target?.object.type === "Identifier" ? bddObjects.get(target.object.name) : undefined;
    const registrar = node.callee.type === "Identifier" ? registrars.get(node.callee.name)
      : origin && target && (HOOKS.has(target.name) || REGISTRATIONS.has(target.name)) ? { name: target.name, origin } : undefined;
    if (!registrar) {continue;}
    safe.add(node.callee);
    if (origin && target) {safe.add(target.object);}
    if (registrar.origin) {origins.set(node, registrar.origin);}
    if (!HOOKS.has(registrar.name)) {continue;}
    const { body, tags, name, unverifiedTags } = hookOptions(node);
    const defaults = registrar.origin && factoryDefaultTags(registrar.origin.call);
    const defaultTags = defaults ?? undefined;
    const title = [registrar.name, name === "" ? tags : name ?? tags].filter(Boolean).join(" ");
    hooks.set(node, { ...registrar, call: node, body, tags, defaultTags, unverifiedTags: unverifiedTags || defaults === null, title });
  }
  for (const node of nodes) {
    const key = staticKey(node);
    if (key) {safe.add(key);}
  }
  const tracked = (name: string) => factories.has(name) || bddObjects.has(name) || registrars.has(name);
  const escapes = nodes.filter((node) => node.type === "Identifier" && tracked(node.name) && !safe.has(node));
  return { hooks, origins, declarations, results, escapes: [...new Set<t.Node>([...invalid, ...escapes])] };
}

export function memberName(node: t.MemberExpression | t.OptionalMemberExpression): string | undefined {
  return !node.computed && node.property.type === "Identifier" ? node.property.name
    : node.computed && node.property.type === "StringLiteral" ? node.property.value : undefined;
}

export function* setupImports(program: t.Program, bindings: Bindings) {
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
      const source = statement.source.value;
      if (!statement.specifiers.length) {yield { source, site: statement };}
      for (const specifier of statement.specifiers) {
        const local = specifier.local.name;
        if (specifier.type === "ImportNamespaceSpecifier") {yield { source, local, site: specifier }; continue;}
        const binding = namedImport(statement, specifier);
        if (binding) {yield { ...binding, local, site: specifier };}
      }
    } else if (statement.type === "ExpressionStatement") {
      const source = requireSource(statement.expression, bindings);
      if (source) {yield { source, site: statement };}
    } else if (statement.type === "VariableDeclaration" && statement.kind === "const") {
      for (const { id, init } of statement.declarations) {
        const source = requireSource(init, bindings);
        if (!source) {continue;}
        if (id.type === "Identifier") {yield { source, local: id.name, site: id }; continue;}
        if (id.type !== "ObjectPattern") {continue;}
        for (const item of id.properties) {
          if (item.type !== "ObjectProperty" || item.computed || item.value.type !== "Identifier") {continue;}
          const name = item.key.type === "Identifier" ? item.key.name : literalString(item.key);
          if (name) {yield { source, name, local: item.value.name, site: item };}
        }
      }
    }
  }
}

export function setupImportUses(program: t.Program) {
  type Member = t.MemberExpression | t.OptionalMemberExpression;
  const calls = new Set<string>();
  const members = new Map<string, Map<string, { site: Member; called: boolean }>>();
  const results = new Map<string, t.CallExpression>();
  function recordMember(site: Member, called: boolean) {
    const name = memberName(site);
    if (site.object.type !== "Identifier" || !name) {return;}
    let known = members.get(site.object.name);
    if (!known) {members.set(site.object.name, known = new Map());}
    if (!known.has(name) || called) {known.set(name, { site, called });}
  }
  function recordCall(callee: t.Node) {
    if (callee.type === "Identifier") {calls.add(callee.name);}
    if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {recordMember(callee, true);}
  }
  for (const { id, call } of constantCalls(program)) {
    if (id.type === "Identifier") {results.set(id.name, call);}
    if (id.type === "ObjectPattern" && id.properties.some(item => {
      if (item.type !== "ObjectProperty" || item.computed) {return false;}
      const name = item.key.type === "Identifier" ? item.key.name : literalString(item.key);
      return name !== undefined && HOOKS.has(name);
    })) {recordCall(call.callee);}
  }
  for (const node of syntax(program, () => true)) {
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      const body = node.arguments.at(-1);
      if (body && (node.arguments.length <= 2 || node.arguments.some(arg => arg.type === "SpreadElement"))
        && !/^(?:StringLiteral|NumericLiteral|BooleanLiteral|NullLiteral|BigIntLiteral|RegExpLiteral|TemplateLiteral|ObjectExpression|ArrayExpression)$/.test(bareTarget(body).type)) {
        recordCall(node.callee);
      }
    }
    if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") {continue;}
    recordMember(node, false);
    const hook = memberName(node);
    if (!hook || !HOOKS.has(hook)) {continue;}
    const receiver = bareTarget(node.object);
    const factory = receiver.type === "CallExpression" || receiver.type === "OptionalCallExpression" ? receiver
      : receiver.type === "Identifier" ? results.get(receiver.name) : undefined;
    if (factory) {recordCall(factory.callee);}
  }
  return { calls, members };
}
