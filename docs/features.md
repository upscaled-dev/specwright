# Author feature files and manage steps

Specwright adds Gherkin authoring tools to `.feature` files and connects them to the `playwright-bdd` step definitions in your workspace. Most features work as you type and update when feature or step files change.

Default step discovery covers `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, and `.cjs` files equally under `features/steps`, `tests/steps`, and `steps`.

## Write feature files

### Syntax, outline, and snippets

Gherkin syntax highlighting is built in, so no second extension is required. The VS Code breadcrumb bar and Outline view recognise Features, Rules, Backgrounds, Scenarios, Scenario Outlines, and singular `Example:` scenarios.

Use these snippets in a `.feature` file:

| Prefix | Inserts |
| --- | --- |
| `feat` | A Feature with a user-story preamble and first scenario. |
| `scen` | A Scenario with Given, When, and Then steps. |
| `bg` | A Background block. |
| `outline` | A Scenario Outline with an Examples table. |
| `ex` | An Examples block. |
| `rule` | A Rule with an Example. |

### Complete tags and steps

Type `@` to suggest tags already used in feature files across the workspace. Type a step keyword such as `Given`, `When`, `Then`, `And`, `But`, or `*` to suggest matching step definitions from your configured step paths.

Step suggestions insert parameters as snippets so you can use `Tab` to fill them in. The feature supports plain-string, template-literal, regular-expression, and Cucumber-expression definitions.

### Format data tables

Run **Format Document** on a `.feature` file to align pipes in step data tables and Examples tables. Columns containing only numbers are right-aligned. Configure this with `playwrightBddRunner.enableTableFormatting`.

## Understand and fix diagnostics

### Missing steps

An unmatched Gherkin step receives a red diagnostic. Choose the lightbulb and select **Create Step Definition** to generate a typed stub for that step. You can also generate definitions for every missing step in the active feature file. The generated stub belongs in a configured step-definition path, so review its location before saving.

### Ambiguous steps

If a step matches more than one definition, Specwright shows a warning before the test can fail at runtime. The lightbulb provides a link to each conflicting definition.

### Scenario Outline validation

Specwright warns when a step references a placeholder that has no matching Examples column. It also marks an Examples column that no step uses. These checks make outline errors visible before a test run.

`playwrightBddRunner.enableStepDiagnostics` controls all three diagnostic types.

## Navigate and maintain step definitions

### Go to Definition and hover

Use `Cmd+Click` on macOS or `Ctrl+Click` on Windows and Linux to open the matching `Given`, `When`, or `Then` definition. Hover over a step to see its pattern and a link to the source file. If more than one definition matches, the hover lists every match.

### Find references and usage counts

From a step definition, use VS Code's **Find All References** to list matching Gherkin steps in the workspace. A `Used N times` CodeLens above a definition opens the same result. Both use `playwrightBddRunner.stepDefinitionPaths` for the workspace folder containing the definition. A file excluded by `playwrightBddRunner.stepDefinitionExcludePaths` has no usage count. `Unused` means Specwright indexed the definition and found no matching steps. Definitions with no matching feature steps receive an information diagnostic when unused-step diagnostics are enabled.

### Promote a literal to a parameter

Place the cursor on a hard-coded string, integer, or decimal in a Gherkin step and use the Code Action lightbulb. **Convert … to … parameter** edits the matching definition: the literal in its pattern becomes a Cucumber-expression parameter, and the handler gains an argument for the value:

| Literal | Parameter |
| --- | --- |
| `"Ada"` | `{string}` |
| `42` | `{int}` |
| `3.14` | `{float}` |

The feature file does not change. `I have 42 items` stays as written and still matches the definition, whose pattern becomes `I have {int} items`. Review the edited definition, use the new argument in the handler and save the file.

The new argument follows the fixtures argument, as in the step definitions Specwright generates. A handler that takes only captured values gets it in pattern order. When a literal repeats, put the cursor on the occurrence you want to convert.

In TypeScript, Specwright skips a conversion that would place the new required argument after an optional argument marked with `?`. A default value still allows a required argument to follow.

The action is not offered for a literal that is already a parameter, optional text or an alternative in the pattern, when the change would alter another captured value, directly after `$` in a template literal, or in a file that does not parse. It also needs an inline handler with a parenthesized parameter list and an argument for each earlier parameter in the pattern. A `function` with no parameters is left alone because Specwright cannot tell whether it receives fixtures. If the pattern uses a custom parameter type, check the edited definition: the type's own expression can capture different text at run time than Specwright expects.

## Generate step definitions

Choose **Specwright: Generate Missing Step Definitions** to scan the active feature file and create typed stubs for every unmatched step. You can add them to an existing step file or create a new one. Running the command again adds only steps that are still unmatched.

Parameter values are inferred where possible:

| Scenario text | Generated pattern |
| --- | --- |
| `I sign in as "Ada"` | `I sign in as {string}` |
| `I have 5 items` | `I have {int} items` |
| `the price is 3.14` | `the price is {float}` |

## Workspace overview

Choose **Workspace > Overview** in the Specwright sidebar or run **Specwright: Open Workspace Overview**. Overview reuses the tests discovered by Testing and starts discovery on demand if needed. It counts features with discovered scenarios, scenario declarations and individual example rows. An outline with 32 rows counts as one scenario and 32 examples. Select any count to open Testing.

**Framework health** updates as Step Definitions indexes files. If the index is unavailable, run **Specwright: Refresh Steps Panel**. This also works with the sidebar closed. **Browse Steps** is available when the Step Definitions panel is enabled.

**Latest Test Insights** lists up to three saved runs, including labelled Playwright imports. The pass rate identifies the source and time of the latest saved run and divides passes, including passes on retry, by passed and failed results. Skipped tests do not affect the rate. A fresh checkout, a cancelled or partial run, missing results and an all-skipped run have no pass rate. If a local capture fails, Overview labels previously saved results and hides the rate until the next successful local capture in this session.

Select the named failure to open its saved evidence in **Defects**. The most recent local failure can come from an earlier run. Opening Overview does not run tests or contact Jira or Xray.

## Search a Jira project

Run **Specwright: Search Jira Project** in a trusted workspace. The panel uses the Jira Cloud account saved in **Specwright: Open Connections**. Check the site, masked account and fields before downloading. Opening the panel makes no Jira request.

1. Enter the project key, such as `SHOP`, and the date range for the last issue update. The first date is included. The end date is excluded.
2. Match the time zone to your Jira profile. Choose **Download**. The read-only search uses issue summaries, descriptions, labels, components and update times.
3. Search the downloaded snapshot for an issue such as `SHOP-142`, a criterion such as `SHOP-142 AC1`, or words from a requirement. The panel distinguishes exact matches from text matches and shows the source wording. Pages contain up to 50 results. A wording match does not establish test coverage.

If a download fails, the notice names the cause and, for a problem with one record, the issue key. The Specwright log records the same failure kind and key. A scope that passes the [search index limits](../src/impact-analysis/README.md#search-an-offline-jira-project) stops early. Choose a shorter date range.

**Refresh downloaded scope** checks the same project and dates again. If the refresh fails or you cancel it, the last complete snapshot stays searchable and shows **Stale**. If you download a different scope with the same account, the previous snapshot keeps its original project and date range until the replacement succeeds. If the search worker stops, the panel clears the results. Choose **Refresh downloaded scope** to rebuild the index. Closing the panel, changing the saved connection or losing access clears the in-memory index. No project file is saved. To search a file you already have, use the [offline search command](../src/impact-analysis/README.md#search-an-offline-jira-project).

## Story Explorer and Coverage

Choose **Workspace > Story Explorer** or **Workspace > Coverage** in the Specwright sidebar. Both views also open from Overview. Search for a story key such as `SHOP-142` or a test name. An exact key opens a story even when no local test references it.

### Link from the form

1. Search **Story Explorer** for a key such as `SHOP-142` and open the story. You can start with a story that has no mapped tests.
2. Choose **Link to story** or **Link to acceptance criterion**. For a criterion, you can also start from a mapping gap in **Coverage**.
3. Search by scenario name or feature path and select a scenario or Examples block. A block link applies to all its rows. To give individual examples different coverage, put them in separate blocks.
4. For criteria, choose **Load Jira details** to read the saved Jira field and subtasks, then check one or more criteria. Without Jira you can reuse known local IDs or enter a stable ID such as `CARD`, `AC1` or `AC 1`. The form lists up to 200 local criteria and keeps the criterion you opened from Coverage selected.
5. Review the target and tags. **Save link** saves the local feature file and refreshes discovery. **Cancel** discards the form. If the feature changed, save it and reopen the form to review the new target.

The form adds missing tags and keeps existing mappings. It never creates Jira issues, changes Xray coverage or publishes a run. Run selection checkboxes control execution separately.

### Match your Jira title format

1. Open a story in **Story Explorer** and choose **Load Jira details**.
2. In **Jira title pattern**, choose **Scan & suggest** to infer a regular expression from the loaded field, or type your own. The expression matches a whole line and needs a named `title` capture. For lines such as `[AC07] Confirm the seat`, try `^\[AC(?<id>[0-9]+)\] (?<title>.+)$`.
3. Choose **Preview pattern** to check the actual Jira lines, captured titles, normalized IDs and skipped matches. For a title-only expression such as `^Scenario: (?<title>.+)$`, enter a unique stable ID in each match you want to link. Repeated titles need explicit unique IDs in Jira. Lookaround and backreferences are unsupported.
4. Choose **Apply pattern** to save the expression in this VS Code workspace for the displayed Jira site, project and field. Built-in criteria remain available. Open **Link to acceptance criterion** to use the new IDs. Title-only assignments are specific to the story and exact captured title. If the title changes, assign its stable ID again.

Suggestions for plain-text numbered lists leave the list number out of the ID. Assign a stable ID in the preview so renumbering the list keeps the same links.

Applying a different expression removes title-only assignments from the previous expression for that scope. Choose **Reset pattern** to remove the saved expression and its assignments and restore built-in parsing.

If the field and expression exceed the matching limit, narrow the expression or field and try again. After saving a pattern, another previously loaded story may prompt you to choose **Load Jira details** to apply it there.

### How the tags work

A requirement tag links a test to a story. Add a stable criterion ID when the test also verifies a specific acceptance criterion.

```gherkin
@REQ_SHOP-142 @AC_SHOP-142_CARD
Scenario: Authorize a card
  Given I pay with "Visa"
