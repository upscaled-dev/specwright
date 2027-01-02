import { configDefaults, defineConfig } from "vitest/config";
import * as path from "node:path";
import { browserClientCoveragePlugin } from "./src/test/unit/helpers/browser-client-bundle.mts";

const nativeProcessTests = [
  "src/test/unit/bounded-command-runner.test.ts",
  "src/test/unit/execution-gateway.test.ts",
  "src/test/unit/playwright-cli-cancellation.test.ts",
  "src/test/unit/standard-playwright-discovery.test.ts",
  "src/test/unit/standard-playwright-proof.test.ts",
  "src/test/unit/test-executor-debug.test.ts",
];

/**
 * Vitest config for unit tests. Unit tests live under src/test/unit and alongside the standalone impact engine.
 *
 * VS Code's `vscode` module is only available at extension runtime, so we alias it to a tiny
 * stub for tests. Anything beyond what the stub exposes will throw; code
 * that uses real VS Code APIs belongs in integration tests (npm run test:integration).
 */
export default defineConfig({
  plugins: [browserClientCoveragePlugin()],
  test: {
    environment: "node",
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/test/unit/**/*.test.ts", "src/impact-analysis/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...nativeProcessTests],
        },
      },
      {
        extends: true,
        test: {
          name: "native-process",
          include: nativeProcessTests,
          // Tests share the host process inventory. A fixture's deliberate orphan can appear in another Stop.
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/test/**", "src/impact-analysis/**/*.test.ts", "src/extension.ts"],
      thresholds: {
        lines: 95,
        statements: 95,
        functions: 95,
        branches: 95,
      },
    },
  },
  resolve: {
    alias: {
      vscode: path.resolve(import.meta.dirname, "src/test/__mocks__/vscode.ts"),
    },
  },
});
