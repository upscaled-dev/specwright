import * as path from "node:path";
import { startExecution, type ExecutionGateway } from "../core/run-contracts";
import { ExecutionFailure } from "../core/execution-gateway";
import { readFileVersion } from "../traceability/file-version";
import { normalizePath, type ScenarioRef } from "../traceability/scenario-ref";
import { withExecutionClientContext } from "../ui/execution-client-context";
import type { DefectCase, DefectVerification, TrackedDefect } from "../webview/defects-protocol";
import { usableDefectFile } from "./defect-evidence";
import type { CapturedFailure, DefectRun } from "./defect-history";

export function originalFailure(
  runs: readonly DefectRun[], site: string, issue: TrackedDefect, suite: string, identity: DefectCase,
): CapturedFailure | undefined {
  let earliest: CapturedFailure | undefined;
  for (const run of runs) {
    for (const failure of run.failures) {
      const { report, teamCase } = failure;
      if (!report || report.kind === "creating" || report.site !== site ||
        (report.id ? report.id !== issue.id : report.key !== issue.key) ||
        teamCase?.suite !== suite || teamCase.identity.id !== identity.id ||
        teamCase.identity.example !== identity.example) {continue;}
      if (report.kind === "created") {return failure;}
      earliest = failure;
    }
  }
  return earliest;
}

export async function verifyDefectCase(
  gateway: ExecutionGateway, target: { scenario: ScenarioRef; sourceVersion: string },
  original: CapturedFailure | undefined, currentEnvironment: string | undefined, signal: AbortSignal,
): Promise<DefectVerification> {
  const { scenario, sourceVersion } = target;
  const intent = withExecutionClientContext(
    { mode: "run", targets: [{ kind: "scenario", scenario, sourceVersion }] },
    { selection: { kind: "scenario", scenario }, initiatedBy: "defects" },
  );
  const completion = await startExecution(gateway, intent, { signal }).catch((error: unknown) => {
    if (error instanceof ExecutionFailure) {return error.completion;}
    throw error;
  });
  if (signal.aborted || completion.state === "cancelled") {
    return { state: "cancelled", notice: "Verification was cancelled." };
  }
  if (completion.state === "partial") {
    return { state: "unavailable", notice: `Verification did not complete. ${completion.failure ?? ""}`.trim().slice(0, 6_000) };
  }
  const [result] = completion.results;
  if (!completion.artifactId || !result || completion.results.length !== 1 ||
    result.outcome === "interrupted" || result.scenario.line !== scenario.line ||
    normalizePath(result.scenario.filePath) !== normalizePath(scenario.filePath)) {
    return { state: "unavailable", notice: "The verification run returned no unique result for the selected case." };
  }
  if (await readFileVersion(scenario.filePath) !== sourceVersion) {
    return { state: "unavailable", notice: "The feature changed during verification. Select Verify fix again." };
  }
  const evidence = original && await Promise.all(original.evidence.map(async (file) => ({
    name: path.basename(file.file).slice(0, 255), unavailable: !await usableDefectFile(file),
  })));
  return {
    state: "complete", caseName: result.scenario.name.slice(0, 255), runId: completion.artifactId,
    original: original && evidence ? {
      name: original.name, outcome: original.outcome, error: original.error, failedStep: original.failedStep,
      project: original.project, environment: original.environment, evidence,
    } : undefined,
    result: {
      outcome: result.outcome, project: result.project,
      environment: result.mixedEnvironments ? undefined : result.environment ?? currentEnvironment,
      multipleProjects: result.multipleProjects, mixedEnvironments: result.mixedEnvironments, flaky: result.flaky,
      error: (result.errorMessage ?? result.errorStack)?.slice(0, 6_000),
      failedStep: result.steps?.find(({ status }) => status === "failed")?.title.slice(0, 350),
    },
  };
}
