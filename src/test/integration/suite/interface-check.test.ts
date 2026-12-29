import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as vscode from "vscode";
import { expect, type Frame } from "@playwright/test";
import { connectProgressUi } from "./progress-ui";
import { sourceFileVersion } from "../../../traceability/file-version";
import { normalizePath } from "../../../traceability/scenario-ref";
import { activateExtension, waitUntil } from "./fixture-host";
import { openTestRunOutput, savedTestRuns, type SavedRun } from "./native-test-results";

const FIXTURE_ENV = "SPECWRIGHT_INTERFACE_CHECK_DIR";
const TAG = "@interface-check";
const OUTLINE = "Check <method> payment";
const LABEL = "Check card payment";
const FEATURE_GROUPING = "playwrightBddRunner.setFeatureBasedOrganization";
const TAG_GROUPING = "playwrightBddRunner.setTagBasedOrganization";
const PASSED = 3;
const SKIPPED = 5;
const PRIVATE_CELL = "unrelated-table-value";

// Playwright rejects duplicate titles in one suite. The rules give the two equally named
// rows distinct Playwright suites while keeping their native Test Explorer labels identical.
function paymentsFeature(duplicate: boolean): string {
  return `Feature: Interface check

  Rule: First route
    @SW_CASE_first-route
    Scenario Outline: ${OUTLINE}
      Given I exercise interface check row "<sw_example_id>"

      ${TAG} @TEST_SPW-601
      Examples:
        | method | sw_example_id | internal_note |
        | card   | sibling       | ${PRIVATE_CELL} |

  Rule: Second route
    @SW_CASE_second-route @REQ_SPW-870
    Scenario Outline: ${OUTLINE}
      Given I exercise interface check row "<sw_example_id>"

      ${TAG} @TEST_SPW-602 @TC-602 @RQ-870
      Examples:
        | method | sw_example_id | internal_note |
        | card   | selected      | ${PRIVATE_CELL} |${duplicate ? `\n        | card   | duplicate     | ${PRIVATE_CELL} |` : ""}

  @TEST_SPW-603 @SW_CASE_outside-group
  Scenario: Outside the tag group
    Given I exercise interface check row "unrelated"
`;
}

const SIBLING = { line: 11, key: "@TEST_SPW-601", caseTag: "@SW_CASE_first-route", example: "sibling" };
const SELECTED = { line: 21, outlineLine: 15, key: "@TEST_SPW-602", caseTag: "@SW_CASE_second-route", example: "selected" };

function savedItem(run: SavedRun, item: vscode.TestItem) {
  const ids: string[] = [];
  for (let ancestor: vscode.TestItem | undefined = item; ancestor; ancestor = ancestor.parent) {
    ids.unshift(ancestor.id);
  }
  return run.items?.find((entry) => entry.item.extId.endsWith(`\0${ids.join("\0")}`));
}

async function savedExample(previous: Set<string>, item: vscode.TestItem): Promise<SavedRun> {
  let saved: SavedRun | undefined;
  await waitUntil(() => {
    saved = savedTestRuns().find(run => !previous.has(run.id) && run.completedAt !== undefined && savedItem(run, item));
    return saved !== undefined;
  }, 15_000, "the selected example in Test Results");
  assert.ok(saved);
  return saved;
}

async function nativeOutput(run: SavedRun): Promise<string> {
  await vscode.commands.executeCommand("testing.showMostRecentOutput");
  return stripVTControlCharacters((await openTestRunOutput(run.id)).getText());
}

async function runFromEditor(entry: "CodeLens" | "Palette" | "Outline" | "Context", source: vscode.TextDocument): Promise<void> {
  const editor = await vscode.window.showTextDocument(source);
  const index = (entry === "Outline" ? SELECTED.outlineLine : SELECTED.line) - 1;
  if (entry === "Outline") {assert.equal(source.lineAt(index).text.trim(), `Scenario Outline: ${OUTLINE}`);}
  editor.selection = new vscode.Selection(index, 9, index, 9);
  if (entry === "Context") {
    await vscode.commands.executeCommand("playwrightBddRunner.runScenarioWithContext", source.uri);
  } else if (entry === "Palette" || entry === "Outline") {
    await vscode.commands.executeCommand("playwrightBddRunner.runScenario");
  } else {
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", source.uri);
    const action = lenses.find(lens => lens.range.start.line === index && lens.command?.title.includes("Run Example"))?.command;
    assert.ok(action, "Missing Run Example action at the selected row");
    await vscode.commands.executeCommand(action.command, ...(action.arguments ?? []));
  }
}

