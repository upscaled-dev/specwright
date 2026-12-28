import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  StepDefinitionProvider,
  extractStepDefsFromSource,
  patternToRegexSource,
} from "../../providers/step-definition-provider";
import { STEP_KEYWORDS } from "../../parsers/gherkin-keywords";
import { fakeDoc } from "./helpers/command-manager-harness";
import { FEATURE, STEPS, stepWorkspace } from "./helpers/step-workspace";

afterEach(() => vi.restoreAllMocks());

describe("STEP_KEYWORDS contract", () => {
  it("is the bare alternation without trailing whitespace or grouping", () => {
    expect(typeof STEP_KEYWORDS).toBe("string");
    expect(STEP_KEYWORDS.endsWith(" ")).toBe(false);
    expect(STEP_KEYWORDS).toBe(String.raw`Given|When|Then|And|But|\*`);
  });
});

describe("StepDefinitionProvider helpers", () => {
  describe("patternToRegexSource", () => {
    const compile = (pattern: string): RegExp => new RegExp(`^${patternToRegexSource(pattern)}$`);

    it.each(["unfinished {parameter", "unfinished (optional"])("keeps unfinished expression syntax literal: %s", (pattern) => {
      expect(compile(pattern).test(pattern)).toBe(true);
      expect(compile(pattern).test("unfinished any text")).toBe(false);
    });

    it("expands {int} to a signed integer matcher", () => {
      const re = compile("I have {int} users");
      expect(re.test("I have 5 users")).toBe(true);
      expect(re.test("I have -5 users")).toBe(true);
      expect(re.test("I have many users")).toBe(false);
    });

    it("expands {float} to a numeric matcher", () => {
      const re = compile("the value is {float}");
      expect(re.test("the value is 3.14")).toBe(true);
      expect(re.test("the value is -7")).toBe(true);
      expect(re.test("the value is pi")).toBe(false);
    });

    it("expands {word} to a non-space matcher", () => {
      const re = compile("I open {word} page");
      expect(re.test("I open admin page")).toBe(true);
      expect(re.test("I open the admin page")).toBe(false);
    });

    it("expands {string} to quoted content consuming the quotes", () => {
      const re = compile("I see {string}");
      expect(re.test(`I see "hello world"`)).toBe(true);
      expect(re.test("I see 'hello'")).toBe(true);
      expect(re.test("I see hello")).toBe(false);
    });

    it("expands {} and custom names to non-greedy wildcards", () => {
      expect(compile("anything {}").test("anything at all")).toBe(true);
      expect(compile("user {name} logs in").test("user Alice logs in")).toBe(true);
    });

    it("treats trailing (s) as optional text", () => {
      const re = compile("I have {int} cucumber(s)");
      expect(re.test("I have 1 cucumber")).toBe(true);
      expect(re.test("I have 2 cucumbers")).toBe(true);
      expect(re.test("I have 2 cucumberz")).toBe(false);
    });

    it("treats a/b as alternation scoped to the adjacent word", () => {
      const re = compile("I click the button/link now");
      expect(re.test("I click the button now")).toBe(true);
      expect(re.test("I click the link now")).toBe(true);
      expect(re.test("I click the buttonlink now")).toBe(false);
    });

    it("treats escaped braces, parens, and slashes as literals", () => {
      expect(compile(String.raw`I press \{ctrl\}`).test("I press {ctrl}")).toBe(true);
      expect(compile(String.raw`I see \(parens\)`).test("I see (parens)")).toBe(true);
      expect(compile(String.raw`either\/or`).test("either/or")).toBe(true);
      expect(compile(String.raw`either\/or`).test("either")).toBe(false);
    });

    it("escapes regex specials in literal text", () => {
      const re = compile("count is 3.14 [exactly]");
      expect(re.test("count is 3.14 [exactly]")).toBe(true);
      expect(re.test("count is 3x14 [exactly]")).toBe(false);
    });
  });

  describe("extractStepDefsFromSource", () => {
    it.each([
      "Given('unfinished", "Given(/unfinished", "Given(variable, async () => {});",
      "Given(/[invalid/, async () => {});", "Given(/(oops/, async () => {});",
    ])("ignores an incomplete or invalid step argument: %s", (source) => {
      expect(extractStepDefsFromSource(source)).toEqual([]);
    });

    it("keeps a completed pattern available while its handler is being typed", () => {
      const defs = extractStepDefsFromSource("Given('a basket'\n");
      expect(defs).toHaveLength(1);
      expect(defs[0]?.regex.test("a basket")).toBe(true);
    });

    it("finds Given/When/Then with string and template-literal patterns", () => {
      const src = [
        "import { createBdd } from 'playwright-bdd';",
        "const { Given, When, Then } = createBdd();",
        "Given('I am on the home page', async ({ page }) => {});",
        'When("I click {string}", async ({ page }, label) => {});',
        "Then(`the count is {int}`, async ({ page }, n) => {});",
      ].join("\n");

      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(3);
      expect(defs[0]!.regex.test("I am on the home page")).toBe(true);
      expect(defs[1]!.regex.test(`I click "submit"`)).toBe(true);
      expect(defs[2]!.regex.test("the count is 7")).toBe(true);
    });

    it("finds regex-literal step definitions", () => {
      const src = "Then(/^count is (\\d+)$/, async ({}, n) => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.regex.test("count is 42")).toBe(true);
      expect(defs[0]!.regex.test("the count is wrong")).toBe(false);
    });

    it("finds the pattern when Prettier breaks the call across lines", () => {
      const src = [
        "Given(",
        "  'I am on the home page',",
        "  async ({ page }) => {}",
        ");",
        "",
        "When(",
        "",
        "  /^I press (.+)$/,",
        "  async () => {}",
        ");",
      ].join("\n");
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(2);
      expect(defs[0]!.line).toBe(0);
      expect(defs[0]!.regex.test("I am on the home page")).toBe(true);
      expect(defs[1]!.line).toBe(5);
      expect(defs[1]!.regex.test("I press enter")).toBe(true);
    });

    it("leaves a start-only pattern open at the end, as Cucumber does", () => {
      const [definition] = extractStepDefsFromSource("Given(/^a basket/, async () => {});");
      expect(definition?.regex.test("a basket")).toBe(true);
      expect(definition?.regex.test("a basket and more")).toBe(true);
      expect(definition?.regex.test("not a basket")).toBe(false);
    });

    it("matches an unanchored regex literal anywhere in the step", () => {
      const src = "When(/I click|I press/, async () => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.regex.test("I click")).toBe(true);
      expect(defs[0]!.regex.test("I press")).toBe(true);
      expect(defs[0]!.regex.test("they say I press enter")).toBe(true);
    });

    it("does not read an escaped trailing dollar as an anchor", () => {
      const src = String.raw`Then(/the price is 10\$/, async () => {});`;
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.regex.test("the price is 10$")).toBe(true);
      expect(defs[0]!.regex.test("the price is 10$ or more")).toBe(true);
      expect(defs[0]!.regex.test("the price is 10")).toBe(false);
    });

    it("parses a regex literal containing / inside a character class and keeps d/v-style flags", () => {
      const src = "Given(/^path foo[/]bar$/d, async () => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.regex.test("path foo/bar")).toBe(true);
      expect(defs[0]!.regex.flags).toContain("d");
    });

    it("rejects template literals containing ${...} interpolation", () => {
      const src = "Given(`I have ${count} users`, async () => {});";
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("ignores step calls inside line comments", () => {
      const src = [
        "// Given('commented out', () => {});",
        "  // When('also commented', () => {});",
        "Then('real step', async () => {});",
      ].join("\n");
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.pattern).toBe("real step");
    });

    it("preserves the case-insensitive flag on regex-literal step definitions", () => {
      const src = "When(/^Click Submit$/i, async () => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.regex.flags).toContain("i");
      expect(defs[0]!.regex.test("click submit")).toBe(true);
    });

    it("ignores method calls like foo.Given(...)", () => {
      const src = "foo.Given('not a real step', () => {});";
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("ignores awaited step invocations (bddgen-generated specs)", () => {
      // Shape of a .features-gen/**.spec.js file: steps are *invoked*, not defined.
      const src = [
        'test("Scenario", async ({ Given, When, Then }) => {',
        '  await Given("I am logged in");',
        '  await When("I open the dashboard");',
        '  await Then("I see my widgets");',
        "});",
      ].join("\n");
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("ignores returned and yielded step invocations", () => {
      const src = [
        'function run() { return Given("a returned step"); }',
        'function* gen() { yield When("a yielded step"); }',
      ].join("\n");
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("ignores handler-less invocations even without await (report copies)", () => {
      const src = [
        'Given("I am logged in");',
        'When("I open the dashboard");',
        'Then("I see my widgets")',
      ].join("\n");
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("ignores invocations passing null fixtures (bddgen world-passing shape)", () => {
      const src = [
        'Given("a step with fixtures", null, { page });',
        'When("another step", null, { todoPage, page });',
      ].join("\n");
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("skips an entire bddgen-generated file via its header comment", () => {
      const src = [
        "// Generated from: features/todo.feature",
        'import { test } from "playwright-bdd";',
        "test.describe('Todo', () => {",
        "  test('Add item', async ({ Given, When, Then }) => {",
        // Definition-shaped on purpose: the header alone must reject the file.
        "    Given('I am on the todo page', async () => {});",
        "  });",
        "});",
      ].join("\n");
      expect(extractStepDefsFromSource(src)).toHaveLength(0);
    });

    it("keeps definitions with an options object before the handler", () => {
      const src = "Given('a tagged step', { tags: '@mobile' }, async () => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.pattern).toBe("a tagged step");
    });

    it("keeps definitions whose handler is a named function reference", () => {
      const src = "When('I do the thing', doTheThing);";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.pattern).toBe("I do the thing");
    });

    it("keeps regex-literal definitions and drops regex-literal invocations", () => {
      const src = [
        "Then(/^the count is (\\d+)$/, async ({}, n) => {});",
        "Then(/^an invoked regex step$/);",
      ].join("\n");
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.pattern).toBe("^the count is (\\d+)$");
    });

    it("still parses real definitions alongside awaited invocations", () => {
      const src = [
        "Given('a real definition', async () => {});",
        '  await Given("an invocation of it");',
      ].join("\n");
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.pattern).toBe("a real definition");
    });

    it("does not skip definitions whose pattern merely contains the word await", () => {
      const src = "Given('I await the result', async () => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs).toHaveLength(1);
      expect(defs[0]!.pattern).toBe("I await the result");
    });

    it("captures the call keyword for all four call forms", () => {
      const src = [
        "Given('a given step', async () => {});",
        "When('a when step', async () => {});",
        "Then('a then step', async () => {});",
        "Step('a generic step', async () => {});",
      ].join("\n");
      const defs = extractStepDefsFromSource(src);
      expect(defs.map((d) => d.keyword)).toEqual(["Given", "When", "Then", "Step"]);
    });

    it("captures the keyword for regex-literal definitions", () => {
      const src = "Then(/^count is (\\d+)$/, async () => {});";
      const defs = extractStepDefsFromSource(src);
      expect(defs[0]!.keyword).toBe("Then");
    });
  });
});

describe("StepDefinitionProvider navigation", () => {
  it("opens the matching source location across keyword forms and leaves unmatched steps without a link", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "step-definition-navigation-"));
    const stepFile = path.join(root, "checkout.steps.ts");
    fs.writeFileSync(stepFile, [
      "Given('I press {string}', async () => {});",
      "Then(/^the order is paid$/, async () => {});",
    ].join("\n"));
    const findFiles = vi.spyOn(vscode.workspace, "findFiles")
      .mockResolvedValue([vscode.Uri.file(stepFile)]);
    const document = fakeDoc([
      "Scenario: Checkout",
      '  When I press "Checkout"',
      "  Then the order is paid",
      "  Given I open an unrelated page",
    ].join("\n"));
    const provider = new StepDefinitionProvider(["**/*.steps.ts"]);

    try {
      const press = await provider.provideDefinition(document, new vscode.Position(1, 8));
      const paid = await provider.provideDefinition(document, new vscode.Position(2, 8));
      const unmatched = await provider.provideDefinition(document, new vscode.Position(3, 8));
      const heading = await provider.provideDefinition(document, new vscode.Position(0, 0));

      expect(press?.map((location) => [location.uri.fsPath, location.range.start.line]))
        .toEqual([[stepFile, 0]]);
      expect(paid?.map((location) => [location.uri.fsPath, location.range.start.line]))
        .toEqual([[stepFile, 1]]);
      expect(unmatched).toBeUndefined();
      expect(heading).toBeUndefined();
      expect(findFiles).toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("StepDefinitionProvider outline steps", () => {
  it("lists definitions in file order whatever the row order", async () => {
    const ws = stepWorkspace([
      "Given('I pay {int}', async () => {});", "Given('I pay {float}', async () => {});", "Given(/^I pay 1/, async () => {});",
    ].join("\n"), [
      "Feature: Shop", "  Scenario Outline: Order", "    Given I pay <sum>", "    Examples:", "      | sum |", "      | 1.5 |", "      | 5 |",
    ].join("\n"));
    try {
      const provider = new StepDefinitionProvider(ws.globs, undefined, ws.resolver);
      const locations = await provider.provideDefinition(ws.document(FEATURE), new vscode.Position(2, 10));
      expect(locations?.map(({ range }) => range.start.line)).toEqual([0, 1, 2]);
    } finally {
      ws.dispose();
    }
  });

  const STEP_SOURCE = ["Given('I have {int} items', async () => {});", "When('I enter {string}', async () => {});"].join("\n");

  it.each([
    ["an Examples value", 2, ["    Examples:", "      | count |", "      | 5 |"], 0],
    ["a Scenarios value", 2, ["    Scenarios:", "      | count |", "      | 5 |"], 0],
    ["the written text while the outline has no Examples", 3, [], 1],
  ])("opens the definition matched by %s", async (_case, line, examples, target) => {
    const ws = stepWorkspace(STEP_SOURCE, [
      "Feature: Shop", "  Scenario Outline: Order", "    Given I have <count> items", '    When I enter "<name>"', ...examples,
    ].join("\n"));
    try {
      const provider = new StepDefinitionProvider(ws.globs, undefined, ws.resolver);
      const locations = await provider.provideDefinition(ws.document(FEATURE), new vscode.Position(line, 10));
      expect(locations?.map(({ uri, range }) => [uri.fsPath, range.start.line]))
        .toEqual([[ws.document(STEPS).uri.fsPath, target]]);
    } finally {
      ws.dispose();
    }
  });
});

describe("string literal escapes in definitions", () => {
  it.each([
    [String.raw`Given('I\'m logged in', async () => {});`, "I'm logged in"],
    [String.raw`Given("I press \"save\"", async () => {});`, 'I press "save"'],
    ["Given(`I press \\`save\\` for \\${5}`, async () => {});", "I press `save` for ${5}"],
    [String.raw`Given('caf\u00e9 \u{1F600} \x41', async () => {});`, "caf\u00e9 \u{1F600} A"],
    [String.raw`Given('I press \\{ctrl\\}', async () => {});`, "I press {ctrl}"],
    [String.raw`Given('I open C:\\\\temp', async () => {});`, String.raw`I open C:\temp`],
  ])("matches the runtime value of %s", (source, step) => {
    const [definition] = extractStepDefsFromSource(source);
    expect(definition?.regex.test(step)).toBe(true);
  });

  it("keeps an incomplete code point escape from hiding other definitions", () => {
    const source = String.raw`Given('bad \u{FFFFFFF}', async () => {});` + "\nWhen('I pay', async () => {});";
    expect(extractStepDefsFromSource(source).some(({ regex }) => regex.test("I pay"))).toBe(true);
  });
});
