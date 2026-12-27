import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as vscode from "vscode";
import { StepLiteralPromotionProvider } from "../../providers/step-literal-promotion-provider";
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
        expect(edits.find((edit) => (edit.uri as vscode.Uri).fsPath === featurePath)?.range?.start.line).toBe(3);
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

  it("emits a WorkspaceEdit with both feature and def edits for a string literal", async () => {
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

    const featureEntry = entries.find((e) => (e.uri as { fsPath: string }).fsPath === featurePath);
    expect(featureEntry).toBeDefined();
    expect(featureEntry!.op).toBe("replace");
    expect(featureEntry!.text).toBe(`"{string}"`);
    const featureRange = featureEntry!.range!;
    const featureSlice = featureLines[2]!.slice(featureRange.start.character, featureRange.end.character);
    expect(featureSlice).toBe(`"login"`);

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
    const featureEntry = entries.find((e) => (e.uri as { fsPath: string }).fsPath === featurePath)!;
    expect(featureEntry.text).toBe("{int}");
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
  ])("offers no two-file edit for a definition without a complete string pattern: %s", async (defLine) => {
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
