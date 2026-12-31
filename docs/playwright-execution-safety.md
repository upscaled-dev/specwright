# Standard Playwright execution proof

The extension package includes an internal experiment for collecting and running one declaration from an isolated CommonJS spec. It has no Specwright controls or connections to VS Code Testing, Debug or Defects.

The proof uses locally installed Playwright Test 1.64.0. It admits arm64 macOS with Node 22.14.0 or 26.15.1, and arm64 Linux with Node 22.17.1. The caller chooses absolute paths for a trusted workspace, a `*.config.cjs` file and a `*.spec.cjs` file. The installation must be reachable from both files through the workspace's `node_modules`. The launcher uses the current standalone Node executable.

## Supported inputs

The config exports a literal object. It accepts `testDir`, `workers: 1`, `projects` containing unique literal names, `repeatEach` from 1 to 3, and `retries` from 0 to 2. The spec must lie inside `testDir`, which may be the config directory or a directory inside it. Every option is optional. Dependencies, setup and teardown, sharding and custom reporters are outside the grammar.

```js
module.exports = {
  testDir: 'specs',
  projects: [{ name: 'desktop' }, { name: ' mobile* ' }],
  repeatEach: 2,
  retries: 1
};
```

The spec starts with `const { test } = require('@playwright/test')`. It then admits direct calls to `test` and synchronous `test.describe` blocks with zero parameters. Names are literal strings. Each test uses an inline function with no fixtures and, optionally, a TestInfo parameter. Loops, helpers, hooks, computed registrations, fixture extensions and runtime-dependent titles cause refusal before launch.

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

## Selection and acceptance evidence

The proof launcher prepares a private mirror containing the admitted config and spec bridges. Playwright starts from a separate empty working directory. Source-level `__filename`, `__dirname` and relative CommonJS imports resolve from the original files. `process.cwd()` stays private throughout the launch, including during the selected body.

Collection checks the installed CLI's complete case inventory against the parsed declarations. Execution checks the same config and spec bytes, recollects the inventory and requires an exact match for the selected project, ordered titles, file, line, column, runner ID and repeat. The generated bridges carry a digest of the complete operation manifest, including the inventory, requested selection and Playwright package path. The mandatory reporter checks that digest before excluding other cases and issuing a permit. Every controller and worker checks the manifest and source before evaluating it. Each worker, including a replacement worker for a retry, needs the matching permit before entering the body.

Collection uses the mandatory reporter and the CLI exit. Execution also requires a receipt from every worker attempt and agreement with the Playwright run JSON, including the reported outcome and errors. The launcher checks the operation and original source again after reading the evidence. A missing, corrupt or inconsistent record refuses the result. The proof accepts ordinary passes, failures, timeouts with a worker receipt, and reconciled retries. Interrupted attempts, skips and expected failures receive no supported result.

Per file, the proof admits up to 64 KiB of source, 256 cases across projects and repeats, eight projects and eight nested suites. It limits each name to 512 bytes, the child output and inline attachments to a shared 4 MiB reporter budget, and reporter step events to 2,048. It uses a 30-second child deadline and the existing 16 MiB JSON report read limit. Cancellation revokes the operation and teardown must settle before another proof launches. The launcher cleans up the private files after the child finishes.

The selected test body runs with the user's permissions. Its filesystem, subprocess and network effects follow the code in that body. Keep these checks to a trusted local installation and an isolated fixture. Native VS Code Testing, Debug, Stop and Windows remain outside this experiment.
