# Contributing

To try a change in VS Code, run Specwright from this checkout. The sample project uses [playwright-bdd](https://vitalets.github.io/playwright-bdd/) and runs `npx bddgen && npx playwright test`.

## Setup

```bash
npm install
npm run watch    # esbuild bundle + tsc in parallel
```

Open the repository in VS Code, select **Run Extension**, and press **F5**. In the new Extension Development Host, open this repository and select **Testing**. Use the sample [features](features/) and [Playwright config](playwright.config.ts) to try a scenario.

The standard Playwright preview has its own dependencies. [Set up the sample project](docs/runs.md#preview-standard-playwright-from-this-repository), then choose **Preview Standard Playwright** in [Run and Debug](.vscode/launch.json).

## Project layout

[Project layout](docs/development.md#project-layout) shows where to find each part of the extension.

## Testing

```bash
npm test           # vitest run (unit tests)
npm run test:watch # vitest in watch mode
npm run test:coverage
```

Put unit tests in [src/test/unit/](src/test/unit/). [Vitest](vitest.config.mts) loads a [stub](src/test/__mocks__/vscode.ts) when a test imports `vscode`.

When you can, keep the logic in a function you can test without starting VS Code. These tests show how to do that.

- [shell.ts](src/utils/shell.ts) → [shell.test.ts](src/test/unit/shell.test.ts)
- [command-builder.ts](src/core/command-builder.ts) → [command-builder.test.ts](src/test/unit/command-builder.test.ts) (uses a typed config stub instead of importing `ExtensionConfig`)
- [playwright-json-parser.ts](src/utils/playwright-json-parser.ts) → [playwright-json-parser.test.ts](src/test/unit/playwright-json-parser.test.ts)

## Integration tests

```bash
npm run test:integration
```

Use [integration tests](src/test/integration/) for behavior that depends on VS Code itself, such as registering run profiles or populating a `TestController` with `TestItem` entries. The script compiles the suite with [tsconfig.integration.json](tsconfig.integration.json) and opens the [fixture workspace](src/test/integration/fixtures/workspace/) in VS Code.

The suites check `scenarioByTestId` across all five ways of grouping tests. They also cover when providers start and stop, when discovery runs, how Test Explorer registers run profiles, and how Specwright manages traceability evidence and webviews.

The first run downloads about 210 MB into `.vscode-test/`, which Git ignores. Allow roughly an extra minute. Later runs use the cached copy.

On macOS and Windows, a VS Code window opens briefly while the tests run.

On Linux without a display, run `xvfb-run npm run test:integration`. [CI](.github/workflows/ci.yml) also uses `xvfb` on Linux. For each pull request and push to `main`, CI checks types, runs lint and Vitest, and runs integration tests on Ubuntu, Windows, and macOS.

Some shells export `ELECTRON_RUN_AS_NODE` globally. That prevents Electron from starting normally, so [runTest.ts](src/test/integration/runTest.ts) unsets it before launch. Keep that step in place.

To debug a test, set a breakpoint in the test or extension code, select [Extension Tests](.vscode/launch.json), and press **F5**.

## Type-checking and lint

```bash
npm run check-types
npm run lint
npm run lint:fix
```

The strict checks in `tsconfig.json` include `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and `noPropertyAccessFromIndexSignature`. Use `field?: T | undefined` when callers need to pass `undefined` explicitly.

## Build and package

```bash
npm run build          # clean + check-types + lint + esbuild
npm run build:prod     # check-types + lint + vitest + esbuild --production
npm run package:vsix   # clean + build:prod + patch-bump version + vsce package into packages/ (filename stamped with version + git sha + dirty marker)
npm run release        # bump version (package.json + package-lock.json), update CHANGELOG, package, commit, tag (scripts/release.mjs)
```

To preview a release without changing files, run `npm run release:dry-run`. Choose `release:patch`, `release:minor`, or `release:major` to set the version bump.

Esbuild bundles [src/extension.ts](src/extension.ts) as `dist/extension.js` and the live Playwright reporter as `dist/specwright-live-reporter.js`. VS Code supplies the external `vscode` module at runtime.

## Adding a setting

1. Add the JSON schema entry under `contributes.configuration.properties.playwrightBddRunner.<name>` in [package.json](package.json).
2. Add a getter on [ExtensionConfig](src/core/extension-config.ts) so the rest of the codebase reads it through one place.
3. If it affects command construction, thread it through [CommandBuilder](src/core/command-builder.ts).

## Adding a command

1. Add the entry under `contributes.commands` in [package.json](package.json) with `playwrightBddRunner.<verb>`.
2. Register the handler in [CommandManager.registerCommands()](src/commands/command-manager.ts).
3. If the command should appear in a menu, add it under the matching `contributes.menus.*` entry.

Check that the command ID in `package.json` matches the one in `CommandManager.registerCommands()`. A menu item needs a registered handler, and users need a way to reach that handler.

## Style

- No emojis in code, comments, or commit messages unless specifically requested.
- Use comments to explain decisions a reader can’t infer from the code.
- Prefer narrow, focused tests over broad scenarios. Unit tests should not require launching VS Code.
- When fixing a bug, write a test that fails without the fix.

## Commit messages

Commitlint checks [Conventional Commits](https://www.conventionalcommits.org/). Write the subject in lowercase and choose the prefix that fits your change.

- `feat:` new functionality
- `fix:` bug fixes
- `refactor:` no behavior change
- `chore:` build/tooling/dependency bumps
- `docs:` documentation only
- `test:` test-only changes
