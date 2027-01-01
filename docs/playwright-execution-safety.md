# Standard Playwright execution proof

Specwright uses this guarded launcher to run one supported TypeScript declaration from **Run Playwright Test** in VS Code **Testing**. The packaged standalone launcher also supports an isolated CommonJS spec. [Run and stop a standard Playwright case](runs.md#run-and-stop-a-standard-playwright-case)

The launcher uses locally installed Playwright Test 1.64.0. It admits arm64 macOS with Node 22.14.0 or 26.15.1, and arm64 Linux with Node 22.17.1. The Testing action starts standalone Node.js on PATH. The packaged standalone launcher uses the current Node executable and takes absolute paths for a trusted workspace and a matching config and spec pair. Use `*.config.cjs` and `*.spec.cjs` for CommonJS, or `*.config.ts` and `*.spec.ts` for TypeScript in a CommonJS package scope. Both files must resolve the installation through the workspace's `node_modules`.

## Supported inputs

The config supplies a literal object. It accepts `testDir`, `workers: 1`, `projects` containing unique literal names, `repeatEach` from 1 to 3, and `retries` from 0 to 2. The spec must lie inside `testDir`, which may be the config directory or a directory inside it. Every option is optional. Dependencies, setup and teardown, sharding and custom reporters are outside the grammar.

```js
module.exports = {
  testDir: 'specs',
  projects: [{ name: 'desktop' }, { name: ' mobile* ' }],
  repeatEach: 2,
  retries: 1
};
```

The CommonJS spec starts with `const { test } = require('@playwright/test')`. Both source formats admit direct calls to `test` and synchronous `test.describe` blocks with zero parameters. Names are literal strings. Tests use inline functions and may receive a TestInfo parameter. CommonJS tests use an empty fixture pattern when they declare the first parameter. Loops, helpers, hooks, computed registrations, fixture extensions and runtime-dependent titles cause refusal before launch.

```js
const { test } = require('@playwright/test');
test.describe('Checkout', () => {
  test('Pay', ({}, info) => {
    const fs = require('node:fs');
    const path = require('node:path');
    fs.appendFileSync(path.join(__dirname, 'body.log'), JSON.stringify({
      project: info.project.name,
      file: info.file,
      line: info.line,
      id: info.testId,
      repeat: info.repeatEachIndex
    }) + '\n');
  });
});
```

For TypeScript, import `defineConfig` from `@playwright/test` and default-export `defineConfig` called with the literal options. The spec imports `test` and may also import `expect` or the type `TestInfo` from `@playwright/test`. Use the original names in these imports. Module-mode TypeScript, mixed source extensions and additional module imports in the config or spec registrations are outside the proof. Remove source URL and source-map directives from both TypeScript files before collecting.

TypeScript test callbacks can destructure `page`, `context`, `browser`, `browserName` and `request` by name. Use shorthand such as `({ page, browserName }, info: TestInfo) => { … }`. Aliases, computed keys, default values, rest parameters and custom fixtures are outside the proof.

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: 'specs', repeatEach: 2 });
```

```ts
// specs/checkout.spec.ts
import { test, expect, type TestInfo } from '@playwright/test';

test.describe('Checkout', () => {
  test('Pay', ({ browserName }, info: TestInfo) => {
    const title: string = info.title;
    expect(title).toBe('Pay');
    expect(browserName).toBe('chromium');
  });
});
```

## Selection and acceptance evidence

The proof launcher prepares a private mirror containing the admitted config and spec bridges. Playwright starts from a separate empty working directory. Source-level `__filename`, `__dirname` and relative CommonJS imports resolve from the original files. `process.cwd()` stays private throughout the launch, including during the selected body.

For TypeScript, the installed Playwright 1.64.0 transform compiles the verified source snapshots afresh in the controller and every worker. Each process uses the source maps from its own transform to preserve the original paths and declaration positions. The generated bridges use a private TypeScript config. Project compiler settings and cached Playwright transforms are outside the proof.

Collection checks the installed CLI's complete case inventory against the parsed declarations. Execution checks the same config and spec bytes, recollects the inventory and requires an exact match for the selected project, ordered titles, file, line, column, runner ID and repeat. The generated bridges carry a digest of the complete operation manifest, including the inventory, requested selection and Playwright package path. The mandatory reporter checks that digest before excluding other cases and issuing a permit. Every controller and worker checks the manifest and source before evaluating it. Each worker, including a replacement worker for a retry, needs the matching permit before entering the body.

Collection uses the mandatory reporter and the CLI exit. Execution also requires a receipt from every worker attempt and agreement with the Playwright run JSON, including the reported outcome and errors. The launcher checks the operation and original source again after reading the evidence. A missing, corrupt or inconsistent record refuses the result. The proof accepts ordinary passes, failures, timeouts with a worker receipt, and reconciled retries. Interrupted attempts, skips and expected failures receive no supported result.

In **Debug Playwright Test**, the selected worker opens a loopback inspector after it verifies the permit. The worker has 20 seconds to resume from debugger startup, recheck the permit and sources, and record that it is ready to enter the body. Debug uses one attempt and the same outcome checks as Run. The run has a five-minute limit including breakpoint pauses.

Per file, the proof admits up to 64 KiB of source, 256 cases across projects and repeats, eight projects and eight nested suites. It limits each name to 512 bytes, the child output and inline attachments to a shared 4 MiB reporter budget, and reporter step events to 2,048. It uses a 30-second child deadline and the existing 16 MiB JSON report read limit. Cancellation revokes the operation and teardown must settle before another proof launches. The launcher cleans up the private files after the child finishes.

The selected test body runs with the user's permissions. Its filesystem, subprocess and network effects follow the code in that body. Use a trusted local installation and isolated specs. Standard Playwright cases appear in VS Code Testing, and Test Results displays outcomes for supported cases. Stop uses the cancellation token for that individual Testing run.
