import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { runGatewayTestRequest } from "../../test-providers/gateway-test-run";
import { LiveTestRunProgress } from "../../test-providers/live-test-run-progress";
import {
  ExecutionAlreadyRunningError,
  ExecutionFailure,
  LegacyDirectExecutionGateway,
} from "../../core/execution-gateway";
import { ExecutionAdmission, ExecutionAdmissionBlockedError } from "../../core/execution-admission";
import { WorkspaceTrust, WorkspaceTrustRequiredError } from "../../core/workspace-trust";
import type {
  ExecutionCaseResult,
  ExecutionDiagnostic,
  ExecutionGateway,
  ExecutionOptions,
  RunCompletion,
  RunIntent,
} from "../../core/run-contracts";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { Logger } from "../../utils/logger";
import { FeatureParser } from "../../parsers/feature-parser";
import type { TestExecutor } from "../../core/test-executor";
import { FakeTestController, FakeTestItem, type FakeTestRun } from "./helpers/fake-test-controller";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sourceFileVersion } from "../../traceability/file-version";

const FILE_A = "/ws/a.feature";
const FILE_B = "/ws/b.feature";
const IDENTITY = { engine: "legacy-direct", schemaProfile: "legacy.v1" } as const;
let operationId = 0;

function leaf(filePath: string, line: number, label: string): FakeTestItem {
  const item = new FakeTestItem(`${filePath}:${line}`, label, { fsPath: filePath });
  item.range = new vscode.Range(line - 1, 0, line - 1, 0);
  return item;
}

function caseResult(filePath: string, line: number, name: string): ExecutionCaseResult {
  return {
    scenario: { filePath, line, name, kind: "scenario" },
    outcome: "passed",
    durationMs: 3,
    attempts: 1,
    flaky: false,
  };
}

function completion(over: Partial<RunCompletion> = {}): RunCompletion {
  return {
    identity: IDENTITY,
    state: "complete",
    results: [],
    output: "",
    passed: 0,
    failed: 0,
    durationMs: 5,
    ...over,
  };
}

function intent(): RunIntent {
  return {
    mode: "run",
    targets: [],
  };
}

function gateway(
  execute: (intent: RunIntent, options?: ExecutionOptions) => Promise<RunCompletion>,
  options: {
    readonly running?: boolean;
    readonly diagnostics?: readonly ExecutionDiagnostic[];
  } = {}
): ExecutionGateway {
  return {
    running: options.running ?? false,
    diagnose: vi.fn(() => Promise.resolve(options.diagnostics ?? [])),
    discover: vi.fn(() => Promise.resolve({ cases: [], diagnostics: [] })),
    prepare: vi.fn(async (runIntent) => Object.freeze({
      operationId: `test-${++operationId}`,
      identity: IDENTITY,
      intent: runIntent,
    })),
    run: vi.fn((prepared, runOptions) => execute(prepared.intent, runOptions)),
    debug: vi.fn((prepared, runOptions) => execute(prepared.intent, runOptions)),
    cancel: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(),
  };
}

function rig(options: {
  readonly roots: readonly FakeTestItem[];
  readonly gateway: ExecutionGateway;
  readonly intent?: RunIntent;
  readonly apply?: () => void;
  readonly requestToken?: vscode.CancellationToken;
  readonly testingToken?: vscode.CancellationToken;
}) {
  const controller = new FakeTestController();
  const testingToken = options.testingToken;
  if (testingToken) {
    const createTestRun = controller.createTestRun.bind(controller);
    vi.spyOn(controller, "createTestRun").mockImplementation((request) => Object.assign(createTestRun(request), { token: testingToken }));
  }
  const summaries: Array<{ text: string; roots: number }> = [];
  const applied: string[] = [];
  const cancelled: string[] = [];
  const request = new vscode.TestRunRequest(options.roots as unknown as vscode.TestItem[]);
  const run = async (): Promise<FakeTestRun | undefined> => {
    await runGatewayTestRequest(options.gateway, async () => ({
      controller: controller as unknown as vscode.TestController,
      request,
      token: options.requestToken ?? new vscode.CancellationTokenSource().token,
      intent: options.intent ?? intent(),
      roots: options.roots as unknown as vscode.TestItem[],
      parser: PlaywrightJsonParser.create(Logger.create()),
      workingDir: "/ws",
      logger: Logger.create(),
      createLive: (testRun) => LiveTestRunProgress.create({
        run: testRun,
        roots: options.roots as unknown as vscode.TestItem[],
        scenarioFor: () => undefined,
      }),
      start: (root, testRun) => testRun.started(root),
      summarize: (_testRun, result, roots) => {
        summaries.push({ text: result.output, roots: roots.length });
      },
      apply: (root) => {
        options.apply?.();
        applied.push(root.id);
      },
      cancel: (root) => cancelled.push(root.id),
    }));
    return controller.runs.at(-1);
  };
  return { controller, run, summaries, applied, cancelled };
}

