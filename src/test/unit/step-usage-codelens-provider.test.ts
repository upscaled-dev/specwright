import { describe, it, vi, expect } from "vitest";
import * as vscode from "vscode";
import { StepUsageCodeLensProvider } from "../../providers/step-usage-codelens-provider";
import { StepUsageIndex } from "../../providers/step-usage-index";
import { StepReferenceProvider } from "../../providers/step-reference-provider";
import { FEATURE, STEPS, stepWorkspace } from "./helpers/step-workspace";

class FakeDocument {
  public readonly uri: { fsPath: string; scheme: string };
  private readonly text: string;

  constructor(text: string, fsPath: string) {
    this.text = text;
    this.uri = { fsPath, scheme: "file" };
  }

  public getText(): string {
    return this.text;
  }
}

interface FakeIndex {
  setCount(filePath: string, step: string, count: number): void;
  asIndex: StepUsageIndex;
}

function makeFakeIndex(): FakeIndex {
  const countsByFile = new Map<string, Map<string, number>>();
  const subscribers: Array<() => void> = [];
  const asIndex = {
    usageCountsForFile: async (filePath: string) => new Map(countsByFile.get(filePath)),
    onDidChangeUsages: (cb: () => void): { dispose: () => void } => {
      subscribers.push(cb);
      return {
        dispose: () => {
          const i = subscribers.indexOf(cb);
          if (i > -1) {subscribers.splice(i, 1);}
        },
      };
    },
  } as unknown as StepUsageIndex;
  return {
    setCount: (filePath, step, count) => {
      const counts = countsByFile.get(filePath) ?? new Map<string, number>();
      countsByFile.set(filePath, counts.set(String(new RegExp(`^${step}$`)), count));
    },
    asIndex,
  };
}

