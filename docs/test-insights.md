# Test Insights

Run your Playwright BDD tests with Specwright, then select **Test Insights** in the **Quality** view in the Specwright Activity Bar. You can also choose **Specwright: Open Test Insights** from the Command Palette or the **Testing** view. Specwright records summaries of the results it receives from its run and debug commands in the current VS Code workspace.

Under **Quality**, open **Test Insights** for run history, filters, and report actions. Open **Defects** to review a failed case, its draft and evidence, or a tracked Jira issue.

## Build a report

Test Insights opens to the latest seven calendar days ending on the most recent recorded run. Use **Latest day**, **Last 3 days**, or **Custom dates** to change the window. Dates are UTC and both endpoints are included. Reports cover up to 30 days and 50,000 recorded results. If the period exceeds the result limit, choose a shorter period or use **View one run**. This lets you open, export, or clean up an individual run even when one day exceeds the limit. The selected run supplies all results in that export.

- Use the **Summary and trends**, **Frequent failures**, and **Selected run** links to move through a populated report with a keyboard. Use either chart or **Selected run** to see a run’s results. Scroll within the chart or tab between runs when the labels need more room. Elapsed time measures the whole run, including setup, while test durations come from the reporter. The failure rate includes final failures and timeouts among final executed results.
- Open one of the five cases in **Most frequent failures** to see its latest failure. Search by case, context, source or known Jira issue key, or filter the selected run by result. A dash in the case history means that run has no result for the case. For longer reports, the table shows up to 20 runs around the selected run. The first column and headings stay visible while you scroll either table. Long case names wrap in the first column, and changing a filter, page, or selected run returns the table to its top.
- Coverage shows the days with recorded runs and identifies periods with partial, cancelled, or unavailable results. Cases reported as skipped, interrupted, and unavailable appear separately. Configuration, project, and environment help distinguish otherwise identical cases. Jira issue keys appear when an existing Defects record confirms the association for the same captured failure.

### Standard Playwright results

In **Testing**, click **Load Playwright tests**, confirm the folder and config, and run or debug one eligible case. Open **Test Insights** from the Testing toolbar. **Selected run**, the case table and the failure ranking show the spec path relative to the workspace, with its line and column. Use the source to tell apart cases with identical titles. The saved result includes the project, repeat, attempt count and final outcome. A case that passes after a failure appears as **Passed on retry**. Test duration is unavailable for these runs.

History follows the case across line changes when its workspace, config, project, relative spec path, suite and test titles, repeat and environment match. Each verified run has the same run ID in Test Insights and Defects. For a final failure, go back to the case in **Testing** and choose **Open Defects**. See [Run and debug tests](runs.md#review-a-standard-playwright-result) for the full workflow.

## Export a report

**Save HTML** creates a standalone interactive report for the current period, including any history warning shown in the panel. Open it in a browser to browse it offline. **Print / PDF** saves the HTML and opens it for printing. Use **Print / PDF** in the browser and choose its PDF destination. The print layout summarizes the selected run and includes up to eight of its slowest cases. Dense charts keep all data points and show a sample of the run labels to fit the page.

**CSV** exports every recorded result in the selected period, regardless of the selected run, case filters, or page. The report contains names, result status, project and environment labels, timing, attempts, and known Jira issue keys. Run summaries exclude logs, screenshots, attachments, and command lines.

## Custom reporters and runners

Test Insights records the Playwright results received through Specwright's Run and Debug commands. By default, Specwright overrides configured Playwright reporters with its JSON reporter for result mapping. To keep configured reporters, enable `playwrightBddRunner.useConfigReporters` and include a bare `['json']` entry without `outputFile` so Specwright can read its JSON result file alongside custom reporters. A custom `playwrightBddRunner.playwrightCommand` wrapper must forward command-line arguments and environment variables to Playwright. When neither the JSON output file nor parseable Playwright JSON on stdout is available, live reporting may still recover partial results but marks the run incomplete and reports a mapping failure.

### Scan report locations

1. Open **Specwright > Quality > Test Insights** and select **Report locations**.
2. In Settings, choose **Workspace** or a folder in a multi-root workspace. Under **Report Paths**, select **Add Item**, enter a workspace-relative path such as `reports/playwright.json` or a glob such as `test-results/reports/**/*.json`, and select **OK**.
3. Return to Test Insights. Specwright scans the selected paths when it starts or when you change them, then watches for new and updated reports in trusted local folders. Select **Scan reports** to check the configured paths again and see how many reports were imported, skipped or rejected.

The list starts empty. Use separate entries for separate paths with `/` between directories. Each scan checks up to 100 files across up to 64 configured paths and globs. Scan folders can include `test-results` and `playwright-report` when they contain Playwright JSON. Use a narrow glob to avoid matching unrelated files. An incomplete file can be read after the next write or when you select **Scan reports** again. Clear the list to stop monitoring the paths. The saved runs remain in history.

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

When the **Recent pattern** column says **History unavailable**, the row still contributes to the run totals. To get comparable history, export from a named config in the reported root or above its `testDir`, keep test files inside the reported root, and give each Playwright project a distinct, non-empty name. Keep `repeatEach` at `1` for runs whose results should contribute to individual case history. The JSON reporter's repeated results lack a stable per-result index. Earlier imports also lack the provenance for case history. Their original rows and totals remain available, and later imports start a new case history.

The picker processes at most 100 local JSON files one at a time. Each file must be a non-empty, well-formed standard report with valid ISO run statistics, coherent counts, supported final statuses, at least one test result, no more than 50,000 results, and suite nesting of 100 levels or fewer. The raw report limit is 16 MiB. Serialized result rows are limited to 32 MiB before history metadata. Reports that start or end more than five minutes in the future are rejected. Invalid, unsupported, duplicate, expired, or capacity-limited files are skipped with per-file feedback and a batch count. A content fingerprint prevents importing the same report again after a restart, under a different file name, or after reformatting the JSON.

Scans skip reports that may already exist as earlier imports. The scan notice gives the count. If you know a skipped file came from a distinct run, select it through **Import Playwright Report…**, then choose **Keep separate report**. Cancel the prompt to leave history as it is. Once kept separately, that report is recognized on later scans and imports.

## Manage local history

Set **Specwright: Test Insights › Retention Days** in **User Settings** using `playwrightBddRunner.testInsights.retentionDays`. The default is 30 days. Set it to zero to keep history until you delete it yourself. Automatic cleanup uses the age of the completed run and only reads your user-level setting.

Each workspace can keep up to 2,000 runs and 64 MiB of Test Insights history. A single run can contribute up to 50,000 results and 32 MiB of result data. When it fills up, Specwright cannot save new summaries until there is room. Test runs that cannot be captured show one warning per session, and an import that cannot be saved always says so. The notice in Test Insights stays until a run is saved. Existing runs are retained according to your retention setting. Imports older than that user-only retention period are visibly skipped without changing existing history.

Use **Clean up history** to delete the selected run, runs before a UTC date, or **All recorded runs**. That option can also remove unreadable run files. Incomplete writes become eligible after one hour to allow other VS Code instances time to finish writing. Verify the run and file counts before confirming. Cleanup only applies to Test Insights history. Saved HTML, CSV and PDF files, Defects history, and Xray artifacts are stored separately.
