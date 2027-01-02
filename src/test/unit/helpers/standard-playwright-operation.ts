import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
  bridgeSource, evidenceText, proofDigest, PROOF_TSCONFIG, PROOF_VERSION, writeEvidence, writePrivate,
  type ProofAttempt, type ProofCase, type ProofManifest,
} from "../../../core/standard-playwright/evidence";
import { admitSpec } from "../../../core/standard-playwright/source-policy";

const fromRepo = createRequire(__filename);

export function copyPlaywrightPackages(root: string): void {
  for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
    const source = path.dirname(fromRepo.resolve(`${name}/package.json`));
    fs.cpSync(source, path.join(root, "node_modules", name), { recursive: true });
  }
}

export function operationFixture(directory: string, options: { selection?: boolean; debug?: boolean; typescript?: boolean } = {}) {
  const root = path.join(directory, "workspace");
  const mirrorRoot = path.join(directory, "mirror");
  const extension = options.typescript ? "ts" : "cjs";
  const titleFile = `checkout.spec.${extension}`;
  const configFile = path.join(root, `playwright.config.${extension}`);
  const specFile = path.join(root, titleFile);
  const mirrorConfig = path.join(mirrorRoot, path.basename(configFile));
  const mirrorSpec = path.join(mirrorRoot, titleFile);
  const manifestPath = path.join(directory, "operation.json");
  const reporter = path.join(directory, "reporter.cjs");
  const bridge = path.join(directory, "bridge.cjs");
  const testPackage = fs.realpathSync(fromRepo.resolve("@playwright/test"));
  const config = options.typescript
    ? "import { defineConfig } from '@playwright/test';\nexport default defineConfig({retries: 2});\n"
    : "module.exports = {retries: 2};\n";
  const spec = [
    options.typescript ? "import { test } from '@playwright/test';" : "const { test } = require('@playwright/test');",
    "test.describe('checkout', () => {",
    "  test('pays for the order', () => {});",
    "  test('leaves the cart unchanged', () => {});",
    "});",
  ].join("\n");
  const declarations = admitSpec(Buffer.from(spec), options.typescript === true);
  const cases: ProofCase[] = declarations.map((declaration, index) => ({
    ...declaration, id: `${"a".repeat(20)}-${String(index).padStart(20, "0")}`, file: specFile, project: "", repeat: 0,
  }));
  const [selected, sibling] = cases;
  if (!selected || !sibling) {throw new Error("Expected two declarations in checkout fixture.");}
  const identity = { configFile, specFile, configDigest: proofDigest(config), specDigest: proofDigest(spec) };
  const inventory = { ...identity, cases };
  const manifest: ProofManifest = {
    ...identity, testPackage, bridge, reporter, mirrorConfig, mirrorSpec, mirrorRoot, titleFile,
    token: "checkout-operation", projects: [""], repeats: 1, retries: options.debug ? 0 : 2, declarations,
    ...(options.debug ? { debug: true } : {}),
    ...(options.selection ? { selection: { inventory, selected } } : {}),
  };
  fs.mkdirSync(root);
  fs.mkdirSync(mirrorRoot);
  fs.mkdirSync(path.join(directory, "receipts"));
  writePrivate(configFile, config);
  writePrivate(specFile, spec);
  writePrivate(path.join(directory, "active"), manifest.token);
  writePrivate(path.join(directory, "config.source"), config);
  writePrivate(path.join(directory, "spec.source"), spec);
  if (options.typescript) {
    writePrivate(path.join(root, "package.json"), '{"type":"commonjs"}\n');
    writePrivate(path.join(directory, PROOF_TSCONFIG.name), PROOF_TSCONFIG.text);
  }
  const nodeModules = path.resolve(path.dirname(testPackage), "../..");
  fs.symlinkSync(nodeModules, path.join(root, "node_modules"), "junction");

  function bind(operation = manifest): string {
    const text = evidenceText(operation);
    const binding = proofDigest(text);
    fs.writeFileSync(manifestPath, text);
    fs.writeFileSync(mirrorConfig, bridgeSource(bridge, manifestPath, binding, "config"));
    fs.writeFileSync(mirrorSpec, bridgeSource(bridge, manifestPath, binding, "spec"));
    return binding;
  }
  return { directory, root, manifest, manifestPath, binding: bind(), bind, inventory, selected, sibling };
}

export function proofReportFixture(directory: string, manifest: ProofManifest, statuses: ProofAttempt["status"][]) {
  const selection = manifest.selection;
  if (!selection) {throw new Error("A completed run fixture needs a selected case.");}
  const { selected, inventory } = selection;
  const passed = statuses.at(-1) === "passed";
  const status = passed ? "passed" : "failed";
  const outcome = passed ? statuses.length === 1 ? "expected" : "flaky" : "unexpected";
  const permit = { token: manifest.token, selected };
  const attempts = statuses.map((status, retry) => ({ retry, worker: retry + 3, parallel: 0, status }));
  writeEvidence(path.join(directory, "permit.json"), permit);
  for (const { retry, worker, parallel } of attempts) {
    writeEvidence(path.join(directory, "receipts", `${retry}.json`), { permit, retry, worker, parallel });
  }
  const controller = { token: manifest.token, status, cases: inventory.cases, attempts };
  const results = attempts.map(({ retry, worker, parallel, status }) => ({ retry, workerIndex: worker, parallelIndex: parallel, status,
    errors: status === "passed" ? [] : [{ message: "Checkout rejected" }],
    ...(status === "passed" ? {} : { error: { message: "\x1b[31m Checkout rejected \x1b[0m" } as { message?: string; value?: unknown } }),
  }));
  const test = { projectId: selected.project, projectName: selected.project, expectedStatus: "passed", status: outcome, results };
  const spec = { title: selected.titlePath.at(-1), id: selected.id, file: path.relative(manifest.mirrorRoot, selected.file),
    line: selected.line, column: selected.column, ok: passed, tests: [test],
  };
  const group = { title: selected.titlePath[0], specs: [spec] };
  const report = { config: { version: PROOF_VERSION, configFile: manifest.mirrorConfig, rootDir: manifest.mirrorRoot },
    suites: [{ title: manifest.titleFile, specs: [], suites: [group] }], errors: [] as object[],
    stats: { expected: Number(outcome === "expected"), skipped: 0, unexpected: Number(outcome === "unexpected"), flaky: Number(outcome === "flaky") },
  };
  function publish(): void {
    fs.writeFileSync(path.join(directory, "reporter.json"), JSON.stringify(controller));
    fs.writeFileSync(path.join(directory, "report.json"), JSON.stringify(report));
  }
  return { selected, attempts, controller, report, group, spec, test, results, publish };
}
