# Framework Map

Open **Specwright > Automation > Framework Map** in a trusted local workspace. If VS Code has several folders open, choose the one to inspect. The map uses saved files in that folder. It runs offline without executing project code, generating tests, or connecting to a model or service.

## Follow a Playwright test

1. Open **Scan paths**, choose **Playwright Test**, and enter a workspace-relative test folder or glob. For example, `tests` scans its `.spec` and `.test` files recursively. Use `.` for the workspace root or a glob such as `tests/**/*.spec.ts` to narrow the scan. Supported source files use `.js`, `.ts`, `.mjs`, `.mts`, `.cjs` or `.cts`.
2. Select **Scan selected paths**. Open the test picker beside **Test flow** and search by test title, suite or source location. The picker shows nested suite names and locations such as `tests/checkout.spec.ts:7:5`. Select a test and click its source location in the inspector to open its declaration.
3. Select a direct page method or request in the test flow. Follow a method to its request, or click its location to open the code. **Used by** lists the tests that call a method or have a verified path to a request. **Browse all usages** opens the full list.
4. Save changes in the editor and select **Refresh** to scan the same paths. Source navigation pauses when the map detects changes. Reopen **Scan paths** to change the scope.

This scan needs only source files. It reads literal `test` and nested `test.describe` declarations using the direct `test` import from `@playwright/test`. It follows direct request fixture calls and methods on directly constructed classes whose constructors can be inspected statically. A page method can link to a request when the test passes its request fixture into the class's `request` property through the constructor. The map uses static source and leaves project code and configuration unevaluated.

Check **Incomplete analysis** for files containing unsupported declarations or unreadable source, including when the scan finds no supported tests. The inspector reports unresolved calls and skipped callback bodies, such as those inside `test.step`. Wrappers, dynamic titles, hooks, fixture overrides and shadowed bindings can leave gaps. The map shows source declarations and verified links, with runtime test counts and setup outside this scan.

Playwright Test maps are live only. Use the source button to inspect code in the editor. Storage, exports and Impact Analysis are unavailable for these maps. Choose **Gherkin** in **Scan paths** to scan feature paths, or **Scan folder** to return to the full Gherkin map.

## Scan part of a monorepo

1. Open **Scan paths** and choose **Gherkin**. Check the feature paths for the app you want to inspect. With the default `**/*.feature` pattern, you can enter folders such as `apps/shop/ui` and `apps/shop/api`, one per line, relative to the selected workspace folder.
2. Keep the app's step definition paths and any shared steps it uses. Select **Scan selected paths**. The map still follows imports and reads the root Playwright setup. Leaving out a step path can make a definition appear missing.
3. Select a step and open its file and line. Search, usage counts and **Refresh** apply to the selected paths. Reopen **Scan paths** to change them. Choose **Scan folder** to restore the full map and enable storage and exports.

