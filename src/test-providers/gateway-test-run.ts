import * as vscode from "vscode";
import { ExecutionAlreadyRunningError, ExecutionFailure } from "../core/execution-gateway";
import { ExecutionAdmissionBlockedError } from "../core/execution-admission";
import {
  ExecutionDiagnosticError,
  requireExecutionAvailable,
  startExecution,
  type ExecutionGateway,
  type RunCompletion,
  type RunIntent,
} from "../core/run-contracts";
import type { PlaywrightJsonParser } from "../utils/playwright-json-parser";
import { runOutputFromCompletion, scenarioResultFromExecution } from "../ui/execution-adapter";
import type { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { explainWorkspaceTrust } from "../ui/workspace-trust";
import { WorkspaceTrustRequiredError } from "../core/workspace-trust";
import { requireIdleGateway, withRunUiReservation } from "../ui/run-ui-reservation";
import type { LiveTestRunProgress } from "./live-test-run-progress";
import { SELECTED_SOURCE_CHANGED_MESSAGE, sourceSnapshotsCurrent } from "../core/test-executor";

// The transcript needs no replay: every byte the run retained was emitted as an output event first,
// truncation notices included. Only the failure line can be missing from it, and only when the
// runner never printed it (a debug run with no readable report reports its error as output), so it
// is appended exactly when the transcript does not already carry it.
function appendFailureLine(live: LiveTestRunProgress, completion: RunCompletion): void {
  const failure = completion.failure;
  if (completion.state !== "partial" || !failure || completion.output.includes(failure)) {return;}
  live.appendOutput("stderr", `${failure}\n`);
}

interface GatewayTestRequest {
  readonly controller: vscode.TestController;
  readonly request: vscode.TestRunRequest;
  readonly token: vscode.CancellationToken;
  readonly intent: RunIntent;
  readonly roots: readonly vscode.TestItem[];
  readonly parser: PlaywrightJsonParser;
  readonly workingDir: string;
  readonly logger: Logger;
  readonly createLive: (run: vscode.TestRun) => LiveTestRunProgress;
  readonly start: (root: vscode.TestItem, run: vscode.TestRun) => void;
  readonly summarize: (
    run: vscode.TestRun,
    result: ReturnType<typeof runOutputFromCompletion>,
    roots: readonly vscode.TestItem[]
  ) => void;
  readonly apply: (
    root: vscode.TestItem,
    run: vscode.TestRun,
    live: LiveTestRunProgress,
    result: ReturnType<typeof runOutputFromCompletion>
  ) => void;
  readonly cancel: (
    root: vscode.TestItem,
    run: vscode.TestRun,
    live: LiveTestRunProgress
  ) => void;
}

export async function runGatewayTestRequest(
  gateway: ExecutionGateway,
  prepare: () => Promise<GatewayTestRequest | undefined>
): Promise<void> {
  try {
    await withRunUiReservation(gateway, async () => {
      const options = await prepare();
      if (!options) {return;}
      await requireExecutionAvailable(gateway);
      requireIdleGateway(gateway);
      await runPreparedGatewayTestRequest(gateway, options);
    });
  } catch (error) {
    if (error instanceof ExecutionDiagnosticError) {
      vscode.window.showErrorMessage(`${error.diagnostic.code}: ${error.message}`);
      return;
    }
    if (error instanceof ExecutionAdmissionBlockedError) {
      vscode.window.showErrorMessage(`${error.message} ${error.recovery}`);
      return;
    }
    if (await explainWorkspaceTrust(error)) {return;}
    throw error;
  }
}

async function runPreparedGatewayTestRequest(gateway: ExecutionGateway, options: GatewayTestRequest): Promise<void> {
  const run = options.controller.createTestRun(options.request);
  const live = options.createLive(run);
  const abort = new AbortController();
  const cancelSubscriptions: vscode.Disposable[] = [];
  let completion: RunCompletion | undefined;
  let unrecoverable: string | undefined;
  try {
    const tokens = [options.token, run.token];
    for (const token of tokens) {
      cancelSubscriptions.push(token.onCancellationRequested(() => abort.abort()));
    }
    if (tokens.some((token) => token.isCancellationRequested)) {abort.abort();}
    options.roots.forEach((root) => options.start(root, run));
    completion = await startExecution(gateway, options.intent, {
      signal: abort.signal,
      onEvent: (event) => {
        if (event.kind === "started") {
          live.reportProgress({ phase: "running" });
        } else if (event.kind === "case-finished") {
          live.apply(scenarioResultFromExecution(event.result), event.completed, event.total, event.provisional);
        } else if (event.kind === "output") {
          live.appendOutput(event.stream, event.text);
        } else if (event.kind === "progress") {
          live.reportProgress(event.progress);
        }
      },
    });
  } catch (error) {
    if (error instanceof ExecutionFailure) {
      completion = error.completion;
    } else if (
      error instanceof ExecutionAlreadyRunningError || error instanceof ExecutionAdmissionBlockedError ||
      error instanceof WorkspaceTrustRequiredError
    ) {
      throw error;
    } else {
      unrecoverable = errMsg(error);
      options.logger.error("Test execution failed", { error: unrecoverable });
    }
  } finally {
    try {
      cancelSubscriptions.forEach((subscription) => subscription.dispose());
      if (completion !== undefined) {
        appendFailureLine(live, completion);
      }
      live.finishOutput();
      if (unrecoverable !== undefined) {
        live.publishPendingFailures();
        const message = new vscode.TestMessage(unrecoverable);
        options.roots.forEach((root) => run.failed(root, message));
      } else if (!sourceSnapshotsCurrent(options.intent.sourceSnapshots)) {
        const base = completion === undefined
          ? { success: false, output: "", duration: 0 }
          : runOutputFromCompletion(completion, options.parser, options.workingDir);
        const result = {
          ...base,
          success: false,
          error: SELECTED_SOURCE_CHANGED_MESSAGE,
          infrastructureFailure: SELECTED_SOURCE_CHANGED_MESSAGE,
        };
        options.summarize(run, result, options.roots);
        options.roots.forEach((root) => options.apply(root, run, live, result));
      } else if (completion?.state === "cancelled") {
        for (const result of completion.results) {live.apply(scenarioResultFromExecution(result));}
        live.publishPendingFailures();
        options.roots.forEach((root) => options.cancel(root, run, live));
      } else if (completion !== undefined) {
        const result = runOutputFromCompletion(completion, options.parser, options.workingDir);
        options.summarize(run, result, options.roots);
        options.roots.forEach((root) => options.apply(root, run, live, result));
      }
    } finally {
      run.end();
    }
  }
}
