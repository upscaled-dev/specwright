import type * as t from "@babel/types";
import type { MapNode } from "../webview/framework-map-protocol";
import { bareTarget, bodyWrites, handlerBindings, inCurrentBody, type Bindings, type SourceBindings, type SourceCallable } from "./bindings";
import { referenceResolutionLimit, syntax } from "./handlers";
import { member } from "./registrations";

export function fixtureUse(handler: SourceCallable, bindings: Bindings) {
  const continuation = handler.params[1];
  if (continuation?.type !== "Identifier" || bindings.get(continuation.name)?.kind !== "fixture use") {return undefined;}
  const { body } = handler;
  const direct = body.type === "BlockStatement"
    ? body.body.flatMap(statement => {
      if (statement.type === "ExpressionStatement") {return [statement.expression];}
      if (statement.type === "ReturnStatement" && statement.argument) {return [statement.argument];}
      return [];
    })
    : [body];
  for (const expression of direct) {
    const call = bareTarget(expression.type === "AwaitExpression" ? expression.argument : expression);
    if (call.type !== "CallExpression" || call.callee.type !== "Identifier" || call.callee.name !== continuation.name
      || call.arguments.length !== 1) {continue;}
    for (const node of syntax(body, () => true)) {
      if (node.type === "Identifier" && node.name === continuation.name && node !== call.callee) {return undefined;}
    }
    return call;
  }
  return undefined;
}

export function fixtureConstruction(handler: SourceCallable, scope: SourceBindings) {
  const value = fixtureUse(handler, scope.bindings)?.arguments[0];
  const initializer = value && bareTarget(value);
  return initializer?.type === "NewExpression" && initializer.callee.type === "Identifier"
    ? { initializer, constructor: initializer.callee.name } : undefined;
}

export function stableFixtureReceivers(
  handler: SourceCallable, local: SourceBindings, calls: readonly (t.CallExpression | t.OptionalCallExpression)[],
) {
  const names = new Set<string>();
  const receivers = new Set<t.Node>();
  for (const call of calls) {
    const object = call.type === "CallExpression" ? member(call)?.object : undefined;
    if (object?.type !== "Identifier" || local.bindings.get(object.name)?.kind !== "fixture" || local.writes.hasWrites(object.name)) {continue;}
    names.add(object.name);
    receivers.add(object);
  }
  if (names.size) {
    // A receiver passed to another body or alias may be changed before the mapped call.
    for (const node of syntax(handler.body, () => true)) {
      if (node.type === "Identifier" && !receivers.has(node)) {names.delete(node.name);}
    }
  }
  return names;
}

export function constructorReference(name: string, local: SourceBindings, module: SourceBindings) {
  let scope = local;
  for (let depth = 0; depth <= 32; depth++) {
    if (!scope.bindings.has(name)) {scope = module;}
    const binding = scope.bindings.get(name);
    if (binding?.kind !== "alias") {return binding ?? null;}
    name = binding.name;
  }
  return referenceResolutionLimit;
}

export type ConstructorWrite = { local: SourceBindings; owner: SourceBindings; file: string; enclosing: readonly SourceBindings[] };

export function constructorWrite(local: SourceBindings, owner: SourceBindings, file: string, enclosing: readonly SourceBindings[] = []): ConstructorWrite | undefined {
  for (const name of local.writes.constructorWrites()) {
    const binding = constructorReference(name, local, owner);
    if (binding?.kind === "class" || binding?.kind === "import" || binding?.kind === "limit") {return { local, owner, file, enclosing };}
  }
  return undefined;
}

export type FixtureWrites = Map<string, { fixture: MapNode | undefined; alias: string; writes: ReturnType<typeof bodyWrites>; escaped: boolean }[]>;

export function inspectConsumerWrites(changes: FixtureWrites, handler: SourceCallable, fixtures?: ReadonlyMap<string, MapNode>,
  inspectEscapes = false): SourceBindings {
  const { bindings } = handlerBindings(handler, "bdd consumer");
  const writes = bodyWrites(handler.body);
  const exposed = new Set<string>();
  if (inspectEscapes && [...bindings.values()].some(binding => binding?.kind === "fixture" || binding?.kind === "request")) {
    const memberObjects = new Set<t.Node>();
    const references: t.Identifier[] = [];
    for (const node of syntax(handler.body, inCurrentBody)) {
      if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
        if (!node.computed) {memberObjects.add(node.property);}
        if (node.computed || node.property.type !== "Identifier" || node.property.name !== "request") {memberObjects.add(node.object);}
      }
      if (node.type === "NewExpression" && node.callee.type === "Identifier") {
        // The call inspector separately verifies the class and the request parameter.
        for (const arg of node.arguments) {
          if (arg.type === "Identifier" && bindings.get(arg.name)?.kind === "request") {memberObjects.add(arg);}
        }
      }
      if (node.type === "Identifier") {
        const kind = bindings.get(node.name)?.kind;
        if (kind === "fixture" || kind === "request") {references.push(node);}
      }
    }
    for (const node of references) {if (!memberObjects.has(node)) {exposed.add(node.name);}}
  }
  for (const [alias, binding] of bindings) {
    const name = binding?.kind === "fixture" ? binding.name : inspectEscapes && binding?.kind === "request" ? "request" : undefined;
    const escaped = exposed.has(alias);
    if (!name || !escaped && !writes.hasWrites(alias) && !writes.hasWrites(`${alias}.request`)) {continue;}
    const change = { fixture: fixtures?.get(name), alias, writes, escaped };
    const entries = changes.get(name);
    if (entries) {entries.push(change);}
    else {changes.set(name, [change]);}
  }
  return { bindings, writes };
}
