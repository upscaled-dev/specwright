import { parse } from "@babel/parser";
import type * as t from "@babel/types";
import * as fs from "node:fs";
import * as path from "node:path";
import { inside, PROOF_LIMITS, requireProof, type Declaration } from "./evidence";

export interface ProofConfig {
  readonly testDir: string;
  readonly projects: readonly string[];
  readonly repeats: number;
  readonly retries: number;
}

export function proofTestDirectory(configFile: string, specFile: string, testDir: string): string {
  const configDirectory = path.dirname(configFile);
  const testDirectory = path.resolve(configDirectory, testDir);
  requireProof(testDir.length > 0 && !path.isAbsolute(testDir) &&
    (testDirectory === configDirectory || inside(configDirectory, testDirectory)) &&
    inside(testDirectory, specFile) && fs.realpathSync(testDirectory) === testDirectory,
  "testDir must be in the config directory and contain the selected spec.");
  return testDirectory;
}

function statements(bytes: Buffer, typescript: boolean): readonly t.Statement[] {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const { program, comments } = parse(text, {
    sourceType: typescript ? "module" : "script", plugins: typescript ? ["typescript"] : [], attachComment: false,
  });
  requireProof(!program.interpreter, "a source file must not begin with an interpreter directive.");
  requireProof(!typescript || !comments?.some(({ value }) => /^\s*[@#]\s*source(?:Mapping)?URL\s*=/u.test(value)),
    "TypeScript source map directives and source URL overrides are outside the proof.");
  return program.body;
}

function playwrightImports(statements: readonly t.Statement[]): ReadonlyMap<string, "type" | "value"> {
  const names = new Map<string, "type" | "value">();
  for (const statement of statements) {
    requireProof(statement.type === "ImportDeclaration" && statement.source.value === "@playwright/test" &&
      !statement.attributes?.length && !statement.assertions?.length && statement.specifiers.length > 0,
    "TypeScript sources support only named imports from @playwright/test.");
    for (const specifier of statement.specifiers) {
      const name = specifier.local.name;
      requireProof(specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier" &&
        specifier.imported.name === name && !names.has(name),
      "TypeScript imports must use distinct, unaliased names.");
      names.set(name, statement.importKind === "type" || specifier.importKind === "type" ? "type" : "value");
    }
  }
  return names;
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

function configOptions(body: readonly t.Statement[], typescript: boolean): t.Node {
  if (typescript) {
    const names = playwrightImports(body.slice(0, 1));
    const exported = body[1];
    const call = exported?.type === "ExportDefaultDeclaration" ? exported.declaration : undefined;
    const options = call?.type === "CallExpression" && call.arguments[0];
    requireProof(body.length === 2 && names.size === 1 && names.get("defineConfig") === "value" &&
      call?.type === "CallExpression" && call.callee.type === "Identifier" && call.callee.name === "defineConfig" &&
      call.arguments.length === 1 && options,
    "the TypeScript config must import defineConfig and default-export one literal defineConfig call.");
    return options;
  }
  const statement = body[0];
  const assignment = statement?.type === "ExpressionStatement" ? statement.expression : undefined;
  requireProof(body.length === 1 && assignment?.type === "AssignmentExpression" && assignment.operator === "=" &&
    member(assignment.left, "module", "exports"), "the CommonJS config must export one literal object.");
  return assignment.right;
}

export function admitConfig(bytes: Buffer, typescript: boolean): ProofConfig {
  const options = literalProperties(configOptions(statements(bytes, typescript), typescript),
    ["testDir", "workers", "projects", "repeatEach", "retries"]);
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

function specRegistrations(body: readonly t.Statement[], typescript: boolean): readonly t.Statement[] {
  if (!typescript) {
    const [binding, ...registrations] = body;
    requireProof(isTestImport(binding), "the spec must begin with const { test } = require('@playwright/test').");
    return registrations;
  }
  const firstRegistration = body.findIndex((statement) => statement.type !== "ImportDeclaration");
  const importCount = firstRegistration === -1 ? body.length : firstRegistration;
  const names = playwrightImports(body.slice(0, importCount));
  requireProof(names.get("test") === "value" && [...names].every(([name, kind]) =>
    ((name === "test" || name === "expect") && kind === "value") || (name === "TestInfo" && kind === "type")),
  "the TypeScript spec must import test and may also import expect or type TestInfo from @playwright/test.");
  return body.slice(importCount);
}

const BUILTIN_FIXTURES = new Set(["page", "context", "browser", "browserName", "request"]);

function admittedFixtures(fixtures: t.Node | undefined, typescript: boolean): boolean {
  return fixtures === undefined || (fixtures.type === "ObjectPattern" && fixtures.properties.every((property) =>
    typescript && property.type === "ObjectProperty" && property.shorthand && !property.computed &&
    property.key.type === "Identifier" && property.value.type === "Identifier" &&
    BUILTIN_FIXTURES.has(property.key.name)));
}

export function admitSpec(bytes: Buffer, typescript: boolean): readonly Declaration[] {
  const registrations = specRegistrations(statements(bytes, typescript), typescript);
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
          (!info || info.type === "Identifier") && call.callee.loc,
        "only direct tests with an inline callback and optional test info parameter are supported.");
        requireProof(admittedFixtures(fixtures, typescript), typescript
          ? "use only supported shorthand fixtures (page, context, browser, browserName, request)."
          : "CommonJS tests require an empty fixture pattern.");
        requireProof(declarations.length < PROOF_LIMITS.cases, "the declaration limit was exceeded.");
        // The pinned Babel transform maps the imported invocation to the end of its identifier.
        const point = typescript ? call.callee.loc.end : call.callee.loc.start;
        declarations.push({ titlePath, line: point.line, column: point.column + 1 });
      }
    }
  }
  visit(registrations, []);
  requireProof(declarations.length > 0, "the spec declares no supported tests.");
  return declarations;
}
