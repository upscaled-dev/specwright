# Settings reference

All settings use the `playwrightBddRunner.*` prefix. Open VS Code Settings with `Cmd+,` on macOS or `Ctrl+,` on Windows and Linux, then search for **Specwright**. You can also add settings to `.vscode/settings.json`.

The current namespace remains the compatibility surface while a portable settings schema is still pending. There is no alternate namespace or migration to apply. VS Code groups these settings under Execution, Authoring, Compatibility, Defects, Test Insights, Story Explorer and Xray.

Use the defaults first. Most projects only need a change when they use a different package manager, a monorepo, non-standard step directories, or a custom `playwright-bdd` output directory.

Run, debug, generation, credential access, sync, publishing, attachments, and remote authoring require a [trusted workspace](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust). Gherkin editing and navigation remain available without trust. Workspace values for privileged command and integration settings are ignored while the workspace is untrusted.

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
| `testFilePattern` | `**/*.feature` | Your feature files live outside the usual locations or use a narrower glob. Set it in Workspace settings. This also controls the tag index. |
| `tags` | empty | You want every run to use a default `bddgen` tag expression, such as `@smoke and not @wip`. |
| `parallelExecution` | `false` | You want Specwright to pass a worker count to Playwright. This does not enable Playwright's `fullyParallel` mode. |
| `maxParallelProcesses` | `4` | You need a different Playwright worker count. Valid range: `1` to `16`. |
| `reporter` | `list` | You want a different terminal reporter, several reporters, or a custom reporter module. Specwright still obtains JSON results for mapping. |
| `useConfigReporters` | `false` | Your Playwright configuration already declares the reporters you want to run. It requires a bare `['json']` entry in that configuration. |
| `dryRun` | `false` | You want Playwright to list the tests that would run without executing them. |

## Authoring

| Setting | Default | Use it when… |
| --- | --- | --- |
| `enableCodeLens` | `true` | You need to hide Run and Debug links in feature files, for example because another extension supplies conflicting CodeLens items. |
| `stepDefinitionPaths` | `features/steps/**/*.{ts,mts,cts,js,mjs,cjs}`, `tests/steps/**/*.{ts,mts,cts,js,mjs,cjs}`, `steps/**/*.{ts,mts,cts,js,mjs,cjs}` | Your step definitions use another directory or file type. The defaults cover `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, and `.cjs` equally in all three roots. This setting is resource-scoped, so each monorepo package can use its own paths. Framework Map also reads hooks and fixtures from the root Playwright BDD config’s literal `steps` globs. |
| `stepDefinitionExcludePaths` | empty | Generated or report files look like step definitions. Built-in exclusions cover `node_modules`, the generated features directory, `playwright-report`, `test-results`, `.vscode-test`, and `.claude/worktrees` subtrees. |
| `enableStepDefinitionNavigation` | `true` | You need to turn off Go to Definition from a feature step to its matching step definition. |
| `enableStepDiagnostics` | `true` | You need to turn off missing-step, ambiguous-step, and Scenario Outline diagnostics. |
| `enableStepsPanel` | `true` | You need to hide the Steps panel and release its index and file watchers. |
| `collapseMarkdownExportSections` | `false` | You export large step or scenario catalogs and want their collapsible sections closed initially. |

## Compatibility

The following settings accept `auto`, `on`, or `off` and default to `auto`:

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

`auto` enables the feature unless [Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete) is installed. That avoids duplicate completions, hover cards, references, diagnostics, and formatting. Choose `on` to keep both extensions active, or `off` to disable the Specwright feature.

## Defects

You can prepare reports, create Jira bugs and link existing issues without configuring team tracking. To enable **Tracked defects**, set both `defects.suiteId` and `defects.projects` at workspace level. See [team setup and example IDs](defects.md#enable-team-tracking).

| Setting | Default | Purpose |
| --- | --- | --- |
| `defects.environment` | empty | Fallback environment label for new failures when the Playwright project supplies none. Can vary by workspace folder. |
| `defects.suiteId` | empty | Stable ID shared across checkouts. Use 1 to 32 lowercase ASCII letters, digits or internal hyphens. |
| `defects.projects` | `[]` | Up to 12 Jira project keys to search for this suite. The first key fills **Project** unless `xray.defaultProjectKey` is in the list. |

The Defects project list is independent of `xray.syncProjectKeys`. Use **Connect Jira Cloud** in Defects to enter credentials.

## Story Explorer

Use the [linking form](features.md#link-from-the-form) with or without Xray. These settings control **Load Jira details**.

| Setting | Default | Purpose |
| --- | --- | --- |
| `stories.criteriaField` | `description` | Jira field with labelled criteria such as `AC-CARD: Authorize a card`. Use a text field ID such as `customfield_12345` to read a different field. |
| `stories.criterionType` | `Acceptance Criterion` | Exact Jira subtask type to offer in the criterion list. |

## Xray

Xray support is experimental and available only for Xray Cloud. See [Xray traceability](traceability.md) before enabling remote workflows.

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