```

Start each Jira text criterion in a normal paragraph with a unique ID and short title, such as `AC1- Authorize a valid card`. On the next line, put the Given, When and Then steps in a Jira code block. Use Given for the starting situation, When for the action and Then for the expected result. Use And for related checks. A space before the hyphen is allowed. Existing numbered criteria can also use a colon. Named IDs use `AC-` followed by up to 48 letters, digits or underscores and a colon, as in `AC-CARD: Authorize a valid card`.

````text
AC1- Authorize a valid card

```gherkin
Given a customer has a valid card
When they pay for their order
Then the payment is approved
And the order is confirmed
```
````

For story `SHOP-142`, `AC1-`, `AC1 -`, `AC1:`, `AC 1:`, `AC01:`, `AC-1:` and `AC-01:` all use `@AC_SHOP-142_1`. If the intended tag suffix is the named code `AC1`, enter `AC-AC1` in the local ID field to add `@AC_SHOP-142_AC1`. The form and Coverage display the Jira spelling, and existing tags such as `@AC_SHOP-142_01` still map to the same criterion. Keep IDs stable when you reorder or reword the criteria. Duplicate IDs, including different spellings of the same number, are ignored. Built-in parsing skips criteria without an explicit ID. An ID with no text on its line is also skipped unless a Given, When or Then step follows `AC1:` or `AC1-`. The Jira notice lists the skipped IDs. Criteria in Jira task and decision lists can be linked, but their review status stays **Baseline unknown**.

If the loaded Jira text has no unique match for a criterion you already tagged, Specwright keeps listing its tests under **Local mapping, no unique match found in Jira** and counts these mappings in the Jira notice. They do not count as Jira criteria and cannot be chosen for new links.

- **Local only** shows explicit mappings from discovered tests. Coverage cannot identify criteria that have never been tagged until you load their definitions.
- **Jira Cloud** uses the saved Jira connection when you choose **Load Jira details**. Specwright reads the issue summary, subtasks and description. To read a custom text field instead, set `playwrightBddRunner.stories.criteriaField` to its ID, such as `customfield_12345`. If your criteria are Jira subtasks, set `playwrightBddRunner.stories.criterionType` to the exact type name (default `Acceptance Criterion`). Tag the test with the child key, such as `@REQ_SHOP-143`, then load the parent to see the mapping.
- **Xray Cloud** also uses [synced test links](traceability.md#tag-scenarios-in-your-feature-files) when a test such as `@TEST_SHOP-6` resolves uniquely and the same site's metadata is current and complete. A test linked only to the parent story supplies no evidence about individual criteria. Text IDs such as `AC-CARD` exist only in Specwright. For criterion coverage inside Xray, use Jira subtasks configured as requirements and link the Xray tests to them. Story Explorer does not import arbitrary Jira issue links.

Opening the views uses local data. Loading Jira details is read-only and keeps up to 50 stories in the open panel, with up to 200 criteria per story. Close the panel to clear these details. If Jira is unavailable, local tags remain usable.

If **Load Jira details** reports missing credentials or HTTP 401, open the Jira Cloud card under **Settings > Connections** in Specwright. Choose **Connect or update** to save credentials or **Test connection** to check the saved account. For HTTP 403, check whether that account can view the issue. For HTTP 404, check the site and issue key as well as account access.

**Jira story loaded. No explicit criteria matched.** means the story read succeeded. Check the field selected by `playwrightBddRunner.stories.criteriaField` for stable IDs such as `AC1: Title` or `AC-CARD: Title`. If you use subtasks, check the exact issue type name against `playwrightBddRunner.stories.criterionType`.

**Coverage** distinguishes a mapping gap from a mapped test with incomplete evidence. Open a criterion to see its tests. Choose individual examples and select **Run selected**. Selections persist across pages of 50 rows. Changing the search, criterion or story clears them. Select a source to open the exact feature line. A matching failure opens its saved evidence in [Defects](defects.md).

To return from Defects, reopen the view you came from using **Workspace > Story Explorer** or **Workspace > Coverage**. While the panel stays open, you return to the same story, criterion, search and page. Your selection stays in place while discovery, mappings and the Jira connection remain current. **Back** returns to the list. Opening the other view switches to its list.

After you load Jira details, Coverage reports current evidence for each criterion separately from the latest test result. Open the criterion and choose **Review link** beside the scenario or example you checked. The preview shows the Jira criterion, its parent story context and the saved scenario. Choose **Confirm review**, then select the same test and choose **Run selected**. Coverage counts a result after a complete matching run starts later than the review.

Reload Jira details to check for requirement changes. If the reload fails, previously loaded details and evidence are marked **Stale Jira details**. Reload successfully before confirming a review or saving a criterion link. If Jira denies access, Story Explorer clears the affected details and reviews and shows the local mappings. Review the criterion again when access returns. A changed criterion, its parent context and section headings, or a saved feature change can require a new review. A previous result can still appear for a named scenario at the same source line. An outline example's history applies only to the saved feature version that ran. Criteria without loaded Jira details show local test results.

Coverage requires a complete review preview. When the parent uses both headings and text criteria, Coverage keeps the subtask mappings and shows **Baseline unknown** for them. The story context, criterion and saved scenario each have an 8,000-character limit. The feature file has a 512 KiB and 8,000-line limit. If Coverage cannot show the complete preview, select the scenario source path to inspect the saved feature. Story Explorer remembers up to 500 reviews in the open panel. Closing the panel or changing the Jira connection or story settings clears them.

Results come from retained local runs and must match the saved feature version, scenario and example line. **No result** includes missing, skipped, cancelled, partial and outdated evidence. A cancelled or partial run with a known scope leaves results outside that scope available. After editing a feature, save and rerun the relevant examples. A local run does not publish results to Xray.

An outline run leaves results from separately mapped Examples blocks available. A batch that runs individual scenarios also keeps prior results for scenarios excluded during preflight.

If a run is too large to retain or the installed version of Specwright cannot read it, Story Explorer and Coverage stop using results from before that run. Rerun the affected examples to verify their coverage.

## Steps panel

Open **Step Definitions** in the **Specwright** container in the Activity Bar. The panel is useful when a project has more step definitions than are practical to manage file by file. Right-click a panel header to hide or show panels, or drag a header to reorder or move it with VS Code's other native views.

It provides:

- The **By keyword** group, with definitions grouped by `Given`, `When`, and `Then`, including usage counts and unused markers.
- Unmatched steps grouped by feature file.
- One-click generation for a single unmatched step or every missing step in a file.
- **Insert Step…**, which inserts a known step pattern into the active feature file as a snippet.
- **Export Steps** and **Export All Scenarios**, which write Markdown catalogs for sharing or review.

Set `playwrightBddRunner.enableStepsPanel` to `false` to hide the panel.

![Steps panel with definitions, usage counts, and unmatched steps](../images/bdd-steps.png)

### Export catalogs

Step catalogs include a summary, table of contents, linked sections, and an unused-step callout. Scenario catalogs can cover all features, a tag, or selected feature files, and include a browse-by-tag index. Set `playwrightBddRunner.collapseMarkdownExportSections` to start large exported sections collapsed.

## Use alongside Cucumber (Gherkin) Full Support

Specwright detects [Cucumber (Gherkin) Full Support](https://marketplace.visualstudio.com/items?itemName=alexkrechik.cucumberautocomplete) and, by default, steps aside for overlapping features such as autocomplete, hover, references, usage CodeLens, unused-step diagnostics, literal promotion, and table formatting.

Set the relevant compatibility-mode setting to:

- `auto` to avoid duplicates when the other extension is installed.
- `on` to keep both extensions active.
- `off` to disable the Specwright feature.

See [Settings](settings.md#compatibility) for the complete list.

## Xray traceability

The separate **Traceability** panel is for experimental Xray Cloud workflows, including tagged-scenario coverage, sync, the Coverage Board, and local-run publishing. See [Xray traceability](traceability.md) for setup and for a clear explanation of local, read-only, and remote-write actions.

## Next steps

- [Run and debug tests](runs.md)
- [Configure step discovery and authoring features](settings.md#authoring)
- [Troubleshoot missing, ambiguous, or unavailable step features](troubleshooting.md)
