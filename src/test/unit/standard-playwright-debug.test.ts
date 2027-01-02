import * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachStandardPlaywrightDebugger } from "../../test-providers/standard-playwright-debug";
import { debug as mockDebug } from "../__mocks__/vscode";
import { FakeTestController } from "./helpers/fake-test-controller";

const url = "ws://127.0.0.1:12345/fd786582-270c-4d05-88c2-94257830503e";

describe("Standard Playwright debug session", () => {
  afterEach(() => {vi.restoreAllMocks();});

  it.each(["stop", "completed", "lost", "early exit", "unreadable result"] as const)("handles an owned worker %s and stops only its root session", async (scenario) => {
    let factory: vscode.DebugAdapterTrackerFactory | undefined;
    const disposeTracker = vi.fn();
    vi.spyOn(vscode.debug, "registerDebugAdapterTrackerFactory").mockImplementation((_type, tracker) => {
      factory = tracker;
      return { dispose: disposeTracker };
    });
    let root: vscode.DebugSession | undefined;
    let workerTracker: vscode.DebugAdapterTracker | undefined;
    let thread: vscode.DebugSession | undefined;
    const start = vi.spyOn(vscode.debug, "startDebugging").mockImplementation((_folder, config) => {
      root = { id: "root", configuration: config } as vscode.DebugSession;
      const worker = { id: "worker", configuration: config, parentSession: root } as vscode.DebugSession;
      thread = { id: "thread", configuration: config, parentSession: worker } as vscode.DebugSession;
      const unrelated = { id: "unrelated", configuration: {} } as vscode.DebugSession;
      expect(factory?.createDebugAdapterTracker(unrelated)).toBeUndefined();
      mockDebug.__fireStart(root);
      mockDebug.__fireStart(worker);
      mockDebug.__fireStart(thread);
      workerTracker = factory?.createDebugAdapterTracker(worker) as vscode.DebugAdapterTracker | undefined;
      return Promise.resolve(true);
    });
    const stop = vi.spyOn(vscode.debug, "stopDebugging").mockImplementation((session) => {
      mockDebug.__fireTerminate(session);
      return Promise.resolve();
    });
    const run = new FakeTestController().createTestRun({}) as unknown as vscode.TestRun;
    const abort = new AbortController();
    const cancel = vi.fn(() => abort.abort());
    const fail = vi.fn();
    const attach = attachStandardPlaywrightDebugger(undefined, run, cancel);
    let finished = false;
    const attached = attach({ url, startupMs: 1_000, finished: () => {
      if (scenario === "unreadable result") {throw new Error("Missing receipt");}
      return finished;
    }, fail }, abort.signal);
    await vi.waitFor(() => expect(workerTracker).toBeDefined());
    if (!thread) {throw new Error("The debugger did not start its fixture thread.");}
    const threadTracker = await factory?.createDebugAdapterTracker(thread);
    threadTracker?.onError?.(new Error("connection closed"));
    threadTracker?.onWillReceiveMessage?.({ type: "request", command: "disconnect" });
    mockDebug.__fireTerminate(thread);
    expect(threadTracker).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
    workerTracker?.onWillReceiveMessage?.({ type: "response", command: "terminate" });
    workerTracker?.onWillReceiveMessage?.({ type: "request", command: "continue" });
    expect(cancel).not.toHaveBeenCalled();
    if (scenario === "stop") {
      workerTracker?.onWillReceiveMessage?.({ type: "request", command: "disconnect" });
    } else if (scenario === "early exit") {
      mockDebug.__fireTerminate(root);
    } else {
      workerTracker?.onError?.(new Error("connection closed"));
      finished = scenario === "completed";
    }
    if (scenario === "early exit" || scenario === "lost" || scenario === "unreadable result") {
      await expect(attached).rejects.toThrow(scenario === "early exit" ? "disconnected" :
        scenario === "lost" ? "connection closed" : "Missing receipt");
      expect(fail).toHaveBeenCalledOnce();
    } else {
      await attached;
      expect(fail).not.toHaveBeenCalled();
    }

    expect(cancel).toHaveBeenCalledTimes(scenario === "stop" ? 1 : 0);
    expect(start).toHaveBeenCalledWith(undefined, expect.objectContaining({
      request: "attach", websocketAddress: url, restart: false,
      autoAttachChildProcesses: false, attachExistingChildren: false, sourceMaps: true,
    }), { testRun: run, suppressSaveBeforeStart: true });
    if (scenario === "early exit") {expect(stop).not.toHaveBeenCalled();}
    else {expect(stop).toHaveBeenCalledExactlyOnceWith(root);}
    expect(disposeTracker).toHaveBeenCalledOnce();
  });

  it("surfaces attach refusal and removes its tracker", async () => {
    const dispose = vi.fn();
    vi.spyOn(vscode.debug, "registerDebugAdapterTrackerFactory").mockReturnValue({ dispose });
    vi.spyOn(vscode.debug, "startDebugging").mockResolvedValue(false);
    const run = new FakeTestController().createTestRun({}) as unknown as vscode.TestRun;
    const cancel = vi.fn();
    const fail = vi.fn();
    const attach = attachStandardPlaywrightDebugger(undefined, run, cancel);
    await expect(attach({ url, startupMs: 1_000, finished: () => false, fail }, new AbortController().signal))
      .rejects.toThrow("VS Code declined to attach");
    expect(cancel).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
