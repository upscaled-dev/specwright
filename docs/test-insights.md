# Test Insights

After running your Playwright BDD tests with Specwright, open **Specwright > Quality > Test Insights** in the Activity Bar to see run history and build a report. You can also open **Specwright: Open Test Insights** from the Command Palette or the **Testing** view. Test Insights saves summaries from Specwright's run and debug commands in the current VS Code workspace.

For a failed case's draft, evidence or tracked Jira issue, open **Defects** under **Quality**.

## Build a report

Test Insights opens to the seven calendar days ending on the most recent recorded run. Choose **Latest day**, **Last 3 days**, or **Custom dates** to change the period. Both dates are included, in UTC.

A report covers up to 30 days and 50,000 results. If you hit the result limit, choose fewer days or select **View one run**. You can open, export or clean up one run even when a single day exceeds the limit. An export in that view includes every result from the selected run.

- Use the **Summary and trends**, **Frequent failures**, and **Selected run** links to move through the report with a keyboard. Open a run from either chart or from **Selected run**. Scroll within the chart or tab between runs if the labels are crowded.
- Under **Most frequent failures**, choose one of the five cases to see its latest failure. Search by case, context, source or known Jira issue key, or filter the selected run by result.
- Check coverage for days with recorded runs and for periods with partial, cancelled or unavailable results.
The case history shows up to 20 runs around the selected run. A dash means that run has no result for the case. In both tables, headings and the first column stay visible as you scroll, and long case names wrap. Changing a filter, page or selected run takes you to the top of the table.
Elapsed time includes the whole run and its setup. Individual durations come from the reporter. The failure rate counts final failures and timeouts among final executed results. Skipped, interrupted and unavailable cases appear separately. Use the configuration, project and environment to distinguish otherwise identical cases. A Jira issue key appears when Defects has a confirmed link for the same captured failure.

### Standard Playwright results

In **Testing**, click **Load Playwright tests**, confirm the folder and config, and run or debug one eligible case. Open **Test Insights** from the Testing toolbar. In **Selected run**, the case table or the failure ranking, use the relative spec path, line and column to tell apart cases with identical titles.

The saved result shows the project, repeat, attempt count and final outcome. A case that passes after a failure appears as **Passed on retry**. Test duration is unavailable for these runs.