async function runFromPanel(entry: "Story" | "Traceability", finished: () => boolean): Promise<void> {
  const ui = await connectProgressUi();
  assert.ok(ui);
  const { traceabilitySubsystem, traceabilityView } = await activateExtension();
  const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
  const priorPanel = settings.inspect<boolean>("traceability.enablePanel")?.workspaceValue;
  const priorProvider = settings.inspect<string>("traceability.provider")?.workspaceValue;
  try {
    if (entry === "Traceability") {
      assert.ok(traceabilitySubsystem && traceabilityView);
      await settings.update("traceability.provider", "in-memory", vscode.ConfigurationTarget.Workspace);
      await settings.update("traceability.enablePanel", true, vscode.ConfigurationTarget.Workspace);
      await traceabilitySubsystem.applyCurrent();
      await waitUntil(() => traceabilityView.currentProjection.labels.includes("602"), 12_000, "the mapped TC-602 example");
      await vscode.commands.executeCommand("playwrightBddRunner.traceability.focus");
    } else {
      await vscode.commands.executeCommand("playwrightBddRunner.openStoryExplorer");
    }
    let panel: Frame | undefined;
    await expect.poll(async () => {
      for (const frame of ui.page.frames()) {
        if (await frame.locator(entry === "Story" ? "#stories" : "#tree[aria-label='Traceability tree']").count().catch(() => 0)) {panel = frame; return true;}
      }
      return false;
    }, { timeout: 10_000 }).toBe(true);
    assert.ok(panel);
    if (entry === "Traceability") {
      await panel.locator("#filter").fill("870");
      const row = panel.getByRole("treeitem").filter({ hasText: "Check" });
      await expect(panel.locator("#tree")).toContainText("Check", { timeout: 8_000 });
      await row.hover({ timeout: 7_000 });
      await row.getByRole("button", { name: /Run and publish/ }).click({ timeout: 7_000 });
      const local = ui.page.locator(".quick-input-widget:visible").getByText("Run all locally", { exact: true });
      await expect.poll(async () => finished() || await local.isVisible(), { timeout: 20_000 }).toBe(true);
      if (!finished()) {await local.click({ timeout: 5_000 });}
      await waitUntil(finished, 30_000, "the sealed local Traceability batch");
      return;
    }
    await panel.getByRole("button", { name: "Open story SPW-870", exact: true }).click({ timeout: 10_000 });
    const row = panel.locator("#rows tr").filter({ hasText: LABEL });
    await row.locator("input").check({ timeout: 10_000 });
    await expect(panel.locator("#selected")).toContainText("1 selected");
    await panel.locator("#run").click();
    await expect(row).toContainText("Passed", { timeout: 45_000 });
  } finally {
    await ui.dispose();
    if (entry === "Traceability") {
      await settings.update("traceability.provider", priorProvider, vscode.ConfigurationTarget.Workspace);
      await settings.update("traceability.enablePanel", priorPanel, vscode.ConfigurationTarget.Workspace);
      await traceabilitySubsystem?.applyCurrent();
    }
  }
}

