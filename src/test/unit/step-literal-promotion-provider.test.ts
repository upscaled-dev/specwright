import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { CucumberExpression, ParameterTypeRegistry } from "@cucumber/cucumber-expressions";
import ts from "typescript";
import * as vscode from "vscode";
import { StepLiteralPromotionProvider } from "../../providers/step-literal-promotion-provider";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";
import { StepResolver, type ParsedStepDefWithFile, type ParsedFeatureStep } from "../../providers/step-resolver";
import type { Logger } from "../../utils/logger";

interface RecordedEntry {
  op: "insert" | "replace";
  uri: unknown;
  range?: vscode.Range;
  position?: vscode.Position;
  text: string;
}

class StubResolver {
  public defs: ParsedStepDefWithFile[] = [];
  public steps: ParsedFeatureStep[] = [];

  public async loadAllStepDefs(): Promise<ParsedStepDefWithFile[]> {
    return this.defs;
  }

  public parseFeatureSteps(_text: string): ParsedFeatureStep[] {
    return this.steps;
  }

  public findStepMatches<T extends { regex: RegExp }>(stepText: string, defs: T[]): T[] {
    return defs.filter((d) => d.regex.test(stepText));
  }
}

function makeStubDocument(
  uri: vscode.Uri,
  lines: string[]
): vscode.TextDocument {
  return {
    uri,
    getText: () => lines.join("\n"),
    lineAt: (line: number) => ({ text: lines[line] ?? "" }),
    positionAt: (offset: number) => {
      const before = lines.join("\n").slice(0, offset).split("\n");
      return new vscode.Position(before.length - 1, before.at(-1)!.length);
    },
  } as unknown as vscode.TextDocument;
}

let defDocLinesByPath: Map<string, string[]>;

beforeEach(() => {
  defDocLinesByPath = new Map();
  (vscode.workspace as unknown as { openTextDocument: (uri: vscode.Uri) => Promise<vscode.TextDocument> }).openTextDocument = (uri) => {
    const lines = defDocLinesByPath.get(uri.fsPath) ?? [];
    return Promise.resolve(makeStubDocument(uri, lines));
  };
});

afterEach(() => vi.restoreAllMocks());

function defWithPattern(pattern: string, filePath: string, line: number): ParsedStepDefWithFile {
  const source = pattern
    .replace(/\\\{/g, "\x00OPEN\x00")
    .replace(/\\\}/g, "\x00CLOSE\x00")
    .replace(/\{[^}]*\}/g, ".+?")
    .replace(/\x00OPEN\x00/g, "\\{")
    .replace(/\x00CLOSE\x00/g, "\\}");
  return {
    line,
    pattern,
    isRegex: false,
    regex: new RegExp(`^${source}$`),
    filePath,
  };
}

const featurePath = "/ws/features/sample.feature";

function makeRange(line: number, char: number): vscode.Range {
  return new vscode.Range(line, char, line, char);
}

function definitionDiagnostics(definition: string): number[] {
  const file = "/ws/steps/cart.ts";
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, lib: ["lib.es2015.d.ts"], types: [], skipLibCheck: true };
  const source = ts.createSourceFile(file, [
    "declare function Given(pattern: string, handler: (...args: never[]) => unknown): void;",
    definition,
  ].join("\n"), options.target!);
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([file], options, {
    ...host,
    getSourceFile: (path, languageVersion) => path === file ? source : host.getSourceFile(path, languageVersion),
  });
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map(({ code }) => code);
}

