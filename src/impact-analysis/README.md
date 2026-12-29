# Offline impact analysis

**Impact analysis is experimental.** Review the evidence for each suggestion. A test missing from the report can still be affected, so keep the full regression suite enabled.

Use this standalone TypeScript library or local command to review regression candidates. See the [source comparison rules](changes.md). The CLI does not run tests or contact Jira, a model or a hosted search service.

## Review requirement wording in VS Code

Open **Specwright BDD → Automation → Impact Analysis** in a trusted local Playwright BDD workspace. If you have multiple folders, choose one. Enter the requirement wording and select **Find tests**. Specwright scans the saved workspace files and uses the same [ranking engine](index.ts) as the CLI. Each suggestion shows the matching wording and source location. These matches do not establish coverage.

Check individual scenarios or Examples rows. You can filter by name or file and change pages without losing your selection. Changing the folder or requirement clears the previous results. Choose **Review selection** to check the list before running.

At confirmation, **Compare suggestions** previews the [experimental MMR order](#compare-suggestion-order-with-mmr) without changing your selection. Choose **Run** to send the confirmed rows to the Testing view's Run profile. If a selected row no longer matches the saved feature and current test tree, Specwright stops the whole selection. Save the file, refresh Testing and review the matches again.

## Review a committed change in VS Code

Open the local Git repository root as a trusted workspace folder using its canonical path. Check out the commit you want to review. Select **Specwright BDD → Automation → Impact Analysis**, choose the workspace folder if prompted, and choose a **Review source**.

- **Jira criterion** uses a committed local story mapping. Enter a criterion tag such as `@AC_SHOP-142_1`. The mapped scenario or Examples row must also have its story tag, such as `@REQ_SHOP-142` with the default prefix. Specwright uses the same local tag matching as Story Explorer. Add **Requirement wording for suggestions** to include optional wording candidates alongside committed evidence.
- **Checked-out branch** takes the short name of the local branch that is currently checked out.
- **Local pull request** takes a pull request number. The matching ref, such as `refs/pull/17/head`, must already exist locally and point to the checked-out commit.

Enter a local baseline in **Baseline commit, branch or tag** and select **Review change**. Use a full ref such as `refs/heads/main` when a short name matches more than one ref. Use the same baseline for all three entry points to compare the same pair of commits. Specwright uses local Git objects and shows the full **Base commit** and **Head commit** above the results. The Jira criterion route uses the repository's tags without contacting Jira.

Use **Open test** to open the scenario or exact Examples row. **Open changed source** opens a changed line inside the matched source on the recorded path. Changes to `.feature` files are reported at file level, so they have no changed-line link. For changes with no matching line in the checked-out source, the result shows the path and reports that the line is unavailable. Check the rows you want and choose **Review selection**, then confirm **Run**.

Open **Saved impact runs** and choose the retained run to see its state, checkout branch or detached HEAD, full commits, repository and graph proof, and exact test source lines and reasons. From **Specwright BDD → Workspace → Story Explorer**, open a story and choose **Saved impact runs**. The list shows retained runs for that story and any criterion selected in Story Explorer.

The live review and saved analysis group direct criterion links, inferred change paths, optional wording candidates and unresolved changes. A directly linked test stays in the direct group when it also has a change path. Only the direct links establish criterion mappings. The saved run marks each retained test as selected or unselected and reports its verified result from that run. **No result** means the run has no verified result for the row. In Story Explorer, a mapping gap means the criterion has no explicitly linked test.

The verified artifact retains each approved row once. The analysis can include up to 1,000 tests in total and 100 unresolved warnings within its 1 MiB impact data limit. The workspace run history can omit optional evidence to retain the run and its approvals. The saved view reports omitted evidence when available and shows the approved rows on earlier runs. These details stay available after reopening the workspace while the run is retained.

The reviewed graph must match the checked-out commit. Save and commit staged or working tree changes to the graph's source files before reviewing. Restore tracked feature and code files that are missing from the checkout. If the checkout, refs, graph or source files change before opening evidence or running selected tests, review the change again. **Requirement wording** remains available in **Review source** for reviews using the saved workspace files.

### Collect runtime observations

After **Review change**, check the exact tests you want to run. Turn on **Collect runtime observations**, enter an **Environment label** such as `local checkout`, then choose **Review selection** and confirm **Run**. Collection is off by default and the option resets when you review the selection.

Open **Saved impact runs**, choose the run and scroll to **Runtime observations**. The section lists each recorded project, example and retry attempt. If two projects share a name, their Playwright project IDs distinguish them. **Reached step locations** shows the source lines reported by Playwright for `test.step` and BDD steps. For BDD steps it shows the corresponding Gherkin line. **Assertion evidence** shows the committed call sites and reported outcomes for Playwright `expect` assertions. The run label describes the conditions you chose for the run. When a project declares an environment in Playwright metadata, its attempts show that environment.

An observed line belongs to a verified source file from the committed review. The collector stores locations and outcomes alongside the existing report. It omits step titles, assertion arguments, error text and test output from these observations. Unobserved paths and locations outside the reviewed sources are unknown. Observations do not measure code coverage.

The collector retains up to 128 attempts, 64 locations per attempt and 128 KiB of runtime data per run. Partial reports and limits can leave locations or attempts unknown. When the workspace history reaches its storage budget, runtime observations can be omitted while keeping the original run and approved rows.

### Benchmark the full suite

In a committed Impact Analysis review, enter a **Benchmark environment label** and choose **Benchmark full suite**. The confirmation shows the reviewed commit and the two full-suite runs. The first runs without observations. The second uses the same Playwright worker pool and collects runtime observations. Cancel at confirmation to leave Testing idle. Use **Review selection** to run individual checked tests.

The benchmark freezes every mapped row and up to ten additional wording suggestions before running the suite. It shows unexpected terminal failures in the untraced run and identifies which fell outside the shortlist. A ranked case below the cutoff is a suggested ranking miss. A case in the graph without a known impact link is a suggested missing map connection. Other failures stay unknown. Use the review control beside a miss to record your own classification, including **Missing coverage** when you have verified a missing regression check. These review choices live in the current panel.

To compare ranking with historical evidence, enter a workspace-relative path to a complete version 1 defect export such as `.specwright/defects.json`. The benchmark displays the export's site, project and suite. Confirmed defects with unique exact case and example matches can promote tests into the ten suggestion slots. The panel shows the additions, removals and measured ranking time. Missing history or no confirmed matches leaves the history measurement unavailable.

The panel shows elapsed milliseconds for both suite trials and their difference, including BDD generation and report collection. This is an observed difference for the pair. If outcomes differ between trials, the panel lists those cases. The benchmark requires the standard unfiltered Playwright and bddgen commands, one committed Playwright configuration at the checkout root and complete, equivalent reports. A canceled or incomplete run, a test that did not execute, a changed checkout or configuration, and a traced run with no verified observations leave comparison unavailable.

### Review team knowledge

In Impact Analysis, open **Team knowledge** and enter the project and domain, for example `SHOP` and `payments`. Enable **Use approved knowledge in this review** when searching requirement wording or reviewing a criterion for that project. This also collects wording uses in the open panel for later review. **Load approved knowledge** shows the scope's current glossary, business rules and versions.

Enter a **Term** and **Alternative**, such as `refund` and `void`, and choose **Review proposal**. Supporting and conflicting examples show their sources. The review can use scoped wording from the panel, named examples from saved criterion reruns, and confirmed defects from an explicitly entered workspace-relative version 1 JSON export. Add a private reviewer correction to record a distinction the examples miss. Choose **Equivalent**, **Related** or **Distinct** and confirm **Approve knowledge** after reviewing the examples. Only approved equivalence expands searches for that scope. Relationships within the glossary must agree across linked terms.

To approve a business rule, enter a short **Capability**, an exact **Criterion** such as `@AC_SHOP-142_1`, and the **Rule wording**. Choose **Review business rule** and confirm **Approve knowledge**. Review the new scoped JSON version in Git, for example `.specwright/impact-knowledge.SHOP.payments.v1.json`. The version contains approved glossary and rule data. Wording observations, defect evidence, rerun details and reviewer corrections stay in the panel or their original sources.

Choose **Rollback to version** or **Restore empty knowledge**, review the entries that would be removed and confirm **Rollback knowledge**. The restored glossary and rules become a new version. Existing versions stay available for Git review. If the shared files change during review, load the scope again before approving. After an approval or rollback, rerun any Impact Analysis review that used the previous version.

Impact Analysis loads the latest 64 consecutive versions in each scope and allows rollback to those earlier versions or the empty baseline. Keep newer versions consecutive when archiving older files. A version is limited to 128 KiB, and the shared directory scan stops at 4,096 entries. Review and archive older files in Git if the directory reaches that limit.

### Exchange runtime observations

Open **Saved impact runs** and choose a run with captured observations from a named branch. Enter an **Observation origin**, such as `melbourne`, and a new workspace-relative JSON file path. Choose **Export runtime observations**. The version 1 export records the origin, branch, full commit, graph, exact example, project, environment, invocation, repetition and attempt. It includes the observed relative source locations and assertion outcomes. It excludes workspace paths, step titles, assertion arguments and test output. Project names and other free-text observation labels must be free of path separators. The destination filesystem must support hard links for exclusive publishing. An existing destination file stays intact.

To review a received export, place the JSON file inside the workspace. Open **Runtime observation history**, enter the relative path and choose **Import observations**. The workspace keeps up to 16 immutable imports in private storage. Each file is limited to 160 KiB. Duplicate copies count once, including copies with reordered JSON fields. Contradictory versions of the same observation are quarantined together. The history shows each accepted observation and each conflicting variant with its origin, branch and revision. A different branch or revision has its own history. Imported observations remain unverified and separate from locally captured runs.

### Explore and export a capability

Open **Team knowledge**, choose a project and domain, and load its approved knowledge. Search the rules by capability, story or criterion and choose **Explore tests** on an approved rule. The review pins the capability, story, exact criterion, approved rule and checked-out commit. It uses the same committed criterion review and exact Testing route. Filter the cases, flip between pages and check individual examples before choosing **Review selection**. Your checked examples remain selected across pages and filters.

Use **Inspect path** on an example to see its known steps, definitions and implementations. Select a `file:line` button to check and open that exact source location. The path identifies missing or ambiguous step definitions and unresolved calls. Runtime evidence comes from saved local runs at the same checkout, branch, commit and graph for that exact example. The inspector separates reached step locations from assertion outcomes by attempt. Enter a UTC date range to restrict recorded runs. Dates include the whole selected day. An unobserved path stays unknown.

Choose **Preview offline map** to inspect the scope, text filter, dates, counts and completeness. The export contains all matching examples across pages and marks the checked ones. It also contains their bounded graph and runtime evidence. Enter a new workspace-relative JSON path and choose **Save offline map**. The names `graph.json` and `capabilities.json` and the approved knowledge versions in `.specwright` are reserved for workspace records. The version 1 export uses relative source paths and masks recognized credentials, absolute paths, query values and quoted step values. Arbitrary labels can still contain sensitive text. Check the file before sharing it. Limits or unresolved relationships appear in the preview or snapshot. The file is limited to 4 MiB.

Choose **Open offline map**, enter the workspace-relative JSON path and choose **Open read-only**. Its scope, filters, checkmarks, graph and attempt evidence are read-only. You can filter and inspect the saved examples. Return to an approved live rule to open source or run tests. If live source, approved knowledge, selection, dates or matching evidence changes after preview, preview the current state before exporting.

## Replay the example

From the repository root with the project dependencies installed, run the following commands.

```sh
npm exec --offline -- esbuild src/impact-analysis/cli.ts --bundle --platform=node --outfile=out/impact.cjs
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json
npm test -- src/impact-analysis
```

The [request](example/request.json) changes the body of `Checkout.submit`. Visa and Amex appear as mapped callers. The refund example appears separately because the glossary links “reimbursement” to “refund”. The typo “paymnts” finds “payments”. Biometric authentication has no match. [The checkout test](checkout.test.ts) rebuilds the [sample map](example/graph.json) from Gherkin and TypeScript and checks every line of the Visa path.

## Search both versions of a requirement

Save this as `wording.json` and run it against the [checkout map](example/graph.json).

```json
{
  "requirements": [
    { "id": "SHOP-142.1", "before": "I see a receipt", "after": "request a refund" }
  ]
}
```

```sh
node out/impact.cjs src/impact-analysis/example/graph.json wording.json
```

Supply one complete clause per side. Keep both keys and use `null` for the missing side when a clause is added or removed. The optional `linked` list applies to the requirement ID once. Other requirements in the same request can still use `{ "id": "...", "text": "..." }`.

The report shows Visa and Amex under `before` and Return an order under `after`. Both versions search the supplied map. Each result gives the requirement ID and side alongside the signals. The `phrase` signal lists the ordered terms, zero-based `tokenStart` within the matched title and a path ending at the matching node. Here the receipt phrase ends at `checkout.feature` line 4, and the refund phrase ends at line 10. These wording suggestions have `mapped: false`.

Each requirement reports the count of distinct explicit links and the number of scenarios and examples found across its supplied sides. `sides` reports text counts and statuses for `before` and `after` separately. When an index limit, comparison budget or overlong token prevents phrase lookup, a side with no text candidates shows `unavailable` and a `null` count. The report still counts candidates found through other text methods and reports the skipped work in `warnings`.

## Review an ordered workflow

Save this as `workflow.json` and run it against the [checkout map](example/graph.json).

```json
{
  "requirements": [{ "id": "checkout", "text": "pay with \"Visa\" -> see a receipt" }]
}
```

```sh
node out/impact.cjs src/impact-analysis/example/graph.json workflow.json
```

In `Order with Visa`, `workflow.requested` is 2 and `workflow.matches` lists action 1 at `checkout.feature` line 3 and action 2 at line 4. `Order with Amex` matches action 2 at line 4 and keeps its original text score. Read the file from `scenario.file`. Action positions and source lines are one-based.

Supply between 2 and 16 complete actions in `text` or in either `before` or `after`. Put whitespace on both sides of each ASCII `->`. Repeated actions such as `verify identity -> retry -> verify identity -> release funds` each need their own step. Matching considers only same-file Gherkin step nodes attached to a scenario or example already found by text retrieval. Supported steps can be skipped between actions. The longest common subsequence picks the earliest source lines, then the earliest requested positions. A full match earns the usual `1 / 61` order contribution. A partial match supplies evidence and keeps the text score. Use `comparison.withoutOrder` in [labelled replay](#compare-methods) to measure the contribution.

Actions use the [step-order wording rules](#how-the-ranking-works). Double-quoted values match exactly as written in the exported step label, where Framework Map collapses whitespace. Glossary matching applies outside quotes. A quoted arrow, blank action, operator, redaction or unsupported clause leaves the workflow evidence absent. The matcher skips common negations, compound or conditional actions and exception phrases such as `except`, `unless` and `subject to`. In a scenario, steps with unsupported labels, including `But` steps and truncated labels, break the alignment. Duplicate same-file step lines suppress evidence for that case. Review the cited steps to establish what they assert.

## Filter text suggestions with exact phrases

Save this as `constraints.json` and run `node out/impact.cjs src/impact-analysis/example/graph.json constraints.json`.

```json
{
  "requirements": [{ "id": "SHOP-142.1", "text": "receipt refund" }],
  "constraints": {
    "all": ["see a receipt"],
    "any": ["pay with visa", "pay with amex"],
    "none": ["request a refund"]
  }
}
```

Visa and Amex remain suggestions and the return is excluded. Supply at least one requirement and one nonempty group. All supplied groups must pass. Each `all` phrase must be present, at least one `any` phrase must be present, and every `none` phrase must be absent. The request accepts at most 16 phrases across the groups. Each phrase must contain 1 to 100 tokens, fit within 2,048 characters, and have no token longer than 64 characters.

Each phrase matches consecutive tokens within one title, ignoring case. Different phrases may match different titles that the same scenario or example reaches. Identifiers, operators and signed units keep their exact tokens. Lookup uses the [phrase rules](#how-the-ranking-works), including the same caller paths and exclusion of ambiguous step links. Synonyms and typo corrections can supply earlier ranking evidence.

`boolean.excluded` counts suggestions removed before paging while scores, order, explicit links and proven paths are retained. Requirement and side counts still describe the original text matches. Each retained suggestion has `constraintEvidence` with one location per `all` operand and the first matching `any` operand when supplied. `operand` and `tokenStart` are zero-based. The source line is one-based. In this example the receipt evidence points to `checkout.feature` line 4, and the card evidence points to line 3.

The constraints have their own 20 million estimated comparison budget and share the positional index with versioned phrase lookup. If an index or that budget prevents evaluation, the report keeps mapped rows, withholds text suggestions and shows `boolean.status: "unavailable"` with a warning. Reduce `pageSize` if an analysis page exceeds the 16 MiB report limit.

## Group similar scenario titles

Add `--group-wording` to an impact report. This example lengthens the two example titles in a temporary copy of the [checkout map](example/graph.json) so their shared payment wording forms a group.

```sh
example_dir=$(mktemp -d)
node - "$example_dir/graph.json" <<'JS'
const { writeFileSync } = require("node:fs");
const graph = require("./src/impact-analysis/example/graph.json");
for (const node of graph.nodes) {
  if (node.type === "Example") node.title = `Submit the checkout payment and save a receipt for ${node.title}`;
}
writeFileSync(process.argv[2], JSON.stringify(graph));
JS
node out/impact.cjs "$example_dir/graph.json" src/impact-analysis/example/request.json --group-wording
```

Visa and Amex keep their individual result rows and caller paths. Their `wordingGroup` gives the 1-based `leaderRank` across all pages, the group `size` and `similarity` to the leader. The first qualifying leader in rank order takes the match. Each title must match its leader directly. The CLI groups the full ranked list after any Boolean filters and before paging. Scores, mappings, order and source locations stay the same.

Similarity divides the number of shared adjacent token pairs by the number of distinct pairs in either title. A match requires 0.75 or higher and uses the same case folding and tokens as phrase lookup. Single-token titles require an exact token match. Empty titles and titles with an overlong token are skipped. The `wordingGroups` summary counts groups with at least two rows, Jaccard comparisons and skipped titles across the full list. Exact normalized title matches reuse the first occurrence's assignment.

The flag works with `--git BASE_COMMIT HEAD_COMMIT` when placed after the revisions. Replay, pilot and benchmark commands do not accept it. Grouping has a budget of 20 million work units and retains up to 500,000 tokens across distinct normalized titles. If grouping would exceed either limit or make the report exceed 16 MiB, the CLI keeps the primary report and warns that wording groups are unavailable. When the primary report fills the JSON budget, the warning goes to stderr.

## Compare suggestion order with MMR

Add `--compare-suggestions` to a normal impact report to try Maximal Marginal Relevance (MMR) on its additional text suggestions. This example gives the Visa and Amex cases identical wording in a temporary copy of the [checkout map](example/graph.json).

```sh
example_dir=$(mktemp -d)
node - "$example_dir" <<'JS'
const { writeFileSync } = require("node:fs");
const dir = process.argv[2];
const graph = require("./src/impact-analysis/example/graph.json");
for (const node of graph.nodes) {
  if (node.type === "Example") node.title = "Identify refund on card today";
  if (node.type === "Scenario") node.title = "Identify transfer to bank today";
}
writeFileSync(dir + "/graph.json", JSON.stringify(graph));
writeFileSync(dir + "/request.json", JSON.stringify({
  requirements: [{ id: "AC1", text: "identify" }], pageSize: 1,
}));
JS
node out/impact.cjs "$example_dir/graph.json" "$example_dir/request.json" --compare-suggestions
```

Page 1 still shows the Visa case at `checkout.feature:7`. In `suggestionComparison`, the baseline IDs end in `:7`, `:8`, and `:9` in that order. The trial picks `:7`, then the distinct title at `:9`, then the duplicate at `:8`. The duplicate shows `baselineRank: 2` and `maxSimilarity: 1`.

Both lists draw from all optional candidates after Boolean filters and before paging. Explicit links and mapped callers are excluded from both lists. The `limit` is 10 per list. `total` counts eligible candidates and `omitted` counts those beyond the cutoff in each list. Equal trial scores follow baseline order, including at the cutoff. For these bounded scores, differences up to four times JavaScript's `Number.EPSILON` count as rounding. The original report keeps its own scores, evidence, order and pages.

Each trial pick reports its ID, 1-based baseline rank, relevance divided by the highest eligible fused score, and the largest similarity to any previously picked title. The first pick has zero prior similarity. The trial maximizes `0.75 × relevance − 0.25 × maxSimilarity`. Similarity is Jaccard overlap on distinct adjacent phrase-token pairs. A single-token title matches only the same normalized single token. This measures wording overlap in the exported title. Check source and evidence to determine what each case covers.

Use the flag after `--git BASE_COMMIT HEAD_COMMIT` when supplying revisions. Use one optional report mode per command. Library callers can pass `"compare-suggestions"` as the fourth argument to `analyzeImpact` or call `rankImpact(...).compareSuggestions()`. The trial uses up to 500,000 title tokens and 20 million work units. If retrieval is unavailable, any eligible title has unusable wording, or a limit is reached, the report gives `suggestionComparison.status: "unavailable"` and a warning. Empty titles, titles with no letters or numbers, overlong tokens and labels marked as redacted or truncated make the trial unavailable. If the 16 MiB JSON limit leaves no room for the status and warning, the CLI writes the warning to stderr.

## Search an offline Jira project

Build the CLI as above. Use a project file that you are authorized to read. The following commands retrieve a specific rule and then search for wording.

```sh
node out/impact.cjs --search src/impact-analysis/example/project.json "SHOP-142 AC1"
node out/impact.cjs --search src/impact-analysis/example/project.json "receipt" 1
```

The first result identifies the payout rule in the [sample project](example/project.json). Source positions count UTF-16 code units, starting at zero and excluding the end. To recover the passage, use `description.slice(start, end)`. For Jira rich text, offsets refer to the text rendered by the Story Explorer paragraph reader. When the reader can recover only part of a description, search retains the readable text. Task and decision items read as list items, and a mention, emoji or status contributes its label, separated by a space from a word or label it touches. Expand titles and image captions are kept as lines of their own. A link, table, expand or image marks the description incomplete because part of it is not kept. The result carries `issue.descriptionIncomplete: true` and the panel shows “Description incomplete” on the row and counts the affected issues in its notice. A complete download means all pages arrived. Check the issue in Jira before relying on the wording. An unnumbered passage or a repeated criterion number stays searchable as context without an exact criterion link. An expand title or image caption that repeats a number from the text does not count as a repeat, so the criterion in the text keeps its link.

Use a key alone to browse its criteria. Use `id:10001` for a permanent issue ID. A criterion such as `AC 01` resolves to `AC-1`. The `exact` flags identify direct matches. The `matches` list names the fields and terms that led to a wording match. MiniSearch weights the criterion at 5, summary at 4, labels and components at 2, and other description text at 1. When a term is equally rare in both fields, a criterion match outranks a summary match at 5 to 4 however many issues have numbered criteria, and passage length does not affect the order. A word shaped like a key, such as `SHA-256`, is searched as text unless its prefix is the project key. These trial weights can suggest a passage for review. Only explicit links and reviewed tests can establish coverage.

A version 1 export declares the Jira Cloud site, project key, UTC capture time and completeness. Supply exactly one source.

- `issues` holds records with a permanent numeric ID as a string, issue key, summary and description. A null description is empty. A missing field stops the import. Optional fields are `updated`, `components` and `labels`. An empty `updated` means the source did not supply an issue revision.
- `pages` holds captured Jira search responses in order. Include `isLast: true` on the final page. Each nonfinal page needs a unique `nextPageToken`, and the final page must omit it. Record the token used to request each subsequent page as `requestToken`. Keep the file private. Only the selected fields are indexed.
- `csv` holds CSV text with the same column names as an issue record. Separate multiple labels or components with a vertical bar. For a complete CSV file directly, use `--search FILE QUERY --csv SITE PROJECT CAPTURED_AT [PAGE]`. Supply the capture time in UTC with milliseconds. Selecting this mode declares that the export is complete. A leading byte order mark and blank lines are ignored.

The CLI opens one file per run. It never signs in, retains an index or replaces a prior export. The input and output limits are each 16 MiB. The index accepts up to 10,000 issues, 50,000 criteria, 1,000,000 terms and 100,000 distinct terms. The first limit reached applies. Numbers, symbols and repeated words count as terms, and a compound such as `PayPal` counts as three. At 10,000 issues the term limit allows an average of 100 terms per issue. At 500 terms per issue it allows about 2,000 issues. Pages contain up to 50 results. Multi-term queries that would score over 100,000 field matches ask you to narrow your search. No result is a claim about permissions, scope outside the export or the latest state of Jira.

The [project session](project-session.ts) is a separate in-memory library for an authorized Jira connection. Inspect the scope before calling `refresh`. Supply the Jira profile time zone, such as `Australia/Melbourne`. Issue revisions must fall between the inclusive start date and exclusive end date in that zone. The capture time is taken before the first request. Interrupted refreshes leave the last complete snapshot marked stale. The download counts terms as each page arrives and stops at the first page that passes an index limit. A download allows up to 1,000 pages, with up to 25 issues per page. The pages share a 16 MiB byte allowance. A failed refresh rejects with a `ProjectFailure` whose `kind` names the cause. The log records that kind, the project and, when known, the issue key. Dispose the session before switching accounts or scopes. In VS Code, [Search Jira Project](../../docs/features.md#search-a-jira-project) keeps the index in a dedicated worker for the life of the panel. A mention of the signed-in email address in an issue is allowed. The refresh stops if a retained field, including the rendered description, contains the API token or encoded Basic credential. The host sends only validated issues to that worker. Library callers should await both `refresh()` and `search(query)`. No persistent index is created.

## Compare two versions of a requirement

Use two complete exports from the same project in chronological order. This command compares the first payout criterion in the [original](example/project.json) and [revised](example/project-after.json) exports.

```sh
node out/impact.cjs --compare src/impact-analysis/example/project.json src/impact-analysis/example/project-after.json SHOP-142 AC1
```

“Above USD 5,000” excludes USD 5,000.00. “At least USD 5,000” includes it. The result shows the exact phrases and an amount whose applicability changed. Add each span's `start` and `end` to that side's `wordingStart` for positions in the description.

For two rules in the [same export](example/conflict.json), run the following command.

```sh
node out/impact.cjs --check src/impact-analysis/example/conflict.json SHOP-142 AC1 AC2
```

These rules require and forbid the same review at USD 5,000.01. A change across revisions appears as a change in the wording or obligation. The conflict finding is reserved for rules in one snapshot and needs “must” or “shall” on both sides. When opposite rules overlap at another strength, such as “must” and “should not”, a question names the two, with an amount both rules cover when they have one, and the overlap stays unknown.

The [comparison](rule-comparison.ts) reads one sentence shape with a small vocabulary. It gives a definite answer only when it knows every word in both rules. Any other word produces a question, even when the meaning looks obvious to a person. The question names the first word it does not know in the first part it cannot read, such as the actor “underwriter”, or an unclear “may not”. If that part has no such word before a second rule in a sentence of its own, the question quotes that rule and asks to compare each one on its own. With no such word and no second rule, it quotes the whole part, or names the part alone when it holds no words. The exception is a guard or exemption directly before or after a word such as “must”. With no unknown word before it, the question names the word that starts it, such as “when” or “unless”. A passage without “must”, “shall”, “should” or “may” gets a question about the missing obligation.

- The actor is “the” and a known role, such as “the bank” or “the reviewer”.
- The obligation is “must”, “shall”, “should” or “may”, with an optional “not”. “May not” produces a question because it can forbid an action or describe a possibility.
- The action is a verb that handles one item at a time and a known item, such as “review payouts” or “flag the invoice”. The verbs are audit, decline, flag, inspect, refuse, reject and review.
- The scope, when present, is a known region or customer group, such as “in Europe” or “for new customers”.
- The condition, when present, is an amount after the action, an amount in a guard such as “if the amount is above GBP 19”, or a state such as “if the account is open”. A guard needs “is” before a verbal comparison. Symbols such as `>` can stand alone.

An amount may have one lower and one upper comparison joined by “and”, in either order. Write “review payouts at least USD 10 and below USD 20” or use a guard such as “if the payout amount is at least USD 10 and below USD 20”. Give the same currency with each amount. A guard may omit “is” when both comparisons use symbols, such as “if the payout amount >= USD 10 and < USD 20”. Empty ranges, mixed or missing currencies, and other compound conditions require review.

There is no setting for new words. To add one, edit its constant near the top of [rule-comparison.ts](rule-comparison.ts) and rebuild the command. The constants are `actors`, `itemVerbs`, `item`, `measure`, `states`, `regions` and `customerKinds`. The comments beside them say which words must stay out.

The verb decides what an amount means. In “review payouts above USD 5,000”, the amount selects the payouts to review. In “block deposits at least USD 100”, it could be how much to hold. Verbs such as approve, authorize, block, escalate, keep, refund and verify can set the amount, so they produce a question, even when the amount is in a guard. So do extra descriptions (“new payouts”, “manually review”), quantities (“certain payouts”), degrees (“slightly above”), passive rules (“payouts must be reviewed”) and actors without “the”.

Amounts are exact to the cent in USD, EUR, GBP, CAD and AUD. Two steps such as “verify identity before release funds” are compared for order only. Separate questions flag vague timing such as “respond quickly”, unresolved references and exemptions. A changed scope or uncertain identity needs confirmation. Review the original passages before deciding which tests to change.

A change in one direction returns a single `evidence.boundary`. Switching from “above GBP 19” to “below GBP 19” returns two examples in `evidence.boundaries`, one for each direction. In the USD 10 to USD 20 range above, changing “at least” to “above” and “below” to “at most” removes USD 10.00 and adds USD 20.00. The reported boundary spans quote both comparisons.

When the tool cannot interpret a changed passage, it shows the original wording on both sides and asks a question. If the summary, context or another criterion might limit the rule, `confirmation-required` includes the local changes with unknown overlap. For example, surrounding wording that puts payouts “out of scope” requires confirmation. An incomplete description prompts you to check the criteria in Jira. In both cases, questions can flag differences in wording and leave applicability open. An uncertain identity or a stale revision needs confirmation before comparison. Review passages longer than 8,192 characters in the original issue.

## Review defect history

Start with the [reviewed defect export](example/history.json). The last two arguments select a tracked case and its exact example.

```sh
node out/impact.cjs --history src/impact-analysis/example/history.json retry visa
node out/impact.cjs --history src/impact-analysis/example/history.json retry amex --query "Visa payment"
node out/impact.cjs --history src/impact-analysis/example/history.json
```

The Visa example has one confirmed bug. SHOP-211 and its duplicate SHOP-212 belong to the same group. The two failed attempts and the passing verification show their own revision, project and environment. A single run ID can have multiple attempts or projects. A passing run leaves the supplied resolution intact. The Amex example has no confirmed association. A wording clue can suggest an issue for inspection. It cannot establish recurrence or create a link.

The version 1 file covers one Jira site, project and tracked suite at a UTC capture time. Use only records approved for that scope and retention period. The CLI keeps no history after it exits. Remove private drafts, attachment content, logs and secrets from the source file before use. The [importer](defect-input.ts) selects reviewed fields and rejects exports, reports or runs marked private, restricted or draft.

- Each row needs a permanent numeric ID as text, issue key, title and classification. Use `confirmed`, `flaky`, `infrastructure` or `untriaged`. Include `duplicateOf` only for a confirmed link to another permanent ID in the same export. Use UTC timestamps for `reopened`.
- Use [team tracking](../../docs/defects.md#enable-team-tracking) labels in `caseLabels`. Jira records both a parent label and an example label for an outline. When one issue carries both, only the exact example is a reproducer. A duplicate that links the whole case keeps that link when another member of its group links an example. A run must name an exact linked identity. Optional fields retain the trigger, expected and actual results, versions, resolution, criterion tags, fixes and reviewed run details. Omission means the evidence was unavailable.
- Counts refer to the selected groups. The questions under `missingReproducers` cover the whole export, including SHOP-213. The optional `--query` searches titles and reported behavior across the export. It ignores common words such as “the” and “is”. When two or more words remain, a clue needs at least two of them. If the wording index reaches its limit, `wordingLimited` is true and exact associations remain available.

This workflow reads prepared evidence. It does not perform a rerun, infer a regression from a later failure or change Jira status.

## Run a blind pilot

Generate one form per graph and change. The form lists every scenario and example by file, line and ID. It includes the changed source paths, even for silent changes, and the source warning rule IDs. Keep the exact engine build, graph and request with the form. Use the same Git revisions and cutoff in both commands when you supply them.

```sh
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json \
  --pilot > checkout-pilot.json
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json \
  --pilot checkout-pilot.json
```

Between the commands, review the full population independently. Set each case's `relevant` to `true`, `false`, or `null` when you cannot tell or have yet to review it. Record eligible defects in `missingTests` or, with `--as-of`, in [`laterDefects`](#grade-defects-reported-after-a-cutoff). You can also record `reviewDurationMs` and add `warningJudgments` rows with `rule`, `file` and `actionable` using the [warning review rules](#review-warning-quality). Include silent changes when you judge that a warning was warranted.

Preserve every case, its order and identity, the review scope, and the fingerprint fields. Keep the `source` field when the form includes one. `snapshot` binds the graph and change inputs. `predictionFingerprint` also binds the selection order, comparison windows and warning outputs from the engine that prepared the form. The command rejects a form that no longer matches. A form and report each have a 16 MiB limit, and embedded review duration and warning judgments use the same 4 MiB observation limit as benchmarks.

Regenerate a pilot form if the engine changed any part of its prediction after you prepared it. The fingerprint covers suggestions, comparisons, evidence and warning text. These forms no longer match:

- Forms for versioned requirements prepared before the BM25F trial.
- Forms for a map whose nodes are not in file and line order, with or without `--as-of`. Tied cases now follow file, line and ID.
- Forms for a request that raises the title index limit warning, which now names the limit, or the warning about text that looks like a credential.
- Forms whose matches changed because names such as `CheckoutV2` now split into words, a typo that appears in a title now finds the more common spelling, or credential text is left out.
- Forms for a Git comparison that includes an unsupported file, even one that was deleted or only changed its executable bit. The error is `Expected a pilot form for the same graph, change and predictions.`

Complete the regenerated form before opening the rankings.

The second command reveals the benchmark, including the method comparisons, missed cases, unreviewed suggestions and false warnings. Replay timing includes pilot form validation and fingerprinting. Notifications remain disabled.

## Measure a historical change

Use the same graph and request for both commands. The first prints a blank review form as JSON. The second scores the [completed example](example/labels.json).

```sh
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json --replay
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json --replay src/impact-analysis/example/labels.json
```

1. Rebuild the full graph at the revision under review. Use only the requirements, known defects, glossary and links available when the change was made. Keep later failures and fixes out of the request. With Git, put `--git BASE HEAD` before `--replay` both times.
2. Save the blank form locally. Keep its `snapshot` fingerprint and any `source` field intact. The fingerprint binds the graph, change inputs, graph source identity when supplied, and any Git revisions, excluding page settings. Keep JSON field order and record the engine version separately. The fingerprint detects mismatched inputs. The evaluator cannot verify when those inputs became available. Generate the form again if an earlier build wrote it for a Git comparison that includes an unsupported file, even one that was deleted or only changed its executable bit. Such a form stops with `Expected review labels for the same graph and change.`
3. Review the full suite independently, including cases the engine missed. Put scenario or example IDs from the graph into `relevant` or `irrelevant`. Omit uncertain cases. Put unique defect IDs that lacked an existing regression test into `missingTests`. Keep each list within 50,000 entries and the file within 16 MiB. A defect ID may use up to 100 ASCII letters, digits, underscores, dots, colons or hyphens.
4. Run again with the completed form. Compare explicit links alone, all mapped callers including links, the first ten additional suggestions, and their combined shortlist. Each group reports precision among reviewed results and recall among all labelled relevant cases. An undefined ratio is `null`. The top-level `labels` reports `cases`, `relevant`, `irrelevant` and `unreviewed` for the full snapshot. Each group has a `missed` count and a `missedIds` list of the relevant cases outside that group, in the order supplied in `relevant`. The top-level `missedIds` repeats `shortlist.missedIds` for existing consumers. Replay results are independent of display paging. Defects without tests never enter those ratios.

In this example the payment change has two relevant callers. The refund suggestion adds one irrelevant case, dropping precision from 1 to 2/3 without improving recall. A synthetic defect without a test is counted separately. Inspect warnings before drawing conclusions from incomplete maps.

To evaluate several changes against one map in TypeScript, call `prepareImpactReplay(graph)` from [replay.ts](replay.ts). Call its `replay(request, labels?, revision?)` or `datedReplay(request, asOf, labels?, revision?)` method for each change. The session captures the map and builds its index once. Each call checks its own request, source proof, Git revisions and labels. Create a new session for a new map export.

### Compare methods

The labelled report's `comparison` uses one snapshot and the same labels for every method. Each text method adds reciprocal rank contributions across criteria and lists the first ten IDs and outcomes in rank order. Replay orders equal scores by file, line and node ID. The regular paged impact report uses graph order for equal scores. A replay window that splits a tied group includes `tie.size` for the whole group and `tie.taken` for the members shown. This applies to `suggestions` and to both the main and `additional` windows in `comparison`. `missed` counts all relevant cases outside the window and `missedIds` shows up to ten in label order. `comparison.links` and `comparison.changedPaths` each show up to ten IDs and report `omitted`, the count beyond that limit.

| Method | Evidence used |
| --- | --- |
| `links` | Explicit criterion links. |
| `changedPaths` | Caller paths from source changes or supplied changed node IDs. |
| `titles` | Direct BM25 hits on scenario and example titles, using the production title index statistics. |
| `bm25` | Direct query terms matched across graph node titles, propagated to scenarios and examples along caller paths. |
| `bm25f` | Trial field weights applied to case titles and the titles of reachable steps, definitions, handlers, methods and API requests. Available in labelled reports with versioned requirements. |
| `glossary` | Glossary expansions only, propagated along caller paths. |
| `trigram` | Typo corrections only, propagated along caller paths. |
| `graph` | PageRank from the production direct, glossary and typo seeds. |
| `withoutOrder` | The fused text ranking with the step-order bonus omitted. |
| `combined` | The fused text ranking including the step-order and any phrase bonuses. |
| `boolean` | The `combined` text ranking filtered by the supplied `constraints` before taking either window. |
| `phrase` | Exact phrase hits propagated along caller paths. Available for versioned requirements. |
| `withoutPhrase` | The fused text ranking with the phrase bonus omitted. Available for versioned requirements. |

Each text method also reports `additional`, its first ten after excluding all mapped tests. `additional.found` counts relevant suggestions beyond those mapped tests. `additional.results` identifies the relevant, irrelevant and unreviewed cases. Compare `withoutOrder` and `combined` to see which cases the bonus moves into or out of either window. The main report's `mapped` and `shortlist` still include every mapped caller.

With constraints, the main `suggestions` and `shortlist` use the filtered suggestions. In `comparison.boolean`, the first window includes only text-ranked cases that meet the constraints, and its `additional` window also excludes mapped tests. Compare it with the original `comparison.combined` windows on the same labels. A `status` of `unavailable` leaves the Boolean comparison unmeasured. Replay labels and blind pilot forms bind the supplied constraints even when a wording edit leaves the shortlist unchanged.

For versioned requirements, compare `withoutPhrase` with `combined` to measure the effect of the phrase bonus on the same labels. The `phrase` window shows what exact wording finds by itself. BM25 and PageRank use the same seeds with or without the phrase bonus.

Compare `bm25f` with `bm25` on those same labels, including the additional windows. The trial searches each supplied `before` and `after` side and any legacy `text` clauses in the same request. A legacy-only request has the original comparison methods. Normal analysis and the main shortlist use their existing ranking. The trial supplies text evidence for review.

Each `bm25f` result shows the criterion ID, the side when supplied, and matching fields with source files and lines. Each field shows its first matching source witness and up to four distinct terms present at that location. An example's `title` is its substituted scenario outline title. The reported line is the Examples row, and static words may come from the outline title. For the checkout wording above, the two payment examples have `before` evidence on `checkout.feature` line 4. The return case has `after` evidence on line 10.

A request with only code changes has empty text windows. A title index limit warning means the original text methods were unavailable. Omit those windows from comparisons of recall. BM25F uses its own index and may still return results. A typo budget warning means the named criterion contributes no typo evidence. Methods with available inputs can also return empty windows when they find no match. In the checkout example, `changedPaths`, `bm25` and `trigram` each find Visa and Amex. `titles` misses both because their titles omit the query terms. Only the irrelevant refund appears in `glossary.additional`.

### Grade defects reported after a cutoff

Put `--as-of` before `--replay`, `--benchmark` or `--pilot`. Use UTC with milliseconds, in the form `YYYY-MM-DDTHH:mm:ss.sssZ`. With Git, place `--git BASE HEAD` first. Both commits must have a stored committer timestamp at or before the cutoff. Export the map at `HEAD` and run `node out/impact.cjs --bind-graph graph.json REPOSITORY_ID HEAD > bound.json`. Use the full head commit ID in both commands and pass `bound.json` to each dated Git evaluation.

```sh
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json \
  --as-of 2026-12-01T12:00:00.000Z --replay
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json \
  --as-of 2026-12-01T12:00:00.000Z --replay src/impact-analysis/example/later-defect-labels.json
```

Generate the blank form at the cutoff before reviewing later defects. Its fingerprint includes the cutoff, the graph and change inputs, both Git revisions when supplied, and the ordered IDs of all mapped tests and the first ten additional suggestions. The fingerprint excludes display paging and labels. Keep the snapshot and `asOf` fields intact when completing the form. If an engine update changes the frozen order or membership, generate a new dated form for the same inputs.

In a dated form, use `laterDefects` in place of `missingTests`. For each defect supply a unique `id`, its canonical UTC `reportedAt` strictly after the cutoff, and `reproducers` with distinct scenario or example IDs from the original graph. Use `[]` if you confirmed there was no historical reproducer and `null` if reproducer coverage is unknown. Each defect ID follows the same character and length limits as an undated missing-test ID. The limits are 50,000 defect records and 50,000 total reproducer references. A reproducer also labelled irrelevant causes an error. Defect descriptions and other extra fields are rejected.

The report's `laterDefects.results` lists each defect once with a `status`. A defect is `mapped` if any historical reproducer was mapped. Otherwise it is `suggested` if a reproducer ranked above the cutoff tie or appeared in a window without a split. A defect is `tied` if its best reproducible case was in the split group, including members outside the ten displayed suggestions. `missed` means every known reproducer fell below the cutoff. The `missing-test` and `unknown` statuses describe a confirmed gap and unavailable information. Aggregate counts show those outcomes. Case precision and recall still use the separately supplied `relevant` and `irrelevant` lists. In the checkout example, Visa covers one later defect, one lacked a historical test, and one has unknown coverage. [Completed dated form](example/later-defect-labels.json)

Verify from your own records that the graph, requirements, glossary, and links reflect what was available at the cutoff. Git dates are stored committer metadata. The evaluator uses the supplied dates and inputs offline. Later defects enter the grading step after selection is frozen.

### Benchmark a labelled replay

Use `--benchmark labels.json` in place of `--replay labels.json` to add measurements to the same report. With Git, put `--git BASE HEAD` before `--benchmark` and use labels from that Git snapshot. Run each measurement in a fresh Node process. The following commands save three runs of the checkout example in the current directory.

```sh
for trial in 1 2 3; do
  node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/request.json \
    --benchmark src/impact-analysis/example/labels.json > "checkout-benchmark-$trial.json"
done
```

- `benchmark.nodes`, `edges` and `cases` count graph nodes, edges and scenario or example rows. `nodeVersion`, `platform` and `arch` describe the Node process.
- `replayMs` measures elapsed milliseconds with `performance.now()` from the start of replay through construction of its report. This includes graph and request validation, source comparison, ranking, fingerprinting, label validation and scoring. Input reads and JSON parsing, Git object reads, optional observation validation, report serialization and stdout are outside the interval.
- `peakRssKiB` is the Node process's peak resident memory in KiB from startup through the end of replay. It includes input loading and other memory used by that Node process. Child Git processes, report serialization and stdout are outside the sample.
- `unresolvedChangedFiles` counts each source file with at least one source comparison warning once, including a file whose change was partly mapped. The report's `unresolved` still counts missing or ambiguous step definitions across the graph.

Append an optional observations JSON file after the label path. Supply the replay `snapshot` and at least one of `reviewDurationMs`, `falseChangeWarnings` and `warningReview`. Record the human review duration as a finite nonnegative number of milliseconds. The legacy `falseChangeWarnings` list accepts unique, exact source warning messages that a reviewer judged false. The benchmark reports its size as `falseChangeWarningCount`. Omitted duration and legacy warning counts appear as `null`. A recorded duration of `0` or an empty legacy warning list appears as numeric zero. The file is limited to 4 MiB. A stale snapshot, an unknown field, an invalid value or a warning outside the source comparison causes an error.

### Review warning quality

`benchmark.warningQuality` lists the source-comparison rules and identifies emitted warnings by rule and file. It always reports `notifications: "disabled"`. No thresholds are set until supplied in the observation file. The same format works for dated and undated replay, including Git input.

Add `warningReview.judgments` with one row per reviewed rule and changed file. Each row contains `rule`, `file` and `actionable`. Use `true` when the change warranted a warning, `false` when it did not, and `null` when you could not tell. Review silent changes too. A `true` judgment without an emitted warning becomes a miss and the file appears in `missedFiles`. `unknownFiles` includes every explicitly unknown judgment, including silent changes. Leave a pair out if it has not been reviewed. Use paths whose source contents differ between the before and after versions. Identical source pairs and Git changes that only flip the executable bit are outside the review scope. Supply either a per-rule review or the legacy `falseChangeWarnings` list.

Per-rule `actionable`, `falseWarnings`, `unknown` and `unreviewed` count emitted warnings. `actionableFraction` is actionable divided by actionable plus false warnings. It is `null` until at least one emitted warning is judged actionable or false. A count of zero describes only the evidence supplied. Missing judgments cannot establish a false-positive rate or rule out misses.

To record criteria for a rule, add one row under `warningReview.thresholds` with its `rule`, a `minActionableFraction` between zero and one, and a nonnegative integer `maxMissed`. `thresholds` is `null` when omitted. `meetsObservedThresholds` is false when misses already exceed the maximum. Otherwise it compares the measured fraction to the minimum, or remains `null` when the fraction or criteria are unavailable. These criteria describe the reviewed sample and cannot enable notifications.

| Rule | Source comparison warning |
| --- | --- |
| `file-removed` | A file was removed. |
| `unsupported-file` | An added or edited file has an unsupported extension or, in Git mode, is a symbolic link or submodule. |
| `parse-before`, `parse-after` | Source failed to parse before or after the edit. |
| `code-removed` | A code region was removed. |
| `registration-tags-changed` | Step or hook registration tags changed. |
| `ambiguous-node`, `unmapped-source` | A change had ambiguous or missing graph attribution. |
| `used-through-this` | A mapped method changed and its class also uses it through `this`. Callers of the methods using it may be missing. |
| `path-basis` | No changed path matches the map, but a changed file matches a mapped file under a different root folder. |
| `comparison-failed` | Source structure comparison failed. |

```sh
node out/impact.cjs src/impact-analysis/example/graph.json src/impact-analysis/example/warning-request.json \
  --benchmark src/impact-analysis/example/warning-labels.json src/impact-analysis/example/warning-observations.json
```

The synthetic review records one actionable and one false `unsupported-file` warning, so its fraction is 0.5. The `parse-before` rule meets its recorded criteria. The `unmapped-source` rule misses a labelled change in `checkout.ts`. All notifications remain disabled. [Example warning observations](example/warning-observations.json)

## Analyze your own change

1. Export **Full JSON** from a refreshed [Framework Map](../../docs/framework-map.md) for the after revision. Use a single folder. You can use a plain export for text or source changes. If you supply node IDs, [bind the export first](#bind-explicit-node-ids-to-an-export).
2. Prepare a JSON request. Supply one or more of `requirements`, `changedNodeIds` and `changes`. A requirement has a unique ID, text and optional `linked` array of scenario or example IDs. Use separate records for individual criteria. A story link alone cannot establish a criterion link. Use `changedNodeIds` for known methods, API calls or other graph nodes you reviewed. Source pairs use the exact relative paths in the map. Git mode adds `"unread": true` to a changed entry it does not read because of its type or extension. Its `before` and `after` then hold full Git object IDs, or `null` for an absent version, in place of source text. Leave `unread` out of source pairs you write yourself, because the engine does not compare such an entry.
3. Run `node out/impact.cjs graph.json request.json`. Read the JSON on stdout. Invalid inputs fail with a nonzero exit code. Inspect warnings before interpreting an empty result. Adjust the one-based `page` and `pageSize` fields to review the whole set. The default is 50 per page and the maximum is 100.
4. For two local commits, run `node out/impact.cjs graph.json request.json --git BASE HEAD` from the trusted repository containing the commits. Substitute full lowercase commit IDs. With a bound export, its source revision must equal `HEAD`. Use `{}` for a code-only request. Omit `changes` in Git mode. Git needs support for `--no-lazy-fetch`. The adapter reads local objects with no checkout, rename detection, remote fetch, external diff or text conversion. Paths are relative to the repository root. A renamed file appears as a removal and an addition. Unsupported files, symbolic links and submodules stay unread. A warning names each one that was added, edited or removed. Some paths [stop the comparison](#review-boundaries) instead. The report records the two requested revisions. Identical trees produce an empty source comparison, equivalent to supplying `"changes": []` explicitly.
5. To use the engine directly, import `analyzeImpact(graph, request)` from [index.ts](index.ts). It is synchronous, in memory and independent of Git and VS Code. Run it outside the editor event loop. No editor command or UI is installed.

### Review static import cycles

Add `--review-imports` to a normal impact analysis to compare local module cycles in the supplied source pairs. Include unchanged files as context by giving them the same `before` and `after` text. Save this example as `imports.json`.

```json
{
  "changes": [
    { "file": "checks/a.ts", "before": "export const ready = true;", "after": "import './b';\nexport const ready = true;" },
    { "file": "checks/b.ts", "before": "export * from './a';", "after": "export * from './a';" }
  ]
}
```

```sh
node out/impact.cjs src/impact-analysis/example/graph.json imports.json --review-imports
```

Look for an empty `importReview.before.components` and one component in `importReview.after.components`. Its `files` are `checks/a.ts` and `checks/b.ts`. Each `edges` entry uses zero-based indices into that component's `files` and gives the first one-based import or re-export line for that direction. The example has `from: 0, to: 1, line: 1` and `from: 1, to: 0, line: 1`. Files in a component can reach one another. A self-import forms a one-file component. File order is alphabetical and does not specify the order of imports or module execution.

Each side has scope `supplied-source-pairs`. `unresolved` counts import statements by file and reason. `missing` means no candidate was supplied for that side, and `ambiguous` means multiple candidates were supplied. `unsupported` covers other specifiers or file types, `unparsed` covers a candidate that failed parsing, and `dynamic` counts `import()` expressions. `skipped` identifies supplied versions that cannot be inspected. An empty component list describes only the supplied snapshot. See the [source review rules](changes.md#static-import-review) for the forms inspected.

In Git mode, run `node out/impact.cjs graph.json request.json --git BASE HEAD --review-imports` with full commit IDs. The review sees only the changed paths Git already supplies. Use explicit source pairs to include unchanged context. The import review can accompany a normal paged report. It cannot be combined with wording grouping, dated analysis, replay, benchmark, or pilot. The source limits are 50 files, 512 KiB per version and 2 MiB in total. If the review would push the report over 16 MiB, the CLI keeps the primary report and adds a warning to the report or stderr.

### Bind explicit node IDs to an export

Choose a stable, non-secret ID for the repository. Use 1 to 100 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. Set `REVISION` to the full lowercase commit ID of the export. Save the bound graph alongside the original export.

```sh
node out/impact.cjs --bind-graph graph.json checkout "$REVISION" > bound.json
node -p 'JSON.stringify(require("./bound.json").source, null, 2)'
```

When you first review IDs in `bound.json`, copy its `source` object into the top level of your request with the `linked` or `changedNodeIds` arrays. Run `node out/impact.cjs bound.json request.json`. The report includes the repository ID, revision and graph fingerprint under `source`. Use the original bound graph and request for later pages, replay, pilot or benchmark. For a new export, review its IDs again before preparing a new request. A scenario ID based on a file and line can refer to a different scenario after an edit.

For library callers, `bindImpactGraph(graph, repositoryId, revision)` in [index.ts](index.ts) returns the same bound input. Use `analyzeImpact(bound, { source: bound.source, changedNodeIds: reviewedIds })` with IDs reviewed in that graph. If you pass a Git revision range to an impact library function, its `head` must match the bound revision.

The binding checks the supplied repository ID and revision against the request and verifies the fingerprint of the serialized full graph. Preserve the exported graph and its order. The caller is responsible for verifying which checkout produced the export. Binding does not query Git or verify the declared origin. Invalid or missing proof for explicit IDs stops analysis before it can return any mapped cases or suggestions.

### Review moved examples

Use one [`@SW_CASE_` tag and `sw_example_id` column](../../docs/defects.md#enable-team-tracking) to identify each Scenario Outline row across revisions. Keep the case tag on the outline and use a distinct example ID for every row across its Examples tables. A move can change the file, title, row order and line while keeping the two IDs.

Refresh and export **Full JSON** from both revisions of the same folder. Bind both exports with the same repository ID and their respective full commit IDs. Set `REVIEWED_EXAMPLE_ID` to the node ID you reviewed in the before export.

```sh
node out/impact.cjs --bind-graph before.json checkout "$BEFORE_REVISION" > before-bound.json
node out/impact.cjs --bind-graph after.json checkout "$AFTER_REVISION" > after-bound.json
node -e 'const { source } = require("./before-bound.json"); console.log(JSON.stringify({ source, nodeIds: process.argv.slice(1) }, null, 2));' \
  "$REVIEWED_EXAMPLE_ID" > review.json
node out/impact.cjs --review-moves before-bound.json after-bound.json review.json > moves.json
```

The request takes the exact before `source` and between 1 and 1,000 distinct `nodeIds`. The report lists results in request order and includes `beforeSource` and the after `source`. A resolved row shows the title, file, one-based line and node ID on each side. Check that the after file and line name the intended example. To use a resolved row, put its `after.id` in a requirement's `linked` array, use the report's `source` as the new impact request proof, and analyze the after bound graph. Library callers can import `reviewExampleMoves(beforeBound, afterBound, request)` from [index.ts](index.ts).

Only pairs with one owning scenario or outline and one matching example on each side can resolve. An unresolved row includes its reason and side, with no destination. This covers unknown IDs, IDs for other node types, missing or malformed Gherkin identities, duplicate owners or example IDs, and pairs absent from the after export. Older plain exports still support text and source comparisons. Older bound exports still support their original links and yield unresolved example moves when their identity data is absent. Example rows without case metadata appear with the label `Example` and their original location.

Move review checks the same source proof and fingerprints as explicit impact links. Invalid requests or maps fail before a report is written. The CLI reads bound files up to 16 MiB each and requests up to 8 MiB. It serializes reports up to 16 MiB. Review uses only the case and example IDs as matching evidence and leaves code change seeds and test execution to their existing workflows.

### Review removed caller relationships

Export and [bind](#bind-explicit-node-ids-to-an-export) full maps from the same repository and workspace scope, one for each revision. In each bound map, find the node IDs for the code you want to compare. Set `BEFORE_TARGET_ID` and `AFTER_TARGET_ID` to the IDs you reviewed in each export. Each side has its own `source` proof and accepts up to 1,000 distinct IDs. The before side needs at least one target. If you verified that the reviewed target was deleted, use an empty after `nodeIds` array.

```sh
node -e 'const [oldId, newId] = process.argv.slice(1); console.log(JSON.stringify({ before: { source: require("./before-bound.json").source, nodeIds: [oldId] }, after: { source: require("./after-bound.json").source, nodeIds: [newId] } }, null, 2));' \
  "$BEFORE_TARGET_ID" "$AFTER_TARGET_ID" > caller-review.json
node out/impact.cjs --review-callers before-bound.json after-bound.json caller-review.json
```

When the before export is unavailable, set `before` in the request to `null` and run `node out/impact.cjs --review-callers - after-bound.json caller-review.json`. The report gives the current callers with `status: "incomplete"` and a `missing-before` reason.

- `current` lists all scenarios and examples with a resolved path to any reviewed after target, including new callers. Each row gives the caller's title, file and one-based line and one path of node IDs from that export.
- `removed` gives the corresponding evidence from the before map for relationships that no longer appear. Removal is judged against all after targets together, so a caller that drops one target and keeps another is not listed. Review targets separately to find it. A test can keep its identity and stop calling the reviewed code. Use the before map to follow these paths and check the source change to establish whether a test file or row was physically deleted. For hook, handler, fixture, method and API request targets, `unknown-before-calls` or `unknown-after-calls` in `reasons` means that side is a `schemaVersion` 1 export, which did not record call gaps. The review stays `incomplete`, and with an unknown after side a surviving former caller is `unresolved`. A `schemaVersion` 2 export includes the readable setup paths and names unread sources in the graph.
- `unresolved` lists former callers with uncertain identity or after paths. A path with a missing or ambiguous step definition can also make a snapshot incomplete. Check `reasons` for gaps on either side.

For hook, handler, fixture, method and API request targets, `unresolvedCalls` gives call-gap counts by `before` and `after` side when available. `unresolved-before-calls` and `unresolved-after-calls` mark an incomplete review. If a surviving former caller has no verified path to an after target and can reach a call gap, its row is `unresolved` with reason `unresolved-path`. A verified current path or a removal on a separate, fully mapped path still appears in its own list. Older exports can still be read and may lack call-gap metadata. Refresh and export both revisions with a version that records it. [Framework Map call gaps](../../docs/framework-map.md#save-or-share-a-graph)

Use [team tracking](../../docs/defects.md#enable-team-tracking) to identify callers across revisions. A regular scenario needs a unique case tag. An example needs a unique outline owner and a distinct `sw_example_id` within that outline. File names, titles and line numbers can change or be reused. When a former caller's identity is absent, every scenario and example in the after export must have a unique identity before the report can count that relationship as removed.

Unknown target IDs, invalid proofs and mismatched repositories fail before writing a report. The CLI reads maps up to 16 MiB each, requests up to 8 MiB and reports up to 16 MiB. Use `reviewCallers(beforeBound, afterBound, request)` from [index.ts](index.ts) for in-memory review. Pass `undefined` for the before map when it is unavailable.

## Reading the report

- `mapped` counts the union of explicit links and proven paths in the supplied graph. Each row records its explicit criterion IDs and one shortest `changePath` when available. `changed` lists all seeds. A path through a [statically imported step handler](changes.md#source-changes) includes the step registration and the handler's original declaration. It ends at the changed node, which can be the handler, a mapped method it calls or a request identified by node ID. Paths describe static relationships and cannot establish runtime behavior.
- Text evidence includes the criterion ID, matching graph terms, ranked signals and a representative path for each. The strongest matching seed wins within a signal, then the shorter path. A suggestion can coincide with a mapped caller. Only explicit links produce the `linked` criterion status. Review both `unlinked` and `no-match` for possible gaps.
- For simple English requirements such as “I must verify identity before I release funds”, look for `stepOrder` in the criterion evidence. It shows both Gherkin steps in source order. “Release funds after verify identity” gives the same order. A tester still needs to check what those steps actually assert.
- The engine orders mapped cases first, then sorts each group by descending fusion score. Ordering groups scores within a relative tolerance of `1e-12` of the highest score in each tie group. The evidence retains raw scores. With requirements, ties follow file, line and ID, as in replay. A code-only report retains the original graph order. A zero score is normal for a code-only match. Scores do not estimate failure probability. Repeated runs need the same graph, input and engine version.
- `unresolved` counts missing and ambiguous steps across the entire graph. Traversal follows a step to its definition only when exactly one definition matches. Impact reports and labelled replays include `unresolvedCalls` when a version 2 graph records unclassified calls, skipped nested bodies or uninspected bodies. A zero result cannot establish safety to omit a test. Investigate deletions, dynamic code and missing mappings manually.

## How the ranking works

[Term retrieval](terms.ts) uses Framework Map's [BM25 implementation](../framework-map/search.ts). It normalizes Unicode before splitting text and applying token limits. Search folds case. It splits names such as `CheckoutV2` and `S3Uploader` into words and keeps codes such as `E2E` together. In a filtered Framework Map view, a camel-case name falls back to its components when the selected scope has no whole-word match. A whole-word match contributes once. It removes a short list of English function words. The optional glossary contains disjoint groups of equivalent single words. A glossary entry can be a name such as `CheckoutV2`, which matches that whole spelling. An entry that contains only function words, such as `IT`, is rejected. For terms of 5 to 64 characters outside the glossary, typo correction excludes digit-bearing words and whole camel-case aliases. Candidates must share the first padded trigram. An absent term can match any candidate. A term that already appears in a title only matches a candidate that appears in more titles and is not in the criterion, so one title containing the typo or the singular form does not hide the common spelling. The engine chooses the closest vocabulary word with a Dice coefficient of at least 0.60 over space-padded character trigrams. Ties use lexical order. The engine removes text shaped like a credential, such as an `Authorization` value, before it matches terms or looks for spelling corrections. A value stays only if it reads as prose: one line of words with a lowercase letter, optionally with one acronym of up to five letters and one short number or amount. `Authorization:` needs at least three such words and no known scheme in front, while `Basic` needs one. A word that decodes from base64 to `user:password` text in UTF-8 or Latin-1 is always removed. So is one that decodes to at least eight bytes of UTF-8 text starting with a colon. A trailing line break in the decoded text does not matter. Placeholders such as `[redacted]` supply no search terms. The report warns about each criterion that lost text. For a blank label form, the command prints that warning on stderr. A trigram signal includes `correction.source`, `correction.term` and `correction.similarity` for its strongest matching repair. The request allows 20 million estimated trigram checks for absent terms and another 20 million for terms already in a title, across criteria in input order. A warning identifies each criterion whose fuzzy comparison was skipped. BM25 and glossary matching continue.

[Graph ranking](rank.ts) distributes these seed weights across reverse edges with damping 0.85. The graph validator guarantees strictly ordered node types. One pass from API requests to scenarios therefore sums every finite reverse walk. Normalizing that sum gives personalized PageRank with dangling mass returned to the seed distribution. A shared helper divides its weight among its callers. Every caller remains eligible.

[Step order](order.ts) adds a signal for one explicit `before` or `after` between two distinct actions. Each action must match exactly one complete step label in that scenario's file. The steps can have other steps between them. Matching drops the Gherkin keyword and the words “I”, “the”, “must” and “should”, folds case, and uses the supplied glossary. A name such as `submitOrder` matches both “submit order” and “submitorder”. Each label is compared with all its names split or all whole. Spacing between other words counts, so “type in valid email” does not match “type invalid email”. It accepts plain words, double quotes and a final period. Quoted values must match exactly. A connector inside a quoted value cannot establish order. It skips common negations, conditionals and compound actions. Titles, typo correction and code hits cannot supply an ordered pair. See the [workflow tests](workflow.test.ts) for examples and limits.

[Phrase lookup](phrases.ts) matches a complete versioned clause at any token offset within one graph node title. It folds case and retains word order, repetitions, stopwords, identifiers, operators and signed quantities. A leading currency symbol stays with the signed amount. Each title contributes its earliest contiguous match. Glossary terms and typo corrections do not supply phrase evidence. An overlong title token occupies its position and prevents a match across that token. Phrase routes use the same caller paths as other text signals.

[BM25F](bm25f.ts) treats each scenario or example and its reachable titles as one document. It counts each reachable node once and stops at ambiguous step links. The trial weights the case title at 4, steps and API requests at 3 each, and step definitions, handlers and methods at 2.5 each. For each term it normalizes frequency in each field by that field's average length across all cases, including cases without the field. It adds the weighted frequencies before applying BM25 saturation with `k1 = 1.2` and `b = 0.75`. Rarity counts the cases containing the term in any field once. It sums scores across terms, ranks each side and uses the existing reciprocal rank and tie rules to combine sides.

BM25F folds case, splits camel-case words, names that start with a digit such as `2ndFloorPlan` and dotted member names, and keeps other compounds together. It omits recognized review identifiers and tags, including identifiers following a dot, and removes common English function words from the query. Operators and signed quantities stay whole and can match as individual terms. Signs, separators and units remain part of quantities such as `-5ms` and `$-5.50USD`. Use the source wording to interpret relationships, word order and negation. Exact phrase lookup and explicit links retain their own evidence.

Rank scenarios separately by the strongest BM25, synonym and trigram evidence and by graph score. Ties share rank. A matching step pair, a complete arrow workflow and an exact phrase each earn one first-place contribution. Sum `1 / (60 + rank)` over the available lists and requirement sides. Graph rank uses the same seeds and supplies no independent proof. The constants are starting values for evaluation. Test negation, process order and domain vocabulary against historical changes before using rankings for selection.

## Review boundaries

- [Input validation](input.ts) limits a request to eight requirements. Legacy wording and each supplied versioned clause allow up to 2,048 characters and 100 tokens. A request can contain up to 100 glossary groups of two to eight words and up to 1,000 explicit IDs per list. The CLI accepts requests up to 8 MiB. It uses the Framework Map limits of 16 MiB for the serialized graph, 50,000 nodes and 100,000 edges. The title index allows one million words and 100,000 distinct words, enough for 20 words per title at the node limit. A camel-case name counts as the words it holds. If the title index fills up, the engine retains explicit links and code paths. Text counts become `null` and criteria without links show `unavailable`. Code-only analysis works without that index.
- The positional index allows 500,000 token positions and 100,000 distinct terms across the map. Distinct versioned clauses share a budget of 20 million estimated token comparisons across the request. Identical clauses reuse the lookup and ranking while each side keeps its own evidence and score contribution. When a clause exceeds the remaining budget or contains a token longer than 64 characters, phrase lookup skips that clause and the other text comparisons continue.
- Workflow ranking checks at most 100,000 case-to-step edges per clause. It caches the normalized step order across clauses. The paged report computes subsequences for displayed rows using one temporary table at a time, up to 850,017 bytes with 16 actions and the map's node limit. Each witness lists at most 16 action and line pairs. The existing report size limit applies.
- The BM25F trial allows 500,000 words and 100,000 distinct words, counted as in the title index. A shared node contributes positions for each case that reaches it. Tokens longer than 64 characters are skipped. Distinct clauses share 20 million estimated units of traversal, posting, ranking and evidence work. Compact evidence across both windows is limited to 512 KiB. If a trial limit is reached, or if the new window would push an otherwise valid CLI report over 16 MiB, `bm25f` reports `status: "unavailable"` and the report includes a warning. The other methods still report their results.
- [Git input](git.ts) reads regular UTF-8 files with a JavaScript or TypeScript extension (`.js`, `.ts`, `.cjs`, `.cts`, `.mjs` or `.mts`) and accepts a maximum of 50 changed paths, including unsupported files. Other changed files stay unread and appear in an `unsupported-file` warning, or `file-removed` when deleted. Binary content or an unavailable object behind a supported source path stops the comparison. So does any changed path that contains a colon, backslash or control character (U+0000 to U+001F) or exceeds 2,048 characters. The error is `Invalid or oversized set of changes.` and does not name the path. A path that is not valid UTF-8 stops with `Cannot read local Git objects`. Git runs in the working directory and ignores inherited `GIT_*` variables such as `GIT_DIR`. The [command](cli.ts) emits a single report up to 16 MiB. Method comparisons and warning reviews can push a previously valid labelled replay over the cap and cause an error. For an oversized paged analysis, reduce the page size or narrow the inputs. For an oversized replay, narrow the inputs and complete a new label form for the smaller snapshot. No report files are written automatically.
- Reports contain plaintext graph labels, IDs, relative paths and matched terms. They omit the submitted source bodies and raw requirement text. Inspect both inputs and outputs for private data before sharing. Keep real source files local.
- For independent review, start with [exhaustive small graphs](paths.test.ts), [the tests for ranking and invalid inputs](rank.test.ts), [source comparison](changes.test.ts) and [the local Git replay](cli.test.ts). Check the shared [parser](../framework-map/calls.ts), [graph validator](../framework-map/storage.ts) and [retrieval index](../framework-map/retrieval.ts) in this working tree. The stand-alone folder uses those shared sources during bundling.
