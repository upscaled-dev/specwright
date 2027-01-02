# Framework Map

Open **Specwright > Automation > Framework Map** in a trusted local workspace. If VS Code has several folders open, choose the one to inspect. The map uses saved files in that folder. It runs offline without executing project code, generating tests, or connecting to a model or service.

## Follow a Playwright test

1. Open **Scan paths**, choose **Playwright Test**, and enter a workspace-relative test folder or glob. For example, `tests` scans its `.spec` and `.test` files recursively. Use `.` for the workspace root or a glob such as `tests/**/*.spec.ts` to narrow the scan. Supported source files use `.js`, `.ts`, `.mjs`, `.mts`, `.cjs` or `.cts`.
2. Select **Scan selected paths**. Open the test picker beside **Test flow** and search by test title, suite or source location. The picker shows nested suite names and locations such as `tests/checkout.spec.ts:7:5`. Select a test and click its source location in the inspector to open its declaration.
3. Under **Direct calls**, open a class, page method or request. Under **Hooks and fixtures**, open a local hook or fixture to follow its connections. You can also search for a class or path in **Find a node**. Click a source location to select the declaration or call beside the map. The map keeps focus so you can follow more links. Choose **Used by** to see tests with a verified path to the selected item, or **Browse all usages** for the full list.
4. Save changes in the editor and select **Refresh** to scan the same paths. Source navigation pauses when the map detects changes. Reopen **Scan paths** to change the scope.

The map reads literal tests and nested `describe` suites from a named `@playwright/test` import, a verified module-level alias, or a named relative import or re-export of a supported `test.extend(...)`. It follows direct request calls, methods on classes it can resolve, and fixtures defined in a literal extension object. For example, if a fixture calls `use(new Checkout(request))`, the map can link a test's `cart.pay()` call to the method and its request.

Inline `beforeEach`, `afterEach`, `beforeAll` and `afterAll` appear under setup for tests in their suite and its descendants, including tests declared before the hook. Their placement shows which tests use them. Use the source to check execution order.

The map can show fixture teardown calls after `use(...)` when it can verify them. A write in a test or hook can leave a fixture request unresolved, even when an after hook first requests the fixture.

**Find a node** lists each setup declaration once. Choose **Used by** on setup to see every test that reaches it. Choose **Used by** on a request to narrow the list to tests with a verified path to that request.

Choose a **Class** link to open the declaration of a class constructed with a direct `new ClassName(...)` in a test, hook or fixture. The link appears in the body that constructs it. The map can resolve a declaration at module scope, directly inside the callback, or through named relative imports and supported re-exports in runtime source files.

If the constructor comes from an enclosing suite or an assignment may replace it, the map leaves it unresolved. Constructor internals, inherited members and dynamic calls can appear as unresolved calls or reads.

If a prototype write could replace a method, the map leaves the call unresolved. It checks the class declaration, including writes through the class name inside it, as well as the resolved re-export chain and the files that construct the class or call its method. The check follows named imports and module-level `const` aliases and their named exports within that chain. The call stays unresolved if the check cannot finish within 32 module hops or local alias hops.

The count is the number of source declarations. In a simple `for (const … of …)` block, a test declaration appears once. A title the scanner cannot read literally in that loop appears as **Dynamic test title**.

Check **Incomplete analysis** when tests are missing or the map finds no supported tests. It lists unreadable source and unsupported declarations. Common gaps include wrappers, dynamic titles and automatic fixture options, optional calls, modifiers such as `test.only`, imported hook registrations, unresolved `test.use` overrides and shadowed or reassigned bindings. The inspector also reports unresolved calls and skipped callback bodies, such as those inside `test.step`. The scanner leaves project modules and configuration unevaluated.

