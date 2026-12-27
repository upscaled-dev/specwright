import { describe, expect, it, vi } from "vitest";
import {
  ExecutionAlreadyRunningError,
  ExecutionFailure,
  LegacyDirectExecutionGateway,
} from "../../core/execution-gateway";
import { LegacyArtifactGateway } from "../../ui/legacy-artifact-gateway";
import { withExecutionClientContext } from "../../ui/execution-client-context";
import type {
  ExecutionCaseResult,
  ExecutionEvent,
  RunIntent,
  RunCompletion,
} from "../../core/run-contracts";
import type { RunProgressObserver } from "../../core/run-progress";
import type { TestExecutor, RunOutputResult } from "../../core/test-executor";
import type { FeatureParser } from "../../parsers/feature-parser";
import type { RunArtifactStore } from "../../traceability/run-artifact-store";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import type { ScenarioResult } from "../../utils/playwright-json-parser";
import type { TestExecutionOptions } from "../../types";
import { EXECUTION_LIMITS } from "../../core/execution-limits";
import {
  runBoundedCommand,
  WINDOWS_TERMINATION_WORST_CASE_MS,
} from "../../core/bounded-command-runner";
import { Logger } from "../../utils/logger";
import { shellQuote } from "../../utils/shell";
import { ExecutionAdmissionBlockedError } from "../../core/execution-admission";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sourceFileVersion } from "../../traceability/file-version";

const A = { filePath: "/ws/a.feature", line: 3, name: "A", kind: "scenario" as const };
const B = { filePath: "/ws/b.feature", line: 7, name: "B", kind: "scenario" as const };

function detail(
  name: string,
  status: ScenarioResult["status"] = "passed"
): ScenarioResult {
  return {
    featurePath: `/ws/${name.toLowerCase()}.feature`,
    lineNumber: name === "A" ? 3 : 7,
    scenarioName: name,
    status,
    durationMs: 4,
  };
}

function output(
  details: ScenarioResult[],
  success = true,
  error?: string,
  infrastructureFailure?: string
): RunOutputResult {
  return {
    success,
    output: "",
    ...(error ? { error } : {}),
    ...(infrastructureFailure ? { infrastructureFailure } : {}),
    duration: 4,
    scenarioDetails: details,
  };
}

function intent(overrides: Partial<RunIntent> = {}) {
  return withExecutionClientContext({
    mode: "run",
    targets: [
      { kind: "scenario", scenario: A },
      { kind: "scenario", scenario: B },
    ],
    ...overrides,
  }, { selection: { kind: "multi-select", scenarios: [A, B] }, initiatedBy: "test-explorer" });
}

function selectedIntent(
  targets: RunIntent["targets"],
  selection: Parameters<typeof withExecutionClientContext>[1]["selection"],
  artifactOwnership?: Parameters<typeof withExecutionClientContext>[1]["artifactOwnership"]
) {
  return withExecutionClientContext(
    { mode: "run", targets },
    { selection, ...(artifactOwnership ? { artifactOwnership } : {}) }
  );
}

function loggerStub() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
}

function nodeCommand(script: string): string {
  return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
}

function rig(
  runScenario: ReturnType<typeof vi.fn> = vi.fn(() => Promise.resolve(output([detail("A")]))),
  _mapped: readonly ScenarioRef[] = []
) {
  const executor = {
    runScenarioWithOutput: runScenario,
    runPathFilterWithOutput: vi.fn(() => Promise.resolve(output([]))),
    runAllTestsWithTagsOutput: vi.fn(),
    runSuiteWithOutput: vi.fn(() => Promise.resolve(output([]))),
    debugScenarioWithOutput: vi.fn(),
    canBatchSelectedTests: vi.fn(() => true),
    workingDirectoryFor: vi.fn(() => "/ws"),
    setForceParallel: vi.fn(),
    registerArtifactSink: vi.fn(() => ({ dispose: () => undefined })),
  } as unknown as TestExecutor;
  const store = {
    beginBatch: vi.fn(() => 11),
    sealBatch: vi.fn((_handle: number, state: "complete" | "partial" | "cancelled") => ({
      id: `artifact-${state}`,
      state,
    })),
  } as unknown as RunArtifactStore;
  const parser = {
    parseFeatureFile: vi.fn(() => ({ scenarios: [] })),
  } as unknown as FeatureParser;
  const logger = loggerStub();
  return {
    gateway: new LegacyArtifactGateway(new LegacyDirectExecutionGateway(
      executor,
      parser,
      trustedWorkspace()
    ), store, logger, executor),
    executor,
    store,
    parser,
    logger,
  };
}

