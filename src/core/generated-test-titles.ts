import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import type { Node, Statement } from "@babel/types";

const MAX_CHARS = 2 * 1024 * 1024;

interface GeneratedTestRegistrations {
  readonly testLines: ReadonlyMap<number, boolean>;
  readonly duplicate?: readonly number[] | undefined;
}

// Debug verifies the same file again when it resolves the row.
let lastCheck: { digest: string; registrations: GeneratedTestRegistrations | undefined } | undefined;

// Playwright checks the complete title path within each file before applying line filters.
// Read only static registrations produced by bddgen. Never import a workspace spec here.
export function inspectGeneratedTests(content: string, sourceLines: ReadonlyMap<number, number>): GeneratedTestRegistrations | undefined {
  const marker = [...content.matchAll(/^[\t ]*\/\/ == technical section ==[\t ]*\r?$/gmu)].at(-1);
  const code = marker ? content.slice(0, marker.index) : content;
  if (code.length > MAX_CHARS) {return undefined;}
  // Include the technical section because it determines the generated-to-feature line map.
  const digest = createHash("sha256").update(content).digest("hex");
  if (lastCheck?.digest === digest) {return lastCheck.registrations;}
  const registrations = readRegistrations(code, sourceLines);
  lastCheck = { digest, registrations };
  return registrations;
}

function testMethod(node: Node): string | undefined {
  if (node.type === "Identifier") {return node.name === "test" ? "test" : undefined;}
  if (node.type !== "MemberExpression") {return undefined;}
  const parent = testMethod(node.object);
  if (parent === undefined) {return undefined;}
  const property = !node.computed && node.property.type === "Identifier" ? node.property.name
    : node.property.type === "StringLiteral" ? node.property.value : "?";
  return `${parent}.${property}`;
}

const TEST_REGISTRATIONS = new Set(["test", "test.only", "test.fail.only"]);
const TEST_MODIFIERS = new Set(["test.skip", "test.fixme", "test.fail"]);

function readRegistrations(code: string, sourceLines: ReadonlyMap<number, number>): GeneratedTestRegistrations | undefined {
  // A long rule name can appear in thousands of complete titles.
  let remaining = MAX_CHARS;

  const seen = new Map<string, number>();
  const testLines = new Map<number, boolean>();
  const suiteLines = new Set<number>();
  function visit(body: Statement[], prefix: string | undefined): readonly number[] | undefined {
    for (const statement of body) {
      if (statement.type !== "ExpressionStatement" || statement.expression.type !== "CallExpression") {continue;}
      const call = statement.expression;
      const method = testMethod(call.callee);
      if (method === undefined || method === "test.describe.configure") {continue;}
      const [first] = call.arguments;
      const fn = call.arguments.at(-1);
      const line = call.loc?.start.line ?? 0;
      const title = first?.type === "StringLiteral" ? first.value
        : first?.type === "TemplateLiteral" && first.expressions.length === 0 ? first.quasis[0]?.value.cooked ?? undefined : undefined;
      if (method === "test.describe" || method.startsWith("test.describe.")) {
        if ((fn?.type !== "ArrowFunctionExpression" && fn?.type !== "FunctionExpression") || fn.body.type !== "BlockStatement") {
          throw new Error("The generated suite callback could not be inspected.");
        }
        suiteLines.add(line);
        // Dynamic titles can still identify registrations by line.
        if (title && prefix !== undefined) {
          remaining -= prefix.length + title.length + 3;
        }
        const child = title === undefined && first !== fn ? undefined : prefix;
        const duplicate = visit(fn.body.body, child !== undefined && title && remaining >= 0 ? `${child}${title} › ` : child);
        if (duplicate) {return duplicate;}
      } else if (TEST_REGISTRATIONS.has(method) || (TEST_MODIFIERS.has(method) && call.arguments.length >= 2
        && first?.type !== "BooleanLiteral" && fn?.type !== "StringLiteral" && fn?.type !== "TemplateLiteral")) {
        // A named callback may register a test just as an inline function does.
        const unique = title !== undefined && !testLines.has(line);
        testLines.set(line, unique);
        const sourceLine = sourceLines.get(line);
        if (!sourceLine || prefix === undefined || !unique) {continue;}
        remaining -= prefix.length + title.length;
        if (remaining < 0) {continue;}
        const key = prefix + title;
        const previous = seen.get(key);
        if (previous !== undefined) {return [previous, sourceLine];}
        seen.set(key, sourceLine);
      } else if (method.includes(".?")) {
        throw new Error("The generated test method could not be identified.");
      }
    }
    return undefined;
  }

  try {
    const duplicate = visit(parse(code, { sourceType: "module", plugins: ["typescript"] }).program.body, "");
    for (const suiteLine of suiteLines) {
      if (testLines.has(suiteLine)) {testLines.set(suiteLine, false);}
    }
    return { testLines, duplicate };
  } catch {
    return undefined;
  }
}

export const duplicateTitleAdvice = "Give each scenario or example a unique title within its rule. For an outline, include a distinct Examples column such as <sw_example_id> in the title and regenerate the tests";
