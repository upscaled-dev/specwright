import type * as t from "@babel/types";
import type { MapNode } from "../webview/framework-map-protocol";
import { bareTarget, bodyWrites, handlerBindings, moduleScope, type InlineHandler, type SourceBindings } from "./bindings";
import { namedImport, staticKey, syntax } from "./handlers";
import { frameworkMapLabel } from "./presentation";
import { member, memberName, requireSource, staticProperty } from "./registrations";
import { PLAYWRIGHT_PACKAGE } from "./setup";

const suiteDepthLimit = 32;

export function sourceSpan({ start, end, loc }: t.Node): MapNode["span"] {
  return typeof start === "number" && typeof end === "number" && loc
    ? { start, end, column: loc.start.column } : undefined;
}

type Declaration = { node: MapNode; handler: InlineHandler; enclosing: readonly SourceBindings[]; requestOverride: boolean };

const directMembers = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach", "describe", "fail", "fixme", "only",
  "setTimeout", "skip", "slow", "step"]);
const isTest = (node: t.Node): node is t.Identifier => node.type === "Identifier" && node.name === "test";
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

function overridesRequest(scope: t.Program | t.BlockStatement, callbacks: ReadonlySet<t.Node>,
  { tests, namespaces }: ReturnType<typeof playwrightBindings>): boolean {
  const supported = new Set<t.Node>();
  const references: t.Identifier[] = [];
  const testReceiver = (node: t.Node): t.Identifier | undefined => {
    const expression = bareTarget(node);
    if (expression.type === "Identifier" && tests.has(expression.name)) {return expression;}
    if (!isMember(expression)) {return undefined;}
    const name = memberName(expression);
    const namespace = bareTarget(expression.object);
    return (name === "test" || name === "default") && namespace.type === "Identifier" && namespaces.has(namespace.name)
      ? namespace : undefined;
  };
  for (const node of syntax(scope, item => !callbacks.has(item))) {
    const key = staticKey(node);
    if (key) {supported.add(key);}
    if (node.type === "ImportSpecifier") {supported.add(node.imported);}
    if (node.type === "ImportSpecifier" || node.type === "ImportNamespaceSpecifier" || node.type === "ImportDefaultSpecifier") {
      supported.add(node.local);
    }
    if (node.type === "Identifier" && (tests.has(node.name) || namespaces.has(node.name))) {references.push(node);}
    // Any CommonJS load can expose the same test instance to configuration.
    if (requireSource(node) === PLAYWRIGHT_PACKAGE || node.type === "TSExternalModuleReference"
      && node.expression.type === "StringLiteral" && node.expression.value === PLAYWRIGHT_PACKAGE) {return true;}
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {continue;}
    const callee = bareTarget(node.callee);
    const direct = testReceiver(callee);
    if (direct) {supported.add(direct); continue;}
    if (!isMember(callee)) {continue;}
    const name = memberName(callee);
    const object = bareTarget(callee.object);
    const configure = name === "configure" && isMember(object) && memberName(object) === "describe";
    const receiver = testReceiver(configure ? object.object : object);
    if (!receiver) {continue;}
    if (name === "use") {
      const [fixtures] = node.arguments;
      if (fixtures?.type !== "ObjectExpression" || staticProperty(fixtures, "request") !== undefined) {return true;}
      supported.add(receiver);
    } else if (configure || name && directMembers.has(name)) {
      supported.add(receiver);
    }
  }
  // An alias, dynamic member or escaped test instance can configure these fixtures.
  return references.some(ref => !supported.has(ref));
}