Playwright Test maps are live only. Storage, exports and Impact Analysis are unavailable for these maps. Choose **Gherkin** in **Scan paths** to scan feature paths, or **Scan folder** to return to the full Gherkin map. To check which cases can run through Specwright, see [Run and stop a standard Playwright case](runs.md#run-and-stop-a-standard-playwright-case).

### Follow the catalog preview

1. Open **Specwright BDD → Automation → Framework Map** in the preview window. Choose **Scan paths → Playwright Test**, enter `tests` and click **Scan selected paths**. [Open the repository preview](runs.md#preview-standard-playwright-from-this-repository)
2. In the test picker, select **Catalog › reads a product** and click its source location. Under **Hooks and fixtures**, open **Catalog is ready** and follow **GET /catalog/ready**. Click the request's source location, then choose **Used by → Browse all usages**. Both **Catalog** cases appear.
3. Return to **Catalog › reads a product**. Under **Hooks and fixtures**, open the `catalog` fixture and follow **CatalogClient** to its declaration. Under the test's **Direct calls**, open **CatalogClient.product** and follow **GET /catalog/product** to the client source. **Used by** lists only **Catalog › reads a product**. Follow the same route from **Catalog › checks product availability** to see **GET /catalog/availability** and its caller.
4. In the test picker, select **Archived catalog › reads an archived product**. Its `catalog` fixture opens the override in the spec. Follow **ArchivedCatalogClient.product** to **GET /archive/product** and check **Used by**. Only the archived case appears. Its setup has no **Catalog is ready** hook, and its availability check uses **GET /archive/availability**. [Catalog spec](../examples/standard-playwright/tests/catalog.spec.ts)

## Scan part of a monorepo

1. Open **Scan paths** and choose **Gherkin**. Check the feature paths for the app you want to inspect. With the default `**/*.feature` pattern, you can enter folders such as `apps/shop/ui` and `apps/shop/api`, one per line, relative to the selected workspace folder.
2. Keep the app's step definition paths and any shared steps it uses. Select **Scan selected paths**. The map still follows imports and reads the root Playwright setup. Leaving out a step path can make a definition appear missing.
3. Select a step and open its file and line. Search, usage counts and **Refresh** apply to the selected paths. Reopen **Scan paths** to change them. Choose **Scan folder** to restore the full map and enable storage and exports.

This selection lasts only in the open map. It leaves Testing, workspace settings, the saved graph and the local cache unchanged. To configure several feature paths for the whole workspace, use **Add Item** under **Test File Pattern** in Specwright Settings. See [Select feature directories in a monorepo](settings.md#select-feature-directories-in-a-monorepo).

## Follow a scenario

1. Select **Focus scenario or example** to pick a test already discovered in Testing. If there are no discovered tests yet, select **Load tests** in the picker. Testing reads the workspace feature files during its first discovery. If a file edit leaves those results out of date, reopening the picker refreshes them. Search by title or by a location such as `checkout.feature:10`. The picker shows 25 results per page. Each Scenario Outline row shows the outline name and its own source line.
2. Choose **Gherkin → Code** to start with the first step. Select any step in the inspector or on the diagram to highlight its path and dim unrelated diagram and inspector items. The inspector lists background and scenario steps in order and labels missing or ambiguous definitions. Select the scenario card to clear the trace.
3. Open a hook or fixture under **Hooks and fixtures**, or follow a handler, method or API request. Select a file and line in the inspector to open the source beside the map. Focus stays on the map. Open the source to read Gherkin or inspect code when the scan includes Examples with protected columns such as `api_key`. Use **Find a node** to search across the graph.
4. Select **Scan folder** to include every scenario in that folder, starting from the test you were inspecting. Select **Used by** on a definition, hook, handler, fixture, method or request to see the paths leading to it. The preview includes up to three scenarios. **Browse all usages** opens the complete paged list. Choose a scenario to follow its flow.
5. Save edits in the editor and select **Refresh** to scan the current scope again. If the focused feature changed, refresh Testing and choose the test again. Select **Cancel scan** while a scan is running to keep the previous view. Source navigation and writes are disabled while the map is out of date.

A focused map can show an automatic fixture from a test instance that another scenario in the same feature uses. Open it under **Hooks and fixtures** to follow its calls or open the source. The diagram and search stay within the selected test and its dependencies. If the scan hits a limit while reading or displaying that setup, it shows the selected test with an incomplete setup notice.

Open **Filters** to hide steps, step definitions, hooks or fixtures independently. Dashed lines show connections through hidden nodes and keep the step trace visible. Search, source navigation, counts and exports use the original graph. Select **Reset filters** to show every node type again.

In **Scenario flow**, read the numbered steps from top to bottom in Gherkin order. A matching definition sits beside its step when only that step uses the definition. Hooks and fixtures appear in a separate setup area, where their position carries no execution order. Scroll to keep the labels readable or select **Fit** for an overview. SVG exports use the same layout.

## Search and collect evidence

In **Find a node**, search for a method, API path, or words from a scenario. Exact titles come first. For example, searching for `Row Value 5000` prioritizes the named example, even if another example is on line 5000. Use `checkout.feature:10` to specify a line. If no source line matches, the search looks for that text in titles instead. Include the relative directory when several files share a name.

Search recognizes whole words regardless of case, so `PayPal` and `paypal` match the same title. It can find `Cart.submitOrder` with `submit order` and split a name such as `CheckoutV2` into searchable words. Codes such as `E2E` stay together. Equivalent Unicode spellings also match, including a letter entered with a separate accent. Search checks literal fragments, file names and node types too.

The first search builds a BM25 title index in memory. Rare terms and shorter titles rank higher. If the index reaches its size limit, a notice offers literal search. Refreshing the graph clears the index.

To investigate a change, enter an API path such as `POST /payments` and check **Include callers and dependencies**. An exact title limits the starting points to that title. Otherwise the search can include partial term matches. Follow **Uses** back to the scenarios or **Used by** toward the implementation. Choose a result to inspect its source.

The evidence view starts with up to eight matches and follows up to six links in each direction. For example, it can trace an API request through an imported handler back to a scenario. At each distance, it keeps up to five new nodes per direction. It skips ambiguous step-to-definition links and flags missing or ambiguous definitions. If the map reports a shortened result, use **Browse all usages** for the full list of possible callers.

Choose **Export evidence…** on a live map to save all pages of this selection to a new JSON file. This works offline. Specwright leaves the choice of any downstream reasoning tool to you. Review labels and paths for private data before sharing, and treat repository text as untrusted input.

An evidence export uses `schemaVersion` 1 and `scope` of `evidence`. Each result includes a node with its relative source location, match reason and score. A connected result also includes its distance and a `path` of node IDs from the match to that result. The score halves at each link. Scores help order results and give no estimate of the probability of impact.

The file includes directed edges, counts of unresolved steps and flags for truncation, ambiguous links and index limits. The query and source previews stay out of the export.

## Save or share a graph

| Action | What it keeps |
| --- | --- |
| **Export** | A passive SVG or JSON of the visible diagram, or full JSON for the selected folder. Choose a new file outside `.specwright`. A preview contains only the displayed nodes and edges. |
| **Storage > Save graph** | The full graph at `.specwright/graph.json`. Review it in source control and commit it if your team wants a shared snapshot. Specwright leaves `capabilities.json` alone. |
| **Storage > Browse saved graph** | A read-only view of a compatible repository snapshot. **Return to live graph** restores navigation to current source. |
| **Storage > Local cache** | An optional copy of the full graph and the last scenario in VS Code workspace storage. It opens read-only before scanning. Select **Refresh** to scan the folder and update the copy. Turn it off to clear the copy. |

Scan the folder to enable graph storage and exports. A focused map supports source navigation and search within the selected test.

Specwright saves large graphs and updates their local caches using compact JSON. **Storage** shows the compact snapshot size and the equivalent full JSON size. The map can browse either saved format. Use **Export > Full workspace folder graph (JSON)** to share the portable format with tools that read Framework Map exports.

**Review graph files before sharing.** They are plain text and include labels, example values, relative paths, one-based line numbers and API paths. Source previews stay in the live map. Test data, paths and business names can still be sensitive.

The map removes request query strings and masks common credential patterns and protected Examples values in request labels before shortening the labels. If removing part of a URL could leave part of a protected value, it masks the whole request label. Focused views also mask protected values in other code labels. If a shortened code label may still contain part of a protected value, or the check reaches its limit, the affected labels are masked.

Full JSON uses `schemaVersion` 2 and `scope` of `full`. Version 2 includes hooks, fixtures and call-gap counts. An open version 1 file shows calls as unrecorded. Each node has an ID, type, title, file and line. Edges link node IDs using `from` and `to`. Line changes can change IDs. Compact snapshots use `schemaVersion` 3, with shared file and title tables and edge indexes into the node list. They retain the original graph version and every node, edge and source location. View exports use `scenario-flow` or `usage-preview` and cannot replace a full snapshot.

Nodes with a valid direct `@SW_CASE_` tag include a `caseIdentity.id`. Example nodes with that tag also include the one-based `caseIdentity.outlineLine` and, when declared in a single `sw_example_id` column with a valid value, `caseIdentity.example`. The [offline example move review](../src/impact-analysis/README.md#review-moved-examples) uses this metadata to reconnect a reviewed outline row across two exports.

Step definitions, hooks, handlers, fixtures and methods can have `callGaps`. The `unclassifiedCalls` count covers calls without a verified link, such as a method on an object provided by an unresolved fixture. The `skippedBodies` count covers nested scopes such as a `test.step` callback. The `uninspectedBodies` count covers bodies or fixture bindings the scanner could not verify. Each node contributes its counts once, even when several scenarios use it. Refresh and export both graphs with version 2 before reviewing caller removals. [Offline caller review](../src/impact-analysis/README.md#review-removed-caller-relationships)

Before replacing a different graph, choose **Check again**, scan again and confirm the replacement. Specwright checks the previous file version and verifies the new file. It can protect incompatible, linked or hand-edited files from replacement. Coordinate changes from other tools because they can bypass the Specwright write lock.

While another window is saving, the notice names `.specwright/.graph.lock` and your save is blocked. If a crash leaves the lock behind, the next save or cache clear replaces it once it is at least four minutes old. The same timing applies to a `.graph.lock.breaking` directory left behind during that cleanup. If the notice persists, delete the path it names.

On a drive without hard links, a crash during the first save can leave an incomplete `graph.json`. It is protected until you delete it. You can open the workspace folder through a link. Specwright disallows links at `.specwright` and for files in it.

## What the map can show

The map applies the selected folder's [feature patterns](settings.md#execution) and [step paths and exclusions](settings.md#authoring). Feature, step and setup discovery skip `.vscode-test` and `.claude/worktrees` subtrees inside the selected folder.

The map reads JavaScript and TypeScript registrations from source. A top-level registration can link to a verified file-local function or function-valued `const`, or to one from a static relative import. The map shows the original declaration as a **Handler** between the step definition and its calls.

Inline and named handlers can link to methods on directly constructed classes and to API requests. Methods can also link to their own requests. For a URL template with a fixed start, each variable path segment appears as `[...]`, as in `GET /orders/[...]`. A URL that starts with a variable or uses a variable host has no link. A property read that could run a getter counts under `unclassifiedCalls`. Use [test results](test-insights.md) to check what actually ran.

For setup, the map reads literal `features` and `steps` globs and `importTestFrom` files from the root Playwright BDD config, then follows relative side-effect imports. Hooks apply to scenarios that match their tags, including tags from the hook path and the `createBdd` options.

Matched steps and scenario or worker hooks help the map find the feature's test instance, even when you focus on one scenario. Step hooks appear in the map and leave that choice of instance unchanged. When the map can resolve an instance, it uses the nearest fixture definition in its extension chain, follows requested fixture dependencies and lists automatic fixtures under **Hooks and fixtures**.

Select **Scan folder**, then **Find a node**. Choose a fixture's API request and select **Used by** to see the scenarios that reach it. Fixtures labeled **possible** have a binding the map could not verify. This can happen when a shared handler receives different fixtures across features, a scenario has `@skip` or `@fixme`, a configured step is excluded or uses an unsupported parameter type, tags are dynamic or an override requests its own base value. Check **Fixtures not read** in the scenario setup and **Incomplete call analysis** on the selected step, hook or handler before ruling out a caller.

In a scenario flow, select the step that calls a method on a fixture object. If the fixture is verified and passes a single direct construction to `use`, the step or its named handler links to the called method. For example, `use(new Checkout(request))` can let `cart.pay()` link to `Checkout.pay` and its `POST /payments` call. Select the method to open its declaration or follow the API request. A different call such as `cart.cancel()` follows its own method. If a step or hook can change the fixture, the constructor's prototype or the request client, the map leaves the affected call unresolved.

Unsupported or unreadable setup can add a **Hooks not read** or **Fixtures not read** node. Select it to see where the scanner lost track of setup. The source button is available when the scan could read that file. Global Playwright setup, project dependencies and `test.use` overrides are outside the map's setup sources.

Step matching uses Cucumber expressions and tag expressions in a local worker. Literal tags on a step definition or its local `createBdd` factory can limit matches to scenarios with the relevant feature, rule, scenario, Examples or path tags. Testing and Framework Map both apply Rule tags to child scenarios and Examples rows.

The map reads a literal `matchKeywords: true` from a directly imported or destructured CommonJS `defineBddConfig` call in the root Playwright config. With that setting, `And` and `But` inherit the preceding keyword. An unreadable root config stops the scan. Dynamic settings, multiple configurations, custom parameter types and stateful regular expressions can leave matches incomplete. Check the runner before excluding a test from a regression run.

If a required file exceeds 2 MiB, the notice gives its relative path and byte count. Split the file or leave its path out of the scan. If the combined source exceeds 32 MiB, the notice identifies the next file and the total it would bring the scan to. Choose fewer feature or step paths. Both limits apply to source before the graph is built. Compact storage applies to the generated graph.

The diagram displays up to 100 nodes and shows the visible count. Use search or the inspector's paged lists to find other nodes.

A scan allows up to 30,000 files, 2 MiB per file, 32 MiB of source, 50,000 nodes and 100,000 edges. Step and hook matching has a 10-second limit and a budget of five million matching checks. Large expansions can hit the memory limit sooner. Code inspection checks up to 12,000 source paths, including candidate imports.

The scan stops if a limit prevents it from checking a required step definition, a shared factory that can change step tags or keywords, or the root Playwright config. The map reports gaps when it cannot check optional call or hook imports.

Select **Show logs** to open the Specwright output channel. Framework Map entries report cache use, scan outcomes, duration, graph size, and file, scenario, node and edge counts. For source size failures the log includes the measured bytes and limit. The file name appears only in the map.

If the scan exceeds a file or graph limit, focus on one test, choose fewer paths in **Scan paths** or narrow `playwrightBddRunner.testFilePattern` in Workspace settings, for example to `features/**/*.feature`. If step discovery spans unrelated source directories or the panel reports **Framework Map exceeds the code inspection limit**, narrow `playwrightBddRunner.stepDefinitionPaths` for the selected workspace folder. Keep `playwrightBddRunner.stepDefinitionPaths` and `playwrightBddRunner.stepDefinitionExcludePaths` to 64 globs per setting and 2,048 characters per glob. Select **Refresh** to scan again.
