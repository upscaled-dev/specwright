import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { readPlaywrightReport } from "../../utils/playwright-report-reader";
import {
  attemptFrom, caseFrom, caseKey, declaredInventory, inventoryKey, jsonFrom, PROOF_VERSION, record, requireProof,
  type ProofAttempt, type ProofCase, type ProofManifest,
} from "./evidence";

export type ProofResult = {
  readonly selected: ProofCase;
  readonly attempts: readonly ProofAttempt[];
} & ({ readonly status: "passed" } | { readonly status: "failed"; readonly error: string });

export async function readProofReports(directory: string, manifest: ProofManifest, signal: AbortSignal) {
  const evidence = record(jsonFrom(path.join(directory, "reporter.json")));
  requireProof(evidence?.["token"] === manifest.token && Array.isArray(evidence["cases"]) &&
    Array.isArray(evidence["attempts"]) && evidence["attempts"].length <= manifest.retries + 1,
  "the selection reporter evidence is incomplete.");
  const cases = declaredInventory(manifest, evidence["cases"]);
  const reports = { cases, attempts: evidence["attempts"].map(attemptFrom), status: evidence["status"] };
  if (!manifest.selection) {return reports;}
  const report = record(await readPlaywrightReport(path.join(directory, "report.json"), signal));
  const config = record(report?.["config"]);
  requireProof(report && config?.["version"] === PROOF_VERSION && config["configFile"] === manifest.mirrorConfig &&
    typeof config["rootDir"] === "string" && path.resolve(config["rootDir"]) === manifest.mirrorRoot &&
    Array.isArray(report["suites"]) && report["suites"].length > 0 &&
    Array.isArray(report["errors"]) && report["errors"].length === 0, "the Playwright JSON report is incomplete or for a different config.");
  return { ...reports, report };
}

function selectedJsonSpec(report: Record<string, unknown>, manifest: ProofManifest, selected: ProofCase) {
  let suites = report["suites"];
  let specs: unknown;
  for (const title of [manifest.titleFile, ...selected.titlePath.slice(0, -1)]) {
    const suite = Array.isArray(suites) && suites.length === 1 ? record(suites[0]) : undefined;
    requireProof(suite?.["title"] === title && (!specs || (Array.isArray(specs) && specs.length === 0)),
      "the JSON report contains an unexpected suite.");
    specs = suite["specs"];
    suites = suite["suites"];
  }
  const spec = Array.isArray(specs) && specs.length === 1 ? record(specs[0]) : undefined;
  requireProof(suites === undefined && spec?.["title"] === selected.titlePath.at(-1) &&
    spec?.["id"] === selected.id && typeof spec["file"] === "string" &&
    path.resolve(manifest.mirrorRoot, spec["file"]) === selected.file &&
    spec["line"] === selected.line && spec["column"] === selected.column,
  "the JSON report does not identify exactly the selected original declaration.");
  const tests = spec["tests"];
  const test = Array.isArray(tests) && tests.length === 1 ? record(tests[0]) : undefined;
  requireProof(test?.["projectId"] === selected.project && test["projectName"] === selected.project &&
    test["expectedStatus"] === "passed" && Array.isArray(test["results"]), "the JSON report contains an unexpected test result.");
  return { results: test["results"], outcome: test["status"], ok: spec["ok"] };
}

function jsonErrorsMatch(result: Record<string, unknown>, status: ProofAttempt["status"]): boolean {
  const errors = result["errors"];
  const error = result["error"];
  if (!Array.isArray(errors)) {return false;}
  if (status === "passed") {return errors.length === 0 && error === undefined;}
  return record(error) !== undefined && errors.length > 0 &&
    errors.every((detail: unknown) => typeof record(detail)?.["message"] === "string");
}

export function reconcileProof(
  directory: string, manifest: ProofManifest, evidence: Awaited<ReturnType<typeof readProofReports>>, exitCode: number,
): ProofResult {
  const selection = manifest.selection;
  requireProof(selection && inventoryKey(evidence.cases) === inventoryKey(selection.inventory.cases),
    "the final reporter inventory changed.");
  const { selected } = selection;
  const selectedKey = caseKey(selected);
  const permit = record(jsonFrom(path.join(directory, "permit.json")));
  requireProof(permit?.["token"] === manifest.token && caseKey(caseFrom(permit["selected"])) === selectedKey,
    "the final selection permit is invalid.");

  requireProof("report" in evidence, "the Playwright run JSON report is missing.");
  const { attempts, report } = evidence;
  const receiptDirectory = path.join(directory, "receipts");
  const receipts = fs.opendirSync(receiptDirectory);
  try {
    let count = 0;
    while (count <= attempts.length && receipts.readSync()) {count++;}
    requireProof(count === attempts.length, "the reporter and worker receipt counts differ.");
  } finally {
    receipts.closeSync();
  }
  const json = selectedJsonSpec(report, manifest, selected);
  requireProof(attempts.length > 0 && attempts.length === json.results.length, "the reporter and JSON attempt counts differ.");
  const workers = new Set<number>();
  for (const [retry, attempt] of attempts.entries()) {
    const receipt = record(jsonFrom(path.join(receiptDirectory, `${retry}.json`)));
    const grant = record(receipt?.["permit"]);
    const result = record(json.results[retry]);
    requireProof(attempt.retry === retry && (attempt.status !== "passed" || retry === attempts.length - 1) &&
      attempt.parallel === 0 && !workers.has(attempt.worker) &&
      grant?.["token"] === manifest.token && caseKey(caseFrom(grant["selected"])) === selectedKey &&
      receipt?.["retry"] === retry && receipt["worker"] === attempt.worker && receipt["parallel"] === attempt.parallel &&
      result?.["retry"] === retry && result["workerIndex"] === attempt.worker &&
      result["parallelIndex"] === attempt.parallel && result["status"] === attempt.status && jsonErrorsMatch(result, attempt.status),
    "the reporter, JSON and worker attempt receipts disagree.");
    workers.add(attempt.worker);
  }
  const passed = attempts.at(-1)?.status === "passed";
  const status = passed ? "passed" : "failed";
  const outcome = passed ? (attempts.length === 1 ? "expected" : "flaky") : "unexpected";
  const stats = record(report["stats"]);
  requireProof(evidence.status === status && exitCode === (passed ? 0 : 1) &&
    (passed || attempts.length === manifest.retries + 1) && json.outcome === outcome && json.ok === passed &&
    ["expected", "skipped", "unexpected", "flaky"].every((key) => stats?.[key] === Number(key === outcome)),
  "the final JSON outcome, reporter attempts and CLI exit disagree.");
  if (passed) {return { selected, attempts, status: "passed" };}
  const error = record(record(json.results.at(-1))?.["error"]);
  const detail = typeof error?.["message"] === "string" ? error["message"] : error?.["value"];
  const message = typeof detail === "string" ? stripVTControlCharacters(detail).trim().slice(0, 6_000) : "";
  return {
    selected, attempts, status: "failed",
    error: message || (attempts.at(-1)?.status === "timedOut" ? "The test timed out." : "No error message was recorded."),
  };
}
