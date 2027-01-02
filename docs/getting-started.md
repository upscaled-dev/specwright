# Get started

Open your existing `playwright-bdd` project in VS Code. Specwright uses the Playwright and `bddgen` commands installed in that project and keeps your `playwright.config.*` file in place.

If you write TypeScript tests without Gherkin, start with [Load standard Playwright tests](runs.md#load-standard-playwright-tests).

## Before your first run

Check that your project meets these requirements.

- A VS Code host listed in the [exact compatibility record](compatibility.md). The declared minimum is 1.99.0.
- A Node project with `@playwright/test` and `playwright-bdd` installed.
- At least one `.feature` file covered by your `playwright-bdd` configuration.
- Playwright browsers installed when your project requires them.

In a terminal, go to the package that contains the feature and its `playwright.config.*` file. Run your team’s usual test command, including a separate code generation step if you use one. If the command fails here, fix that first.

For targeted runs, keep `playwrightBddRunner.bddgenCommand` set. If another command generates fresh specs before each run, put that command in `playwrightBddRunner.preRunCommand` and leave `bddgenCommand` empty.

## Run one scenario

1. Select **Testing** in the Activity Bar. Look for the beaker icon.
2. Expand a feature. If the list is empty, choose **Discover scenarios**. You can also open a `.feature` file and run **Specwright: Discover Tests** from the Command Palette.
3. Choose **Run** beside a scenario or above it in the feature editor.
4. Check the result beside the scenario in **Testing**. Open **Test Results** for the output.

A feature can appear in Testing even if Playwright can’t run it. Specwright looks for files that match `playwrightBddRunner.testFilePattern` (default `**/*.feature`). On the first run, it also checks that the feature falls within the `features` scope in your `playwright-bdd` config.

To pause at a breakpoint, choose **Debug** beside the same scenario. Specwright maps feature-file breakpoints to the generated Playwright spec. VS Code’s JavaScript debugger handles breakpoints in step definitions. See [Debug with breakpoints](runs.md#debug-with-breakpoints) for details and limitations.

## Confirm that the workspace is healthy

- In **Testing**, expand the feature and look for its scenarios and any Scenario Outline example rows.
- Check that the result appears beside the scenario you ran.
- Open **Specwright: Show Test Output** to see the command and runner output.
- Cmd/Ctrl-click a Gherkin step to open its matching definition when the step
  file is in the configured discovery paths.

If one of these checks fails, start with [Troubleshooting](troubleshooting.md).

## Change only the settings your project needs

Open Settings with `Cmd+,` on macOS or `Ctrl+,` on Windows and Linux. Search for **Specwright**. You can also save workspace settings in `.vscode/settings.json`.

| Project setup | Start with |
| --- | --- |
| It uses pnpm, Yarn, or custom package scripts | `playwrightBddRunner.playwrightCommand` and `playwrightBddRunner.bddgenCommand` |
| Another command produces current generated specs before each targeted run | Put the generation command in `playwrightBddRunner.preRunCommand` and set `playwrightBddRunner.bddgenCommand` to `""` |
| Generated specs use a custom `outputDir` | `playwrightBddRunner.featuresGenDir` |
| Features are outside the default `**/*.feature` pattern | `playwrightBddRunner.testFilePattern` |
| Step definitions live outside the default step folders | `playwrightBddRunner.stepDefinitionPaths` |
| Generated or report files are being treated as step definitions | `playwrightBddRunner.stepDefinitionExcludePaths` |
| You need a command to run from one fixed package | `playwrightBddRunner.workingDirectory` |

The [settings reference](settings.md) describes every setting and its default.

## Package managers and monorepos

Specwright runs `npx bddgen` and `npx playwright test` by default. If you use another package manager, change both commands. For example, a pnpm workspace can use these settings.

```json
{
  "playwrightBddRunner.playwrightCommand": "pnpm exec playwright test",
  "playwrightBddRunner.bddgenCommand": "pnpm exec bddgen"
}
```

When you run a feature, scenario, or example row, Specwright starts at the feature file and looks up the directory tree for the nearest `playwright.config.*`. It runs your commands there so they can find the package’s own binaries.

**Run All Tests** starts in the first workspace folder unless you set `playwrightBddRunner.workingDirectory`. Relative paths start from that first folder. If your root script can’t run every package, set the working directory to the package or script location you need, or run a specific feature instead.

If each workspace folder has its own steps, set `stepDefinitionPaths` and `stepDefinitionExcludePaths` separately for each folder. See the [monorepo settings example](settings.md#use-pnpm-in-a-monorepo).

## Where to go next

- [Run and debug tests](runs.md) for targeting, Test Explorer, breakpoints,
  parallel runs, and test output.
- [Defects and Jira Cloud](defects.md) to review a failure, export evidence or track a bug with your team.
- [Author feature files and manage steps](features.md) for navigation,
  diagnostics, generated step stubs, the Steps panel, and exports.
- [Settings reference](settings.md) for commands, discovery, reporters, and
  compatibility settings.
- [Troubleshooting](troubleshooting.md) when discovery, code generation, or
  result mapping does not behave as expected.