function trackedCancellation() {
  const source = new vscode.CancellationTokenSource();
  const subscribe = source.token.onCancellationRequested;
  const dispose = vi.fn();
  vi.spyOn(source.token, "onCancellationRequested").mockImplementation((listener) => {
    const subscription = subscribe(listener);
    return { dispose: () => {subscription.dispose(); dispose();} };
  });
  return { source, dispose };
}

describe("runGatewayTestRequest", () => {
  it.each(["request", "testing"] as const)("cancels the live execution from the %s token and releases both listeners", async (origin) => {
    const request = trackedCancellation();
    const testing = trackedCancellation();
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {entered = resolve;});
    let finished!: (result: RunCompletion) => void;
    const runner = new Promise<RunCompletion>((resolve) => {finished = resolve;});
    const root = leaf(FILE_A, 3, "A");
    const { run, cancelled, applied } = rig({
      roots: [root], requestToken: request.source.token, testingToken: testing.source.token,
      gateway: gateway((_intent, options) => {entered(options!.signal!); return runner;}),
    });

    const pending = run();
    const signal = await started;
    const initiallyAborted = signal.aborted;
    (origin === "request" ? request : testing).source.cancel();
    finished(completion({ state: signal.aborted ? "cancelled" : "complete" }));
    const testRun = await pending;

    expect(initiallyAborted).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(cancelled).toEqual([root.id]);
    expect(applied).toEqual([]);
    expect(testRun?.outcome.ended).toBe(true);
    expect(request.dispose).toHaveBeenCalledOnce();
    expect(testing.dispose).toHaveBeenCalledOnce();
  });

  it.each(["request", "testing"] as const)("passes an already-aborted signal when the %s token is cancelled before execution", async (origin) => {
    const request = new vscode.CancellationTokenSource();
    const testing = new vscode.CancellationTokenSource();
    (origin === "request" ? request : testing).cancel();
    const execute = vi.fn((_intent: RunIntent, options?: ExecutionOptions) => Promise.resolve(completion({
      state: options?.signal?.aborted ? "cancelled" : "complete",
    })));
    const root = leaf(FILE_A, 3, "A");
    const { run, cancelled } = rig({
      roots: [root], requestToken: request.token, testingToken: testing.token, gateway: gateway(execute),
    });

    const testRun = await run();

    expect(execute.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(cancelled).toEqual([root.id]);
    expect(testRun?.outcome.ended).toBe(true);
  });

  it("projects a stale selected source as a failure even after cancellation", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-ui-stale-"));
    const filePath = path.join(rootPath, "a.feature");
    fs.writeFileSync(filePath, "Feature: before");
    const sourceSnapshots = [{ filePath, version: sourceFileVersion(filePath)! }];
    fs.writeFileSync(filePath, "Feature: after");
    const root = leaf(filePath, 3, "A");
    const { run, applied, cancelled } = rig({
      roots: [root],
      intent: { mode: "run", targets: [], sourceSnapshots },
      gateway: gateway(() => Promise.resolve(completion({ state: "cancelled" }))),
    });
    try {
      await run();
      expect(applied).toEqual([root.id]);
      expect(cancelled).toEqual([]);
    } finally {fs.rmSync(rootPath, { recursive: true, force: true });}
  });

  it("ends the Testing run when final outline status projection fails", async () => {
    const root = leaf(FILE_A, 3, "Scenario Outline: Add (<a>/<b>) widgets");
    const { controller, run } = rig({
      roots: [root],
      gateway: gateway(() => Promise.resolve(completion({
        results: [caseResult(FILE_A, 8, "Add (2/2) widgets")],
        passed: 1,
      }))),
      apply: () => {throw new Error("outline projection failed");},
    });

    await expect(run()).rejects.toThrow("outline projection failed");
    expect(controller.runs.at(-1)?.outcome.ended).toBe(true);
  });

  // Text that lands while the runner tears down is streamed like any other line, so the terminal
  // shows it once and the roots still end up cancelled.
  it("shows a cancelled run's teardown output once", async () => {
    const executionGateway = gateway(vi.fn((_intent: RunIntent, options?: ExecutionOptions) => {
        options?.onEvent?.({ kind: "output", stream: "stdout", text: "teardown after stop\n" });
        return Promise.resolve(completion({
          state: "cancelled",
          output: "teardown after stop\n",
        }));
      }));
    const root = leaf(FILE_A, 3, "A");
    const { run, cancelled } = rig({ roots: [root], gateway: executionGateway });

    const testRun = await run();

    expect(testRun?.outcome.output.join("").match(/teardown after stop/g)).toHaveLength(1);
    expect(cancelled).toEqual([root.id]);
  });

  // A debug run with no readable report has no streamed output of its own: the gateway publishes
  // the runner's error as the run's output and then reports the same string as the failure.
  it("prints a failure the runner already printed only once", async () => {
    const failure = "The debug run produced no readable JSON report.";
    const executionGateway = gateway(vi.fn((_intent: RunIntent, options?: ExecutionOptions) => {
        options?.onEvent?.({ kind: "output", stream: "stderr", text: failure });
        return Promise.reject(new ExecutionFailure(completion({
          state: "partial",
          output: failure,
          failure,
        })));
      }));
    const { run } = rig({ roots: [leaf(FILE_A, 3, "A")], gateway: executionGateway });

    const testRun = await run();

    expect(testRun?.outcome.output.join("").match(/produced no readable JSON report/g))
      .toHaveLength(1);
  });

  // The gateway streams the notice like any other line, so replaying the completion on top of a
  // streamed run would print both the notice and the run's whole tail a second time.
  it("prints a streamed run's output and its truncation notice exactly once", async () => {
    const notice = "[Specwright truncated stdout: retained 8 bytes, discarded 4 bytes.]";
    const executionGateway = gateway(vi.fn((_intent: RunIntent, options?: ExecutionOptions) => {
        options?.onEvent?.({ kind: "output", stream: "stdout", text: "streamed\n" });
        options?.onEvent?.({ kind: "output", stream: "stdout", text: `${notice}\n` });
        return Promise.resolve(completion({
          state: "cancelled",
          output: `${notice}\nstreamed\n`,
        }));
      }));
    const { run } = rig({ roots: [leaf(FILE_A, 3, "A")], gateway: executionGateway });

    const testRun = await run();

    const output = testRun!.outcome.output.join("");
    expect(output.match(/streamed/g)).toHaveLength(1);
    expect(output.match(/Specwright truncated stdout/g)).toHaveLength(1);
  });

  it("summarizes a multi-root run once and never flips a root failed on a partial run", async () => {
    const roots = [leaf(FILE_A, 3, "A"), leaf(FILE_B, 7, "B")];
    const executionGateway = gateway(vi.fn(() => Promise.reject(new ExecutionFailure(completion({
        state: "partial",
        results: [caseResult(FILE_A, 3, "A")],
        passed: 1,
        failure: "the worker stopped",
      })))));
    const { run, summaries, applied } = rig({ roots, gateway: executionGateway });

    const testRun = await run();

    expect(summaries).toEqual([{ text: "", roots: 2 }]);
    expect(applied).toEqual(roots.map((root) => root.id));
    expect(testRun?.outcome.failed).toEqual([]);
    expect(testRun?.outcome.output.join("")).toContain("the worker stopped");
  });

  it("declines before opening a run when the gateway is already busy", async () => {
    const execute = vi.fn(() => Promise.resolve(completion()));
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { controller, run, cancelled } = rig({
      roots: [leaf(FILE_A, 3, "A")],
      gateway: gateway(execute, { running: true }),
    });

    await run();

    expect(controller.runs).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(cancelled).toEqual([]);
    expect(warn).toHaveBeenCalledWith("A test run is already in progress.");
  });

  it("leaves the tree untouched when admission is lost in a race", async () => {
    const executionGateway = gateway(vi.fn(() => Promise.reject(new ExecutionAlreadyRunningError())));
    const { run, cancelled, applied } = rig({ roots: [leaf(FILE_A, 3, "A")], gateway: executionGateway });

    const testRun = await run();

    expect(cancelled).toEqual([]);
    expect(applied).toEqual([]);
    expect(testRun?.outcome.skipped).toEqual([]);
    expect(testRun?.outcome.ended).toBe(true);
  });

  it("offers the workspace trust action when Test Explorer loses trust admission", async () => {
    const executionGateway = gateway(vi.fn(() => Promise.reject(new WorkspaceTrustRequiredError())));
    vi.spyOn(vscode.window, "showWarningMessage")
      .mockResolvedValue("Manage Workspace Trust" as never);
    const manage = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const { run, applied, cancelled } = rig({ roots: [leaf(FILE_A, 3, "A")], gateway: executionGateway });

    const testRun = await run();

    expect(manage).toHaveBeenCalledWith("workbench.trust.manage");
    expect(applied).toEqual([]);
    expect(cancelled).toEqual([]);
    expect(testRun?.outcome.failed).toEqual([]);
    expect(testRun?.outcome.ended).toBe(true);
  });

  it("leaves the tree untouched and gives recovery guidance when a termination lease blocks it", async () => {
    const executionGateway = gateway(vi.fn(() => Promise.reject(new ExecutionAdmissionBlockedError({
        kind: "windows-tree",
        survivors: [{ pid: 4242, creationDate: 1_000 }],
        failure: "the previous process tree did not terminate",
      }))));
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { run, cancelled, applied } = rig({ roots: [leaf(FILE_A, 3, "A")], gateway: executionGateway });

    const testRun = await run();

    expect(cancelled).toEqual([]);
    expect(applied).toEqual([]);
    expect(testRun?.outcome.failed).toEqual([]);
    expect(testRun?.outcome.skipped).toEqual([]);
    expect(testRun?.outcome.ended).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(
      "the previous process tree did not terminate"
    ));
    expect(error).toHaveBeenCalledWith(expect.stringContaining(
      "End the leftover processes in Task Manager"
    ));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("Terminate and confirm"));
  });

  it("leaves the tree without an outcome when admission storage is unreadable", async () => {
    const executionGateway = gateway(vi.fn(() => Promise.reject(new ExecutionAdmissionBlockedError(
        "its storage could not be read; execution remains blocked"
      ))));
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { run, cancelled, applied } = rig({ roots: [leaf(FILE_A, 3, "A")], gateway: executionGateway });

    const testRun = await run();

    expect(cancelled).toEqual([]);
    expect(applied).toEqual([]);
    expect(testRun?.outcome.failed).toEqual([]);
    expect(testRun?.outcome.skipped).toEqual([]);
    expect(testRun?.outcome.ended).toBe(true);
    const message = String(error.mock.calls[0]?.[0]);
    expect(message).toContain("close every VS Code window");
    expect(message).toContain(
      "move the execution-admission directory and its copy under"
    );
    expect(message).toContain("legacy-v1");
    expect(message).not.toMatch(/restart/i);
  });

  it("fails the run on an unknown error instead of skipping the subtree", async () => {
    const executionGateway = gateway(vi.fn(() => Promise.reject(new Error("spawn refused"))));
    const root = leaf(FILE_A, 3, "A");
    const { run, cancelled } = rig({ roots: [root], gateway: executionGateway });

    const testRun = await run();

    expect(testRun?.outcome.failed).toEqual([{ id: root.id, message: "spawn refused" }]);
    expect(testRun?.outcome.skipped).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  it("keeps a streamed failed row when the gateway throws before final reconciliation", async () => {
    const root = new FakeTestItem(FILE_A, "Feature A", { fsPath: FILE_A });
    const row = leaf(FILE_A, 3, "A");
    root.children.add(row);
    const executionGateway = gateway(vi.fn((_intent: RunIntent, options?: ExecutionOptions) => {
      options?.onEvent?.({
        kind: "case-finished",
        result: { ...caseResult(FILE_A, 3, "A"), outcome: "failed", errorMessage: "first attempt failed" },
        completed: 1,
        total: 1,
      });
      return Promise.reject(new Error("spawn refused"));
    }));
    const { run } = rig({ roots: [root], gateway: executionGateway });

    const testRun = await run();

    expect(testRun?.outcome.failed).toContainEqual({ id: row.id, message: "first attempt failed" });
    expect(testRun?.outcome.failed).toContainEqual({ id: root.id, message: "spawn refused" });
    expect(testRun?.outcome.ended).toBe(true);
  });

  it("keeps a streamed failed row when cancellation prevents final reconciliation", async () => {
    const root = new FakeTestItem(FILE_A, "Feature A", { fsPath: FILE_A });
    const row = leaf(FILE_A, 3, "A");
    root.children.add(row);
    const executionGateway = gateway(vi.fn((_intent: RunIntent, options?: ExecutionOptions) => {
      options?.onEvent?.({
        kind: "case-finished",
        result: { ...caseResult(FILE_A, 3, "A"), outcome: "failed", errorMessage: "attempt failed" },
        completed: 1,
        total: 1,
      });
      return Promise.resolve(completion({ state: "cancelled" }));
    }));
    const { run } = rig({ roots: [root], gateway: executionGateway });

    const testRun = await run();

    expect(testRun?.outcome.failed).toContainEqual({ id: row.id, message: "attempt failed" });
    expect(testRun?.outcome.ended).toBe(true);
  });

  it("does not open a run when the selected engine is unavailable", async () => {
    const execute = vi.fn(() => Promise.resolve(completion()));
    const executionGateway = gateway(execute, {
      diagnostics: [{
        severity: "error",
        code: "execution.core-client.unavailable",
        message: "Core execution is unavailable.",
        identity: { engine: "core-client", schemaProfile: "core.v1" },
      }],
    });
    const root = leaf(FILE_A, 3, "A");
    const { controller, run, applied, cancelled } = rig({ roots: [root], gateway: executionGateway });

    await run();

    expect(controller.runs).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(applied).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  it("offers Manage Workspace Trust from the real legacy diagnose path before opening a run", async () => {
    const execute = vi.fn();
    const executionGateway = new LegacyDirectExecutionGateway(
      { runScenarioWithOutput: execute } as unknown as TestExecutor,
      FeatureParser.create(),
      new WorkspaceTrust(() => false)
    );
    vi.spyOn(vscode.window, "showWarningMessage")
      .mockResolvedValue("Manage Workspace Trust" as never);
    const manage = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const root = leaf(FILE_A, 3, "A");
    const { controller, run } = rig({ roots: [root], gateway: executionGateway });

    await run();

    expect(controller.runs).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(manage).toHaveBeenCalledWith("workbench.trust.manage");
  });

  it("shows admission recovery from the real legacy diagnose path before opening a run", async () => {
    const admission = new ExecutionAdmission(undefined, {
      processTable: () => Promise.resolve([{ pid: 4242, parentPid: 1, creationDate: 1_000 }]),
    });
    await admission.block({
      kind: "windows-tree",
      survivors: [{ pid: 4242, creationDate: 1_000 }],
      failure: "the previous process tree did not terminate",
    });
    const execute = vi.fn();
    const executionGateway = new LegacyDirectExecutionGateway(
      { runScenarioWithOutput: execute } as unknown as TestExecutor,
      FeatureParser.create(),
      new WorkspaceTrust(() => true),
      admission
    );
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const root = leaf(FILE_A, 3, "A");
    const { controller, run } = rig({ roots: [root], gateway: executionGateway });

    await run();

    expect(controller.runs).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining(
      "End the leftover processes in Task Manager"
    ));
  });
});
