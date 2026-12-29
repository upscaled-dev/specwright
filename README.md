# Specwright

**BDD authoring, test execution, defect reporting, and traceability for `playwright-bdd` in VS Code.**

Write Gherkin scenarios, keep them connected to their step definitions, and run or debug the exact test you are editing. Specwright brings authoring and Playwright results together in VS Code.

[![Install on VS Code Marketplace](https://img.shields.io/badge/Install-VS%20Code%20Marketplace-blue?logo=visualstudiocode)](https://marketplace.visualstudio.com/items?itemName=upscaled-dev.specwright)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

![Run a whole feature with the Run Feature File CodeLens](images/running_feature_code_lens.gif)

## What you can do

### Write better feature files

Use built-in Gherkin highlighting, snippets, document outline, tag suggestions, and table formatting. Specwright can identify missing or ambiguous steps, validate Scenario Outline tables, and help create a matching step definition.

### Keep steps connected

Go from a Gherkin step to its TypeScript or JavaScript definition, inspect the matching pattern on hover, find every scenario that uses a definition, and spot unused definitions. Suggestions come from the step definitions in your workspace.

### Run and debug the right scenario

Discover features in the Testing view and run a feature, scenario, Scenario Outline, or individual Examples row. Use CodeLens or the Testing view to target an individual scenario or row; editor and Explorer context menus provide file-level actions. Results map back to the feature file as each scenario finishes, so a long run shows useful progress immediately.

Set breakpoints in `.feature` files or step definitions, then use VS Code's normal Debug action. Specwright generates the necessary specs, mirrors supported feature-file breakpoints, and removes the generated breakpoints when the session ends.

![Run one Scenario Outline row with the Run Example CodeLens](images/running_example.gif)

![Change how tests are grouped from the Testing view's Group tests by menu](images/views.gif)

### Manage a growing step library

The Steps panel groups definitions by keyword, highlights unmatched and unused steps, and provides one-click generation. It can also export shareable Markdown catalogs of steps or scenarios.

![Browse step definitions and their usage in the Steps panel](images/bdd-steps.png)

### Framework Map

Open **Specwright BDD → Automation → Framework Map** in a trusted local workspace. Pick a scenario or Examples row and choose **Gherkin → Code** to see its steps in order. Select a step to inspect its definition, then follow the handler to its source. The [Framework Map guide](docs/framework-map.md#follow-a-scenario) also shows how to find other tests that use the same code.

![Framework Map traces Review payment by Visa from a Gherkin step to its definition and handler](images/framework-map.gif)

### Review failures in Defects

Right-click a failed test in **Testing** and choose **Open Defects**, or use the bug icon in the Testing or Traceability toolbar to browse runs. **Specwright: Open Defects** is also available from the Command Palette. Specwright prepares a draft with the steps, expected result, final error and available evidence. Edit the template, check the screenshots and logs you want to include, then copy or export the report offline. Nothing is filed automatically.

Connect **Jira Cloud** to create a bug or link an existing issue. You can use Defects without Xray.

![Defects preview of a declined Visa payment with the failed step, checkout screenshot and log selected](images/defects-review.png)

#### Track defects with your team

With [team tracking enabled](docs/defects.md#enable-team-tracking), **Failed runs** shows bugs already associated with the selected scenario or example. If a teammate reports one while you are drafting, **Create bug** checks again and shows the new match without losing your edits. You can attach your evidence to that issue or report a separate problem.

Open **Tracked defects** to find issues after local run cleanup, check Jira activity, and update a status from VS Code. Use **Refresh** to see changes made in Jira.

### Link scenarios to stories

Open **Workspace > Story Explorer**, find a story by key and choose **Link to story** or **Link to acceptance criterion**. Select a scenario or Examples block, review the tags and choose **Save link**. The form saves the local feature file. It works without Xray.

With Jira Cloud connected, load criteria from the story or its subtasks. Start each text criterion with a stable ID such as `AC1:` or `AC-APPROVE:`. You can put a Given/When/Then block on the following lines. With Xray Cloud, the Coverage Board opens the same form and reuses current coverage links. See [Story Explorer and Coverage](docs/features.md#story-explorer-and-coverage).

### Impact analysis (experimental)

Open **Specwright BDD → Automation → Impact Analysis** at the root of a trusted local Git workspace. Choose **Checked-out branch**, enter the local branch name and a baseline such as `main`, then select **Review change**. Check which scenarios or Examples rows reach the changed code. In the demo, only **Review payment by Visa** is checked before opening **Review selection**.

![Impact Analysis compares a local branch against main and confirms Visa as the only selected test](images/impact-analysis.gif)

To search by requirement wording, choose **Requirement wording**, enter the text and select **Find tests**. Check the reason and source line for each suggestion. Choose **Review selection** to confirm your checked tests, then select **Run**. For wording results, **Compare suggestions** previews an alternative order at confirmation without changing your selection. See the [Impact Analysis guide](src/impact-analysis/README.md#review-a-committed-change-in-vs-code).

Suggestions can miss affected tests or include unrelated ones. Keep your full regression suite enabled.

### Connect scenarios to Xray Cloud

**Experimental.** The Traceability panel maps tagged scenarios to Xray Cloud tests, shows coverage in VS Code, and supports local-run publishing workflows. It can be evaluated with an existing Jira/Xray project, including a trial tenant when the account has the required permissions. No standalone sample project is required.

The Xray guide clearly identifies actions that only change your workspace, actions that read remote data, and actions that can create, update, attach, or publish remote Jira/Xray records.

![Traceability groups scenarios by feature file while the Coverage Board previews the mapped results for a new Xray execution](images/publish-xray.png)

## Quick start

1. Install Specwright from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=upscaled-dev.specwright).
2. Open a workspace already configured for [`playwright-bdd`](https://vitalets.github.io/playwright-bdd/) with one or more `.feature` files.
3. Open the **Testing** view. Specwright discovers scenarios when the view resolves, when you refresh, or when you start a run.
4. Choose **Run** or **Debug** for the feature, scenario, outline, or Examples row you need.

Specwright uses your existing `playwright-bdd` and Playwright configuration. If you use a monorepo, another package manager, or custom step paths, follow the [getting started guide](docs/getting-started.md).

## Common tasks

| If you want to… | Start here |
| --- | --- |
| Run, debug, filter, stop, or interpret a test | [Run and debug tests](docs/runs.md) |
| Report a failure or find a bug a teammate already filed | [Defects and Jira Cloud](docs/defects.md) |
| Review recorded runs, failure trends, and test timing | [Test Insights](docs/test-insights.md) |
| Follow a scenario to its code or find tests that share a method | [Framework Map](docs/framework-map.md) |
| Fix a missing or ambiguous step | [Author feature files](docs/features.md) |
| Find, insert, generate, or export steps | [Use the Steps panel](docs/features.md#steps-panel) |
| Configure a monorepo, package-manager command, or custom output directory | [Settings](docs/settings.md) |
| Connect tagged scenarios to Xray Cloud | [Xray traceability](docs/traceability.md) |
| Diagnose discovery, code generation, or result-mapping problems | [Troubleshooting](docs/troubleshooting.md) |

## Highlights

- Run, debug, cancel, and inspect results from the Testing view, CodeLens, file-level editor menus, or the Command Palette.
- Treat Scenario Outline rows as first-class tests.
- Navigate between Gherkin steps and real `Given`, `When`, and `Then` definitions.
- Get autocomplete, hover, references, usage counts, diagnostics, quick fixes, and typed stub generation.
- Format Gherkin data tables and promote literal values to reusable step parameters.
- Organize discovered tests by feature, tag, file, scenario type, or as a flat list.
- Export step and scenario catalogs as Markdown.
- Prepare a bug report offline or track it with your team in Jira Cloud.
- Use experimental Xray Cloud traceability from within VS Code.

## Compatibility and prerequisites

- VS Code declares `1.99.0` as its minimum host. CI tests that exact host and one pinned current target.
- A project configured for `playwright-bdd` and Playwright.
- TypeScript or JavaScript step-definition files.
- Single-folder, multi-root, and monorepo workspaces are supported when their step paths and working directories are configured correctly.

The [compatibility record](docs/compatibility.md) names the exact VS Code, Playwright, and legacy `playwright-bdd` versions represented by current evidence. Playwright JSON is a legacy compatibility boundary, not a provider protocol.

Specwright can coexist with [Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete). Overlapping authoring features default to an automatic compatibility mode to avoid duplicate suggestions and diagnostics. You can change that behavior in Settings.

Specwright writes diagnostics to a VS Code log output channel. Use **Developer: Set Log Level** to control its detail and **Specwright: Show Test Output** to open it. For a support report, run **Specwright: Open Support Snapshot**. It previews a redacted JSON snapshot first and copies it only when you choose **Copy Snapshot**.

## Documentation

- [Getting started](docs/getting-started.md)
- [Run and debug tests](docs/runs.md)
- [Author feature files and manage steps](docs/features.md)
- [Defects and Jira Cloud](docs/defects.md)
- [Xray traceability](docs/traceability.md)
- [Settings and workspace configuration](docs/settings.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Development](docs/development.md)
- [Release notes](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)

## Install from the command line

```bash
code --install-extension upscaled-dev.specwright
```

## Support

If Specwright saves you time, consider buying me a coffee.

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/upscaled.dev)

## Acknowledgments

Specwright stands on the work of projects and communities that make BDD development in VS Code possible.

### Test runner

[playwright-bdd](https://vitalets.github.io/playwright-bdd/) provides the Gherkin runner on top of Playwright that Specwright targets.

### Original extension foundation

[Behave Test Runner](https://github.com/upscaled-dev/behave-vsc-extension) is the upstream VS Code extension that Specwright was forked from. Its Test Explorer wiring, organization strategies, and CodeLens scaffolding provided the starting point.

### Gherkin ecosystem

[Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete) is an independent VS Code extension for Gherkin authoring. Specwright is designed to coexist with it; see the [compatibility settings](docs/settings.md#compatibility).

[Gherkin](https://cucumber.io/docs/gherkin/) and the [VS Code Extension API](https://code.visualstudio.com/api) provide the language and platform that make the extension possible.

## License

[MIT](LICENSE)
