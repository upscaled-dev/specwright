<h1 align="center">Specwright</h1>

<p align="center"><strong>Write, run, and investigate Playwright BDD tests in VS Code.</strong></p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=upscaled-dev.specwright"><img src="https://img.shields.io/badge/Install-VS%20Code%20Marketplace-blue?logo=visualstudiocode" alt="Install from the VS Code Marketplace"></a>
  <a href="#license"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#guides-and-demos">Guides</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#support">Support</a>
</p>

Run one row of a Scenario Outline, follow a Gherkin step to the request it sends, and turn a failed run into a defect report. Specwright uses your existing `playwright-bdd` project.

![Framework Map traces When I submit a payment through its step definition and the pay handler to POST /payments](images/framework-map-payment.gif)

*Framework Map · [Screenshot](images/framework-map-overview.png) · [Walkthrough](images/framework-map.gif) · [Guide](docs/framework-map.md#follow-a-scenario)*

## Quick start

1. [Install Specwright](https://marketplace.visualstudio.com/items?itemName=upscaled-dev.specwright) or run `code --install-extension upscaled-dev.specwright`.
2. Open a trusted Node.js project configured for `@playwright/test` and `playwright-bdd`. Check that your usual test command runs a `.feature` file.
3. Select **Testing** in the Activity Bar. Expand a feature and choose **Run** or **Debug** beside a scenario or an Examples row.

To trace a step, open **Specwright BDD → Automation → Framework Map**. Choose **Focus scenario or example** and select **Load tests** if the list is empty. Select **Gherkin → Code**, then a step. Follow the file and line number in the inspector to open its source.

For standard Playwright, choose **Scan paths → Playwright Test**. Enter a test folder or glob to map direct test declarations, page methods and API requests in a live view. [Follow a Playwright test](docs/framework-map.md#follow-a-playwright-test)

To load standard Playwright TypeScript cases, open **Specwright BDD → Automation → Test Explorer** and click **Load Playwright tests** in the Testing toolbar. Confirm the folder and config in the dialog. [Load standard Playwright tests](docs/runs.md#load-standard-playwright-tests)

**Monorepos** · Open [Scan paths](docs/framework-map.md#scan-part-of-a-monorepo) to inspect one app with its shared step definitions. Configure several feature globs in [settings](docs/settings.md#execution) to keep Testing and the map in sync across workspace folders.

[Getting started](docs/getting-started.md) covers prerequisites, package managers, and monorepos. VS Code declares `1.99.0` as its minimum host. See the [compatibility record](docs/compatibility.md) for tested versions.

## Guides and demos

| Guide | What to try |
| --- | --- |
| [Gherkin and steps](docs/features.md) | Open a feature file for completions and quick fixes. Browse TypeScript or JavaScript definitions in the [Step Definitions panel](images/bdd-steps.png). |
| [Defects and Jira](docs/defects.md) | Right-click a failed test in **Testing** and choose **Open Defects**. Review the [draft and evidence](images/defects-review.png), export it offline, or create or link a Jira Cloud bug. |
| [Test Insights](docs/test-insights.md) | Open **Quality → Test Insights** to compare run times and spot recurring failures. |

### Run a single example

![Run Example above line 17 runs only the Visa row](images/running_example.gif)

Choose **Run Example** above the Visa row on line 17. [Run a whole feature](images/running_feature_code_lens.gif) · [Running and debugging guide](docs/runs.md)

### Group tests by tag or file

![The Group tests by menu reorganizes the test tree in VS Code Testing](images/views.gif)

Right-click a Specwright test in **Testing** and choose **Group tests by** to change the layout of the suite.

### Link a scenario to a story

![Story Explorer links Review a card payment to SHOP-142 after previewing the tags, then shows the linked scenario](images/story-link.gif)

In **Workspace → Story Explorer**, open a story, using search if needed. Choose **Link to story**, select a scenario, and review the proposed tags. **Save link** updates the local feature file. Connect Jira Cloud to load acceptance criteria. [Stories and coverage guide](docs/features.md#story-explorer-and-coverage)

### Experimental features

**[Impact Analysis](src/impact-analysis/README.md)**

![Impact Analysis compares the checked-out branch with main and shows only the Visa example selected for review](images/impact-analysis.gif)

Open **Automation → Impact Analysis** in a trusted local workspace. For branch reviews, use the Git repository root as the workspace folder. You can also search by requirement wording. Inspect the evidence and choose which examples to run. Suggestions can miss affected tests. Keep your full regression suite enabled.

**[Xray Cloud](docs/traceability.md)** · [Preview an Xray execution](images/publish-xray.png)

Open **Traceability** with Xray enabled to check coverage and publish selected results. You can report defects in Jira Cloud without Xray.

## Roadmap

These are proposed directions. The [release notes](CHANGELOG.md) describe what has shipped.

- **Test execution** · Group tests for a run, preview tag edits before changing feature files, and optionally create or update Xray Test Sets and Test Plans.
- **AI integration** · Let approved agents explain coverage, run selected examples, and draft defects from the evidence you review. Require confirmation before writing to Jira.
- **Standard Playwright** · Extend live mapping for Playwright Test to cover custom fixtures and hooks. [Current Playwright Test workflow](docs/framework-map.md#follow-a-playwright-test)

## Support

For setup or discovery issues, start with [Settings](docs/settings.md) or [Troubleshooting](docs/troubleshooting.md). If you report an issue, use **Specwright: Open Support Snapshot** to preview redacted diagnostics before you choose **Copy Snapshot**. [Report an issue](https://github.com/upscaled-dev/specwright/issues)

With Cucumber (Gherkin) Full Support installed, automatic compatibility mode turns off Specwright's overlapping step completions and unused-step diagnostics. [Compatibility settings](docs/settings.md#compatibility)

[Contributing](CONTRIBUTING.md) · [Development guide](docs/development.md) · [Buy me a coffee](https://buymeacoffee.com/upscaled.dev)

## Acknowledgments

- [playwright-bdd](https://vitalets.github.io/playwright-bdd/) provides the Gherkin runner on top of Playwright.
- [Behave Test Runner](https://github.com/upscaled-dev/behave-vsc-extension) provided Specwright's original Test Explorer, grouping, and CodeLens foundation.
- [Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete) is an independent VS Code extension for Gherkin authoring.
- [Gherkin](https://cucumber.io/docs/gherkin/) and the [VS Code Extension API](https://code.visualstudio.com/api) provide the language and platform.

## License

[MIT](LICENSE)
