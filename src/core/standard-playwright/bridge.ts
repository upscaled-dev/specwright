import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { compileFunction } from "node:vm";
import {
  caseFrom, caseKey, jsonFrom, PROOF_LIMITS, readOperation, requireProof, verifiedSources, writeEvidence,
  type ProofCase, type ProofPermit, type ProofReceipt,
} from "./evidence";

function evaluate(file: string, bytes: Buffer, localRequire: NodeRequire): unknown {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const module = { exports: {} };
  const evaluateSource = compileFunction(source, ["require", "module", "exports", "__filename", "__dirname"], { filename: file });
  evaluateSource(localRequire, module, module.exports, file, path.dirname(file));
  return module.exports;
}

export function loadProofConfig(manifestPath: string, mirrorFile: string, binding: string): unknown {
  const { manifest, directory } = readOperation(manifestPath, binding);
  requireProof(mirrorFile === manifest.mirrorConfig, "the config bridge loaded from an unexpected location.");
  const { config } = verifiedSources(manifest, directory);
  const values = evaluate(manifest.configFile, config, createRequire(manifest.configFile)) as object;
  return {
    ...values,
    testDir: manifest.mirrorRoot,
    testMatch: "**/*.spec.cjs",
    workers: 1,
    timeout: 5_000,
    globalTimeout: PROOF_LIMITS.runMs - 1_000,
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
    readOperation(manifestPath, binding);
    verifiedSources(manifest, directory);
    const raw = jsonFrom(path.join(directory, "permit.json")) as ProofPermit;
    const selected = caseFrom(raw?.selected);
    const actual: ProofCase = {
      id: info.testId,
      project: info.project.name,
      file: info.file,
      titlePath: info.titlePath.slice(1),
      line: info.line,
      column: info.column,
      repeat: info.repeatEachIndex,
    };
    requireProof(raw.token === manifest.token && manifest.selection &&
      caseKey(selected) === caseKey(manifest.selection.selected) && caseKey(selected) === caseKey(actual) &&
      info.titlePath[0] === manifest.titleFile && info.retry >= 0 && info.retry <= manifest.retries &&
      info.workerIndex >= 0 && info.parallelIndex === 0, "the worker's case has no matching operation permit.");
    const receipt: ProofReceipt = {
      permit: { token: raw.token, selected },
      retry: info.retry,
      worker: info.workerIndex,
      parallel: info.parallelIndex,
    };
    writeEvidence(path.join(directory, "receipts", `${info.retry}.json`), receipt);
  });

  evaluate(manifest.specFile, spec, localRequire);
}
