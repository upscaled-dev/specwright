import { parse } from "@babel/parser";
import type * as t from "@babel/types";
import { PROOF_LIMITS, requireProof, type Declaration } from "./evidence";

export interface ProofConfig {
  readonly testDir: string;
  readonly projects: readonly string[];
  readonly repeats: number;
  readonly retries: number;
}

function statements(bytes: Buffer): readonly t.Statement[] {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const { program } = parse(text, { sourceType: "script", attachComment: false });
  requireProof(!program.interpreter, "the CommonJS file must not begin with an interpreter directive.");
  return program.body;
}

function member(node: t.Node | undefined, owner: string, name: string): boolean {
  return node?.type === "MemberExpression" && !node.computed &&
    node.object.type === "Identifier" && node.object.name === owner &&
    node.property.type === "Identifier" && node.property.name === name;
}

function literalProperties(node: t.Node | undefined, keys: readonly string[]): ReadonlyMap<string, t.Node> {
  requireProof(node?.type === "ObjectExpression", "config options must be a literal object.");
  const properties = new Map<string, t.Node>();
  for (const property of node.properties) {
    requireProof(property.type === "ObjectProperty" && !property.computed && !property.shorthand &&
      (property.key.type === "Identifier" || property.key.type === "StringLiteral"),
    "config options must be literal properties.");
    const key = property.key.type === "Identifier" ? property.key.name : property.key.value;
    requireProof(keys.includes(key) && !properties.has(key), `the config option "${key}" is unsupported or repeated.`);
    properties.set(key, property.value);
  }
  return properties;
}

function numberOption(options: ReadonlyMap<string, t.Node>, name: string, min: number, max: number): number {
  const option = options.get(name);
  if (!option) {return min;}
  requireProof(option.type === "NumericLiteral" && Number.isInteger(option.value) &&
    option.value >= min && option.value <= max, `the config option "${name}" must be an integer from ${min} to ${max}.`);
  return option.value;
}

function title(node: t.Node | undefined): string {
  requireProof(node?.type === "StringLiteral" && node.value.length > 0 &&
    Buffer.byteLength(node.value) <= PROOF_LIMITS.titleBytes, "test, suite and project names must be bounded nonempty string literals.");
  return node.value;
}

export function admitConfig(bytes: Buffer): ProofConfig {
  const body = statements(bytes);
  const statement = body[0];
  const assignment = statement?.type === "ExpressionStatement" ? statement.expression : undefined;
  requireProof(body.length === 1 && assignment?.type === "AssignmentExpression" && assignment.operator === "=" &&
    member(assignment.left, "module", "exports"), "the CommonJS config must export one literal object.");
  const options = literalProperties(assignment.right, ["testDir", "workers", "projects", "repeatEach", "retries"]);
  numberOption(options, "workers", 1, 1);
  const testDir = options.get("testDir");
  requireProof(!testDir || testDir.type === "StringLiteral", "testDir must be a relative directory literal.");
  const projectList = options.get("projects");
  let projects = [""];
  if (projectList) {
    requireProof(projectList.type === "ArrayExpression" && projectList.elements.length > 0 &&
      projectList.elements.length <= PROOF_LIMITS.projects, "projects must be a bounded nonempty literal array.");
    projects = projectList.elements.map((element) => title(literalProperties(element ?? undefined, ["name"]).get("name")));
    requireProof(new Set(projects).size === projects.length, "project names must be distinct.");
  }
  return {
    testDir: testDir?.value ?? ".",
    projects,
    repeats: numberOption(options, "repeatEach", 1, PROOF_LIMITS.repeats),
    retries: numberOption(options, "retries", 0, PROOF_LIMITS.retries),
  };
}

function isTestImport(statement: t.Statement | undefined): boolean {
  if (statement?.type !== "VariableDeclaration" || statement.kind !== "const" || statement.declarations.length !== 1) {return false;}
  const declaration = statement.declarations[0];
  if (declaration?.id.type !== "ObjectPattern" || declaration.id.properties.length !== 1) {return false;}
  const field = declaration.id.properties[0];
  const call = declaration.init;
  if (field?.type !== "ObjectProperty" || !field.shorthand || field.computed || field.key.type !== "Identifier" ||
    field.key.name !== "test" || field.value.type !== "Identifier" || field.value.name !== "test" ||
    call?.type !== "CallExpression" || call.callee.type !== "Identifier" || call.callee.name !== "require" ||
    call.arguments.length !== 1) {return false;}
  const dependency = call.arguments[0];
  return dependency?.type === "StringLiteral" && dependency.value === "@playwright/test";
}

export function admitSpec(bytes: Buffer): readonly Declaration[] {
  const [binding, ...registrations] = statements(bytes);
  requireProof(isTestImport(binding), "the spec must begin with const { test } = require('@playwright/test').");
  const declarations: Declaration[] = [];
  function visit(body: readonly t.Statement[], suites: readonly string[]): void {
    requireProof(suites.length <= PROOF_LIMITS.nesting, "the suite nesting limit was exceeded.");
    for (const statement of body) {
      const call = statement.type === "ExpressionStatement" ? statement.expression : undefined;
      requireProof(call?.type === "CallExpression" && call.arguments.length === 2,
        "only direct test and test.describe registrations are supported.");
      const [name, callback] = call.arguments;
      const titlePath = [...suites, title(name)];
      requireProof(callback?.type === "ArrowFunctionExpression" ||
        (callback?.type === "FunctionExpression" && !callback.generator), "registration requires a direct inline function.");
      if (member(call.callee, "test", "describe")) {
        requireProof(!callback.async && callback.params.length === 0 && callback.body.type === "BlockStatement",
          "describe requires a synchronous zero-parameter block.");
        visit(callback.body.body, titlePath);
      } else {
        const [fixtures, info] = callback.params;
        requireProof(call.callee.type === "Identifier" && call.callee.name === "test" && callback.params.length <= 2 &&
          (!fixtures || (fixtures.type === "ObjectPattern" && fixtures.properties.length === 0)) &&
          (!info || info.type === "Identifier") && call.loc,
        "only direct tests with an optional empty fixture pattern and test info parameter are supported.");
        requireProof(declarations.length < PROOF_LIMITS.cases, "the declaration limit was exceeded.");
        declarations.push({ titlePath, line: call.loc.start.line, column: call.loc.start.column + 1 });
      }
    }
  }
  visit(registrations, []);
  requireProof(declarations.length > 0, "the spec declares no supported tests.");
  return declarations;
}