describe("LegacyDirectExecutionGateway", () => {
  it("fails a stale snapshot before planning an empty Test Explorer request", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-stale-"));
    const filePath = path.join(root, "gone.feature");
    fs.writeFileSync(filePath, "Feature: before");
    const snapshot = { filePath, version: sourceFileVersion(filePath)! };
    fs.writeFileSync(filePath, "Feature: after");
    const { gateway, executor, parser } = rig();
    try {
      await expect(gateway.execute(withExecutionClientContext({
        mode: "run",
        targets: [],
        sourceSnapshots: [snapshot],
      }, { selection: { kind: "multi-select", scenarios: [] }, initiatedBy: "test-explorer" }))).rejects.toMatchObject({
        completion: { state: "partial", failure: expect.stringContaining("selected source changed") },
      });
      expect(executor.runScenarioWithOutput).not.toHaveBeenCalled();
      expect(parser.parseFeatureFile).not.toHaveBeenCalled();
    } finally {fs.rmSync(root, { recursive: true, force: true });}
  });

  it("carries Test Explorer source snapshots to each exact target", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-snapshot-"));
    const first = path.join(root, "a.feature");
    const second = path.join(root, "b.feature");
    fs.writeFileSync(first, "Feature: A");
    fs.writeFileSync(second, "Feature: B");
    const scenarios = [
      { ...A, filePath: first },
      { ...B, filePath: second },
    ];
    const snapshots = scenarios.map(({ filePath }) => ({ filePath, version: sourceFileVersion(filePath)! }));
    const { gateway, executor } = rig(vi.fn((options) => Promise.resolve(output([{
      featurePath: options.filePath,
      lineNumber: options.lineNumber,
      scenarioName: options.scenarioName ?? "A",
      status: "passed",
    }]))));
    try {
      await gateway.execute(withExecutionClientContext({
        mode: "run",
        targets: scenarios.map((scenario) => ({ kind: "scenario" as const, scenario })),
        sourceSnapshots: snapshots,
      }, { selection: { kind: "multi-select", scenarios }, initiatedBy: "test-explorer" }));

      expect(vi.mocked(executor.runScenarioWithOutput).mock.calls.map(([options]) =>
        (options as { sourceSnapshots?: unknown }).sourceSnapshots
      )).toEqual([[snapshots[0]], [snapshots[1]]]);
    } finally {fs.rmSync(root, { recursive: true, force: true });}
  });

  it("forwards actual snapshots once to a compatible selected batch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-batch-snapshot-"));
    const first = path.join(root, "a.feature");
    const second = path.join(root, "b.feature");
    fs.writeFileSync(first, "Feature: A");
    fs.writeFileSync(second, "Feature: B");
    const scenarios = [{ ...A, filePath: first }, { ...B, filePath: second }];
    const sourceSnapshots = scenarios.map(({ filePath }) => ({ filePath, version: sourceFileVersion(filePath)! }));
    const run = vi.fn(() => Promise.resolve(output([
      { featurePath: first, lineNumber: 3, scenarioName: "A", status: "passed" },
      { featurePath: second, lineNumber: 7, scenarioName: "B", status: "passed" },
    ])));
    const { gateway, executor } = rig(run);
    try {
      await gateway.execute(withExecutionClientContext({
        mode: "run",
        batchSelectedTests: true,
        sourceSnapshots,
        targets: scenarios.map((scenario) => ({ kind: "scenario" as const, scenario })),
      }, { selection: { kind: "multi-select", scenarios }, initiatedBy: "test-explorer" }));

      expect(executor.runScenarioWithOutput).toHaveBeenCalledWith(expect.objectContaining({
        sourceSnapshots,
        sourceTargets: expect.any(Array),
      }), expect.any(Array));
    } finally {fs.rmSync(root, { recursive: true, force: true });}
  });

  it("applies the requested worker count only for the current run", async () => {
    const { gateway, executor } = rig();
    const completion = await gateway.execute(intent({ maxWorkers: 3 }));
    expect(completion.state).toBe("complete");
    expect(executor.setForceParallel).toHaveBeenNthCalledWith(1, true, 3);
    expect(executor.setForceParallel).toHaveBeenNthCalledWith(2, false);
  });

  it("reports a worker-override cleanup failure without losing completed results", async () => {
    const { gateway, executor } = rig();
    vi.mocked(executor.setForceParallel).mockImplementation((enabled) => {
      if (!enabled) { throw new Error("could not reset workers"); }
    });
    await expect(gateway.execute(intent({ maxWorkers: 2 }))).rejects.toMatchObject({
      completion: { state: "partial", failure: "could not reset workers", results: [expect.objectContaining({ outcome: "passed" })] },
    });
  });

  it("preserves cancellation when worker cleanup also fails", async () => {
    const controller = new AbortController();
    const { gateway, executor } = rig(vi.fn(async () => { controller.abort(); return output([detail("A")]); }));
    vi.mocked(executor.setForceParallel).mockImplementation((enabled) => {
      if (!enabled) { throw new Error("cleanup failed"); }
    });
    await expect(gateway.execute(intent({ maxWorkers: 2 }), { signal: controller.signal })).resolves.toMatchObject({ state: "cancelled" });
    expect(executor.runScenarioWithOutput).toHaveBeenCalledOnce();
  });

  it("reports non-Error executor failures and restores the worker override", async () => {
    const { gateway, executor } = rig(vi.fn().mockRejectedValue("runner unavailable"));
    await expect(gateway.execute(intent({ maxWorkers: 2 }))).rejects.toMatchObject({
      completion: { state: "partial", failure: "runner unavailable" },
    });
    expect(executor.setForceParallel).toHaveBeenLastCalledWith(false);
  });

  it("gives an actionable partial result when the process fails without a report or error", async () => {
    const { gateway } = rig(vi.fn().mockResolvedValue(output([], false)));
    await expect(gateway.execute(intent())).rejects.toMatchObject({ completion: {
      state: "partial", failure: "The test process failed without a complete report.", results: [],
    } });
  });

  it("retains a final multi-project result flag through artifact recording", async () => {
    const { gateway } = rig(vi.fn().mockResolvedValue(output([{ ...detail("A"), multipleProjects: true }])));
    const completion = await gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }));
    expect(completion.results).toEqual([expect.objectContaining({ scenario: A, outcome: "passed", multipleProjects: true })]);
  });

  it.each([{ kind: "suite" } as const, { kind: "tag-expression", expression: "@smoke" } as const])(
    "rejects unsupported debug target %j without starting an executor", async (target) => {
      const { gateway, executor } = rig();
      await expect(gateway.execute(intent({ mode: "debug", targets: [target] }))).rejects.toThrow("Debug mode does not support");
      expect(executor.debugScenarioWithOutput).not.toHaveBeenCalled();
      expect(executor.runSuiteWithOutput).not.toHaveBeenCalled();
      expect(executor.runAllTestsWithTagsOutput).not.toHaveBeenCalled();
    },
  );

  it("dispatches targets sequentially and emits one ordered terminal event", async () => {
    let running = false;
    const calls: string[] = [];
    const run = vi.fn(async (options: { filePath: string }, _target: unknown) => {
      expect(running).toBe(false);
      running = true;
      calls.push(options.filePath);
      await Promise.resolve();
      running = false;
      return output([detail(options.filePath.includes("a.feature") ? "A" : "B")]);
    });
    const { gateway, store } = rig(run);
    const events: ExecutionEvent[] = [];

    const completion = await gateway.execute(intent(), { onEvent: (event) => events.push(event) });

    expect(calls).toEqual(["/ws/a.feature", "/ws/b.feature"]);
    expect(completion).toMatchObject({ state: "complete", passed: 2, failed: 0 });
    expect(completion.artifactId).toBe("artifact-complete");
    expect(events[0]?.kind).toBe("started");
    expect(events.at(-1)?.kind).toBe("finished");
    expect(events.filter((event) => event.kind === "finished")).toHaveLength(1);
    expect(store.sealBatch).toHaveBeenCalledWith(11, "complete");
  });

  it("dispatches a scenarios target as exact refs instead of a global title grep", async () => {
    const run = vi.fn((options: { filePath: string }) => Promise.resolve(output([
      detail(options.filePath.includes("a.feature") ? "A" : "B"),
    ])));
    const { gateway } = rig(run);

    const completion = await gateway.execute(intent({
      targets: [{ kind: "scenarios", scenarios: [A, B] }],
    }));

    expect(completion).toMatchObject({ state: "complete", passed: 2 });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("batches adjacent Test Explorer leaves into one exact generated-target invocation", async () => {
    const run = vi.fn(() => Promise.resolve(output([detail("A"), detail("B")])));
    const { gateway, executor } = rig(run);

    const completion = await gateway.execute(intent({ batchSelectedTests: true }));

    expect(completion).toMatchObject({ state: "complete", passed: 2 });
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      sourceTargets: [
        { filePath: A.filePath, lines: [A.line] },
        { filePath: B.filePath, lines: [B.line] },
      ],
    }), expect.arrayContaining([
      expect.objectContaining({ scenario: A, resultLines: [A.line] }),
      expect.objectContaining({ scenario: B, resultLines: [B.line] }),
    ]));
    expect(executor.workingDirectoryFor).toHaveBeenCalledTimes(2);
  });

  it("does not batch leaves resolved to different working directories", async () => {
    const run = vi.fn((options: { filePath: string }) => Promise.resolve(output([
      detail(options.filePath.includes("a.feature") ? "A" : "B"),
    ])));
    const { gateway, executor } = rig(run);
    vi.mocked(executor.workingDirectoryFor).mockImplementation((file) => file.includes("a.feature") ? "/one" : "/two");

    await gateway.execute(intent({ batchSelectedTests: true }));

    expect(run).toHaveBeenCalledTimes(2);
  });

  it("chunks a large adjacent selection before the conservative source limit", async () => {
    const refs = Array.from({ length: 65 }, (_value, index) => ({
      filePath: "/ws/many.feature", line: index + 1, name: `Case ${index + 1}`, kind: "scenario" as const,
    }));
    const byLine = new Map(refs.map((scenario) => [scenario.line, scenario]));
    const run = vi.fn((options: { sourceTargets: Array<{ lines: number[] }> }) => Promise.resolve(output(
      options.sourceTargets.flatMap(({ lines }) => lines.map((line) => {
        const scenario = byLine.get(line)!;
        return { featurePath: scenario.filePath, lineNumber: line, scenarioName: scenario.name, status: "passed", durationMs: 1 };
      }))
    )));
    const { gateway } = rig(run);

    await expect(gateway.execute(intent({
      batchSelectedTests: true,
      targets: refs.map((scenario) => ({ kind: "scenario" as const, scenario })),
    }))).resolves.toMatchObject({ state: "complete", passed: 65 });

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([options]) => options.sourceTargets[0]!.lines.length)).toEqual([64, 1]);
  });

  it("keeps custom or delegated executor commands as separate invocations", async () => {
    const run = vi.fn((options: { filePath: string }) => Promise.resolve(output([
      detail(options.filePath.includes("a.feature") ? "A" : "B"),
    ])));
    const { gateway, executor } = rig(run);
    vi.mocked(executor.canBatchSelectedTests).mockReturnValue(false);

    await gateway.execute(intent({ batchSelectedTests: true }));

    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps whole Examples blocks and broad targets outside adjacent selected batches", async () => {
    const examples = { filePath: "/ws/a.feature", line: 5, name: "Outline", kind: "examplesBlock" as const, outlineName: "Outline" };
    const after = { filePath: "/ws/b.feature", line: 9, name: "After", kind: "scenario" as const };
    const run = vi.fn((options: { sourceTargets?: Array<{ filePath: string; lines: number[] }> }) => Promise.resolve(output(
      options.sourceTargets === undefined ? [] : options.sourceTargets.flatMap(({ filePath, lines }) => lines.map((line) => {
        const scenario = filePath === A.filePath ? A : after;
        return { featurePath: filePath, lineNumber: line, scenarioName: scenario.name, status: "passed", durationMs: 1 };
      }))
    )));
    const { gateway, parser, executor } = rig(run);
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: [
      { isScenarioOutline: true, lineNumber: 7, outlineName: "Outline", examplesBlockLineNumber: 5 },
    ] } as never);

    await expect(gateway.execute(intent({
      batchSelectedTests: true,
      targets: [
        { kind: "scenario", scenario: A },
        { kind: "scenario", scenario: examples },
        { kind: "scenario", scenario: after },
        { kind: "path", path: "/ws/whole.feature" },
      ],
    }))).resolves.toMatchObject({ state: "complete", passed: 2 });
    expect(run).toHaveBeenCalledTimes(3);
    expect(executor.runPathFilterWithOutput).toHaveBeenCalledOnce();
  });

  it("reports an incomplete selected batch as partial instead of passing the missing leaf", async () => {
    const { gateway } = rig(vi.fn(() => Promise.resolve(output([detail("A")]))));

    await expect(gateway.execute(intent({ batchSelectedTests: true }))).rejects.toMatchObject({
      completion: { state: "partial", passed: 1, failure: expect.stringContaining("/ws/b.feature:7") },
    });
  });

  it("keeps a reported assertion failure but marks an incomplete selected batch partial", async () => {
    const { gateway } = rig(vi.fn(() => Promise.resolve(output([detail("A", "failed")], false))));

    await expect(gateway.execute(intent({ batchSelectedTests: true }))).rejects.toMatchObject({
      completion: { state: "partial", failed: 1, failure: expect.stringContaining("/ws/b.feature:7") },
    });
  });

  it("keeps producer diagnostics when a selected batch is incomplete", async () => {
    const { gateway } = rig(vi.fn(() => Promise.resolve(output(
      [detail("A")], false, "report error", "producer report was incomplete"
    ))));

    await expect(gateway.execute(intent({ batchSelectedTests: true }))).rejects.toMatchObject({
      completion: {
        state: "partial",
        failure: expect.stringContaining("producer report was incomplete"),
      },
    });
  });

  it("carries missing-batch diagnostics without an artifact sink", async () => {
    const { executor, parser } = rig(vi.fn(() => Promise.resolve(output([], false, "report error", "producer diagnostic"))));
    const direct = new LegacyDirectExecutionGateway(executor, parser, trustedWorkspace());

    await expect(direct.execute({
      mode: "run",
      batchSelectedTests: true,
      targets: [{ kind: "scenario", scenario: A }, { kind: "scenario", scenario: B }],
    })).rejects.toMatchObject({ completion: { failure: expect.stringContaining("producer diagnostic") } });
    expect(executor.runScenarioWithOutput).toHaveBeenCalledWith(expect.not.objectContaining({ artifactBatch: expect.anything() }), expect.any(Array));
  });

  it("accepts reported Examples rows whose Playwright titles substitute the outline placeholder", async () => {
    const debit = { filePath: "/ws/cards.feature", line: 7, name: "Card <type>", kind: "outline" as const, outlineName: "Card <type>" };
    const cash = { ...debit, line: 8 };
    const run = vi.fn(() => Promise.resolve(output([
      { featurePath: debit.filePath, lineNumber: 7, scenarioName: "Card debit", outlineName: debit.name, status: "passed", durationMs: 1 },
      { featurePath: cash.filePath, lineNumber: 8, scenarioName: "Card cash", outlineName: cash.name, status: "passed", durationMs: 1 },
    ])));
    const { gateway, parser } = rig(run);
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: [
      { isScenarioOutline: true, lineNumber: 7, outlineName: debit.name, examplesBlockLineNumber: 5 },
      { isScenarioOutline: true, lineNumber: 8, outlineName: cash.name, examplesBlockLineNumber: 5 },
    ] } as never);

    await expect(gateway.execute(intent({
      batchSelectedTests: true,
      targets: [{ kind: "scenario", scenario: debit }, { kind: "scenario", scenario: cash }],
    }))).resolves.toMatchObject({ state: "complete", passed: 2 });
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      sourceTargets: [{ filePath: debit.filePath, lines: [7, 8] }],
    }), expect.any(Array));
  });

  it("splits an overlong selected command before running either half", async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ ...output([], false), selectedBatchTooLarge: true })
      .mockResolvedValueOnce(output([detail("A")]))
      .mockResolvedValueOnce(output([detail("B")]));
    const { gateway } = rig(run);

    await expect(gateway.execute(intent({ batchSelectedTests: true }))).resolves.toMatchObject({
      state: "complete", passed: 2,
    });
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls.slice(1).map(([options]) => options.sourceTargets)).toEqual([
      [{ filePath: A.filePath, lines: [A.line] }],
      [{ filePath: B.filePath, lines: [B.line] }],
    ]);
  });

  it("does not launch the right split after cancellation during the left split", async () => {
    const abort = new AbortController();
    const run = vi.fn()
      .mockResolvedValueOnce({ ...output([], false), selectedBatchTooLarge: true })
      .mockImplementationOnce(async () => {
        abort.abort();
        return output([detail("A")]);
      });
    const { gateway } = rig(run);

    await expect(gateway.execute(intent({ batchSelectedTests: true }), { signal: abort.signal }))
      .resolves.toMatchObject({ state: "cancelled" });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch a second scenarios member after an unsafe output", async () => {
    const failure = "termination unconfirmed";
    const run = vi.fn(() => Promise.resolve({
      ...output([], false, failure, failure),
      admissionUnsafe: true,
      terminationLease: { kind: "posix-group" as const, pgid: 42, failure },
    }));
    const { gateway } = rig(run);

    await expect(gateway.execute(intent({
      targets: [{ kind: "scenarios", scenarios: [A, B] }],
    }))).rejects.toBeInstanceOf(ExecutionFailure);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(["result", "rejection"])("lets cancellation dominate a killed-process %s and skips later targets", async (failure) => {
    const abort = new AbortController();
    const run = vi.fn(async () => {
      abort.abort();
      if (failure === "rejection") {throw new Error("process exited 1");}
      return output([], false, "process exited 1");
    });
    const { gateway, store } = rig(run);

    const completion = await gateway.execute(intent(), { signal: abort.signal });

    expect(completion.state).toBe("cancelled");
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.sealBatch).toHaveBeenCalledWith(11, "cancelled");
  });

  it("seals partial, emits finished, then rejects on infrastructure failure", async () => {
    const run = vi.fn()
      .mockResolvedValueOnce(output([detail("A")]))
      .mockResolvedValueOnce(output([], false, "report missing"));
    const { gateway, store } = rig(run);
    const events: ExecutionEvent[] = [];

    await expect(gateway.execute(intent(), { onEvent: (event) => events.push(event) }))
      .rejects.toMatchObject({
        completion: { state: "partial", passed: 1, failed: 0, failure: "report missing" },
      });
    expect(store.sealBatch).toHaveBeenCalledWith(11, "partial");
    expect(events.filter((event) => event.kind === "finished")).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe("finished");
  });

  it("keeps assertion failures complete when a report is available", async () => {
    const { gateway, store } = rig(vi.fn()
      .mockResolvedValueOnce(output([detail("A", "failed")], false))
      .mockResolvedValueOnce(output([detail("B")])));

    const completion = await gateway.execute(intent());

    expect(completion).toMatchObject({ state: "complete", passed: 1, failed: 1 });
    expect(store.sealBatch).toHaveBeenCalledWith(11, "complete");
  });

  it("seals partial when a nonempty report carries an infrastructure failure", async () => {
    const { gateway, store } = rig(vi.fn(() => Promise.resolve(output(
      [detail("A")],
      false,
      "worker stopped",
      "Playwright reported a global error: worker stopped"
    ))));

    await expect(gateway.execute(intent({
      targets: [{ kind: "scenario", scenario: A }],
    }))).rejects.toMatchObject({
      completion: {
        state: "partial",
        passed: 1,
        failure: "Playwright reported a global error: worker stopped",
      },
    });
    expect(store.sealBatch).toHaveBeenCalledWith(11, "partial");
  });

  it("keeps the run outcome and logs when the sealed artifact disagrees", async () => {
    const { gateway, store, logger } = rig();
    vi.mocked(store.sealBatch).mockReturnValueOnce({
      id: "artifact-partial",
      state: "partial",
    } as never);
    const events: ExecutionEvent[] = [];

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );

    expect(completion).toMatchObject({ state: "complete", artifactId: "artifact-partial" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("disagrees"), {
      run: "complete",
      artifact: "partial",
    });
    const finished = events.at(-1);
    expect(finished?.kind === "finished" && finished.completion.state).toBe("complete");
  });

  it("reports the same terminal state with and without an artifact store", async () => {
    const withStore = await rig().gateway.execute(intent({
      targets: [{ kind: "scenario", scenario: A }],
    }));
    const { executor, parser } = rig();
    const storeless = new LegacyDirectExecutionGateway(
      executor,
      parser,
      trustedWorkspace()
    );

    const withoutStore = await storeless.execute(intent({
      targets: [{ kind: "scenario", scenario: A }],
    }));

    expect(withoutStore.state).toBe(withStore.state);
    expect(withoutStore.failure).toBe(withStore.failure);
  });

  it("preserves successful zero-result behavior when no artifact store exists", async () => {
    const { executor, parser } = rig();
    const gateway = new LegacyDirectExecutionGateway(
      executor,
      parser,
      trustedWorkspace()
    );

    await expect(gateway.execute({
      mode: "run",
      targets: [{ kind: "suite" }],
    })).resolves.toMatchObject({ state: "complete", results: [] });
  });

  it("admits only one active run", async () => {
    let release: (() => void) | undefined;
    const parked = new Promise<void>((resolve) => {release = resolve;});
    const { gateway } = rig(vi.fn(async () => {
      await parked;
      return output([detail("A")]);
    }));
    const first = gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }));

    await expect(gateway.execute(intent())).rejects.toBeInstanceOf(ExecutionAlreadyRunningError);
    release?.();
    await first;
  });

  it("admits the next run when an unsafe output carries no lease to prove", async () => {
    const failure = "Process-group termination could not be confirmed.";
    const { gateway, executor } = rig(vi.fn(() => Promise.resolve({
      ...output([], false, failure, failure),
      admissionUnsafe: true,
    })));

    await expect(gateway.execute(intent({
      targets: [{ kind: "scenario", scenario: A }],
    }))).rejects.toMatchObject({ completion: { failure } });

    await expect(gateway.execute(intent())).rejects.toBeInstanceOf(ExecutionFailure);
    expect(executor.runScenarioWithOutput).toHaveBeenCalledTimes(2);
  });

  it("keeps admission closed after a proven process-tree survivor", async () => {
    // The recorded group still answers the liveness probe.
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const failure = "Process-group termination could not be confirmed.";
    const { gateway, executor, store } = rig(vi.fn(() => Promise.resolve({
      ...output([], false, failure, failure),
      admissionUnsafe: true,
      terminationLease: { kind: "posix-group" as const, pgid: 42, failure },
    })));

    await expect(gateway.execute(intent({
      targets: [{ kind: "scenario", scenario: A }],
    }))).rejects.toMatchObject({ completion: { state: "partial", failure } });

    expect(gateway.running).toBe(false);
    await expect(gateway.execute(intent())).rejects.toBeInstanceOf(ExecutionAdmissionBlockedError);
    expect(executor.runScenarioWithOutput).toHaveBeenCalledOnce();
    expect(store.beginBatch).toHaveBeenCalledTimes(2);
    expect(store.sealBatch).toHaveBeenLastCalledWith(11, "partial");
    kill.mockRestore();
  });

  it("seals a pre-launch cancellation without dispatching", async () => {
    const abort = new AbortController();
    abort.abort();
    const { gateway, executor, store } = rig();

    const completion = await gateway.execute(intent(), { signal: abort.signal });

    expect(completion.state).toBe("cancelled");
    expect(executor.runScenarioWithOutput).not.toHaveBeenCalled();
    expect(store.sealBatch).toHaveBeenCalledWith(11, "cancelled");
  });

  it("cancels between sequential targets after retaining the completed case", async () => {
    const abort = new AbortController();
    const run = vi.fn(() => Promise.resolve(output([detail("A")])));
    const { gateway, store } = rig(run);

    const completion = await gateway.execute(intent(), {
      signal: abort.signal,
      onEvent: (event) => {
        if (event.kind === "case-finished") {abort.abort();}
      },
    });

    expect(completion).toMatchObject({ state: "cancelled", passed: 1 });
    expect(run).toHaveBeenCalledOnce();
    expect(store.sealBatch).toHaveBeenCalledWith(11, "cancelled");
  });

  it("lets an abort racing a failed target dominate before sealing", async () => {
    const abort = new AbortController();
    let release: ((result: RunOutputResult) => void) | undefined;
    const run = vi.fn(() => new Promise<RunOutputResult>((resolve) => {release = resolve;}));
    const { gateway, store } = rig(run);
    const pending = gateway.execute(intent(), { signal: abort.signal });

    abort.abort();
    release?.(output([detail("A")], false, "worker failed", "worker failed"));
    const completion = await pending;

    expect(completion.state).toBe("cancelled");
    expect(store.sealBatch).toHaveBeenCalledWith(11, "cancelled");
  });

  it("ignores late live events after finished", async () => {
    let late: (() => void) | undefined;
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as { progress: RunProgressObserver }).progress;
      late = () => {
        progress.onTestEnd?.(detail("A"), 1, 1);
        progress.onBegin?.(1);
        progress.onProgress?.({ phase: "running", completed: 1, total: 1 });
        progress.onOutput?.("stdout", "late output");
      };
      return output([detail("A")]);
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];
    await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );
    const count = events.length;

    late?.();

    expect(events).toHaveLength(count);
    expect(events.filter((event) => event.kind === "finished")).toHaveLength(1);
  });

  it("rejects invalid worker counts before opening an artifact", async () => {
    const { gateway, store } = rig();
    await expect(gateway.execute(intent({ maxWorkers: 17 }))).rejects.toThrow(/maxWorkers/);
    expect(store.beginBatch).not.toHaveBeenCalled();
  });

  it("runs the exact deep target snapshot after the caller mutates its input", async () => {
    const { executor, parser } = rig();
    const direct = new LegacyDirectExecutionGateway(executor, parser, trustedWorkspace());
    const scenario = { ...A };
    const grouped = [{ ...B }];
    const titles = ["A"];
    const mutable: RunIntent = {
      mode: "run",
      targets: [
        { kind: "scenario", scenario },
        { kind: "scenarios", scenarios: grouped },
        { kind: "path", path: A.filePath, titles },
      ],
    };
    const prepared = await direct.prepare(mutable);

    scenario.name = "mutated";
    grouped[0]!.filePath = "/ws/mutated.feature";
    grouped.push({ ...A, name: "late" });
    titles[0] = "mutated";
    titles.push("late");

    await direct.run(prepared);

    expect(executor.runScenarioWithOutput).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ filePath: A.filePath, scenarioName: A.name }),
      expect.objectContaining({ scenario: A })
    );
    expect(executor.runScenarioWithOutput).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ filePath: B.filePath, scenarioName: B.name }),
      expect.objectContaining({ scenario: B })
    );
    expect(executor.runPathFilterWithOutput).toHaveBeenCalledWith(
      A.filePath,
      expect.any(AbortSignal),
      undefined,
      expect.anything(),
      undefined,
      ["A"]
    );
    expect(Object.isFrozen(prepared.intent.targets[0])).toBe(true);
    expect(Object.isFrozen((prepared.intent.targets[1] as { scenarios: readonly unknown[] }).scenarios)).toBe(true);
  });

  it("exposes the partial completion on infrastructure errors", async () => {
    const { gateway } = rig(vi.fn(() => Promise.reject(new Error("launch failed"))));
    try {
      await gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ExecutionFailure);
      expect((error as ExecutionFailure).completion.failure).toBe("launch failed");
    }
  });

  it("dispatches a tagged scenario as one intersected scenario run", async () => {
    const { gateway, executor, store } = rig();
    const runIntent = withExecutionClientContext({
      mode: "run",
      targets: [{ kind: "scenario", scenario: A, tagExpression: "@smoke" }],
    }, { selection: { kind: "scenario", scenario: A, tagExpression: "@smoke" } });
    await gateway.execute(runIntent);

    expect(executor.runScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: A.filePath, tags: "@smoke" }),
      expect.anything()
    );
    expect(executor.runAllTestsWithTagsOutput).not.toHaveBeenCalled();
    expect(store.beginBatch).toHaveBeenCalledWith(runIntent.selection, []);
  });

  it("dispatches a tagged feature as one intersected path run", async () => {
    const { gateway, executor, store } = rig();
    const runIntent = withExecutionClientContext({
      mode: "run",
      targets: [{ kind: "path", path: A.filePath, tagExpression: "@smoke" }],
    }, { selection: { kind: "feature", filePath: A.filePath, tagExpression: "@smoke" } });
    await gateway.execute(runIntent);

    expect(executor.runPathFilterWithOutput).toHaveBeenCalledWith(
      A.filePath,
      expect.anything(),
      11,
      expect.anything(),
      "@smoke",
      undefined
    );
    expect(executor.runAllTestsWithTagsOutput).not.toHaveBeenCalled();
    expect(store.beginBatch).toHaveBeenCalledWith(runIntent.selection, []);
  });

  it("records a tag-expression selection while dispatching the same expression", async () => {
    const { gateway, executor, store } = rig();
    vi.mocked(executor.runAllTestsWithTagsOutput).mockResolvedValue(output([]));
    const runIntent = withExecutionClientContext({
      mode: "run",
      targets: [{ kind: "tag-expression", expression: "@smoke and not @wip" }],
    }, { selection: { kind: "tag-expression", expression: "@smoke and not @wip" } });

    await gateway.execute(runIntent);

    expect(executor.runAllTestsWithTagsOutput).toHaveBeenCalledWith(
      "@smoke and not @wip",
      expect.anything(),
      11,
      expect.anything()
    );
    expect(store.beginBatch).toHaveBeenCalledWith(runIntent.selection, []);
  });

  it("accumulates streamed output into the completion without dropping its event", async () => {
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as { progress: { onOutput?: (stream: "stdout", text: string) => void } }).progress;
      progress.onOutput?.("stdout", "runner output\n");
      return { ...output([detail("A")]), output: "runner output\n", outputStreamed: true };
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );

    expect(completion.output).toBe("runner output\n");
    expect(events).toContainEqual({ kind: "output", stream: "stdout", text: "runner output\n" });
  });

  it("bounds retained stdout and stderr when a noisy run is cancelled", async () => {
    const abort = new AbortController();
    const bytes = EXECUTION_LIMITS.outputTailBytesPerStream + 4096;
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as {
        progress: { onOutput?: (stream: "stdout" | "stderr", text: string) => void };
      }).progress;
      progress.onOutput?.("stdout", "o".repeat(bytes));
      progress.onOutput?.("stderr", "e".repeat(bytes));
      abort.abort();
      return { ...output([], false, "Cancelled"), outputStreamed: true };
    });
    const { gateway } = rig(run);
    const streamed = { stdout: 0, stderr: 0 };

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      {
        signal: abort.signal,
        onEvent: (event) => {
          // The trailing notice is counted by its own test; this one is about the chunks.
          if (event.kind === "output" && !event.text.startsWith("[Specwright truncated")) {
            streamed[event.stream] += event.text.length;
          }
        },
      }
    );

    expect(completion.state).toBe("cancelled");
    expect(streamed).toEqual({ stdout: bytes, stderr: bytes });
    expect(completion.output).toContain(
      `[Specwright truncated stdout: retained ${EXECUTION_LIMITS.outputTailBytesPerStream} bytes, ` +
      "discarded 4096 bytes.]"
    );
    expect(completion.output).toContain(
      `[Specwright truncated stderr: retained ${EXECUTION_LIMITS.outputTailBytesPerStream} bytes, ` +
      "discarded 4096 bytes.]"
    );
    expect(Buffer.byteLength(completion.output)).toBeLessThanOrEqual(
      (2 * EXECUTION_LIMITS.outputTailBytesPerStream) + 240
    );
  });

  // Every entry point renders either the stream or the completion, never both, so the notice has to
  // travel on the stream as well or a streaming surface would never learn what it lost.
  it("streams one truncation notice per stream as the run's last output", async () => {
    const bytes = EXECUTION_LIMITS.outputTailBytesPerStream + 4096;
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as {
        progress: { onOutput?: (stream: "stdout" | "stderr", text: string) => void };
      }).progress;
      progress.onOutput?.("stdout", "o".repeat(bytes));
      progress.onOutput?.("stderr", "e".repeat(bytes));
      return { ...output([detail("A")]), outputStreamed: true };
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );

    const notices = events.filter(
      (event) => event.kind === "output" && event.text.startsWith("[Specwright truncated")
    );
    expect(notices).toEqual([
      {
        kind: "output",
        stream: "stdout",
        text: `[Specwright truncated stdout: retained ${EXECUTION_LIMITS.outputTailBytesPerStream} ` +
          "bytes, discarded 4096 bytes.]\n",
      },
      {
        kind: "output",
        stream: "stderr",
        text: `[Specwright truncated stderr: retained ${EXECUTION_LIMITS.outputTailBytesPerStream} ` +
          "bytes, discarded 4096 bytes.]\n",
      },
    ]);
    expect(events.at(-1)?.kind).toBe("finished");
    // And the completion still carries them for a surface that never streamed.
    expect(completion.output).toContain("[Specwright truncated stdout:");
  });

  it("emits no truncation notice for a run that kept every byte", async () => {
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as {
        progress: { onOutput?: (stream: "stdout" | "stderr", text: string) => void };
      }).progress;
      progress.onOutput?.("stdout", "short\n");
      return { ...output([detail("A")]), outputStreamed: true };
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];

    await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );

    expect(events.filter((event) => event.kind === "output")).toEqual([
      { kind: "output", stream: "stdout", text: "short\n" },
    ]);
  });

  // What the cancelled row needs on top of the termination ladder: a real child booting, flooding
  // both tails past their limits, and the runner draining them.
  const CHILD_FLOOD_MARGIN_MS = 30_000;

  it.each([
    ["complete", "", false],
    ["partial", "process.exitCode=7", false],
    ["cancelled", "setInterval(() => {}, 1000)", true],
  ] as const)(
    "uses one real runner-owned output tail for a %s run",
    async (expectedState, ending, cancels) => {
      const bytes = EXECUTION_LIMITS.outputTailBytesPerStream + 4096;
      const command = nodeCommand(
        `process.stdout.write("o".repeat(${bytes})+"stdout-tail");` +
        `process.stderr.write("e".repeat(${bytes})+"stderr-tail");${ending}`
      );
      const executor = {
        runSuiteWithOutput: async (
          signal: AbortSignal | undefined,
          _artifactBatch: number | undefined,
          progress: { onOutput?: (stream: "stdout" | "stderr", text: string) => void }
        ): Promise<RunOutputResult> => {
          const result = await runBoundedCommand({
            command,
            workingDir: process.cwd(),
            logger: Logger.create(),
            ...(signal ? { signal } : {}),
            ...(progress.onOutput ? { onOutput: progress.onOutput } : {}),
          });
          return {
            success: result.success,
            output: result.output,
            error: result.error,
            duration: 1,
            ...(result.outputStreamed ? { outputStreamed: true } : {}),
          };
        },
        setForceParallel: vi.fn(),
      } as unknown as TestExecutor;
      const parser = { parseFeatureFile: vi.fn() } as unknown as FeatureParser;
      const gateway = new LegacyDirectExecutionGateway(
        executor,
        parser,
        trustedWorkspace()
      );
      const abort = new AbortController();
      let tailsWritten: () => void = () => undefined;
      const wroteBothTails = new Promise<void>((resolve) => {tailsWritten = resolve;});
      let streamed = "";
      const pending = gateway.execute({
        mode: "run",
        targets: [{ kind: "suite" }],
      }, {
        signal: abort.signal,
        // Watching the gateway's own event stream rather than wrapping progress.onOutput: that
        // handler is the capture's WeakMap key, and a wrapper would start a second tail.
        onEvent: (event) => {
          if (event.kind !== "output") {return;}
          streamed += event.text;
          // Both markers, not just the later write: the two pipes have no cross-ordering
          // guarantee, and on darwin queued stdout chunks can trail the stderr tail.
          if (streamed.includes("stdout-tail") && streamed.includes("stderr-tail")) {tailsWritten();}
        },
      });
      if (cancels) {
        // Cancel only once both tails are on the wire. A fixed delay raced a cold child's first
        // write, which failed the tail assertions below rather than the budget.
        await Promise.race([wroteBothTails, pending.catch(() => undefined)]);
        abort.abort();
      }

      let completion;
      try {
        completion = await pending;
      } catch (error) {
        if (!(error instanceof ExecutionFailure)) {throw error;}
        completion = error.completion;
      }

      expect(completion.state).toBe(expectedState);
      expect(completion.output.match(/\[Specwright truncated stdout:/g)).toHaveLength(1);
      expect(completion.output.match(/\[Specwright truncated stderr:/g)).toHaveLength(1);
      expect(completion.output).toContain("stdout-tail");
      expect(completion.output).toContain("stderr-tail");
      expect(Buffer.byteLength(completion.output)).toBeLessThanOrEqual(
        (2 * EXECUTION_LIMITS.outputTailBytesPerStream) + 240
      );
    },
    // A ceiling shared by all three rows but sized for the cancelled one, which aborts a real child
    // and must clear the Windows termination ladder. The other two settle in milliseconds regardless.
    WINDOWS_TERMINATION_WORST_CASE_MS + CHILD_FLOOD_MARGIN_MS
  );

  it("captures all reported rows for a declaration-line outline intent", async () => {
    const outline = {
      filePath: A.filePath,
      line: 4,
      name: "Divide",
      kind: "outline" as const,
      outlineName: "Divide",
    };
    const rows = [9, 10].map((lineNumber, index) => ({
      filePath: A.filePath,
      name: `Example #${index + 1}`,
      line: lineNumber,
      lineNumber,
      range: {} as never,
      steps: [],
      isScenarioOutline: true as const,
      outlineLineNumber: 4,
      outlineName: "Divide",
      examplesBlockLineNumber: 7,
    }));
    const details = rows.map((row) => ({
      featurePath: row.filePath,
      lineNumber: row.lineNumber,
      scenarioName: row.name,
      outlineName: row.outlineName,
      status: "passed" as const,
    }));
    const { gateway, executor, parser, store } = rig(vi.fn(() => Promise.resolve(output(details))));
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: rows } as never);

    const completion = await gateway.execute(selectedIntent(
      [{ kind: "scenario", scenario: outline }],
      { kind: "scenario", scenario: outline }
    ));

    expect(completion.results).toHaveLength(2);
    expect(executor.runScenarioWithOutput).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executor.runScenarioWithOutput).mock.calls.map(([options, target]) => ({
      lines: (options as { sourceLineTargets?: readonly number[] }).sourceLineTargets,
      target,
    }))).toEqual([
      { lines: [9, 10], target: { scenario: outline, resultLines: [9, 10] } },
    ]);
    expect(store.beginBatch).toHaveBeenCalledWith(
      { kind: "scenario", scenario: outline },
      []
    );
  });

  it("excludes every separately mapped Examples block from an enclosing outline capture", async () => {
    const outline = {
      filePath: A.filePath,
      line: 4,
      name: "Divide",
      kind: "outline" as const,
      outlineName: "Divide",
    };
    const mappedBlock = {
      filePath: A.filePath,
      line: 11,
      name: "Divide edge cases",
      kind: "examplesBlock" as const,
      outlineName: "Divide",
    };
    const rows = [
      { lineNumber: 9, examplesBlockLineNumber: 7 },
      { lineNumber: 13, examplesBlockLineNumber: 11 },
    ].map(({ lineNumber, examplesBlockLineNumber }) => ({
      filePath: A.filePath,
      name: `Example #${lineNumber}`,
      line: lineNumber,
      lineNumber,
      range: {} as never,
      steps: [],
      isScenarioOutline: true as const,
      outlineLineNumber: 4,
      outlineName: "Divide",
      examplesBlockLineNumber,
    }));
    const { gateway, executor, parser } = rig(vi.fn(() => Promise.resolve(output([]))));
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: rows } as never);

    await gateway.execute(selectedIntent(
      [{ kind: "scenario", scenario: outline }],
      { kind: "scenario", scenario: outline },
      [outline, mappedBlock]
    ));

    expect(executor.runScenarioWithOutput).toHaveBeenCalledOnce();
    expect(executor.runScenarioWithOutput).toHaveBeenCalledWith(
      expect.objectContaining({ sourceLineTargets: [9] }),
      { scenario: outline, resultLines: [9] }
    );
  });

  it("fails a parse-none outline before invoking the runner", async () => {
    const outline = {
      filePath: A.filePath,
      line: 4,
      name: "Divide",
      kind: "outline" as const,
      outlineName: "Divide",
    };
    const { gateway, executor } = rig();

    await expect(gateway.execute(selectedIntent(
      [{ kind: "scenario", scenario: outline }],
      { kind: "scenario", scenario: outline }
    ))).rejects.toMatchObject({
      completion: { state: "partial", failure: expect.stringContaining("Could not resolve exact example rows") },
    });

    expect(executor.runScenarioWithOutput).not.toHaveBeenCalled();
  });

  it("does not retry an unsafe whole-outline invocation", async () => {
    const outline = {
      filePath: A.filePath,
      line: 4,
      name: "Divide",
      kind: "outline" as const,
      outlineName: "Divide",
    };
    const rows = [9, 10].map((lineNumber) => ({
      filePath: A.filePath,
      name: `Example #${lineNumber}`,
      line: lineNumber,
      lineNumber,
      range: {} as never,
      steps: [],
      isScenarioOutline: true as const,
      outlineLineNumber: 4,
      outlineName: "Divide",
      examplesBlockLineNumber: 7,
    }));
    const failure = "row process remained alive";
    const run = vi.fn(() => Promise.resolve({
      ...output([], false, failure, failure),
      admissionUnsafe: true,
      terminationLease: { kind: "posix-group" as const, pgid: 42, failure },
    }));
    const { gateway, executor, parser } = rig(run);
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: rows } as never);

    await expect(gateway.execute(selectedIntent(
      [{ kind: "scenario", scenario: outline }],
      { kind: "scenario", scenario: outline }
    ))).rejects.toBeInstanceOf(ExecutionFailure);

    expect(executor.runScenarioWithOutput).toHaveBeenCalledTimes(1);
  });

  it.each(["run", "debug"] as const)("%s dispatches each Examples-block row by its exact generated-test source line", async (mode) => {
    const block = {
      filePath: A.filePath,
      line: 7,
      name: "Divide edge cases",
      kind: "examplesBlock" as const,
      outlineName: "Divide",
    };
    const rows = [9, 10].map((lineNumber) => ({
      filePath: A.filePath,
      name: `Example #${lineNumber}`,
      line: lineNumber,
      lineNumber,
      range: {} as never,
      steps: [],
      isScenarioOutline: true as const,
      outlineLineNumber: 4,
      outlineName: "Divide",
      examplesBlockLineNumber: 7,
    }));
    const events: ExecutionEvent[] = [];
    const run = vi.fn(async (options: TestExecutionOptions) => {
      options.progress?.onProgress?.({ phase: "finishing" });
      expect(events.some((event) => event.kind === "progress" && event.progress.phase === "finishing"))
        .toBe(options.lineNumber === 10);
      return output([]);
    });
    const { gateway, executor, parser } = rig(run);
    vi.mocked(executor.debugScenarioWithOutput).mockImplementation(run);
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: rows } as never);

    await gateway.execute({ ...selectedIntent(
      [{ kind: "scenario", scenario: block }],
      { kind: "scenario", scenario: block }
    ), mode }, { onEvent: (event) => events.push(event) });

    expect(vi.mocked(mode === "run" ? executor.runScenarioWithOutput : executor.debugScenarioWithOutput).mock.calls.map(([options, target]) => ({
      line: (options as { lineNumber?: number }).lineNumber,
      target,
    }))).toEqual([
      { line: 9, target: { scenario: block, resultLines: [9] } },
      { line: 10, target: { scenario: block, resultLines: [10] } },
    ]);
  });

  it.each(["cancelled", "unsafe"] as const)("stops an Examples block after a %s first row", async (reason) => {
    const block = { ...A, line: 7, kind: "examplesBlock" as const, outlineName: "Divide" };
    const rows = [9, 10].map((lineNumber) => ({
      filePath: A.filePath, name: `row ${lineNumber}`, lineNumber, steps: [],
      isScenarioOutline: true as const, outlineLineNumber: 4, outlineName: "Divide",
      examplesBlockLineNumber: 7,
    }));
    const abort = new AbortController();
    const run = vi.fn(async () => {
      if (reason === "cancelled") {
        abort.abort();
        return output([], false, "Cancelled");
      }
      return { ...output([], false, "debug process still alive"), admissionUnsafe: true };
    });
    const { gateway, parser } = rig(run);
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: rows } as never);
    const completion = gateway.execute(selectedIntent(
      [{ kind: "scenario", scenario: block }], { kind: "scenario", scenario: block }
    ), { signal: abort.signal });
    if (reason === "cancelled") {
      await expect(completion).resolves.toMatchObject({ state: "cancelled" });
    } else {
      await expect(completion).rejects.toMatchObject({ completion: { state: "partial", failure: "debug process still alive" } });
    }
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("keeps retry history in mixed repetitions, flaky first: %s", async (flakyFirst) => {
    const clean = { ...detail("A"), durationMs: 15 };
    const retried = { ...detail("A"), attempts: 2, flaky: true, durationMs: 9 };
    const { gateway } = rig(vi.fn(async () => output(flakyFirst ? [retried, clean] : [clean, retried])));
    const completion = await gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }));
    expect(completion.results).toMatchObject([{ outcome: "passed", attempts: 2, flaky: true, durationMs: 15 }]);
  });

  it("preserves a failed repetition and its diagnostics when cancellation races the final report", async () => {
    const abort = new AbortController();
    const { gateway } = rig(vi.fn(async ({ progress }: { progress: RunProgressObserver }) => {
      progress.onTestEnd?.(detail("A"), 1, 1);
      abort.abort();
      return output([{ ...detail("A", "failed"), errorMessage: "first repetition" }, detail("A")], false);
    }));
    const completion = await gateway.execute(intent(), { signal: abort.signal });
    expect(completion).toMatchObject({ state: "cancelled", passed: 0, failed: 1,
      results: [{ outcome: "failed", errorMessage: "first repetition", attempts: 1 }],
    });
  });

  it("retains the failing project when a later project reports a worse outcome", async () => {
    const { gateway } = rig(vi.fn().mockResolvedValue(output([
      { ...detail("A"), projectName: "chromium" },
      { ...detail("A", "failed"), projectName: "firefox", errorMessage: "firefox failed" },
    ], false)));
    const completion = await gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }));
    expect(completion).toMatchObject({ failed: 1, passed: 0, results: [
      { outcome: "failed", errorMessage: "firefox failed", multipleProjects: true },
    ] });
  });

  it("marks different or missing project environments as mixed", async () => {
    const { gateway } = rig(vi.fn().mockResolvedValue(output([
      { ...detail("A"), projectName: "chromium", environment: "QA" },
      { ...detail("A"), projectName: "firefox", environment: "Staging" },
      { ...detail("B"), projectName: "chromium", environment: "QA" },
      { ...detail("B"), projectName: "firefox" },
    ])));
    const completion = await gateway.execute(intent());
    expect(completion.results).toMatchObject([
      { scenario: A, multipleProjects: true, environment: undefined, mixedEnvironments: true },
      { scenario: B, multipleProjects: true, environment: undefined, mixedEnvironments: true },
    ]);
  });

  it("finishes immutable and releases admission when artifact sealing fails", async () => {
    const { gateway, store, logger } = rig();
    vi.mocked(store.sealBatch).mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
    const events: ExecutionEvent[] = [];

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );

    expect(completion).toMatchObject({ state: "complete", passed: 1 });
    expect(completion.artifactId).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("storage unavailable"));
    const finished = events.find((event) => event.kind === "finished");
    expect(finished?.kind === "finished" && Object.isFrozen(finished.completion)).toBe(true);
    expect(finished?.kind === "finished" && Object.isFrozen(finished.completion.results)).toBe(true);
    await expect(gateway.execute(intent({ targets: [] }))).resolves.toMatchObject({
      state: "complete",
    });
  });

  it("keeps recording and projecting cases that land after an abort", async () => {
    const abort = new AbortController();
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as {
        progress: {
          onTestEnd?: (detail: ScenarioResult, completed: number, total: number) => void;
          onOutput?: (stream: "stdout" | "stderr", text: string) => void;
        };
      }).progress;
      abort.abort();
      progress.onTestEnd?.(detail("A"), 1, 2);
      progress.onOutput?.("stdout", "teardown after stop\n");
      return { success: false, output: "", error: "Cancelled", duration: 1, outputStreamed: true };
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { signal: abort.signal, onEvent: (event) => events.push(event) }
    );

    expect(completion.state).toBe("cancelled");
    expect(completion.results.map((result) => result.scenario.name)).toEqual(["A"]);
    expect(completion.passed).toBe(1);
    expect(completion.output).toContain("teardown after stop");
    expect(events).toContainEqual({
      kind: "output",
      stream: "stdout",
      text: "teardown after stop\n",
    });
  });

  it("forwards the runner's own case total as one begin event", async () => {
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as { progress: { onBegin?: (total: number) => void } }).progress;
      progress.onBegin?.(7);
      return output([detail("A")]);
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];

    await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) }
    );

    expect(events).toContainEqual({ kind: "begin", total: 7 });
  });

  it.each([
    [{ kind: "scenarios" as const, scenarios: [A, B] }],
    [{ kind: "scenario" as const, scenario: A }, { kind: "scenario" as const, scenario: B }],
  ])("forwards finishing only from the final invocation while it remains active (%j)", async (...targets) => {
    let release!: () => void;
    let ready!: () => void;
    const hold = new Promise<void>((resolve) => {release = resolve;});
    const started = new Promise<void>((resolve) => {ready = resolve;});
    const events: ExecutionEvent[] = [];
    const run = vi.fn(async (options: { filePath: string; progress: RunProgressObserver }) => {
      options.progress.onProgress?.({ phase: "running", completed: 0, total: 1 });
      options.progress.onTestEnd?.(detail(options.filePath === A.filePath ? "A" : "B"), 1, 1);
      options.progress.onProgress?.({ phase: "finishing" });
      expect(events.some((event) => event.kind === "progress" && event.progress.phase === "finishing"))
        .toBe(options.filePath === B.filePath);
      if (options.filePath === B.filePath) {ready(); await hold;}
      return output([detail(options.filePath === A.filePath ? "A" : "B")]);
    });
    const { gateway } = rig(run);
    const execution = gateway.execute(intent({ targets }),
      { onEvent: (event) => events.push(event) });
    await started;
    expect(gateway.running).toBe(true);
    expect(events.filter((event) => event.kind === "progress" && event.progress.phase === "finishing"))
      .toHaveLength(1);
    release();
    await execution;
    expect(events.filter((event) => event.kind === "progress" && event.progress.phase === "finishing"))
      .toHaveLength(1);
  });

  it("does not inherit an earlier target's producer end when final progress is unavailable", async () => {
    const run = vi.fn(async (options: { filePath: string; progress: RunProgressObserver }) => {
      if (options.filePath === A.filePath) {options.progress.onProgress?.({ phase: "finishing" });}
      return output([detail(options.filePath === A.filePath ? "A" : "B")]);
    });
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];
    await gateway.execute(intent(), { onEvent: (event) => events.push(event) });
    expect(events.some((event) => event.kind === "progress" && event.progress.phase === "finishing")).toBe(false);
  });

  it.each([
    [1, 2], [2, 3],
  ])("preserves multi-project retry uncertainty for attempts %i and %i", async (first, second) => {
    const run = vi.fn(async () => output([
      { ...detail("A"), projectName: "chromium", attempts: first, flaky: first > 1 },
      { ...detail("A"), projectName: "firefox", attempts: second, flaky: second > 1 },
    ]));
    const { gateway } = rig(run);
    const events: ExecutionEvent[] = [];
    const completion = await gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }),
      { onEvent: (event) => events.push(event) });
    expect(completion.results).toHaveLength(1);
    expect(completion.results[0]).toMatchObject({ outcome: "passed", attempts: second, flaky: true, multipleProjects: true });
    for (const event of events) {
      if (event.kind === "case-finished") {expect([event.completed, event.total]).toEqual([1, 1]);}
    }
  });

  it("aggregates a few hundred cases with work linear in the case count", async () => {
    const cases = 400;
    // Every read of a landed case is counted: re-walking the accumulated set per case would make
    // the total grow with the square of the case count.
    let reads = 0;
    const details: ScenarioResult[] = Array.from({ length: cases }, (_, index) => ({
      featurePath: "/ws/scale.feature",
      lineNumber: index + 1,
      get scenarioName() {
        reads += 1;
        return `S${index}`;
      },
      status: "passed" as const,
      durationMs: 1,
      projectName: index % 2 === 0 ? "chromium" : "firefox",
    }));
    const run = vi.fn(async (options: unknown) => {
      const progress = (options as {
        progress: { onTestEnd?: (detail: ScenarioResult, completed: number, total: number) => void };
      }).progress;
      details.forEach((entry, index) => progress.onTestEnd?.(entry, index + 1, cases));
      return output(details);
    });
    const { gateway } = rig(run);
    const emitted: ExecutionCaseResult[] = [];

    const completion = await gateway.execute(
      intent({ targets: [{ kind: "scenario", scenario: A }] }),
      {
        onEvent: (event) => {
          if (event.kind === "case-finished") {emitted.push(event.result);}
        },
      }
    );

    expect(completion.results).toHaveLength(cases);
    expect(completion.passed).toBe(cases);
    expect(emitted).toHaveLength(cases);
    // One derivation while the case lands and one when the final report repeats it. Folding the
    // accumulated set again per case, on the event path or to answer the completion, squares this.
    expect(reads).toBe(2 * cases);
    expect(new Set(completion.results).size).toBe(cases);
  });

  describe("per-run detail budget", () => {
    type RunOptions = { readonly filePath: string; readonly progress: RunProgressObserver };

    // Step detail sized as a share of the run's cap. What is under test is which cases keep their
    // steps, so the sizes carry wide margins and no assertion depends on an exact byte count.
    function stepped(
      name: string,
      capShare: number,
      status: ScenarioResult["status"] = "passed"
    ): ScenarioResult {
      return {
        featurePath: `/ws/${name.toLowerCase()}.feature`,
        lineNumber: 3,
        scenarioName: name,
        status,
        durationMs: 4,
        steps: [{
          title: "s".repeat(Math.floor(EXECUTION_LIMITS.liveDetailBytesPerRun * capShare)),
          status: "passed",
        }],
      };
    }

    function resultFor(completion: RunCompletion, name: string): ExecutionCaseResult | undefined {
      return completion.results.find((result) => result.scenario.name === name);
    }

    it("keeps detail accounting stable when the report repeats one case", async () => {
      const repeated = stepped("Repeated", 0.25);
      const later = stepped("Later", 0.6);
      const overflow = stepped("Overflow", 0.25);
      const { gateway } = rig(vi.fn(async (options: RunOptions) => {
        if (options.filePath !== A.filePath) {return output([later, overflow]);}
        options.progress.onTestEnd?.(repeated, 1, 1);
        return output(Array.from({ length: 12 }, () => repeated));
      }));

      const completion = await gateway.execute(intent());

      expect(resultFor(completion, "Repeated")?.steps).toHaveLength(1);
      // Room for this one only if every replaced copy gave back exactly what it charged.
      expect(resultFor(completion, "Later")?.steps).toHaveLength(1);
      // And no more room than that: giving back more than was charged would admit this one.
      expect(resultFor(completion, "Overflow")?.steps).toBeUndefined();
    });

    it("drops the steps of a case past the cap and leaves the retained ones alone", async () => {
      const first = stepped("First", 0.7);
      const second = { ...stepped("Second", 0.7, "failed"), errorMessage: "expected true" };
      const { gateway } = rig(vi.fn(async (options: RunOptions) =>
        options.filePath === A.filePath ? output([first]) : output([second], false)));

      const completion = await gateway.execute(intent());

      expect(resultFor(completion, "First")?.steps).toHaveLength(1);
      expect(resultFor(completion, "Second")).toMatchObject({
        outcome: "failed",
        durationMs: 4,
        errorMessage: "expected true",
      });
      expect(resultFor(completion, "Second")?.steps).toBeUndefined();
      expect(completion).toMatchObject({ state: "complete", passed: 1, failed: 1 });
    });

    it("admits a live-charged bundle without paying twice, at the full configured cap", async () => {
      const streamed = stepped("Streamed", 0.6);
      const overflow = stepped("Overflow", 0.5);
      const { gateway } = rig(vi.fn(async (options: RunOptions) => {
        if (options.filePath !== A.filePath) {return output([overflow]);}
        // The live session pays for the bundle first, keyed by the result object it forwards,
        // exactly as live-run-session does; the accumulator then retains the same object.
        options.progress.detailBudget?.take(
          Buffer.byteLength(JSON.stringify(streamed.steps)),
          streamed
        );
        options.progress.onTestEnd?.(streamed, 1, 1);
        return output([streamed]);
      }));

      const completion = await gateway.execute(intent());

      // Double-charging the shared bundle would put 1.2 caps of charge on a 1.0 cap and drop these.
      expect(resultFor(completion, "Streamed")?.steps).toHaveLength(1);
      // The live charge itself still counts: there is no room left for an unrelated 0.5-cap case.
      expect(resultFor(completion, "Overflow")?.steps).toBeUndefined();
    });

    it("admits a live-charged stack-only bundle without paying for the stack twice", async () => {
      const stackOnly: ScenarioResult = {
        featurePath: "/ws/a.feature",
        lineNumber: 3,
        scenarioName: "StackOnly",
        status: "failed",
        durationMs: 4,
        errorMessage: "boom",
        errorStack: "s".repeat(Math.floor(EXECUTION_LIMITS.liveDetailBytesPerRun * 0.6)),
      };
      const { gateway } = rig(vi.fn(async (options: RunOptions) => {
        if (options.filePath !== A.filePath) {return output([]);}
        options.progress.detailBudget?.take(
          Buffer.byteLength(stackOnly.errorStack ?? ""),
          stackOnly
        );
        options.progress.onTestEnd?.(stackOnly, 1, 1);
        return output([stackOnly], false);
      }));

      const completion = await gateway.execute(intent());

      // A doubled stack charge would put 1.2 caps on a 1.0 cap and drop the stack.
      expect(resultFor(completion, "StackOnly")?.errorStack).toBeDefined();
    });

    it("keeps the steps of a replacement that only fits once the replaced copy is released", async () => {
      const heavy = stepped("Heavy", 0.6);
      const { gateway } = rig(vi.fn(async (options: RunOptions) => {
        if (options.filePath !== A.filePath) {return output([]);}
        options.progress.onTestEnd?.(heavy, 1, 1);
        // The report repeats the case the live stream already delivered.
        return output([heavy]);
      }));

      const completion = await gateway.execute(intent());

      expect(resultFor(completion, "Heavy")?.steps).toHaveLength(1);
    });

    it("charges the error stack to the same budget, favoring it over steps past the cap", async () => {
      const stack = "at step (a.feature:3)\n".repeat(64);
      const heavy = {
        ...stepped("Heavy", 0.95, "failed"),
        errorMessage: "expected true",
        errorStack: "s".repeat(Math.floor(EXECUTION_LIMITS.liveDetailBytesPerRun * 0.1)),
      };
      const light = { ...detail("B", "failed"), errorMessage: "expected true", errorStack: stack };
      const { gateway } = rig(vi.fn(async (options: RunOptions) =>
        (options.filePath === A.filePath ? output([heavy], false) : output([light], false))));

      const completion = await gateway.execute(intent());

      expect(resultFor(completion, "Heavy")).toMatchObject({ errorMessage: "expected true" });
      // The whole bundle does not fit, so the bulky steps are dropped and the small, high-value
      // stack keeps riding; the identity and the message always survive.
      expect(resultFor(completion, "Heavy")?.steps).toBeUndefined();
      expect(resultFor(completion, "Heavy")?.errorStack).toBeDefined();
      expect(resultFor(completion, "B")?.errorStack).toBe(stack);
    });

    it("bounds long failure messages while keeping a short stack and charging both", async () => {
      const huge = { ...detail("A", "failed"), errorMessage: "x".repeat(EXECUTION_LIMITS.liveDetailBytesPerRun + 1),
        errorStack: "at login.ts:4" };
      const { gateway } = rig(vi.fn(async () => output([huge], false)));
      const result = (await gateway.execute(intent())).results[0]!;
      expect(result.errorMessage).toHaveLength(1024);
      expect(result.errorStack).toBe(huge.errorStack);
    });

    it.each([true, false])("reserves the final failure's stack without reordering results, live: %s", async (streamed) => {
      const passing = stepped("First", 0.99);
      const failure = { ...detail("B", "failed"), errorMessage: "Login failed",
        errorStack: "s".repeat(3.5 * 1024 * 1024) };
      const { gateway } = rig(vi.fn(async ({ progress }: RunOptions) => {
        if (streamed) {
          const live = progress.detailBudget!.retain({ ...failure });
          progress.onTestEnd?.(live.result, 1, 2);
          progress.detailBudget!.release(live.detailBytes, live.result);
        }
        return output([passing, failure], false);
      }));
      const completion = await gateway.execute(intent({ targets: [{ kind: "scenario", scenario: A }] }));
      expect(resultFor(completion, "First")?.steps).toBeUndefined();
      expect(resultFor(completion, "B")?.errorMessage).toBe("Login failed");
      expect(resultFor(completion, "B")?.errorStack).toBe(failure.errorStack);
      expect(completion.results.map((result) => result.scenario.name)).toEqual(streamed ? ["B", "First"] : ["First", "B"]);
    });

    it("drops an error stack that does not fit even on its own", async () => {
      const first = stepped("First", 0.7);
      const failing = {
        ...detail("B", "failed"),
        errorMessage: "boom",
        errorStack: "s".repeat(Math.floor(EXECUTION_LIMITS.liveDetailBytesPerRun * 0.6)),
      };
      const { gateway } = rig(vi.fn(async (options: RunOptions) =>
        (options.filePath === A.filePath ? output([first]) : output([failing], false))));

      const completion = await gateway.execute(intent());

      expect(resultFor(completion, "First")?.steps).toHaveLength(1);
      expect(resultFor(completion, "B")).toMatchObject({ errorMessage: "boom" });
      expect(resultFor(completion, "B")?.errorStack).toBeUndefined();
    });

    it("gives nothing back when a case whose steps were refused is replaced", async () => {
      const held = stepped("Held", 0.7);
      const refused = stepped("Refused", 0.5);
      const afterRefusal = stepped("AfterRefusal", 0.4);
      const small = stepped("Small", 0.1);
      const { gateway } = rig(vi.fn(async (options: RunOptions) =>
        options.filePath === A.filePath
          ? output([held, refused, refused])
          : output([afterRefusal, small])));

      const completion = await gateway.execute(intent());

      expect(resultFor(completion, "Held")?.steps).toHaveLength(1);
      expect(resultFor(completion, "Refused")?.steps).toBeUndefined();
      // Replacing the refused case must not hand back a share it never took.
      expect(resultFor(completion, "AfterRefusal")?.steps).toBeUndefined();
      // The budget still admits what genuinely fits.
      expect(resultFor(completion, "Small")?.steps).toHaveLength(1);
    });
  });
});

