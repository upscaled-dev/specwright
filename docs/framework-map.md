# Framework Map

Open **Specwright > Automation > Framework Map** in a trusted local workspace. If VS Code has several folders open, choose the one to inspect. The map uses saved files in that folder. It runs offline without executing project code, generating tests, or connecting to a model or service.

## Follow a scenario

1. Choose the scenario button and search by title or by a location such as `checkout.feature:10`. The picker shows 25 results per page. Each Scenario Outline row has its own source line.
2. Choose **Gherkin → Code** to start with the first step. The inspector lists background and scenario steps in order. Choose a step to see its definition, or select its card to inspect the Gherkin. Missing and ambiguous steps are labelled. When several definitions match, inspect the candidates before choosing one.
3. Follow a method or API request and select its file and line in the inspector to open the source beside the map. Use **Find a node** to search across the graph.
4. Select **Used by** on a definition, method or request to see the paths leading to it. The preview includes up to three scenarios. **Browse all usages** opens the complete paged list. Choose a scenario to follow its flow.
5. Save edits in the editor and select **Refresh** to rebuild the map. Source navigation and writes are disabled while the map is out of date.

## Save or share a graph

| Action | What it keeps |
| --- | --- |
| **Export** | A passive SVG or JSON of the visible diagram, or full JSON for the selected folder. Choose a new file outside `.specwright`. A preview contains only the displayed nodes and edges. |
| **Storage > Save graph** | The full graph at `.specwright/graph.json`. Review it in source control and commit it if your team wants a shared snapshot. Specwright leaves `capabilities.json` alone. |
| **Storage > Browse saved graph** | A read-only view of a compatible repository snapshot. **Return to live graph** restores navigation to current source. |
| **Storage > Local cache** | An optional copy and last scenario in VS Code workspace storage. It updates on refresh and can open read-only after a failed scan. Turn it off to clear the copy. |

Graph files are plain text. They include labels, example values, relative paths, one-based line numbers and API paths. Source previews stay in the live view. The map masks common credential patterns and omits request query strings. **Review the contents before sharing.** Arbitrary test data, paths and business names can still be sensitive.

Full JSON uses `schemaVersion` 1 and `scope` of `full`. Each node has an ID, type, title, file and line. Edges link node IDs using `from` and `to`. Line changes can change IDs. View exports use `scenario-flow` or `usage-preview` and cannot replace a full snapshot.

Use **Check again** before replacing a different graph. Replacement requires confirmation and a fresh scan. Specwright checks the previous file version and verifies the published file. Incompatible, linked or hand-edited files can be protected from replacement. Coordinate edits by other tools because they can bypass the Specwright write lock. If a crash leaves `.specwright/.graph.lock`, close all writers and inspect the file before moving it aside. It may contain graph data. Retry the operation after resolving the lock.

## What the map can show

The map uses the folder's [feature pattern and step paths](settings.md), including step exclusions. It checks JavaScript and TypeScript registrations against source syntax. It can follow inline step handlers to directly constructed classes, local or relative imports, and literal request calls. Named callbacks can match a definition without providing a further call path. Dynamic routes, indirect calls, runtime fixtures and package aliases may have no link. A graph describes possible source relationships. Use [test results](test-insights.md) to check what actually ran.

A diagram shows up to 100 nodes and reports the visible count. Use the inspector's paged lists or search to reach omitted nodes. A scan allows up to 3,000 files, 2 MiB per file, 32 MiB of source, 50,000 nodes, 100,000 edges and 16 MiB of JSON. Matching has a 10-second limit and a budget of five million step and definition comparisons. Large expansions can reach a memory limit sooner. Optional call inspection can skip oversized or unreadable imports. Narrow the folder's feature pattern or step paths if the scan exceeds a limit.
