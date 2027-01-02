# Troubleshooting

Find the symptom you see in VS Code. If you’re unsure where to start, check [Test Results and the runner output](#start-with-the-evidence) before changing settings.

## A command says the workspace must be trusted

In Restricted Mode, you can still edit Gherkin, see diagnostics, and follow links to definitions. Trust is required to run or debug tests, generate code, use integration credentials, sync, publish, attach files, or change remote data.

- Review the repository first, then use **Manage Workspace Trust** in the warning or run **Workspaces: Manage Workspace Trust** from the Command Palette.
- Re-run the action after VS Code reloads the trusted workspace.
- If trust was revoked during an operation, check the remote system before retrying a create, publish, or upload. Its outcome may be unknown even though local cancellation completed.

## Start with the evidence

Look in the panel that matches the problem.

| Problem | Where to look |
| --- | --- |
| An empty command or invalid worker count | Run **Specwright: Validate Configuration** from the Command Palette. |
| A command failed | Run **Specwright: Show Test Output** to see the exact command and its output. |
| A scenario failed, has a missing step, or falls outside the configured scope | Open **Test Results** in **Testing**. |
| `bddgen` reported an error | Look for `Playwright-BDD` in **Problems**. If the runner supplied a file and line number, select the diagnostic to open that line in the `.feature` file. |

Run your usual test commands in the package directory that contains the feature and its `playwright.config.*` file. If they also fail in a terminal, fix the project or its dependencies first. Specwright uses the same tools.

## Features do not appear in Testing

Start with the project folder open in VS Code. Opening a single file isn’t enough for workspace discovery.

1. In **Testing**, select **Discover scenarios** or use the refresh button. You can also open a `.feature` file and run **Specwright: Discover Tests** from the Command Palette.
2. Check that the file matches `playwrightBddRunner.testFilePattern`. The default is `**/*.feature`.
3. Check the file’s location. Specwright skips generated output, reports, and `node_modules`, even if the pattern matches.

If the feature appears in Testing but the run finds no tests, check the Playwright configuration next.

## A run says “No tests found” or the feature is skipped

A file can match Specwright’s discovery pattern and still fall outside the `features` glob in `defineBddConfig`. Check which package ran the command and whether `bddgen` generated the selected feature.

- Ensure the feature's path is included in the `features` option in your
  `playwright-bdd` configuration.
- Run the feature's normal `bddgen`/Playwright commands from the package that
  owns its `playwright.config.*` file.
- In a monorepo, run one feature first. For targeted runs, Specwright normally
  selects the nearest `playwright.config.*` directory automatically.
- Set `playwrightBddRunner.workingDirectory` only when that automatic choice is
  not the command location your project needs. It applies to every run.

If the feature is out of scope, **Test Results** shows a warning. The scenario doesn’t count as a pass.

## The command cannot find `npx`, `playwright`, or `bddgen`

Check that you installed dependencies in the package that owns the feature and that your commands match the repository’s package manager.

- Install the project's existing dependencies in the package that declares
  `@playwright/test` and `playwright-bdd`.
- Verify the command in that package's terminal before adding it to VS Code.
- Set both `playwrightBddRunner.playwrightCommand` and
  `playwrightBddRunner.bddgenCommand` to the equivalent commands for your
  package manager. For pnpm, for example, use `pnpm exec playwright test` and
  `pnpm exec bddgen`.
- Keep `playwrightBddRunner.bddgenCommand` configured for targeted runs. If a
  separate command generates specs before every targeted run, set it as
  `playwrightBddRunner.preRunCommand` and leave `bddgenCommand` empty.

For more on package roots and all-suite runs, see
[Getting started: package managers and monorepos](getting-started.md#package-managers-and-monorepos).

## `bddgen` fails or marks a feature with an error

Start with the line that `bddgen` flagged. Common causes include invalid Gherkin, a missing or ambiguous step definition, and a `playwright-bdd` config that points to the wrong files.

- Read the `Playwright-BDD` diagnostic in Problems and the full Test Output.
- Fix the reported `.feature` line or the underlying `playwright-bdd`
  configuration, then run again. Code-generation diagnostics clear after the
  next successful generation.
- If the output lists missing step definitions, use **Specwright: Generate
  Missing Step Definitions** or the **Create step definition** quick fix, then
  review the generated stub before committing it.
- If another command already generates current specs before every targeted
  run, set it as `playwrightBddRunner.preRunCommand` and leave
  `playwrightBddRunner.bddgenCommand` empty.

See [step-definition generation](features.md#generate-step-definitions) for
what the generator infers and where it needs a manual edit.

## Tests run, but results do not map back to the right scenario

Specwright normally adds a JSON reporter so it can map Playwright results back
to feature scenarios and Scenario Outline rows. If
`playwrightBddRunner.useConfigReporters` is `false` (the default), no reporter
change is usually needed.

If you set `useConfigReporters` to `true`, include a bare JSON reporter in your Playwright config. Leave out `outputFile` as shown here.

```ts
reporter: [
  ["list"],
  ["json"],
],
```

Specwright supplies the JSON file location through
`PLAYWRIGHT_JSON_OUTPUT_NAME`. Without that bare entry, your own reporters can
still run but the extension may have no report to map into Test Explorer.

If you selected one Scenario Outline row and the output suggests a wider run, check **Test Output**. Specwright stops the targeted run if it can’t match the row to the current generated spec. Run code generation again and check `playwrightBddRunner.featuresGenDir` and the features configured for `bddgen`.

## Feature-file breakpoints do not stop

Specwright maps breakpoints in `.feature` files to lines in the generated Playwright spec. Check the location and how you started the run.

- Set `playwrightBddRunner.featuresGenDir` to the same directory as
  `playwright-bdd`'s generated `outputDir`; the default is `.features-gen`.
- Place the breakpoint on an executable scenario, step, or Examples row. Tags,
  comments, and the `Feature:` line do not have executable generated lines.
- Choose **Debug** to start the test with the debugger attached.
- Try a breakpoint in a TypeScript or JavaScript step-definition file to
  separate debugger setup from feature-line mapping.

When you hit a breakpoint, VS Code opens the generated spec or a step definition because that’s where the JavaScript runs. See [Debug with breakpoints](runs.md#debug-with-breakpoints).

## Step navigation, suggestions, or diagnostics are missing

Check where Specwright looks for definitions, which features you’ve enabled, and whether the Cucumber extension handles the same actions.

- Set `playwrightBddRunner.stepDefinitionPaths` to the TypeScript or JavaScript
  step files used by the workspace. By default, it searches
  `features/steps/**/*.{ts,mts,cts,js,mjs,cjs}`,
  `tests/steps/**/*.{ts,mts,cts,js,mjs,cjs}`, and
  `steps/**/*.{ts,mts,cts,js,mjs,cjs}`.
- Keep generated specs and reports out of those paths. If a custom generated
  folder is being scanned, add it to
  `playwrightBddRunner.stepDefinitionExcludePaths`.
- Make sure `playwrightBddRunner.enableStepDefinitionNavigation`,
  `enableStepDiagnostics`, and `enableStepsPanel` are enabled for the features
  you expect.
- With **Cucumber (Gherkin) Full Support** installed, several overlapping
  providers default to `auto` and step aside to avoid duplicates. Set the
  specific `enableStepAutocomplete`, `enableStepHover`,
  `enableStepReferences`, or related setting to `on` if you need Specwright's
  provider alongside it.

See [settings: Compatibility](settings.md#compatibility)
and [language features](features.md) for the exact provider behaviour.

## Every step is reported as ambiguous

Specwright reports an ambiguous step when more than one discovered definition
matches it. This can be a real duplicate, but generated specs and custom report
files can also look like definitions because they contain `Given`, `When`, or
`Then` calls.

- First remove or consolidate genuinely duplicate definitions.
- Then inspect `playwrightBddRunner.stepDefinitionPaths` for broad globs that
  include generated output.
- Add any custom generated or report directory to
  `playwrightBddRunner.stepDefinitionExcludePaths`. Built-in exclusions already
  cover `node_modules`, the configured generated-features directory,
  `playwright-report`, and `test-results`.

## A pre-run command aborts every test

Specwright runs `playwrightBddRunner.preRunCommand` before each test run. If the command returns a non-zero exit code, the tests won’t start.

- Open **Specwright: Show Test Output** and fix the command's own error.
- Check that the command is valid from the same working directory as Playwright.
- Clear `preRunCommand` if that setup step is no longer required.

## A server started in the pre-run command is gone when tests run

If tests fail with a refused connection (`ECONNREFUSED` or
`ERR_CONNECTION_REFUSED`) on macOS or Linux, check whether
`playwrightBddRunner.preRunCommand` starts the server in the background, for
example with `npm run mock-server &`. Specwright stops background processes the
hook leaves running when the hook exits.

- Open **Specwright: Show Test Output** and look for "Stopped a background
  process".
- Start the server with
  [`webServer`](https://playwright.dev/docs/test-webserver) in your Playwright
  config, or start it yourself before the run.

## Test execution remains blocked after stopping a run

Start with **Test Results** and the run output. If Specwright couldn’t confirm that the last run stopped, the output and the next run request explain why. Look for a Windows process query that timed out, a PowerShell error, or a debug session that never reported its end.

Specwright records an unconfirmed stop in `execution-admission` under the extension’s `globalStorage`. The block applies to every VS Code window and survives a VS Code restart. Specwright also blocks runs if records are unreadable, corrupt, incomplete, too large, or too numerous. It doesn’t assign a test outcome in those cases.

When a package runner starts an installed `playwright test` command, Specwright records the process tree before asking Playwright to stop. It waits up to five seconds for Playwright to acknowledge the request, clean up workers, fixtures, and browsers, and close the CLI.

If the command doesn’t support that request, the control channel fails, or cleanup takes too long, Specwright checks the process tree directly. It does this from the start for pre-run hooks, `bddgen`, and other commands. On Windows, a cleanup failure includes the exit code and a limited excerpt of the PowerShell or `taskkill` error.

Once Specwright confirms cleanup, you can start another run.

Use **Stop** in Testing to cancel a debug run. Stopping from the JavaScript
debugger toolbar before Playwright writes its report can leave an incomplete
run in Test Results.

**Windows.** Specwright checks recorded process identities against the live process table. Large trees may need several records. Specwright keeps the records together until every process has exited. If a write or removal left the group incomplete, follow the storage recovery steps below.

**macOS and Linux.** Specwright checks the original process group and descendants in separate groups. Workers can outlive a group leader. If a process detached and changed parents before Specwright recorded the tree, it may be impossible to link it to the command. Another process started by the same user during Stop can also look like a detached worker. When ownership is unclear, Specwright leaves the process alone and blocks the next run.

On your next attempt, Specwright clears the block if it can confirm that the recorded Windows processes or POSIX process group have exited. If it can’t read the process table, it logs the reason and keeps the block in place.

When Specwright cannot confirm a detached descendant has exited or lacks
identities that it can re-check, restart the computer and try again. A
verified new boot clears the block. If Specwright could not
record or verify the boot ID, use the storage recovery steps below after
restarting the computer.

Process groups and Windows processes without a creation time are scoped to
the current boot so a reused PID after a restart cannot match an old record.
If the boot cannot be identified, Specwright records a block that requires
storage recovery after restarting the computer. Legacy records that name no
checkable process or lack a boot scope for a weak identity are discarded with
a warning.

Windows inventory uses the built-in `powershell.exe` with explicit UTC creation
timestamps, so Windows PowerShell's DateTime JSON shape does not determine
whether a process can be identified. Each inventory query is limited to five
seconds, and each `taskkill` attempt to ten seconds.
Before each `taskkill`, the live root must match its captured PID and creation
time. When that identity cannot be verified, Specwright stops the root through
its owned process handle and blocks new runs because descendant cleanup could
not be confirmed. If the root has exited but a recorded child remains, the child
continues to block execution; a reused root PID is never killed.

For storage recovery, use **Developer: Open User Data Folder** and locate
`User/globalStorage/upscaled-dev.specwright`. Close every VS Code window,
move the following directories to a backup location, then reopen VS Code and
retry. Keep the backups for diagnosis.

- `execution-admission`
- `execution/legacy-direct/legacy-v1/execution-admission`

## A defect is missing or a Jira action is pending

See [Defects troubleshooting](defects.md#troubleshooting) for missing associations, unavailable evidence, **Tracking pending** and **Check Jira**. If Jira may have created the issue, verify the key before submitting another report.

## Xray reports that a project needs administrator attention

If Xray keeps reporting project health or reindex errors, ask an Xray or Jira administrator to check and repair the project before retrying.

Specwright schedules one background sync after a confirmed create or after adding tests to a Test Set or Test Plan, unless Xray says it added none. It also schedules a sync if a failed or uncertain create or add operation mentions reindexing. You can still see the provider’s warnings in diagnostics.

The sync only reads Xray data. It can’t reindex the project or repeat a write whose outcome is uncertain.

## Still blocked?

If you [open an issue](https://github.com/upscaled-dev/specwright/issues), include the details below. Remove secrets and anything you can’t share.

- VS Code version, Specwright version, operating system, and package manager.
- The exact command settings, with secrets removed.
- The relevant Test Output and Problems-panel message.
- A snapshot from **Specwright: Open Support Snapshot**, after reviewing the preview for anything that should not be shared. Choose **Copy Snapshot** only when you are ready to include that exact redacted JSON in the report.
- Whether the same command works from the package directory in a terminal.
- A minimal feature and step definition that reproduces the behaviour, when it
  is safe to share.

The [run guide](runs.md), [feature guide](features.md), and
[settings reference](settings.md) contain the detailed behaviour behind these
checks.