function registrationSite(statement: t.Statement) {
  if (statement.type !== "ExpressionStatement" || statement.expression.type !== "CallExpression") {return undefined;}
  const call = statement.expression;
  const target = member(call);
  const describe = target?.object.type === "Identifier" && target.object.name === "test" && target.name === "describe"
    && call.callee.type === "MemberExpression" && !call.callee.computed;
  if (!describe && !isTest(call.callee)) {return undefined;}
  const [title, handler] = call.arguments;
  const inline = call.arguments.length === 2 && title?.type === "StringLiteral"
    && (handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression")
    ? { title, handler } : undefined;
  return { call, describe, inline };
}

export function playwrightDeclarations(file: string, program: t.Program): {
  declarations: Declaration[];
  reasons: string[];
  module: SourceBindings;
} {
  const module = { bindings: moduleScope(program).bindings, writes: bodyWrites(program) };
  const binding = module.bindings.get("test");
  const declarations: Declaration[] = [];
  const reasons = new Set<string>();
  if (binding?.kind !== "import" || binding.source !== PLAYWRIGHT_PACKAGE || binding.name !== "test") {
    return { declarations, reasons: ["No direct test import from @playwright/test."], module };
  }
  const importedTests = playwrightBindings(program);

  const supported = new Set<t.Node>();
  const testBodies = new Set<t.Node>();
  function* visit(body: t.Program | t.BlockStatement, suites: readonly string[], scopes: readonly SourceBindings[],
    inheritedOverride = false): Generator<Declaration> {
    const sites = body.body.flatMap(statement => registrationSite(statement) ?? []);
    const callbacks = new Set(sites.flatMap(({ inline }) => (inline ? [inline.handler] : [])));
    const requestOverride = inheritedOverride || overridesRequest(body, callbacks, importedTests);
    if (requestOverride) {reasons.add("A request fixture override could not be verified.");}
    for (const { call, describe, inline } of sites) {
      supported.add(call);
      if (module.writes.hasName("test") || scopes.some(scope => scope.bindings.has("test") || scope.writes.hasName("test"))
        || describe && (module.writes.hasMember("test", "describe") || scopes.some(scope => scope.writes.hasMember("test", "describe")))) {
        reasons.add("A test or suite uses a shadowed or reassigned binding.");
        continue;
      }
      if (!inline) {
        reasons.add("A declaration has a dynamic title or uses an unsupported callback or options.");
        continue;
      }
      const { title, handler } = inline;
      const name = frameworkMapLabel(title.value);
      if (describe) {
        if (suites.length >= suiteDepthLimit || handler.body.type !== "BlockStatement" || handler.async || handler.params.length) {
          reasons.add("A suite uses an unsupported callback or exceeds the nesting limit.");
          continue;
        }
        const scope = { bindings: handlerBindings(handler).bindings, writes: bodyWrites(handler.body) };
        yield* visit(handler.body, [...suites, name], [...scopes, scope], requestOverride);
        continue;
      }
      const span = sourceSpan(call);
      if (!span || !call.loc) {continue;}
      testBodies.add(handler);
      yield {
        node: { type: "Playwright test", id: `playwright:${file}:${span.start}:${span.end}`,
          title: suites.length ? `${frameworkMapLabel(suites.join(" › "))} › ${name}` : name,
          file, line: call.loc.start.line, span },
        handler, enclosing: scopes, requestOverride,
      };
    }
  }
  for (const declaration of visit(program, [], [])) {declarations.push(declaration);}
  for (const call of syntax(program, node => !testBodies.has(node))) {
    if (call.type !== "CallExpression" || supported.has(call)) {continue;}
    const target = member(call);
    if (target?.object.type === "Identifier" && isTest(target.object) && target.name === "setTimeout") {continue;}
    const lookalike = call.callee.type === "Identifier" && /^(?:test|it|describe)$/.test(call.callee.name)
      || target?.object.type === "Identifier" && target.object.name === "test";
    const wrapper = call.arguments.some(arg => arg.type === "StringLiteral")
      && call.arguments.some(arg => arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression");
    if (lookalike || wrapper) {reasons.add("A wrapper, hook, modifier or nested declaration could not be mapped.");}
  }
  if (!declarations.length && !reasons.size) {reasons.add("No supported literal test declarations.");}
  return { declarations, reasons: [...reasons], module };
}