describe("StepUsageCodeLensProvider", () => {
  it("renders 'Unused' for a single def with zero usages", async () => {
    const filePath = "/ws/steps/a.ts";
    const source = `Given("I am never called", async () => {});`;
    const doc = new FakeDocument(source, filePath);
    const fake = makeFakeIndex();
    fake.setCount(filePath, "I am never called", 0);
    const provider = new StepUsageCodeLensProvider(fake.asIndex);

    const lenses = await provider.provideCodeLenses(doc as unknown as vscode.TextDocument);

    expect(lenses).toHaveLength(1);
    const cmd = lenses[0]!.command as { title: string; command: string };
    expect(cmd.title).toBe("Unused");
    provider.dispose();
  });

  it("omits lenses for definitions missing from the index", async () => {
    const doc = new FakeDocument('Given("excluded from discovery", async () => {});', "/ws/steps/excluded.ts");
    const provider = new StepUsageCodeLensProvider(makeFakeIndex().asIndex);
    expect(await provider.provideCodeLenses(doc as unknown as vscode.TextDocument)).toEqual([]);
    provider.dispose();
  });

  it("renders 'Used 5 times' for five usages", async () => {
    const filePath = "/ws/steps/a.ts";
    const source = `Given("I have a thing", async () => {});`;
    const doc = new FakeDocument(source, filePath);
    const fake = makeFakeIndex();
    fake.setCount(filePath, "I have a thing", 5);
    const provider = new StepUsageCodeLensProvider(fake.asIndex);

    const lenses = await provider.provideCodeLenses(doc as unknown as vscode.TextDocument);

    expect(lenses).toHaveLength(1);
    const cmd = lenses[0]!.command as { title: string };
    expect(cmd.title).toBe("Used 5 times");
    provider.dispose();
  });

  it("renders 'Used 1 time' (singular) for exactly one usage", async () => {
    const filePath = "/ws/steps/a.ts";
    const source = `When("I do an action", async () => {});`;
    const doc = new FakeDocument(source, filePath);
    const fake = makeFakeIndex();
    fake.setCount(filePath, "I do an action", 1);
    const provider = new StepUsageCodeLensProvider(fake.asIndex);

    const lenses = await provider.provideCodeLenses(doc as unknown as vscode.TextDocument);

    expect(lenses).toHaveLength(1);
    const cmd = lenses[0]!.command as { title: string };
    expect(cmd.title).toBe("Used 1 time");
    provider.dispose();
  });

  it("produces one lens per def in a multi-def file", async () => {
    const filePath = "/ws/steps/a.ts";
    const source = [
      `Given("I have a thing", async () => {});`,
      `When("I do an action", async () => {});`,
      `Then("I see a result", async () => {});`,
    ].join("\n");
    const doc = new FakeDocument(source, filePath);
    const fake = makeFakeIndex();
    const snapshot = vi.spyOn(fake.asIndex, "usageCountsForFile");
    fake.setCount(filePath, "I have a thing", 2);
    fake.setCount(filePath, "I do an action", 1);
    fake.setCount(filePath, "I see a result", 0);
    const provider = new StepUsageCodeLensProvider(fake.asIndex);

    const lenses = await provider.provideCodeLenses(doc as unknown as vscode.TextDocument);

    expect(lenses).toHaveLength(3);
    const titles = lenses.map((l) => (l.command as { title: string }).title);
    expect(titles).toEqual(["Used 2 times", "Used 1 time", "Unused"]);
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(filePath);
    provider.dispose();
  });

  it("uses editor.action.findReferences with document.uri + Position at the def line", async () => {
    const filePath = "/ws/steps/a.ts";
    const source = [
      "",
      "",
      `Given("I have a thing", async () => {});`,
    ].join("\n");
    const doc = new FakeDocument(source, filePath);
    const fake = makeFakeIndex();
    fake.setCount(filePath, "I have a thing", 3);
    const provider = new StepUsageCodeLensProvider(fake.asIndex);

    const lenses = await provider.provideCodeLenses(doc as unknown as vscode.TextDocument);

    expect(lenses).toHaveLength(1);
    const lens = lenses[0]!;
    expect(lens.range.start.line).toBe(2);
    const cmd = lens.command as { command: string; arguments: unknown[] };
    expect(cmd.command).toBe("editor.action.findReferences");
    expect(cmd.arguments).toHaveLength(2);
    const uri = cmd.arguments[0] as { fsPath: string };
    expect(uri.fsPath).toBe(filePath);
    const position = cmd.arguments[1] as vscode.Position;
    expect(position.line).toBe(2);
    expect(position.character).toBe(0);
    provider.dispose();
  });

  it("returns no lenses when the file has no step defs", async () => {
    const filePath = "/ws/steps/a.ts";
    const source = `export const x = 1;`;
    const doc = new FakeDocument(source, filePath);
    const fake = makeFakeIndex();
    const provider = new StepUsageCodeLensProvider(fake.asIndex);

    const lenses = await provider.provideCodeLenses(doc as unknown as vscode.TextDocument);

    expect(lenses).toEqual([]);
    provider.dispose();
  });
});

describe("StepUsageCodeLensProvider with unsaved edits", () => {
  it("shows the saved count on a moved definition and opens that definition's references", async () => {
    const saved = ["Given('a basket', async () => {});", "When('never called', async () => {});"].join("\n");
    const ws = stepWorkspace(saved, "Feature: Shop\n  Scenario: Order\n    Given a basket\n");
    const provider = new StepUsageCodeLensProvider(ws.index);
    try {
      const buffer = ws.document(STEPS, `// unsaved\n${saved}`);
      const lenses = await provider.provideCodeLenses(buffer);
      expect(lenses.map(({ command, range }) => [command?.title, range.start.line])).toEqual([["Used 1 time", 1], ["Unused", 2]]);

      const [, position] = lenses[0]!.command!.arguments as [vscode.Uri, vscode.Position];
      const references = await new StepReferenceProvider(ws.resolver, ws.index, ws.globs)
        .provideReferences(buffer, position, { includeDeclaration: false });
      expect(references?.map(({ uri, range }) => [uri.fsPath, range.start.line])).toEqual([[ws.document(FEATURE).uri.fsPath, 2]]);
    } finally {
      provider.dispose();
      ws.dispose();
      vi.restoreAllMocks();
    }
  });
});
