import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as vscode from "vscode";
import { OUTLINE_ID_SEPARATOR } from "../../../test-providers/constants";
import { isOutlineExampleRow } from "../../../parsers/feature-parser";
import { activateExtension, activatedTestProvider, waitUntil } from "./fixture-host";
import { connectProgressUi } from "./progress-ui";
import { openTestRunOutput, savedTestRuns, type SavedRun } from "./native-test-results";

const OUTLINE_NAME = "Native retry state <row>";
const RETRY_ENV = "SPECWRIGHT_NATIVE_RETRY_OUTLINE";
const PASSED = 3;

async function retryOutline() {
  const provider = await activatedTestProvider();
  await vscode.commands.executeCommand("playwrightBddRunner.setFeatureBasedOrganization");
  await vscode.commands.executeCommand("playwrightBddRunner.discoverTests");
  const scenario = [...provider.testIdToScenarioMap.values()].find(
    (candidate) => candidate.isScenarioOutline && candidate.outlineName === OUTLINE_NAME
  );
  assert.ok(scenario?.isScenarioOutline);
  const feature = provider.getFeatureItem(scenario.filePath);
  assert.ok(feature);
  const outlineId = `${scenario.filePath}${OUTLINE_ID_SEPARATOR}${scenario.outlineLineNumber}:${OUTLINE_NAME}`;
  const outline = feature.children.get(outlineId);
  assert.ok(outline, `outline ${outlineId} not found in the real controller`);
  const rows: vscode.TestItem[] = [];
  outline.children.forEach((row) => rows.push(row));
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.label), [
    "Native retry state first",
    "Native retry state second",
    "Native retry state third",
  ], "native Test Explorer rows must show substituted outline titles");
  return { provider, outline, rows };
}

