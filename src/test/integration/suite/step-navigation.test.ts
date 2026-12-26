import * as assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import * as vscode from "vscode";

suite("Step navigation from default step paths", () => {
  const definitionPosition = new vscode.Position(4, 0);
  const usageRange = new vscode.Range(6, 0, 6, 0);
  const featureNames = ["mapped.feature", "sample.feature"];
  let root: vscode.Uri;
  let stepUri: vscode.Uri;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension("upscaled-dev.specwright");
    assert.ok(extension, "expected Specwright to be installed");
    await extension.activate();
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder, "expected the integration fixture workspace to be open");
    root = folder.uri;
    stepUri = vscode.Uri.joinPath(root, "features", "steps", "sample.steps.ts");
    const steps = await vscode.workspace.openTextDocument(stepUri);
    assert.match(steps.lineAt(definitionPosition).text, /Given\("I am on the test page"/);
  });

  async function assertGherkinReferences(uri: vscode.Uri, position: vscode.Position): Promise<void> {
    const references = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeReferenceProvider", uri, position,
    );
    const gherkinReferences = (references ?? [])
      .filter(({ uri }) => uri.path.endsWith(".feature"))
      .sort((left, right) => left.uri.path.localeCompare(right.uri.path));
    const expectedUris = featureNames.map((name) =>
      vscode.Uri.joinPath(root, "features", name).toString(),
    );
    assert.deepEqual(gherkinReferences.map(({ uri }) => uri.toString()), expectedUris);
    for (const reference of gherkinReferences) {
      assert.ok(reference.range.isEqual(usageRange));
      const feature = await vscode.workspace.openTextDocument(reference.uri);
      assert.equal(feature.lineAt(reference.range.start).text.trim(), "Given I am on the test page");
    }
  }

  test("Find All References returns each Gherkin usage at its source line", async () => {
    await assertGherkinReferences(stepUri, definitionPosition);
  });

  test("the usage CodeLens shows the count and opens references for the definition", async () => {
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
      "vscode.executeCodeLensProvider", stepUri,
    );
    const lens = lenses?.find(({ range, command }) =>
      range.start.isEqual(definitionPosition) && command?.command === "editor.action.findReferences",
    );
    assert.ok(lens?.command, "expected a usage CodeLens on the Given definition");
    assert.ok(lens.range.end.isEqual(definitionPosition));
    assert.equal(lens.command.title, "Used 2 times");
    const [uri, position] = lens.command.arguments ?? [];
    assert.equal(uri?.toString(), stepUri.toString());
    assert.ok(definitionPosition.isEqual(position));
    await assertGherkinReferences(uri, position);

    await vscode.window.showTextDocument(stepUri, { selection: lens.range });
    await vscode.commands.executeCommand(lens.command.command, uri, position);
    try {
      const port = process.env["SPECWRIGHT_WORKBENCH_PORT"];
      if (!port) {return;}
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      try {
        const page = browser.contexts().flatMap((context) => context.pages())
          .find((candidate) => candidate.url().includes("workbench"));
        assert.ok(page, "expected the VS Code workbench");
        const widget = page.locator(".reference-zone-widget");
        for (const name of featureNames) {
          await expect(widget.locator(".reference-file").getByText(name, { exact: true })).toBeVisible();
        }
        const sampleFile = widget.getByRole("treeitem").filter({
          has: page.locator(".reference-file").getByText("sample.feature", { exact: true }),
        });
        if (await sampleFile.getAttribute("aria-expanded") === "false") {
          await sampleFile.locator(".monaco-tl-twistie").click();
        }
        await widget.getByRole("treeitem", { name: /Given I am on the test page.*sample\.feature/ }).dblclick();
        const expectedUri = vscode.Uri.joinPath(root, "features", "sample.feature").toString();
        await expect.poll(() => {
          const editor = vscode.window.activeTextEditor;
          return { uri: editor?.document.uri.toString(), selection: editor?.selection };
        }).toMatchObject({
          uri: expectedUri,
          selection: { start: usageRange.start, end: usageRange.end },
        });
      } finally {
        await browser.close();
      }
    } finally {
      await vscode.commands.executeCommand("closeReferenceSearch");
    }
  });
});