History follows the case across line changes when its workspace, config, project, relative spec path, suite and test titles, repeat and environment match. Each verified run has the same run ID in Test Insights and Defects. For a final failure, go back to the case in **Testing** and choose **Open Defects**. See [Run and debug tests](runs.md#review-a-standard-playwright-result) for the full workflow.

## Export a report

Choose **Save HTML** to save an interactive report for the current period, including any history warning on the panel. Open the report in a browser to use it offline. To make a PDF, choose **Print / PDF** in the panel to save and open the HTML, then use **Print / PDF** in the browser and select its PDF destination.

The print layout summarizes the selected run and lists up to eight of its slowest cases. Dense charts keep every data point and show fewer run labels so the chart fits the page.

**CSV** exports every recorded result in the selected period, regardless of the selected run, case filters, or page. The report contains names, result status, project and environment labels, timing, attempts, and known Jira issue keys. Run summaries exclude logs, screenshots, attachments, and command lines.

## Custom reporters and runners

By default, Specwright uses its JSON reporter in place of the Playwright reporters you configured. To keep your reporters, enable `playwrightBddRunner.useConfigReporters` and add a bare `['json']` entry with no `outputFile` so Specwright can read the result file.

If you set `playwrightBddRunner.playwrightCommand` to a wrapper, have it forward arguments and environment variables to Playwright. When Specwright can read neither the JSON file nor Playwright JSON on stdout, live reporting may recover some results. The run is marked incomplete and reports a mapping failure.

### Scan report locations

1. Open **Specwright > Quality > Test Insights** and select **Report locations**.
2. In Settings, choose **Workspace** or a folder in a multi-root workspace. Under **Report Paths**, select **Add Item**, enter a workspace-relative path such as `reports/playwright.json` or a glob such as `test-results/reports/**/*.json`, and select **OK**.
3. Return to Test Insights. Specwright scans the selected paths when it starts or when you change them, then watches for new and updated reports in trusted local folders. Select **Scan reports** to check the configured paths again and see how many reports were imported, skipped or rejected.

Add each path or glob as a separate entry and use `/` between directories. The list starts empty. Each scan checks up to 100 files across up to 64 paths and globs. You can include `test-results` and `playwright-report` when they contain Playwright JSON. Narrow globs help avoid unrelated files.

If a report is still being written, let the next write trigger a scan or choose **Scan reports** again. Clear the list to stop watching the paths. Saved runs stay in history.

Automatic scans keep your selected run in view. If a date preset would move past that run, Test Insights keeps the current dates as a custom period. Exports become available after the refreshed report loads. If the refresh fails, select **Scan reports** or change the report period to retry.

Scanned reports use the **Imported** label and share duplicate detection with manual imports. A run captured by Specwright and a separately imported export of the same run can both appear in the history. If you delete an imported run from Test Insights, a later scan can import its report again while the file remains at a configured location.

## Import a Playwright report

For custom runners or CI, choose **Import Playwright Report…** in Test Insights and select one or more `.json` files. The adjacent **Import requirements** control summarizes the supported format, limits, and a sample. Specwright accepts the standard Playwright JSON reporter output, including reports from plain Playwright tests and reports produced without a `configFile`.

```sh
npx playwright test --reporter=json > report.json
```

Use a shell that redirects output as UTF-8, then select the generated `report.json` in the picker. The command replaces an existing file of that name. If your shell uses another encoding, configure Playwright’s JSON reporter to write `report.json` directly:

```ts
reporter: [['json', { outputFile: 'report.json' }]],
```

Each import file is limited to 16 MiB and 50,000 results. HTML, JUnit XML, and ZIP files are unsupported.

Imported runs retain the reporter's `stats.startTime` and `stats.duration`. They are labelled **Imported** in the panel, HTML report, and CSV. Runs captured through Specwright are labelled **Specwright**. Imports do not read files named by the report, attachments, screenshots, logs, or command lines, and they do not create Defects or Xray records.

Case history uses the relative layout of the config, reported root, and test source, the test location, the full suite and test titles in order, the project name, and the project environment. Checkouts with the same relative config and source layout share that history. Use distinct config paths or project names for unrelated suites that would otherwise share the same labels. Saved summaries use relative paths. Search with the config name, test title, source, or suite context. Long labels retain text from both ends, and whitespace at the start or end of a title is shown in the label.

A row marked **History unavailable** in **Recent pattern** still counts toward the run totals. To get comparable case history on later imports, use a named config in the reported root or above its `testDir`, keep test files inside the reported root, and give each project a distinct, non-empty name.

Set `repeatEach` to `1` for runs that should contribute to individual case history. The JSON reporter gives repeated results no stable per-result index. Earlier imports lack the information needed to match cases. Their rows and totals stay available, and later imports start a new case history.

The picker processes up to 100 local JSON files one at a time. Each file must be a non-empty, well-formed standard report with valid ISO run statistics, coherent counts, supported final statuses, at least one test result and no more than 100 levels of suite nesting. The raw report limit is 16 MiB, with up to 50,000 results. Serialized result rows have a separate 32 MiB limit before history metadata. The importer rejects reports that start or end more than five minutes in the future.

The import summary gives a count and a reason for each invalid, unsupported, duplicate, expired or capacity-limited file it skips. It recognizes an already imported report even after a restart, a rename or a change to JSON formatting.

Scans skip reports that may already exist as earlier imports. The scan notice gives the count. If you know a skipped file came from a distinct run, select it through **Import Playwright Report…**, then choose **Keep separate report**. Cancel the prompt to leave history as it is. Once kept separately, that report is recognized on later scans and imports.

## Manage local history

Set **Specwright: Test Insights › Retention Days** in **User Settings** using `playwrightBddRunner.testInsights.retentionDays`. The default is 30 days. Set it to zero to keep history until you delete it yourself. Automatic cleanup uses the age of the completed run and only reads your user-level setting.

Each workspace can keep up to 2,000 runs and 64 MiB of Test Insights history. Each run is limited to 50,000 results and 32 MiB of result data. If history fills up, make room before saving new summaries. Specwright warns once per session if it cannot capture a run and reports each import it cannot save. The Test Insights notice stays until a run is saved.

Existing runs follow your user retention setting. Test Insights reports imports older than that period as skipped and leaves existing history in place.

Use **Clean up history** to delete the selected run, runs before a UTC date, or **All recorded runs**. That option can also remove unreadable run files. Incomplete writes become eligible after one hour to allow other VS Code instances time to finish writing. Verify the run and file counts before confirming. Cleanup only applies to Test Insights history. Saved HTML, CSV and PDF files, Defects history, and Xray artifacts are stored separately.