suite("retrying outline state in VS Code Test Results", () => {
  test("green outline rows distinguish successful retries from a first-attempt pass", async () => {
    const { provider, outline, rows } = await retryOutline();

    const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
    const previousCommand = settings.inspect<string>("playwrightCommand")?.workspaceValue;
    const previousEnv = process.env[RETRY_ENV];
    const profile = provider.registeredRunProfiles.find((candidate) => candidate.label === "Run");
    assert.ok(profile);
    const token = new vscode.CancellationTokenSource();
    const startedAt = Date.now();
    const previousRuns = new Set(savedTestRuns().map((run) => run.id));
    try {
      process.env[RETRY_ENV] = "1";
      await settings.update("playwrightCommand", "npx playwright test", vscode.ConfigurationTarget.Workspace);
      await Promise.resolve(profile.runHandler(new vscode.TestRunRequest([outline], undefined, profile), token.token));

      let saved: SavedRun | undefined;
      await waitUntil(() => {
        saved = savedTestRuns().find((run) => !previousRuns.has(run.id)
          && run.completedAt !== undefined
          && run.completedAt >= startedAt
          && run.items?.some((item) => item.item.extId.endsWith(`\0${outline.id}`)));
        return saved !== undefined;
      }, 15_000, "the completed native Test Results record");
      assert.ok(saved?.items);
      const itemFor = (item: vscode.TestItem) => saved?.items?.find(
        (entry) => entry.item.extId.endsWith(`\0${item.id}`)
      );
      const outlineState = itemFor(outline);
      assert.equal(outlineState?.ownComputedState, PASSED, "final outline report must pass");
      for (const row of rows) {
        const state = itemFor(row);
        assert.equal(state?.tasks[0]?.state, PASSED, `${row.label} must be passed in VS Code`);
      }
      assert.equal(outlineState.computedState, PASSED, "outline must compute as passed");

      await vscode.commands.executeCommand("testing.showMostRecentOutput");
      const output = await openTestRunOutput(saved.id);
      const summaryFor = (row: string): string | undefined => output.getText().split(/\r?\n/).find(
        (line) => line.startsWith(`✔ Scenario Outline: ${OUTLINE_NAME} (Native retry state ${row})`)
      );
      const first = summaryFor("first");
      assert.ok(first, "the clean row must appear in native Test Results output");
      assert.ok(!first.includes("Passed on attempt") && !first.includes("Passed after retries"),
        "the first-attempt pass must have no retry annotation");
      for (const row of ["second", "third"]) {
        const summary = summaryFor(row);
        assert.ok(summary, `${row} must appear by name in native Test Results output`);
        assert.ok(summary.includes("Passed on attempt 2"), `${row} must explain its passing retry`);
      }
    } finally {
      token.dispose();
      await settings.update("playwrightCommand", previousCommand, vscode.ConfigurationTarget.Workspace);
      if (previousEnv === undefined) {delete process.env[RETRY_ENV];}
      else {process.env[RETRY_ENV] = previousEnv;}
    }
  });

  test("Run in Parallel batches selected rows and the next Run keeps its own selection and workers", async () => {
    const api = await activateExtension();
    assert.ok(api.runArtifacts, "runArtifacts not exposed by ExtensionApi");
    assert.ok(api.seedParallelProfilePrompted, "parallel profile seeding not exposed by ExtensionApi");
    const catalog = api.runArtifacts;
    const { provider, rows } = await retryOutline();
    const [first, second] = rows;
    assert.ok(first && second);
    const firstRow = { item: first, sourceLine: 8, attempts: 1 };
    const secondRow = { item: second, sourceLine: 9, attempts: 2 };
    const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
    assert.equal(settings.get("parallelExecution"), false, "the fixture disables ordinary parallel execution");
    const previousCommand = settings.inspect<string>("playwrightCommand")?.workspaceValue;
    const previousEnv = process.env[RETRY_ENV];

    async function runSelectedRows(label: string, expected: readonly (typeof firstRow)[]): Promise<string> {
      const profile = provider.registeredRunProfiles.find((candidate) => candidate.label === label);
      assert.ok(profile, `missing ${label} profile`);
      const selected = expected.map(({ item }) => item);
      const known = new Set(catalog.list().map((artifact) => artifact.id));
      const previousRuns = new Set(savedTestRuns().map((run) => run.id));
      const startedAt = Date.now();
      const token = new vscode.CancellationTokenSource();
      try {
        await profile.runHandler(new vscode.TestRunRequest(selected, undefined, profile), token.token);
      } finally {
        token.dispose();
      }

      const fresh = catalog.list().filter((candidate) => !known.has(candidate.id));
      assert.equal(fresh.length, 1, `${label} must seal one artifact`);
      const [artifact] = fresh;
      assert.ok(artifact);
      assert.equal(artifact.state, "complete");
      assert.equal(artifact.shards.length, 1, "selected rows must share one Playwright invocation");
      const [shard] = artifact.shards;
      assert.ok(shard?.success);
      const iterations = artifact.results.flatMap((result) => {
        assert.ok(result.iterations, `unexpected scenario in the artifact: ${result.scenario.name}`);
        return result.iterations;
      });
      const actual = iterations
        .map(({ name, sourceLine, outcome, attempts }) => ({ name, sourceLine, outcome, attempts }))
        .sort((left, right) => left.name.localeCompare(right.name));
      assert.deepEqual(actual, expected.map(({ item, sourceLine, attempts }) =>
        ({ name: item.label, sourceLine, outcome: "passed", attempts })));

      let saved: SavedRun | undefined;
      await waitUntil(() => {
        saved = savedTestRuns().find((run) => !previousRuns.has(run.id) &&
          run.completedAt !== undefined && run.completedAt >= startedAt &&
          run.items?.some((item) => item.item.extId.endsWith(`\0${firstRow.item.id}`)));
        return saved !== undefined;
      }, 15_000, `the completed native ${label} Test Results record`);
      assert.ok(saved?.items);
      const stateFor = (row: vscode.TestItem) => saved?.items?.find(
        (item) => item.item.extId.endsWith(`\0${row.id}`)
      );
      for (const row of rows) {
        const state = stateFor(row);
        if (selected.includes(row)) {
          assert.equal(state?.tasks[0]?.state, PASSED, `${row.label} must pass in native ${label} results`);
        } else {
          assert.ok(state === undefined || state.tasks.every((task) => task.state === 0),
            `${row.label} must remain unrun in native ${label} results`);
        }
      }
      await vscode.commands.executeCommand("testing.showMostRecentOutput");
      const output = await openTestRunOutput(saved.id);
      assert.match(stripVTControlCharacters(output.getText()), new RegExp(`\\bRunning ${selected.length} tests? using\\b`),
        `Playwright must execute exactly the ${label} selection`);
      return shard.command;
    }

    try {
      process.env[RETRY_ENV] = "1";
      await api.seedParallelProfilePrompted(true);
      await settings.update("playwrightCommand", "npx playwright test", vscode.ConfigurationTarget.Workspace);

      const parallel = await runSelectedRows("Run in Parallel", [firstRow, secondRow]);
      assert.match(parallel, /(?:^|\s)--workers=7(?:\s|$)/);

      const ordinary = await runSelectedRows("Run", [firstRow]);
      assert.doesNotMatch(ordinary, /(?:^|\s)--workers(?:=|\s|$)/);
    } finally {
      await settings.update("playwrightCommand", previousCommand, vscode.ConfigurationTarget.Workspace);
      if (previousEnv === undefined) {delete process.env[RETRY_ENV];}
      else {process.env[RETRY_ENV] = previousEnv;}
    }
  });

  test("Debug stops the selected worker from Testing and the debugger, then reruns only that row", async function () {
    this.timeout(120_000);
    const { provider, rows } = await retryOutline();
    const name = "Native retry state first";
    const selected = rows.find((row) => {
      const scenario = provider.testIdToScenarioMap.get(row.id);
      return scenario !== undefined && isOutlineExampleRow(scenario) && scenario.substitutedName === name;
    });
    assert.ok(selected, "the named first row must be in the native controller");
    const profile = provider.registeredRunProfiles.find((candidate) => candidate.label === "Debug");
    assert.ok(profile);
    const settings = vscode.workspace.getConfiguration("playwrightBddRunner");
    const previousCommand = settings.inspect<string>("playwrightCommand")?.workspaceValue;
    const previousEnv = process.env[RETRY_ENV];
    const ui = await connectProgressUi();
    const token = new vscode.CancellationTokenSource();
    let session: vscode.DebugSession | undefined;
    const events: string[] = [];
    const startedListener = vscode.debug.onDidStartDebugSession((started) => {
      if (started.name === "Debug Playwright-BDD Scenario") {session = started; events.push("started");}
    });
    const endedListener = vscode.debug.onDidTerminateDebugSession((ended) => {
      if (ended.id === session?.id) {events.push("terminated");}
    });
    try {
      process.env[RETRY_ENV] = "1";
      await settings.update("playwrightCommand", "npx playwright test", vscode.ConfigurationTarget.Workspace);
      const workspace = vscode.workspace.workspaceFolders?.[0];
      assert.ok(workspace);
      const gate = path.join(workspace.uri.fsPath, ".debug-stop");
      const worker = path.join(gate, "worker");
      const request = () => new vscode.TestRunRequest([selected], undefined, profile);
      const completedResult = async (previousIds: Set<string>): Promise<SavedRun> => {
        let saved: SavedRun | undefined;
        await waitUntil(() => {
          saved = savedTestRuns().find((run) => !previousIds.has(run.id) && run.completedAt !== undefined &&
            run.items?.some((item) => item.item.extId.endsWith(`\0${selected.id}`)));
          return saved !== undefined;
        }, 15_000, "the completed native Debug Test Results record");
        assert.ok(saved?.items);
        return saved;
      };
      for (const control of ["Testing", "Debugger"]) {
        const previous = new Set(savedTestRuns().map(run => run.id));
        fs.mkdirSync(gate);
        const stop = new vscode.CancellationTokenSource();
        const running = Promise.resolve(profile.runHandler(request(), stop.token));
        try {
          await waitUntil(() => fs.existsSync(worker) && !!fs.readFileSync(worker, "utf8"),
            30_000, control + " to reach the running Playwright worker");
          assert.ok(session);
          await ui?.expectStatus("Running");
          if (control === "Debugger") {await vscode.debug.stopDebugging(session);}
          else {stop.cancel();}
          await running;
          assert.deepEqual(events, ["started", "terminated"], control);
          const pid = Number(fs.readFileSync(worker, "utf8"));
          assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH",
            control + " left the Playwright worker alive");
          const stopped = await completedResult(previous);
          if (control === "Testing") {
            assert.equal(stopped.items?.find(row => row.item.extId.endsWith(`\0${selected.id}`))?.tasks[0]?.state, 5);
          }
        } finally {
          stop.cancel();
          stop.dispose();
          await running.finally(() => fs.rmSync(gate, { recursive: true, force: true }));
        }
        session = undefined;
        events.length = 0;
      }
      const previousRuns = new Set(savedTestRuns().map((run) => run.id));
      await profile.runHandler(request(), token.token);
      events.push("returned");
      await waitUntil(() => events.includes("terminated"),
        15_000, "the actual native Debug session completing");
      assert.deepEqual(events, ["started", "terminated", "returned"]);
      const saved = await completedResult(previousRuns);
      const stateFor = (row: vscode.TestItem) => saved?.items?.find(
        (item) => item.item.extId.endsWith(`\0${row.id}`)
      );
      assert.equal(stateFor(selected)?.tasks[0]?.state, PASSED, "the named Debug row must finish green");
      for (const sibling of rows.filter((row) => row !== selected)) {
        const state = stateFor(sibling);
        assert.ok(state === undefined || state.tasks.every((task) => task.state === 0),
          `${sibling.label} must not run in the selected-row Debug request`);
      }
      await vscode.commands.executeCommand("testing.showMostRecentOutput");
      const output = (await openTestRunOutput(saved.id)).getText();
      const summary = output.split(/\r?\n/).find(
        (line) => line.startsWith(`✔ Scenario Outline: ${OUTLINE_NAME} (${name})`)
      );
      assert.ok(summary && !summary.includes("Passed on attempt"), "the named Debug row must have a clean passing summary");
      assert.ok(!output.includes("Native retry state second") && !output.includes("Native retry state third"),
        "native Debug output must contain no sibling execution");
    } finally {
      token.cancel();
      token.dispose();
      startedListener.dispose();
      endedListener.dispose();
      await ui?.dispose();
      await settings.update("playwrightCommand", previousCommand, vscode.ConfigurationTarget.Workspace);
      if (previousEnv === undefined) {delete process.env[RETRY_ENV];}
      else {process.env[RETRY_ENV] = previousEnv;}
    }
  });
});
