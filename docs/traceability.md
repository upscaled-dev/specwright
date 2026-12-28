# Xray Cloud traceability

> **Experimental: Xray Cloud only.** Specwright can connect an existing `playwright-bdd` workspace to Xray Cloud from inside VS Code. It is suitable for trying the workflow with a Jira/Xray trial tenant, provided your account can access the project you use. Because some actions create or update remote records, use a disposable project for your first evaluation and review each confirmation carefully.

Traceability starts with tags in your `.feature` files. Specwright uses them to show mapped and untraced scenarios, sync Xray metadata, run your tests locally, and optionally publish their results. It does not run tests in Jira or Xray; tests always run through your local Playwright setup.

To compare acceptance criteria with individual examples, open [Story Explorer and Coverage](features.md#story-explorer-and-coverage). These views also work with Jira alone and with local tags.

To report a failed scenario or update a Jira bug without Xray, use [Defects and Jira Cloud](defects.md). Defects and Traceability can use the same saved Jira credentials for a site. Disconnecting from Xray also removes those Jira credentials.

Use the bug icon in the Traceability toolbar to open Defects. It remains available before connecting to Xray.

## Choose the right action

The guide labels actions by where their effects go.

| Action | Data boundary | What it does |
| --- | --- | --- |
| Review local mappings, change grouping, edit tags, or clear local run history | **Local only** | Changes VS Code state or your workspace files. It does not modify Xray or Jira. |
| Connect, test the connection, sync, search for a test, or load accessible projects | **Local storage + remote read** | Stores credentials in VS Code Secret Storage when connecting, then uses Xray Cloud and, where configured, Jira APIs without creating or updating records. |
| Link an existing test | **Local write** | Adds or removes an `@TEST_…` tag in the local `.feature` file. Searching for the test may read remote data, but the link itself does not change the remote test. |
| Create a test, push Gherkin text, create a Test Set, Test Plan, or Test Execution, publish results, or upload attachments | **Remote change** | Creates or updates Jira/Xray data after an explicit confirmation. |

## Before you begin

You need:

- An existing workspace with Specwright and `playwright-bdd` already configured. See [running tests](runs.md) if the project itself is not running yet.
- An Xray Cloud API client ID and client secret.
- Your Atlassian site host, such as `example.atlassian.net`, and the Xray API region for that site: `global`, `us`, `eu`, or `au`.
- Access to the Jira project you intend to read or change. The precise permissions depend on your Jira/Xray configuration.

Jira access is optional but recommended. Add a Jira email and API token when you want Specwright to list accessible projects, search existing executions or plans, or upload attachments to a Jira issue. Xray authentication still uses the Xray client ID and client secret; it does not use your Jira password.

Do not put either secret in `settings.json`, `.feature` files, screenshots, or source control. Specwright stores the Xray and optional Jira credential pairs in VS Code Secret Storage. **Disconnect from Xray** removes the stored pairs for the current site; it does not delete any remote tests, executions, or attachments.

## Connect to Xray

1. In the Command Palette, run **Specwright: Connect to Xray**. You can also select **Set up Xray** in the disconnected Traceability panel.
2. Enter the site host, Xray client ID, and client secret. Use a host such as `example.atlassian.net`; a scheme or trailing slash is normalized, but paths and ports are not valid.
3. Set `playwrightBddRunner.xray.apiRegion` to the region that matches your Xray Cloud tenant. The default is `global`.
4. Optionally enter both a Jira email and Jira API token. Leave both fields blank if you do not need Jira project discovery, target search, or issue attachments.
5. Choose **Save & Test Connection**.

The connection test authenticates with Xray and, when the workspace already contains test tags, probes their metadata. With Jira credentials, it can also show the projects your account can access. It does not create or update remote records.

Later, use **Specwright: Manage Xray Connection** to update credentials, test the connection, disconnect, or open the relevant settings.

Changing the site setting switches to the credentials saved for that site and uses its own test and Test Set caches. A pending Xray action may close or show a connection error during the switch. Reopen it after the new site appears. If an in-flight write reports an unknown outcome, check the previous site before retrying. Changing only the spelling of the same host, such as adding a trailing slash, keeps the current connection.

![Xray connection setup](../images/setup-xray.png)

## A safe first pass for a trial

You can evaluate the integration without creating any remote data:

1. Connect and test the connection.
2. Set a disposable project as the default project, or add it to `xray.syncProjectKeys`.
3. Add a tag for a known existing test, or open the Coverage Board and sync that project.
4. Link a scenario to an existing test. This writes only the local tag.
5. Run **Run Locally and Publish…**, inspect the local result summary, then cancel the Publish tab instead of choosing **Publish**.

At that point you have tested connection, mapping, local execution, and result capture. Move on to creating remote tests, executions, or attachments only when you are ready for those remote changes.

## Tag scenarios in your feature files

Use a test tag to map one executable Gherkin unit to an Xray test. Use a requirement tag when you want the Coverage Board's Matrix to show a local requirement-to-test-to-scenario relationship.

```gherkin
@TEST_DEMO-123 @REQ_DEMO-9
Scenario: A signed-in customer can place an order
  Given a signed-in customer
  When they place an order
  Then the order is confirmed
```

By default:

- `@TEST_DEMO-123` maps the scenario to the Xray test with key `DEMO-123`.
- `@REQ_DEMO-9` marks the scenario as covering the requirement key `DEMO-9`.

The prefixes are case-insensitive and keys are normalized to uppercase. A valid key has the usual Jira form, such as `DEMO-123`; project parts may contain letters, digits, underscores, or hyphens. The settings hold the prefix without `@`: use `TEST_`, not `@TEST_`.

### Keep mappings one-to-one

Put one test tag directly on the `Scenario`, `Scenario Outline`, or `Examples` block it represents. Specwright warns when one unit has multiple test tags, or when the same test tag is applied to more than one unit. Those mappings are ambiguous for publishing.

A scenario carries one test tag. To use its test in several plans or sets, add the test to a Test Plan or Test Set in Xray instead of adding a second tag. The [Test Set and Test Plan actions](#create-tests-and-containers) on the board can do this too.

Scenarios inherit tags from their Feature and Rule. Use a test tag at either scope only when it maps to one executable unit. Place test tags directly on the scenarios or Examples blocks they represent when a Feature or Rule contains several units. Background blocks have no tag scope. To change or remove an inherited mapping, edit the tag on its Feature or Rule.

For a Scenario Outline, an outline-level test tag maps the whole outline to one Xray test. A test tag on a particular `Examples:` block maps that block separately. Specwright does not create one Xray test per example row. See [Scenario Outlines in Xray](#scenario-outlines-in-xray) for how an outline is created, pushed, and published.

Changing a local tag updates the local mapping automatically. It does not require a remote sync and does not change Xray.

## Review mapping and sync remote data

Open the **Specwright** view in the Activity Bar, then open **Traceability**. Its three tabs separate local mapping from remote organization:

- **Workspace** shows local mappings, untraced scenarios, available remote tests and run badges. Use **Specwright: Toggle Grouping** to switch between Xray tests and feature files.
- **Repository** mirrors each synced project's read-only Xray Test Repository folders. A folder preview includes mapped scenarios from that folder and every descendant folder, with duplicates removed. A partial or empty catalogue has no run action.
- **Test Sets** shows synced membership first. Expand a set to see its members. The counts show how many tests belong to the set, how many scenarios can run locally, and how many tests are remote only. Empty sets show **No tests** and offer only Open and Copy. A partial sync marks membership as incomplete. Custom names stay visible. To see an older generated name such as `APEX Test Set (2 tests)`, hover over the key or search for the name.

Workspace shows:

- **Untraced scenarios:** local scenarios without a valid test tag.
- **Mapped tests:** local scenarios grouped by their Xray test key.
- **Available Xray tests:** synced tests in a catalogued project that no local scenario maps to.
- Local run badges, plus synced remote summaries and status where available.

![Workspace grouped by feature file with three untraced scenarios, four passes and a failed payment outline](../images/traceability.png)

The panel keeps the last synced snapshot locally. It does not continually poll Xray. When the cache reaches `playwrightBddRunner.xray.cacheTtlMinutes`, it is marked stale; it remains display-only until you run **Specwright: Sync Traceability** again.

Repository and Test Set reads use the same project sync scope and offline cache identity as metadata: Xray endpoint, account, and workspace. An ordinary sync intentionally bounds projects and Test Set hydration, and reports omitted projects instead of implying complete coverage. Large membership lists are marked incomplete instead of being presented as exact. Previously cached member details can remain visible after a partial sync, but are marked last-known and incomplete. Choosing **Run Set and publish** refreshes that one Test Set to exact membership before showing confirmation. If refresh fails, is cancelled, remains incomplete, exceeds the supported limit, or resolves to no local scenarios, nothing runs.

Use **Select Projects to Sync** to choose which projects Sync refreshes:

- Sync refreshes the checked projects, including their catalogues and locally tagged test keys. Unchecked projects are excluded, even if they appear in local tags, an earlier sync, or the board's View project selector.
- Accepting the picker saves the checkboxes to `playwrightBddRunner.xray.syncProjectKeys`, including when you accept the initial selection unchanged. Clearing every box saves an empty list and makes ordinary Sync fetch nothing.
- Before a selection is saved, the scope is derived from your test and requirement tags, `playwrightBddRunner.xray.defaultProjectKey`, and projects an earlier sync already catalogued. Reset the setting at each configured settings scope to restore this automatic behavior.

Run **Specwright: Select Projects to Sync** from the Command Palette, the connection row of the Traceability panel, or **Select projects...** next to **Sync** on the Coverage Board. The picker lists projects your connection can reach, plus those named by your tags, default project, and earlier syncs. The saved selection applies to Sync from the board, panel title, and command palette.

The Coverage Board loads a newly selected project automatically when connected and schedules one quiet, forced project sync after a remote create is confirmed. Both still work under a pinned list: a sync asked for one project by name fetches that project for that run only, and the pinned list stays as written. That post-create sync keeps a newly tagged scenario from remaining **not found on remote** until a manual refresh. **Sync Traceability** remains the on-demand refresh. A remote test is shown as available only after Specwright has completed that project's catalogue sync; an incomplete project catalogue never drives a claim that a test is unlinked. A successful direct lookup can still identify a tagged key that is missing remotely.

The Mapping toolbar keeps **Sync** available whenever no board mutation or sync is active. Its two columns scroll independently: Untraced is on the left, while Available and Mapped share the right column. Their action rows remain pinned. Available and Mapped can be collapsed, and the board restores those choices after reload.

## Use the Coverage Board

Run **Specwright: Open Coverage Board** from the Command Palette or the Traceability panel toolbar. The board remains entirely inside VS Code.

| Tab | Purpose |
| --- | --- |
| **Mapping** | Link untraced scenarios to synced Xray tests, create tests from selected scenarios, create a Test Set or Test Plan from selected tests, push scenario text, and remove a local link. |
| **Matrix** | Review the requirement, test, scenario, tag, and latest local result relationships. Empty cells show coverage gaps. |
| **Executions** | Groups this workspace's local create and publish activity under each Test Execution. Expand or collapse a parent to inspect its history. This is not a complete list of executions in Jira. |
| **Publish** | Select a completed local run and create a new Test Execution or append results to an existing one. |

Use the **View project** selector at the top of the board to choose the project the board works in. It narrows what the board shows, loads that project, and is the target for create and publish actions. Later ordinary syncs follow the checked project list. Use **Select projects...** next to **Sync** in the Mapping toolbar to change that list.

If **View project** reports more projects than it can list, choose **All projects** and filter synced coverage by project or issue key. In **Publish**, you can enter a project key directly when it is missing from the suggestions. If the board says its coverage lists are out of date, the latest data could not be shown and row actions stay off until it can. Select **Sync** or change the filter to try again.

The Matrix shows one page of rows at a time. Use its **Prev** and **Next** controls to reach later rows, or use the board search to filter all synced results before paging. A feature file can appear on more than one page; its Matrix group count shows all of the file's matching rows, not only those on the current page.

In Mapping, select **Open story** on a scenario or test card to open that story in the tracker. Scenario tags and synced test coverage provide the keys.

![Coverage Board Mapping tab](../images/mapping-xray.png)

![Coverage Board Matrix tab](../images/matrix-xray.png)

![Coverage Board Executions tab](../images/executions-xray.png)

### Link a story or acceptance criterion

In **Mapping**, choose **Link to story** or **Link to acceptance criterion** on an untraced scenario or a mapped scenario row. This opens the [Story Explorer form](features.md#link-from-the-form) with the scenario in scope. Choose a story or enter its Jira key. Review the target and missing tags before choosing **Save link**.

Specwright reuses current Xray coverage for a uniquely mapped test. If a link is missing, the form can add the configured requirement tag for a story or criterion subtask. Text criteria use a Specwright `@AC_` tag. These edits are local. A story link alone cannot verify an individual criterion.

### Link an existing test

There are two local-linking workflows:

1. In **Mapping**, drag an untraced scenario onto an available or mapped test. You can also drag an available test onto an untraced scenario.
2. In the Traceability panel, select **Link Scenario to Test** on the scenario row. The picker can use synced tests and, when available, search Xray for a test.

The picker shows a limited set of suggestions when many tests match. Search by test key or summary to find a specific test, including synced tests outside the initial list. Entering the full issue key puts that match first among the tests, whether it comes from the last sync or a live search.

Confirming an existing test inserts its `@TEST_…` tag into the local feature file. Linking a scenario that already has a test replaces that link. When the scenario carries more than one test tag, Specwright names them and asks before it removes the others; cancelling leaves the file unchanged. A tag above `Feature:` stays. **Unlink** removes only that local test tag, including one separated from the scenario by blank or comment lines. It never removes a tag above `Feature:`, because every scenario in the file inherits it; Specwright reports that and you remove the tag by hand. If saving the file adds a test tag that also applies to the scenario or Examples block, Specwright does not report the change as done; it names the test tags so you can keep one. Neither action edits the remote Xray test.

Replacing duplicate tags or unlinking also works on comma-joined tags. Specwright removes the separators that go with the removed tags and keeps other tags and comments. If punctuation makes a tag unsafe to replace or remove, Specwright points to the line and leaves the file unchanged. Separate the tags with spaces and move any stray punctuation into a `#` comment before retrying.

Save pending feature edits before linking, unlinking, creating tests or pushing text; Specwright refuses each of these while the file has unsaved changes. If the declaration moved, reopen the picker or repeat the drag from the current scenario row. Creating a test needs a scenario title, because the title names the test. To create a test for a scenario with Examples, start from the outline. The Examples row supports links to existing tests. If Xray created a test and the local link failed, use the reported key to link that test.

For an unlinked scenario, the same picker can offer **Create new Xray test from this scenario**. Choose **Create only**, or optionally add the new test to an existing Test Set, Test Plan, or both. Enter exact keys in the same project; Specwright resolves every chosen target before the final confirmation names the project, site, scenario, and targets. Confirmation creates one Cucumber test with the scenario name and current Gherkin, then Specwright inserts the returned `@TEST_…` tag and refreshes its metadata. Cancelling setup or confirmation creates nothing. If Xray creates the test but does not return a key, or the local tag cannot be written, Specwright reports the remote test without claiming it linked the scenario.

### Create tests and containers

These actions make remote changes and always ask for confirmation:

- **Create tests** creates one Xray Cucumber test for each selected untraced scenario. The scenario name and its current Gherkin are sent to Xray, then Specwright adds the returned test tag locally. If saving a tag, or another edit, moves a selected scenario, Specwright finds it again by its name and steps. If it was renamed, removed, or given different steps or a test tag, no test is created for it. If that happens while its test is being created, the test stays in Xray and the file is left unchanged. See [Scenario Outlines in Xray](#scenario-outlines-in-xray) for what is left out of the text that is sent.
- The Test Set and Test Plan icon pairs create a new container or add the selected tests to an existing one. Hover an icon to see its current action and state. A new Test Set defaults to the project and `Test Set` without a member count. Its confirmation still names the selected count, while its success message reports only the created key. Adding to an existing container asks for its exact key, verifies that it is the expected container type in the selected project, and names the key, project, site, and selected count before writing.
- **Create Execution** creates an empty remote Test Execution in the selected project. It has no results until you publish a run to it later.

Specwright warns that the outcome is unknown when a create response reports both a result and errors, or when a successful HTTP response contains no usable receipt, a key from a different project, or malformed errors. Check the original site before trying again. Look for the issue ID in the warning, or search the project for the name you entered. Keep the operation ID for troubleshooting. A bulk create stops at the uncertain test and keeps the tests it already confirmed. If the connection changes before a confirmed test can be linked, use the reported key and site to recover it after reconnecting.

**Create tests** offers the same optional existing Test Set and Test Plan choices as single-scenario creation. When creation finishes with confirmed outcomes, each chosen target receives one membership request containing the returned issue IDs. An uncertain create stops all membership requests and names the skipped targets, including when earlier tests were confirmed. If Xray refuses a create because of rate limiting, the batch stops, the summary gives the wait when Xray provides one, and the remaining scenarios and membership requests are not attempted. Membership does not wait for sync. An association failure keeps the created tests and local tags and reports the failed target separately. Missing returned IDs are named. Inspect the target before retrying after an unreadable added count or cancellation following dispatch. Cancellation, an unknown membership outcome or a rate-limit refusal stops further association requests and names targets that were not attempted. Specwright never retries creation or membership automatically. Adapters without existing-container support keep the create-only flow.

The separate board actions that create a container or add selected existing tests require every selected test to have a synced remote issue ID. If any selected test cannot be resolved, nothing is written and the message names the tests to sync. After an existing-container update, Specwright reports how many tests Xray says it added. A lower count can mean tests were already members or were not accepted; if Xray does not return a readable count, inspect the target rather than assuming zero. A cancelled or interrupted update may still have reached Xray once it was sent, so inspect the exact target before retrying.

A cancelled or partially completed bulk create can leave tests that were already created in Xray. If Specwright cannot apply the matching local tag, or saving the file changes the scenario's test tags, the remote test still exists; choose **Show Output** in the summary for the test key and the reason, then link it manually from the feature file or the Coverage Board.

### Push local Gherkin to an existing Xray test

On a mapped scenario row in **Mapping**, choose **Push** to replace the remote test's Gherkin with the local scenario text.

This is a remote update. Before writing, Specwright reads the remote test again and compares it with the last synced or refreshed version it has recorded. It refuses to overwrite a remote change it has not seen. If it reports drift, run Sync, review the difference, and decide whether to push again. While a push to a test is running, Specwright refuses a push to the same test from another scenario. Push again when the first one finishes.

Push is available only for a synced Gherkin-compatible Xray test with a remote issue ID. It is not available for an Examples-block-only mapping, because that mapping does not own a complete scenario body. Sync reads remote text into Specwright's cache; it never overwrites your local `.feature` file.

## Run locally and publish results

The Traceability view has inline row actions, plus the filter and multi-selection described in [Navigate the panel with the keyboard](#navigate-the-panel-with-the-keyboard). Select a batch of mapped scenario rows, then use **Run and publish** on one selected row. A single row runs one scenario; the Traceability toolbar's **Run All Mapped Scenarios and Publish** runs all mapped scenarios. The Command Palette offers **Run and Publish by Tag Expression**. Specwright runs the batch through your local Playwright configuration, then opens the Publish workflow.

Repository folder and Test Set runs show a confirmation with remote, runnable-local, and remote-only counts. Confirmation seals only the named folder or Test Set identity and the exact mapped local scenarios shown. Remote-only tests never execute locally, and an empty selection is never widened to another scope. After confirmation, these runs use the same preflight, local execution, immutable run artifact, and publish workflow as Workspace runs. Specwright never starts a server-side Xray run.

Before running, Specwright checks for unmapped scenarios, invalid or duplicate mappings, and known incompatible Xray test types. You can repair a mapping, run all flagged scenarios locally, or exclude flagged scenarios from the batch. If mappings change during preflight, review the selection and run again. An explicitly excluded or unmapped result is not sent to Xray. If you choose **Run all locally** and later choose Publish, review the publishable-result summary carefully: a result that still has a usable test mapping can remain eligible for publishing. To guarantee a flagged result stays local, exclude it or cancel the batch.

Runs started from the Testing view are recorded too, not only the ones started from **Run Locally and Publish…**. Running at any level there records one run alongside the Traceability badges it updates: a single Examples row, a scenario, a feature node, a tag group, a multi-selection, or the whole view. Debug runs started from the Testing view are recorded on the same path. Specwright keeps the last 10 runs in the workspace and drops older ones.

**Specwright: Run All Tests** also records a run. Wait until **Workspace** shows the mapped scenarios before starting the run so Specwright can resolve their test keys.

Use **Specwright: Publish Last Run…** to return to a recorded run. Its dropdown offers the runs that can still be published, which means all of the following hold:

- The Traceability panel is enabled. Test keys are resolved from its mapping when the run starts, so with the panel off no run is ever publishable, and a tag added after a run does not apply to it. Run the scenarios again after tagging them.
- The run finished without being cancelled or cut short.
- At least one of its results maps to an Xray test and was not excluded during preflight.

The Coverage Board's Publish form stays visible even when there are no runs. Publish becomes available when a completed mapped run is ready, and new runs appear without refreshing the board. If you finish a run in another editor, the board updates when you return without taking focus. After publishing or cancelling, choose a run to prepare it again.

What **Run Locally and Publish…** adds is the preflight above. It checks mappings before running and records your exclusions on the run, so its results reach the Publish tab already reconciled. A Testing view run carries no preflight decisions, so read its result summary in the Publish tab before you publish it.

In the **Publish** tab:

1. Select the run to publish in the **Run** dropdown.
2. Choose **Create new execution** or **Add to existing execution**.
3. For a new execution, provide a project key and summary; you can optionally add a Test Plan key and environments. For an existing execution, enter or search for its key.
4. Review the result summary and attachments, then choose **Publish**.

![The Publish tab shows five mapped scenarios ready for a new execution and excludes the three untraced scenarios in Workspace](../images/publish-xray.png)

Creating a new execution imports results as a new Xray Test Execution. Appending imports results into the execution you selected. Publishing does not launch a remote test run.

If Specwright cannot confirm whether the import reached Xray, it records the outcome as unknown and shows a warning with the operation ID. Check Xray for the results before publishing again. If the local record cannot be saved, the warning still gives you the operation ID.

If Xray refuses an import because of rate limiting, nothing was published. The message gives the wait when Xray provides it in `Retry-After`, even if the response body is unreadable. You can try again from the form once the wait has passed. If you cancelled the publish, the form closes and you can select the run again after the wait.

If you enter an optional Test Plan key, Specwright checks that your Xray account can read it as a Test Plan before importing results. This check uses your Xray credentials and does not require Jira credentials. A missing plan, wrong issue type, or failed lookup leaves the form open so you can correct the key, clear the field, or retry. No results are imported until the check succeeds.

To create a new Test Execution, the target Jira project must have an Xray-mapped, standard-level work type named **Test Execution**, unless you configured a different name with `playwrightBddRunner.xray.executionIssueType`. A subtask work type cannot hold a standalone execution.

### Navigate the panel with the keyboard

The filter box above the tree is always visible, and its placeholder names the tab you are on. Typing narrows the rows as you type and returns the tree to the top. The panel title's search button, **Find in Traceability**, focuses the panel and puts the cursor in that box. The filter text, expanded rows, and selection survive a refresh and reopening the panel.

With a tab focused, Left and Right move between Workspace, Repository, and Test Sets, and Home and End jump to the first and last tab.

Inside the tree:

| Key | What it does |
| --- | --- |
| Up, Down | Move focus one row. |
| Home, End | Move focus to the first or last row. |
| Page Up, Page Down | Move focus a screen of rows. |
| Right | Expand the focused group, or move to its first child when it is already expanded. |
| Left | Collapse the focused group, or move to its parent row. |
| Enter, Space | Expand or collapse a group row. On any other row, run that row's own default action: a scenario opens in the editor, a remote test opens in the tracker, the connection row starts Xray setup, and the workspace-trust row opens the VS Code trust dialog. |
| Shift with a movement key | Extend the selection from the anchor row to the row you land on. |
| Ctrl or Cmd with a movement key | Move focus and leave the selection as it is. |
| Ctrl or Cmd with Space | Add the focused row to the selection, or take it out. |

Those modifiers work with the mouse too: Shift-click selects a range, and Cmd/Ctrl-click toggles one row. A selection holds at most 128 rows, the same number a run confirmation lists, however you build it: extending with Shift stops at the cap, and a Cmd/Ctrl toggle that would pass it is ignored, with the refusal announced to screen readers only. Escape cancels the run confirmation dialog.

### Evidence and report attachments

Specwright can capture Playwright evidence such as screenshots, traces, and videos from the local run. Per-test evidence must be a regular file under the workspace folder. A linked workspace folder is supported. Evidence paths that pass through links within the workspace are skipped. `playwrightBddRunner.xray.attachTo` controls where per-test evidence goes:

- `evidence`: embed it in the Xray result payload.
- `issue`: upload it to the execution's Jira issue.
- `both`: do both.

Jira credentials are required for issue uploads. If `issue` or `both` is selected without Jira credentials, Specwright falls back to embedding the evidence in the Xray payload and tells you that it did so.

`playwrightBddRunner.xray.reportGlob` suggests run-level report bundles, such as Playwright HTML reports and trace archives. Chosen run-level files upload to the Jira execution issue after a successful result import. The Publish dialog displays the Jira site's per-file limit, up to 2 GiB. If Jira does not report a usable limit, Specwright uses 5 MiB per file. Both run-level files and evidence routed to the issue follow that limit. Evidence embedded in Xray still has a 5 MiB per-file limit and a 25 MiB total limit.

Rename files that contain Jira's unsupported characters (`\`, `/`, `"`, `%`, `:`, `$`, `?`, and `*`) before attaching them. The dialog marks files it cannot attach. If an optional issue evidence file cannot be prepared for upload, publishing continues and reports the skipped evidence. Use the retry action for refused uploads. It checks the current Jira limit and uploads pending files without repeating the result import. If an upload outcome is unknown, check the Jira issue for the named file. The other pending files remain available to retry. If Jira refuses an upload because of rate limiting, the batch stops and the refused and unsent files stay pending. The message gives the wait when Jira provides one, even if you cancel after Jira refuses the upload.

Specwright keeps sealed attachment copies in each workspace's extension storage and prunes copies older than seven days during attachment operations in that workspace. Each workspace can store up to 4 GiB across 100 files, including pending files. Each publish dialog accepts up to 64 choices. If workspace storage is unavailable, you can still publish results and attach the originals directly in Jira. Pending copies saved in global extension storage by an older version may need to be reattached from the originals.

When Jira attachments upload, VS Code shows one cancellable notification for the batch. It names the active file, file number, transferred bytes, and overall progress. Specwright verifies each sealed copy before uploading it, then waits for Jira's response before marking the batch complete. The Publish tab mirrors preparation, import, and upload status while its form is busy. Retrying pending files shows the native notification only and never imports the results again.

Attachment sealing currently requires an operating-system no-follow file-open primitive. Windows does not expose the required primitive to this extension, so attachment sealing and upload are unavailable there. Specwright refuses the operation instead of following a link whose target could change during confirmation. Result publishing without attachments remains available.

Only attach material you are permitted to send to Xray or Jira. Test artifacts can contain screenshots, URLs, user data, or other sensitive information.

## Scenario Outlines in Xray

A Scenario Outline stays Gherkin text when Specwright creates or pushes its Xray definition. Its results can link to the outline's test and to separately tagged Examples blocks.

### Create a test from an outline

Creating a test from an outline, one at a time or in bulk, creates a single Cucumber-type Xray test. Its Gherkin definition holds the outline as written, including every Examples table and any tagged Examples block.

The text sent is the outline body: its keyword line through its last Examples row. Everything around that body stays behind, including the `Feature:` line, any `Rule:` header, Background steps, and the tag lines above the outline, so the `@TEST_…` tag is not part of the definition either. Trailing blank and comment-only lines are trimmed off the end.

The test as read in Jira is therefore the outline on its own. Keep context that a Jira reader needs inside the outline rather than in a Background.

### Push an outline

**Push** replaces the whole Gherkin definition of the mapped test with the current outline text, Examples tables included. It is a replacement, not a merge, so a row you deleted locally disappears from the remote test.

Push refuses to write when the remote test is not one it can safely rewrite. It refuses a test whose type Xray reports as Manual or Generic, so an existing Manual test's dataset is left alone. It refuses a link that points at an individual `Examples:` block instead of a whole outline, and a test with no synced baseline or no remote issue ID. It also refuses when the remote definition changed since the last sync; sync, review the difference, then decide whether to push.

### Publish example rows

Each mapped outline or Examples block publishes to its own test key in the execution. An Examples block with its own `@TEST_…` tag owns its rows. The outline's test key covers the remaining blocks. A broad run can publish those tests together, with each test's status calculated from its own rows. Rerunning a mapped Examples block and adding that run to an existing execution sends results for that block's key only.

- **Add to existing execution** sends the status for each test key and includes the reported rows' titles, statuses, and durations in the import request. Check the Test Run status for each key in Xray. Xray can accept the append for Cucumber tests and omit individual rows and timings from the Test Run.
- **Create new execution** sends each row as its own scenario entry in a Cucumber report, named `Outline name (row title)`, and Xray folds those entries into the same test run.

One failing row fails its Xray test run. Specwright uses the source file and row line from the report to find the mapping captured at run start. Rows stay local when their source location cannot be resolved, their scenario unit has several test keys, or their test key belongs to several scenario units. Rows carry the title Playwright reports, normally `Example #1`, `Example #2`, and so on. When adding to an existing execution, each row also carries a synthetic `example` parameter with that title.

Rerun a batch recorded by an earlier version to capture separate results for its tagged Examples blocks.

### Read the counts

The Testing view counts each Examples row as an individual test. Run all five rows of an outline with one key and you see five tests locally and one Test Run status in Xray. Run two of those rows and the publish calculates the status from those two rows.

## Settings reference

All settings use the `playwrightBddRunner.*` namespace. See the general [settings reference](settings.md) for where to edit VS Code settings.

| Setting | Default | Purpose |
| --- | --- | --- |
| `traceability.enablePanel` | `true` | Shows the Traceability panel and its local file watchers. |
| `traceability.provider` | `xray` | Selects the traceability backend. Xray Cloud is the only available value. |
| `traceability.testTagPrefix` | `TEST_` | Prefix used to recognise test tags, for example `@TEST_DEMO-123`. |
| `traceability.reqTagPrefix` | `REQ_` | Prefix used to recognise requirement tags, for example `@REQ_DEMO-9`. |
| `xray.siteUrl` | empty | Jira/Xray Cloud host used for setup, Jira access, and browser links. |
| `xray.apiRegion` | `global` | Xray API region: `global`, `us`, `eu`, or `au`. It must match your tenant. |
| `xray.syncProjectKeys` | `[]` | Saved projects for ordinary Sync. An explicitly saved empty list syncs nothing. When unset, scope is derived from tags, the default project, and earlier syncs. |
| `xray.cacheTtlMinutes` | `15` | How long a synced snapshot is considered fresh. Stale data is not refreshed until Sync runs. |
| `xray.defaultProjectKey` | empty | Prefills new tests and executions. It joins the automatic sync scope while `xray.syncProjectKeys` is unset. |
| `xray.executionIssueType` | `Test Execution` | Work type used when creating a new Test Execution. It must be a standard-level type. |
| `xray.reportGlob` | `playwright-report/**`, `test-results/**/*.zip` | Workspace globs used to suggest run-level report attachments. |
| `xray.attachTo` | `evidence` | Sends per-test evidence to the Xray payload, the Jira issue, or both. |

For example, a trial workspace that uses an Australian Xray region and one disposable project might use:

```jsonc
{
  "playwrightBddRunner.xray.apiRegion": "au",
  "playwrightBddRunner.xray.defaultProjectKey": "DEMO",
  "playwrightBddRunner.xray.syncProjectKeys": ["DEMO"],
  "playwrightBddRunner.xray.attachTo": "evidence"
}
```

Keep credentials out of this file. Enter them through **Connect to Xray** instead.

## Integration adapter boundary

Xray and the in-memory test adapter are bundled integration adapters that run inside the extension
host. Registration requires an exact integration API version and an exact version for each declared
capability. Duplicate IDs and incompatible versions are rejected before activation. Initialization
and disposal are asynchronous and deadline-bound, and capability responses are checked before the
traceability model consumes them.

Metadata snapshots retain tests from every synced project. The boundary validates each entry of
the already materialized test map and each synced key or verified absence, so validation work grows
with those collections while the per-test shape, nested collection size, and string length remain
bounded. Live and cached Repository and Test Set organization snapshots share a separate
20,000-item limit and report truncation when reached.

This boundary limits cooperative asynchronous code. It does not isolate the extension host from a
process crash or blocked event loop. A bundled adapter must not load native add-ons, block the event
loop, or start arbitrary subprocesses. Third-party integration adapters remain future work and will
use an out-of-process Integration Protocol. This contract is not the execution-provider contract and
must not be used for managed execution hosts or delegated bridge adapters.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The Traceability panel is missing | Confirm `playwrightBddRunner.traceability.enablePanel` is enabled, then open the **Specwright** Activity Bar view. |
| Connection test fails | Check the Xray client ID, client secret, site host, and `xray.apiRegion`. Use **Test Xray Connection** and open the **Specwright** output channel for the safe diagnostic details. |
| Jira projects do not appear | Add both a Jira email and API token in Xray setup, then confirm the token can list projects on that site. This does not prevent Xray-only sync. |
| No available Xray tests appear | Set a default or sync project, select that project in the Coverage Board, and run Sync. Available tests appear only after a complete catalogue sync for that project. |
| A tag does not map a scenario | Check the prefix, Jira-key shape, and tag location. Put it directly on the scenario, outline, or Examples block it represents. The Problems panel flags duplicate mappings and can suggest a missing prefix; Traceability preflight identifies invalid test tags. |
| A mapped test says it is not found remotely | The key may be mistyped, belong to a different project or site, or name an issue that is not an Xray test. Sync again after correcting the tag or connection. |
| Preflight reports a duplicate or incompatible mapping | Use one test tag per scenario unit and one scenario unit per test. For publishing or Push, link a Gherkin-compatible Xray test. |
| Push is blocked by drift | Another person may have changed the remote Gherkin since the last sync. Sync, review the intended overwrite, then try again. Examples-block mappings cannot be pushed. |
| Publish has no local runs | Enable the Traceability panel first: with it off, no run is publishable. Then check that the scenarios carry a valid test tag, that you started the run from the Testing view or with **Run Locally and Publish…**, and that preflight did not exclude them, and run them again. The Publish tab keeps up to 10 readable runs. |
| A new execution cannot be created | Check project permissions and the Xray Test Execution work-type mapping. If your project uses another standard-level name, set `xray.executionIssueType` to that name. |
| Attachments are unavailable or fail | Add Jira credentials for issue uploads, check the site's upload limit and file size, then use the pending-attachment retry. A successful result import is not repeated. |
| Specwright cannot recover the publish ledger | You can still run tests locally. Reload the VS Code window to retry recovery. Until recovery succeeds, Specwright blocks publishing, creating a Test Execution and clearing the ledger so it can keep track of earlier uploads. |
| Saved history requires a newer Specwright version | Use a version that can read those records. This version preserves unfamiliar records and their attachment copies. Publishing and attachment retries require enough information to rule out an unreadable publication for that run. If the entire run history cannot be safely updated, new runs are available for the current session. |

## Trial cleanup

For a clean trial, run **Specwright: Clear Local Run History…** from the Command Palette or the last item in the Traceability panel's overflow menu to remove this workspace's readable local runs and, if you choose, its readable publication records. Unfamiliar local records and remote records are preserved.

Delete any trial Tests, Test Sets, Test Plans, Test Executions, and attachments through Jira/Xray using an account with permission to do so. When you are finished, use **Disconnect from Xray** to remove stored credentials from VS Code Secret Storage.

## Current boundaries

- Xray traceability is experimental and Xray Cloud only.
- Tags are the source of truth for the local mapping; Specwright does not infer a link from a scenario name.
- Remote metadata is cached; use Sync to refresh it on demand. The Coverage Board may load a newly selected project, but changes are never continuously imported.
- The Coverage Board's Executions tab shows activity recorded by this workspace, not every execution on the Jira site.
- Local Gherkin is never pushed automatically. Creating, pushing, publishing, and attaching files all require an explicit action and confirmation.

For feature-file authoring and ordinary test execution, see [authoring features](features.md) and [running and debugging tests](runs.md).