suite("Playwright BDD interface check", () => {
  for (const entry of ["Feature", "Tag", "CodeLens", "Palette", "Outline", "Context", "Ambiguous", "Restart", "Story", "Traceability"] as const) {
    if ((entry === "Story" || entry === "Traceability") && !process.env["SPECWRIGHT_WORKBENCH_PORT"]) {continue;}
    const title = entry === "Ambiguous" ? "Duplicate titles in one outline name both rows without starting Playwright"
      : `${entry} Run preserves example-row identity through Playwright retries`;
    test(title, async function () {
      this.timeout(90_000);
      const grouping = entry === "Tag" ? "Tag" : "Feature";
      const workspace = vscode.workspace.workspaceFolders?.[0];
      assert.ok(workspace);
      const { testProvider: provider, runArtifacts: catalog } = await activateExtension();
      assert.ok(provider && catalog);
      await vscode.commands.executeCommand("playwrightBddRunner.discoverTests");
      const groupingCommands = [
        ["tag:@fixture", TAG_GROUPING],
        [`group:file:${path.join(workspace.uri.fsPath, "features", "sample.feature")}`, "playwrightBddRunner.setFileBasedOrganization"],
        ["group:regular", "playwrightBddRunner.setScenarioTypeOrganization"],
        ["group:all", "playwrightBddRunner.setFlatOrganization"],
      ] as const;
      const previousGrouping = groupingCommands.find(([id]) => provider.getRootTestItem(id))?.[1] ?? FEATURE_GROUPING;
      const directory = fs.mkdtempSync(path.join(workspace.uri.fsPath, "features", "interface-check-"));
      const file = path.join(directory, "payments.feature");
      const marker = path.join(directory, "attempts.log");
      const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
      const previousCommand = settings.inspect<string>("playwrightCommand")?.workspaceValue;
      const previousFeaturesGenDir = settings.inspect<string>("featuresGenDir")?.workspaceValue;
      const previousFixture = process.env[FIXTURE_ENV];
      const token = new vscode.CancellationTokenSource();

      try {
        fs.writeFileSync(file, paymentsFeature(entry === "Ambiguous"));
        const relativeDirectory = `features/${path.basename(directory)}`;
        process.env[FIXTURE_ENV] = relativeDirectory;
        const version = sourceFileVersion(file);
        assert.ok(version);
        const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
          cwd: workspace.uri.fsPath, encoding: "utf8", timeout: 3_000,
        }).trim();
        const expectedBinding = { revision, sourceState: "local" };
        await settings.update("featuresGenDir", `${relativeDirectory}/.features-gen`, vscode.ConfigurationTarget.Workspace);
        const project = entry === "CodeLens" ? "--project shop" : "--project=shop";
        await settings.update("playwrightCommand", `npx playwright test ${project}`, vscode.ConfigurationTarget.Workspace);
        await vscode.commands.executeCommand(grouping === "Tag" ? TAG_GROUPING : FEATURE_GROUPING);

        const root = provider.getRootTestItem(grouping === "Tag" ? `tag:${TAG}` : file);
        assert.ok(root, `The native ${grouping} root must be discoverable`);
        const candidates: vscode.TestItem[] = [];
        if (grouping === "Tag") {root.children.forEach((row) => candidates.push(row));}
        else {root.children.forEach((outline) => outline.children.forEach((row) => candidates.push(row)));}
        assert.equal(candidates.length, entry === "Ambiguous" ? 3 : 2);

        const source = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const rowFor = ({ line, key, caseTag, example }: typeof SIBLING) => {
          const row = candidates.find((item) => item.id === `${file}:${line}`);
          assert.ok(row?.range, `Missing native Examples row at ${file}:${line}`);
          assert.equal(row.label, LABEL);
          assert.equal(row.uri?.fsPath, file);
          assert.equal(row.range.start.line + 1, line);
          const scenario = provider.testIdToScenarioMap.get(row.id);
          const tags = scenario?.tags;
          assert.ok(tags?.includes(key) && tags.includes(caseTag));
          assert.equal(scenario?.sourceVersion, version);
          const { repositoryId, ...binding } = scenario?.sourceBinding ?? {};
          assert.match(repositoryId ?? "", /^[a-f0-9]{64}$/);
          assert.deepEqual(binding, expectedBinding);
          assert.deepEqual(scenario?.caseIdentity, { id: caseTag.slice("@SW_CASE_".length), example });
          assert.equal(source.lineAt(row.range.start.line).text.split("|")[2]?.trim(), example);
          return row;
        };
        const sibling = rowFor(SIBLING);
        const selected = rowFor(SELECTED);
        if (entry === "Ambiguous") {
          const before = new Set(savedTestRuns().map(run => run.id));
          await runFromEditor("CodeLens", source);
          const output = await nativeOutput(await savedExample(before, selected));
          assert.match(output, /lines 21 and 22/);
          assert.match(output, /unique/);
          assert.ok(!fs.existsSync(marker));
          return;
        }
        const unrelated = grouping === "Tag"
          ? provider.getRootTestItem("tag:@TEST_SPW-603")?.children.get(`${file}:24`)
          : root.children.get(`${file}:24`);
        assert.ok(unrelated, "The fixture must discover the scenario outside the tag group");

        const profile = provider.registeredRunProfiles.find(({ label }) => label === "Run");
        assert.ok(profile);
        const request = () => new vscode.TestRunRequest([grouping === "Tag" ? root : selected], undefined, profile);
        const notificationStop = entry === "Context" && process.env["SPECWRIGHT_WORKBENCH_PORT"];
        if (entry === "Restart" || entry === "CodeLens" || notificationStop) {
          const hold = path.join(directory, "hold");
          fs.writeFileSync(hold, "");
          const stop = new vscode.CancellationTokenSource();
          const previous = new Set(savedTestRuns().map(run => run.id));
          const before = new Set(catalog.list().map(({ id }) => id));
          const ui = notificationStop ? await connectProgressUi() : undefined;
          const running = entry === "Restart" ? Promise.resolve(profile.runHandler(request(), stop.token))
            : runFromEditor(entry === "CodeLens" ? "CodeLens" : "Context", source);
          try {
            await waitUntil(() => fs.existsSync(marker) && fs.readFileSync(marker, "utf8").includes("shop:selected:0"),
              30_000, "the selected example to enter the blocking step");
            if (ui) {
              await vscode.commands.executeCommand("notifications.showList");
              const notice = await ui.expectNotification(/payments\.feature/, "center");
              await notice.getByRole("button", { name: "Cancel" }).click({ timeout: 5_000 });
            } else if (entry === "CodeLens") {
              await vscode.commands.executeCommand("testing.cancelRun");
            } else {stop.cancel();}
          } finally {
            stop.dispose();
            if (ui) {
              await vscode.commands.executeCommand("notifications.hideList");
              await ui.dispose();
            }
            await running;
          }
          const cancelled = await savedExample(previous, selected);
          assert.equal(savedItem(cancelled, selected)?.tasks[0]?.state, SKIPPED);
          const stopped = catalog.list().filter(({ id }) => !before.has(id));
          assert.deepEqual(stopped.map(run => run.state), ["cancelled"]);
          assert.deepEqual(stopped[0]?.results.map(result => result.outcome), ["interrupted"]);
          assert.equal(provider.getItemStatus(selected.id), undefined, "Stop must clear the running badge without recording a failure");
          assert.equal(fs.readFileSync(marker, "utf8").trim(), "shop:selected:0");
          fs.unlinkSync(hold);
          fs.unlinkSync(marker);
        }
        const previousRuns = new Set(savedTestRuns().map(({ id }) => id));
        const previousArtifacts = new Set(catalog.list().map(({ id }) => id));
        if (entry === "Story" || entry === "Traceability") {
          await runFromPanel(entry, () => catalog.list().some(({ id }) => !previousArtifacts.has(id)));
        } else if (entry === "Palette" || entry === "Outline" || entry === "CodeLens" || entry === "Context") {
          await runFromEditor(entry, source);
        } else {
          await profile.runHandler(request(), token.token);
        }

        const saved = entry === "Traceability" ? undefined : await savedExample(previousRuns, selected);
        const output = saved ? await nativeOutput(saved) : "";
        const markers = ["shop:selected:0", "shop:selected:1"];
        if (grouping === "Tag") {markers.push("shop:sibling:0");}
        assert.ok(fs.existsSync(marker), output);
        assert.deepEqual(fs.readFileSync(marker, "utf8").trim().split("\n").sort(), markers, output);

        const [artifact, ...extra] = catalog.list().filter(({ id }) => !previousArtifacts.has(id));
        assert.ok(artifact, "The Run profile must seal an artifact");
        assert.equal(extra.length, 0);
        assert.equal(artifact.state, "complete");
        assert.ok(!JSON.stringify(artifact).includes(PRIVATE_CELL));
        assert.equal(artifact.shards.length, 1);
        assert.ok(artifact.shards[0]?.success);
        assert.match(artifact.shards[0].command, /--project=shop/);
        const results = artifact.results.map((result) => {
          assert.equal(result.scenario.filePath, normalizePath(file));
          assert.equal(result.sourceVersion, version);
          const { evidenceRoot, iterations } = result;
          assert.equal(evidenceRoot, workspace.uri.fsPath);
          assert.equal(iterations?.length, 1, "Each sealed result must own exactly one example row");
          const [iteration] = iterations;
          assert.ok(iteration);
          const { name, sourceLine, outcome, attempts, evidenceRefs } = iteration;
          assert.ok(sourceLine);
          const discovered = provider.testIdToScenarioMap.get(`${file}:${sourceLine}`);
          assert.ok(discovered?.caseIdentity && discovered.sourceBinding);
          assert.deepEqual(iteration.caseIdentity, discovered.caseIdentity);
          assert.deepEqual(result.sourceBinding, discovered.sourceBinding);
          if (entry === "Outline") {
            assert.equal(result.scenario.kind, "outline");
            assert.equal(result.scenario.line, SELECTED.outlineLine);
          } else if (result.scenario.kind === "examplesBlock") {
            assert.equal(result.scenario.line, sourceLine - 2);
          } else {
            assert.equal(result.scenario.line, sourceLine);
            assert.deepEqual(result.caseIdentity, discovered.caseIdentity);
          }
          if (entry === "Traceability") {assert.equal(result.testKey, "602");}
          assert.equal(outcome, result.outcome);
          assert.equal(attempts, result.attempts);
          assert.deepEqual(iteration.sourceBinding, result.sourceBinding);
          assert.equal(iteration.sourceVersion, version);
          const proofs = evidenceRefs?.filter((ref) => ref.endsWith(".txt")).map((ref) => {
            const proofPath = path.join(evidenceRoot, ref);
            const capturedVersion = result.evidenceVersions?.[ref];
            assert.ok(capturedVersion, `Missing captured version for ${ref}`);
            assert.equal(capturedVersion, sourceFileVersion(proofPath), `Unexpected file version for ${ref}`);
            return fs.readFileSync(proofPath, "utf8");
          }).sort();
          return { name, sourceLine, outcome, attempts, proofs };
        }).sort((left, right) => left.sourceLine - right.sourceLine);
        assert.deepEqual(results, [
          ...(grouping === "Tag" ? [{ name: LABEL, sourceLine: SIBLING.line, outcome: "passed", attempts: 1, proofs: ["sibling:0"] }] : []),
          { name: LABEL, sourceLine: SELECTED.line, outcome: "passed", attempts: 2, proofs: ["selected:0", "selected:1"] },
        ]);

        if (entry === "Traceability") {return;}
        assert.ok(saved);
        assert.equal(savedItem(saved, selected)?.tasks[0]?.state, PASSED);
        if (grouping === "Tag") {assert.equal(savedItem(saved, sibling)?.tasks[0]?.state, PASSED);}
        else {assert.ok(savedItem(saved, sibling)?.tasks.every(({ state }) => state === 0) ?? true);}
        assert.ok(savedItem(saved, unrelated)?.tasks.every(({ state }) => state === 0) ?? true);
        assert.match(output, /Passed on attempt 2/);
        assert.match(output, grouping === "Tag" ? /\bRunning 2 tests using\b/ : /\bRunning 1 test using\b/);
      } finally {
        token.dispose();
        if (previousFixture === undefined) {delete process.env[FIXTURE_ENV];}
        else {process.env[FIXTURE_ENV] = previousFixture;}
        try {
          fs.rmSync(directory, { recursive: true, force: true });
        } finally {
          await settings.update("playwrightCommand", previousCommand, vscode.ConfigurationTarget.Workspace);
          await settings.update("featuresGenDir", previousFeaturesGenDir, vscode.ConfigurationTarget.Workspace);
          await vscode.commands.executeCommand(previousGrouping);
        }
      }
    });
  }
});
