# Settings reference

Open VS Code Settings with `Cmd+,` on macOS or `Ctrl+,` on Windows and Linux. Search for **Specwright**. If you edit `.vscode/settings.json` directly, prefix each setting below with `playwrightBddRunner.`. For example, use `playwrightBddRunner.testFilePattern`.

VS Code groups the settings under Execution, Authoring, Compatibility, Defects, Test Insights, Story Explorer, and Xray. Keep the `playwrightBddRunner.*` names in shared settings. A portable settings schema is still pending.

Try the defaults first. Check the [examples](#examples) if you use a different package manager, work in a monorepo, or keep steps or generated specs in custom folders.

You can edit and navigate Gherkin in Restricted Mode. To run, debug, generate code, access credentials, sync, publish, upload attachments, or change remote data, use a [trusted workspace](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust). Until you trust the workspace, Specwright ignores workspace overrides for privileged commands and integrations.

## Execution

| Setting | Default | Use it when… |
| --- | --- | --- |
| `playwrightCommand` | `npx playwright test` | Your project runs Playwright through another executable and argument list, such as `pnpm exec playwright test`. Shell operators are rejected. Debug appends `--retries=0`; Run keeps configured retries. |
| `bddgenCommand` | `npx bddgen` | You need a different code-generation executable and argument list. Shell operators are rejected. Leave it empty only when current generated specs already exist before a targeted run. |
| `reuseGeneratedSpecs` | `true` | Repeatedly run exact scenarios or Examples rows in a standard self-contained project and want to skip unchanged `npx bddgen` work. Disable it when generation depends on external or dynamic configuration, on files in a top-level output folder such as `reports` or `coverage`, or on data files in a nested folder with such a name. It is memory-only and never trusts specs from before this extension session. |
| `batchSelectedTests` | `true` | You select several individual scenarios or Examples rows in the Testing view and want compatible selections to share one `bddgen` pass when generation is needed, then one Playwright invocation. Disable it when per-invocation setup or teardown is significant. Batching never applies to Debug, broad selections, tag filters, Specwright's `preRunCommand`, or custom or delegated commands. Playwright hooks and fixtures keep their usual per-process lifetime. Exact runs from Testing or a saved CodeLens selection stop if their source changes before launch. Edits during execution prevent stale results from being assigned to the changed source. |
| `preRunCommand` | empty | A trusted compatibility shell command must finish before every test run, for example to build fixtures or generate current BDD specs. A non-zero exit stops the run. |
| `featuresGenDir` | `.features-gen` | Your `playwright-bdd` output directory differs from the default. Single-scenario and Examples row runs use generated specs from this directory, and feature-file breakpoints are mapped into them. Feature and folder runs also match specs in other output directories by path. |
| `workingDirectory` | inferred | Commands must run from a specific folder. By default, Specwright uses the nearest parent `playwright.config.*`, then the workspace folder. |
| `testFilePattern` | `["**/*.feature"]` | Select feature directories with a list of globs relative to each workspace folder. This controls Testing, Framework Map, tag autocomplete, step usage and traceability. |
| `tags` | empty | You want every run to use a default `bddgen` tag expression, such as `@smoke and not @wip`. |
| `parallelExecution` | `false` | You want Specwright to pass a worker count to Playwright. This does not enable Playwright's `fullyParallel` mode. |
| `maxParallelProcesses` | `4` | You need a different Playwright worker count. Valid range: `1` to `16`. |
| `reporter` | `list` | You want a different terminal reporter, several reporters, or a custom reporter module. Specwright still obtains JSON results for mapping. |
| `useConfigReporters` | `false` | Your Playwright configuration already declares the reporters you want to run. It requires a bare `['json']` entry in that configuration. |
| `dryRun` | `false` | You want Playwright to list the tests that would run without executing them. |

## Authoring

| Setting | Default | Use it when… |
| --- | --- | --- |
| `enableCodeLens` | `true` | Set this to `false` if another extension already shows Run and Debug links in feature files. |
| `stepDefinitionPaths` | `features/steps/**/*.{ts,mts,cts,js,mjs,cjs}`, `tests/steps/**/*.{ts,mts,cts,js,mjs,cjs}`, `steps/**/*.{ts,mts,cts,js,mjs,cjs}` | Your step definitions use another directory or file type. The defaults cover `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, and `.cjs` equally in all three roots. This setting is resource-scoped, so each monorepo package can use its own paths. Framework Map also reads hooks and fixtures from the root Playwright BDD config’s literal `steps` globs. |
| `stepDefinitionExcludePaths` | empty | Generated or report files look like step definitions. Built-in exclusions cover `node_modules`, the generated features directory, `playwright-report`, `test-results`, `.vscode-test`, and `.claude/worktrees` subtrees. |
| `enableStepDefinitionNavigation` | `true` | Set this to `false` to disable Go to Definition on feature steps. |
| `enableStepDiagnostics` | `true` | Set this to `false` to turn off warnings about missing steps, ambiguous steps, and Scenario Outlines. |
| `enableStepsPanel` | `true` | Set this to `false` to hide the Steps panel, clear its index, and stop its file watchers. |
| `collapseMarkdownExportSections` | `false` | You export large step or scenario catalogs and want their collapsible sections closed initially. |

## Compatibility

Each setting below accepts `auto`, `on`, or `off`. The default is `auto`.

| Setting | Feature |
| --- | --- |
| `enableStepAutocomplete` | Step suggestions in feature files. |
| `enableTagAutocomplete` | Suggestions after `@`. |
| `enableStepHover` | Matching step-definition details on hover. |
| `enableStepReferences` | Find All References from a step definition. |
| `enableStepUsageCodeLens` | `Used N times` annotations above definitions. |
| `enableUnusedStepDiagnostics` | Information diagnostics for unused definitions. |
| `enableStepLiteralPromotion` | Refactor a literal into a `{string}`, `{int}`, or `{float}` parameter. |
| `enableTableFormatting` | Align Gherkin data tables with Format Document. |

If you have [Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete) installed, `auto` turns off the corresponding Specwright feature to avoid duplicates. Otherwise, `auto` turns it on. Use `on` to keep both extensions active or `off` to disable the feature in Specwright.

## Defects

You can prepare reports, create Jira bugs and link existing issues without configuring team tracking. To enable **Tracked defects**, set both `defects.suiteId` and `defects.projects` at workspace level. See [team setup and example IDs](defects.md#enable-team-tracking).

| Setting | Default | Purpose |
| --- | --- | --- |
| `defects.environment` | empty | Fallback environment label for new failures when the Playwright project supplies none. Can vary by workspace folder. |
| `defects.suiteId` | empty | Stable ID shared across checkouts. Use 1 to 32 lowercase ASCII letters, digits or internal hyphens. |
| `defects.projects` | `[]` | Up to 12 Jira project keys to search for this suite. The first key fills **Project** unless `xray.defaultProjectKey` is in the list. |

To enter credentials, open **Defects** and choose **Connect Jira Cloud**. You can search different projects in Defects and Xray. Changing the Defects list leaves `xray.syncProjectKeys` alone.

## Test Insights

| Setting | Default | Use it when… |
| --- | --- | --- |
| `testInsights.reportPaths` | `[]` | Use **Report locations** in Test Insights to add workspace-relative Playwright JSON paths or globs. Specwright watches the configured paths in trusted local folders. See [Scan report locations](test-insights.md#scan-report-locations). |
| `testInsights.retentionDays` | `30` | In User Settings, choose how many days of history to keep. Set it to `0` to keep history until you delete it. |

## Story Explorer

Use the [linking form](features.md#link-from-the-form) with or without Xray. These settings control **Load Jira details**.

| Setting | Default | Purpose |
| --- | --- | --- |
| `stories.criteriaField` | `description` | Jira field with labelled criteria such as `AC-CARD: Authorize a card`. Use a text field ID such as `customfield_12345` to read a different field. |
| `stories.criterionType` | `Acceptance Criterion` | Exact Jira subtask type to offer in the criterion list. |

## Xray

The experimental integration supports Xray Cloud only. Read [Xray traceability](traceability.md) before enabling remote actions.

| Setting | Default | Use it when… |
| --- | --- | --- |
| `traceability.enablePanel` | `false` | You need to explicitly show or hide the Traceability panel. Existing Xray settings or traceability tags can reveal it automatically unless this setting is explicitly false. Disabling it also releases its watchers. |
| `traceability.provider` | `xray` | Selects the traceability backend. Xray is currently the only supported value. |
| `traceability.testTagPrefix` | `TEST_` | Your scenario-to-test tags use another prefix. For example, `@TEST_CALC-1043` maps to `CALC-1043`. |
| `traceability.reqTagPrefix` | `REQ_` | Your requirement-coverage tags use another prefix. |
| `xray.siteUrl` | empty | Sets the Jira/Xray Cloud host, such as `acme.atlassian.net`, for connection and issue links. |
| `xray.apiRegion` | `global` | Your Xray Cloud tenant is hosted in `us`, `eu`, or `au` rather than the global API region. It must match the tenant's region. |
| `xray.syncProjectKeys` | empty list | **Select Projects to Sync** saves the checked projects here. Ordinary Sync refreshes only those projects; an explicitly saved empty list syncs nothing. Reset the setting to derive projects automatically. Loading a project by name can still fetch it for that operation. |
| `xray.cacheTtlMinutes` | `15` | You need a longer or shorter freshness window for synced metadata. Stale data remains visible until you sync again. |
| `xray.defaultProjectKey` | empty | Prefills the project for a new Xray Test Execution or Jira bug. With team tracking enabled, the key must be in `defects.projects` to prefill a bug. |
| `xray.executionIssueType` | `Test Execution` | Your Jira project maps Xray Test Executions to another standard-level work type. |
| `xray.reportGlob` | `playwright-report/**`, `test-results/**/*.zip` | You want different run-level report bundles suggested in the Publish dialog. Selected bundles are attached to the Jira execution issue after a successful import. |
| `xray.attachTo` | `evidence` | You want per-test evidence sent as Xray evidence, Jira issue attachments, or both. Valid values: `evidence`, `issue`, and `both`. |

## Examples

### Select feature directories in a monorepo

Open **Specwright > Settings > Specwright Settings** and search for **Test File Pattern**. Choose the **Workspace** tab or the folder that needs its own paths in a multi-root workspace. To narrow discovery from the default `**/*.feature`, edit that row to your first desired glob. For each additional glob, select **Add Item**, enter the glob, and select **OK**. Use the row controls to edit or remove an entry. You can also set the list in `settings.json`.

```json
{
  "playwrightBddRunner.testFilePattern": [
    "apps/app1/ui/**/*.feature",
    "apps/app1/api/**/*.feature",
    "apps/app2/ui/**/*.feature"
  ]
}
```

Use one list item for a single glob, including VS Code brace syntax such as `{ui,api}/**/*.feature`. A bare comma matches a literal comma. When Specwright starts in a trusted workspace, it wraps a valid single-glob setting in a one-item list at its saved scope. Each folder accepts up to 64 globs with up to 2,048 characters per glob. An invalid setting skips that folder and records the reason in the Specwright output. Built-in exclusions for generated features, reports, dependencies and scratch directories still apply. In multi-root workspaces, set `featuresGenDir` at workspace level. Use narrower feature paths for folders with different output directories.

Changing the selected feature paths or workspace folders marks earlier Testing results as outdated. Run the tests again to get current results. Reordering the same globs keeps the results.

### Use pnpm in a monorepo

Place settings in the package folder that owns the Playwright configuration. Resource-scoped step paths then apply only to that package.

```jsonc
// packages/web/.vscode/settings.json
{
  "playwrightBddRunner.playwrightCommand": "pnpm exec playwright test",
  "playwrightBddRunner.bddgenCommand": "pnpm exec bddgen",
  "playwrightBddRunner.stepDefinitionPaths": ["tests/steps/**/*.ts"],
  "playwrightBddRunner.stepDefinitionExcludePaths": ["**/reports/**"]
}
```

### Match a custom `playwright-bdd` output directory

```jsonc
{
  "playwrightBddRunner.featuresGenDir": "generated/bdd-specs"
}
```

This setting is especially important when debugging a breakpoint set in a `.feature` file.

### Set a default tag expression

```jsonc
{
  "playwrightBddRunner.tags": "@smoke and not @wip"
}
```

The expression is passed to `bddgen`; only matching specs are generated for the run.

Specwright passes ordinary Playwright and bddgen settings directly as executable arguments on Windows, macOS, and Linux. It does not expand environment variables, redirections, pipes, or command chains, and `npx` runs with `--no-install` so a missing package is never downloaded implicitly. Put a necessary legacy shell chain in `preRunCommand`; that escape hatch runs only after Workspace Trust admission.

Do not start a mock server or other long-lived process in `preRunCommand`. On macOS and Linux, when the hook exits, Specwright stops the processes it started that are still running in the background, for example with `npm run mock-server &`. A process that left the hook's process group, for example with `setsid` or shell job control (`set -m`), is not stopped. When a successful hook leaves something to stop, Specwright writes a line to its log. On Windows, Specwright does not stop processes left behind by a hook that exits normally. If the tests need a server, start it outside the hook, usually with [`webServer`](https://playwright.dev/docs/test-webserver) in your Playwright config.

For phase timings, set VS Code's log level to Debug with **Developer: Set Log Level**, then open **Specwright: Show Test Output**. The debug entries report pre-run, generation, cache-check, and Playwright durations without command arguments or file paths.

## Related guides

- [Getting started](getting-started.md)
- [Run and debug tests](runs.md)
- [Language features and Steps panel](features.md)
- [Xray traceability](traceability.md)
- [Troubleshooting](troubleshooting.md)
