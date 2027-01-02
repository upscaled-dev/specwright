# Standard Playwright execution proof

In **Testing**, choose **Run Playwright Test** to run one eligible TypeScript case. If you can open the source but can’t run it, check the runtime, config, and test declaration below. For instructions, see [Run and stop a standard Playwright case](runs.md#run-and-stop-a-standard-playwright-case).

Use a trusted local workspace with Playwright Test 1.64.0 installed. The config and spec must both resolve Playwright from the workspace’s `node_modules`. The test runs with your permissions, including access to files, subprocesses, and the network.

| Platform | Supported Node.js versions |
| --- | --- |
| macOS arm64 | 22.14.0 or 26.15.1 |
| Linux arm64 | 22.17.1 |

**Testing** starts Node.js from your PATH. Use a `*.config.ts` and `*.spec.ts` pair in a CommonJS package.

The packaged standalone launcher uses the current Node executable. Give it absolute paths to the trusted workspace, config, and spec. It also accepts an isolated CommonJS pair (`*.config.cjs` and `*.spec.cjs`).

## Supported inputs

Use a literal object for the config. You can omit any of these options.

| Option | What you can use |
| --- | --- |
| `testDir` | The config directory or a folder inside it. The spec must be inside `testDir`. |
| `workers` | `1` |
| `projects` | A unique, literal name for each project |
| `repeatEach` | 1 to 3 |
| `retries` | 0 to 2 |

The launcher can’t run configs with dependencies, setup or teardown, sharding, or custom reporters.

```js
module.exports = {
  testDir: 'specs',
  projects: [{ name: 'desktop' }, { name: ' mobile* ' }],
  repeatEach: 2,
  retries: 1
};
```

In either format, call `test` directly and use literal titles. A `test.describe` callback must be synchronous and take no parameters. Use inline test functions. The second parameter can receive TestInfo. The launcher stops before running tests if it finds loops, helpers, hooks, computed registrations, fixture extensions, or titles that depend on runtime values.

For CommonJS, start with `const { test } = require('@playwright/test')`. If you declare the first test parameter, use an empty fixture pattern (`{}`).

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

For TypeScript, import `defineConfig` from `@playwright/test` and use `export default defineConfig(...)` with literal options. In the spec, import `test` and optionally `expect` or the type `TestInfo` from the same package. Keep their original names.

Use matching file extensions. The launcher doesn’t support module-mode TypeScript or additional module imports in the config or test registrations. Remove source URL and source-map directives from both files before loading tests.

In a TypeScript callback, you can ask for `page`, `context`, `browser`, `browserName`, or `request` by name. Use shorthand such as `({ page, browserName }, info: TestInfo) => { … }`. Aliases, computed keys, default values, rest parameters, and custom fixtures aren’t supported.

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

Specwright prepares a private copy of the config and spec bridges. Playwright starts in a separate, empty working directory. Inside the test, `process.cwd()` points to that private directory. The original files still determine `__filename`, `__dirname`, and how relative CommonJS imports resolve.

For TypeScript, Playwright 1.64.0 compiles the verified source snapshots separately in the controller and each worker. Each process uses its own source maps to preserve the original paths and declaration positions. The bridges use a private TypeScript config. They don’t rely on the project’s compiler settings or cached Playwright transforms.

### How Specwright checks the selection

1. Before enabling Run or Debug for a spec, Specwright compares the full list of cases Playwright reports for that file with the declarations in its source. You can still open the source for cases marked **Read-only**.
2. When you run a case, Specwright checks that the config and spec bytes haven’t changed, then collects the cases again. The project, ordered titles, file, line, column, runner ID, and repeat must all match your selection.
3. The generated bridges carry a digest of the full operation manifest, including the case list, selection, and Playwright package path. The required reporter checks the digest before it excludes other cases and issues a permit.
4. The controller and each worker check the manifest and source before evaluating the code. A worker must have the matching permit to enter the test body. This applies to replacement workers on retries too.

### How Specwright checks the result

Collection requires the reporter and the CLI exit status. For a run, Specwright also checks each worker attempt’s receipt against the Playwright JSON report, including the outcome and errors. It then checks the operation and original source again. Missing, corrupt, or conflicting records prevent verification.

**Test Results** can show verified passes, failures, timeouts with a worker receipt, and retries whose records agree. Specwright can’t verify interrupted attempts, skips, or expected failures.

### Debugging and limits

With **Debug Playwright Test**, the selected worker checks its permit before opening a loopback inspector. It has 20 seconds to resume after debugger startup, recheck the permit and source, and record that it’s ready to enter the test. Debug allows one attempt and checks outcomes the same way as Run. Time at breakpoints counts toward the five-minute limit.

| Resource | Limit |
| --- | --- |
| Source per file | 64 KiB |
| Cases per file, including projects and repeats | 256 |
| Projects per file | 8 |
| Nested suites per file | 8 |
| Each name | 512 bytes |
| Child output and inline attachments combined | 4 MiB |
| Reporter step events | 2,048 |
| Child deadline for a normal run | 30 seconds |
| JSON report read | 16 MiB |

Use **Cancel Test Run** in Testing to stop that run. Cancellation revokes the operation through its individual cancellation token. Specwright removes the private files after the child process finishes and waits for cleanup before launching another test.