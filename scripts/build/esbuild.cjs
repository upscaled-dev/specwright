const esbuild = require("esbuild");
const { copyFile, mkdir } = require("node:fs/promises");
const path = require("node:path");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
  name: "esbuild-problem-matcher",

  setup(build) {
    build.onStart(() => {
      console.log("[watch] build started");
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        console.error(
          `    ${location.file}:${location.line}:${location.column}:`
        );
      });
      console.log("[watch] build finished");
    });
  },
};

async function main() {
  await mkdir("dist", { recursive: true });
  await Promise.all(["codicon.css", "codicon.ttf"].map((asset) =>
    copyFile(path.join("node_modules", "@vscode", "codicons", "dist", asset), path.join("dist", asset))
  ));
  const nodeContext = await esbuild.context({
    entryPoints: {
      extension: "src/extension.ts",
      "specwright-live-reporter": "src/test-providers/specwright-live-reporter.ts",
      "playwright-cli-bootstrap": "src/core/playwright-cli-bootstrap.ts",
      "standard-playwright-proof": "src/core/standard-playwright/proof.ts",
      "standard-playwright-proof-bridge": "src/core/standard-playwright/bridge.ts",
      "standard-playwright-proof-reporter": "src/core/standard-playwright/reporter.ts",
      "standard-playwright-collection-reporter": "src/core/standard-playwright/collection-reporter.ts",
      "project-search-worker": "src/impact-analysis/project-search-worker.ts",
      "framework-map-worker": "src/framework-map/worker.ts",
    },
    bundle: true,
    format: "cjs",
    minify: production,
    // "linked" writes dist/*.map with a sourceMappingURL comment; .vscodeignore
    // excludes the maps from the VSIX, and the retained CI artifact stays attachable.
    sourcemap: production ? "linked" : true,
    sourcesContent: false,
    platform: "node",
    outdir: "dist",
    external: ["vscode"],
    logLevel: "silent",
    plugins: [
      /* add to the end of plugins array */
      esbuildProblemMatcherPlugin,
    ],
  });
  const webviewContext = await esbuild.context({
    entryPoints: {
      "coverage-board": "src/webview/coverage-board.ts",
      "traceability-view": "src/webview/traceability-view.ts",
      "xray-setup": "src/webview/xray-setup.ts",
      "defects": "src/webview/defects.ts",
      "test-insights": "src/webview/test-insights.ts",
      "framework-map": "src/webview/framework-map.ts",
      "impact-review": "src/webview/impact-review.ts",
      "project-search": "src/webview/project-search.ts",
      "story-explorer": "src/webview/story-explorer.ts",
    },
    bundle: true,
    format: "iife",
    minify: production,
    sourcemap: production ? "linked" : true,
    sourcesContent: false,
    platform: "browser",
    outdir: "dist",
    logLevel: "silent",
    plugins: [esbuildProblemMatcherPlugin],
  });
  if (watch) {
    await Promise.all([nodeContext.watch(), webviewContext.watch()]);
  } else {
    await Promise.all([nodeContext.rebuild(), webviewContext.rebuild()]);
    await Promise.all([nodeContext.dispose(), webviewContext.dispose()]);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
