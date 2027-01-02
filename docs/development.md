# Development

## Build, test, run

```bash
npm install
npm run watch              # esbuild + tsc in parallel
npm test                   # vitest (unit tests)
npm run test:coverage      # unit tests plus enforced coverage floors
npm run test:contracts     # release artifact contract tests
npm run test:integration   # @vscode/test-electron (extension host)
npm run lint
npm run build              # clean + compile + bundle
```

The `tsc` commands use the native TypeScript 7 compiler through the `@typescript/native` npm alias. ESLint still imports the TypeScript 6 compiler API through the `typescript` alias for `@typescript/typescript6`; its separate CLI is `tsc6`. Keep both aliases until API-dependent tools support the native compiler. This follows [Microsoft's side-by-side migration guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-60).

When changing the compiler, check all four TypeScript projects and compile the integration runner before native tests. Exercise both `watch:tsc` and `watch:webview`: observe a clean compilation, introduce a deliberate type error, and observe recovery after correcting it. Use compiler output to detect completion. Verify the emitted integration tests on both pinned VS Code hosts, along with lint, coverage, production bundling, and installed VSIX behavior.

Unit tests use [Vitest](https://vitest.dev/) 5 with the matching V8 coverage provider and the ESM configuration [vitest.config.mts](../vitest.config.mts). A minimal stub of the `vscode` module lives under [src/test/__mocks__/vscode.ts](../src/test/__mocks__/vscode.ts). Tests that need real VS Code APIs (`TestController`, `TestItem` trees, run-profile registration) run via `npm run test:integration`, which launches a real VS Code instance against a fixture workspace under [src/test/integration/fixtures/workspace/](../src/test/integration/fixtures/workspace/). See [CONTRIBUTING.md](../CONTRIBUTING.md#integration-tests) for details.

When changing the unit-test runner, first run the installed BDD outline targeting and retry/Debug cases in `test-provider-outline-targeting.test.ts`. In watch mode, observe a passing test, a deliberate failure, and recovery after correcting it. Compare the reported coverage file inventory, including unexecuted runtime files, and prove that a run below the configured floors exits with failure. Coverage policy changes require an explicit compatibility decision.

Coverage enforces 95% floors for statements, branches, functions, and lines across the existing source scope, including unexecuted files. Browser client tests use source maps from the same Vite-transformed modules as the coverage provider so bundled execution counts against the original TypeScript. Keep source-level coverage tests distinct from production-bundle producer-to-consumer acceptance tests.

Browser-client tests use jsdom 30 on the pinned development Node runtime. When updating it, first run `webview-client.test.ts`, `traceability-view-client.test.ts`, `defects-client.test.ts` and `xray-setup-client.test.ts` with their populated bundled rendering and keyboard/focus checks. Then run the consumers of `helpers/board-panel-driver.ts` to cover real host-to-client actions. Keep the existing assertions and accessibility checks intact. Follow with the complete gate and production bundle comparison.

Before implementing story navigation, establish whether the destination is a local feature scenario or a tracker requirement. Verify a named destination through actual source data, bundled rendering, and the host action. For a remote story, begin with the remote response and sync it through the real source client and adapter. An installed package or version alone does not prove behavior in the user's active window; keep the reported case open until that behavior is observed.

For Publish visibility changes, select the Coverage Board's Publish tab with no publishable runs and assert that the complete form is visible with an empty run list and disabled Publish action. Seal a real mapped run and assert its dated run label and enabled Publish action in the bundled client without refresh or navigation. Hold attachment preparation at a controlled promise, seal another run, then release preparation and assert that the first rendered dropdown includes and selects the new run. Keep the form visible during preparation, publishing, cancellation, and settlement; disable Publish until the host acknowledges a live run selection. Hold the board rebuild after settlement and exercise each new-form trigger: completing another run, choosing an offered run, and reactivating Publish. Each must prepare the form after the previous command retires, provided Publish is still active and idle. Completing a run with another board tab or editor active must preserve that focus; returning to a retained Publish tab must show the run without another tab click. Confirm no import occurs before the user confirms, and preserve an active import's busy state and retry selection. Captured host messages alone do not prove these outcomes. The board toolbar presents Select projects before Sync so project selection precedes fetching results.

For sync-selection changes, accept project checkboxes through the picker, persist and reload the setting, and run ordinary Sync through the real adapter and bundled board client. Assert the checked project's named result and outgoing requests. Include unchecked projects in the board view, local tags, prior catalogue, and directory; none may be fetched by ordinary Sync. Also prove that accepting unchanged checkmarks saves the selection, and clearing all boxes makes no remote reads or misleading success report based on cached tests. A resolver-only assertion or captured settings write is supporting evidence, not acceptance.

The native test harness uses test-electron 3 on the pinned development Node runtime. For runner upgrades, exercise a fresh download through `downloadAndUnzipVSCode` with an empty external `cachePath`, then reuse that cache. Run both pinned VS Code hosts with `SPECWRIGHT_PROGRESS_UI=1` and install the produced VSIX into clean profiles on both hosts. Keep the named result, rendered progress, actual Debug, and fixture-discovery assertions intact.

VS Code declarations may resolve above the declared `^1.99.0` floor. VSCE validates the declared range against `engines.vscode`; it does not limit the APIs exposed by installed typings. When refreshing those declarations, type-check all four projects and exercise actual API behavior on both pinned hosts. New API calls must remain compatible with the minimum host.

Changes to executable resolution need a real Extension Host test on Windows, macOS, and Linux. Put a temporary fixture beneath the checkout when it needs the checkout's installed dependency, so normal package resolution can find the parent `node_modules` without a temp-to-checkout junction. Run the configured command through the production command runner and assert its generated output.

For Xray snapshot boundary changes, run the populated catalogue case in `traceability-view-client.test.ts`. Its GraphQL pages contain 3,000 rich tests, cross the validated adapter and cached organization, and must render the empty `SHOP-300` beside the populated `SHOP-301` set and `Smoke` repository folder in the bundled client. The empty set must say `No tests`, expose open and copy but no expand button or run control, and retain its stale generated count only in the hover text. Expanding `SHOP-301` must show a real member. The same case then syncs two retained Test Sets with 9,998 cached members each and a new set, validates that live and persisted organization snapshots share the 20,000-item bound, and shows `SHOP-302` with incomplete cached membership and a truncated project in the bundled tree. Cover complete empty, complete populated, and incomplete Test Sets. Membership facts or incomplete status must precede any inline summary. An exact legacy generated summary such as `APEX Test Set (2 tests)` stays searchable in the tooltip. Arbitrary custom summaries stay inline. Run the `webview-client.test.ts` All Projects case too: it syncs 30,000 rich tests and more than 20,000 explicit keys across three projects, crosses the validated boundary, and must render the named `SHOP-10000` test when the board filters the full catalogue. Its Matrix page controls must reach later rows. The Xray adapter contract test checks explicit key scopes and verified absences beyond 20,000, including an empty test map. A count of passing contract tests alone does not prove the rendered path.

### Editor layout acceptance

From Specwright's visible views and controls, open Workspace Overview, Story Explorer, Impact Analysis, Framework Map, Defects, Test Insights, Connections, Coverage Board, and Xray setup. Open Jira Project Search with **Specwright: Search Jira Project**. Use a workspace with saved runs, mapped scenarios, and named local failures. Resize the editor from a wide group into a narrow split. The headers and main content should align to the same 16px gutters, reducing to 12px at 600px and below. At wide sizes, inspect both edges of the content to catch a leftover maximum page width. At narrow sizes, check that the page does not scroll sideways and that tables and diagrams can be scrolled in their own regions. Check that setup fields and dialogs remain readable, including the Framework Map picker and Coverage Board tabs.

In populated Test Insights, filter to one case with a long unbroken name and check that its details wrap. Check that a long selected run title stays inside its summary card. With the period above the report result limit, choose one run and check that the picker fits the narrow editor. Choose **Save HTML** and open the saved report. Repeat the width checks, then choose **Print / PDF** in the report and confirm the named case and charts appear within the print page. The chart axis labels should stay on one line on screen and in print. Record any installed editor layout or export path that the browser checks do not exercise.

With Chromium installed, run `SPECWRIGHT_BROWSER_LAYOUT_ACCEPTANCE=1 npm test -- src/test/unit/webview-client.test.ts src/test/unit/test-insights-client.test.ts --testTimeout 20000` to check a populated Coverage Board and the HTML and print exports. Run `SPECWRIGHT_BROWSER_DEFECTS_ACCEPTANCE=1 npm test -- src/test/unit/defects-client.test.ts --testTimeout 20000` for Defects. Set `SPECWRIGHT_CHANNEL=chrome` to use Google Chrome.

For Test Insights charts, import reports with consecutive identical values and a skipped run. Check the run IDs, values and N/A labels at 327px, 571px and 915px with one, 12 and 25 runs. Check that the full percentage and minute axis labels fit inside the chart. Tab to an offscreen point and select it to verify that the chart scrolls and the selected run appears. Print the same report and check that the data points and selected run remain visible. Dense charts show a sample of the labels and disclose that on the page.

### Defects acceptance

For **Verify fix**, start with a Jira issue linked to a recorded failed example. Click the actual control, observe that only the saved example executes, and assert the completed comparison in the webview. Change the Playwright project and environment and check their visible change labels. Replace an original evidence file and check that it is marked unavailable. Repeat with no local failure history and check the explicit unavailable-baseline message. Cancel after the test has started, then verify that a subsequent run is admitted and completes. Jira status must remain unchanged. A simulated gateway or an injected verification message cannot establish these outcomes.

Run the focused tests with `npm test -- src/test/unit/defect`. The [bundled editor tests](../src/test/unit/defects-client.test.ts) exercise the path from Playwright results through local history and the webview protocol. The [tracking tests](../src/test/unit/defect-tracking.test.ts) cover Jira responses, case matching, cache isolation and interrupted requests.

For Markdown formatting controls, use a populated failure from local history in the bundled client. Select named generated description text, apply a toolbar control, then assert the rendered Preview structure and the persisted draft after selecting another failure and returning. In the template dialog, apply a control, assert the template preview, save it, and check the next applicable report. Also check the installed extension copy in a real VS Code window: use Undo and Redo after a toolbar edit, confirm the caret and selected placeholder remain usable, and do not claim that installed check from source or bundled-client results alone.

**Local workflow.** With Xray and team tracking off, run a Scenario Outline in Testing. Give each attempt a distinct screenshot. Let two rows fail twice and a third pass on retry. Open **Specwright: Open Defects** and check that only the two final failures have drafts. Verify the substituted steps, error and final screenshot for each. Uncheck a file and confirm **Export** omits it. Edit a summary, rerun and verify the edit belongs to the original run. Open Defects from the other failed row in Testing and confirm it selects the right draft. Clean up one run and check that the other run and original files remain.

**Controlled Jira checks.** Delay a case search and an issue detail request, then navigate away. Verify cancellation at the HTTP boundary and reload the interrupted detail by returning to **Tracked defects**. Refresh repeatedly during one repository scan and confirm only one scan runs. After a populated refresh, return a partial page and check that prior issues remain visible with an incomplete notice. Check that a rejected upload can be retried without creating a second issue and that an uncertain write is never replayed automatically. Test offline reads, then disconnect or deny access and restart offline. The prior account's issue titles must be absent.

**Live Jira Cloud acceptance remains open.** The three-profile desktop check used real Playwright runs and a controlled Jira service. Verify the following with separate accounts in a designated Jira Cloud sandbox before claiming live interoperability. Use synthetic evidence and leave Xray disabled.

1. Configure [the same suite and project keys](defects.md#enable-team-tracking) in two checkouts with different paths. Use the Visa and Amex rows from the guide. Open Visa in one profile, edit the draft and leave only a log checked.
2. In the second profile, create a Visa bug with a screenshot. Verify the labels and file on the Jira issue. Once the issue is searchable, choose **Create bug** in the first profile. Its draft and checkbox selection must survive. Link the displayed key and verify one issue with both files. Check that Amex does not inherit the Visa match.
3. Use **Share with team** on a manually linked issue in the second project. Verify that unrelated labels survive and a run without an ID produces a suite entry without an exact match. Check discovery across projects and multiple search pages. With Labels editing denied, verify **Tracking pending**, restore access and retry only the labels.
4. Clean up both local histories. In a clean profile, find the original issue, verify both attachments in activity and choose **Update status**. Change the issue from another account before confirmation. The stale action must stop. Pick a fresh transition with a resolution, confirm it, then check the status in Jira and after **Refresh** in the other profile. Verify that an unsupported required field sends the tester to Jira.

### Live Xray status check

Use a disposable Xray Cloud project with a fresh Test Execution and five Cucumber tests. Record the test keys and their saved Gherkin before publishing. Exercise the production JSON importer with the original Playwright results. Check that each iteration sends its duration as a JSON number in nanoseconds. Xray Cloud rejected quoted durations with HTTP 400 during live validation.

1. Map two scenarios, one passing and one failing. Map an outline with two passing rows to a third key. Give two other `Examples` blocks in that outline their own keys. Fail one of the first block's two rows and pass the other block.
2. Run the whole feature and choose **Add to existing execution**. In Xray, check that each key has one Test Run. In the order above, expect PASSED, FAILED, PASSED, FAILED, PASSED. Record the Test Run IDs using [getTestRuns](https://us.xray.cloud.getxray.app/doc/graphql/gettestruns.doc.html) filtered by the execution's issue ID.
3. Fix the failure in the tagged block, rerun just that block and publish to the same execution. Read the runs again. Only the fourth status should change to PASSED. Check that the five run IDs and all saved test definitions are unchanged. Keep this check open if only the outgoing request or import response is available.

Check row visibility separately using the Test Run's `examples` and `iterations` fields. Both were empty for Cucumber tests in the live append check even though the test statuses updated.

After removing temporary fixtures, sync again and clear the Coverage Board filters. Confirm each expected key appears once under **Mapped** with one runnable link and none remain under **Available**. Compare the keys from a real Playwright run with the expected keys before publishing. Keep this live check optional and independent of CI.

### Jira attachment acceptance

Read the site's attachment settings and check that **Browse** shows the same per-file limit. Exercise the picker with a file exactly at the limit and another one byte over it. The second file must be identified before publishing. Use a small controlled limit for the boundary check.

On a disposable Test Execution where Jira allows more than 25 MiB, upload a uniquely named synthetic ZIP larger than 25 MiB through the production snapshot and upload path. Read the issue back, check that the filename appears once, then download the attachment and compare its byte count and SHA-256 digest with the original. If the upload result is uncertain, check the issue before trying again. A successful POST alone does not establish that the saved file is intact.

For retry changes, simulate a refusal, an interrupted response, and a file that never started in the same batch. Confirm that Retry sends only the refused and unstarted files, and that the user can identify which file to check in Jira. Verify that retrying attachments leaves the original Xray import untouched. Simulate a storage error during retry and reload the saved state. Neither confirmed uploads nor files with an uncertain outcome should be sent again.

For upload progress, run `attachment-progress.test.ts` with `SPECWRIGHT_PROGRESS_UI=1` on a host that supports attachment sealing. Pause consumption of a real multipart body partway through a named file. Check the visible VS Code notification for the filename, byte progress and a partially filled bar. Hold the response after the body ends and verify that the notification waits for Jira. In a second batch, click **Cancel** during the first upload and check that the request stops and the second file stays pending. Also exercise the bundled Publish tab through Browse and confirm that preparation and upload messages disappear when publishing settles.

### Windows cancellation acceptance

A change to Windows cancellation is accepted only after the native integration tests `cooperatively cancels the populated Playwright fixture and admits the next named run` and `cancels an owned tree through the gateway and admits the next named command` pass on Windows with the built-in Windows PowerShell 5.1. The Playwright test starts the installed CLI with a populated resource fixture, cancels through the execution gateway, observes fixture teardown and worker exit, then passes a second named test through the same gateway and admission owner. The generic command test confirms parent and child identities are gone before the next command prints `fresh execution completed`. A process-table probe or a separate manual `taskkill` does not count. If these tests cannot run on your host, Windows acceptance stays open. Also repeat Stop followed by Run in an affected workspace and confirm the selected test runs without an admission-blocked message.

The required Playwright fixture test needs no downloaded browser. To also prove browser cleanup, install the project's Playwright Chromium browser, set `SPECWRIGHT_BROWSER_CANCELLATION_ACCEPTANCE=1`, and run `npx vitest run src/test/unit/playwright-cli-cancellation.test.ts`. This opt-in test populates a real page, observes fixture teardown and worker exit after Stop, then passes a second named browser test through the same gateway. Browser acceptance requires this test to run on the affected platform; a skipped opt-in test is not evidence of browser cleanup.

The native Windows Extension Host run must also preserve the installed bddgen shim, target, and package manifest through cancellation, then generate the named `Installed binary` scenario in the later bounded-command-runner test. The cancellation fixture uses a checkout-local directory so it resolves ancestor dependencies without a disposable junction to `node_modules`. A passing cancellation test alone does not prove that later tests can still use the installation.

For an outline completion report, run a populated outline through installed bddgen, Playwright, the gateway, and a Testing run with a configured retry held at a controlled gate. The live count may reach its total while the retry is pending; the Testing run and execution slot must remain open until Playwright closes. After release, assert the named final example statuses, `TestRun.end()`, and a second named run through the same gateway. Repeat on the affected native platform before closing a platform-specific report.

For retry status projection, run `retry-outline-state.test.ts` in the native Extension Host with installed bddgen and Playwright. Its three populated rows include two timed-out first attempts that pass on retry. Read VS Code's completed, current-run Test Results record and assert that all three row states and the outline state are passed. A provider status cache or a mock `TestRun.passed` call does not prove the visible icons changed; VS Code rejects a failed-to-passed terminal update within one run. Keep true final failures and cancellation visible as failures.

For run progress and retry presentation, also run `progress-stages.test.ts` with `SPECWRIGHT_PROGRESS_UI=1`. The integration runner opens a loopback workbench inspection port, and the test reads the rendered status bar and notification through Playwright. Hold preparation, generation, retry execution, teardown, and process completion after the final reporter end at controlled fixture gates; assert the observed stage before releasing each gate. The final gate must render `Finishing run` in both the status bar and editor notification while the run remains active. A finishing line in saved output alone does not prove that the stage was visible. Reaching the logical total during a held retry or teardown must leave the run active. Exercise Testing and editor entry points, read the built-in Test Results output document for the named stage and retry messages, and verify a subsequent run. Include two outlines without placeholders in their titles so both produce `Example #1`; assert that each retry message names its enclosing outline. Distinct substituted row titles alone do not prove outline identity. Extend `retry-outline-state.test.ts` to assert the actual named result summaries: only rows that needed a retry say `Passed on attempt 2`. Without the UI inspection flag, native output/state assertions are supporting evidence only for the rendered progress surfaces. An unobserved surface remains an open acceptance check.

For a natural-completion timeout with a whole outline, set `SPECWRIGHT_BROWSER_OUTLINE_ACCEPTANCE=1` and run the named browser-video test in `test-provider-outline-targeting.test.ts` (set `SPECWRIGHT_CHANNEL=chrome` for Chrome). That supporting fixture runs two populated rows through the provider, gateway, executor, live reporter, and final JSON report, then starts a second full Run immediately, before its direct CLI comparison. The reported Windows discrepancy is that Specwright's text output appears to show passing rows while the Test Run icons show timeouts and the run stays active. Confirm that the text belongs to the current Run, then distinguish live row output from the final Playwright summary, current-run JSON statuses, CLI exit, `TestRun.end()`, and gateway release. Compare one worker with the same multiple-worker count and video setting used in the affected Run, and compare the exact selected tests and command in a terminal. On the same current build, compare the package-runner command with an explicit `node` command for the same installed Playwright CLI, keeping the selected generated lines, reporter configuration, AbortSignal, and Windows process-identity probe unchanged. Historical runner comparisons and macOS passes support diagnosis but do not close the affected-Windows path.

For Debug retry policy, pass the executor's structured `startDebugging` arguments to installed Playwright against a named failing-then-passing outline with project retries enabled. Debug must execute one failed attempt; ordinary Run must retry and pass. Confirm breakpoint behavior in a native Extension Host separately, since a captured launch does not exercise VS Code's JavaScript debugger.

## Releasing

Release only from protected `main` and protect tags matching `v*` in the repository settings. The workflow cannot administer or prove those rules with its token, so verify both rules before the first release and after repository-policy changes. The workflow uses read-only repository permissions; only the tag-only promotion job receives `actions: read`, `id-token: write`, and `attestations: write`.

The devcontainer and release jobs use Node `26.15.1` from [.node-version](../.node-version). CI quality also runs Node `24.21.0` from `.github/node-version-24` on Linux, Windows, and macOS. Linux runs coverage on both pins. Windows and macOS run unit tests. Dependabot checks npm and GitHub Actions dependencies weekly. Repository maintainers own dependency alerts, Dependabot update pull requests, and quarterly review of the Node pin. GitHub's Security and Dependabot surfaces are the routing points for those alerts and updates. Dependabot does not update `.node-version`, and this repository does not name an individual or team owner in source control.

Release preparation is supported on macOS and Linux hosts with a POSIX-compatible shell. `release.mjs` invokes `/bin/bash` and shell command strings, so it is not a supported Windows release host. Windows and macOS remain native CI quality lanes; containers do not replace native test coverage or any native signing verification.

Fixtures that exercise inherited output pipes must prove readiness through observed bytes before the parent exits, rather than platform-specific file-mode predicates. Record the late-write phase before dispatch and its actual completion or error afterward. Use asynchronous descriptor writes so a blocking stdout adapter cannot stall the fixture watchdog, and bound lifetime and cleanup with phase and error diagnostics. Verify lifecycle corrections on the affected native platform with the pinned Node version; passing on macOS or in a container does not close a Windows failure.

The release script bumps `package.json` and `package-lock.json` together, updates `CHANGELOG.md`, and runs the source gates. It then creates the release commit before building so the artifact manifest can name the exact commit. After that it builds production once, validates the package inventory, packages one VSIX, runs integration tests against that bundle, installs the VSIX into a clean extension profile, discovers a fixture scenario, and verifies that the VSIX SHA-256 did not change. The tag is created only after every gate passes.

The installed VSIX smoke test opens **Specwright > Test Explorer > Load Playwright tests** and follows a read-only catalog case to its TypeScript source. It runs a selected case on supported hosts and checks that the case appears as read-only elsewhere.

The release artifact set contains the VSIX, its checksum, a CycloneDX SBOM, and a manifest with a `components` array. The manifest binds the source commit, component version, VSIX digest, and SBOM digest. The current component is the VS Code extension; future Core Service and execution-provider packages can add components without changing the manifest shape. Candidate and promoted artifact sets are retained for 90 days. Production source maps are excluded from the VSIX and retained as a separate CI artifact for 30 days. Restrict workflow-artifact access as part of the repository's release permissions.

Packaging uses VSCE 4 on the pinned Node runtime. When updating VSCE, run the release contracts, then the existing release-artifact producer and verifier from a clean source commit. Confirm the exact package inventory, SBOM and manifest bindings, and installed behavior on both pinned VS Code hosts. VSCE 4 can prompt to migrate legacy PAT credentials during authentication; check that separately before authorized Marketplace publication.

Release contracts parse workflow and Dependabot YAML with the exact js-yaml pin. When updating the parser, validate the actual files first, then preserve the negative checks for permissions, immutable actions, dependency-update limits, and promotion without rebuilding. Check merged values and duplicate keys so a schema change cannot silently bypass those guards.

## Core execution dependency

`legacy-direct` remains the execution default. An Extension Development Host may set `SPECWRIGHT_EXECUTION_ENGINE=core-client` to exercise the fail-closed preview selection. Workspace settings and workspace launch files cannot select an engine or replace its executable.

The repository does not contain a Core Service executable or Client Protocol schema. Enabling a real Core client requires Polywright to supply all of the following as one versioned release contract:

- a self-contained executable for each supported runtime identifier;
- a signed manifest binding runtime identifier, executable SHA-256, Core version, Client Protocol version, and schema profile;
- the canonical framing specification and generated TypeScript request, response, event, diagnostic, and error DTOs for that profile;
- protocol lifecycle rules for negotiation, session identity, ordering, size limits, cancellation, shutdown, and outcome-unknown starts.

Until those artifacts verify as one set, Core discovery, preparation, run, and debug fail with `execution.core-client.unavailable`. The extension does not fall back to `legacy-direct`. A TypeScript fake can later test client error containment against the supplied framing contract, but cannot satisfy Core lifecycle, provider supervision, or parity acceptance.

Do not add placeholder Core, Python, JVM, .NET, or mixed-runtime containers. The repository lacks the schemas and binaries that would make those images a valid test or release contract.

```bash
npm run release            # default: patch bump
npm run release:patch
npm run release:minor      # 0.1.0 → 0.2.0
npm run release:major      # 0.1.0 → 1.0.0
npm run release:dry-run    # preview without changing anything
```

Or with explicit version:

```bash
node scripts/release.mjs --version 0.5.0
node scripts/release.mjs --type patch --date 2026-10-11
```

`--date` sets the changelog date when the release calendar date differs from UTC. Omit it to use the current UTC date.

After the script completes:

```bash
git show v0.1.1                         # review the release commit
cat dist/specwright-0.1.1.vsix.sha256  # digest of the local build only
git push origin main
# Wait for the successful main CI artifact named specwright-<release-commit>.
git push origin v0.1.1
```

The main workflow creates `specwright-<commit>` only after the quality, exact-version integration, package-content, installed-VSIX smoke, and digest gates pass. Push the release tag only after that hosted candidate exists. The tag workflow fails closed unless the tag matches the package version, its commit is on `main`, and a successful main CI run retained the matching candidate. It downloads that candidate without rebuilding, verifies the manifest commit and version plus the VSIX and SBOM digests, attests the same VSIX, and retains the unchanged set as `specwright-<tag>`.

Download `specwright-<tag>` and verify the VSIX against the checksum, SBOM, and manifest in that same download. Each `vsce` build embeds timestamps, so the local and hosted digests differ. Keep the promoted files unchanged through publication.

```bash
node scripts/release-artifact.mjs --verify \
  --out specwright-0.1.1.vsix \
  --commit "$(git rev-parse v0.1.1^{})" \
  --version 0.1.1
```

The verification command checks the checksum filename and digest, manifest schema, source commit, component version and digest, and SBOM filename and digest before publication. Without `--commit` or `--version`, its result line says which of them was not checked.

### Publish a stable GitHub release

Tag promotion stores a workflow artifact. GitHub's **Latest** link changes when you publish a GitHub Release.

1. Draft a release for the existing tag. Summarize changes since the previous published release, including any intervening tags.
2. Attach the four verified files from the promoted download. Check the VSIX, checksum, SBOM and manifest against the uploaded files before publishing.
3. Publish as **Latest**. Confirm that [the latest release](https://github.com/upscaled-dev/specwright/releases/latest) points to the intended tag and that all four downloads match the promoted files.

Marketplace publication is a separate step. When authorized, run `npx vsce publish --packagePath specwright-0.1.1.vsix` with the same verified VSIX.

### Release recovery

The script refuses an unknown argument, dirty tree, missing commit, existing tag, or a changelog without entries under Unreleased. With npm, script flags always go after `--`, for example `npm run release:minor -- --dry-run`; if npm kept a flag the scripts know, they refuse it even when it differs in case or in - and _, and name the flags to add after `--`. They cannot see a different word before `--`, such as `--comit`, and `--version X` there makes npm print its own version and run nothing. If the version bump, a source gate or the release commit fails, the script restores `package.json`, `package-lock.json`, and `CHANGELOG.md` when the branch and HEAD are unchanged and each file holds its original content or what the script wrote. Formatting does not count as a change in the two JSON files. Once the files are staged, the index and tracked files must be unchanged too. Otherwise, for example when one of the files has other changes or is missing, it restores nothing and prints the command to run. The release stops the same way if anything is staged during the version bump, or if the three staged files are not exactly what the script wrote. Ctrl+C before the release commit skips that restore; run `git restore --source=HEAD --staged --worktree package.json package-lock.json CHANGELOG.md` before retrying. If an artifact gate fails, the script rolls back only when the branch, release commit, index and working tree are unchanged. Otherwise it leaves the untagged commit and local edits intact for review. Check `git status` and `git log -1` before retrying. To undo an unwanted local release before pushing, verify the commit with `git show v0.1.1`, delete the local tag with `git tag -d v0.1.1`, then use `git revert` with the verified commit ID. After publication, keep the previous promoted artifact set, revert the faulty change, cut a new patch, and provide the previous VSIX and checksum for explicit downgrade while the correction is validated. `npm run release:dry-run` exercises the release and rollback command plan without changing Git or package files. A real promotion, Marketplace rollback, artifact download, and protected-ref audit require authenticated repository administration and remain manual acceptance steps.

Protected references, GitHub alert routing, workflow-artifact access, real promotion, publication, rollback, native signing, and the Core/runtime matrix remain external release gates. Record evidence for each in the release change before publishing.

The package inventory lives in [scripts/package-contents.json](../scripts/package-contents.json). It currently lists 44 files, including the Playwright collection reporter and the launcher, bridge and reporter for the [internal Playwright execution proof](playwright-execution-safety.md). Update the inventory when shipping a new file. [The release script](../scripts/release.mjs) uses [the artifact checks](../scripts/release-artifact.mjs) to compare the package with that list.

Production builds require a single copy of `@babel/parser` in `dist/babel-parser.js`. `npm run package:vsix` and `npm run package:release` report the VSIX file size, the total expanded payload and each JavaScript bundle's compressed and expanded sizes. Packaging fails above 1,100,000 compressed bytes or 3,300,000 expanded bytes. Review the bundle sizes and package inventory before raising either budget.

The Windows integration job builds its own disposable VSIX. The Linux package job tests the release candidate. Both run the installed extension against the standard Playwright preview. The smoke test opens source from Testing, follows a test and fixture from Framework Map, then uses **Used by** to open a second test. The map must keep focus and reuse one side editor throughout.

## Marketplace media acceptance

The following assets require an external capture before they can be added to documentation. They are not present in the repository and must not be referenced until the capture is accepted.

| Intended asset and guide | Status | Required evidence |
| --- | --- | --- |
| `authoring-to-execution.gif` in `README.md` | External capture required | Resolve or generate a missing step, then run the scenario. |
| `missing-step-quick-fix.png` in `docs/features.md` | External capture required | Show an unmatched-step diagnostic and **Create Step Definition**. |
| `specwright-settings.png` in `docs/settings.md` | External capture required | Show Settings filtered to Specwright, without configuration values that identify a workspace. |
| `test-results.png` in `docs/runs.md` | External capture required | Show one failed scenario with a Gherkin step and clickable stack trace. |

Use a disposable workspace. Captures must contain no personal paths, accounts, credentials, bearer tokens, cookies, customer data, remote URLs, or issue keys. Review final pixels and file metadata before adding an asset, then add its Markdown reference in the same change.

## DevContainer

The DevContainer gives you a consistent Node 26.15.1 environment. To use it: install VS Code's "Dev Containers" extension, then run **Dev Containers: Reopen in Container** from the command palette. The container runs `npm ci` automatically on first start.

The base image is pinned as `node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214`, the verified multi-architecture OCI index for that tag. Re-verify the tag and index digest with the official Node image registry before updating either value, then update the Dockerfile and release contract test together.

Useful when:
- Your host node version diverges from the project's target.
- You want CI-like isolation while iterating.
- You're triaging a "works on my machine" report.

The DevContainer is intentionally tool-agnostic: it ships only what the project needs (Node + git + ESLint extension). Bring your own AI assistant, debugger, or other tooling.

## Project layout

```
src/
  extension.ts                            # activation, wiring
  commands/
    command-manager.ts                    # registers all playwrightBddRunner.* commands; run/debug handlers
    traceability-commands.ts              # traceability hub: board, sync, project scope; owns the two below
    traceability-link-commands.ts         # link/unlink/create-from-scenario, tag writes, board mutations
    traceability-publish-commands.ts      # run+publish, publish last run, attachments, run history
    traceability-authoring-commands.ts    # bulk create, container create, push flows
    captured-run-progress.ts              # cancellable editor-run notification + live counts
    generate-steps.ts                     # orchestrates "Generate Missing Step Definitions"
    insert-step.ts                        # "Insert Step…" snippet builder + QuickPick
    export-catalogs.ts                    # orchestrates Export Steps / Export All Scenarios
    prompt-worker-count.ts                # QuickPick + persistence for parallel-profile workers
  core/
    extension-config.ts                   # reads playwrightBddRunner.* settings
    command-builder.ts                    # composes `bddgen && playwright test …`
    test-executor.ts                      # runs in terminal + spawns for JSON parsing
    live-run-session.ts                   # owns one reporter side-channel lifecycle
    live-run-stream.ts                    # tails reporter JSONL and maps generated source lines
    run-progress.ts                       # scoped live-result observer contract
    breakpoint-mirror.ts                  # mirrors .feature breakpoints onto generated specs for debug
    test-discovery-manager.ts             # globs + caches .feature files
    test-organization.ts                  # 5 tree-grouping strategies
    provider-registry.ts                  # owns lifecycle of reactive providers
  defects/
    defect-history.ts                     # workspace runs, drafts and action receipts
    defect-cases.ts                       # case and example IDs captured at execution
    defect-reports.ts                     # create, link, share and attach evidence
    defect-tracking.ts                    # scoped Jira snapshots and refresh lifecycle
    defects-panel.ts                      # editor, draft saves and local actions
    defects-team-panel.ts                 # association checks and workflow choices
    jira-defect-tracking.ts               # Jira search, labels, activity and transitions
  generators/step-stub-generator.ts       # pure: parameter inference, keyword normalization, stub formatting
  exporters/
    steps-markdown.ts                     # pure: renders the Export Steps catalog
    scenarios-markdown.ts                 # pure: renders the Export All Scenarios catalog
    catalog-text.ts                       # pure: cell and code escaping, sort order and paths for both catalogs
    markdown-slugger.ts                   # pure: GitHub-style anchor slugs for the exports' TOC
  parsers/
    feature-parser.ts                     # Gherkin parser
    bdd-file-data-parser.ts               # extracts the bddFileData block from generated specs
    tag-regex.ts                          # shared @tag pattern source
  providers/
    scenario-boundary.ts                  # shared SCENARIO_BOUNDARY_RE constant
    step-keywords.ts                      # single source of truth for Gherkin step-keyword alternation
    step-definition-provider.ts           # .feature step → .ts definition (Go to Definition)
    step-resolver.ts                      # file-walking + matching with mtime cache + file-list watcher
    step-completion-provider.ts           # snippet completions on step lines
    pattern-humanizer.ts                  # regex → {int}/{string} normalization for completions
    tag-completion-provider.ts            # @-prefix completions sourced from tag-index
    tag-line-detector.ts                  # pure tag-line context detection
    tag-index.ts                          # workspace-wide tag pool + file watcher
    step-hover-provider.ts                # hover tooltip with matching def pattern + source link
    step-reference-provider.ts            # Find All References from a step def into .feature files
    step-usage-codelens-provider.ts       # "Used N times" CodeLens above each Given/When/Then
    step-usage-index.ts                   # shared usage index used by references / CodeLens / unused diagnostic / Steps panel
    steps-tree-data-provider.ts           # the Activity Bar "Steps" tree view (definitions + unmatched steps)
    unused-step-diagnostics-provider.ts   # Information diagnostic on never-matched step defs
    step-diagnostics-provider.ts          # unmatched / ambiguous / outline diagnostics in .feature files
    step-code-action-provider.ts          # quick-fixes for unmatched and ambiguous steps
    step-literal-promotion-provider.ts    # refactor: literal → {string}/{int}/{float}
    step-literal-promotion-helpers.ts     # pure helpers for the literal-promotion refactor
    feature-document-symbol-provider.ts   # outline / breadcrumb support
    feature-table-formatter.ts            # Format Document aligner for Gherkin data tables
    feature-table-formatter-helpers.ts    # pure helpers for the table formatter
    feature-skip-ranges.ts                # doc-string / table / examples skip-range computation
    bddgen-diagnostics-provider.ts        # republishes bddgen errors as .feature diagnostics
    bddgen-error-parser.ts                # pure bddgen-output → diagnostic-location parser
  ui/
    status-bar.ts                         # left-side status item: idle / running / last result
  test-providers/
    playwright-bdd-test-provider.ts       # bridges Test Explorer to playwright-bdd
    live-test-run-progress.ts             # applies terminal results to an open TestRun
    specwright-live-reporter.ts           # bundled Playwright reporter for live result events
    group-scenarios.ts                    # pure scenario-grouping function (vitest-covered)
    constants.ts                          # shared OUTLINE_ID_SEPARATOR constant
  utils/
    playwright-json-parser.ts             # parses Playwright JSON reporter
    logger.ts
    shell.ts                              # shell-safe quoting
    workspace-path.ts                     # shared toWorkspaceRelative helper
    working-dir.ts                        # per-run cwd inference + drive-letter canonicalization
    discovery-excludes.ts                 # shared built-in discovery excludes
    cucumber-autocomplete-detector.ts     # checks for alexkrechik.cucumberautocomplete
  webview/
    defects.ts                            # run selection, draft and evidence controls
    defects-team.ts                       # tracked issues and associated defects
    defects-protocol.ts                   # host and client messages
  test/
    __mocks__/vscode.ts                   # vitest mock of `vscode`
    unit/*.test.ts                        # vitest unit tests
    unit/fixtures/                        # .feature.txt snapshots for parser tests, off the discovery glob
    integration/                          # @vscode/test-electron suites
features/                                 # sample Gherkin + TS steps
playwright.config.ts                      # sample playwright-bdd config
snippets/gherkin.code-snippets            # contributed Gherkin snippets
scripts/
  build/esbuild.cjs                       # bundler config
  release.mjs                             # release / version-bump script
.devcontainer/                            # consistent Node 26.15.1 container
```

## Architectural notes

- **Providers register through `ProviderRegistry`** ([src/core/provider-registry.ts](../src/core/provider-registry.ts)), which is the single owner of provider lifecycle. It reconciles "current state → desired state" on config change and on extension change, so toggling any setting attaches/detaches the right providers without a window reload.
- **Shared `StepResolver` and `StepUsageIndex`** are reference-counted across consumers (Find References + Usage CodeLens + Unused diagnostic share one index). Indexes dispose only when the last consumer's setting flips off, preventing watcher leaks.
- **Pure helpers live in their own modules** (`pattern-humanizer.ts`, `tag-line-detector.ts`, `feature-table-formatter-helpers.ts`, `bddgen-error-parser.ts`, `step-literal-promotion-helpers.ts`) so vitest can exercise the logic without the `vscode` stub.
- **`parseFeatureSteps`** in [step-resolver.ts](../src/providers/step-resolver.ts) is the canonical Gherkin step walker, boundary-aware (`Scenario:` / `Background:` / `Rule:` / `Feature:` / `Example:` / `Scenario Template:`), used by every provider that needs effective-keyword resolution.
- **`shouldRegisterCompletion(mode, isCucumberAutocompletePresent())`** is the single pure helper that gates every `auto`/`on`/`off` provider. New providers with the same coexistence pattern should reuse it.

## Adding a setting or command

The repo has a convention for both (see the relevant `.claude/skills/*` markdown files locally if you use Claude Code; the procedure works without any tooling):

**Adding a setting**:
1. Declare it under `contributes.configuration.properties` in [package.json](../package.json).
2. Add a typed getter on [ExtensionConfig](../src/core/extension-config.ts).
3. Thread it to the consumer ([CommandBuilder](../src/core/command-builder.ts), a provider's `reconcile*` method, etc.).
4. Update [docs/settings.md](settings.md).

**Adding a command**:
1. Declare it under `contributes.commands` in [package.json](../package.json) (with `category: "Specwright"` so it groups properly in the command palette).
2. Register it in [CommandManager](../src/commands/command-manager.ts): every command id stays in its registration table. Run/debug handler bodies live there too; traceability handler bodies belong in the module that owns the flow ([traceability-commands.ts](../src/commands/traceability-commands.ts) for board/sync, its link module for tag and link flows, its publish module for run+publish), with CommandManager delegating.
3. If it's discoverable from a context menu, add it to the relevant `contributes.menus` block.
4. Update [docs/runs.md](runs.md#commands).