describe("LegacyArtifactGateway lifecycle diagnostics", () => {
  it("captures the outcome for the issued handle after running a copy with the same operation ID", async () => {
    const { gateway, store } = rig();
    const selection = { kind: "scenario", scenario: A } as const;
    const prepared = await gateway.prepare(selectedIntent([selection], selection));

    const copied = await gateway.run({ ...prepared });
    const issued = await gateway.run(prepared);

    const passed = { state: "complete", passed: 1, results: [{ scenario: A, outcome: "passed" }] };
    expect(copied).toMatchObject(passed);
    expect(issued).toMatchObject({ ...passed, artifactId: "artifact-complete" });
    expect(copied.artifactId).toBeUndefined();
    expect(store.beginBatch).toHaveBeenCalledExactlyOnceWith(selection, []);
  });

  const prepared = { operationId: "operation-1", identity: { engine: "legacy-direct" }, intent: { mode: "run", targets: [] } } as never;
  const completion = (state: "complete" | "partial" | "cancelled") => ({ identity: { engine: "legacy-direct" }, state, results: [], output: "", passed: 0, failed: 0, durationMs: 1 }) as never;

  function fake(
    run: () => Promise<unknown>,
    prepare = async () => prepared,
    artifactOwnership?: () => readonly ScenarioRef[]
  ) {
    const logger = loggerStub();
    const engine = { running: false, prepare: vi.fn(prepare), run: vi.fn(run), debug: vi.fn(run), executeWithArtifactBatch: vi.fn(run), cancel: vi.fn(), dispose: vi.fn(), diagnose: vi.fn(), discover: vi.fn() };
    const artifacts = { beginBatch: vi.fn(() => 1), sealBatch: vi.fn(() => ({ id: "artifact-1", state: "complete" })) };
    const executor = { registerArtifactSink: vi.fn(() => ({ dispose: () => undefined })) };
    return { gateway: new LegacyArtifactGateway(engine as never, artifacts as never, logger, executor as never, artifactOwnership), logger, engine };
  }

  it("stops before capture if mappings changed during preparation", async () => {
    let current = true;
    const { gateway, engine } = fake(async () => completion("complete"), async () => {
      current = false;
      return prepared;
    });
    const batch = withExecutionClientContext({ mode: "run", targets: [] }, {
      selection: { kind: "suite" }, preflightCurrent: () => current,
    });
    await expect(gateway.execute(batch)).rejects.toThrow("Traceability changed during preflight");
    expect(engine.executeWithArtifactBatch).not.toHaveBeenCalled();
  });

  it("logs success, cancellation, failures, and a missing capture without payloads", async () => {
    const success = fake(async () => completion("complete"));
    await success.gateway.run(prepared);
    expect(success.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({ operationId: "operation-1", state: "complete", captureState: "missing" }));
    expect(success.logger.info).toHaveBeenCalledTimes(1);
    const captured = fake(async () => completion("complete"));
    await captured.gateway.execute(intent());
    expect(captured.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({ artifactId: "artifact-1", initiatedBy: "test-explorer", engine: "legacy-direct", schemaProfile: "unknown", durationMs: expect.any(Number), captureState: "captured" }));
    expect(captured.logger.info).toHaveBeenCalledTimes(1);
    const cancelled = fake(async () => completion("cancelled"));
    await cancelled.gateway.run(prepared);
    expect(cancelled.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({ cancelled: true, state: "cancelled" }));
    expect(cancelled.logger.info).toHaveBeenCalledTimes(1);
    const known = fake(async () => { throw new ExecutionFailure(completion("partial")); });
    await expect(known.gateway.run(prepared)).rejects.toBeInstanceOf(ExecutionFailure);
    expect(known.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({ state: "partial" }));
    expect(known.logger.info).toHaveBeenCalledTimes(1);
    const unexpected = fake(async () => { throw new Error("/private/secret.feature"); });
    await expect(unexpected.gateway.run(prepared)).rejects.toThrow("secret.feature");
    expect(unexpected.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({ state: "unexpected-rejection" }));
    expect(unexpected.logger.info).toHaveBeenCalledTimes(1);
    const capturedUnexpected = fake(async () => { throw new Error("transport failed"); });
    await expect(capturedUnexpected.gateway.execute(intent())).rejects.toThrow("transport failed");
    expect(capturedUnexpected.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({ state: "unexpected-rejection", artifactId: "artifact-1", durationMs: expect.any(Number) }));
    expect(capturedUnexpected.logger.info).toHaveBeenCalledTimes(1);
  });

  it("logs a direct preparation rejection once without changing the error", async () => {
    const failure = new Error("prepare failed");
    const direct = fake(async () => completion("complete"), async () => { throw failure; });

    await expect(direct.gateway.prepare({ mode: "run", targets: [] })).rejects.toBe(failure);
    expect(direct.logger.info).toHaveBeenCalledTimes(1);
    expect(direct.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({
      state: "prepare-rejected",
      captureState: "missing",
      initiatedBy: "unknown",
      engine: "legacy-direct",
      schemaProfile: "unknown",
    }));

    const executed = fake(async () => completion("complete"), async () => { throw failure; });
    await expect(executed.gateway.execute(intent())).rejects.toBe(failure);
    expect(executed.logger.info).toHaveBeenCalledTimes(1);
    expect(executed.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({
      initiatedBy: "test-explorer",
      captureState: "missing",
    }));
    expect(executed.engine.executeWithArtifactBatch).not.toHaveBeenCalled();
  });

  it("logs the initiator once when capture ownership preparation rejects", async () => {
    const failure = new Error("ownership unavailable");
    const resolver = vi.fn(() => { throw failure; });
    const rejected = fake(async () => completion("complete"), undefined, resolver);

    await expect(rejected.gateway.execute(intent())).rejects.toBe(failure);
    expect(rejected.engine.prepare).not.toHaveBeenCalled();
    expect(rejected.logger.info).toHaveBeenCalledTimes(1);
    expect(rejected.logger.info).toHaveBeenCalledWith("Legacy execution lifecycle", expect.objectContaining({
      state: "prepare-rejected",
      initiatedBy: "test-explorer",
      captureState: "missing",
    }));
    expect(rejected.engine.executeWithArtifactBatch).not.toHaveBeenCalled();
  });
});