describe("StepLiteralPromotionProvider", () => {
  it.each(["plain", "stale", "literal"])("offers safe edits for a second parsed step with a %s definition", async (kind) => {
    const resolver = new StepResolver();
    const text = kind === "plain" ? "I have a basket" : "I have 42 items";
    const file = "/ws/steps/cart.ts";
    vi.spyOn(resolver, "loadAllStepDefs").mockResolvedValue([defWithPattern(text, file, 0)]);
    defDocLinesByPath.set(file, [kind === "stale" ? "// definition moved" : `When('${text}', async () => {});`]);
    const provider = new StepLiteralPromotionProvider(resolver, ["**/*.ts"]);
    const document = makeStubDocument(vscode.Uri.file(featurePath), ["Feature: Checkout", "  Scenario: Cart", "    Given I am ready", `    When ${text}`]);
    try {
      const actions = await provider.provideCodeActions(document, makeRange(3, 4));
      if (kind !== "literal") {expect(actions).toBeUndefined();}
      else {
        expect(actions).toHaveLength(1);
        expect(actions![0]!.title).toBe("Convert 42 to {int} parameter");
        const edits = (actions![0]!.edit as unknown as { __entries: RecordedEntry[] }).__entries;
        expect(edits).toHaveLength(2);
        expect(edits.map((edit) => (edit.uri as vscode.Uri).fsPath)).toEqual([file, file]);
      }
    } finally {resolver.dispose();}
  });

  it("returns nothing when no step on the cursor line", async () => {
    const resolver = new StubResolver();
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const doc = makeStubDocument(vscode.Uri.file(featurePath), ["Feature: x", "  Scenario: y"]);
    const actions = await provider.provideCodeActions(doc, makeRange(0, 0));
    expect(actions).toBeUndefined();
  });

  it("returns nothing when no def matches the step", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "When", effectiveKeyword: "When", text: `I press "login"`, candidates: [`I press "login"`] },
    ];
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const doc = makeStubDocument(vscode.Uri.file(featurePath), [
      "Feature: x",
      "  Scenario: y",
      `    When I press "login"`,
    ]);
    const actions = await provider.provideCodeActions(doc, makeRange(2, 4));
    expect(actions).toBeUndefined();
  });

  it("returns nothing when multiple defs match", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "When", effectiveKeyword: "When", text: `I press "login"`, candidates: [`I press "login"`] },
    ];
    resolver.defs = [
      defWithPattern("I press {string}", "/ws/steps/a.ts", 5),
      defWithPattern(`I press "login"`, "/ws/steps/b.ts", 7),
    ];
    defDocLinesByPath.set("/ws/steps/a.ts", ["", "", "", "", "", `When('I press {string}', async () => {});`]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const doc = makeStubDocument(vscode.Uri.file(featurePath), [
      "Feature: x",
      "  Scenario: y",
      `    When I press "login"`,
    ]);
    const actions = await provider.provideCodeActions(doc, makeRange(2, 4));
    expect(actions).toBeUndefined();
  });

  it("returns nothing when the matched def is a regex", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "When", effectiveKeyword: "When", text: `I press "login"`, candidates: [`I press "login"`] },
    ];
    const def = defWithPattern(`I press "login"`, "/ws/steps/a.ts", 5);
    def.isRegex = true;
    resolver.defs = [def];
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const doc = makeStubDocument(vscode.Uri.file(featurePath), [
      "Feature: x",
      "  Scenario: y",
      `    When I press "login"`,
    ]);
    const actions = await provider.provideCodeActions(doc, makeRange(2, 4));
    expect(actions).toBeUndefined();
  });

  it("returns nothing when the def pattern lacks the literal", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "When", effectiveKeyword: "When", text: `I press "login"`, candidates: [`I press "login"`] },
    ];
    resolver.defs = [defWithPattern("I press {string}", "/ws/steps/a.ts", 0)];
    defDocLinesByPath.set("/ws/steps/a.ts", [`When('I press {string}', async () => {});`]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const doc = makeStubDocument(vscode.Uri.file(featurePath), [
      "Feature: x",
      "  Scenario: y",
      `    When I press "login"`,
    ]);
    const actions = await provider.provideCodeActions(doc, makeRange(2, 4));
    expect(actions).toEqual([]);
  });

  it("edits only the definition for a string literal", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "When", effectiveKeyword: "When", text: `I press "login"`, candidates: [`I press "login"`] },
    ];
    resolver.defs = [defWithPattern(`I press "login"`, "/ws/steps/a.ts", 0)];
    const defLine = `When('I press "login"', async () => {});`;
    defDocLinesByPath.set("/ws/steps/a.ts", [defLine]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const featureLines = ["Feature: x", "  Scenario: y", `    When I press "login"`];
    const doc = makeStubDocument(vscode.Uri.file(featurePath), featureLines);

    const actions = await provider.provideCodeActions(doc, makeRange(2, 4));
    expect(actions).toBeDefined();
    expect(actions).toHaveLength(1);
    const action = actions![0]!;
    expect(action.title).toBe(`Convert "login" to {string} parameter`);

    const entries = (action.edit as unknown as { __entries: RecordedEntry[] }).__entries;
    expect(entries).toHaveLength(2);

    expect(entries.map((e) => (e.uri as { fsPath: string }).fsPath)).toEqual(["/ws/steps/a.ts", "/ws/steps/a.ts"]);

    const defEntry = entries.find((e) => (e.uri as { fsPath: string }).fsPath === "/ws/steps/a.ts");
    expect(defEntry).toBeDefined();
    expect(defEntry!.op).toBe("replace");
    expect(defEntry!.text).toBe("{string}");
    const defRange = defEntry!.range!;
    // {string} consumes the quotes, so the replaced span must include them:
    // the def becomes `I press {string}`, not `I press "{string}"`.
    const defSlice = defLine.slice(defRange.start.character, defRange.end.character);
    expect(defSlice).toBe(`"login"`);
  });

  it("edits the correct occurrence when the same literal repeats in the step", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "When", effectiveKeyword: "When", text: "I move 5 by 5", candidates: ["I move 5 by 5"] },
    ];
    resolver.defs = [defWithPattern("I move 5 by 5", "/ws/steps/a.ts", 0)];
    const defLine = `When('I move 5 by 5', async () => {});`;
    defDocLinesByPath.set("/ws/steps/a.ts", [defLine]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const featureLines = ["Feature: x", "  Scenario: y", "    When I move 5 by 5"];
    const doc = makeStubDocument(vscode.Uri.file(featurePath), featureLines);

    const secondFiveCol = featureLines[2]!.lastIndexOf("5");
    const actions = await provider.provideCodeActions(doc, makeRange(2, secondFiveCol));
    expect(actions).toHaveLength(1);
    expect(actions![0]!.title).toBe("Convert 5 to {int} parameter");

    const entries = (actions![0]!.edit as unknown as { __entries: RecordedEntry[] }).__entries;
    const defEntry = entries.find((e) => (e.uri as { fsPath: string }).fsPath === "/ws/steps/a.ts")!;
    const defSlice = defLine.slice(defEntry.range!.start.character, defEntry.range!.end.character);
    expect(defSlice).toBe("5");
    expect(defEntry.range!.start.character).toBe(defLine.lastIndexOf("5"));
  });

  it("emits an int-promotion action for an integer literal", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "Given", effectiveKeyword: "Given", text: "I have 42 items", candidates: ["I have 42 items"] },
    ];
    resolver.defs = [defWithPattern("I have 42 items", "/ws/steps/a.ts", 0)];
    const defLine = `Given('I have 42 items', async () => {});`;
    defDocLinesByPath.set("/ws/steps/a.ts", [defLine]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const featureLines = ["Feature: x", "  Scenario: y", `    Given I have 42 items`];
    const doc = makeStubDocument(vscode.Uri.file(featurePath), featureLines);
    const actions = await provider.provideCodeActions(doc, makeRange(2, 4));
    expect(actions).toBeDefined();
    expect(actions).toHaveLength(1);
    const action = actions![0]!;
    expect(action.title).toBe("Convert 42 to {int} parameter");

    const entries = (action.edit as unknown as { __entries: RecordedEntry[] }).__entries;
    expect(entries.some((e) => (e.uri as { fsPath: string }).fsPath === featurePath)).toBe(false);
    const defEntry = entries.find((e) => (e.uri as { fsPath: string }).fsPath === "/ws/steps/a.ts")!;
    expect(defEntry.text).toBe("{int}");
    expect(defLine.slice(defEntry.range!.start.character, defEntry.range!.end.character)).toBe("42");
  });

  it("filters to a single action when the cursor is on one of several literals", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "Given", effectiveKeyword: "Given", text: `I add 5 items to "cart"`, candidates: [`I add 5 items to "cart"`] },
    ];
    resolver.defs = [defWithPattern(`I add 5 items to "cart"`, "/ws/steps/a.ts", 0)];
    defDocLinesByPath.set("/ws/steps/a.ts", [`Given('I add 5 items to "cart"', async () => {});`]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const featureLines = ["Feature: x", "  Scenario: y", `    Given I add 5 items to "cart"`];
    const doc = makeStubDocument(vscode.Uri.file(featurePath), featureLines);

    const literalCol = featureLines[2]!.indexOf(`"cart"`);
    const actions = await provider.provideCodeActions(doc, makeRange(2, literalCol + 1));
    expect(actions).toHaveLength(1);
    expect(actions![0]!.title).toBe(`Convert "cart" to {string} parameter`);
  });

  it("emits one action per literal when cursor is at start of step line", async () => {
    const resolver = new StubResolver();
    resolver.steps = [
      { line: 2, keyword: "Given", effectiveKeyword: "Given", text: `I add 5 items to "cart"`, candidates: [`I add 5 items to "cart"`] },
    ];
    resolver.defs = [defWithPattern(`I add 5 items to "cart"`, "/ws/steps/a.ts", 0)];
    defDocLinesByPath.set("/ws/steps/a.ts", [`Given('I add 5 items to "cart"', async () => {});`]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"]
    );
    const featureLines = ["Feature: x", "  Scenario: y", `    Given I add 5 items to "cart"`];
    const doc = makeStubDocument(vscode.Uri.file(featurePath), featureLines);
    const actions = await provider.provideCodeActions(doc, makeRange(2, 0));
    expect(actions).toHaveLength(2);
    const titles = actions!.map((a) => a.title);
    expect(titles).toContain("Convert 5 to {int} parameter");
    expect(titles).toContain(`Convert "cart" to {string} parameter`);
  });
});