This selection lasts only in the open map. It leaves Testing, workspace settings, the saved graph and the local cache unchanged. To configure several feature paths for the whole workspace, use **Add Item** under **Test File Pattern** in Specwright Settings. See [Select feature directories in a monorepo](settings.md#select-feature-directories-in-a-monorepo).

## Follow a scenario

1. Select **Focus scenario or example** to pick a test already discovered in Testing. If there are no discovered tests yet, select **Load tests** in the picker. Testing reads the workspace feature files during its first discovery. If a file edit leaves those results out of date, reopening the picker refreshes them. Search by title or by a location such as `checkout.feature:10`. The picker shows 25 results per page. Each Scenario Outline row shows the outline name and its own source line.
2. Choose **Gherkin → Code** to start with the first step. Select any step in the inspector or on the diagram to highlight its path and dim unrelated diagram and inspector items. The inspector lists background and scenario steps in order and labels missing or ambiguous definitions. Select the scenario card to clear the trace.
3. Open a hook or fixture under **Hooks and fixtures**, or follow a handler, method or API request. Select a file and line in the inspector to open the source beside the map. Open the source to read Gherkin or inspect code when the scan includes Examples with protected columns such as `api_key`. Use **Find a node** to search across the graph.
4. Select **Scan folder** to include every scenario in that folder, starting from the test you were inspecting. Select **Used by** on a definition, hook, handler, fixture, method or request to see the paths leading to it. The preview includes up to three scenarios. **Browse all usages** opens the complete paged list. Choose a scenario to follow its flow.
5. Save edits in the editor and select **Refresh** to scan the current scope again. If the focused feature changed, refresh Testing and choose the test again. Select **Cancel scan** while a scan is running to keep the previous view. Source navigation and writes are disabled while the map is out of date.

When another test in the same feature uses a test instance with an automatic fixture, **Hooks and fixtures** includes that fixture in the focused map. You can follow its calls and open its source. The diagram and search stay scoped to the selected test and its dependencies. If finding or displaying sibling setup reaches a limit, the map shows the selected test with an incomplete setup notice.

Open **Filters** to hide steps, step definitions, hooks or fixtures independently. Dashed lines show connections through hidden nodes and keep the step trace visible. Search, source navigation, counts and exports use the original graph. Select **Reset filters** to show every node type again.

In **Scenario flow**, read the numbered steps from top to bottom in Gherkin order. A matching definition sits beside its step when only that step uses the definition. Hooks and fixtures appear in a separate setup area, where their position carries no execution order. Scroll to keep the labels readable or select **Fit** for an overview. SVG exports use the same layout.

## Search and collect evidence

In **Find a node**, search for a method, API path, or words from a scenario. Exact titles come first. For example, searching for `Row Value 5000` prioritizes the named example, even if another example is on line 5000. Use `checkout.feature:10` to specify a line. If no source line matches, the search looks for that text in titles instead. Include the relative directory when several files share a name.

The map builds a BM25 index of titles in memory on the first search. Rare terms carry more weight and shorter titles get a boost. Search treats `PayPal` and `paypal` as the same whole word and can also find `Cart.submitOrder` with `submit order`. Names such as `CheckoutV2` can be found by the words inside them, while codes such as `E2E` stay together. Equivalent Unicode spellings, such as an accented letter entered with a separate accent, match the same title. The map also checks literal fragments, file names and node types. If the index reaches its size limit, a notice explains that literal search is still available. Refreshing the graph discards the index.

To investigate a change, enter an API path such as `POST /payments` and check **Include callers and dependencies**. An exact title limits the starting points to that title. Otherwise the search can include partial term matches. Follow **Uses** back to the scenarios or **Used by** toward the implementation. Choose a result to inspect its source.

The evidence view starts with up to eight matches and follows up to six links in each direction, enough to connect an API request to a scenario through an imported handler. It keeps up to five new nodes per direction at each distance. It skips ambiguous step-to-definition links and flags missing or ambiguous definitions. A notice identifies a shortened result. Use **Browse all usages** for the full list of possible callers.

Choose **Export evidence…** on a live map to save all pages of this selection to a new JSON file. This works offline. Specwright leaves the choice of any downstream reasoning tool to you. Review labels and paths for private data before sharing, and treat repository text as untrusted input.

The file uses `schemaVersion` 1 and `scope` of `evidence`. Each result includes a node with its relative source location, match reason and score. A connected result also includes its distance and the full sequence of node IDs in `path`, from the starting match to that result. The score halves at each link. Scores help order results and do not estimate the probability of impact. The package includes directed edges, unresolved step counts and flags for truncation, ambiguous links and index limits. The query and source previews stay out of the file.

## Save or share a graph

| Action | What it keeps |
| --- | --- |
| **Export** | A passive SVG or JSON of the visible diagram, or full JSON for the selected folder. Choose a new file outside `.specwright`. A preview contains only the displayed nodes and edges. |
| **Storage > Save graph** | The full graph at `.specwright/graph.json`. Review it in source control and commit it if your team wants a shared snapshot. Specwright leaves `capabilities.json` alone. |
| **Storage > Browse saved graph** | A read-only view of a compatible repository snapshot. **Return to live graph** restores navigation to current source. |
| **Storage > Local cache** | An optional copy of the full graph and the last scenario in VS Code workspace storage. It opens read-only before scanning. Select **Refresh** to scan the folder and update the copy. Turn it off to clear the copy. |

Scan the folder to enable graph storage and exports. A focused map supports source navigation and search within the selected test.

Specwright saves large graphs and updates their local caches using compact JSON. **Storage** shows the compact snapshot size and the equivalent full JSON size. The map can browse either saved format. Use **Export > Full workspace folder graph (JSON)** to share the portable format with tools that read Framework Map exports.

Graph files are plain text. They include labels, example values, relative paths, one-based line numbers and API paths. Source previews stay in the live view. The map masks common credential patterns and protected Examples values copied into API request labels before shortening the labels, and omits request query strings. It masks the whole request label if removing part of a URL could leave a fragment of a protected value. Focused views also mask those values in other code labels. If a shortened code label could contain part of a protected value, or the check reaches its limit, the affected labels are masked. **Review the contents before sharing.** Arbitrary test data, paths and business names can still be sensitive.

Full JSON uses `schemaVersion` 2 and `scope` of `full`. Version 2 includes hooks, fixtures and call-gap counts. An open version 1 file shows calls as unrecorded. Each node has an ID, type, title, file and line. Edges link node IDs using `from` and `to`. Line changes can change IDs. Compact snapshots use `schemaVersion` 3, with shared file and title tables and edge indexes into the node list. They retain the original graph version and every node, edge and source location. View exports use `scenario-flow` or `usage-preview` and cannot replace a full snapshot.

Nodes with a valid direct `@SW_CASE_` tag include a `caseIdentity.id`. Example nodes with that tag also include the one-based `caseIdentity.outlineLine` and, when declared in a single `sw_example_id` column with a valid value, `caseIdentity.example`. The [offline example move review](../src/impact-analysis/README.md#review-moved-examples) uses this metadata to reconnect a reviewed outline row across two exports.

Step definitions, hooks, handlers, fixtures and methods can have `callGaps`. The `unclassifiedCalls` count covers calls without a verified link, such as a method on an object provided by a fixture. The `skippedBodies` count covers nested scopes such as a `test.step` callback. The `uninspectedBodies` count covers bodies the scanner could not verify or read. Each node contributes its counts once, even when several scenarios use it. Refresh and export both graphs with version 2 before reviewing caller removals. [Offline caller review](../src/impact-analysis/README.md#review-removed-caller-relationships)

Use **Check again** before replacing a different graph. Replacement requires confirmation and a fresh scan. Specwright checks the previous file version and verifies the published file. Incompatible, linked or hand-edited files can be protected from replacement. Coordinate edits by other tools because they can bypass the Specwright write lock. While another window saves, `.specwright/.graph.lock` blocks your save and the notice names it. If a crash leaves that file behind, the next save or cache clear replaces it once it is at least four minutes old. The same applies to a `.graph.lock.breaking` directory left by a crash during that cleanup. If the notice stays after that, delete the path it names. On a drive without hard links, a crash during the first save can also leave an incomplete `graph.json`, which is protected until you delete it. The workspace folder can be opened through a link, but `.specwright` and the files in it cannot be links.

## What the map can show

The map applies the selected folder's [feature patterns](settings.md#execution) and [step paths and exclusions](settings.md#authoring). Feature, step and setup discovery skip `.vscode-test` and `.claude/worktrees` subtrees inside the selected folder.

The map checks JavaScript and TypeScript registrations against source syntax. A top-level registration can link to a verified file-local function or function-valued `const`, or to one from a static relative import. The original declaration is shown as a **Handler** between the step definition and its calls. Inline and named handlers can link to methods on directly constructed classes and to API requests. A method can also link to its own API requests. A request whose URL is a template with a fixed start shows each variable path segment as `[...]`, as in `GET /orders/[...]`. A URL that starts with a variable or has a variable host has no link. A property read that could run a getter counts under `unclassifiedCalls`. The graph describes possible source relationships. Use [test results](test-insights.md) to check what actually ran.

For setup, the map also reads the literal `steps` globs and `importTestFrom` files in the root Playwright BDD config and follows relative side-effect imports. Hooks apply to scenarios that match their tags, including tags from the hook path and the `createBdd` options. Auto fixtures apply to the feature files using their test instance. A step or hook can link to fixtures it requests by name, including fixtures needed by those fixtures. Fixture names can link to definitions in more than one test instance.

Unsupported or unreadable setup can add a **Hooks not read** or **Fixtures not read** node. Select it to see where the scanner lost track of setup. The source button is available when the scan could read that file. Global Playwright setup, project dependencies and `test.use` overrides are outside the map's setup sources.

Step matching runs in a local worker using Cucumber expressions and tag expressions. Literal tags on a step definition or its local `createBdd` factory can restrict matching to scenarios with the relevant feature, rule, scenario, Examples or path tags. Testing and the Framework Map both include Rule tags on child scenarios and Examples rows. The map reads a literal `matchKeywords: true` in a directly imported or destructured CommonJS `defineBddConfig` call in the root Playwright config. In that mode, `And` and `But` inherit the preceding keyword. An unreadable root config stops the scan. Dynamic settings, multiple configurations, custom parameter types and stateful regular expressions can give incomplete results. Check the runner before excluding a test from a regression run.

If a required file exceeds 2 MiB, the notice gives its relative path and byte count. Split the file or leave its path out of the scan. If the combined source exceeds 32 MiB, the notice identifies the next file and the total it would bring the scan to. Choose fewer feature or step paths. Both limits apply to source before the graph is built. Compact storage applies to the generated graph.

A diagram shows up to 100 nodes and reports the visible count. Use the inspector's paged lists or search to reach omitted nodes. A scan allows up to 30,000 files, 2 MiB per file, 32 MiB of source, 50,000 nodes and 100,000 edges. Matching has a 10-second limit and a budget of five million matching checks for steps and hooks. Large expansions can reach a memory limit sooner. Code inspection can check up to 12,000 source paths, including candidate imports. The scan stops if the limits prevent inspection of required step definitions, shared factories that can change step tags or keywords, or the root Playwright config. The map reports gaps when optional call or hook imports cannot be inspected.

Select **Show logs** to open the Specwright output channel. Framework Map entries report cache use, scan outcomes, duration, graph size, and file, scenario, node and edge counts. For source size failures the log includes the measured bytes and limit. The file name appears only in the map.

If the scan exceeds a file or graph limit, focus on one test, choose fewer paths in **Scan paths** or narrow `playwrightBddRunner.testFilePattern` in Workspace settings, for example to `features/**/*.feature`. If step discovery spans unrelated source directories or the panel reports **Framework Map exceeds the code inspection limit**, narrow `playwrightBddRunner.stepDefinitionPaths` for the selected workspace folder. Keep `playwrightBddRunner.stepDefinitionPaths` and `playwrightBddRunner.stepDefinitionExcludePaths` to 64 globs per setting and 2,048 characters per glob. Select **Refresh** to scan again.
