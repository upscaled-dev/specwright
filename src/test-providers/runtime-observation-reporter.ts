import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import {
  runtimeAttemptLimit, runtimeLocationLimit, runtimeReportBytes, runtimeReportFooter, runtimeReportFooterBytes,
  validRuntimeLocation, validRuntimeReportAttempt,
  type RuntimeReportAttempt,
} from "../core/runtime-report-protocol";
import type { BddSourceData } from "../parsers/bdd-file-data-parser";
import { normalizePathKey, samePath } from "../utils/path-keys";
import type { RuntimeLocation } from "../webview/impact-protocol";

const maxStepVisits = 2048;
const maxStepDepth = 32;

function observedLocation(step: TestStep, test: TestCase, source: BddSourceData): RuntimeLocation | undefined {
  const location = step.location;
  if (!location) {return undefined;}
  const { file, line } = location;
  if (step.category === "expect") {
    return { file, line, kind: "assertion", outcome: step.duration < 0 ? "unknown" : step.error ? "failed" : "passed" };
  }
  if (!samePath(file, test.location.file)) {return { file, line, kind: "step" };}
  const gherkin = source.gherkinStepLine(test.location.line, line);
  return gherkin === undefined ? undefined : { file: source.featurePath, line: gherkin, kind: "bdd-step" };
}

function reachedLocations(test: TestCase, result: TestResult, source: BddSourceData) {
  const locations: RuntimeLocation[] = [];
  let truncated = false;
  let remaining = maxStepVisits;
  const visit = (steps: readonly TestStep[], depth: number): void => {
    for (const step of steps) {
      if (remaining-- <= 0 || depth > maxStepDepth || locations.length === runtimeLocationLimit) {
        truncated = true;
        return;
      }
      const annotations = step.annotations ?? [];
      if (annotations.length > maxStepVisits) {truncated = true; continue;}
      if (annotations.some(({ type }) => type === "skip")) {continue;}
      if (step.category === "test.step" || step.category === "expect") {
        const location = observedLocation(step, test, source);
        if (validRuntimeLocation(location)) {locations.push(location);}
        else {truncated = true;}
      }
      visit(step.steps, depth + 1);
    }
  };
  visit(result.steps, 0);
  return { locations, truncated };
}

/** Writes bounded location-only evidence without changing the live result stream. */
export class RuntimeObservationReporter {
  private writable = true;
  private complete = true;
  private count = 0;
  private available = runtimeReportBytes - runtimeReportFooterBytes;
  private readonly hash = createHash("sha256");

  public constructor(private readonly file: string, private readonly root: string) {
    try {fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });}
    catch {this.writable = false;}
  }

  public capture(test: TestCase, result: TestResult, source: BddSourceData | undefined): void {
    if (!this.writable || this.available <= 0 || this.count >= runtimeAttemptLimit) {
      this.complete = false;
      return;
    }
    try {
      const line = source?.lineNumbers.get(test.location.line);
      if (!source || line === undefined) {this.complete = false; return;}
      const attempt: RuntimeReportAttempt = {
        file: source.featurePath,
        line,
        specFile: normalizePathKey(path.relative(this.root, test.location.file)),
        specLine: test.location.line,
        project: test.parent.project()?.name ?? "",
        status: result.status,
        attempt: result.retry + 1,
        repetition: test.repeatEachIndex + 1,
        startedAt: result.startTime.getTime(),
        worker: result.workerIndex,
        ...reachedLocations(test, result, source),
      };
      if (!validRuntimeReportAttempt(attempt)) {this.complete = false; return;}
      const lineText = `${JSON.stringify(attempt)}\n`;
      const size = Buffer.byteLength(lineText);
      if (size > this.available) {this.complete = false; this.available = 0; return;}
      this.write(lineText);
      this.hash.update(lineText);
      this.count++;
      this.available -= size;
    } catch {this.complete = false;}
  }

  public finish(): void {
    if (!this.writable) {return;}
    this.write(`${runtimeReportFooter(this.hash, this.count, this.complete)}\n`);
    this.writable = false;
  }

  private write(text: string): void {
    if (!this.writable) {return;}
    try {fs.appendFileSync(this.file, text, "utf8");}
    catch {this.writable = false;}
  }
}
