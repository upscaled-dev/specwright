# Changelog

See what changed in each Specwright release.

We follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and use [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.17.1] - 2027-01-02

### Changed

- Clarified Playwright BDD setup, standard Playwright setup and the repository preview. [Getting started](docs/getting-started.md) · [Standard Playwright preview](docs/runs.md#preview-standard-playwright-from-this-repository)
- Updated the in-editor walkthroughs and troubleshooting guides. Documented where to check run requirements, supported inputs and limits. [Troubleshooting](docs/troubleshooting.md) · [Playwright execution requirements](docs/playwright-execution-safety.md#supported-inputs)

## [0.17.0] - 2027-01-02

### Added

- Open **Specwright BDD > Automation > Test Explorer**, then choose **Load Playwright tests** in the Testing toolbar. Collection requires Node.js on PATH and one trusted local folder with TypeScript tests, a root TypeScript Playwright config and local Playwright Test 1.64.0. It is limited to 30 seconds and 1,024 cases across projects and repeats. Use **Open Playwright Source** to open a case declaration.
- In **Testing**, use **Run Playwright Test** or **Debug Playwright Test** for one eligible `.spec.ts` case and **Cancel Test Run** to stop it. Execution requires an isolated CommonJS-mode TypeScript config and a supported Node.js version on arm64 macOS or Linux. [Execution requirements](docs/playwright-execution-safety.md#supported-inputs)
- Review verified outcomes and retries in **Test Insights**. For a final failure, right-click the case in **Testing** and choose **Open Defects** to review its draft and source.
- In **Framework Map > Scan paths**, choose **Playwright Test** to scan saved source offline. Follow supported hooks, fixtures, classes, methods and API requests to their source. **Used by** lists verified callers.

### Fixed

- Keep automatic Playwright BDD fixtures visible in focused scenario maps and leave uncertain fixture method and request links unresolved.
- Keep imported Playwright case histories separate by config, source layout and full title, including leading and trailing spaces. Results without comparable history still contribute to run totals.

## [0.16.0] - 2026-12-30

### Added

- In Story Explorer, use **Load Jira details** and **Scan & suggest** to preview a regular expression against the loaded Jira field. Edit the pattern and assign stable IDs to titles before linking them. Saved patterns apply to the same Jira site, project and field in this workspace.
- In Test Insights, choose **Report locations** to watch workspace-relative paths for Playwright JSON reports. Use **Scan reports** to import existing runs or retry after a report finishes writing. Scanning is opt-in for trusted local workspaces.

### Changed

- Use **Add Item** in **Test File Pattern** to manage feature globs. Specwright converts existing single-glob settings to lists in trusted workspaces.

### Fixed

- Story Explorer distinguishes Jira access errors from successful reads with no recognized criteria and keeps local mappings available.
- Test Insights keeps the selected run during background imports and waits for the displayed report to refresh before enabling exports.

## [0.15.0] - 2026-12-30

### Changed

- Use a list of feature globs per workspace folder. Testing watches the same paths it discovers, including overlapping globs. In Framework Map, choose **Scan paths** to inspect part of a folder without replacing the full map. Size errors identify the file and distinguish individual files from combined source.
- Framework Map opens on demand. Focus on one discovered scenario or example, or scan the selected workspace folder. Cancel a scan without losing the previous map. Refresh reuses unchanged feature files in the open panel. An optional local cache opens read-only until you refresh.
- Save and cache large Framework Maps using compact JSON. Full exports use portable JSON. Hide steps, step definitions, hooks or fixtures and select a step to highlight its path. Select **Show logs** to inspect scan timing, file counts and snapshot sizes.

### Fixed

- Refresh the focused scenario after a different feature file changes. If the selected scenario changes, choose it again before opening its source.
- Mark previous Testing results as outdated when feature paths or workspace folders change. A replacement scenario at the same line no longer inherits a current pass from an earlier run.

## [0.14.1] - 2026-12-30

### Changed

- Refresh the README and run guide demos for running tests and changing the Testing view. Add demos for Framework Map and Impact Analysis.
- Raise the Framework Map scan ceiling to 30,000 source files.

### Fixed

- Skip `.vscode-test` and `.claude/worktrees` inside the workspace when discovering features, step definitions, and Framework Map setup.
- When Framework Map hits the file scan limit, show which settings narrow the scan, including when the panel falls back to its read-only cache.
- Stop the scan if a shared factory that can change a step's tags or keyword cannot be read or inspected within the scan limits.

## [0.14.0] - 2026-12-29

### Added

- Open **Automation > Impact Analysis** in the Specwright sidebar to review a committed Git change, a local pull request or a Jira criterion. Follow the evidence to the exact test and implementation lines, then run only the examples you select. Impact Analysis is experimental. Keep your full regression suite enabled.
- Turn on **Collect runtime observations** to see which steps and assertions Playwright reached on each attempt, including retries. Reopen saved runs from Story Explorer or Impact Analysis.
- Choose **Benchmark full suite** to compare recommendations with actual failures and measure the cost of collecting observations. The benchmark runs the suite twice.
- Use **Team knowledge** to review glossary suggestions and business rules. Approved versions live in `.specwright` for Git review. Drafts stay private. Import shared observations to compare runs and inspect conflicting records.
- Choose **Explore tests** on an approved rule to search linked examples, keep selections across pages and save a filtered map for offline review.

### Fixed

- Recheck the selected examples and source revision before running. If the checkout changes, Specwright asks you to review it again.
- Keep Playwright retry results tied to the right Examples row. If Specwright cannot confirm that a stopped run has ended, it explains why another run is blocked.

## [0.13.0] - 2026-12-29

### Added

- Open **Automation > Impact Analysis** in the Specwright sidebar to find tests from requirement wording. Review the reasons and source lines, check individual scenarios or Examples rows, then run the selection in Playwright BDD. **Compare suggestions** previews a different ranking without changing your choices. Impact analysis is experimental. Keep your full regression suite enabled.
- Use **Workspace > Story Explorer** and **Coverage** to follow a Jira story and its acceptance criteria to runnable examples. Review the evidence again when a criterion changes.
- Open **Automation > Framework Map** to follow a scenario through step definitions and shared code, or find other tests that use a method.
- Use **Settings > Connections** to manage Jira and Xray accounts. The workspace overview brings test discovery, recent results and failures together.
- Compare lower and upper amount limits in offline requirement reviews, including cases where the two ranges cannot both be satisfied.

### Changed

- Stop retrying a sign-in or read when Xray or Jira asks for a pause of more than one minute. The request fails at once and the error says how long to wait.
- Publish saves a recovery record before it sends results, and sends nothing if that record cannot be saved. If the window closes during an import, the run is shown as possibly succeeded when you return.
- **Clear Local Run History…** asks you to wait while results are being imported or attachments are uploading.
- Save a feature file before creating tests from several scenarios or pushing scenario text to Xray. Specwright refuses both while the file has unsaved changes, so it does not create a test it cannot tag or push text you have not saved.
- Test Insights rejects imported Playwright reports that start or end more than five minutes in the future. When its history is full, it shows one warning per session for test runs it cannot save.
- Stop a Framework Map save that runs longer than two minutes and report that the graph was not saved. Save again to retry.
- Run single scenarios and Examples rows from generated specs up to 8 MiB. Above that, Specwright asks you to run the whole feature or split it, instead of telling you to regenerate the spec.
- Match feature and folder runs by path alone when the `playwrightBddRunner.featuresGenDir` directory does not exist, instead of refusing to run.
- **Specwright: Search Jira Project** refuses a project key or search that contains the saved Jira token, or is a piece of it 16 characters or longer. You can now search for your account email.
- Keep ordinary wording such as "Basic checkout" and "Authorization: manager approves refunds" in Framework Map labels and exports. Credential masking now leaves text there if it reads as plain words, so check exports for passwords made of ordinary words. When `Basic` is followed by several groups of capital letters, all of them are masked.
- Refuse to push a scenario's text to an Xray test while another scenario's push to the same test is running, and say so. Pushes to different tests now run side by side. Previously the second push was dropped without a message.
- Remove the five separate grouping commands, such as "Specwright: None", from the Command Palette. They stay in the **Group tests by** menu.
- Name the limit when a feature or folder run stops because the generated spec directory has more than 12,000 entries or is nested more than 32 levels deep.
- The release script requires a visible changelog entry under Unreleased before bumping the version. Headings, comments, link definitions and fallback text inside `<canvas>` or `<iframe>` do not count. It also refuses unknown or repeated flags, and its own flags when npm kept them because they came before `--`, and says which flags to add after `--`. Use `npm run release:minor -- --dry-run`.
- Write a line to the Specwright log when a background process left by `playwrightBddRunner.preRunCommand` is stopped on macOS or Linux. If your tests need that process, start it outside the hook, for example with Playwright's `webServer`.
- Replay and pilot forms from an earlier build must be generated again if their Git comparison includes an unsupported file, even one that was deleted or only changed its executable bit.
- **Convert … to … parameter** is no longer offered where its edit could be wrong: for optional text or an alternative in the pattern, directly after `$` in a template literal, in a definition file that does not parse, or for a handler it cannot extend safely.
- Rename the link picker's "Link another test" heading to "Link to test". Picking a test for a scenario that has one replaces that link.
- In Explorer, select one feature file for **Run Feature File** or one feature file or folder for **Run and Publish**. If you select several, Specwright asks you to choose one.
- Store pending attachments separately for each workspace. Clearing or pruning one workspace’s copies leaves the others intact. You may need to reattach the originals for uploads pending from an older version.
- Preserve unreadable run and publication records and their attachments. If Specwright cannot safely update run history, new results that fit the history limit stay available for the current session.
- Block repeat imports and attachment retries when an unreadable record could mean the same run was already published to that site.

### Fixed

- Keep scenarios in caller reviews when a Playwright BDD hook or fixture still reaches the reviewed code. Framework Map shows the setup path and names setup it could not read.
- Match Scenario Outline steps through their Examples values in Go to Definition, hover, Find All References and usage counts. Step definitions written with escaped characters, such as `'I\'m logged in'`, now match, and regular expressions without `^` or `$` match anywhere in the step, as Cucumber does.
- Generate step definitions that match steps containing slashes, parentheses or backslashes. An unquoted `<placeholder>` becomes `{}`, so it accepts any Examples value.
- Keep usage counts and unused-step warnings on the right definitions while a step file has unsaved edits. Accepting a step suggestion replaces the text you typed after the keyword.
- Keep the whole scenario when comparing it with Xray or pushing it. The text no longer stops at a comment between tags and their Examples block, or at a description line that starts with a word such as "Background".
- Finish stopping a run on macOS and Linux as soon as its processes exit, instead of after a fixed wait of at least two seconds. Processes left behind after Playwright stops cleanly are ended too.
- Keep a `playwrightBddRunner.preRunCommand` that reads keyboard input from hanging the run. It now gets an immediate end of input.
- Show a warning when a run starts at the same moment as another one, instead of marking its tests as failed.
- Start runs while another VS Code window is saving or clearing its own run record, instead of reporting that the record needs repair or cannot be read.
- Name the rate limit or server outage when Xray or Jira reads and connection tests run out of retries, in place of advice to check your network connection.
- Show Xray's reason when it refuses a query or change with an error such as HTTP 400. A proxy or sign-in page that answers for Xray is no longer accepted as a successful sign-in.
- Allow more upload time for large result imports. Cancelling a search no longer stops a sync that is waiting on the same Xray sign-in.
- Show Xray's own reason when a publish is refused. Publish no longer offers to send results again when Xray's response names no execution key or cannot be read.
- Show new feature files in traceability without a delay of up to five minutes.
- Unlink a test tag that is separated from its scenario by blank, comment or description lines. If the tag is above `Feature:`, Specwright tells you to remove it by hand. Scenarios without a title can be linked and unlinked, and creating a test from one asks for a title first.
- Linking or unlinking a scenario no longer reports a failure when a formatter moves the scenario or rearranges its tags on save.
- After an unlink, the next pick in the link picker follows the scenario when a formatter moves it on save, instead of tagging another scenario with the same name. If Specwright cannot find the scenario, it asks you to reopen the picker.
- When saving the file adds another test tag that applies to the scenario, Specwright names the test tags instead of reporting the link as done.
- **Create tests** follows each selected scenario when a save or another edit moves it, instead of using another scenario with the same name. It creates no test for one that was renamed, removed, or given different steps or a test tag.
- When **Create tests** cannot link a new test, the log names the test and the reason. A test tag added in the meantime is kept.
- Find Matrix rows by feature file name in the board search. Each Matrix file header counts all of the file's matching rows, and issue keys sort by number, so CALC-2 comes before CALC-10.
- Keep Test Sets visible when the Repository tab reaches its row limit. Each tab now has its own limit.
- Name the feature file or limit that prevents Defects from checking case IDs in the current checkout. Jira issues with more than 30 case labels keep their associations after a refresh.
- Read acceptance criteria from Jira task and decision lists, and list criterion IDs skipped because they have no text. Tests you already tagged stay listed under **Local mapping, no unique match found in Jira** when the loaded Jira text has no unique match.
- Keep the Test Insights period, filters, run and page when its tab is hidden. Keyboard focus stays on the run or failure you select in Defects.
- Keep the coverage board updating when a scenario has a very long name or path, or appears in more than 64 projects. If the latest data still cannot be shown, the board says its lists are out of date and turns off row actions until it can.
- Allow scenarios with long paths and names to be selected, unlinked, pushed and dropped onto a test. These actions previously did nothing.
- Apply board searches typed while the lists are still updating, and keep keyboard focus on the Matrix page controls after changing page.
- Show that a search did not complete in the link picker even when its list is also cut short.
- Keep the Framework Map scan and selection when you return to its tab, instead of scanning the workspace again.
- Save the Framework Map again after a crash leaves its lock file behind, once the lock is at least four minutes old. Saving also works in a workspace folder opened through a symbolic link and on drives without hard links.
- Include every Examples row in **Export All Scenarios** when comments, blank lines or a description split the table. Titles and tags containing `|` no longer shift catalog columns, and catalogs use the same order and path style on every machine.
- Refresh the Framework Map, steps and tags when the workspace is inside a folder named like an excluded one, such as `test-results` or `node_modules`.
- Run folders with hundreds of feature files without exceeding the command length limit.
- Include projects whose `outputDir` differs from `playwrightBddRunner.featuresGenDir` in feature and folder runs. Specs there are matched by path, so a run can also include a stale spec or a feature whose path ends the same way. Single-scenario and Scenario Outline runs still use only the configured directory.
- Explain why a Jira project download failed, such as a rejected request, a size limit or an issue with invalid data, and name the issue when its key is known. A download that passes the search index limit stops early and suggests a shorter date range.
- Download Jira projects that contain large tables. A page of results may now be larger than 256 KiB, and only the 16 MiB limit for the whole download applies.
- Search task lists, decisions, mentions, emoji and status labels in Jira descriptions. The panel says how many issues have description content it could not read in full.
- Find words next to a mention, emoji or status in a Jira description, and text in expand titles and image captions, in **Specwright: Search Jira Project**.
- Find a criterion written in an expand title or image caption by its number, unless the description text already uses that number.
- Find words such as `SHA-256` that look like issue keys, and words inside very long camel-case names. A match in a criterion ranks above an equally rare match in a summary, whatever the length of the text.
- Find names that contain digits by the words inside them in Framework Map and **Search Jira Project**. For example, "checkout" finds `CheckoutV2`.
- Search Framework Map titles for text such as `cart.ts:20` when no source line matches. The title index also holds twice as many words before search falls back to literal text.
- Report the result when you choose **Sync** while a background sync is running. If the Xray site changes during a sync you asked for, a message says the sync stopped and to sync again.
- Keep tests that are linked or created while a sync is running, instead of showing them as missing in Xray. Adding tests to a Test Set or Test Plan is followed by a sync unless Xray reports that it added none.
- Keep loading members when you refresh a Test Set and Xray returns shorter pages than requested, up to 100 pages. If no project's Test Sets can be read, the last sync time stays unchanged.
- Show a message when step definitions cannot be added or saved, a step cannot be inserted, the sync project picker cannot open, or Publish receives an unreadable Jira search result.
- Generate specs again when you repeat a scenario or Examples row after editing a step or feature file in a nested folder with an output name, such as `src/coverage` or `features/reports`. Folders with these names at the top of the project are still ignored. If a nested one has thousands of files, or scripts that every run rewrites, repeated runs may generate specs each time.
- Run features and folders when the generated spec directory contains a symbolic link, instead of refusing to run. Links are skipped, so specs reached only through a link are left out.
- List every Specwright setting in **Specwright: Open Support Snapshot**, and leave out debug log entries, which pushed out run and error records.
- Count a scenario once in its tag group when the feature and the scenario have the same tag.
- The release script no longer starts a real release from `--type=minor --dry-run` or `npm run release --dry-run`. If the version bump, a source check or the release commit fails, it restores `package.json`, `package-lock.json` and `CHANGELOG.md`. If one of them holds your own edit or you staged its deletion or rename, it leaves the files and index alone and prints the recovery command. It also stops before the release commit when one of those files changed during the run or something else was staged.
- The release script checks the packaged extension against the release commit and version. Artifact verification accepts filenames with spaces. Passing `--commit` or `--version` to `release-artifact.mjs` without `--verify` stops before packaging. `npm run package:vsix` adds `-dirty` to the file name only when the tree had changes before its own version bump.
- Impact analysis in Git mode no longer stops when a commit touches a lockfile, image, symbolic link or submodule. It analyzes the source files and names each unsupported file that was added, edited or removed in a warning.
- When Jira or Xray refuses a write because of rate limiting (HTTP 429), Specwright shows how long to wait if the service provides a retry time. The wait stays visible even if the Xray response body fails to load or you cancel while Specwright restores a refused attachment. The refused file and any unsent files stay pending.
- **Create tests** stops at the first rate-limit refusal. The remaining scenarios are reported as not attempted, and nothing is added to a Test Set or Test Plan after one.
- **Create bug** can be chosen again when the request never reached Jira, for example with no network connection. Before, the failure stayed locked as an uncertain result although no bug could exist.
- If Jira doesn’t confirm a **Create bug** request, Defects names the original Jira site, even after you switch sites. Check that site for the bug. If it’s missing, choose **Release this failure…** and confirm to try again.
- **Convert … to … parameter** changes the step definition and leaves the Gherkin step intact. Specwright skips edits that would insert a required argument after an optional one. Steps with repeated values open the action list faster.
- When a scenario has more than one test tag, Specwright names the tags and asks before replacing them. Replacing or unlinking a test now handles comma-separated tags without leaving a stray comma that breaks the feature file.
- Run or debug the scenario or Examples row at the cursor from the editor context menu. If an edit makes a CodeLens action stale, Specwright stops before it can launch the wrong test.
- Show individual Examples rows in Testing even when the heading is `Scenario:` or `Example:`. Escaped pipes and literal dollar signs keep their values, and text after the last pipe no longer shifts later rows.
- Keep the feature Background in effect for later rules when an unnamed Rule has its own Background.
- Keep local tests available if Specwright cannot recover the record of past publishes on startup. Reload the VS Code window to retry recovery before publishing or creating a Test Execution.
- Prevent a double-click from starting a second run while Specwright prepares the first.
- Begin stopping Playwright when VS Code shuts down even if a notification is still open.
- Record `bddgen` failures and their exit codes in run history for suite, file, folder and tag runs. A missing project file no longer triggers advice to install a command.
- Preserve quoted test names containing `--reporter=` when setting up Playwright reporting. Saved commands keep your reporter flags, omit the JSON reporter Specwright adds and hide absolute paths it cannot verify.
- Keep the story and its approvals visible after a temporary Jira reload failure. Story Explorer marks the data as stale and explains field or size errors on the affected story. If Jira denies access, it clears the affected details.
- Keep your place in Test Insights when you edit a bug draft in Defects.
- Speed up **Refresh** and **Verify fix** in Defects by checking which feature files changed before parsing them again.
- Recognize Jira issue IDs up to 32 digits in Defects, Story Explorer and Impact Analysis. A partial refresh in Defects keeps the same issue selected if it’s still listed. Saved issues with invalid IDs are read-only until Jira confirms them.
- Send only results that pass the preflight checks when creating or updating an Xray Test Execution. Excluded results stay in local history.
- Recognize unchanged feature files reached through symbolic links when publishing. Specwright skips evidence files reached through links inside the workspace.
- Show **No result** in Story Explorer when Specwright cannot read a newer run that could change the outcome.

## [0.12.0] - 2026-12-23
### Changed

- Rerun individual scenarios and Examples rows faster by reusing verified generated specs within the current session. Set `playwrightBddRunner.reuseGeneratedSpecs` to `false` if generation depends on external or dynamic inputs.
- Run compatible selections together in Testing, including with **Run in Parallel**. Set `playwrightBddRunner.batchSelectedTests` to `false` if each selection needs its own setup and teardown.
- See generation, reuse checks and Playwright timings in the test output at Debug log level.

### Fixed

- Stop an exact run if its feature changes before launch. If the file changes during execution, keep the earlier result off the edited scenario.

## [0.11.0] - 2026-12-23
### Added

- Open Test Insights from the Testing view to compare failure rates and run times, find recurring failures, and review individual results in a paginated table. Reports show which days have recorded runs and flag incomplete results.
- Import Playwright JSON reports from CI and custom runners. Import requirements include a copyable command and a sample report. Duplicate reports are skipped.
- Export a date range as interactive HTML or CSV, or print a summary to PDF. Set how long to keep workspace history or clean it up manually.

## [0.10.0] - 2026-12-23
### Added

- Format defect descriptions and templates with toolbar controls and Markdown previews. Jira reports retain supported formatting, and unchanged Impact examples stay out of submitted reports.
- Verify a fix from a tracked Jira issue by rerunning its saved case or example. Compare the result with the original local failure, review project and environment changes, and cancel verification without changing Jira status.

## [0.9.2] - 2026-12-21
### Changed

- Removed the Playwright project and environment dropdowns from Defects. You can still search for either value.

## [0.9.1] - 2026-12-21
### Added

- Open **Defects** from the Traceability toolbar, including before connecting to Xray.

## [0.9.0] - 2026-12-21
### Added

- Open **Defects** from Testing to review final failures, customize the report template, select evidence and export a draft offline.
- Create or link Jira Cloud bugs without Xray. Optional team tracking shows existing reports for the same scenario or example, checks again before creation and lets testers refresh or update Jira status from VS Code.

## [0.8.0] - 2026-12-20
### Added

- Publish shows cancellable Jira attachment preparation and upload progress, including the active file, transferred bytes, and overall progress.

### Changed

- Publish separately tagged Scenario Outline Examples blocks to their own Xray test keys. Each Test Run status is calculated from the rows owned by its mapped key, including when adding results to an existing execution.
- Test Sets show membership details before their summary. Empty sets say **No tests** and offer Open and Copy only. Generated legacy names remain available in hover text and search.
- Pin the development toolchain and Dev Container to Node 26.15.1. CI quality checks run on Node 26.15.1 and Node 24.21.0.

### Fixed

- The Publish dialog shows Jira's per-file attachment limit and identifies unsupported filenames and oversized files before upload. Pending files can be retried without importing results again, while uncertain uploads are retained for review.


## [0.7.12] - 2026-11-12
### Fixed

- Keep the Coverage Board Publish form visible and update completed runs without a manual refresh, including runs that finish while the form is loading.

### Changed

- Place Select Projects before Sync in the Coverage Board toolbar.

## [0.7.11] - 2026-11-10
### Added

- Open linked stories from Coverage Board Mapping cards using requirement tags and synced test coverage.

## [0.7.10] - 2026-10-15
### Fixed

- Sync respects the projects checked in Select Projects to Sync, including tagged test lookups. The viewed project and previously synced projects no longer widen ordinary Sync.
- Accepting the project picker saves the exact selection. Clearing all checkboxes syncs nothing, including after reloading the workspace.
- A failed project fetch no longer refreshes unchecked projects from the previous catalogue.


## [0.7.9] - 2026-10-12
### Changed

- Refresh the locked VS Code API declarations to 1.140.0 while retaining the declared VS Code 1.99 minimum and existing API usage.
- Update the release-policy YAML parser to an exact js-yaml 5.4.3 pin while preserving workflow and dependency-automation rejection checks. Keep Mocha 11 for the minimum VS Code host's embedded Node runtime.
- Update the VS Code test runner to test-electron 3.1.0 on the pinned development Node runtime, retaining exact minimum and current host targets.
- Update VSIX packaging to VSCE 4.0.0 on the pinned development Node runtime, retaining the existing artifact inventory and provenance checks.
- Update the browser-test DOM to jsdom 30.1.2 with matching major-version typings, preserving the bundled webview rendering and interaction checks.
- Update development Node to 24.21.0, Node typings to the 24 line, and Vitest with matching V8 coverage to 5.0.3.
- Enforce 95% coverage floors for statements, branches, functions, and lines across the existing source inventory, with source-mapped browser coverage and behavioral regressions.
- Use native TypeScript 7 for type checking, watch mode, and integration compilation while retaining the TypeScript 6 API for ESLint.
- Update compatible development dependencies and migrate the repository's tested pair to playwright-bdd 9.2.1 and Playwright 1.64.0, with Playwright bounded to its tested minor line.
- Run progress shows observed preparation, generation, execution, retry activity, and finishing stages in the status bar, Test Results output, and editor-run notifications.
- Passing retries keep their green result and show the successful attempt number in the scenario summary. Combined multi-project results use a general retry annotation.


### Fixed

- Publish dialog Browse opens the file chooser and carries selected attachments through confirmation and Jira upload.
- Step catalogs preserve definitions in unnamed workspace sections without displaying an undefined folder name.
- Failed or malformed Xray test responses no longer mark missing tests as verified absent; additive sync retains known tests.


## [0.7.8] - 2026-10-11
### Changed

- Debug requests zero Playwright CLI retries for standard project settings; ordinary Run keeps configured retries.

### Fixed

- Test Explorer runs only the selected same-titled Scenario Outline's rows in one Playwright invocation.
- Scenario Outline rows that pass on retry show passed in Test Explorer instead of retaining an earlier timeout or failure icon.


## [0.7.7] - 2026-10-11
### Fixed

- A Testing run closes after Playwright completes even if final scenario status mapping fails.


## [0.7.6] - 2026-10-11
### Fixed

- Xray metadata sync retains more than 20,000 explicitly queried keys and verified absences without rejecting the snapshot.
- Test Set sync applies the same organization item limit to live and cached state, preserves incomplete membership details, and reports omitted projects accurately when both limits apply.
- The Extension Host test harness resolves installed dependencies from checkout-local fixtures, preserves bddgen through Playwright cancellation, and verifies the generated named scenario.

### Validation

- Native Windows, macOS, and Linux CI passed. The user also confirmed the fix on a Windows machine after release.

## [0.7.5] - 2026-10-11

### Fixed

- Large Xray catalogues no longer fail metadata or organization snapshot validation after syncing. Metadata from all synced projects remains available without a new global test-count cutoff.
- The Coverage Board pages Matrix rows in file order, keeping All Projects usable with large catalogues. Search covers every row, including rows beyond the current page.

### Validation

- Automated acceptance covers 30,000 populated tests across three projects. Verification against the affected live Xray account remains pending. The existing 10,000-tests-per-project fetch limit still applies. Repository and Test Set organization snapshots retain their separate 20,000-item limit and report truncation when reached.


## [0.7.4] - 2026-10-09
### Changed

- Stopping an installed Playwright test first lets its CLI finish fixture, worker, and browser cleanup. When an initial cleanup check cannot establish survivors, cancellation releases with the reason logged. Previously confirmed survivors remain blocked through an unreadable retry and every known survivor is retained, including large trees. Windows taskkill requires a fresh match of the root's PID and creation time; weak process identities are scoped to the OS boot to avoid matching reused PIDs after a restart.

### Validation

- Native Windows cancellation and Stop then Run verification in the affected workspace remain pending.

## [0.7.3] - 2026-10-06
### Added

- Creating an Xray test from a scenario or the Coverage Board can now add it to an existing Test Set, Test Plan, or both. Targets are checked before creation, and a failed association keeps the created test and any local tag.
- **Clear Local Run History…** now sits at the end of the Traceability panel's overflow menu, after Manage Xray Connection. It stays in the Command Palette as well.

### Changed

- The Traceability panel's Repository and Test Sets tabs now date the catalogue. Each project row says "synced 5m ago", and "synced 2h ago (stale)" once the cache has passed its lifetime, in the same words as the connection row.
- The Coverage Board's **Select projects...** button goes idle while the project picker is open, wherever it was opened from, and its hover text says the picker is already open.

### Fixed

- Publishing results with a Test Plan now checks that the plan exists and is accessible before importing. Invalid keys and failed lookups leave the form open for correction without importing results.
- The Traceability panel keeps its connection row when a connected workspace has no tagged scenarios yet, so **Select Projects to Sync** stays in reach for a first sync instead of the panel showing only the empty message.
- A tracker that provides no Test Repository or Test Sets now says so on those tabs instead of asking for a sync that could never fill them.
- Running a Test Repository folder from the Traceability panel now covers that folder only. A remote path carrying `.` or `..` segments resolves to the folder it names, and a folder actually named Unfiled stays separate from the tests that sit in no folder.
- Refreshing the same Test Set from two places at once no longer fails the second one when the first is cancelled. The refresh stops only once every caller has walked away.
- Select Projects to Sync no longer pins the current scope when you confirm the checked boxes unchanged, so a project you tag later is still synced. Opening the picker from the board while it is already open reuses the open one instead of loading the project list twice.

## [0.7.1] - 2026-09-02
### Added

- The test key on a Coverage Board card now opens that test in the tracker. The key on the Available and Mapped cards is a real control with hover text, and clicking it leaves the card's checkbox, drag, and link actions untouched.

### Fixed

- The Sync and Select projects... buttons in the Mapping toolbar show hover text again, including while a running sync disables them. The Sync text names the exact projects the next run will fetch, or says the scope is empty, and follows changes to the View project and the sync list.
- Board tooltips paint above the sticky section headers instead of being sliced where they overlap.

## [0.7.0] - 2026-09-02
### Added

- **Select projects...** sits next to Sync in the Coverage Board's Mapping toolbar. It opens the same Select Projects to Sync list as the command palette, so the projects a sync fetches can be changed without leaving the board.

### Changed

- The board's header project dropdown is now labelled **View project**. It names the project the board works in: it filters what the board shows, loads that project, and is the target for create and publish actions.
- Picking a project on the board no longer widens the scope of every later sync. That standing scope comes from your tags, the default project key, and projects already catalogued, or from Select Projects to Sync once that list is set. Every sync still fetches the project the board is working in by name, alongside that standing scope, whether you run it from the board, the panel title, or the command palette.
- The Traceability panel's organization tabs share one icon vocabulary: a Jira project shows the project glyph on both tabs, and a Test Set member carries the beaker like every other remote test, with its mapped state in the tone and description instead of the icon. The Create Test Set command now uses the sidebar's Test Set list glyph.

### Fixed

- The Traceability panel's connection row, and its Select projects to sync action, show on the Repository and Test Sets tabs again instead of only on Workspace.

## [0.6.0] - 2026-08-27
### Added

- **The Traceability panel now has Workspace, Repository, and Test Sets tabs.** Workspace keeps the existing by-test or by-feature-file mapping, untraced scenarios, available tests, and run badges. Repository mirrors each synced project's read-only Xray Test Repository folders, showing how many remote tests a folder holds and how many of them are mapped locally. Test Sets lists read-only remote Test Sets with their summary, remote member count, locally runnable count, remote-only count, and their members. The filter and the row actions apply to the tab you are on, and the panel reopens on the tab you left.
- **Sync Traceability now caches the Test Repository and Test Set catalogues** for the projects already in your sync scope, under the same site, account, and workspace as the rest of the cache. An ordinary sync bounds how much it loads and reports how many projects it left out instead of presenting partial coverage as complete. A membership list too large to load exactly is marked incomplete, and member details from an earlier sync stay visible marked as last-known. The first sync after this release refetches the remote catalogue so it carries each test's repository folder.
- **Run folder and publish** and **Run Set and publish** run the mapped scenarios a Repository folder or a Test Set holds. A folder covers itself and every folder beneath it, without duplicates. A Test Set is refreshed to its exact membership first, then a confirmation names the remote, locally runnable, and remote-only counts and lists the members it found. Confirming runs only the mapped local scenarios shown, through the same preflight, local run, and Publish workflow as any other batch. Remote-only tests never run locally, an incomplete catalogue offers no run at all, and nothing runs if the refresh fails, is cancelled, stays incomplete, or leaves no local scenarios. Specwright never starts a run inside Xray.

### Changed

- Multi-selection in the Traceability panel is now limited to 128 rows, matching the number of members a run confirmation lists.

## [0.5.1] - 2026-08-26
### Added

- **Select Projects to Sync** scopes traceability sync to a chosen set of projects. Pick them from a checkbox list on the command palette or the Traceability panel's connection row; clearing the selection restores the automatic scope.
- The Coverage Board's test lists gained a select-all checkbox per list. It selects or clears every test matching the list's current filter, and shows a mixed state when only some are selected.

### Changed

- Mapped test rows in the Traceability panel now show a flask tinted by status, matching the available-test rows, instead of a status glyph.

### Fixed

- A Windows run blocked by an unconfirmed process tree now unblocks itself once those processes are gone. Specwright records each leftover process with the instant it started and re-checks the live process table, so ending them in Task Manager is enough and a restart is no longer required.

## [0.5.0] - 2026-08-17
### Added

- A scenario bddgen skips for a missing step definition now says so in the Test Results output, next to the skipped item, with the command that scaffolds the step. Deliberate @skip and @fixme skips stay quiet.
- Test Explorer statuses survive tree rebuilds. Switching the organization strategy or saving a feature file no longer wipes every badge; the last known verdicts are restored onto the rebuilt items, and a changed file drops only its own.
- Privileged commands, test execution, debugging, generation, credentials, uploads, and remote mutations now share one Workspace Trust boundary. Revoking trust cancels active work and blocks later privileged steps.
- Run entry points now share a language-neutral execution gateway, stable run intent, and one artifact path. The existing direct Playwright BDD engine remains the default.
- Release candidates now carry a checksum, CycloneDX SBOM, and artifact-set manifest bound to the exact source commit.
- **Find in Traceability** opens the Traceability panel and focuses its always-visible filter. The panel supports keyboard navigation and multi-selection, while retaining its filter, expanded rows, and selection across refreshes.

### Changed

- Remote operations classify reads and writes explicitly. Unsafe writes are never replayed without idempotency or reconciliation, and ambiguous results retain a durable operation ID for recovery.
- Confirmed attachments are uploaded from bounded, extension-owned snapshots so later file edits or symlink changes cannot alter retry contents.
- Process output, JSON reports, inline attachments, persisted artifacts, and report cleanup now have explicit ownership and memory bounds.
- Command Palette, CodeLens, editor, Explorer, Test Explorer, debug, and publish actions resolve exact targets through the same run contract.
- Traceability adapters negotiate versions, validate runtime messages, and use bounded activation and disposal.
- CI pins the supported VS Code and runner dependency versions. A release tag promotes the successful main candidate for the same commit without rebuilding it.
- The Traceability panel now renders only visible rows, keeping large mappings responsive, and offers scenario, test, mapping, connection, and trust actions inline.
- Coverage Board Test Set and Test Plan actions now work from both the available and mapped test lists. Checked tests share one selection across the lists.

### Fixed

- Windows run events and stored artifacts now use the same canonical scenario path, preserving result and status reconciliation.
- Scenario Outline and Examples-row targeting now fails closed when generated output cannot identify the exact case.
- Debug cancellation terminates the owned root session and contains cleanup failures without masking the run result.
- Generated integration fixtures no longer leak into ordinary feature discovery.
- Local bddgen and Playwright commands no longer run through VS Code's Electron executable. Standard Windows npm and pnpm command shims now resolve to Node correctly.
- Jira attachment uploads now send the attachment's actual bytes in the request body.
- Xray connection diagnostics now recognize GraphQL error envelopes returned with HTTP 400 as expected server responses.


## [0.4.45] - 2026-07-31
### Added

- **Long runs now report each scenario as soon as it finishes.** Test Explorer items, the Test Results output, the status bar, and editor-run progress update while Playwright is still active. The final JSON report still reconciles the completed run. Feature and scenario runs started from CodeLens or editor menus now show a cancellable progress notification too.

## [0.4.44] - 2026-07-31
### Added

- **Run Locally and Publish can run a selected set of mapped scenarios.** Cmd/Ctrl-select scenario rows in the Traceability tree, then right-click one selected row and run the existing command to execute that selection as one batch before the Publish workflow opens. The single-row and all-mapped shortcuts still work as before.

## [0.4.43] - 2026-07-31
### Added

- **The connection test confirms which Jira account you are using.** Test Connection now asks Jira who the stored email and API token authenticate as before it lists projects, and reports "Jira authenticated as \<name\>" in its result. A token that Jira refuses is named at that point, with the site's own reason, instead of surfacing later as an empty project list.

### Changed

- **A failed connection test says what actually happened.** Every failure past the login used to read "Xray GraphQL probe failed (non-OK status or GraphQL errors)". The result now distinguishes a data host that rejects an authenticated call (pointing at `playwrightBddRunner.xray.apiRegion` and the site's Xray license), a rate limit that asks you to wait a minute, a permission refusal quoting Xray's own error, and any other status quoting the server's reply.
- **The Xray setup panel's connection dot no longer shows green when data calls fail.** A connection that authenticated but could not run a single query used to keep the green dot. It now shows red with "Authenticated, but Xray data calls failed", so the dot and the message agree.
- **A rejected request writes the server's own reply to the output channel.** Xray and Jira refusals were logged as the shape of the response body, which meant diagnosing a failure outside the editor. The body is now logged as sent, after credentials, tokens, and the basic-auth header are masked out and any token-like text is scrubbed, clipped to one readable line.
- The "nothing to publish" message now reads "No local runs to publish yet. Run mapped scenarios first.", matching the vocabulary the rest of the publish surface uses.

### Fixed

- **Closing the coverage board cancels a publish in flight.** A publish used to keep importing results and uploading attachments after the board was gone. Cancellation now reaches the result import and every attachment upload: the work stops at the next file, the report names each attachment still pending, and a cancel that lands after the import completed still names the execution it created.
- **The publish dialog reports a failed issue search instead of showing no matches.** A search that failed (missing Jira credentials, a network or permission problem) emptied the result list, which reads exactly like "no such issue". The list now carries the reason, and the project field still offers the keys already known locally.
- A gateway error page no longer becomes the text of a publish failure toast. An HTML response falls back to the plain status, and the page itself is in the output channel.
- Connection failures name their underlying cause (a refused connection, a certificate rejection, a proxy fault) rather than only "fetch failed".
- **A project key that collides with a JQL reserved word no longer breaks sync, search, or the connection test.** A key such as IS went out as a bare word, and Jira refuses a reserved word that is not surrounded by quotation marks, so that project's tests could not be synced or searched, and its connection probe reported no counts. Project keys and issue keys now go out quoted, so any key a project uses is accepted.

## [0.4.42] - 2026-07-30
### Added

- **The Coverage Board's Mapping tab filters and pages each list on its own.** Untraced scenarios, available tests, and mapped tests each get a filter box and a paginator, so a workspace with hundreds of cards no longer paints all of them into one long scroll. A column filter narrows only its own list and combines with the board's header search: the scenario list matches on scenario name, both test lists match on key or summary. A **Rows** dropdown above the columns sets how many cards every list shows (25, 50, or 100, starting at 50) and is remembered per workspace. Each section header counts what it holds, its paginator reads "1-50 of 130" over what the filter left, and a list emptied by a query says "No matches." instead of its nothing-to-map line. The three sections are built from one layout, so headers, buttons, filter boxes, and paginators line up across both columns.

### Changed

- **The Executions tab groups its history under the execution it belongs to.** Every publish used to be a top-level row, so an execution published to more than once appeared several times over with nothing tying those rows together. Each execution is now one row carrying its summary, its most recent date, and how many entries it holds; expanding it lists each create or append beneath it, newest first. A group you collapse stays collapsed as the board repaints, a search opens the groups it matched and shows each one's whole history, and an entry whose import named no execution stays a row of its own.

### Fixed

- **Appending results to an existing execution no longer rewrites its dates.** An appended run carried an information block describing that run, which Xray turns into an update of the execution issue's start and finish date fields: adding a run overwrote the dates already recorded on the execution, and the whole import was rejected when the execution's work type has no such fields on its edit screen (a Sub-Test Execution, for instance, failed with "Field 'customfield_…' cannot be set"). An append now sends only the execution key and the results.
- **Appended example rows carry their label and a correct duration.** Each row of a Scenario Outline is added as an iteration of its test, but the durations went out in milliseconds into a field Xray reads as nanoseconds, so every row showed a time close to zero, and the iterations went out with no parameters at all. Each row now sends a nanosecond duration and an `example` parameter holding the row title Playwright reported, so the iteration table in Xray names its rows and shows their real times.
- A publish the server rejects reports its reason from Jira's error envelopes as well as Xray's own, with token-like text scrubbed out and a long message clipped to one readable line.

## [0.4.36] - 2026-07-29
### Fixed

- **The Test Explorer stop button now cancels a debug run.** Stop did nothing while a scenario was being debugged: the run kept spinning until the debug session was ended from the debug toolbar, and every later run was refused with "A test run is already in progress". Stop now ends the debug session, marks the tests that did not run as skipped, and closes the run, so the next run starts normally.
- Stopping a debug run while it is still generating specs ends the run quietly, instead of reporting the interrupted generation step as a failure.

## [0.4.35] - 2026-07-29
### Fixed

- **Traceability sync now judges each project on its own fetch.** A single project whose catalogue failed to load used to blank the verdicts for every project in scope, hiding healthy projects' unmapped tests and orphan rows; a failure now costs only its own project. A sync that fetched nothing and only reported errors keeps the previous data instead of presenting itself as freshly synced. Cached remote metadata is refetched once on the first launch after this release.
- A publish whose import response names no execution now says so. The imported count is still reported, no dead browse link is offered, and file attachments are skipped rather than recorded against an execution nothing can reach.
- A failed publish leaves the Publish tab on the run you picked, ready for a retry. The run list also stays current while the tab is open, so a run recorded in the meantime can be selected without reopening it.
- The Executions tab shows its empty line once the publish history is cleared, instead of an empty table frame.
- Reloading the window no longer leaves the Coverage Board blank when one of its panes fails to repaint. The remaining panes come back and the failure is logged to the output channel.
- The Coverage Board rebuilds when a setting it renders from changes (sync project keys, default project key, site URL), instead of showing the previous values until something else rebuilds it.

### Changed

- The packaged extension no longer carries the repository's internal working-agreement file.

## [0.3.9] - 2026-07-18
### Fixed

- **Windows: single-row targeting matched nothing, so nothing ran.** Playwright treats CLI file filters as regular expressions, and the `<spec>:<line>` target emitted in 0.3.8 used Windows path separators — `\b`, `\f` and friends are regex metacharacters there, so every targeted run ended in "no tests found" with all scenarios shown as possibly out of scope. Targets are now emitted with forward slashes on every platform.
- Safety net: when Playwright reports "no tests found" for a spec-line-targeted run, the run is retried once with the name-based `--grep` fallback — an unrecognized target (stale spec, path quirk) can no longer end a run with nothing executed.

## [0.3.8] - 2026-07-18
### Fixed

- **Single example-row runs no longer fan out to the whole Scenario Outline** when bddgen's output layout differs from the default. The generated-spec resolver now probes what bddgen actually wrote instead of assuming `<featuresGenDir>/<feature-path>.spec.js`:
  - specs nested under a named BDD project's directory (e.g. `.features-gen/browser/…` from `defineBddProject`) are found;
  - layouts shortened by a `featuresRoot` config are found by retrying with leading path segments stripped;
  - `.spec.ts` output (playwright-bdd v9) is recognized alongside `.spec.js`; when both exist, the newer file wins.
- Debug runs benefit from the same fix: breakpoint mirroring locates the generated spec in the layouts above.
- When the same feature is generated by multiple BDD projects, the run targets the newest spec and a warning names all candidates, the project actually targeted, and how to pin one via `playwrightBddRunner.featuresGenDir`.

## [0.3.7] - 2026-07-18
### Added

- **Richer Markdown catalog exports.** Feature and step catalogs now open with a branded masthead — the Specwright logo inlined in the heading plus headline counts (features/scenarios/tags, definitions/unused) — and close with a matching footer.
- **Browse by tag** section in scenario catalogs: each tag links to the features that carry it.
- **Unused** callout in step catalogs listing every never-referenced step definition in one place.
- Setting `playwrightBddRunner.collapseMarkdownExportSections` (default off) renders the collapsible sections collapsed by default, so large catalogs open as a scannable outline.

### Changed

- The Tags table in scenario catalogs is now two tag/count pairs per row, keeping long tag lists compact.

## [0.3.6] - 2026-07-17
## [0.3.0] - 2026-07-17
### Added

- **Steps panel.** A new "Specwright" container in the Activity Bar with a **Steps** view. Step definitions are grouped by `Given`/`When`/`Then` with a usage count and an unused marker on each; clicking one navigates to its `file:line`. An **Unmatched steps** section groups Gherkin steps that have no matching definition by feature file, with one-click scaffolding for a single step or a whole file.
- **Insert Step…** command — inserts a known step pattern into the active `.feature` file as a snippet, with a tab stop per parameter and `{string}` placeholders wrapped in quotes. Also available as an inline action on step-definition rows in the panel.
- **Export Steps** and **Export All Scenarios** commands — write Markdown catalogs (brand line, Summary section, linked Table of Contents, collapsible sections). The scenario export first asks for a scope — all features, by tag, or a multi-select of feature files — and records the active filter in its Summary; features with no matching scenarios are omitted.
- CodeLens Run/Debug links now render on the `Example:` and `Scenario Template:` Gherkin synonyms, alongside `Scenario:` and `Scenario Outline:`.
- Per-scenario durations in the Test Explorer, shown next to each scenario after a run.
- Actionable error hints when the `npx`, `playwright`, or `bddgen` binary is missing — a run that fails with a "command not found"/"is not recognized" shell error now names the binary and points at installing the project's dependencies, instead of surfacing only raw shell noise.
- New setting `playwrightBddRunner.enableStepsPanel` (default `true`): show or hide the Steps panel. Disabling it releases the panel and its share of the step-usage index.

### Changed

- The Test Explorer stop button now cancels the run: it kills the Playwright process tree (`taskkill /T` on Windows, process-group `SIGTERM` elsewhere), marks any not-yet-run items skipped, and no longer reports the killed subtree as failed.
- The `reporter` setting now also accepts a comma-separated list, the `github`/`blob`/`null` built-ins, and custom reporter module paths — validation checks each token rather than the whole string.
- The Feature-Based (hierarchical) view refreshes incrementally when a single `.feature` file is saved, re-reading just that file instead of re-globbing and re-parsing the whole workspace. Content-grouped views (tags, scenario type, flat) keep the full refresh.
- Run summaries in the Test Results panel report the run's measured wall-clock duration rather than the sum of per-scenario times (which double-counted multi-project and retried entries).
- The release script now bumps `package-lock.json` in lockstep with `package.json`, so a release commit no longer leaves the lockfile stale (the drift that dirtied the next `npm ci`/install).

### Fixed

- Flaky tests that fail then pass on retry now map to **passed**, matching Playwright's exit code, instead of showing as failed.
- A feature, Scenario Outline, or tag run that fails **before** producing any per-scenario results (e.g. a bddgen or compile error) now marks the parent item failed instead of leaving every scenario skipped and hiding the failure. The deliberate "no tests found" out-of-scope case is still explained as skipped.
- Scenario Outline titles that contain placeholders (e.g. `Add (<a>/<b>) widgets`) now resolve their per-row statuses even when the generated-spec line mapping is unavailable, and no longer falsely warn that no results were attributed.
- Multi-project runs use worst-wins when the same scenario runs more than once (chromium + firefox, `repeat-each`), so a failure in one project is no longer masked by a pass in another.
- bddgen errors from runs where codegen is delegated to `defineBddProject` now reach the Problems panel.
- Cancelled runs settle the status bar into a "cancelled" state instead of leaving the spinner running.
- Windows: drive-letter casing no longer breaks run-summary scoping or multi-root debug folder matching (`c:\` vs `C:\` mismatches are canonicalized).

## [0.2.3] - 2026-07-15
### Fixed

- Windows: shell arguments were quoted POSIX-style, but `cmd.exe` does not treat backslash as an escape character — the extra backslashes leaked through to Playwright verbatim. This corrupted any `--grep` pattern containing regex escapes (a title with a `.` matched nothing) and doubled the backslashes in precise `spec.js:line` targets, silently degrading a single Scenario Outline example-row run into a whole-outline `--grep` that fanned out across all Playwright workers (one browser per worker). Quoting is now platform-aware: `CommandLineToArgvW` rules on Windows, POSIX escaping elsewhere.
- When a single example-row run cannot be targeted by its generated spec line, the fallback to the outline-title `--grep` (which runs **all** example rows) is no longer silent: a warning in the Specwright output channel names the exact reason (no generated spec at the expected path, unmapped line, feature outside the working directory).
- Test Explorer: running a feature file or a Scenario Outline node now marks all its descendant scenarios as running while the command executes, instead of showing only the clicked node spinning and then surfacing N results at once.
- CI: the windows-latest unit-test job (red since v0.2.1) — `canonicalCwd` used the host's `path.normalize`, which rewrote the POSIX test paths with backslashes on Windows runners. It now pins `path.win32`/`path.posix` to its `isWindows` flag (identical behavior at runtime, deterministic under test).

### Changed

- Marketplace display name is now "Specwright BDD - Playwright-BDD Test Explorer".

## [0.2.2] - 2026-06-15
### Fixed

- Running or debugging a single Scenario Outline example row now targets exactly that row. playwright-bdd substitutes the example values into each generated test title, so no `--grep` on the source title (which still holds the raw `<placeholders>`) can isolate one row: it either matched every expanded row of the outline (and every row of any same-named outline) or, when the row's full label was used, matched nothing ("no results attributed to … add its path to defineBddConfig"). Runs and debugs now resolve the precise generated test via `<generatedSpec>:<pwTestLine>` from the spec's `bddFileData` line map, falling back to the previous name `--grep` only when no line can be resolved.
- The Test Explorer run path now runs `bddgen` as its own step before Playwright (mirroring the debug path), so the generated spec — and the line map used for the targeting above — is fresh even immediately after editing a feature. As a side effect, bddgen generation errors are surfaced to the Problems panel independently of test pass/fail.

## [0.2.1] - 2026-06-15
### Added

- New setting `playwrightBddRunner.useConfigReporters` (default `false`): run the reporters declared in your Playwright config instead of the extension injecting its own `--reporter` flags, so a custom reporter (e.g. one with a runtime-computed output path) runs alongside the extension's Test Results panel. Add a bare `['json']` entry (no `outputFile`) to your config's `reporter` array — the extension steers it to its temp file via `PLAYWRIGHT_JSON_OUTPUT_NAME` and parses that for result mapping.

### Fixed

- Scenario Outlines whose title contains placeholders (e.g. `Scenario Outline: Login as <role>`) failed to run on Windows ("cannot find the tests"). playwright-bdd substitutes the placeholders in the generated test titles, and `<`/`>` are redirection operators in `cmd.exe`/PowerShell, so the `--grep` was mangled and matched nothing. The grep now wildcards `<…>` placeholders to `.*`, which matches the expanded example titles and removes the shell-hostile characters.
- Windows: scenario results were not attributed back to their feature, so scenarios showed as skipped behind a false "outside the playwright-bdd `features` scope" warning. VS Code's `uri.fsPath` lowercases the drive letter (`c:\`) while Playwright's JSON report uses uppercase (`C:\`); the extension compared those paths verbatim. Path keys and comparisons now canonicalize the drive letter, and the spawned working directory is normalized the same way.


## [0.2.0] - 2026-06-12
### Fixed

- Test Explorer runs no longer hang after the tests finish. The run resolved only when every stdio pipe closed; a process that inherited them and outlived `playwright test` (a `webServer`, a browser/driver process — common on Windows) kept the run spinning forever. The run now settles shortly after the command exits (results are read from the JSON report file, so trailing pipe output isn't needed).
- Debug runs no longer hang after the tests finish in pnpm monorepos. Completion relied on the last child debug session terminating, which stops the lingering `node-terminal` parent; pnpm's extra node layers can leave a debug-attached child alive (or never attach one), wedging that chain forever. A watchdog now watches for the Playwright JSON report — written only after the tests complete, so sitting at a breakpoint can never trip it — and force-stops the session if it hasn't settled shortly after the report appears.


## [0.1.12] - 2026-06-12
### Fixed

- Step-definition discovery is now hard-restricted to TypeScript/JavaScript sources (`.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`). Whatever the configured globs match, report logs and `.html`/`.txt`/`.json` attachments that echo `Given("...")` calls are never parsed as step-definition files.


## [0.1.11] - 2026-06-12
### Fixed

- Step *invocations* are no longer mistaken for step *definitions*, regardless of what directory they live in (generated specs, reports, test-results). The extractor now only accepts calls that actually *register a handler*: it skips files stamped with bddgen's `// Generated from:` header, calls prefixed with `await`/`return`/`yield`, handler-less calls like `Given("text")` (e.g. code echoed into report logs), and bddgen's fixture-passing shape `Given("text", null, { page })`. This removes spurious "Step matches multiple definitions" warnings at the source, with zero configuration, even when such files match the discovery globs or are open in the editor.
- Feature-file scanning (Test Explorer discovery, the step-usage index behind "Used N times"/unused-step diagnostics, and tag autocompletion) now applies the same built-in excludes as step discovery — `node_modules`, the generated `featuresGenDir`, `playwright-report`, `test-results`. Copies of executed feature content inside generated/report directories no longer surface as duplicate tests, inflate usage counts, or pollute tag suggestions.
- Windows: the step-usage-index and tag-index file watchers filtered `node_modules` events with a platform-dependent separator check that never matched on Windows; they now normalize paths before filtering.
- Report tools that attach the test sources (e.g. Playwright's HTML report with a custom output folder) mirror the source tree, producing literal copies of step-definition files like `reports/e2e/steps/login.steps.ts`. Such copies are now detected structurally — identical definitions at identical lines plus a path that ends with the original's workspace-relative path — and dropped from step-definition loading, so they no longer trigger "Step matches multiple definitions". Files that merely share patterns without the nested-path relationship are kept (that's a genuine runtime ambiguity worth flagging).
- Monorepo + pnpm: runs no longer fail with "bddgen not found". When `workingDirectory` is unset, the cwd for `bddgen`/`playwright` is now inferred per run — the directory of the nearest `playwright.config.*` above the feature file (falling back to the file's workspace folder) — instead of always the first workspace folder root. pnpm links binaries only into the declaring package's `node_modules/.bin` (no hoisting), so `npx bddgen` from the repo root found nothing and fell back to the npm registry. An explicit `workingDirectory` setting still wins.


## [0.1.10] - 2026-06-12
### Added

- New setting `playwrightBddRunner.stepDefinitionExcludePaths` (resource-scoped, default `[]`): extra glob patterns excluded from step-definition discovery, merged with the built-in excludes (`node_modules`, the generated `featuresGenDir`, `playwright-report`, `test-results`). Use it to exclude generated or report directories whose files contain `Given/When/Then` invocations that would otherwise be mistaken for step definitions and produce spurious "Step matches multiple definitions" warnings.


## [0.1.9] - 2026-06-12
### Fixed

- Monorepo: step-definition discovery is now scoped per workspace folder. `playwrightBddRunner.stepDefinitionPaths` is `resource`-scoped, so each package can declare its own step directories in its `.vscode/settings.json`, and each folder's globs are resolved against that folder (no more bleeding across packages or being forced into a broad `**/` glob).
- Monorepo: discovery now excludes the generated `featuresGenDir` (default `.features-gen`) plus `playwright-report` and `test-results`. bddgen's generated `*.spec.js` files contain `Given/When/Then` invocations that are indistinguishable from step definitions, so scanning them produced phantom duplicates and spurious "Step matches multiple definitions" warnings. They are now never scanned for step defs.


## [0.1.8] - 2026-06-12
## [0.1.7] - 2026-06-11
## [0.1.6] - 2026-06-10
### Fixed

- Windows: Test Explorer statuses now map correctly after runs — Playwright JSON report keys and their lookups are canonically forward-slash on all platforms (previously Windows users could get blank or wrong pass/fail icons).
- Windows: node_modules watcher events no longer invalidate the step-file cache (separator-dependent filter).
- Windows: step-definition generation keeps absolute glob prefixes instead of falling back to the default steps directory.


## [0.1.5] - 2026-06-10
### Fixed

- Debugging from the Test Explorer now hits feature-file breakpoints: the debug run profile creates a real test run and stays alive until the debug session ends.
- The debugger now disconnects automatically when the test process exits (the `node-terminal` parent session is stopped once its last child session terminates) and mirrored breakpoints are reliably cleaned up afterwards.
- Test Explorer and feature-file gutter icons now show the real pass/fail/skipped outcome after a debug run, via a file-based Playwright JSON report captured from the debugged command.
- `npm ci` works on fresh checkouts again: package-lock.json was stale (old package name, wrong `@types/node` major, missing `@playwright/test`).

### Added

- Dev container is now tested and functional: Electron/VS Code system libraries and xvfb for integration tests, `ELECTRON_DISABLE_SANDBOX` for Chromium-in-Docker, and a named-volume overlay on `node_modules` so container installs don't break the host checkout.


## [0.1.2] - 2026-06-10
### Added

- Breakpoint support in `.feature` files: the breakpoint gutter is enabled for Gherkin, and when a debug run starts, feature-file breakpoints are mirrored onto the corresponding lines of the bddgen-generated spec (steps, `Scenario:` lines, and Examples rows), then cleaned up when the session ends. Shared lines (e.g. Background steps) are reference-counted across concurrent sessions.
- New setting `playwrightBddRunner.featuresGenDir` (default `.features-gen`) for locating bddgen output when `outputDir` is customized.
- Dev container configuration for reproducible development environments.

### Changed

- Debug runs now execute `bddgen` as a separate step before launching the debugger, so generated specs (and breakpoint mappings) are always fresh; only the `playwright test` half runs under the `node-terminal` session.
- `npm run package:vsix` now bumps the patch version on every run and writes the `.vsix` to `packages/` (which survives `npm run clean`) with the git SHA and a dirty marker in the filename, so successive dev packages are traceable.
