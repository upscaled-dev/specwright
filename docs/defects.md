# Defects and Jira Cloud

After a test fails, open **Defects** to review a prepared bug report. You can keep it local, send it to Jira Cloud, or use an existing Jira issue to collect evidence from several testers. Xray is optional.

Under **Quality**, open **Defects** to review a failed case, its saved draft and evidence, or a tracked defect. On a narrow editor, filters and panels wrap without hiding those controls.

## Review a failed run

1. Right-click a failed scenario, Examples row or Playwright case in **Testing** and choose **Open Defects**. To browse runs, use the bug icon in the Testing or Traceability toolbar or **Specwright: Open Defects** in the Command Palette.
2. Select a run and a failure from **Run history**. Standard Playwright runs show the spec path relative to the workspace, with its line and column. Choose **All runs** to include passes and passes on retry. Older passes saved without a source show a short run ID. Search by run, scenario, Playwright project, environment, standard Playwright source or issue key, or narrow the date range. The failure list can also filter by local reporting status, such as **Draft** or **Linked**.
3. Check the failed step, error, summary and description. Each failed example and Playwright project has its own draft. New bug descriptions include an editable **Impact** example alongside the details from the failure. Replace it with your own details, or leave it unchanged to omit it from **Preview**, **Copy**, **Export**, and Jira.
4. Review **Evidence**. Select a filename to preview it where supported. Uncheck anything you want to leave out, or use **Add files**. Check screenshots, logs and error text for sensitive data.
5. Choose **Copy** for Markdown on the clipboard or **Export** to save `defect.md` and the checked files in a new folder. Both work offline. You can also [send the report to Jira](#send-a-report-to-jira).

![The Visa draft shows the checkout error from attempt 2. The screenshot and log are selected and error-context.md is unchecked.](../images/defects-review.png)

Defects uses the final attempt. In this run, Visa and Amex failed twice. Debit passed on retry, so it stays out of the failure list. Cancelled runs do not generate failure drafts. Specwright saves edits automatically in this workspace. If saving fails, keep the editor open and retry the action.

For a [standard Playwright case](runs.md#review-a-standard-playwright-result), **Open Defects** selects a failure when Defects and Test Insights agree on the case's latest saved run and its final failed or timed-out outcome, and Test Insights marks the run complete. The draft shows the project, repeat, final attempt and error. Click the source to open the declaration at its recorded line and column. Use the Defects toolbar button to browse saved runs and older drafts.

You can add attachments by hand. With team tracking enabled, **Create bug** shares the issue with the suite when you create it in a configured Jira project. After using **Link existing**, choose **Share with team** to add suite tracking. Team case matching and **Verify fix** use Gherkin scenarios.

### Customize the template

Choose **Edit template** to customize the Markdown description for this workspace. The Description and template editors have a compact formatting toolbar for headings, bold, italic, lists and code, so you can format selected text without typing Markdown. With no selection, a control inserts a selected placeholder to replace. Open **Preview template** to check its formatting before saving. Saving a blank template restores the default. A description you edited directly keeps your changes.

The description and template support headings, ordered and unordered lists, bold, italics, inline code, and fenced code blocks. Preview and Jira show the formatting. Raw HTML, links and images appear as text. **Copy** and **Export** retain the Markdown source.

![Edit defect template with placeholders for steps, expected and actual results, and run details](../images/defects-template.png)

````markdown
## Steps to reproduce
{{steps}}

## Expected
{{expected}}

## Actual
```text
{{actual}}
```

## Run details
{{context}}
````

`{{expected}}` uses the scenario's `Then` steps when available. You can also use `{{scenario}}`, `{{project}}` and `{{environment}}` individually. Here, `{{project}}` means the Playwright project. The **Project** field under **New bug** takes a Jira project key.

## Send a report to Jira

In a trusted workspace, choose **Connect Jira Cloud**. Enter the site host, such as `acme.atlassian.net`, and use saved Jira credentials or enter your Atlassian email and API token. Specwright stores credentials in VS Code Secret Storage. Jira requests use HTTPS and the account email and API token for Basic authentication. When loading more projects, Specwright keeps the configured Jira site and project search path. Keep tokens out of workspace settings.

Review the checked files **before** choosing a submit action. Creating or linking a bug can upload those files immediately. Clear every checkbox to send no evidence.

| Goal | Action | What changes |
| --- | --- | --- |
| Report a new problem | Choose **New bug**, enter the Jira project key and optionally a priority, then choose **Create bug**. | Jira receives the summary and description. Specwright saves the issue key, registers tracking for configured projects and uploads checked files once ready. |
| Use a known ticket | Choose **Link existing**, enter its key and submit. | Specwright verifies the issue, saves the association locally and sends checked files. The existing issue description stays intact. Use **Share with team** to add tracking labels separately. |
| Contribute to a suggested bug | Select a row under **Associated defects**. Check the key on the submit button, for example **Link failure to SHOP-305**, then click it. | Specwright links this failure to the selected issue, confirms its tracking labels and sends checked files. |
| Add evidence later | Open the linked failure, check the additional files and choose **Attach selected**. | Specwright skips files already confirmed or marked **Check Jira** for that report. |

### Recover an uncertain create

If Jira does not confirm a **Create bug** request, for example after a timeout, the failure is marked **Check Jira** and creating is locked to prevent a duplicate. Look for the bug on the original Jira site named in the recovery message and the release confirmation. Both show that site even if you have switched sites or disconnected.

- **Jira shows the bug.** Connect to the original site, choose **Link existing** and enter its key.
- **Jira shows no bug.** Choose **Release this failure…** and confirm with **I checked Jira**. The draft and evidence stay as they are, and you can choose **Create bug** again.

Specwright cannot see a bug that an unconfirmed create left in Jira. If you release the failure without checking, creating it again can add a duplicate with no warning, even with team tracking on.

You cannot release a failure while its create request is still running. Releasing never removes a created or linked issue.

## Enable team tracking

Use the same Jira site, suite ID and project list across checkouts. Set both values below in **Workspace** settings before running the tests. In a single-folder project, add them to `.vscode/settings.json`. In a multi-root workspace, put them inside the `settings` object of the shared `.code-workspace` file. User settings alone do not enable tracking.

```json
{
  "playwrightBddRunner.defects.suiteId": "checkout",
  "playwrightBddRunner.defects.projects": ["SHOP", "PAY"]
}
```

When both settings are valid, **Failed runs** and **Tracked defects** appear as tabs. Only issues in the configured Jira projects can be shared with this suite.

Give each scenario or outline a unique case ID with one `@SW_CASE_` tag directly above it. For an outline, add a `sw_example_id` column. Each ID in that column must be unique across the outline's Examples tables.

```gherkin
Feature: Checkout
  @SW_CASE_pay-card
  Scenario Outline: Pay with <card>
    When I pay with <card>
    Then I receive a receipt

    Examples:
      | card | sw_example_id |
      | Visa | visa          |
      | Amex | amex          |
```

Use 1 to 32 lowercase ASCII letters, digits or internal hyphens for each suite, case and example ID. Keep the IDs stable when you rename a scenario, move the file or reorder examples. The IDs appear in Jira labels, so use names that are safe to share.

For the Visa row, Specwright adds `sw-checkout`, `sw1.checkout.pay-card` and `sw1.checkout.pay-card.visa` while preserving unrelated labels. A later failure of the Amex row will not match the Visa issue. Each tester needs access to the relevant issues. Registering associations requires permission to edit **Labels**.

Specwright captures IDs during the run. If the ID was missing or ambiguous, use **Link existing**. IDs are captured only when every feature file in the workspace can be checked: up to 2,000 files, 256 KiB each and 24 MiB in total, with no symbolic links. When the current checkout does not meet this and Jira is connected, the notice under **Associated defects** names the file or limit. **Share with team** can register an older linked issue in the suite without an exact case match. Run the test again after adding IDs to capture them.

### When someone has already reported the bug

Select a failure to see matching open and resolved issues under **Associated defects**. Compare the key, summary, status and reporter. Specwright checks again when you choose **Create bug**. If a new match appears, it pauses creation and keeps your draft and evidence choices. Select that issue to contribute, or choose **Create bug** again for a separate problem.

The check is advisory. Jira search can lag, and an unavailable check can still allow creation. Coordinate ownership with your team. Specwright never automatically links, merges or closes issues.

## Follow a tracked issue

Open **Tracked defects** to search by key, summary or case and filter by Jira project, status or assignee. Long lists scroll independently. Selecting an issue brings its detail and actions into view. See its resolution, priority, associated cases and recent Jira activity. **Review failure** opens a matching local run when one is available. A teammate with a clean checkout can still see the Jira issue.

![The Visa issue is marked Fixed. Review failure opens the original run, and Jira activity shows the attachments and status change.](../images/defects-tracked.png)

- **Jira to VS Code.** Choose **Refresh** to pull changes. Check the last sync time. The list holds up to 200 issues. An incomplete refresh keeps previously confirmed entries where space permits.
- **VS Code to Jira.** Choose **Update status**, select an available transition and provide a resolution if prompted. Confirm the issue and action. Specwright checks the workflow again and reads back the result. If the issue changed during review, choose again. Use **Complete in Jira** for unsupported forms.

A passing rerun leaves the Jira status alone. Resolving a ticket leaves the recorded failure intact.

### Verify a fix

Open the Jira issue in **Tracked defects** and choose **Verify fix**. Specwright resolves the saved case tag and, for a scenario outline, the saved `sw_example_id` against the current checkout. If the issue has several saved cases, choose the one to run. Save your feature changes before starting and configure `playwrightBddRunner.bddgenCommand` so Specwright can generate the exact test for this run. If a saved ID is missing or duplicated, restore a unique mapping or report a failure from the intended case before trying again.

The issue detail compares the completed result with the local failure linked to this issue. It shows the original error, failed step and captured evidence files, and flags changes in the recorded Playwright project or environment. A teammate without the linked run can still verify the case and will see that the original local failure and evidence are unavailable. Files removed or replaced since capture are marked unavailable.

Use **Cancel verification** to stop the run. A cancelled, partial or unmatched run cannot establish a pass. If you decide to update Jira after reviewing the result, use **Update status** and confirm the transition.

## Keep or clean up runs

**Pin run** protects up to eight runs from automatic cleanup. Defects keeps up to 30 runs within its storage limit, removing older unedited runs first and protecting unresolved Jira actions. Use **Clean up run** for one run or **Manage runs** to select several. Check pending Jira actions before confirming removal.

If Defects cannot read a saved run, it keeps the record and counts it toward the storage limit. To discard only those records, choose **Manage runs** > **Clean up unreadable runs…** and confirm **Remove**. Check Jira first because unreadable records may contain drafts or pending actions.

Cleanup removes local drafts and review records. Test output files, published results and Jira issues remain in place. Pinning keeps the record only. Export evidence before rerunning if Playwright may replace the files.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| **Tracked defects** is missing | Check both [workspace settings](settings.md#defects). Connect to the same Jira site as your teammates. |
| A known bug is missing | Check the project list, Jira permissions and suite label. For an exact match, check the scenario tag and example ID captured by that run. Clear filters and refresh. |
| Actions are disabled for a saved tracked issue | Choose **Refresh** to confirm the issue with Jira. The saved issue stays visible until Jira returns an updated list. |
| The saved Jira issue ID is invalid | Open the saved issue in Jira to update it. The local association and evidence stay available in Defects. |
| **Tracking pending** | The issue already exists. Check that Jira allows editing Labels. **Retry tracking** retries labels only. Use **Attach selected** afterwards for pending files, or **Keep local association** to stop retrying tracking. |
| **Check Jira** or an uncertain result | Inspect the issue before retrying. For an uncertain create, see [Recover an uncertain create](#recover-an-uncertain-create). For an uncertain upload, check the filename in Jira. For a status change, review Jira activity before choosing **I checked Jira**. |
| Jira could not be reached, so nothing was created | The request never left your machine. Check your network or VPN connection, then choose **Create bug** again. If the connection drops after the request may have been sent, Specwright keeps the create locked as an [uncertain result](#recover-an-uncertain-create). |
| Jira refused the write because of rate limiting | Jira did not make the change. Wait for the time shown, if any, then retry. Specwright does not retry it for you. |
| A file is unavailable | A rerun may have removed or replaced it. Review the current file before adding it again. Defects accepts 16 files per failure, up to 5 MiB each and 25 MiB per export or upload batch. Jira may impose a smaller limit. |
| Jira is offline or access is denied | Continue editing or exporting locally. Offline, a saved list for the same account and scope can be restored for up to seven days. Jira changes are disabled until the connection recovers. Access denial clears cached issue details. |

**Disconnect Jira** clears the local tracking cache and the saved Jira email and token for the site. This also affects Jira actions in [Xray traceability](traceability.md) that use those credentials. The Xray client ID and secret remain saved.

## Connections

Open **Specwright: Open Connections** from the Command Palette, or expand **Connections** in the Settings panel. It reports whether Jira Cloud for Defects and Xray are unavailable, unconfigured, have credentials saved, failed a local test, or verified. Opening it only reads local state. Connecting and testing are explicit actions. Jira has no metadata sync. The editor shows the default Xray project and whether Sync uses an explicit project list or the automatic workspace scope. The last metadata sync is the last sync that produced data. It can include partial results. Disconnecting Jira Cloud clears only its Jira credentials. Disconnecting Xray clears both Xray and Jira credentials saved for that host.