describe("gateway cancellation between dispatches", () => {
  it("observes cancellation from the started event before launching the first target", async () => {
    const abort = new AbortController();
    const { gateway, executor } = rig();
    const completion = await gateway.execute(intent(), {
      signal: abort.signal,
      onEvent: (event) => { if (event.kind === "started") { abort.abort(); } },
    });
    expect(completion.state).toBe("cancelled");
    expect(executor.runScenarioWithOutput).not.toHaveBeenCalled();
  });

  it.each(["scenarios", "examples"] as const)("stops %s when cancellation lands after consuming a completed case", async (kind) => {
    const abort = new AbortController();
    const block = { ...A, line: 7, name: "Divide", kind: "examplesBlock" as const, outlineName: "Divide" };
    const run = vi.fn().mockResolvedValue(output([detail("A")]));
    const { gateway, parser } = rig(run);
    vi.mocked(parser.parseFeatureFile).mockReturnValue({ scenarios: [9, 10].map((lineNumber) => ({
      filePath: A.filePath, name: `row ${lineNumber}`, lineNumber, steps: [],
      isScenarioOutline: true, outlineLineNumber: 4, outlineName: "Divide", examplesBlockLineNumber: 7,
    })) } as never);
    const completion = await gateway.execute(intent({ targets: kind === "scenarios"
      ? [{ kind: "scenarios", scenarios: [A, B] }]
      : [{ kind: "scenario", scenario: block }],
    }), { signal: abort.signal, onEvent: (event) => {
      if (event.kind === "case-finished") { queueMicrotask(() => abort.abort()); }
    } });
    expect(completion.state).toBe("cancelled");
    expect(completion.results).toHaveLength(1);
    expect(run).toHaveBeenCalledOnce();
  });

  it("debugs a path through the direct gateway without requiring an artifact batch", async () => {
    const { executor, parser } = rig();
    vi.mocked(executor.debugScenarioWithOutput).mockResolvedValue(output([detail("A")]));
    const gateway = new LegacyDirectExecutionGateway(executor, parser, trustedWorkspace());
    const events: ExecutionEvent[] = [];
    const subscription = gateway.onEvent((event) => events.push(event));
    const result = await gateway.execute({ mode: "debug", targets: [{ kind: "path", path: A.filePath }] });
    expect(result).toMatchObject({ state: "complete", passed: 1 });
    const options = vi.mocked(executor.debugScenarioWithOutput).mock.calls[0]?.[0];
    expect(options).toMatchObject({ filePath: A.filePath });
    expect(options).not.toHaveProperty("artifactBatch");
    expect(events.filter((event) => event.kind === "finished")).toHaveLength(1);
    subscription.dispose();
    const count = events.length;
    await gateway.execute({ mode: "debug", targets: [{ kind: "path", path: A.filePath }] });
    expect(events).toHaveLength(count);
    await gateway.dispose();
  });
});
