<h1 align="center">Specwright</h1>

<p align="center"><strong>Write, run, and debug Playwright tests in VS Code.</strong></p>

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

Run a single example from a Gherkin table, trace a step to the API request it sends, or turn a failed test into a Jira issue. Specwright works with your existing `playwright-bdd` project. If you write [Playwright tests in TypeScript](#standard-playwright-tests), you can also explore them without Gherkin.

![Framework Map traces When I submit a payment through its step definition and the pay handler to POST /payments](images/framework-map-payment.gif)

*Framework Map · [Screenshot](images/framework-map-overview.png) · [Walkthrough](images/framework-map.gif) · [Guide](docs/framework-map.md#follow-a-scenario)*

## Quick start

[Install Specwright](https://marketplace.visualstudio.com/items?itemName=upscaled-dev.specwright) from the Marketplace or run `code --install-extension upscaled-dev.specwright`. VS Code declares `1.99.0` as the minimum version for this extension. See the [compatibility record](docs/compatibility.md) for the versions we test.

### Playwright BDD

1. Open a trusted Node.js project with `@playwright/test` and `playwright-bdd` installed. Check that your usual test command runs a `.feature` file.
2. In the Activity Bar, select **Testing** and expand a feature.
3. Choose **Run** or **Debug** beside a scenario or a row in an Examples table.

To see what a step does, open **Specwright BDD → Automation → Framework Map** and choose **Focus scenario or example**. If the list is empty, select **Load tests**. Pick a scenario, switch to **Gherkin → Code**, and select a step. Click the file and line number in the inspector to open its definition.

### Standard Playwright tests

**Explore the code offline.** In **Framework Map**, choose **Scan paths → Playwright Test** and enter a test folder or glob. [Follow a Playwright test](docs/framework-map.md#follow-a-playwright-test) to see where it uses a fixture, calls a page method, or sends an API request.

**Load tests in VS Code.** Open **Specwright BDD → Automation → Test Explorer** and click **Load Playwright tests** in the Testing toolbar. Review the folder and config before you confirm. Playwright runs your project code during collection. [Check the requirements for loading, running, and debugging TypeScript tests](docs/runs.md#load-standard-playwright-tests).

To try this with a sample project, [open the standard Playwright preview](docs/runs.md#preview-standard-playwright-from-this-repository).

### Monorepos

Use [Scan paths](docs/framework-map.md#scan-part-of-a-monorepo) to explore one app and its shared steps. To include features from several folders in both Testing and Framework Map, add their globs in [Settings](docs/settings.md#execution).

The [getting started guide](docs/getting-started.md) covers project setup, package managers, and monorepos.

## Guides and demos

| Guide | What to try |
| --- | --- |
| [Gherkin and steps](docs/features.md) | Open a feature file for completions and quick fixes. Browse TypeScript or JavaScript definitions in the [Step Definitions panel](images/bdd-steps.png). |
| [Defects and Jira](docs/defects.md) | Right-click a failed test in **Testing** and choose **Open Defects**. Review the [draft and evidence](images/defects-review.png), export it offline, or create or link a Jira Cloud bug. |
| [Test Insights](docs/test-insights.md) | Open **Quality → Test Insights** to compare run times and spot recurring failures. |

### Run a single example

![Run Example above line 17 runs only the Visa row](images/running_example.gif)

Choose **Run Example** above the Visa row on line 17 to run just that row. You can also [run a whole feature](images/running_feature_code_lens.gif). See [Run and debug tests](docs/runs.md) for more options.

### Group tests by tag or file

![The Group tests by menu reorganizes the test tree in VS Code Testing](images/views.gif)

Right-click a Specwright test in **Testing** and choose **Group tests by** to change the layout of the suite.

### Link a scenario to a story

![Story Explorer links Review a card payment to SHOP-142 after previewing the tags, then shows the linked scenario](images/story-link.gif)

In **Workspace → Story Explorer**, find and open a story. Choose **Link to story**, select a scenario, and review the proposed tags. Click **Save link** to update your local feature file. To load acceptance criteria, connect Jira Cloud. [Learn how story coverage works](docs/features.md#story-explorer-and-coverage).

### Experimental features

**[Impact Analysis](src/impact-analysis/README.md)**

![Impact Analysis compares the checked-out branch with main and shows only the Visa example selected for review](images/impact-analysis.gif)

Open **Automation → Impact Analysis** in a trusted local workspace. For branch reviews, use the Git repository root as the workspace folder. You can also search by requirement wording. Inspect the evidence and choose which examples to run. Suggestions can miss affected tests. Keep your full regression suite enabled.

**[Xray Cloud](docs/traceability.md)** · [Preview an Xray execution](images/publish-xray.png)

Open **Traceability** with Xray enabled to check coverage and publish selected results. You can report defects in Jira Cloud without Xray.

## Roadmap

Here’s what we’re considering next. See the [release notes](CHANGELOG.md) for what’s available today.

- **Test execution** · Group tests for a run, preview tag edits before changing feature files, and optionally create or update Xray Test Sets and Test Plans.
- **AI integration** · Let approved agents explain coverage, run selected examples, and draft defects from the evidence you review. Require confirmation before writing to Jira.
- **Standard Playwright** · Map more kinds of custom fixtures and hooks. [Current Playwright Test workflow](docs/framework-map.md#follow-a-playwright-test)

## Support

If tests are missing, check [Settings](docs/settings.md) and [Troubleshooting](docs/troubleshooting.md). Before you [report an issue](https://github.com/upscaled-dev/specwright/issues), run **Specwright: Open Support Snapshot**. Review the redacted diagnostics, then choose **Copy Snapshot** if you want to share them.

If you also use Cucumber (Gherkin) Full Support, automatic compatibility mode turns off overlapping step completions and unused-step diagnostics in Specwright. [Adjust compatibility settings](docs/settings.md#compatibility).

[Contributing](CONTRIBUTING.md) · [Development guide](docs/development.md) · [Buy me a coffee](https://buymeacoffee.com/upscaled.dev)

## Acknowledgments

- [playwright-bdd](https://vitalets.github.io/playwright-bdd/) provides the Gherkin runner on top of Playwright.
- [Behave Test Runner](https://github.com/upscaled-dev/behave-vsc-extension) provided Specwright's original Test Explorer, grouping, and CodeLens foundation.
- [Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete) is an independent VS Code extension for Gherkin authoring.
- [Gherkin](https://cucumber.io/docs/gherkin/) and the [VS Code Extension API](https://code.visualstudio.com/api) provide the language and platform.

## License

[MIT](LICENSE)
