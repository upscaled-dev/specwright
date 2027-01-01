import * as fs from "node:fs";
import * as inspector from "node:inspector";
import { createRequire } from "node:module";
import * as path from "node:path";
import { compileFunction } from "node:vm";
import {
  caseFrom, caseKey, isProofInspectorUrl, jsonFrom, PROOF_DEBUG, PROOF_LIMITS, readOperation, record,
  requireProof, supportsProofRuntime, verifiedSources, writeDebugEvidence, writeEvidence,
  type ProofCase, type ProofPermit, type ProofReceipt,
} from "./evidence";

function transformTypeScript(source: string, file: string, testPackage: string): string {
  const runner = createRequire(testPackage).resolve("playwright/package.json");
  const fromRunner = createRequire(runner);
  const { babelTransform } = fromRunner(path.join(path.dirname(runner), "lib", "transform", "babelBundle.js")) as {
    babelTransform(text: string, filename: string, esm: false, plugins: [], jsx: undefined): { code?: string; map?: object } | null;
  };
  const result = babelTransform(source, file, false, [], undefined);
  requireProof(typeof result?.code === "string" && result.map, "the installed TypeScript transform returned incomplete output.");
  const map = result.map;
  const { sourceMapSupport } = fromRunner("playwright-core/lib/utilsBundle") as {
    sourceMapSupport: { install(options: {
      handleUncaughtExceptions: false;
      retrieveSourceMap(url: string): { url: string; map: object } | null;
    }): void };
  };
  // Keep the map from this transform alongside its code, independent of the runner's cache.
  sourceMapSupport.install({
    handleUncaughtExceptions: false,
    retrieveSourceMap: (url) => (url === file ? { url, map } : null),
  });
  return result.code;
}

function evaluate(file: string, bytes: Buffer, localRequire: NodeRequire, testPackage: string): unknown {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const code = file.endsWith(".ts") ? transformTypeScript(source, file, testPackage) : source;
  const module = { exports: {} };
  const evaluateSource = compileFunction(code, ["require", "module", "exports", "__filename", "__dirname"], { filename: file });
  evaluateSource(localRequire, module, module.exports, file, path.dirname(file));
  return module.exports;
}

export function loadProofConfig(manifestPath: string, mirrorFile: string, binding: string): unknown {
  requireProof(supportsProofRuntime(), "this Node and platform combination is outside the proof.");
  const { manifest, directory } = readOperation(manifestPath, binding);
  requireProof(mirrorFile === manifest.mirrorConfig, "the config bridge loaded from an unexpected location.");
  const { config } = verifiedSources(manifest, directory);
  const exported = record(evaluate(manifest.configFile, config, createRequire(manifest.configFile), manifest.testPackage));
  const values = manifest.configFile.endsWith(".ts") ? record(exported?.["default"]) : exported;
  requireProof(values, "the config bridge did not load a config object.");
  return {
    ...values,
    ...(manifest.debug ? { retries: 0 } : {}),
    testDir: manifest.mirrorRoot,
    testMatch: `**/*.spec${path.extname(manifest.specFile)}`,
    workers: 1,
    timeout: manifest.debug ? PROOF_DEBUG.runMs : 5_000,
    globalTimeout: manifest.debug ? PROOF_DEBUG.runMs : PROOF_LIMITS.runMs - 1_000,
    outputDir: path.join(directory, "output"),
    preserveOutput: "never",
    updateSnapshots: "none",
    captureGitInfo: { commit: false, diff: false },
    reporter: [
      [manifest.reporter, { manifestPath, binding }],
      ...(manifest.selection ? [["json", { outputFile: path.join(directory, "report.json") }]] : []),
    ],
  };
}

export function loadProofSpec(manifestPath: string, mirrorFile: string, binding: string): void {
  requireProof(supportsProofRuntime(), "this Node and platform combination is outside the proof.");
  const { manifest, directory } = readOperation(manifestPath, binding);
  requireProof(mirrorFile === manifest.mirrorSpec, "the spec bridge loaded from an unexpected location.");
  const { spec } = verifiedSources(manifest, directory);
  const localRequire = createRequire(manifest.specFile);
  requireProof(fs.realpathSync(localRequire.resolve("@playwright/test")) === manifest.testPackage,
    "the spec resolved a different Playwright installation.");
  const { test } = localRequire("@playwright/test") as typeof import("@playwright/test");

  // Register before the first declaration in every loader and worker. Playwright runs this hook
  // before its selected test function, including after spawning a replacement worker for a retry.
  test.beforeEach(({}, info) => {
    const actual: ProofCase = {
      id: info.testId,
      project: info.project.name,
      file: info.file,
      titlePath: info.titlePath.slice(1),
      line: info.line,
      column: info.column,
      repeat: info.repeatEachIndex,
    };
    function verifyPermit(): ProofPermit {
      readOperation(manifestPath, binding);
      verifiedSources(manifest, directory);
      const raw = jsonFrom(path.join(directory, "permit.json")) as ProofPermit;
      const selected = caseFrom(raw?.selected);
      requireProof(raw.token === manifest.token && manifest.selection &&
        caseKey(selected) === caseKey(manifest.selection.selected) && caseKey(selected) === caseKey(actual) &&
        info.titlePath[0] === manifest.titleFile && info.retry >= 0 && info.retry <= manifest.retries &&
        info.workerIndex >= 0 && info.parallelIndex === 0, "the worker's case has no matching operation permit.");
      return { token: raw.token, selected };
    }
    let permit = verifyPermit();
    if (manifest.debug) {
      inspector.open(0, "127.0.0.1");
      const url = inspector.url();
      requireProof(isProofInspectorUrl(url), "the selected worker did not open a loopback debugger.");
      writeDebugEvidence(path.join(directory, PROOF_DEBUG.endpoint), { ...permit, url });
      inspector.waitForDebugger();
      permit = verifyPermit();
    }
    const receipt: ProofReceipt = {
      permit,
      retry: info.retry,
      worker: info.workerIndex,
      parallel: info.parallelIndex,
    };
    writeEvidence(path.join(directory, "receipts", `${info.retry}.json`), receipt);
    if (manifest.debug) {writeDebugEvidence(path.join(directory, PROOF_DEBUG.resumed), permit);}
  });

  evaluate(manifest.specFile, spec, localRequire, manifest.testPackage);
}