describe("StepLiteralPromotionProvider applied to a definition file", () => {
  async function promote(stepText: string, literal: string, source: string, file = "/ws/steps/cart.ts", from = 0) {
    const resolver = new StepResolver();
    try {
      vi.spyOn(resolver, "loadAllStepDefs").mockResolvedValue(
        extractStepDefsFromSource(source).map((def) => ({ ...def, filePath: file }))
      );
      defDocLinesByPath.set(file, source.split("\n"));
      const feature = ["Feature: Cart", "  Scenario: Fill", `    Given ${stepText}`];
      const document = makeStubDocument(vscode.Uri.file(featurePath), feature);
      const provider = new StepLiteralPromotionProvider(resolver, ["**/*.ts"]);
      const actions = await provider.provideCodeActions(document, makeRange(2, feature[2]!.indexOf(literal, from)));
      if (!actions?.[0]) {return { actions, resolver, feature };}

      const entries = (actions[0].edit as unknown as { __entries: RecordedEntry[] }).__entries;
      const texts = new Map([[featurePath, feature.join("\n")], [file, source]]);
      const offsetIn = (text: string, at: vscode.Position): number =>
        text.split("\n").slice(0, at.line).reduce((sum, line) => sum + line.length + 1, at.character);
      const starts = (entry: RecordedEntry): vscode.Position => entry.range?.start ?? entry.position!;
      const lastFirst = [...entries].sort((a, b) =>
        starts(b).line - starts(a).line || starts(b).character - starts(a).character);
      for (const entry of lastFirst) {
        const path = (entry.uri as vscode.Uri).fsPath;
        const text = texts.get(path)!;
        const end = entry.range?.end ?? entry.position!;
        texts.set(path, text.slice(0, offsetIn(text, starts(entry))) + entry.text + text.slice(offsetIn(text, end)));
      }
      return { actions, resolver, feature, entries, definition: texts.get(file)!, featureText: texts.get(featurePath)! };
    } finally {resolver.dispose();}
  }

  it("adds the parameter to the pattern and handler, and the unchanged step still resolves to it", async () => {
    const source = "const { Given } = createBdd();\n\nGiven('I have 42 items', async () => {\n  await fill();\n});\n";
    const { resolver, feature, entries, definition, featureText } = await promote("I have 42 items", "42", source);

    expect(definition).toBe(
      "const { Given } = createBdd();\n\nGiven('I have {int} items', async ({}, count: number) => {\n  await fill();\n});\n"
    );
    expect(featureText).toBe(feature.join("\n"));
    expect(entries!.filter((entry) => (entry.uri as vscode.Uri).fsPath === featurePath)).toEqual([]);
    const [step] = resolver.parseFeatureSteps(featureText!);
    expect(resolver.matchFeatureStep(step!, extractStepDefsFromSource(definition!)))
      .toMatchObject({ matches: [{ line: 2, pattern: "I have {int} items" }], unmatched: false });
  });

  it.each([
    ["keeps the fixtures", "async ({ page }) => {}", "async ({ page }, count: number) => {}"],
    ["avoids a name the handler uses", "async ({ page }) => { use(count); }", "async ({ page }, count2: number) => { use(count); }"],
    ["keeps fixtures that have a default", "async ({ page } = {} as any) => {}", "async ({ page } = {} as any, count: number) => {}"],
    ["skips parentheses in a type parameter", "async <T extends (n: number) => void>() => {}", "async <T extends (n: number) => void>({}, count: number) => {}"],
    ["skips parentheses in a comment", "async /* (legacy) */ () => {}", "async /* (legacy) */ ({}, count: number) => {}"],
    ["goes before a rest parameter", "async ({}, ...rest) => {}", "async ({}, count: number, ...rest) => {}"],
  ])("%s when adding the handler parameter", async (_name, before, after) => {
    const { definition } = await promote("I have 42 items", "42", `Given('I have 42 items', ${before});`);
    expect(definition).toBe(`Given('I have {int} items', ${after});`);
  });

  it("puts the parameter in pattern order between captured values", async () => {
    const { definition } = await promote('I add "tea" 42 times for 7 people', "42",
      "Given('I add {string} 42 times for {int} people', async ({}, item: string, people: number) => {});");
    expect(definition).toBe(
      "Given('I add {string} {int} times for {int} people', async ({}, item: string, count: number, people: number) => {});"
    );
  });

  it("puts the parameter after captured values and a defaulted fixtures argument", async () => {
    const { definition } = await promote('I add "tea" 42 times', "42",
      "Given('I add {string} 42 times', async ({ page } = {} as any, item: string) => {});");
    expect(definition).toBe(
      "Given('I add {string} {int} times', async ({ page } = {} as any, item: string, count: number) => {});"
    );
  });

  it("withholds an insertion that would put a required argument after a TypeScript optional argument", async () => {
    const source = "Given(\n  'I pack {string} 17 times', async ({}, item?: string) => {});";
    expect(definitionDiagnostics(source)).toEqual([]);
    expect(definitionDiagnostics(source.replace("item?: string", "item?: string, count: number"))).toContain(1016);
    const { actions } = await promote('I pack "tins" 17 times', "17", source);
    expect(actions).toEqual([]);

    const withRest = source.replace("item?: string", "item?: string, ...rest: string[]");
    expect(definitionDiagnostics(withRest)).toEqual([]);
    expect((await promote('I pack "tins" 17 times', "17", withRest)).actions).toEqual([]);
  });

  it.each([
    ["after a required argument", 'I pack "tins" 17 times', "I pack {string} 17 times", "item: string", "item: string, count: number", "I pack {string} {int} times", ["tins", 17]],
    ["after a defaulted argument", 'I pack "tins" 17 times', "I pack {string} 17 times", 'item = "tea"', 'item = "tea", count: number', "I pack {string} {int} times", ["tins", 17]],
    ["before an optional argument", 'I pack 17 "tins"', "I pack 17 {string}", "item?: string", "count: number, item?: string", "I pack {int} {string}", [17, "tins"]],
  ])("compiles and captures values when adding a required argument %s", async (
    _name, step, pattern, params, promotedParams, promotedPattern, values
  ) => {
    const source = `Given(\n  '${pattern}', async ({}, ${params}) => {});`;
    const { definition, featureText, feature } = await promote(step, "17", source);

    expect(definition).toBe(`Given(\n  '${promotedPattern}', async ({}, ${promotedParams}) => {});`);
    expect(definitionDiagnostics(definition!)).toEqual([]);
    const [edited] = extractStepDefsFromSource(definition!);
    const expression = new CucumberExpression(edited!.pattern, new ParameterTypeRegistry());
    expect(expression.match(step)?.map((arg) => arg.getValue(null))).toEqual(values);
    expect(featureText).toBe(feature.join("\n"));
  });

  it.each([false, true])("validates repeated occurrences once with an existing capture: %s", { timeout: 12_000 }, async (withCapture) => {
    const repetitions = Array<string>(100).fill("1").join(" ");
    const step = `row ${repetitions}`;
    const pattern = withCapture ? step.replace("1", "{int}") : step;
    const params = withCapture ? "{}, count: number" : "{}";
    const source = `Given('${pattern}', async (${params}) => {});`;
    const positions = [...source.matchAll(/1/g)].map(({ index }) => index);
    const match = vi.spyOn(CucumberExpression.prototype, "match");
    const { actions } = await promote(step, "Given", source);

    expect(actions).toHaveLength(positions.length);
    expect(match.mock.calls.length).toBeLessThanOrEqual(100);
    expect(actions!.map((action) => {
      const [replace] = (action.edit as unknown as { __entries: RecordedEntry[] }).__entries;
      return replace!.range!.start.character;
    })).toEqual(positions);

    match.mockClear();
    const { actions: selected, definition, featureText, feature } = await promote(
      step, "1", source, undefined, `    Given ${step}`.lastIndexOf("1")
    );
    expect(selected).toHaveLength(1);
    expect(match.mock.calls.length).toBeLessThanOrEqual(withCapture ? 99 : 1);
    const name = withCapture ? "count2" : "count";
    expect(definition).toBe(`Given('${pattern.slice(0, -1)}{int}', async (${params}, ${name}: number) => {});`);
    const [edited] = extractStepDefsFromSource(definition!);
    const expression = new CucumberExpression(edited!.pattern, new ParameterTypeRegistry());
    expect(expression.match(step)?.map((arg) => arg.getValue(null))).toEqual(withCapture ? [1, 1] : [1]);
    expect(featureText).toBe(feature.join("\n"));
  });

  it("does not validate numeric substrings of larger required values", { timeout: 12_000 }, async () => {
    const rest = Array<string>(99).fill("111111").join(" ");
    const step = `row 1 ${rest}`;
    const source = `Given('row {int} ${rest}', async ({}, count: number) => {});`;
    const match = vi.spyOn(CucumberExpression.prototype, "match");

    expect((await promote(step, "1", source)).actions).toEqual([]);
    expect(match).not.toHaveBeenCalled();

    const { actions, definition, featureText, feature } = await promote(step, "Given", source);
    expect(actions).toHaveLength(99);
    expect(match.mock.calls.length).toBeLessThanOrEqual(99);
    expect(definition).toBe(source.replace("111111", "{int}").replace("count: number", "count: number, count2: number"));
    expect(featureText).toBe(feature.join("\n"));
  });

  it.each([
    ['"Unprocessed carton"', 100],
    ["8", 400],
  ])("validates repeated exact literals independently of the step length: %s", { timeout: 12_000 }, async (literal, count) => {
    const step = `row ${Array<string>(count).fill(literal).join(" ")}`;
    const source = `Given('${step}', async ({}) => {});`;
    const match = vi.spyOn(CucumberExpression.prototype, "match");
    const { actions, definition, featureText, feature } = await promote(step, "Given", source);

    expect(actions).toHaveLength(count);
    expect(match.mock.calls).toEqual([[literal]]);
    const placeholder = literal.startsWith('"') ? "{string}" : "{int}";
    expect(extractStepDefsFromSource(definition!)[0]?.pattern).toBe(step.replace(literal, placeholder));
    expect(featureText).toBe(feature.join("\n"));
  });

  it.each([
    ["function (this: World, item: string) {}", "function (this: World, item: string, count: number) {}"],
    ["(item: string) => {}", "(item: string, count: number) => {}"],
  ])("adds only the captured value to a handler without fixtures: %s", async (before, after) => {
    const { definition } = await promote('I add "tea" 42 times', "42", `Given('I add {string} 42 times', ${before});`);
    expect(definition).toBe(`Given('I add {string} {int} times', ${after});`);
  });

  it("offers a literal once and leaves the other literals correct", async () => {
    const step = "I have 2 apples and 12 pears";
    const first = await promote(step, "2", "Given('I have 2 apples and 12 pears', async ({ page }) => {});");
    expect(first.definition).toBe("Given('I have {int} apples and 12 pears', async ({ page }, count: number) => {});");

    expect((await promote(step, "2", first.definition!)).actions).toEqual([]);
    const second = await promote(step, "12", first.definition!);
    expect(second.definition).toBe(
      "Given('I have {int} apples and {int} pears', async ({ page }, count: number, count2: number) => {});"
    );
  });

  it("converts the literal under the cursor when an earlier equal one is already a parameter", async () => {
    const source = "Given('I move {int} from 42 to 42', async ({}, count: number) => {});";
    const second = "    Given I move 42 from ".length;
    expect((await promote("I move 42 from 42 to 42", "42", source)).actions).toEqual([]);
    expect((await promote("I move 42 from 42 to 42", "42", source, undefined, second)).definition).toBe(
      "Given('I move {int} from {int} to 42', async ({}, count: number, count2: number) => {});"
    );
  });

  it("converts a literal that follows escaped braces", async () => {
    const { definition } = await promote("I see {a} and 42 items", "42",
      String.raw`Given('I see \\{a\\} and 42 items', async ({ page }) => {});`);
    expect(definition).toBe(String.raw`Given('I see \\{a\\} and {int} items', async ({ page }, count: number) => {});`);
  });

  it("edits the definition and not another call with the same text", async () => {
    const log = "log('I have 42 items', () => {});";
    const again = "const again = () => {\n  return Given('I have 42 items', async () => {});\n};\n";
    const { definition } = await promote("I have 42 items", "42",
      `${again}${log} Given('I have 42 items', async ({ page }) => {}); ${log}`);
    expect(definition).toBe(`${again}${log} Given('I have {int} items', async ({ page }, count: number) => {}); ${log}`);
  });

  it("picks the matching definition when two share a line", async () => {
    const other = "When('I leave', async () => {});";
    const { definition } = await promote("I have 42 items", "42", `Given('I have 42 items', async () => {}); ${other}`);
    expect(definition).toBe(`Given('I have {int} items', async ({}, count: number) => {}); ${other}`);
  });

  it("offers nothing when one line registers the same text twice", async () => {
    const source = "Given('I have 42 items', async () => {}); When('I have 42 items', async () => {});";
    expect((await promote("I have 42 items", "42", source)).actions).toBeUndefined();
  });

  it.each([
    ["the first alternative", "I pay A:42 now", "I pay A:42/43 now"],
    ["the last alternative", "I pay A:42 now", "I pay 43/A:42 now"],
    ["the middle alternative", "I pay A:42 now", "I pay 43/A:42/44 now"],
    ["optional text", "I pay about 42 now", "I pay (about 42 )now"],
  ])("offers nothing for a literal inside %s", async (_name, step, pattern) => {
    expect((await promote(step, "42", `Given('${pattern}', async () => {});`)).actions).toEqual([]);
  });

  it("offers nothing after a dollar sign in a template literal only", async () => {
    expect((await promote("I pay $5 now", "5", "Given(`I pay $5 now`, async () => {});")).actions).toEqual([]);
    expect((await promote("I pay $5 now", "5", "Given('I pay $5 now', async () => {});")).definition)
      .toBe("Given('I pay ${int} now', async ({}, count: number) => {});");
  });

  it("keeps a captured value inside quotes and does not read the definition file for it", async () => {
    const open = vi.spyOn(vscode.workspace, "openTextDocument");
    const { actions } = await promote('I send body "{}"', '"{}"',
      "When('I send body \"{}\"', async ({ request }, body: string) => {});");
    expect(actions).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it("promotes a pattern on its own line and leaves types out of a JavaScript file", async () => {
    const { definition } = await promote("I have 42 items", "42",
      "Given(\n  'I have 42 items',\n  async () => {}\n);", "/ws/steps/cart.js");
    expect(definition).toBe("Given(\n  'I have {int} items',\n  async ({}, count) => {}\n);");
  });

  it.each([
    ["is a named function", "I have 42 items", "Given('I have 42 items', haveItems);\nfunction haveItems() {}"],
    ["ignores an earlier captured value", 'I add "tea" 42 times', "Given('I add {string} 42 times', async ({ page }) => {});"],
    ["has no parameter for an earlier captured value", 'I add "tea" 42 times', "Given('I add {string} 42 times', async () => {});"],
    ["gathers an earlier captured value in a rest parameter", 'I add "tea" 42 times', "Given('I add {string} 42 times', async ({}, ...rest) => {});"],
    ["has a parameter without parentheses", 'I add "tea" 42 times', "Given('I add {string} 42 times', item => use(item));"],
    ["is a function without parameters", "I have 42 items", "Given('I have 42 items', async function () {});"],
    ["has only a world parameter", "I have 42 items", "Given('I have 42 items', function (this: World) {});"],
    ["has an unexplained first parameter", "I have 42 items", "Given('I have 42 items', async (table) => {});"],
    ["has an optional object binding", "I have 42 items", "Given('I have 42 items', async ({}?: unknown) => {});"],
    ["has an optional array binding", "I have 42 items", "Given('I have 42 items', async ([]?: unknown) => {});"],
    ["is not in a file that parses", "I have 42 items", "Given('I have 42 items', async () => {});\nconst = 1;"],
  ])("offers nothing when the handler %s", async (_name, step, source) => {
    expect((await promote(step, "42", source)).actions ?? []).toEqual([]);
  });
});

describe("StepLiteralPromotionProvider when source or definitions change", () => {
  const defPath = "/ws/steps/a.ts";

  function ready(stepText: string, defLine = `Given('${stepText}', async () => {});`, logger?: Logger) {
    const resolver = new StubResolver();
    resolver.steps = [{ line: 2, keyword: "Given", effectiveKeyword: "Given", text: stepText, candidates: [stepText] }];
    resolver.defs = [defWithPattern(stepText, defPath, 0)];
    defDocLinesByPath.set(defPath, [defLine]);
    const provider = new StepLiteralPromotionProvider(
      resolver as unknown as StepResolver,
      ["features/steps/**/*.ts"],
      logger
    );
    const document = makeStubDocument(vscode.Uri.file(featurePath), [
      "Feature: x", "  Scenario: y", `    Given ${stepText}`,
    ]);
    return { resolver, provider, document };
  }

  it("checks cancellation before reading the feature or loading definitions", async () => {
    const { resolver, provider, document } = ready("I have 42 items");
    const read = vi.spyOn(document, "getText");
    const load = vi.spyOn(resolver, "loadAllStepDefs");
    const cancellation = new vscode.CancellationTokenSource();
    cancellation.cancel();

    await expect(provider.provideCodeActions(document, makeRange(2, 4), undefined, cancellation.token))
      .resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("stops before matching or reading a definition if cancelled while loading definitions", async () => {
    const { resolver, provider, document } = ready("I have 42 items");
    const cancellation = new vscode.CancellationTokenSource();
    const load = vi.spyOn(resolver, "loadAllStepDefs").mockImplementation(async () => {
      await Promise.resolve();
      cancellation.cancel();
      return resolver.defs;
    });
    const find = vi.spyOn(resolver, "findStepMatches");
    const open = vi.spyOn(vscode.workspace, "openTextDocument");

    await expect(provider.provideCodeActions(document, makeRange(2, 4), undefined, cancellation.token))
      .resolves.toBeUndefined();
    expect(load).toHaveBeenCalledOnce();
    expect(find).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([false, true])("observes cancellation queued after matching, with an existing capture: %s", { timeout: 12_000 }, async (withCapture) => {
    const step = `row ${Array<string>(100).fill('"Unprocessed carton"').join(" ")}`;
    const pattern = withCapture ? step.replace('"Unprocessed carton"', "{string}") : step;
    const source = `Given('${pattern}', async (${withCapture ? "{}, item: string" : "{}"}) => {});`;
    const { resolver, provider, document } = ready(step, source);
    resolver.defs = extractStepDefsFromSource(source).map((def) => ({ ...def, filePath: defPath }));
    const cancellation = new vscode.CancellationTokenSource();
    const findStepMatches = resolver.findStepMatches.bind(resolver);
    const find = vi.spyOn(resolver, "findStepMatches").mockImplementation((text, defs) => {
      setImmediate(() => cancellation.cancel());
      return findStepMatches(text, defs);
    });
    const match = vi.spyOn(CucumberExpression.prototype, "match");
    const open = vi.spyOn(vscode.workspace, "openTextDocument");

    const actions = await provider.provideCodeActions(document, makeRange(2, 4), undefined, cancellation.token);
    expect(find).toHaveBeenCalledOnce();
    expect(cancellation.token.isCancellationRequested).toBe(true);
    expect(match).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(actions).toBeUndefined();
  });

  it("observes cancellation between validation attempts without opening the definition", async () => {
    const step = "row 2 and 7 and 11";
    const source = "Given('row {int} and 7 and 11', async ({}, first: number) => {});";
    const { resolver, provider, document } = ready(step, source);
    resolver.defs = extractStepDefsFromSource(source).map((def) => ({ ...def, filePath: defPath }));
    const cancellation = new vscode.CancellationTokenSource();
    const cucumberMatch = CucumberExpression.prototype.match;
    const match = vi.spyOn(CucumberExpression.prototype, "match").mockImplementationOnce(function (
      this: CucumberExpression, text: string
    ) {
      setImmediate(() => cancellation.cancel());
      vi.spyOn(performance, "now").mockReturnValue(performance.now() + 100);
      return cucumberMatch.call(this, text);
    });
    const open = vi.spyOn(vscode.workspace, "openTextDocument");

    const actions = await provider.provideCodeActions(document, makeRange(2, 4), undefined, cancellation.token);
    expect(match).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(actions).toBeUndefined();
  });

  it("stops before parsing the definition if cancelled while opening it", async () => {
    const step = "I have 42 items";
    const { provider, document } = ready(step);
    const definition = makeStubDocument(vscode.Uri.file(defPath), [`Given('${step}', async () => {});`]);
    const read = vi.spyOn(definition, "getText");
    const cancellation = new vscode.CancellationTokenSource();
    vi.spyOn(vscode.workspace, "openTextDocument").mockImplementation(async () => {
      await Promise.resolve();
      cancellation.cancel();
      return definition;
    });

    await expect(provider.provideCodeActions(document, makeRange(2, 4), undefined, cancellation.token))
      .resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("does not build edits if cancelled while reading the definition to parse it", async () => {
    const step = "I have 42 items";
    const { provider, document } = ready(step);
    const source = `Given('${step}', async () => {});`;
    const definition = makeStubDocument(vscode.Uri.file(defPath), [source]);
    const position = vi.spyOn(definition, "positionAt");
    const cancellation = new vscode.CancellationTokenSource();
    vi.spyOn(definition, "getText").mockImplementation(() => {
      cancellation.cancel();
      return source;
    });
    vi.spyOn(vscode.workspace, "openTextDocument").mockResolvedValue(definition);

    await expect(provider.provideCodeActions(document, makeRange(2, 4), undefined, cancellation.token))
      .resolves.toBeUndefined();
    expect(position).not.toHaveBeenCalled();
  });

  it.each([" ", "     "])("uses the exact cursor position after %j whitespace", async (space) => {
    const { provider } = ready("42 and 42");
    const line = `    Given${space}42 and 42`;
    const document = makeStubDocument(vscode.Uri.file(featurePath), ["Feature: x", "  Scenario: y", line]);

    for (const col of [line.indexOf("42"), line.lastIndexOf("42")]) {
      const actions = await provider.provideCodeActions(document, makeRange(2, col));
      expect(actions).toHaveLength(1);
      const [replace] = (actions![0]!.edit as unknown as { __entries: RecordedEntry[] }).__entries;
      expect(replace?.range?.start.character).toBe(col - line.indexOf("42") + "Given('".length);
    }
  });

  it("does not offer an edit when the cursor line stopped being a step", async () => {
    const { provider } = ready("I have 42 items");
    const edited = makeStubDocument(vscode.Uri.file(featurePath), [
      "Feature: x", "  Scenario: y", "    # Given I have 42 items",
    ]);

    await expect(provider.provideCodeActions(edited, makeRange(2, 8)))
      .resolves.toBeUndefined();
  });

  it("keeps the editor usable when step definitions cannot load", async () => {
    const warn = vi.fn();
    const { resolver, provider, document } = ready(
      "I have 42 items", undefined, { warn } as unknown as Logger
    );
    resolver.loadAllStepDefs = async () => { throw new Error("definitions unavailable"); };

    await expect(provider.provideCodeActions(document, makeRange(2, 8)))
      .resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "StepLiteralPromotionProvider: failed to load step defs",
      { error: "definitions unavailable" }
    );
  });

  it("keeps the editor usable when the matched definition file cannot open", async () => {
    const warn = vi.fn();
    const { provider, document } = ready(
      "I have 42 items", undefined, { warn } as unknown as Logger
    );
    vi.spyOn(vscode.workspace, "openTextDocument").mockRejectedValue(new Error("file removed"));

    await expect(provider.provideCodeActions(document, makeRange(2, 8)))
      .resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "StepLiteralPromotionProvider: failed to open def file",
      { filePath: defPath, error: "file removed" }
    );
  });

  it.each([
    "Given(42, async () => {});",
    "Given('I have 42 items, async () => {});",
  ])("offers no edit for a definition without a complete string pattern: %s", async (defLine) => {
    const { provider, document } = ready("I have 42 items", defLine);

    await expect(provider.provideCodeActions(document, makeRange(2, 8)))
      .resolves.toBeUndefined();
  });

  it("offers both conversions when the cursor is between two literals", async () => {
    const { provider, document } = ready('I add 5 items to "cart"');

    const actions = await provider.provideCodeActions(document, makeRange(2, 18));

    expect(actions?.map((action) => action.title)).toEqual([
      "Convert 5 to {int} parameter",
      'Convert "cart" to {string} parameter',
    ]);
  });

  it("finds a string pattern after whitespace in a backtick definition", async () => {
    const { provider, document } = ready('I press "login"', 'Given(   `I press "login"`, async () => {});');

    const actions = await provider.provideCodeActions(document, makeRange(2, 8));

    expect(actions?.[0]?.title).toBe('Convert "login" to {string} parameter');
    const entries = (actions?.[0]?.edit as unknown as { __entries: RecordedEntry[] }).__entries;
    const defEdit = entries.find((entry) => (entry.uri as vscode.Uri).fsPath === defPath)!;
    expect(defEdit.text).toBe("{string}");
    expect('Given(   `I press "login"`, async () => {});'.slice(
      defEdit.range!.start.character, defEdit.range!.end.character
    )).toBe('"login"');
  });
});
