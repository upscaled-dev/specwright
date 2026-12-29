# Framework Map

Open **Specwright > Automation > Framework Map** in a trusted local workspace. If VS Code has several folders open, choose the one to inspect. The map uses saved files in that folder. It runs offline without executing project code, generating tests, or connecting to a model or service.

## Follow a scenario

1. Choose the scenario button and search by title or by a location such as `checkout.feature:10`. The picker shows 25 results per page. Each Scenario Outline row has its own source line.
2. Choose **Gherkin → Code** to start with the first step. The inspector lists background and scenario steps in order. Choose a step to see its definition, or select its card to inspect the Gherkin. Missing and ambiguous steps are labelled. When several definitions match, inspect the candidates before choosing one.
3. Open a hook or fixture under **Hooks and fixtures**, or follow a handler, method or API request. Select its file and line in the inspector to open the source beside the map. Use **Find a node** to search across the graph.
4. Select **Used by** on a definition, hook, handler, fixture, method or request to see the paths leading to it. The preview includes up to three scenarios. **Browse all usages** opens the complete paged list. Choose a scenario to follow its flow.
5. Save edits in the editor and select **Refresh** to rebuild the map. Source navigation and writes are disabled while the map is out of date.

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
| **Storage > Local cache** | An optional copy and last scenario in VS Code workspace storage. It updates on refresh and can open read-only after a failed scan. Turn it off to clear the copy. |

Graph files are plain text. They include labels, example values, relative paths, one-based line numbers and API paths. Source previews stay in the live view. The map masks common credential patterns and omits request query strings. **Review the contents before sharing.** Arbitrary test data, paths and business names can still be sensitive.

Full JSON uses `schemaVersion` 2 and `scope` of `full`. Version 2 includes hooks, fixtures and call-gap counts. An open version 1 file shows calls as unrecorded. Each node has an ID, type, title, file and line. Edges link node IDs using `from` and `to`. Line changes can change IDs. View exports use `scenario-flow` or `usage-preview` and cannot replace a full snapshot.

Nodes with a valid direct `@SW_CASE_` tag include a `caseIdentity.id`. Example nodes with that tag also include the one-based `caseIdentity.outlineLine` and, when declared in a single `sw_example_id` column with a valid value, `caseIdentity.example`. The [offline example move review](../src/impact-analysis/README.md#review-moved-examples) uses this metadata to reconnect a reviewed outline row across two exports.

Step definitions, hooks, handlers, fixtures and methods can have `callGaps`. The `unclassifiedCalls` count covers calls without a verified link, such as a method on an object provided by a fixture. The `skippedBodies` count covers nested scopes such as a `test.step` callback. The `uninspectedBodies` count covers bodies the scanner could not verify or read. Each node contributes its counts once, even when several scenarios use it. Refresh and export both graphs with version 2 before reviewing caller removals. [Offline caller review](../src/impact-analysis/README.md#review-removed-caller-relationships)

Use **Check again** before replacing a different graph. Replacement requires confirmation and a fresh scan. Specwright checks the previous file version and verifies the published file. Incompatible, linked or hand-edited files can be protected from replacement. Coordinate edits by other tools because they can bypass the Specwright write lock. While another window saves, `.specwright/.graph.lock` blocks your save and the notice names it. If a crash leaves that file behind, the next save or cache clear replaces it once it is at least four minutes old. The same applies to a `.graph.lock.breaking` directory left by a crash during that cleanup. If the notice stays after that, delete the path it names. On a drive without hard links, a crash during the first save can also leave an incomplete `graph.json`, which is protected until you delete it. The workspace folder can be opened through a link, but `.specwright` and the files in it cannot be links.

## What the map can show

The map applies the workspace's [feature pattern](settings.md#execution) and the selected folder's [step paths and exclusions](settings.md#authoring). Feature, step and setup discovery skip `.vscode-test` and `.claude/worktrees` subtrees inside the selected folder.

The map checks JavaScript and TypeScript registrations against source syntax. A top-level registration can link to a verified file-local function or function-valued `const`, or to one from a static relative import. The original declaration is shown as a **Handler** between the step definition and its calls. Inline and named handlers can link to methods on directly constructed classes and to API requests. A method can also link to its own API requests. A request whose URL is a template with a fixed start shows each variable path segment as `[...]`, as in `GET /orders/[...]`. A URL that starts with a variable or has a variable host has no link. A property read that could run a getter counts under `unclassifiedCalls`. The graph describes possible source relationships. Use [test results](test-insights.md) to check what actually ran.

For setup, the map also reads the literal `steps` globs and `importTestFrom` files in the root Playwright BDD config and follows relative side-effect imports. Hooks apply to scenarios that match their tags, including tags from the hook path and the `createBdd` options. Auto fixtures apply to the feature files using their test instance. A step or hook can link to fixtures it requests by name, including fixtures needed by those fixtures. Fixture names can link to definitions in more than one test instance.

Unsupported or unreadable setup can add a **Hooks not read** or **Fixtures not read** node. Select it to see where the scanner lost track of setup. The source button is available when the scan could read that file. Global Playwright setup, project dependencies and `test.use` overrides are outside the map's setup sources.

Step matching runs in a local worker using Cucumber expressions and tag expressions. Literal tags on a step definition or its local `createBdd` factory can restrict matching to scenarios with the relevant feature, rule, scenario, Examples or path tags. Testing and the Framework Map both include Rule tags on child scenarios and Examples rows. The map reads a literal `matchKeywords: true` in a directly imported or destructured CommonJS `defineBddConfig` call in the root Playwright config. In that mode, `And` and `But` inherit the preceding keyword. An unreadable root config stops the scan. Dynamic settings, multiple configurations, custom parameter types and stateful regular expressions can give incomplete results. Check the runner before excluding a test from a regression run.

A diagram shows up to 100 nodes and reports the visible count. Use the inspector's paged lists or search to reach omitted nodes. A scan allows up to 30,000 files, 2 MiB per file, 32 MiB of source, 50,000 nodes, 100,000 edges and 16 MiB of JSON. Matching has a 10-second limit and a budget of five million matching checks for steps and hooks. Large expansions can reach a memory limit sooner. Code inspection can check up to 12,000 source paths, including candidate imports. The scan stops if the limits prevent inspection of required step definitions, shared factories that can change step tags or keywords, or the root Playwright config. The map reports gaps when optional call or hook imports cannot be inspected.

If the scan exceeds the file limit, narrow `playwrightBddRunner.testFilePattern` in Workspace settings, for example to `features/**/*.feature`. If step discovery spans unrelated source directories or the panel reports **Framework Map exceeds the code inspection limit**, narrow `playwrightBddRunner.stepDefinitionPaths` for the selected workspace folder. Keep `playwrightBddRunner.stepDefinitionPaths` and `playwrightBddRunner.stepDefinitionExcludePaths` to 64 globs per setting and 2,048 characters per glob. Select **Refresh** to scan again.
