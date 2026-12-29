# Run and debug tests

Specwright discovers `.feature` files and presents their scenarios in VS Code's **Testing** view. Discovery starts when the Testing view resolves, when you refresh, or when a run needs tests. It does not perform a full workspace discovery during ordinary startup. You can run or debug the whole workspace, one feature, one scenario, a Scenario Outline, or one Examples row.

## Before you run

Your workspace needs a working [`playwright-bdd`](https://vitalets.github.io/playwright-bdd/) and Playwright configuration. Specwright generates specs before Playwright unless an eligible exact run reuses verified output, or your Playwright configuration already performs generation.

If Specwright skips a feature, open **Problems** to find the file. Other readable features stay available. While you edit a feature, Testing may keep its last readable rows. Save the corrected file and refresh Testing to clear the warning. Until then, treat counts in Workspace Overview and mappings in Story Explorer as incomplete.

If the Testing view is empty, start with [Troubleshooting: features do not appear in Testing](troubleshooting.md#features-do-not-appear-in-testing).

## Choose where to run from

| Where you are working | What you can do |
| --- | --- |
| **Testing** view | Run, debug, stop, or inspect features, scenarios, outlines, and Examples rows. |
| **Feature editor** | Choose **Run Feature File** at the top of the file. With tests grouped by **Feature**, you can also click the run icon beside `Feature:`. Use CodeLens above a scenario, outline, or Examples row to target it directly. |
| **Editor context menu** | Place the cursor inside a scenario or on an Examples row and choose **Specwright > Run Scenario** or **Debug Scenario**. |
| **Explorer context menu** | Select one `.feature` file and choose **Specwright > Run Feature File**. For **Run and Publish**, select one feature or folder. |
| **Command Palette** | Use commands under the **Specwright** category. Run and debug commands use the open `.feature` file, or let you pick one. |

![Run a whole feature with the Run Feature File CodeLens](../images/running_feature_code_lens.gif)

![Run a whole feature from the gutter icon beside the Feature line](../images/running_feature_gutter.gif)

## Run a test

1. Open the **Testing** view.
2. Expand a feature until you reach the scope you want to run.
3. Select the **Run** icon, or use the action in the feature editor.

Specwright prepares the specs, starts Playwright and streams each attempt to Test Results. For a selection tied to a source version, Specwright checks the source again before confirming the verdict. An unchanged exact scenario or Examples-row run may reuse verified default `npx bddgen` output, while still running Playwright and checking the exact generated target. Hooks, tags, debug, broad scopes, custom generation, uncertainty, and changed inputs regenerate. The status bar and Test Results output show the observed stage: **Preparing run**, **Generating tests**, **Running**, or **Finishing run**. Editor-triggered feature and scenario runs show the same progress in a notification. During execution, the running label includes the logical scenario count when available and says **retrying tests** while a retry is active. Test Results output identifies the scenario and attempt. When detailed progress is unavailable, Specwright keeps a generic running label.

Save the feature before running or debugging a scenario from CodeLens or the editor context menu. After changing the feature, use the current CodeLens over the scenario or Examples row you want to run.

If you see **A test run is already in progress**, Specwright is preparing or running another test. Wait for it to finish or cancel it, then try again. Specwright does not queue the second request.

An exact **Run** from Testing or a saved CodeLens selection is tied to the feature text that created it. If that source changes before Playwright starts, refresh Testing or the editor and run the current item again. If you edit the feature during execution, Specwright discards stale results. A cancelled run stays cancelled.

When Specwright can read the local Git checkout, it records the checkout ID and commit with the selected feature. It marks untracked files and files whose bytes differ from the commit as local. If the checkout changes before or during a bound run, refresh Testing and run the selection again. You can still run features outside Git.

To identify a test across edits, give the scenario or outline a unique tag such as `@SW_CASE_checkout`. For an outline, give each row a distinct `sw_example_id` value, such as `visa` or `amex`. Use lowercase letters, digits and internal hyphens, up to 32 characters. Specwright leaves out ambiguous IDs. Run targets still use the feature path and source line.

Finishing the steps does not finish the run: After hooks, browser context and video cleanup, and worker shutdown may remain. The live count can also reach its total before configured retries finish. **Finishing run** follows an observed runner completion boundary; reaching the total does not trigger it. The Testing run closes only after Playwright exits and the final JSON report is reconciled. Select the status bar item to open the Specwright output channel.

Use **Stop** in Testing to cancel a run. Testing keeps completed verdicts and marks interrupted or unstarted tests as skipped. Test Results output identifies interrupted tests, and the saved run records the interruption. A test that already failed or reached its configured timeout keeps its failure result.

![Run one scenario with the Run Scenario CodeLens](../images/running_scenario_side.gif)

### Run one Scenario Outline row

Each Examples row is a first-class item in the Testing view and receives its own CodeLens actions.

When an outline title contains Examples placeholders, its row and the Run or Debug scenario picker show the resolved title. For example, `Scenario Outline: Add (<left>/<right>) widgets` gives `Add (2/2) widgets`. The outline group keeps the template title.

Playwright requires unique titles within the same suite, even when you select one row. If two rows both produce `Pay by card`, use a title such as `Pay by <method> with <sw_example_id>` and regenerate the specs. For standard generated specs, Specwright can point to both conflicting feature lines before Playwright starts. Separate rules can reuse the same row label.

Choose **Run Example** or **Debug Example** above that row to target it. Code generation still runs when the project requires it, but Specwright targets the matching row and reports the outcome there.

When BDD projects use different tag filters, a selected scenario or Examples row runs or debugs in every project that generated it. If any selected case is missing from all generated projects, Specwright stops before launching Playwright.

![Run one Scenario Outline row with the Run Example CodeLens](../images/running_example.gif)

### Run by tag

Use **Run by tag…** above a tagged feature and enter an expression, or configure a default expression with `playwrightBddRunner.tags`. The expression is passed to `bddgen`, so only matching specs are generated.

### Run in parallel

Choose **Run All Tests in Parallel** from the Testing view or the Command Palette. The first run asks for a worker count and remembers it. You can also enable workers through `playwrightBddRunner.parallelExecution` and set `playwrightBddRunner.maxParallelProcesses`.

The worker count controls concurrency that Playwright permits across files and projects. A feature normally generates one spec file, so hundreds of scenarios in that one feature do not become parallel solely because Specwright passes `--workers`. Use Playwright's `fullyParallel` configuration when you deliberately want tests within one generated file to run in parallel.

When you select individual scenarios or Examples rows in the Testing view, **Run** and **Run in Parallel** combine adjacent compatible selections into one `bddgen` pass when generation is needed, then one Playwright invocation. The exact generated spec lines still constrain that invocation, so similarly named scenarios and unselected siblings do not run. The default `npx playwright test` command also supports batching with one literal project selector such as `--project=shop` or `--project shop`. Debug, broad selections, tags, Specwright's `preRunCommand`, and other custom or delegated commands continue to run separately. Playwright hooks and fixtures keep their usual per-process lifetime. Set `playwrightBddRunner.batchSelectedTests` to `false` when your suite relies on one process lifecycle per selected test.

### Run a pre-flight command

Set `playwrightBddRunner.preRunCommand` when a build, fixture setup, or other local task must succeed before every test run. A failing pre-run command stops the test run and writes its output to the Specwright channel.

## Organize the Testing view

In **Testing**, right-click a Specwright test and open **Group tests by**.

- Tags
- File
- Scenario type
- None
- Feature

Changing the grouping changes the Testing view and can change which run icons appear in the editor gutter. It does not move or modify feature files.

![Change how tests are grouped from the Testing view's Group tests by menu](../images/views.gif)

## Debug with breakpoints

Set a breakpoint in a `.feature` file or TypeScript/JavaScript step definition, then choose a **Debug** action.

When you debug a feature-file breakpoint, Specwright:

1. Runs `bddgen` so generated specs are available.
2. Finds the generated line that corresponds to supported Gherkin steps, scenarios, and Examples rows.
3. Mirrors the breakpoint to that generated spec and starts VS Code's JavaScript debugger.
4. Removes the mirrored breakpoint when the debug session ends.

The debugger pauses in the generated specification, or in your step definition after you step in, rather than in the `.feature` file. This is expected: the JavaScript debugger can bind only to executable JavaScript.

Debug requests one attempt with Playwright's `--retries=0` flag, even when `playwrightCommand` includes a retry count. Ordinary Run keeps the project's retry policy. A retry count set inside a test suite with `test.describe.configure()` can still override Playwright's project and CLI setting.

If your project writes generated specs outside `.features-gen`, set `playwrightBddRunner.featuresGenDir` to the matching directory. Step-definition breakpoints still work if a feature-file breakpoint cannot be mapped.

## Read results

While a run is active, the **Test Results** panel streams Playwright and `bddgen` output, marks each completed scenario, and writes lines such as `[127 / 500]`. After the run, it shows the final scenario summary with Gherkin steps, durations, failures, and clickable stack traces.

When `bddgen` fails, Specwright reports its exit code and records the generation failure in run history. Specwright adds JSON to its Playwright reporter list for result mapping. To use the reporters declared in your Playwright configuration, turn on `playwrightBddRunner.useConfigReporters` and include a `['json']` reporter without an `outputFile` setting. Saved run commands show your configured reporter flags and use relative paths within the workspace. Absolute paths that Specwright cannot verify as belonging to a workspace folder appear as `[Path unavailable]`, including when no folder is open. When saving a run with a generated file filter, Specwright shows `[Command unavailable]` if the workspace link no longer resolves.

Specwright keeps only the newest 256 KiB from stdout and stderr as diagnostic tails. The full process output still streams to Test Results. If a tail is truncated, a notice reports its retained and discarded byte counts. A Playwright JSON report larger than 16 MiB stops result ingestion for that run with a specific size-limit message; a workspace report over the limit is skipped for board badges instead of blocking them. File-based reports are checked against this limit before they are read, then parsed in the extension host. Inline attachment bodies are ignored, but their encoded bytes still count toward the whole-report limit; file-based evidence paths are unaffected.

- A retry that eventually passes stays green. Its final scenario summary says **Passed on attempt 2**, or the corresponding attempt number. A first-attempt pass has no retry annotation.
- A passing result combined from multiple Playwright projects says **Passed after retries** when any project required a retry. Attempt counts are not added across projects.
- If the same scenario runs in multiple Playwright projects, the least successful result is shown.
- Missing step-definition suggestions are surfaced when `bddgen` skips scenarios for missing steps.
- If a feature is outside your `playwright-bdd` `features` glob, Specwright explains why the targeted run produced no result.

## Review a failure

Right-click a failed test in **Testing** and choose **Open Defects**. To compare runs, open **Specwright: Open Defects** from the Command Palette. A test that passed on retry has no failure draft. For a final failure, check the steps, error and available evidence before [exporting a report or linking a Jira bug](defects.md).

## Stop a run

Use VS Code's **Stop** action in the Testing view. For a feature or scenario run started from CodeLens or an editor menu, use **Cancel** in its progress notification. Specwright ends the Playwright process tree and marks tests that did not run as skipped. A deliberately stopped run is shown as cancelled, not failed. A debug run stops the same way, and its debug session ends with it.

## Commands

Palette run and debug commands use the active `.feature` file. If none is open, select a feature file; scenario commands then use the scenario at the cursor or ask you to choose one. Commands that run with tags also ask for a tag expression.

**Generate Missing Step Definitions** and **Go to Step Definition** act on the file in the editor, so the palette lists them only while a `.feature` file is open. The commands in the table below are always listed.

| Task | Commands |
| --- | --- |
| Discover tests | **Discover Tests** |
| Run tests | **Run All Tests**, **Run All Tests in Parallel**, **Run Feature File**, **Run Scenario**, **Run Scenario with Tags**, **Run Feature File with Tags** |
| Debug tests | **Debug Scenario** |
| Review failures and tracked Jira bugs | **Open Defects** |
| Change the Testing view | **Group tests by**: **Tags**, **File**, **Scenario type**, **None**, or **Feature** |
| Inspect the extension | **Show Test Output**, **Validate Configuration** |

CodeLens and menu actions continue to pass their exact target. The Testing view and CodeLens are the clearest way to choose an individual Scenario Outline Examples row.

## Limits to be aware of

- Feature and folder runs use the source path recorded in each generated spec. Symbolic links inside the `playwrightBddRunner.featuresGenDir` directory are skipped without a message, so specs reached only through a link do not run. Selecting `features/login` leaves out both `features/login.feature` and `archive/features/login`. If you manage generation yourself, run `bddgen` before selecting a file or folder.
- Feature and folder runs also include projects whose `outputDir` differs from `playwrightBddRunner.featuresGenDir`, but there Playwright matches generated specs by path instead of by recorded source. In those directories, a run can also pick up a stale spec, or another feature whose path ends the same way: selecting `spec` also runs `features/spec`. A directory above the project counts too: if the project is in `pay/app`, selecting the folder `pay` runs every feature generated in those directories. A feature generated only by a project with another output directory is selected by path in the same way. A project whose `featuresRoot` shortens the generated path can be missed.
- If the directory set in `playwrightBddRunner.featuresGenDir` does not exist, Specwright matches feature and folder runs by path alone. If you manage generation yourself, the run covers only the projects you have already generated and does not tell you about the others. If no project has generated the selected file or folder, the run ends with Playwright's "No tests found" error.
- Run and Debug check the `Generated from` source path and the generated test lines for the selected scenario or Examples row. If a line points to a suite instead of a test, Specwright stops before launching Playwright. Run `bddgen`, then check `playwrightBddRunner.featuresGenDir` and your bddgen features configuration.
- A breakpoint on a shared Background step pauses once for every scenario that executes that step.
- Code generation and result mapping depend on the output format emitted by your installed `playwright-bdd` and Playwright versions.

## Next steps

- [Configure commands, reports, tags, workers, and output directories](settings.md#execution)
- [Write and maintain feature files](features.md)
- [Troubleshoot runs and debugging](troubleshooting.md)
