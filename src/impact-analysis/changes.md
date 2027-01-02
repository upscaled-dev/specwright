# Source changes

Start with a fresh **Framework Map** of the revision after your changes. For each JavaScript, TypeScript, or `.feature` file, supply the text before and after the edit. Use `null` for the missing version of a new or deleted file. The comparison uses only the supplied text and graph. It never reads the workspace or runs your code.

- Use paths relative to the folder you mapped. Git reports paths relative to the repository root.
- Include up to 50 files. Each version of a file can contain up to 512 KiB of source text. The whole request can contain up to 2 MiB of source text.

If none of the paths match, the comparison looks for a changed file whose code matches a mapped file under a different root. A single warning names the first match. Export the map from the repository root or adjust the paths to start at the folder you exported.

## What counts as a change

Editing a mapped `.feature` file selects **every mapped scenario and example in that file**, even if you edited only one scenario.

For code, Impact Analysis compares the syntax of methods and step registrations, including their handler bodies. It matches methods by class and member name, and registrations by keyword and pattern. A registration inside a method or handler counts as part of that code.

The comparison uses the current source line and method column to find nodes in the new map. That lets it distinguish methods on the same line. It ignores the following differences.

- Whitespace, comments, and optional semicolons that leave the syntax unchanged
- The order of methods in a class or registrations in a module
- Type-only imports and the order of imports that name a binding

Adding, removing, or redirecting any other import produces a warning. So does moving a side-effect import past another import.

## Follow a handler to its callers

If several registrations pass the same named handler directly, an edit to that handler can select callers of each mapped registration. Declare the callback at the top level, either as a `function` or as a `const` assigned an arrow or function expression. Pass it to a standalone, top-level `Given`, `When`, `Then`, or `Step` call.

For a callback in the same file, `handlers` lists its display name, file, current declaration line, and affected registration IDs. The path points to the registration.

For an imported callback, scan again in **Framework Map** and export the full graph. The scanner follows static relative named imports and named re-exports, including aliases, for up to 32 modules per chain. It follows imported classes and a local `createBdd` import the same way.

| What changed | How to read the path |
| --- | --- |
| The handler | `changePath` ends at the original declaration, shown as a **Handler** node. Older full maps that label handlers as **Method** can still locate the edit. |
| A mapped class method the handler calls | Supply both versions of the class file. The path passes through the handler declaration and ends at the method, even for a class declared inside the handler. |
| A known API request | Put the request’s node ID in `changedNodeIds`. Look for it directly under the handler or under the method that sends it. |

A handler can be missing if it uses type-only, default, namespace, or dynamic imports, wildcard re-exports, or a registration from a separately imported step factory. Ambiguous paths, missing import candidates, cycles, reassignment, and other unverified uses can also prevent a link.

## Read warnings alongside the results

Always build the graph from the revision after the edit. An old graph can have the same node IDs, titles, and locations as the new one. Matching those fields won’t reveal that the graph is out of date.

Check the files named in warnings, even when you see mapped callers.

- **Missing callers.** Removing a method or registration, changing a step pattern, or editing registration tags can leave former callers out of the new map. Definitions on the same line or with the same keyword and pattern can be ambiguous.
- **Calls within a class.** If the class also calls a changed method through `this.<name>`, the report keeps the mapped callers and adds a warning. The map doesn’t follow calls between methods.
- **Code outside mapped regions.** Indirect calls, class fields, module setup, and imported hook callbacks may have no matching node. You can see a warning for one edit in a module even if the map found callers for another. A registration in an array can select callers and still trigger a warning about the enclosing expression.
- **Unreadable changes.** Check for file removals, unsupported file types, and parse failures.

Check `unresolved.missing` before you choose tests. For example, `Given(('I pay'), handler)` and `Given('I pay', handler)` can compare equal after parsing even if the first form leaves the definition out of the map. The missing step count and warning point to incomplete paths in the new map.

## Static import review

The [optional import review](README.md#review-static-import-cycles) examines the supplied `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, and `.cts` files. It follows top-level value imports, side-effect imports, and named and star re-exports.

- It skips TypeScript declaration files, type-only imports and re-exports, CommonJS `require()` calls, and TypeScript import assignments.
- It reports `import()` expressions as unresolved, even with a literal path.
- Only relative paths qualify. Value imports and re-exports with nonempty import attributes or a `%` in the path count as unsupported.

The review tries the same extensions, directory indexes, and JavaScript-to-TypeScript suffix substitutions as Framework Map. An explicit directory path uses only index candidates. To draw an edge, the review must find exactly one candidate in the same supplied version and parse both files successfully.

Each component lists its files and internal edges with source lines. Repeated imports between the same files share the earliest line. Reports omit source text and import specifiers.

The graph shows static relationships in the supplied files. It can’t tell you how modules initialize at runtime, which code calls a symbol, or what happens outside those files. Impact Analysis still uses the original Framework Map for caller paths and ranking.
